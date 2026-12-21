"""Project-local migrations and transactions; never changes Trackio user_version."""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
import warnings
from collections.abc import Callable
from pathlib import Path
from typing import Any

from visml.admission import (
    Conflict,
    admission,
    assert_no_pending_run_moves,
)
from visml.projections import (
    cleanup_run_tables,
    ensure_mutation_tracker,
    ensure_rollout_trackers,
)

__all__ = [
    "Conflict",
    "SCHEMA",
    "StaleWrite",
    "data_root",
    "db",
    "delete_run_extensions",
    "delete_run_files",
    "detect_filesystem",
    "digest",
    "dumps",
    "ensure_db_instance",
    "migrate",
    "project_path",
    "read_db_instance",
    "read_run_instance_generations",
    "register_commit_hook",
    "register_run_cleanup",
    "rotate_db_instance",
    "uid",
]

_MIGRATED_LOCK = threading.Lock()
_MIGRATED_DBS: set[tuple[str, int]] = set()
_MIGRATED_DBS_MAX = 512

_FS_DETECT_LOCK = threading.Lock()
_FS_DETECT_CACHE: dict[int, dict[str, Any]] = {}
_FS_WARNED_DEVS: set[int] = set()
_NETWORK_FS_TYPES = frozenset(
    {
        "nfs",
        "nfs4",
        "lustre",
        "cifs",
        "smb",
        "smb2",
        "smb3",
        "smbfs",
        "afs",
        "ceph",
        "gpfs",
        "glusterfs",
        "beegfs",
        "panfs",
        "pvfs2",
        "orangefs",
        "weka",
        "wekafs",
        "9p",
        "ncpfs",
        "coda",
        "ocfs2",
        "gfs",
        "gfs2",
        "webdav",
        "afpfs",
        "osxfuse",
        "macfuse",
    }
)
_NETWORK_FS_PREFIXES = (
    "nfs",
    "smb",
    "cifs",
    "lustre",
    "gpfs",
    "ceph",
    "fuse.sshfs",
    "fuse.s3fs",
    "fuse.gcsfuse",
    "fuse.rclone",
    "fuse.glusterfs",
    "fuse.ceph",
    "fuse.lustre",
)


def _is_network_fstype(fstype: str) -> bool:
    norm = fstype.strip().lower()
    if not norm or norm == "unknown":
        return False
    return norm in _NETWORK_FS_TYPES or norm.startswith(_NETWORK_FS_PREFIXES)


def _detect_mount_fstype(target: Path) -> tuple[str, str | None]:
    resolved_str = str(target)
    best_mp: str | None = None
    best_fs = "unknown"
    if sys.platform.startswith("linux"):
        try:
            with open("/proc/mounts", encoding="utf-8", errors="replace") as handle:
                for line in handle:
                    parts = line.split()
                    if len(parts) < 3:
                        continue
                    mp = parts[1].replace("\\040", " ").replace("\\011", "\t")
                    fstype = parts[2]
                    if resolved_str == mp or (
                        mp == "/" or resolved_str.startswith(mp.rstrip("/") + "/")
                    ):
                        if best_mp is None or len(mp) > len(best_mp):
                            best_mp = mp
                            best_fs = fstype
        except OSError:
            pass
        return best_fs, best_mp
    if sys.platform == "darwin":
        try:
            out = subprocess.check_output(
                ["mount"], text=True, stderr=subprocess.DEVNULL, timeout=2
            )
            for line in out.splitlines():
                on_idx = line.find(" on ")
                paren_idx = line.rfind(" (")
                if on_idx < 0 or paren_idx <= on_idx:
                    continue
                mp = line[on_idx + 4 : paren_idx]
                opts = line[paren_idx + 2 :].rstrip(")")
                fstype = opts.split(",", 1)[0].strip()
                if resolved_str == mp or (
                    mp == "/" or resolved_str.startswith(mp.rstrip("/") + "/")
                ):
                    if best_mp is None or len(mp) > len(best_mp):
                        best_mp = mp
                        best_fs = fstype
        except (OSError, subprocess.SubprocessError):
            pass
    return best_fs, best_mp


