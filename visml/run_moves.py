"""Recoverable *offline*, same-root local run moves (not cross-WAL atomicity).

Stop the service, imports, agents, capture and ALL SDK producers. Cooperative
SQLite connections hold admission locks; uncooperative sqlite/file writers and
concurrent ancestor renames are outside this offline contract (as for backup).
Only canonical local SQLite projects already initialized at both ends are accepted.

A prepared journal has published nothing. A durable committing journal MUST be
rolled forward, never discarded. Both projects (conservatively the whole root)
are unavailable until explicit recover_run_moves finishes. Service startup must
recover before accepting requests. Completed journals retain pre/post images for
inspection; no automatic GC. Orphan .stage directories have never published data.
Frozen source evidence and human note text are never rewritten. Research pages
remain at source and are closed/reported; target page copying is not implemented.
Media/blob references retain their original managed paths: resource_paths in the
report MUST be included by single-project export and protected from source GC.
External Artifact references are preserved without opening checkpoint files.

Journal hashes detect damage, not authenticity against an owner of the data root.
No environment-variable bypass exists. The private ContextVar bypass is scoped to
move/recovery while holding exclusive admission and service locks.
"""

from __future__ import annotations

import contextlib
import contextvars
import fcntl
import functools
import json
import os
import re
import shutil
import sqlite3
import stat
import uuid
from pathlib import Path
from urllib.parse import quote

from visml import backup

JOURNAL = ".visml-run-move"
LOCK = ".visml-run-move.lock"
_VERSION = 1
_bypass = contextvars.ContextVar("visml_run_move_internal", default=False)


class RunMoveError(ValueError):
    pass


class RunIdentityMoved(RunMoveError):
    """Fatal producer admission failure; SDK safety wrappers must propagate."""


class PendingRunMove(RunMoveError):
    """Read/write admission denied; stop service/writers and explicitly recover."""


class RunMoveBusy(PendingRunMove):
    pass


def _root(data_dir=None):
    if data_dir is None:
        from visml.storage import data_root

        data_dir = data_root()
    return backup._path(data_dir)


def _regular(path):
    backup._path(path)
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise RunMoveError(f"Not a private regular file: {path}")
    return path


@contextlib.contextmanager
def _lock(root, exclusive=False):
    if not root.exists():
        raise FileNotFoundError(f"Data root not found: {root}")
    if not root.is_dir():
        raise RunMoveError("Data root must be a directory")
    path = root / LOCK
    if path.exists() or path.is_symlink():
        _regular(path)
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        if os.fstat(fd).st_nlink != 1:
            raise RunMoveError("Hardlinked admission lock")
        try:
            fcntl.flock(
                fd, (fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH) | fcntl.LOCK_NB
            )
        except BlockingIOError as exc:
            raise RunMoveBusy("Run move/admission is busy; retry offline") from exc
        yield
    finally:
        os.close(fd)


@contextlib.contextmanager
def admission(*, data_dir=None):
    """Hold for the WHOLE connection/operation, not merely check-then-open."""
    if _bypass.get():
        yield
        return
    root = _root(data_dir)
    with _lock(root):
        marker = root / JOURNAL
        if marker.exists() or marker.is_symlink():
            raise PendingRunMove(
                "Pending run move; stop writers and call recover_run_moves"
            )
        yield


def admitted_connection(function):
    """Internal storage integration decorator for a connection contextmanager."""

    @functools.wraps(function)
    @contextlib.contextmanager
    def wrapper(db_path, *args, **kwargs):
        with admission(data_dir=Path(db_path).parent):
            with function(db_path, *args, **kwargs) as conn:
                yield conn

    return wrapper


def assert_no_pending_run_moves(*, data_dir=None):
    """Startup probe only; storage uses admission for lifetime protection.

    A first SDK init creates the root after this probe. Never create it here or
    relax admission for existing roots (including the connection lifetime).
    """
    root = _root(data_dir)
    if not root.exists():
        return
    with admission(data_dir=root):
        pass


def _tables(conn):
    return {
        r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }


def _redirect_schema(conn):
    conn.execute("""CREATE TABLE IF NOT EXISTS vis_run_redirects(
        run_id TEXT PRIMARY KEY,target_project TEXT NOT NULL,
        target_run_id TEXT NOT NULL,move_id TEXT NOT NULL)""")


