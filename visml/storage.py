"""Project-local migrations and transactions; never changes Trackio user_version."""

from __future__ import annotations

import contextlib
import hashlib
import json
import math
import os
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
import warnings
from collections import OrderedDict
from collections.abc import Callable
from pathlib import Path
from typing import Any

import orjson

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
    "fast_digest",
    "maybe_checkpoint_wal",
    "migrate",
    "project_path",
    "sanitize_json_value",
    "read_db_instance",
    "read_run_instance_generations",
    "register_commit_hook",
    "register_run_cleanup",
    "rotate_db_instance",
    "uid",
]

_MIGRATED_LOCK = threading.Lock()
_MIGRATED_DBS: OrderedDict[tuple[str, int], None] = OrderedDict()
_MIGRATED_DBS_MAX = 512

_FS_DETECT_LOCK = threading.Lock()
_FS_DETECT_CACHE: dict[int, dict[str, Any]] = {}
_FS_WARNED_DEVS: set[int | str] = set()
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
        "kafs",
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
        "virtiofs",
        "drvfs",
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
    "fuse.juicefs",
    "fuse.mountpoint-s3",
    "fuse.blobfuse",
    "fuse.ossfs",
    "fuse.goofys",
    "fuse.moosefs",
    "fuse.mfs",
    "fuse.beegfs",
    "fuse.wekafs",
    "fuse.davfs",
    "fuse.grpcfuse",
    "fuse.osxfs",
)


def _is_network_fstype(fstype: str) -> bool:
    norm = fstype.strip().lower()
    if not norm or norm == "unknown":
        return False
    return norm in _NETWORK_FS_TYPES or norm.startswith(_NETWORK_FS_PREFIXES)


def _unescape_proc_mount_path(raw: str) -> str:
    return (
        raw.replace("\\040", " ")
        .replace("\\011", "\t")
        .replace("\\012", "\n")
        .replace("\\134", "\\")
    )


def _mount_matches(resolved_str: str, mp: str) -> bool:
    return (
        resolved_str == mp or mp == "/" or resolved_str.startswith(mp.rstrip("/") + "/")
    )


def _parse_proc_mounts(content: str, resolved_str: str) -> tuple[str, str | None]:
    best_mp: str | None = None
    best_fs = "unknown"
    for line in content.splitlines():
        parts = line.split()
        if len(parts) < 3:
            continue
        mp = _unescape_proc_mount_path(parts[1])
        fstype = parts[2]
        if _mount_matches(resolved_str, mp):
            # Later entries at the same mountpoint shadow earlier ones (e.g. autofs -> nfs4).
            if best_mp is None or len(mp) >= len(best_mp):
                best_mp = mp
                best_fs = fstype
    return best_fs, best_mp


def _parse_darwin_mount(content: str, resolved_str: str) -> tuple[str, str | None]:
    best_mp: str | None = None
    best_fs = "unknown"
    for line in content.splitlines():
        paren_idx = line.rfind(" (")
        if paren_idx < 0:
            continue
        prefix = line[:paren_idx]
        opts = line[paren_idx + 2 :].rstrip(")")
        fstype = opts.split(",", 1)[0].strip()
        # Scan all `" on /"` boundaries so source names containing `" on "` do not truncate `mp`.
        search_from = 0
        matched_mp: str | None = None
        while True:
            idx = prefix.find(" on /", search_from)
            if idx < 0:
                break
            cand_mp = prefix[idx + 4 :]
            if _mount_matches(resolved_str, cand_mp):
                matched_mp = cand_mp
            search_from = idx + 4
        if matched_mp is not None and (
            best_mp is None or len(matched_mp) >= len(best_mp)
        ):
            best_mp = matched_mp
            best_fs = fstype
    return best_fs, best_mp