def detect_filesystem(path: Path | None = None) -> dict[str, Any]:
    """Detect filesystem type for `path` (default `data_root()`), cached per `st_dev`."""
    target = (data_root() if path is None else Path(path)).expanduser()
    while not target.exists() and target != target.parent:
        target = target.parent
    try:
        resolved = target.resolve()
        dev = os.stat(resolved).st_dev
    except OSError:
        return {"fstype": "unknown", "is_network_fs": False, "mount_point": None}
    with _FS_DETECT_LOCK:
        cached = _FS_DETECT_CACHE.get(dev)
    if cached is not None:
        return dict(cached)
    fstype, mount_point = _detect_mount_fstype(resolved)
    info: dict[str, Any] = {
        "fstype": fstype,
        "is_network_fs": _is_network_fstype(fstype),
        "mount_point": mount_point,
    }
    with _FS_DETECT_LOCK:
        if len(_FS_DETECT_CACHE) >= 128:
            _FS_DETECT_CACHE.clear()
        _FS_DETECT_CACHE[dev] = info
    return dict(info)


_HOOKS_LOCK = threading.Lock()
_COMMIT_HOOKS: list[Callable[[str, str | None], None]] = []
_RUN_CLEANUP_HOOKS: list[Callable[[sqlite3.Cursor, str, set[str]], None]] = []
_EXTRA_RUN_CLEANUP_TABLES: list[str] = []


def register_commit_hook(hook: Callable[[str, str | None], None]) -> None:
    """Register a callback invoked after a non-readonly DB commit: hook(project, section)."""
    with _HOOKS_LOCK:
        if hook not in _COMMIT_HOOKS:
            _COMMIT_HOOKS.append(hook)


def register_run_cleanup(
    cleanup: str | Callable[[sqlite3.Cursor, str, set[str]], None],
) -> None:
    """Register an extra derived table name (with run_id column) or cleanup callback."""
    with _HOOKS_LOCK:
        if isinstance(cleanup, str):
            if cleanup not in _EXTRA_RUN_CLEANUP_TABLES:
                _EXTRA_RUN_CLEANUP_TABLES.append(cleanup)
        elif cleanup not in _RUN_CLEANUP_HOOKS:
            _RUN_CLEANUP_HOOKS.append(cleanup)


def read_db_instance(conn: sqlite3.Connection) -> str:
    """Read the persistent DB instance identifier without mutating a readonly connection."""
    has_table = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_db_instance'"
    ).fetchone()
    if not has_table:
        return ""
    row = conn.execute("SELECT instance_id FROM vis_db_instance WHERE id=1").fetchone()
    return str(row[0]) if row and row[0] else ""


def ensure_db_instance(conn: sqlite3.Connection) -> str:
    """Ensure this project DB has a persistent instance identifier and return it."""
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_db_instance("
        "id INTEGER PRIMARY KEY CHECK(id=1), instance_id TEXT NOT NULL, rotated_at REAL NOT NULL)"
    )
    row = conn.execute("SELECT instance_id FROM vis_db_instance WHERE id=1").fetchone()
    if row and row[0]:
        return str(row[0])
    instance_id = uid("dbinst")
    conn.execute(
        "INSERT OR IGNORE INTO vis_db_instance(id, instance_id, rotated_at) VALUES(1, ?, ?)",
        (instance_id, time.time()),
    )
    row = conn.execute("SELECT instance_id FROM vis_db_instance WHERE id=1").fetchone()
    return str(row[0]) if row and row[0] else instance_id


def rotate_db_instance(conn: sqlite3.Connection) -> str:
    """Assign a brand-new persistent instance identifier (e.g. after backup restore)."""
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_db_instance("
        "id INTEGER PRIMARY KEY CHECK(id=1), instance_id TEXT NOT NULL, rotated_at REAL NOT NULL)"
    )
    instance_id = uid("dbinst")
    conn.execute(
        "INSERT INTO vis_db_instance(id, instance_id, rotated_at) VALUES(1, ?, ?) "
        "ON CONFLICT(id) DO UPDATE SET instance_id=excluded.instance_id, rotated_at=excluded.rotated_at",
        (instance_id, time.time()),
    )
    return instance_id