def _install_identity_guards(conn, run_id, move_id, *, deleted):
    """Durably reserve moved identities, including raw/recovery-inbox writers."""
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_move_identities(run_id TEXT PRIMARY KEY,deleted INTEGER NOT NULL,move_id TEXT NOT NULL)"
    )
    conn.execute(
        "INSERT INTO vis_move_identities VALUES(?,?,?) ON CONFLICT(run_id) DO UPDATE SET deleted=excluded.deleted,move_id=excluded.move_id",
        (run_id, int(deleted), move_id),
    )
    tables = _tables(conn)
    for table in (*_RUN_TABLES, "vis_group_runs"):
        if table not in tables or "run_id" not in _columns(conn, table):
            continue
        conn.execute(f'''CREATE TRIGGER IF NOT EXISTS vis_move_guard_{table}
            BEFORE INSERT ON "{table}" WHEN
            EXISTS(SELECT 1 FROM vis_run_redirects WHERE run_id=NEW.run_id)
            OR EXISTS(SELECT 1 FROM vis_move_identities WHERE run_id=NEW.run_id AND deleted=1)
            BEGIN SELECT RAISE(ABORT,'Historical moved run identity is reserved'); END''')
    conn.execute("""CREATE TRIGGER IF NOT EXISTS vis_move_identity_deleted
        AFTER DELETE ON configs BEGIN
        UPDATE vis_move_identities SET deleted=1 WHERE run_id=OLD.run_id;
        END""")


def _object_redirect_schema(conn):
    conn.execute("""CREATE TABLE IF NOT EXISTS vis_object_redirects(
        kind TEXT NOT NULL,object_id TEXT NOT NULL,target_project TEXT NOT NULL,
        target_id TEXT NOT NULL,move_id TEXT NOT NULL,
        PRIMARY KEY(kind,object_id))""")
    conn.execute("""CREATE TABLE IF NOT EXISTS vis_object_reservations(
        kind TEXT NOT NULL,object_id TEXT NOT NULL,owner_run_id TEXT NOT NULL,
        move_id TEXT NOT NULL,PRIMARY KEY(kind,object_id))""")


@contextlib.contextmanager
def _redirect_reader(path):
    # Redirects are online reads, not offline backup probes. The backup helper
    # deliberately fails fast (timeout=0), which makes even transient WAL
    # recovery/checkpoint locks from concurrent service connections fail here.
    # Use SQLite's normal connection busy handling, as in storage.db, while
    # retaining mode=ro: a lookup must never create or modify a database.
    conn = sqlite3.connect(_regular(path).as_uri() + "?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
    finally:
        conn.close()


def resolve_object_redirect(project, kind, object_id, *, data_dir=None):
    """Resolve one committed project-scoped object hop; never creates a DB.

    Callers following multiple moves must detect cycles, as for run redirects.
    Research pages/context remain source evidence and have no redirect.
    """
    root = _root(data_dir)
    _project(project)
    if not isinstance(kind, str) or not isinstance(object_id, str):
        raise RunMoveError("Object kind and ID must be strings")
    with admission(data_dir=root):
        path = root / (project + ".db")
        if not path.exists():
            return None
        with _redirect_reader(path) as conn:
            if "vis_object_redirects" not in _tables(conn):
                return None
            row = conn.execute(
                "SELECT * FROM vis_object_redirects WHERE kind=? AND object_id=?",
                (kind, object_id),
            ).fetchone()
            if row:
                return {
                    "source_project": project,
                    "kind": kind,
                    "source_id": object_id,
                    "target_project": row["target_project"],
                    "target_id": row["target_id"],
                    "move_id": row["move_id"],
                    "address": f"vis://{row['target_project']}/{kind}/{quote(row['target_id'], safe='')}",
                }
    return None


def check_run_not_redirected(conn, run_id):
    """SDK guard on its existing connection; never permit reuse of moved IDs."""
    if "vis_run_redirects" in _tables(conn):
        row = conn.execute(
            "SELECT target_project,target_run_id FROM vis_run_redirects WHERE run_id=?",
            (run_id,),
        ).fetchone()
        if row:
            raise RunIdentityMoved(
                f"Run moved to vis://{row[0]}/run/{row[1]}; old ID is reserved"
            )


def resolve_run_redirect(project, run_id, *, data_dir=None):
    """Return one committed redirect hop (dict) or None; pending always raises.

    Resolver callers may follow hops, detecting cycles. SDK callers MUST reject
    the old identity, not silently attach a producer to the destination.
    """
    root = _root(data_dir)
    _project(project)
    with admission(data_dir=root):
        path = root / (project + ".db")
        if not path.exists():
            return None
        with _redirect_reader(path) as conn:
            if "vis_run_redirects" not in _tables(conn):
                return None
            row = conn.execute(
                "SELECT * FROM vis_run_redirects WHERE run_id=?", (run_id,)
            ).fetchone()
            if row:
                return {
                    "source_project": project,
                    "source_run_id": run_id,
                    "target_project": row["target_project"],
                    "target_run_id": row["target_run_id"],
                    "move_id": row["move_id"],
                    "address": f"vis://{row['target_project']}/run/{row['target_run_id']}",
                }
    return None


def _project(value):
    from trackio.sqlite_storage import SQLiteStorage

    if not isinstance(value, str) or not re.fullmatch(
        r"[A-Za-z0-9][A-Za-z0-9_-]{0,119}", value
    ):
        raise RunMoveError("Canonical project ID required")
    SQLiteStorage.validate_project_name(value)


def _local():
    from trackio.utils import get_storage_mode, on_spaces

    if os.name != "posix" or on_spaces() or get_storage_mode() != "sqlite":
        raise RunMoveError("Only local POSIX SQLite (not Space) is supported")


@contextlib.contextmanager
def _offline(root):
    # Reuse backup safety validation without changing backup's contract.
    backup._tree(root)
    path = root / "service.lock"
    if path.exists() or path.is_symlink():
        _regular(path)
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise RunMoveError(
                "Service is active; stop it before moving/recovering"
            ) from exc
        yield
    finally:
        os.close(fd)


def _writers(conn):
    backup._writers(conn)
    tables = _tables(conn)
    # Unknown/stale active state is deliberately not reaped by an offline move.
    checks = {
        "vis_import_jobs": "status NOT IN ('completed','cancelled')",
        "vis_turns": "status IN ('queued','starting','running','waiting_permission','cancelling')",
    }
    for table, where in checks.items():
        if (
            table in tables
            and conn.execute(
                f'SELECT 1 FROM "{table}" WHERE {where} LIMIT 1'
            ).fetchone()
        ):
            raise RunMoveError(f"Active or incomplete {table}; stop/resolve it first")
    if "vis_run_state" in tables:
        for row in conn.execute(
            "SELECT source,status,provenance FROM vis_run_state WHERE status='running'"
        ):
            if row["source"] != "sdk":
                raise RunMoveError("Unresolved active shared/import/capture state")
    if "vis_run_producers" in tables:
        for row in conn.execute(
            "SELECT * FROM vis_run_producers WHERE status='running'"
        ):
            # backup.alive can classify unknown platforms as dead: be stricter.
            if not str(row["identity"]).startswith("linux:"):
                raise RunMoveError("Cannot prove shared SDK producer is offline")


def _sync(path):
    with _regular(path).open("rb") as handle:
        os.fsync(handle.fileno())


def _json(path, value):
    temp = path.with_name(path.name + ".tmp")
    if temp.exists():
        _regular(temp)
    with temp.open("w", encoding="utf-8") as handle:
        json.dump(value, handle, sort_keys=True, allow_nan=False)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temp, path)
    backup._fsync_directory(path.parent)