def _detect_mount_fstype(target: Path) -> tuple[str, str | None]:
    resolved_str = str(target)
    if sys.platform.startswith("linux"):
        try:
            with open("/proc/mounts", encoding="utf-8", errors="replace") as handle:
                return _parse_proc_mounts(handle.read(), resolved_str)
        except OSError:
            return "unknown", None
    if sys.platform == "darwin":
        mount_cmd = "/sbin/mount" if os.path.exists("/sbin/mount") else "mount"
        try:
            out = subprocess.check_output(
                [mount_cmd], text=True, stderr=subprocess.DEVNULL, timeout=2
            )
            return _parse_darwin_mount(out, resolved_str)
        except (OSError, subprocess.SubprocessError):
            return "unknown", None
    return "unknown", None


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
    if fstype != "unknown":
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
    """Capture `(db_instance:generation)` identity inside the registration transaction."""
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
CREATE TABLE IF NOT EXISTS vis_db_instance(id INTEGER PRIMARY KEY CHECK(id=1), instance_id TEXT NOT NULL, rotated_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS vis_run_instances(run_id TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS vis_run_state(
 run_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'running', exit_code INTEGER,
 tags TEXT NOT NULL DEFAULT '[]', summary TEXT NOT NULL DEFAULT '{}', metric_defs TEXT NOT NULL DEFAULT '{}',
 notes TEXT NOT NULL DEFAULT '', started_at REAL NOT NULL, finished_at REAL,
 provenance TEXT NOT NULL DEFAULT '{}', source TEXT NOT NULL DEFAULT 'sdk',
 reducer_state TEXT NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS vis_metric_origins(run_id TEXT NOT NULL, metric_key TEXT NOT NULL, file TEXT, line INTEGER,
 PRIMARY KEY(run_id,metric_key));
CREATE TABLE IF NOT EXISTS vis_revision_clock(id INTEGER PRIMARY KEY CHECK(id=1), value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS vis_data_revisions(run_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS vis_groups(id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, objective_metric TEXT,
 goal TEXT CHECK(goal IN ('min','max')), replicate_key TEXT, meta TEXT NOT NULL DEFAULT '{}', created_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS vis_group_runs(group_id TEXT NOT NULL REFERENCES vis_groups(id) ON DELETE CASCADE,
 run_id TEXT NOT NULL, PRIMARY KEY(group_id,run_id));
CREATE TABLE IF NOT EXISTS vis_imports(source TEXT PRIMARY KEY, run_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
 report TEXT NOT NULL, imported_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS vis_project_info(id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS vis_run_attempts(id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, started_at REAL NOT NULL, provenance TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS vis_run_attempts_run ON vis_run_attempts(run_id);
CREATE TABLE IF NOT EXISTS vis_shared_state(run_id TEXT PRIMARY KEY, finish_exit_code INTEGER);
CREATE TABLE IF NOT EXISTS vis_run_producers(
 id TEXT PRIMARY KEY, run_id TEXT NOT NULL, label TEXT NOT NULL, pid INTEGER NOT NULL,
 identity TEXT NOT NULL, is_primary INTEGER NOT NULL, is_finisher INTEGER NOT NULL,
 status TEXT NOT NULL, started_at REAL NOT NULL, last_seen REAL NOT NULL, finished_at REAL,
 config TEXT NOT NULL, provenance TEXT NOT NULL, write_failures INTEGER NOT NULL DEFAULT 0);
CREATE UNIQUE INDEX IF NOT EXISTS vis_live_producer_label ON vis_run_producers(run_id,label) WHERE status='running';
CREATE INDEX IF NOT EXISTS vis_run_producers_run ON vis_run_producers(run_id);
CREATE TABLE IF NOT EXISTS vis_metric_producers(log_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, producer_id TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_vis_metric_producers_run ON vis_metric_producers(run_id);
CREATE TABLE IF NOT EXISTS vis_episodes(
 id TEXT PRIMARY KEY, run_id TEXT NOT NULL, step INTEGER NOT NULL,
 split TEXT NOT NULL, sample_id TEXT NOT NULL, sampling_group TEXT,
 sample_index INTEGER NOT NULL, identity TEXT NOT NULL UNIQUE,
 reward REAL, reward_components TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('normal','error','timeout','truncated')),
 num_turns INTEGER NOT NULL, num_tokens INTEGER NOT NULL,
 payload TEXT NOT NULL, created_at REAL NOT NULL);
CREATE INDEX IF NOT EXISTS vis_episodes_run_step ON vis_episodes(run_id,step,split);
CREATE INDEX IF NOT EXISTS idx_vis_episodes_run_id_cursor ON vis_episodes(run_id);
CREATE INDEX IF NOT EXISTS vis_episodes_sample ON vis_episodes(sample_id,step,run_id);
CREATE INDEX IF NOT EXISTS vis_episodes_reward ON vis_episodes(reward,id);
CREATE TABLE IF NOT EXISTS vis_episode_payloads(
 episode_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, payload BLOB NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS vis_episode_payloads_run ON vis_episode_payloads(run_id);
CREATE TRIGGER IF NOT EXISTS vis_episodes_payload_delete AFTER DELETE ON vis_episodes BEGIN
 DELETE FROM vis_episode_payloads WHERE episode_id = OLD.id;
END;
CREATE TABLE IF NOT EXISTS vis_layouts(
 id TEXT PRIMARY KEY, payload TEXT NOT NULL, revision INTEGER NOT NULL, updated_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS vis_resource_imports(
 run_id TEXT NOT NULL, id TEXT NOT NULL, manifest_hash TEXT NOT NULL,
 source TEXT NOT NULL, report TEXT NOT NULL, created_at REAL NOT NULL,
 PRIMARY KEY(run_id,id));
CREATE TABLE IF NOT EXISTS vis_resources(
 run_id TEXT NOT NULL, id TEXT NOT NULL, manifest_id TEXT NOT NULL,
 payload TEXT NOT NULL, bound_record_id INTEGER, metric_key TEXT,
 PRIMARY KEY(run_id,id), UNIQUE(run_id,bound_record_id,metric_key),
 FOREIGN KEY(run_id,manifest_id) REFERENCES vis_resource_imports(run_id,id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS vis_committed_summaries(
 run_id TEXT PRIMARY KEY, last_rowid INTEGER NOT NULL DEFAULT 0, defs_hash TEXT NOT NULL DEFAULT '',
 auto_summary TEXT NOT NULL DEFAULT '{}', stats TEXT NOT NULL DEFAULT '{}',
 manual_summary TEXT NOT NULL DEFAULT '{}', deleted_keys TEXT NOT NULL DEFAULT '[]',
 mutation_seq INTEGER NOT NULL DEFAULT -1);
CREATE TRIGGER IF NOT EXISTS vis_metrics_insert AFTER INSERT ON metrics BEGIN
 UPDATE vis_revision_clock SET value=value+1 WHERE id=1;
 INSERT INTO vis_data_revisions(run_id,revision) VALUES(NEW.run_id,(SELECT value FROM vis_revision_clock WHERE id=1))
 ON CONFLICT(run_id) DO UPDATE SET revision=excluded.revision;
END;
CREATE TRIGGER IF NOT EXISTS vis_metrics_update AFTER UPDATE ON metrics BEGIN
 UPDATE vis_revision_clock SET value=value+1 WHERE id=1;
 INSERT INTO vis_data_revisions(run_id,revision) VALUES(NEW.run_id,(SELECT value FROM vis_revision_clock WHERE id=1))
 ON CONFLICT(run_id) DO UPDATE SET revision=excluded.revision;
END;
CREATE TRIGGER IF NOT EXISTS vis_metrics_delete AFTER DELETE ON metrics BEGIN
 UPDATE vis_revision_clock SET value=value+1 WHERE id=1;
 INSERT INTO vis_data_revisions(run_id,revision) VALUES(OLD.run_id,(SELECT value FROM vis_revision_clock WHERE id=1))
 ON CONFLICT(run_id) DO UPDATE SET revision=excluded.revision;
END;
"""


_SCHEMA_CHECKSUM = hashlib.sha256(SCHEMA.encode()).hexdigest()


def _configured_mmap_size() -> int:
    raw = os.environ.get("TRACKIO_SQLITE_MMAP_SIZE")
    if raw is None or not raw.strip():
        return 0
    try:
        return max(0, int(raw.strip()))
    except ValueError:
        return 0


def _configured_cache_size_kb() -> int:
    raw = os.environ.get("TRACKIO_SQLITE_CACHE_KB")
    if raw is None or not raw.strip():
        return 32000
    try:
        return max(2000, int(raw.strip()))
    except ValueError:
        return 32000


def _configured_wal_checkpoint_bytes() -> int:
    raw = os.environ.get("VISML_WAL_CHECKPOINT_MB")
    if raw is None or not raw.strip():
        return 32 * 1024 * 1024
    try:
        mb = float(raw.strip())
    except ValueError:
        return 32 * 1024 * 1024
    if not math.isfinite(mb) or mb <= 0:
        return 0
    return int(mb * 1024 * 1024)


class _WalReadGate:
    """Per-project reader drain gate allowing bounded WAL TRUNCATE checkpoints.

    Shares ``_WAL_GATES_LOCK`` as its condition mutex so registry lookup, idle
    eviction, ``active_readers``, and ``checkpointing`` state transitions are
    atomically synchronized under one lock.
    """

    __slots__ = ("cond", "active_readers", "checkpointing", "last_attempt")

    def __init__(self, lock: threading.Lock) -> None:
        self.cond = threading.Condition(lock)
        self.active_readers = 0
        self.checkpointing = False
        self.last_attempt = 0.0


_WAL_GATES_LOCK = threading.Lock()
_WAL_GATES: OrderedDict[str, _WalReadGate] = OrderedDict()
_WAL_GATES_MAX = 256
_WAL_THREAD_DEPTH = threading.local()


def _wal_gate_locked(key: str) -> _WalReadGate:
    """Return (or create) the gate for ``key``; caller must hold ``_WAL_GATES_LOCK``."""
    gate = _WAL_GATES.get(key)
    if gate is not None:
        _WAL_GATES.move_to_end(key)
        return gate
    gate = _WalReadGate(_WAL_GATES_LOCK)
    _WAL_GATES[key] = gate
    if len(_WAL_GATES) > _WAL_GATES_MAX:
        for k in list(_WAL_GATES):
            if len(_WAL_GATES) <= _WAL_GATES_MAX:
                break
            if k == key:
                continue
            candidate = _WAL_GATES[k]
            if candidate.active_readers == 0 and not candidate.checkpointing:
                _WAL_GATES.pop(k, None)
    return gate


@contextlib.contextmanager
def _readonly_wal_lease(path: Path, *, wait_s: float = 2.0):
    """Track active in-process read connections so WAL checkpoints can drain cleanly."""
    key = str(path.resolve())
    depths: dict[str, int] | None = getattr(_WAL_THREAD_DEPTH, "depths", None)
    if depths is None:
        depths = {}
        _WAL_THREAD_DEPTH.depths = depths
    prev = depths.get(key, 0)
    if prev > 0:
        depths[key] = prev + 1
        try:
            yield
        finally:
            depths[key] = prev
        return

    with _WAL_GATES_LOCK:
        gate = _wal_gate_locked(key)
        if gate.checkpointing:
            deadline = time.monotonic() + wait_s
            while gate.checkpointing:
                rem = deadline - time.monotonic()
                if rem <= 0:
                    break
                gate.cond.wait(timeout=rem)
        gate.active_readers += 1
    depths[key] = 1
    try:
        yield
    finally:
        depths.pop(key, None)
        with _WAL_GATES_LOCK:
            gate.active_readers = max(0, gate.active_readers - 1)
            if gate.active_readers == 0 and gate.checkpointing:
                gate.cond.notify_all()


def _wal_file_size(path: Path) -> int:
    """Return regular -wal file size in bytes (0 if absent, unreadable, or symlink)."""
    import stat

    try:
        st = os.lstat(f"{path}-wal")
    except OSError:
        return 0
    if not stat.S_ISREG(st.st_mode):
        return 0
    return int(st.st_size)


def maybe_checkpoint_wal(
    project: str,
    *,
    threshold_bytes: int | None = None,
    cooldown_s: float = 15.0,
    drain_timeout_s: float = 2.0,
    busy_timeout_ms: int = 1000,
) -> dict[str, Any] | None:
    """Drain in-process readers briefly and run ``wal_checkpoint(TRUNCATE)`` if WAL exceeds threshold.

    Prevents SQLite WAL checkpoint starvation under continuous concurrent read+write load.
    Returns ``None`` when below threshold, disabled, or within per-project cooldown.
    """
    limit = (
        _configured_wal_checkpoint_bytes()
        if threshold_bytes is None
        else int(threshold_bytes)
    )
    if limit <= 0:
        return None
    with admission(data_dir=data_root()):
        try:
            path = project_path(project)
        except (FileNotFoundError, ValueError):
            return None
        wal_before = _wal_file_size(path)
        if wal_before < limit:
            return None

        key = str(path.resolve())
        depths: dict[str, int] | None = getattr(_WAL_THREAD_DEPTH, "depths", None)
        if depths and depths.get(key, 0) > 0:
            return {
                "checkpointed": False,
                "reason": "readers_busy",
                "wal_before": wal_before,
                "wal_after": wal_before,
            }

        now = time.monotonic()
        with _WAL_GATES_LOCK:
            gate = _wal_gate_locked(key)
            if gate.checkpointing:
                return None
            if cooldown_s > 0 and (now - gate.last_attempt) < cooldown_s:
                return None
            gate.checkpointing = True
            gate.last_attempt = now
            deadline = time.monotonic() + drain_timeout_s
            while gate.active_readers > 0:
                rem = deadline - time.monotonic()
                if rem <= 0:
                    gate.checkpointing = False
                    gate.cond.notify_all()
                    return {
                        "checkpointed": False,
                        "reason": "readers_busy",
                        "wal_before": wal_before,
                        "wal_after": _wal_file_size(path),
                    }
                gate.cond.wait(timeout=rem)

        try:
            timeout_s = max(0.1, busy_timeout_ms / 1000.0)
            conn = sqlite3.connect(
                path.resolve().as_uri() + "?mode=rw",
                uri=True,
                timeout=timeout_s,
            )
            try:
                conn.execute(f"PRAGMA busy_timeout={int(busy_timeout_ms)}")
                conn.execute("PRAGMA mmap_size=0")
                row = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
            finally:
                conn.close()
            busy = int(row[0]) if row else 1
            log_frames = int(row[1]) if row else 0
            ckpt_frames = int(row[2]) if row else 0
            return {
                "checkpointed": busy == 0,
                "busy": busy,
                "log_frames": log_frames,
                "checkpointed_frames": ckpt_frames,
                "wal_before": wal_before,
                "wal_after": _wal_file_size(path),
            }
        except sqlite3.Error as exc:
            return {
                "checkpointed": False,
                "reason": str(exc),
                "wal_before": wal_before,
                "wal_after": _wal_file_size(path),
            }
        finally:
            with _WAL_GATES_LOCK:
                gate.checkpointing = False
                gate.cond.notify_all()


def sanitize_json_value(value: Any) -> Any:
    """Convert arbitrary SDK values into strict RFC-8259 JSON-compatible structures.

    Non-finite floats become ``"NaN"``/``"Infinity"``/``"-Infinity"`` (matching
    Trackio's metric wire convention), numpy scalars unwrap via ``.item()``,
    dict keys coerce to ``str``, and unknown objects fall back to ``str(value)``.
    """
    t = type(value)
    if value is None or t is str or t is bool or t is int:
        return value
    if t is float:
        if math.isfinite(value):
            return value
        if math.isnan(value):
            return "NaN"
        return "Infinity" if value > 0 else "-Infinity"
    if t is dict:
        return {str(k): sanitize_json_value(v) for k, v in value.items()}
    if t is list or t is tuple or t is set:
        return [sanitize_json_value(v) for v in value]
    item_fn = getattr(value, "item", None)
    if (
        callable(item_fn)
        and type(value).__module__.startswith("numpy")
        and getattr(value, "ndim", None) == 0
    ):
        return sanitize_json_value(item_fn())
    if isinstance(value, bool):
        return bool(value)
    if isinstance(value, int):
        return int(value)
    if isinstance(value, float):
        if math.isfinite(value):
            return float(value)
        if math.isnan(value):
            return "NaN"
        return "Infinity" if value > 0 else "-Infinity"
    if isinstance(value, dict):
        return {str(k): sanitize_json_value(v) for k, v in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [sanitize_json_value(v) for v in value]
    return str(value)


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


def fast_digest(value) -> str:
    """Fast SHA-256 content digest for transient in-memory revision tokens (not persisted)."""
    try:
        raw = orjson.dumps(value, option=orjson.OPT_SORT_KEYS)
    except TypeError:
        raw = dumps(value).encode()
    return hashlib.sha256(raw).hexdigest()


def uid(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex}"


def migrate(conn: sqlite3.Connection):
    """Install the v1 Vis-ML schema baseline without altering Trackio user_version."""
    checksum = hashlib.sha256(SCHEMA.encode()).hexdigest()
    has_migrations = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_migrations'"
    ).fetchone()
    if has_migrations:
        previous = conn.execute(
            "SELECT checksum FROM vis_migrations WHERE version=1"
        ).fetchone()
        if previous:
            if previous[0] != checksum:
                raise RuntimeError(
                    "Vis-ML migration checksum mismatch; do not edit applied migrations"
                )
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
                "INSERT OR IGNORE INTO vis_db_instance(id, instance_id, rotated_at) VALUES(1, ?, ?)",
                (uid("dbinst"), time.time()),
            )
            has_metrics = bool(
                conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='metrics'"
                ).fetchone()
            )
            if has_metrics:
                conn.execute(
                    "INSERT OR IGNORE INTO vis_data_revisions(run_id, revision) "
                    "SELECT DISTINCT run_id, 1 FROM metrics"
                )
                if any(
                    col[1] == "run_id"
                    for col in conn.execute("PRAGMA table_info(metrics)")
                ):
                    conn.execute(
                        "CREATE INDEX IF NOT EXISTS idx_metrics_run_id_cursor "
                        "ON metrics(run_id, id)"
                    )
            conn.execute(
                "INSERT OR IGNORE INTO vis_revision_clock(id, value) "
                "SELECT 1, COALESCE(MAX(revision), 0) FROM vis_data_revisions"
            )
            ensure_mutation_tracker(conn)
            ensure_rollout_trackers(conn)
            conn.execute(
                "INSERT INTO vis_migrations VALUES(1,?,?)",
                (checksum, time.time()),
            )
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
    onboard: bool = True,
    section: str | None = None,
    busy_timeout_ms: int = 15000,
    streaming_scan: bool = False,
):
    """Open a project SQLite connection with Vis-ML pragmas and schema checks.

    When ``readonly=True``, opens with ``?mode=ro`` and ``PRAGMA query_only=ON``.
    Passing ``onboard=False`` guarantees zero write connections even if the
    database has not yet been initialized with ``vis_migrations``.
    """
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

        fs_info = detect_filesystem(path)
        is_network_fs = bool(fs_info.get("is_network_fs"))
        if is_network_fs:
            warn_key: int | str = (
                st_dev
                if st_dev != 0
                else (fs_info.get("mount_point") or str(path.parent))
            )
            should_warn = False
            with _FS_DETECT_LOCK:
                if warn_key not in _FS_WARNED_DEVS:
                    _FS_WARNED_DEVS.add(warn_key)
                    should_warn = True
            if should_warn:
                warnings.warn(
                    f"Vis-ML data directory ({path.parent}) is on a network filesystem "
                    f"({fs_info.get('fstype')}); disabling SQLite mmap (mmap_size=0). "
                    "SQLite WAL -shm still uses shared memory mapping; for best reliability "
                    "and speed on clusters, place TRACKIO_DIR on local NVMe.",
                    RuntimeWarning,
                    stacklevel=2,
                )

        with _MIGRATED_LOCK:
            already_migrated = st_ino != 0 and db_key in _MIGRATED_DBS
            if already_migrated:
                _MIGRATED_DBS.move_to_end(db_key)

        timeout_s = max(0.05, busy_timeout_ms / 1000.0)
        lease_cm = _readonly_wal_lease(path) if readonly else contextlib.nullcontext()
        with lease_cm:
            if readonly:
                conn = sqlite3.connect(
                    path.resolve().as_uri() + "?mode=ro",
                    uri=True,
                    timeout=timeout_s,
                )
            else:
                conn = sqlite3.connect(path, timeout=timeout_s)
            try:
                conn.row_factory = sqlite3.Row
                conn.execute("PRAGMA foreign_keys=ON")
                conn.execute(f"PRAGMA busy_timeout={int(busy_timeout_ms)}")
                if readonly:
                    conn.execute("PRAGMA query_only=ON")
                else:
                    conn.execute("PRAGMA synchronous=NORMAL")
                conn.execute("PRAGMA temp_store=MEMORY")
                cache_kb = _configured_cache_size_kb()
                if streaming_scan or is_network_fs:
                    conn.execute(
                        f"PRAGMA cache_size={-min(16000, cache_kb) if streaming_scan else -cache_kb}"
                    )
                    conn.execute("PRAGMA mmap_size=0")
                else:
                    conn.execute(f"PRAGMA cache_size={-cache_kb}")
                    conn.execute(f"PRAGMA mmap_size={_configured_mmap_size()}")
                if not already_migrated:
                    has_migrations = bool(
                        conn.execute(
                            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_migrations'"
                        ).fetchone()
                    )
                    prev_v1 = (
                        conn.execute(
                            "SELECT checksum FROM vis_migrations WHERE version=1"
                        ).fetchone()
                        if has_migrations
                        else None
                    )
                    migrated_ok = True
                    if prev_v1 is not None:
                        if prev_v1[0] != _SCHEMA_CHECKSUM:
                            raise RuntimeError(
                                "Vis-ML migration checksum mismatch; do not edit applied migrations"
                            )
                    else:
                        if readonly:
                            if not onboard:
                                migrated_ok = False
                            else:
                                # One-time onboarding for an unmigrated raw Trackio DB when writable;
                                # never mutates an already-initialized DB on read paths.
                                try:
                                    wconn = sqlite3.connect(path, timeout=timeout_s)
                                except sqlite3.OperationalError as exc:
                                    if (
                                        "readonly" in str(exc).lower()
                                        or "unable to open" in str(exc).lower()
                                    ):
                                        migrated_ok = False
                                    else:
                                        raise
                                else:
                                    try:
                                        wconn.execute(
                                            f"PRAGMA busy_timeout={int(busy_timeout_ms)}"
                                        )
                                        wconn.execute("BEGIN IMMEDIATE")
                                        migrate(wconn)
                                        wconn.commit()
                                    except sqlite3.OperationalError as exc:
                                        if "readonly" in str(exc).lower():
                                            migrated_ok = False
                                        else:
                                            raise
                                    finally:
                                        wconn.close()
                        else:
                            conn.execute("BEGIN IMMEDIATE")
                            migrate(conn)
                            conn.commit()
                    if migrated_ok and st_ino != 0:
                        with _MIGRATED_LOCK:
                            _MIGRATED_DBS[db_key] = None
                            _MIGRATED_DBS.move_to_end(db_key)
                            while len(_MIGRATED_DBS) > _MIGRATED_DBS_MAX:
                                _MIGRATED_DBS.popitem(last=False)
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