def read_run_instance_generations(
    conn: sqlite3.Connection, run_ids: list[str] | tuple[str, ...]
) -> dict[str, int]:
    """Read per-run recreation generations (0 if never deleted/recreated)."""
    if not run_ids:
        return {}
    has_table = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_run_instances'"
    ).fetchone()
    if not has_table:
        return {rid: 0 for rid in run_ids}
    placeholders = ",".join("?" for _ in run_ids)
    rows = conn.execute(
        f"SELECT run_id, generation FROM vis_run_instances WHERE run_id IN ({placeholders})",
        tuple(run_ids),
    ).fetchall()
    found = {str(r[0]): int(r[1]) for r in rows}
    return {rid: found.get(rid, 0) for rid in run_ids}


class StaleWrite(ValueError):
    """A queued local batch no longer belongs to this database or run."""


def bind_writer(conn: sqlite3.Connection, run_id: str) -> str:
    """Capture identity in the registration transaction, including pre-instance v7 DBs."""
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_run_instances("
        "run_id TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 0)"
    )
    instance = ensure_db_instance(conn)
    generation = read_run_instance_generations(conn, [run_id])[run_id]
    return f"{instance}:{generation}"


def validate_writer(conn: sqlite3.Connection, run_id: str, token: str) -> None:
    """Check after BEGIN IMMEDIATE, before configuration, producer or fact writes.

    Empty tokens identify legacy fragments, distinct from a direct native write.
    They can populate a plain Trackio run, never a managed or retired identity.
    """
    instance = read_db_instance(conn)
    generation = read_run_instance_generations(conn, [run_id])[run_id]
    managed = (
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_run_state'"
        ).fetchone()
        and conn.execute(
            "SELECT 1 FROM vis_run_state WHERE run_id=?", (run_id,)
        ).fetchone()
    )
    if token:
        if managed and instance and token == f"{instance}:{generation}":
            return
    elif not managed and not generation:
        return
    raise StaleWrite("Local batch has no matching run instance")


SCHEMA = """
CREATE TABLE IF NOT EXISTS vis_migrations(version INTEGER PRIMARY KEY, checksum TEXT NOT NULL, applied_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS vis_run_state(
 run_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'running', exit_code INTEGER,
 tags TEXT NOT NULL DEFAULT '[]', summary TEXT NOT NULL DEFAULT '{}', metric_defs TEXT NOT NULL DEFAULT '{}',
 notes TEXT NOT NULL DEFAULT '', started_at REAL NOT NULL, finished_at REAL,
 provenance TEXT NOT NULL DEFAULT '{}', source TEXT NOT NULL DEFAULT 'sdk');
CREATE TABLE IF NOT EXISTS vis_metric_origins(run_id TEXT NOT NULL, metric_key TEXT NOT NULL, file TEXT, line INTEGER,
 PRIMARY KEY(run_id,metric_key));
CREATE TABLE IF NOT EXISTS vis_data_revisions(run_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS vis_groups(id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, objective_metric TEXT,
 goal TEXT CHECK(goal IN ('min','max')), replicate_key TEXT, meta TEXT NOT NULL DEFAULT '{}', created_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS vis_group_runs(group_id TEXT NOT NULL REFERENCES vis_groups(id) ON DELETE CASCADE,
 run_id TEXT NOT NULL, PRIMARY KEY(group_id,run_id));
CREATE TABLE IF NOT EXISTS vis_pages(id TEXT PRIMARY KEY, metric_key TEXT NOT NULL, identity TEXT NOT NULL,
 runs TEXT NOT NULL, view TEXT NOT NULL DEFAULT '{}', thread_id TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'open', position INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1,
 opened_at REAL NOT NULL, closed_at REAL);
CREATE UNIQUE INDEX IF NOT EXISTS vis_open_page_identity ON vis_pages(identity) WHERE status='open';
CREATE TABLE IF NOT EXISTS vis_threads(id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS vis_context_snapshots(id TEXT PRIMARY KEY, page_id TEXT NOT NULL,
 hash TEXT NOT NULL, payload TEXT NOT NULL, created_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS vis_turns(id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, request_key TEXT NOT NULL,
 snapshot_id TEXT NOT NULL, status TEXT NOT NULL, agent TEXT NOT NULL, created_at REAL NOT NULL, finished_at REAL,
 UNIQUE(thread_id,request_key));
CREATE UNIQUE INDEX IF NOT EXISTS vis_one_active_turn ON vis_turns(thread_id)
 WHERE status IN ('queued','starting','running','waiting_permission','cancelling');
CREATE TABLE IF NOT EXISTS vis_thread_events(thread_id TEXT NOT NULL, seq INTEGER NOT NULL, turn_id TEXT,
 type TEXT NOT NULL, payload TEXT NOT NULL, ts REAL NOT NULL, PRIMARY KEY(thread_id,seq));
CREATE TABLE IF NOT EXISTS vis_permissions(id TEXT PRIMARY KEY, turn_id TEXT NOT NULL, payload TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending', decision TEXT, expires_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS vis_metric_cards(id TEXT PRIMARY KEY, metric_key TEXT NOT NULL,
 source_identity TEXT NOT NULL, payload TEXT NOT NULL, created_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS vis_analyses(id TEXT PRIMARY KEY, page_id TEXT NOT NULL, snapshot_id TEXT NOT NULL,
 payload TEXT NOT NULL, created_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS vis_imports(source TEXT PRIMARY KEY, run_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
 report TEXT NOT NULL, imported_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS vis_project_info(id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS vis_metrics_insert AFTER INSERT ON metrics BEGIN
 INSERT INTO vis_data_revisions VALUES(NEW.run_id,1) ON CONFLICT(run_id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS vis_metrics_update AFTER UPDATE ON metrics BEGIN
 INSERT INTO vis_data_revisions VALUES(NEW.run_id,1) ON CONFLICT(run_id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS vis_metrics_delete AFTER DELETE ON metrics BEGIN
 INSERT INTO vis_data_revisions VALUES(OLD.run_id,1) ON CONFLICT(run_id) DO UPDATE SET revision=revision+1;
END;
"""