def _checkpoint(label):
    """Private fault-injection seam; never configured by an environment variable."""


def _snapshot(conn, path):
    # Backup uses a separate reader because BEGIN IMMEDIATE is held on conn.
    source = Path(conn.execute("PRAGMA database_list").fetchone()[2])
    with contextlib.closing(backup._connect(source)) as reader:
        with contextlib.closing(sqlite3.connect(path)) as dest:
            reader.backup(dest)
            dest.execute("PRAGMA journal_mode=DELETE")
            backup._integrity(dest)
    _sync(path)


def _columns(conn, table):
    return [r[1] for r in conn.execute(f'PRAGMA table_info("{table}")')]


def _insert(conn, table, row, omit=()):
    row = {k: v for k, v in dict(row).items() if k not in omit}
    columns = ",".join(f'"{k}"' for k in row)
    marks = ",".join("?" for _ in row)
    return conn.execute(
        f'INSERT INTO "{table}" ({columns}) VALUES ({marks})', tuple(row.values())
    ).lastrowid


_RUN_TABLES = (
    "configs",
    "metrics",
    "system_metrics",
    "alerts",
    "traces",
    "vis_run_state",
    "vis_metric_origins",
    "vis_run_attempts",
    "vis_imports",
    "vis_shared_state",
    "vis_run_producers",
    "vis_metric_producers",
    "vis_episodes",
    "vis_import_jobs",
    "vis_resource_imports",
    "vis_resources",
)
_AUTO_IDS = {"configs", "metrics", "system_metrics", "alerts", "vis_run_attempts"}


def _dependencies(value, root, dependencies):
    if isinstance(value, list):
        for item in value:
            _dependencies(item, root, dependencies)
    elif isinstance(value, dict):
        paths = []
        if isinstance(value.get("_type"), str) and value["_type"].startswith(
            "trackio."
        ):
            if value.get("file_path"):
                paths.append("media/" + value["file_path"])
        if value.get("managed_path"):
            paths.append(value["managed_path"])
        for name in paths:
            _relative(name)
            if not name.startswith(("media/", ".visml-resources/sha256/")):
                raise RunMoveError("Resource outside managed media/blob storage")
            path = _regular(root / name)
            dependencies[name] = backup._hash(path)
        for item in value.values():
            _dependencies(item, root, dependencies)


