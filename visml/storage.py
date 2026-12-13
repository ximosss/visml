"""Project-local migrations and transactions; never changes Trackio user_version."""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import sqlite3
import threading
import time
import uuid
from collections.abc import Callable
from pathlib import Path

from visml.admission import (
    Conflict,
    admission,
    assert_no_pending_run_moves,
)

__all__ = [
    "Conflict",
    "SCHEMA",
    "data_root",
    "db",
    "delete_run_extensions",
    "delete_run_files",
    "digest",
    "dumps",
    "migrate",
    "project_path",
    "register_commit_hook",
    "register_run_cleanup",
    "uid",
]

_MIGRATED_LOCK = threading.Lock()
_MIGRATED_DBS: set[tuple[str, int]] = set()
_MIGRATED_DBS_MAX = 512

_HOOKS_LOCK = threading.Lock()
_COMMIT_HOOKS: list[Callable[[str, str | None], None]] = []
_RUN_CLEANUP_HOOKS: list[Callable[[sqlite3.Cursor, str, set[str]], None]] = []
_RUN_EXTENSION_TABLES: list[str] = [
    # Core factual / domain tables owned by storage migrations v1-v7:
    "vis_group_runs",
    "vis_metric_origins",
    "vis_run_state",
    "vis_data_revisions",
    "vis_run_attempts",
    "vis_imports",
    "vis_shared_state",
    "vis_run_producers",
    "vis_metric_producers",
    "vis_episodes",
    "vis_import_jobs",
    "vis_resource_imports",
    "vis_resources",
    # Fact change trackers:
    "vis_metrics_mutations",
    "vis_table_revisions",
]
# Derived projection tables registered by owning modules; also listed here as fallback
# so offline delete_run never leaves orphan rows even before projection modules are imported.
_DEFAULT_PROJECTION_TABLES: tuple[str, ...] = (
    "vis_series_cache",
    "vis_series_cache_runs",
    "vis_run_catalog_meta",
    "vis_run_catalog_keys",
    "vis_run_table_catalog",
    "vis_run_table_meta",
    "vis_table_rows",
    "vis_table_key_columns",
    "vis_run_agg_meta",
)


def register_commit_hook(hook: Callable[[str, str | None], None]) -> None:
    """Register a callback invoked after a non-readonly DB commit: hook(project, section)."""
    with _HOOKS_LOCK:
        if hook not in _COMMIT_HOOKS:
            _COMMIT_HOOKS.append(hook)


def register_run_cleanup(
    cleanup: str | Callable[[sqlite3.Cursor, str, set[str]], None],
) -> None:
    """Register a derived table name (with run_id column) or cleanup callback for delete_run."""
    with _HOOKS_LOCK:
        if isinstance(cleanup, str):
            if cleanup not in _RUN_EXTENSION_TABLES:
                _RUN_EXTENSION_TABLES.append(cleanup)
        elif cleanup not in _RUN_CLEANUP_HOOKS:
            _RUN_CLEANUP_HOOKS.append(cleanup)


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
        conn.execute("RELEASE vis_migrate")
    except BaseException:
        conn.execute("ROLLBACK TO vis_migrate")
        conn.execute("RELEASE vis_migrate")
        raise


def data_root() -> Path:
    from trackio.utils import TRACKIO_DIR

    return TRACKIO_DIR


def project_path(project: str, *, must_exist=True) -> Path:
    from trackio.sqlite_storage import SQLiteStorage

    SQLiteStorage.validate_project_name(project)
    # Avoid upstream canonicalization collisions: Vis-ML uses canonical project IDs.
    import re

    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,119}", project):
        raise ValueError(
            "Project ID must be 1–120 ASCII letters, digits, _ or -, starting with a letter/digit"
        )
    assert_no_pending_run_moves(data_dir=data_root())
    path = SQLiteStorage.get_project_db_path(project)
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
):
    from visml import read_guard

    with admission(data_dir=data_root()):
        path = project_path(project)
        try:
            st_ino = os.stat(path).st_ino
        except OSError:
            st_ino = 0
        db_key = (str(path), st_ino)

        with _MIGRATED_LOCK:
            already_migrated = st_ino != 0 and db_key in _MIGRATED_DBS

        conn = sqlite3.connect(path, timeout=max(0.05, busy_timeout_ms / 1000.0))
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute(f"PRAGMA busy_timeout={int(busy_timeout_ms)}")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA temp_store=MEMORY")
        conn.execute("PRAGMA cache_size=-64000")
        conn.execute("PRAGMA mmap_size=268435456")
        try:
            if not already_migrated:
                # Preserve applied migrations, including migration 7 (and any newer migrations).
                if (
                    not conn.execute(
                        "SELECT 1 FROM sqlite_master WHERE name='vis_migrations'"
                    ).fetchone()
                    or not conn.execute(
                        "SELECT 1 FROM vis_migrations WHERE version=7"
                    ).fetchone()
                ):
                    conn.execute("BEGIN IMMEDIATE")
                    migrate(conn)
                    conn.commit()
                if st_ino != 0:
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
    existing = {
        row[0]
        for row in cursor.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }
    with _HOOKS_LOCK:
        tables = list(_RUN_EXTENSION_TABLES)
        hooks = tuple(_RUN_CLEANUP_HOOKS)
    for table in _DEFAULT_PROJECTION_TABLES:
        if table not in tables:
            tables.append(table)
    for table in tables:
        if table in existing:
            cursor.execute(f"DELETE FROM {table} WHERE run_id=?", (run_id,))
    for hook in hooks:
        hook(cursor, run_id, existing)
    if "vis_query_cache" in existing:
        cursor.execute("DELETE FROM vis_query_cache")


def delete_run_files(project, run_id):
    """Best-effort cleanup, pinned to no-follow directory FDs (never a sibling target)."""
    import os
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