def dumps(value) -> str:
    return json.dumps(
        value,
        ensure_ascii=False,
        allow_nan=False,
        sort_keys=True,
        separators=(",", ":"),
    )


def digest(value) -> str:
    return hashlib.sha256(dumps(value).encode()).hexdigest()


def uid(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex}"


_RUNTIME_SCHEMA = frozenset(
    {
        "vis_db_instance",
        "vis_run_instances",
        "vis_metrics_mutations",
        "vis_metrics_mut_update",
        "vis_metrics_mut_delete",
        "vis_metrics_mut_backfill",
        "idx_metrics_run_id_cursor",
        "idx_vis_metric_producers_run",
        "vis_trace_clock",
        "vis_trace_run_clocks",
        "vis_metrics_tbl_insert",
        "vis_table_record_ids",
        "vis_table_ptr_watermarks",
        "vis_metrics_tbl_ptr_insert",
        "vis_episode_payloads",
        "vis_episode_payloads_run",
        "vis_episodes_payload_delete",
        "idx_vis_episodes_run_id_cursor",
    }
)


def _ensure_runtime_schema(conn: sqlite3.Connection) -> None:
    """Install additive runtime identity/tracker/index objects outside v1–v7 checksums."""
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_db_instance("
        "id INTEGER PRIMARY KEY CHECK(id=1), instance_id TEXT NOT NULL, rotated_at REAL NOT NULL)"
    )
    conn.execute(
        "INSERT OR IGNORE INTO vis_db_instance(id, instance_id, rotated_at) VALUES(1, ?, ?)",
        (uid("dbinst"), time.time()),
    )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_run_instances("
        "run_id TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 0)"
    )
    ensure_mutation_tracker(conn)
    ensure_rollout_trackers(conn)
    if any(col[1] == "run_id" for col in conn.execute("PRAGMA table_info(metrics)")):
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_metrics_run_id_cursor "
            "ON metrics(run_id, id)"
        )
    if conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_metric_producers'"
    ).fetchone():
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_vis_metric_producers_run "
            "ON vis_metric_producers(run_id)"
        )
    if conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_episodes'"
    ).fetchone():
        conn.execute(
            """CREATE TABLE IF NOT EXISTS vis_episode_payloads(
                episode_id TEXT PRIMARY KEY,
                run_id TEXT NOT NULL,
                payload BLOB NOT NULL
            ) WITHOUT ROWID"""
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS vis_episode_payloads_run "
            "ON vis_episode_payloads(run_id)"
        )
        conn.execute(
            "CREATE TRIGGER IF NOT EXISTS vis_episodes_payload_delete "
            "AFTER DELETE ON vis_episodes BEGIN "
            "DELETE FROM vis_episode_payloads WHERE episode_id = OLD.id; "
            "END"
        )
    if conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_committed_summaries'"
    ).fetchone() and not any(
        col[1] == "mutation_seq"
        for col in conn.execute("PRAGMA table_info(vis_committed_summaries)")
    ):
        conn.execute(
            "ALTER TABLE vis_committed_summaries ADD COLUMN mutation_seq INTEGER NOT NULL DEFAULT -1"
        )