def _transform(source, target, source_project, run_id, target_project, move_id, root):
    """All mutations are on disposable clones. IntegrityError means no publish."""
    tables = _tables(source)
    target_tables = _tables(target)
    for conn in (source, target):
        conn.execute("PRAGMA foreign_keys=ON")
        if conn.execute("PRAGMA foreign_keys").fetchone()[0] != 1:
            raise RunMoveError("Foreign key enforcement required for transformation")
        if conn.execute("PRAGMA foreign_key_check").fetchall():
            raise RunMoveError("Broken foreign key relationship before move")
        _redirect_schema(conn)
        _object_redirect_schema(conn)
    check_run_not_redirected(source, run_id)
    check_run_not_redirected(target, run_id)
    from visml.lifecycle import check_reserved_identity

    check_reserved_identity(target, run_id, root=root, project=target_project)
    state = source.execute(
        "SELECT * FROM vis_run_state WHERE run_id=?", (run_id,)
    ).fetchone()
    config = source.execute(
        "SELECT * FROM configs WHERE run_id=?", (run_id,)
    ).fetchone()
    if not state or not config:
        raise RunMoveError("Source must be a native Vis-ML run with config/state")
    name = config["run_name"]
    if target.execute(
        "SELECT 1 FROM configs WHERE run_id=? OR run_name=?", (run_id, name)
    ).fetchone():
        raise RunMoveError("Target run ID/display-name collision")
    handled = {
        *_RUN_TABLES,
        "vis_data_revisions",
        "vis_group_runs",
        "run_artifact_links",
        "external_run_artifact_links",
        "pending_uploads",
        "vis_run_redirects",
        "vis_move_identities",
    }
    for conn in (source, target):
        for table in _tables(conn):
            if "run_id" in _columns(conn, table) and table not in handled:
                if conn.execute(
                    f'SELECT 1 FROM "{table}" WHERE run_id=?', (run_id,)
                ).fetchone():
                    raise RunMoveError(f"Unsupported run-bound table: {table}")
    if source.execute(
        "SELECT 1 FROM pending_uploads WHERE run_id=?", (run_id,)
    ).fetchone():
        raise RunMoveError("Pending uploads are not movable")
    dependencies: dict[str, str] = {}
    record_ids: dict[int, int] = {}
    for table in _RUN_TABLES:
        if table not in tables:
            continue
        rows = source.execute(
            f'SELECT * FROM "{table}" WHERE run_id=?', (run_id,)
        ).fetchall()
        if not rows:
            continue
        if table not in target_tables or _columns(source, table) != _columns(
            target, table
        ):
            raise RunMoveError(f"Incompatible target schema: {table}")
        if target.execute(
            f'SELECT 1 FROM "{table}" WHERE run_id=?', (run_id,)
        ).fetchone():
            raise RunMoveError(f"Target has orphan run data: {table}")
        for original in rows:
            row = dict(original)
            for value in row.values():
                # SQLite accepts SDK JSON bytes as BLOB even in TEXT columns.
                # Decode only for scanning; preserve the original stored bytes.
                if isinstance(value, bytes):
                    try:
                        value = value.decode("utf-8")
                    except UnicodeDecodeError:
                        continue
                if isinstance(value, str) and value.lstrip().startswith(("{", "[")):
                    try:
                        parsed = json.loads(value)
                    except ValueError:
                        continue
                    _dependencies(parsed, root, dependencies)
            if table == "vis_resources":
                if row["bound_record_id"] is not None:
                    row["bound_record_id"] = record_ids[row["bound_record_id"]]
                payload = json.loads(row["payload"])
                binding = payload.get("binding_result", {})
                if "record_id" in binding:
                    binding["record_id"] = record_ids[binding["record_id"]]
                row["payload"] = json.dumps(payload, ensure_ascii=False, sort_keys=True)
            if table == "vis_episodes":
                if target.execute(
                    "SELECT 1 FROM vis_object_redirects WHERE kind='episode' AND object_id=?",
                    (row["id"],),
                ).fetchone():
                    raise RunMoveError("Target episode ID is reserved by a redirect")
                if target.execute(
                    "SELECT 1 FROM vis_object_reservations WHERE kind='episode' AND object_id=?",
                    (row["id"],),
                ).fetchone():
                    raise RunMoveError(
                        "Target episode ID is reserved by historical aliases"
                    )
                target.execute(
                    "INSERT INTO vis_object_reservations VALUES(?,?,?,?)",
                    ("episode", row["id"], run_id, move_id),
                )
                source.execute(
                    "INSERT INTO vis_object_redirects VALUES(?,?,?,?,?)",
                    ("episode", row["id"], target_project, row["id"], move_id),
                )
            new_id = _insert(target, table, row, ("id",) if table in _AUTO_IDS else ())
            if table == "metrics":
                record_ids[row["id"]] = new_id
    # Copy all children before deleting any parents. In particular deleting a
    # resource import cascades to its resources when foreign keys are enabled.
    for table in reversed(_RUN_TABLES):
        if table in tables:
            source.execute(f'DELETE FROM "{table}" WHERE run_id=?', (run_id,))
    # Groups are immutable semantic copies; any ID OR name collision is refused.
    group_rows = source.execute(
        "SELECT g.* FROM vis_groups g JOIN vis_group_runs r ON r.group_id=g.id WHERE r.run_id=?",
        (run_id,),
    ).fetchall()
    for group in group_rows:
        if target.execute(
            "SELECT 1 FROM vis_groups WHERE id=? OR name=?",
            (group["id"], group["name"]),
        ).fetchone():
            raise RunMoveError(
                "Target group collision; explicit group mapping not yet supported"
            )
        _insert(target, "vis_groups", group)
        target.execute("INSERT INTO vis_group_runs VALUES(?,?)", (group["id"], run_id))
    source.execute("DELETE FROM vis_group_runs WHERE run_id=?", (run_id,))
    # Keep artifact catalog/bytes at source, convert local links to external links.
    links = source.execute(
        """SELECT l.*,a.name AS artifact_name,a.type AS artifact_type,
        v.version AS artifact_version,v.size_bytes FROM run_artifact_links l
        JOIN artifact_versions v ON v.id=l.artifact_version_id JOIN artifacts a ON a.id=v.artifact_id
        WHERE l.run_id=?""",
        (run_id,),
    ).fetchall()
    count = source.execute(
        "SELECT COUNT(*) FROM run_artifact_links WHERE run_id=?", (run_id,)
    ).fetchone()[0]
    if len(links) != count:
        raise RunMoveError("Broken Artifact relationship")
    for link in links:
        target.execute(
            """INSERT INTO external_run_artifact_links(run_id,run_name,source_project,source_version_id,
            source_artifact,source_type,source_version,source_size_bytes,direction,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)""",
            (
                run_id,
                name,
                source_project,
                link["artifact_version_id"],
                link["artifact_name"],
                link["artifact_type"],
                link["artifact_version"],
                link["size_bytes"],
                link["direction"],
                link["created_at"],
            ),
        )
    for link in source.execute(
        "SELECT * FROM external_run_artifact_links WHERE run_id=?", (run_id,)
    ).fetchall():
        _insert(target, "external_run_artifact_links", link, ("id",))
    source.execute("DELETE FROM run_artifact_links WHERE run_id=?", (run_id,))
    source.execute("DELETE FROM external_run_artifact_links WHERE run_id=?", (run_id,))
    # Catalog and bytes stay at source, but producer identity must point to the
    # destination without advertising a live/ghost source run. This lazy table
    # is written on the same clone as the cleared producer columns and journaled
    # with it. Further moves can be followed through run redirects at the target.
    source.execute("""CREATE TABLE IF NOT EXISTS vis_artifact_producer_redirects(
        artifact_version_id INTEGER PRIMARY KEY REFERENCES artifact_versions(id),
        source_run_id TEXT NOT NULL,source_run_name TEXT,
        target_project TEXT NOT NULL,target_run_id TEXT NOT NULL,
        move_id TEXT NOT NULL)""")
    producer_redirects = []
    for version in source.execute(
        "SELECT id,producer_run_name FROM artifact_versions WHERE producer_run_id=?",
        (run_id,),
    ).fetchall():
        source.execute(
            "INSERT INTO vis_artifact_producer_redirects VALUES(?,?,?,?,?,?)",
            (
                version["id"],
                run_id,
                version["producer_run_name"],
                target_project,
                run_id,
                move_id,
            ),
        )
        producer_redirects.append(
            {
                "artifact_version_id": version["id"],
                "source_project": source_project,
                "source_run_id": run_id,
                "source_run_name": version["producer_run_name"],
                "target_project": target_project,
                "target_run_id": run_id,
                "move_id": move_id,
            }
        )
    source.execute(
        "UPDATE artifact_versions SET producer_run_id=NULL,producer_run_name=NULL WHERE producer_run_id=?",
        (run_id,),
    )
    retained = []
    for page in source.execute("SELECT * FROM vis_pages").fetchall():
        if run_id in json.loads(page["runs"]):
            retained.append(
                {
                    "id": page["id"],
                    "kind": "singleton"
                    if json.loads(page["runs"]) == [run_id]
                    else "multi-run",
                }
            )
            source.execute(
                "UPDATE vis_pages SET status='closed',closed_at=COALESCE(closed_at,?),revision=revision+1 WHERE id=? AND status='open'",
                (__import__("time").time(), page["id"]),
            )
    # Moving into another project's revision domain must invalidate every cache.
    revision = (
        max(
            source.execute(
                "SELECT value FROM vis_revision_clock WHERE id=1"
            ).fetchone()[0],
            target.execute(
                "SELECT value FROM vis_revision_clock WHERE id=1"
            ).fetchone()[0],
        )
        + 1
    )
    for conn in (source, target):
        conn.execute("UPDATE vis_revision_clock SET value=? WHERE id=1", (revision,))
        conn.execute("DELETE FROM vis_query_cache")
    source.execute("DELETE FROM vis_data_revisions WHERE run_id=?", (run_id,))
    target.execute(
        "INSERT INTO vis_data_revisions VALUES(?,?) ON CONFLICT(run_id) DO UPDATE SET revision=excluded.revision",
        (run_id, revision),
    )
    _install_identity_guards(source, run_id, move_id, deleted=True)
    _install_identity_guards(target, run_id, move_id, deleted=False)
    source.execute(
        "INSERT INTO vis_run_redirects VALUES(?,?,?,?)",
        (run_id, target_project, run_id, move_id),
    )
    for conn in (source, target):
        if conn.execute("PRAGMA foreign_key_check").fetchall():
            raise RunMoveError("Broken foreign key relationship after move")
    return {
        "move_id": move_id,
        "source_project": source_project,
        "target_project": target_project,
        "run_id": run_id,
        "resource_paths": sorted(dependencies),
        "dependency_hashes": dependencies,
        "retained_source_pages": retained,
        "target_pages_copied": False,
        "source_files_retained_for_evidence": True,
        "artifact_relationships": len(links),
        "artifact_producer_redirects": producer_redirects,
        "record_id_map": record_ids,
    }


