"""Project-local migrations and transactions; never changes Trackio user_version."""

from __future__ import annotations

import contextlib
import hashlib
import json
import sqlite3
import time
import uuid
from pathlib import Path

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
    # Executescript commits implicitly: execute statements individually to preserve caller's transaction.
    conn.execute("SAVEPOINT vis_migrate")
    try:
        statement = ""
        for line in SCHEMA.splitlines():
            statement += line + "\n"
            if sqlite3.complete_statement(statement):
                conn.execute(statement)
                statement = ""
        checksum = hashlib.sha256(SCHEMA.encode()).hexdigest()
        previous = conn.execute(
            "SELECT checksum FROM vis_migrations WHERE version=1"
        ).fetchone()
        if previous and previous[0] != checksum:
            raise RuntimeError(
                "Vis-ML migration checksum mismatch; do not edit applied migrations"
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
            from visml.episodes import ensure_schema as episode_schema
            from visml.maintenance import ensure_schema as maintenance_schema

            episode_schema(conn)
            maintenance_schema(conn)
            conn.execute(
                "INSERT INTO vis_migrations VALUES(6,?,?)",
                ("episodes-and-maintenance-sessions-v1", time.time()),
            )
        if not conn.execute("SELECT 1 FROM vis_migrations WHERE version=7").fetchone():
            from visml.agents import ensure_schema as agent_schema
            from visml.annotations import ensure_schema as comment_schema
            from visml.layouts import ensure_schema as layout_schema
            from visml.resources import ensure_schema as resource_schema

            agent_schema(conn)
            comment_schema(conn)
            layout_schema(conn)
            resource_schema(conn)
            conn.execute(
                "INSERT INTO vis_migrations VALUES(7,?,?)",
                ("comments-layouts-agent-sessions-resource-catalog-v1", time.time()),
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
    from visml.run_moves import assert_no_pending_run_moves

    assert_no_pending_run_moves(data_dir=data_root())
    path = SQLiteStorage.get_project_db_path(project)
    if must_exist and not path.is_file():
        raise FileNotFoundError(f"Project not found: {project}")
    return path


@contextlib.contextmanager
def db(project: str):
    from visml.run_moves import admission

    with admission(data_dir=data_root()):
        path = project_path(project)
        conn = sqlite3.connect(path, timeout=5)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA busy_timeout=5000")
        try:
            # Preserve applied migrations, including migration 7.
            if (
                not conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE name='vis_migrations'"
                ).fetchone()
                or not conn.execute(
                    "SELECT 1 FROM vis_migrations WHERE version=7"
                ).fetchone()
            ):
                migrate(conn)
            yield conn
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            conn.close()


def delete_run_extensions(cursor, run_id: str):
    existing = {
        row[0]
        for row in cursor.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }
    for table in (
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
    ):
        if table in existing:
            cursor.execute(f"DELETE FROM {table} WHERE run_id=?", (run_id,))
    if "vis_query_cache" in existing:
        cursor.execute("DELETE FROM vis_query_cache")
    # Pages/threads/analyses retain immutable evidence; resolvers report missing runs.


def emit(conn, thread_id: str, kind: str, payload: dict, turn_id: str | None = None):
    # The write lock must be acquired before allocating a sequence number.
    conn.execute("UPDATE vis_threads SET title=title WHERE id=?", (thread_id,))
    seq = conn.execute(
        "SELECT COALESCE(MAX(seq),0)+1 FROM vis_thread_events WHERE thread_id=?",
        (thread_id,),
    ).fetchone()[0]
    conn.execute(
        "INSERT INTO vis_thread_events VALUES(?,?,?,?,?,?)",
        (thread_id, seq, turn_id, kind, dumps(payload), time.time()),
    )
    return seq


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