def migrate(conn: sqlite3.Connection):
    checksum = hashlib.sha256(SCHEMA.encode()).hexdigest()
    has_migrations = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_migrations'"
    ).fetchone()
    if has_migrations:
        previous = conn.execute(
            "SELECT checksum FROM vis_migrations WHERE version=1"
        ).fetchone()
        if previous and previous[0] != checksum:
            raise RuntimeError(
                "Vis-ML migration checksum mismatch; do not edit applied migrations"
            )
        if (
            previous
            and conn.execute("SELECT 1 FROM vis_migrations WHERE version=7").fetchone()
        ):
            _ensure_runtime_schema(conn)
            return
    # Executescript commits implicitly: execute statements individually to preserve caller's transaction.
    conn.execute("SAVEPOINT vis_migrate")
    try:
        statement = ""
        for line in SCHEMA.splitlines():
            statement += line + "\n"
            if sqlite3.complete_statement(statement):
                conn.execute(statement)
                statement = ""
        previous = conn.execute(
            "SELECT checksum FROM vis_migrations WHERE version=1"
        ).fetchone()
        if previous and previous[0] != checksum:
            raise RuntimeError(
                "Vis-ML migration checksum mismatch; do not edit applied migrations"
            )
        if not previous:
            # Backfill revisions for any pre-existing metrics rows in raw Trackio DBs
            # upgraded to Vis-ML for the first time, before v4 seeds vis_revision_clock.
            if conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='metrics'"
            ).fetchone():
                conn.execute(
                    "INSERT OR IGNORE INTO vis_data_revisions(run_id, revision) "
                    "SELECT DISTINCT run_id, 1 FROM metrics"
                )
            conn.execute(
                "INSERT OR IGNORE INTO vis_migrations VALUES(1,?,?)",
                (checksum, time.time()),
            )
        if not conn.execute("SELECT 1 FROM vis_migrations WHERE version=2").fetchone():
            conn.execute(
                "ALTER TABLE vis_run_state ADD COLUMN reducer_state TEXT NOT NULL DEFAULT '{}'"
            )
            conn.execute(
                "CREATE TABLE vis_query_cache(kind TEXT PRIMARY KEY, watermark TEXT NOT NULL, payload TEXT NOT NULL)"
            )
            conn.execute(
                "INSERT INTO vis_migrations VALUES(2,?,?)",
                ("reducer-state-and-query-cache-v1", time.time()),
            )
        if not conn.execute("SELECT 1 FROM vis_migrations WHERE version=3").fetchone():
            conn.execute(
                "CREATE TABLE vis_run_attempts(id INTEGER PRIMARY KEY,run_id TEXT NOT NULL,started_at REAL NOT NULL,provenance TEXT NOT NULL)"
            )
            conn.execute(
                "CREATE INDEX vis_run_attempts_run ON vis_run_attempts(run_id)"
            )
            conn.execute(
                "INSERT INTO vis_migrations VALUES(3,?,?)",
                ("append-only-run-source-attempts-v1", time.time()),
            )
        if not conn.execute("SELECT 1 FROM vis_migrations WHERE version=4").fetchone():
            conn.execute(
                "CREATE TABLE vis_revision_clock(id INTEGER PRIMARY KEY CHECK(id=1),value INTEGER NOT NULL)"
            )
            conn.execute(
                "INSERT INTO vis_revision_clock SELECT 1,COALESCE(MAX(revision),0) FROM vis_data_revisions"
            )
            for operation, which in [
                ("insert", "NEW"),
                ("update", "NEW"),
                ("delete", "OLD"),
            ]:
                conn.execute(f"DROP TRIGGER vis_metrics_{operation}")
                conn.execute(f"""CREATE TRIGGER vis_metrics_{operation} AFTER {operation.upper()} ON metrics BEGIN
                    UPDATE vis_revision_clock SET value=value+1 WHERE id=1;
                    INSERT INTO vis_data_revisions(run_id,revision) VALUES({which}.run_id,(SELECT value FROM vis_revision_clock WHERE id=1))
                    ON CONFLICT(run_id) DO UPDATE SET revision=excluded.revision;
                END""")
            conn.execute(
                "INSERT INTO vis_migrations VALUES(4,?,?)",
                ("project-monotonic-revision-clock-v1", time.time()),
            )
        if not conn.execute("SELECT 1 FROM vis_migrations WHERE version=5").fetchone():
            conn.execute(
                "CREATE TABLE vis_shared_state(run_id TEXT PRIMARY KEY,finish_exit_code INTEGER)"
            )
            conn.execute(
                "CREATE TABLE vis_run_producers(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,label TEXT NOT NULL,pid INTEGER NOT NULL,identity TEXT NOT NULL,is_primary INTEGER NOT NULL,is_finisher INTEGER NOT NULL,status TEXT NOT NULL,started_at REAL NOT NULL,last_seen REAL NOT NULL,finished_at REAL,config TEXT NOT NULL,provenance TEXT NOT NULL,write_failures INTEGER NOT NULL DEFAULT 0)"
            )
            conn.execute(
                "CREATE UNIQUE INDEX vis_live_producer_label ON vis_run_producers(run_id,label) WHERE status='running'"
            )
            conn.execute(
                "CREATE INDEX vis_run_producers_run ON vis_run_producers(run_id)"
            )
            conn.execute(
                "CREATE TABLE vis_metric_producers(log_id TEXT PRIMARY KEY,run_id TEXT NOT NULL,producer_id TEXT NOT NULL)"
            )
            conn.execute(
                "INSERT INTO vis_migrations VALUES(5,?,?)",
                ("local-shared-producers-v1", time.time()),
            )
        if not conn.execute("SELECT 1 FROM vis_migrations WHERE version=6").fetchone():
            conn.execute("""CREATE TABLE IF NOT EXISTS vis_episodes(
                id TEXT PRIMARY KEY, run_id TEXT NOT NULL, step INTEGER NOT NULL,
                split TEXT NOT NULL, sample_id TEXT NOT NULL, sampling_group TEXT,
                sample_index INTEGER NOT NULL, identity TEXT NOT NULL UNIQUE,
                reward REAL, reward_components TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status IN ('normal','error','timeout','truncated')),
                num_turns INTEGER NOT NULL, num_tokens INTEGER NOT NULL,
                payload TEXT NOT NULL, created_at REAL NOT NULL)""")
            conn.execute("""CREATE INDEX IF NOT EXISTS vis_episodes_run_step
                ON vis_episodes(run_id,step,split)""")
            conn.execute("""CREATE INDEX IF NOT EXISTS vis_episodes_sample
                ON vis_episodes(sample_id,step,run_id)""")
            conn.execute("""CREATE INDEX IF NOT EXISTS vis_episodes_reward
                ON vis_episodes(reward,id)""")
            conn.execute(
                "INSERT INTO vis_migrations VALUES(6,?,?)",
                ("episodes-v1", time.time()),
            )
        if not conn.execute("SELECT 1 FROM vis_migrations WHERE version=7").fetchone():
            conn.execute(
                "CREATE TABLE IF NOT EXISTS vis_layouts("
                "id TEXT PRIMARY KEY,payload TEXT NOT NULL,revision INTEGER NOT NULL,updated_at REAL NOT NULL)"
            )
            conn.execute(
                "CREATE TABLE IF NOT EXISTS vis_resource_imports("
                "run_id TEXT NOT NULL,id TEXT NOT NULL,manifest_hash TEXT NOT NULL,"
                "source TEXT NOT NULL,report TEXT NOT NULL,created_at REAL NOT NULL,"
                "PRIMARY KEY(run_id,id))"
            )
            conn.execute(
                "CREATE TABLE IF NOT EXISTS vis_resources("
                "run_id TEXT NOT NULL,id TEXT NOT NULL,manifest_id TEXT NOT NULL,"
                "payload TEXT NOT NULL,bound_record_id INTEGER,metric_key TEXT,"
                "PRIMARY KEY(run_id,id),UNIQUE(run_id,bound_record_id,metric_key),"
                "FOREIGN KEY(run_id,manifest_id) REFERENCES vis_resource_imports(run_id,id) ON DELETE CASCADE)"
            )
            conn.execute(
                "INSERT INTO vis_migrations VALUES(7,?,?)",
                ("layouts-resource-catalog-v1", time.time()),
            )
        _ensure_runtime_schema(conn)
        conn.execute("RELEASE vis_migrate")
    except BaseException:
        conn.execute("ROLLBACK TO vis_migrate")
        conn.execute("RELEASE vis_migrate")
        raise