def _relative(name):
    if not isinstance(name, str) or not name or "\\" in name or "\x00" in name:
        raise RunMoveError("Invalid journal/resource path")
    if any(p in ("", ".", "..") for p in name.split("/")) or Path(name).is_absolute():
        raise RunMoveError("Unsafe journal/resource path")


def _hash_or_none(path):
    if not path.exists() and not path.is_symlink():
        return None
    return backup._hash(_regular(path))


def _entry(root, stage, name, image, before_image=None):
    path = root / name
    return {
        "path": name,
        "before": _hash_or_none(path),
        "after": backup._hash(stage / image),
        "image": image,
        "pre_image": before_image,
        "pre_hash": backup._hash(stage / before_image) if before_image else None,
        "sidecars": {
            suffix: _hash_or_none(Path(str(path) + suffix))
            for suffix in ("-wal", "-shm", "-journal")
        }
        if before_image
        else {},
    }


def _validate(root):
    stage = backup._path(root / JOURNAL)
    if not stage.is_dir():
        raise RunMoveError("Journal is not a directory")
    raw = _regular(stage / "manifest.json").read_bytes()
    if len(raw) > 4 * 1024**2:
        raise RunMoveError("Journal is too large")

    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise RunMoveError("Duplicate journal key")
            result[key] = value
        return result

    doc = json.loads(raw, object_pairs_hook=unique)
    if (
        set(doc)
        != {"version", "phase", "id", "source", "target", "run_id", "entries", "report"}
        or doc["version"] != _VERSION
        or doc["phase"] not in ("prepared", "committing")
    ):
        raise RunMoveError("Unsupported/corrupt move journal")
    if not isinstance(doc["id"], str) or not re.fullmatch("[0-9a-f]{32}", doc["id"]):
        raise RunMoveError("Bad move ID")
    _project(doc["source"])
    _project(doc["target"])
    if doc["source"] == doc["target"]:
        raise RunMoveError("Journal projects must differ")
    if not isinstance(doc["run_id"], str) or not re.fullmatch(
        r"[A-Za-z0-9][A-Za-z0-9_-]{0,119}", doc["run_id"]
    ):
        raise RunMoveError("Unsafe run ID")
    allowed = [doc["source"] + ".db", doc["target"] + ".db"]
    logs = [
        f"runs/{doc['target']}/{doc['run_id']}/{s}.log" for s in ("stdout", "stderr")
    ]
    entries = doc["entries"]
    if not isinstance(entries, list) or not 2 <= len(entries) <= 4:
        raise RunMoveError("Bad journal entries")
    names = [e["path"] for e in entries]
    if (
        names[:2] != allowed
        or len(set(names)) != len(names)
        or any(n not in logs for n in names[2:])
    ):
        raise RunMoveError("Journal destination not allowed")
    known = {"manifest.json", "manifest.json.tmp", "publish.tmp"}
    for index, entry in enumerate(entries):
        if set(entry) != {
            "path",
            "before",
            "after",
            "image",
            "pre_image",
            "pre_hash",
            "sidecars",
        }:
            raise RunMoveError("Bad journal entry fields")
        if entry["image"] != f"{index}.post" or entry["pre_image"] != (
            f"{index}.pre" if index < 2 else None
        ):
            raise RunMoveError("Bad image name")
        if index >= 2 and (entry["before"] is not None or entry["sidecars"]):
            raise RunMoveError("Logs must be new files")
        if index < 2 and set(entry["sidecars"]) != {"-wal", "-shm", "-journal"}:
            raise RunMoveError("Bad SQLite sidecars")
        for key in ("before", "after", "pre_hash"):
            value = entry[key]
            if value is not None and (
                not isinstance(value, str) or not re.fullmatch("[0-9a-f]{64}", value)
            ):
                raise RunMoveError("Bad image hash")
        for key, value in (("image", entry["after"]), ("pre_image", entry["pre_hash"])):
            if entry[key]:
                known.add(entry[key])
                if backup._hash(_regular(stage / entry[key])) != value:
                    raise RunMoveError("Damaged journal image")
        _relative(entry["path"])
        backup._path(root / entry["path"])
    if any(p.name not in known for p in stage.iterdir()):
        raise RunMoveError("Unexpected file in move journal")
    return doc


