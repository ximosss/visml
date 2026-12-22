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
Frozen source evidence and human note text are never rewritten.
Media/blob references retain their original managed paths: resource_paths in the
report MUST be included by single-project export and protected from source GC.
External Artifact references are preserved without opening checkpoint files.

Journal hashes detect damage, not authenticity against an owner of the data root.
No environment-variable bypass exists. The private ContextVar bypass is scoped to
move/recovery while holding exclusive admission and service locks.
"""

from __future__ import annotations

import contextlib
import fcntl
import json
import os
import re
import shutil
import sqlite3
import uuid
import zlib
from pathlib import Path

from visml import fs_ops, projections
from visml.admission import (
    JOURNAL as JOURNAL,
)
from visml.admission import (
    LOCK as LOCK,
)
from visml.admission import (
    PendingRunMove as PendingRunMove,
)
from visml.admission import (
    RunIdentityMoved as RunIdentityMoved,
)
from visml.admission import (
    RunMoveBusy as RunMoveBusy,
)
from visml.admission import (
    RunMoveError as RunMoveError,
)
from visml.admission import (
    admission as admission,
)
from visml.admission import (
    admission_lock as _lock,
)
from visml.admission import (
    admitted_connection as admitted_connection,
)
from visml.admission import (
    assert_no_pending_run_moves as assert_no_pending_run_moves,
)
from visml.admission import (
    check_reserved_identity as check_reserved_identity,
)
from visml.admission import (
    check_run_not_redirected as check_run_not_redirected,
)
from visml.admission import (
    internal_bypass_var as _bypass,
)
from visml.admission import (
    require_regular_file as _regular,
)
from visml.admission import (
    resolve_object_redirect as _resolve_object_redirect,
)
from visml.admission import (
    resolve_root as _root,
)
from visml.admission import (
    resolve_run_redirect as _resolve_run_redirect,
)
from visml.admission import (
    sqlite_tables as _tables,
)
from visml.admission import (
    validate_project_id as _project,
)
from visml.rollout_media import (
    decode_episode_blob,
    episode_blob_relpath,
    media_reference,
    parse_episode_blob_ref,
)
from visml.storage import dumps

_VERSION = 1


def resolve_object_redirect(project, kind, object_id, *, data_dir=None):
    return _resolve_object_redirect(
        project, kind, object_id, data_dir=data_dir, _tables_fn=_tables
    )


def resolve_run_redirect(project, run_id, *, data_dir=None):
    return _resolve_run_redirect(project, run_id, data_dir=data_dir, _tables_fn=_tables)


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
    for table in (*projections.move_copy_tables(), "vis_group_runs"):
        col = projections.run_id_column_for(table)
        if table not in tables or col not in _columns(conn, table):
            continue
        conn.execute(f'''CREATE TRIGGER IF NOT EXISTS vis_move_guard_{table}
            BEFORE INSERT ON "{table}" WHEN
            EXISTS(SELECT 1 FROM vis_run_redirects WHERE run_id=NEW."{col}")
            OR EXISTS(SELECT 1 FROM vis_move_identities WHERE run_id=NEW."{col}" AND deleted=1)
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


def _local():
    from trackio.utils import get_storage_mode, on_spaces

    if os.name != "posix" or on_spaces() or get_storage_mode() != "sqlite":
        raise RunMoveError("Only local POSIX SQLite (not Space) is supported")


@contextlib.contextmanager
def _offline(root):
    # Reuse backup safety validation without changing backup's contract.
    fs_ops.fingerprint_tree(root)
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
    fs_ops.assert_no_active_writers(conn)
    tables = _tables(conn)
    # Unknown/stale active state is deliberately not reaped by an offline move.
    checks = {
        "vis_import_jobs": "status NOT IN ('completed','cancelled')",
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
    fs_ops.fsync_directory(path.parent)


def _checkpoint(label):
    """Private fault-injection seam; never configured by an environment variable."""


def _snapshot(conn, path):
    # Backup uses a separate reader because BEGIN IMMEDIATE is held on conn.
    source = Path(conn.execute("PRAGMA database_list").fetchone()[2])
    with contextlib.closing(fs_ops.open_sqlite(source)) as reader:
        with contextlib.closing(sqlite3.connect(path)) as dest:
            reader.backup(dest)
            dest.execute("PRAGMA journal_mode=DELETE")
            fs_ops.check_sqlite_integrity(dest)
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


# Custom move handlers implemented explicitly in `_transform`.
_CUSTOM_MOVE_HANDLERS: frozenset[str] = frozenset(
    {
        "vis_data_revisions",
        "vis_group_runs",
        "run_artifact_links",
        "external_run_artifact_links",
        "vis_run_redirects",
        "vis_move_identities",
    }
)


def _dependencies(value, root, dependencies):
    if isinstance(value, list):
        for item in value:
            _dependencies(item, root, dependencies)
    elif isinstance(value, dict):
        paths = []
        try:
            media = media_reference(value)
        except ValueError as exc:
            raise RunMoveError(str(exc)) from exc
        if media is not None:
            paths.append("media/" + media)
        if value.get("managed_path"):
            paths.append(value["managed_path"])
        for name in paths:
            _relative(name)
            if not name.startswith(("media/", ".visml-resources/sha256/")):
                raise RunMoveError("Resource outside managed media/blob storage")
            path = _regular(root / name)
            dependencies[name] = fs_ops.hash_file(path)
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
    copy_tables = projections.move_copy_tables()
    auto_ids = projections.move_auto_id_tables()
    derived_move_tables = projections.move_rebuild_tables()
    reject_tables = projections.move_reject_tables()
    custom_tables = projections.move_custom_tables()
    handled = projections.move_handled_tables()
    for conn in (source, target):
        for table in _tables(conn):
            if "run_id" in _columns(conn, table) and table not in handled:
                if conn.execute(
                    f'SELECT 1 FROM "{table}" WHERE run_id=?', (run_id,)
                ).fetchone():
                    raise RunMoveError(f"Unsupported run-bound table: {table}")
    for table in sorted(reject_tables):
        col = projections.run_id_column_for(table)
        for conn in (source, target):
            if (
                table in _tables(conn)
                and col in _columns(conn, table)
                and conn.execute(
                    f'SELECT 1 FROM "{table}" WHERE "{col}"=?', (run_id,)
                ).fetchone()
            ):
                if table == "pending_uploads":
                    raise RunMoveError("Pending uploads are not movable")
                raise RunMoveError(f"Non-movable run-bound table: {table}")
    for table in sorted(custom_tables - _CUSTOM_MOVE_HANDLERS):
        col = projections.run_id_column_for(table)
        for conn in (source, target):
            if (
                table in _tables(conn)
                and col in _columns(conn, table)
                and conn.execute(
                    f'SELECT 1 FROM "{table}" WHERE "{col}"=?', (run_id,)
                ).fetchone()
            ):
                raise RunMoveError(f"Missing custom move handler for table: {table}")
    dependencies: dict[str, str] = {}
    record_ids: dict[int, int] = {}
    for table in copy_tables:
        if table not in tables:
            continue
        col = projections.run_id_column_for(table)
        rows = source.execute(
            f'SELECT * FROM "{table}" WHERE "{col}"=?', (run_id,)
        ).fetchall()
        if not rows:
            continue
        if table not in target_tables or _columns(source, table) != _columns(
            target, table
        ):
            raise RunMoveError(f"Incompatible target schema: {table}")
        if target.execute(
            f'SELECT 1 FROM "{table}" WHERE "{col}"=?', (run_id,)
        ).fetchone():
            raise RunMoveError(f"Target has orphan run data: {table}")
        for original in rows:
            row = dict(original)
            for value in row.values():
                # SQLite accepts SDK JSON bytes as BLOB even in TEXT columns,
                # and `vis_episode_payloads.payload` stores zlib-compressed JSON
                # or a `C1:<sha256>:<size>` CAS pointer under `.visml-blobs/sha256/`.
                # Decode only for scanning; preserve the original stored bytes.
                if isinstance(value, bytes):
                    if table == "vis_episode_payloads":
                        try:
                            cas_ref = parse_episode_blob_ref(value)
                        except ValueError as exc:
                            raise RunMoveError(str(exc)) from exc
                        if cas_ref is not None:
                            blob_name = episode_blob_relpath(cas_ref[0])
                            blob_path = _regular(root / blob_name)
                            if blob_path.stat().st_size != cas_ref[1]:
                                raise RunMoveError(
                                    f"Episode CAS blob size mismatch: {blob_name}"
                                )
                            blob_hash = fs_ops.hash_file(blob_path)
                            if blob_hash != cas_ref[0]:
                                raise RunMoveError(
                                    f"Episode CAS blob integrity mismatch: {blob_name}"
                                )
                            dependencies[blob_name] = blob_hash
                        try:
                            value = decode_episode_blob(value, root=root)
                        except (
                            OSError,
                            ValueError,
                            UnicodeDecodeError,
                            zlib.error,
                        ) as exc:
                            raise RunMoveError(
                                f"Corrupt episode payload in {table}: {exc}"
                            ) from exc
                    else:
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
            new_id = _insert(target, table, row, ("id",) if table in auto_ids else ())
            if table == "metrics":
                record_ids[row["id"]] = new_id
    # Destination metric IDs belong to another database. Never transplant
    # an accumulator without its prefix. Preserve the user's edits independently.
    if "vis_committed_summaries" in tables:
        cs_row = source.execute(
            "SELECT manual_summary,deleted_keys FROM vis_committed_summaries WHERE run_id=?",
            (run_id,),
        ).fetchone()
        if cs_row:
            from visml.committed_summary import sync_committed_summary

            summary, stats = sync_committed_summary(
                target,
                run_id,
                metric_defs=json.loads(state["metric_defs"]),
                is_shared=state["source"] == "sdk-shared",
                manual_summary=json.loads(cs_row["manual_summary"]),
                deleted_keys=set(json.loads(cs_row["deleted_keys"])),
            )
            target.execute(
                "UPDATE vis_run_state SET summary=?,reducer_state=? WHERE run_id=?",
                (dumps(summary), dumps(stats), run_id),
            )
    for table in sorted(derived_move_tables):
        if table in tables:
            col = projections.run_id_column_for(table)
            source.execute(f'DELETE FROM "{table}" WHERE "{col}"=?', (run_id,))
    # Copy all children before deleting any parents. In particular deleting a
    # resource import cascades to its resources when foreign keys are enabled.
    for table in reversed(copy_tables):
        if table in tables:
            col = projections.run_id_column_for(table)
            source.execute(f'DELETE FROM "{table}" WHERE "{col}"=?', (run_id,))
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
    return fs_ops.hash_file(_regular(path))


def _entry(root, stage, name, image, before_image=None):
    path = root / name
    return {
        "path": name,
        "before": _hash_or_none(path),
        "after": fs_ops.hash_file(stage / image),
        "image": image,
        "pre_image": before_image,
        "pre_hash": fs_ops.hash_file(stage / before_image) if before_image else None,
        "sidecars": {
            suffix: _hash_or_none(Path(str(path) + suffix))
            for suffix in ("-wal", "-shm", "-journal")
        }
        if before_image
        else {},
    }


def _validate(root):
    stage = fs_ops.safe_path(root / JOURNAL)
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
                if fs_ops.hash_file(_regular(stage / entry[key])) != value:
                    raise RunMoveError("Damaged journal image")
        _relative(entry["path"])
        fs_ops.safe_path(root / entry["path"])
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
            fs_ops.safe_path(dest.parent)
            temp = stage / "publish.tmp"
            if temp.exists():
                _regular(temp)
            shutil.copyfile(stage / entry["image"], temp)
            _sync(temp)
            _checkpoint(f"publish:{index}:before_replace")
            os.replace(temp, dest)
            _checkpoint(f"publish:{index}:after_replace")
            fs_ops.fsync_directory(dest.parent)
            _checkpoint(f"publish:{index}:after_fsync")
        for suffix in entry["sidecars"]:
            sidecar = Path(str(dest) + suffix)
            if sidecar.exists():
                _regular(sidecar).unlink()
                fs_ops.fsync_directory(dest.parent)
                _checkpoint(f"publish:{index}:remove{suffix}")
        # Persist newly created run/project directory entries too.
        parent = dest.parent
        while parent != root:
            parent = parent.parent
            fs_ops.fsync_directory(parent)
    _checkpoint("complete:before_archive")
    archive = root / (JOURNAL + "-done-" + doc["id"])
    if archive.exists():
        raise RunMoveError("Completed journal archive collision")
    os.rename(stage, archive)
    fs_ops.fsync_directory(root)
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
        ep_spool = root / "inbox" / "episodes"
        if ep_spool.is_dir() and any(
            p.name.endswith(".epbatch") and not p.name.startswith(".")
            for p in ep_spool.iterdir()
            if p.is_file()
        ):
            raise RunMoveError(
                "Replay the local episode spool before moving; pending episodes must not be stranded"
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
                    conn = fs_ops.open_sqlite(_regular(path), "rw")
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
                        fs_ops.open_sqlite(stage / "0.post", "rw")
                    ) as source,
                    contextlib.closing(
                        fs_ops.open_sqlite(stage / "1.post", "rw")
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
                    fs_ops.check_sqlite_integrity(source)
                    fs_ops.check_sqlite_integrity(target)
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
                fs_ops.fsync_directory(root)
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