def data_root() -> Path:
    from trackio.utils import TRACKIO_DIR

    return Path(TRACKIO_DIR).expanduser().resolve()


def project_path(project: str, *, must_exist=True) -> Path:
    from trackio.project_rules import get_project_db_path, validate_project_name

    validate_project_name(project)
    # Avoid upstream canonicalization collisions: Vis-ML uses canonical project IDs.
    import re

    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,119}", project):
        raise ValueError(
            "Project ID must be 1–120 ASCII letters, digits, _ or -, starting with a letter/digit"
        )
    assert_no_pending_run_moves(data_dir=data_root())
    path = get_project_db_path(project, data_dir=data_root())
    if must_exist and not path.is_file():
        raise FileNotFoundError(f"Project not found: {project}")
    return path


@contextlib.contextmanager
def db(
    project: str,
    *,
    readonly: bool = False,
    section: str | None = None,
    busy_timeout_ms: int = 15000,
    streaming_scan: bool = False,
):
    from visml import read_guard

    with admission(data_dir=data_root()):
        path = project_path(project)
        try:
            st_info = os.stat(path)
            st_ino = st_info.st_ino
            st_dev = st_info.st_dev
        except OSError:
            st_ino = 0
            st_dev = 0
        db_key = (str(path), st_ino)

        fs_info = detect_filesystem(path.parent)
        is_network_fs = bool(fs_info.get("is_network_fs"))
        if is_network_fs:
            should_warn = False
            with _FS_DETECT_LOCK:
                if st_dev not in _FS_WARNED_DEVS:
                    _FS_WARNED_DEVS.add(st_dev)
                    should_warn = True
            if should_warn:
                warnings.warn(
                    f"Vis-ML data directory ({path.parent}) is on a network filesystem "
                    f"({fs_info.get('fstype')}); disabling SQLite mmap (mmap_size=0). "
                    "For best reliability and speed on clusters, place TRACKIO_DIR on local NVMe.",
                    RuntimeWarning,
                    stacklevel=2,
                )

        with _MIGRATED_LOCK:
            already_migrated = st_ino != 0 and db_key in _MIGRATED_DBS

        conn = sqlite3.connect(path, timeout=max(0.05, busy_timeout_ms / 1000.0))
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute(f"PRAGMA busy_timeout={int(busy_timeout_ms)}")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA temp_store=MEMORY")
        if streaming_scan:
            conn.execute("PRAGMA cache_size=-16000")
            conn.execute("PRAGMA mmap_size=0")
        elif is_network_fs:
            conn.execute("PRAGMA cache_size=-64000")
            conn.execute("PRAGMA mmap_size=0")
        else:
            conn.execute("PRAGMA cache_size=-64000")
            conn.execute("PRAGMA mmap_size=268435456")
        try:
            if not already_migrated:
                # Preserve applied migrations, including migration 7 (and any newer migrations).
                schema_names = {
                    row[0] for row in conn.execute("SELECT name FROM sqlite_master")
                }
                has_v7 = "vis_migrations" in schema_names and bool(
                    conn.execute(
                        "SELECT 1 FROM vis_migrations WHERE version=7"
                    ).fetchone()
                )
                needs_summary_col = (
                    "vis_committed_summaries" in schema_names
                    and not any(
                        col[1] == "mutation_seq"
                        for col in conn.execute(
                            "PRAGMA table_info(vis_committed_summaries)"
                        )
                    )
                )
                needs_rollout_upgrade = (
                    "traces" in schema_names
                    and "idx_traces_run_id_cursor" not in schema_names
                ) or any(
                    "excluded.epoch" not in (row[0] or "")
                    for row in conn.execute(
                        "SELECT sql FROM sqlite_master WHERE type='trigger' "
                        "AND name IN ('vis_watch_run_traces_insert', 'vis_watch_run_vis_episodes_insert')"
                    )
                )
                migrated_ok = True
                if not has_v7:
                    conn.execute("BEGIN IMMEDIATE")
                    migrate(conn)
                    conn.commit()
                elif (
                    not (_RUNTIME_SCHEMA <= schema_names)
                    or needs_summary_col
                    or needs_rollout_upgrade
                ):
                    try:
                        if readonly:
                            conn.execute("PRAGMA busy_timeout=50")
                        conn.execute("BEGIN IMMEDIATE")
                        _ensure_runtime_schema(conn)
                        conn.commit()
                    except sqlite3.OperationalError:
                        if conn.in_transaction:
                            conn.rollback()
                        if not readonly:
                            raise
                        migrated_ok = False
                    finally:
                        if readonly:
                            conn.execute(f"PRAGMA busy_timeout={int(busy_timeout_ms)}")
                if migrated_ok and st_ino != 0:
                    with _MIGRATED_LOCK:
                        if len(_MIGRATED_DBS) >= _MIGRATED_DBS_MAX:
                            _MIGRATED_DBS.clear()
                        _MIGRATED_DBS.add(db_key)
            if readonly:
                read_guard.install_progress_handler(conn)
            yield conn
            if not readonly:
                conn.commit()
                if section != "cache":
                    with _HOOKS_LOCK:
                        hooks = tuple(_COMMIT_HOOKS)
                    for hook in hooks:
                        hook(project, section)
        except BaseException:
            if not readonly:
                conn.rollback()
            raise
        finally:
            read_guard.clear_progress_handler(conn)
            conn.close()