def _publish(root, doc):
    stage = root / JOURNAL
    # Validate ALL destinations before changing any of them, including retries.
    for entry in doc["entries"]:
        current = _hash_or_none(root / entry["path"])
        if current not in (entry["before"], entry["after"]):
            raise RunMoveError("Destination changed unexpectedly; refusing data loss")
        for suffix, expected in entry["sidecars"].items():
            actual = _hash_or_none(Path(str(root / entry["path"]) + suffix))
            if actual is not None and actual != expected:
                raise RunMoveError("SQLite sidecar changed unexpectedly")
    for index, entry in enumerate(doc["entries"]):
        dest = root / entry["path"]
        if _hash_or_none(dest) != entry["after"]:
            # Newly created log directories are fsynced all the way to root.
            dest.parent.mkdir(parents=True, exist_ok=True)
            backup._path(dest.parent)
            temp = stage / "publish.tmp"
            if temp.exists():
                _regular(temp)
            shutil.copyfile(stage / entry["image"], temp)
            _sync(temp)
            _checkpoint(f"publish:{index}:before_replace")
            os.replace(temp, dest)
            _checkpoint(f"publish:{index}:after_replace")
            backup._fsync_directory(dest.parent)
            _checkpoint(f"publish:{index}:after_fsync")
        for suffix in entry["sidecars"]:
            sidecar = Path(str(dest) + suffix)
            if sidecar.exists():
                _regular(sidecar).unlink()
                backup._fsync_directory(dest.parent)
                _checkpoint(f"publish:{index}:remove{suffix}")
        # Persist newly created run/project directory entries too.
        parent = dest.parent
        while parent != root:
            parent = parent.parent
            backup._fsync_directory(parent)
    _checkpoint("complete:before_archive")
    archive = root / (JOURNAL + "-done-" + doc["id"])
    if archive.exists():
        raise RunMoveError("Completed journal archive collision")
    os.rename(stage, archive)
    backup._fsync_directory(root)
    _checkpoint("complete:after_archive")
    return doc["report"]