def delete_run_extensions(cursor, run_id: str):
    with _HOOKS_LOCK:
        extra_tables = tuple(_EXTRA_RUN_CLEANUP_TABLES)
        hooks = tuple(_RUN_CLEANUP_HOOKS)
    cleanup_run_tables(cursor, run_id, extra_tables=extra_tables, hooks=hooks)


def delete_run_files(project, run_id):
    """Best-effort cleanup, pinned to no-follow directory FDs (never a sibling target)."""
    import re
    import shutil
    import stat
    import warnings

    if (
        not isinstance(run_id, str)
        or run_id in ("", ".", "..")
        or Path(run_id).name != run_id
        or "\\" in run_id
        or "\0" in run_id
        or not isinstance(project, str)
        or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,119}", project)
    ):
        return
    path = data_root() / "runs" / project / run_id
    try:
        if not shutil.rmtree.avoids_symlink_attacks:
            raise OSError("Safe descriptor-relative directory cleanup is unavailable")
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        with contextlib.ExitStack() as stack:
            base_fd = os.open(data_root().resolve() / "runs", flags)
            stack.callback(os.close, base_fd)
            project_fd = os.open(project, flags, dir_fd=base_fd)
            stack.callback(os.close, project_fd)
            mode = os.stat(run_id, dir_fd=project_fd, follow_symlinks=False).st_mode
            if stat.S_ISLNK(mode):
                os.unlink(run_id, dir_fd=project_fd)
            elif stat.S_ISDIR(mode):
                shutil.rmtree(run_id, dir_fd=project_fd)
    except FileNotFoundError:
        pass
    except OSError as exc:
        warnings.warn(
            f"Run was deleted but captured logs need manual cleanup: {path}: {exc}",
            RuntimeWarning,
        )