def move_run(source_project, run_id, target_project, *, data_dir=None, offline=False):
    """Return report after durable publication. On interruption call recover.

    Target must already be initialized. All run/group/unique-key conflicts and
    unsupported run tables are refused before a journal is published.
    """
    _local()
    if offline is not True:
        raise RunMoveError("Explicit offline=True and all writers stopped are required")
    _project(source_project)
    _project(target_project)
    if source_project == target_project:
        raise RunMoveError("Source and target must differ")
    if not isinstance(run_id, str) or not re.fullmatch(
        r"[A-Za-z0-9][A-Za-z0-9_-]{0,119}", run_id
    ):
        raise RunMoveError("Canonical stable run ID required")
    root = _root(data_dir)
    with _lock(root, exclusive=True), _offline(root):
        if (root / JOURNAL).exists():
            raise PendingRunMove("Recover existing move first")
        if any((root / "inbox").rglob("*.jsonl")):
            raise RunMoveError(
                "Recover the local JSONL inbox before moving; pending records must not be stranded"
            )
        token = _bypass.set(True)
        stage = root / (JOURNAL + "-stage-" + uuid.uuid4().hex)
        published = False
        try:
            source_path = _regular(root / (source_project + ".db"))
            target_path = _regular(root / (target_project + ".db"))
            move_id = uuid.uuid4().hex
            stage.mkdir(mode=0o700)
            with contextlib.ExitStack() as stack:
                databases = {}
                # Check all root databases, not just the moved projects.
                for path in sorted(root.rglob("*.db")):
                    if any(p.startswith(JOURNAL) for p in path.relative_to(root).parts):
                        continue
                    conn = backup._connect(_regular(path), "rw")
                    stack.callback(conn.close)
                    try:
                        conn.execute("BEGIN IMMEDIATE")
                    except sqlite3.Error as exc:
                        raise RunMoveError(
                            "SQLite writer active; stop all writers"
                        ) from exc
                    _writers(conn)
                    databases[path] = conn
                for index, path in enumerate((source_path, target_path)):
                    # Normalize WAL *before* journaling physical before hashes.
                    # No live cooperative connection exists under exclusive admission.
                    conn = databases[path]
                    conn.rollback()
                    result = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
                    if result and result[0]:
                        raise RunMoveError(
                            "SQLite reader/writer prevents WAL checkpoint"
                        )
                    if (
                        conn.execute("PRAGMA journal_mode=DELETE").fetchone()[0]
                        != "delete"
                    ):
                        raise RunMoveError("Cannot normalize offline SQLite journal")
                    conn.execute("BEGIN IMMEDIATE")
                    _snapshot(databases[path], stage / f"{index}.pre")
                    shutil.copyfile(stage / f"{index}.pre", stage / f"{index}.post")
                with (
                    contextlib.closing(
                        backup._connect(stage / "0.post", "rw")
                    ) as source,
                    contextlib.closing(
                        backup._connect(stage / "1.post", "rw")
                    ) as target,
                ):
                    report = _transform(
                        source,
                        target,
                        source_project,
                        run_id,
                        target_project,
                        move_id,
                        root,
                    )
                    source.commit()
                    target.commit()
                    for conn in (source, target):
                        if conn.execute("PRAGMA foreign_key_check").fetchall():
                            raise RunMoveError("Broken foreign key relationship")
                    backup._integrity(source)
                    backup._integrity(target)
                for index in range(2):
                    _sync(stage / f"{index}.post")
                entries = [
                    _entry(root, stage, p.name, f"{i}.post", f"{i}.pre")
                    for i, p in enumerate((source_path, target_path))
                ]
                report["retained_source_logs"] = []
                for stream in ("stdout", "stderr"):
                    old = root / f"runs/{source_project}/{run_id}/{stream}.log"
                    if old.exists() or old.is_symlink():
                        _regular(old)
                        name = f"runs/{target_project}/{run_id}/{stream}.log"
                        if (root / name).exists() or (root / name).is_symlink():
                            raise RunMoveError("Target captured log collision")
                        image = f"{len(entries)}.post"
                        shutil.copyfile(old, stage / image)
                        _sync(stage / image)
                        entries.append(_entry(root, stage, name, image))
                        report["resource_paths"].append(name)
                        report["retained_source_logs"].append(
                            old.relative_to(root).as_posix()
                        )
                doc = {
                    "version": _VERSION,
                    "phase": "prepared",
                    "id": move_id,
                    "source": source_project,
                    "target": target_project,
                    "run_id": run_id,
                    "entries": entries,
                    "report": report,
                }
                _json(stage / "manifest.json", doc)
                _checkpoint("prepared:before_publish")
                os.rename(stage, root / JOURNAL)
                published = True
                backup._fsync_directory(root)
                _checkpoint("prepared:durable")
                doc["phase"] = "committing"
                _json(root / JOURNAL / "manifest.json", doc)
                _checkpoint("committing:durable")
            # Close original connections BEFORE replacing their inodes/sidecars.
            return _publish(root, _validate(root))
        except sqlite3.IntegrityError as exc:
            raise RunMoveError(f"Conflict; no overwrite: {exc}") from exc
        finally:
            _bypass.reset(token)
            if not published and stage.exists():
                shutil.rmtree(stage)


def recover_run_moves(*, data_dir=None):
    """Explicit offline roll-forward; return report or None when nothing pending.

    Prepared journals also roll forward (after durable committing); they never
    imply that a partially published move may be read. Unknown journals fail shut.
    """
    _local()
    root = _root(data_dir)
    with _lock(root, exclusive=True), _offline(root):
        if not (root / JOURNAL).exists():
            return None
        token = _bypass.set(True)
        try:
            doc = _validate(root)
            # Do NOT attach to half-published SQLite files/WAL. Raw hashes are
            # checked by _publish. Service/admission exclude cooperative writers.
            if doc["phase"] == "prepared":
                doc["phase"] = "committing"
                _json(root / JOURNAL / "manifest.json", doc)
            return _publish(root, doc)
        finally:
            _bypass.reset(token)
