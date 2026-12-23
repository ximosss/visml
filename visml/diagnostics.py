"""Bounded, read-only operational diagnostics; never return config or credentials."""

from __future__ import annotations

import fcntl
import os
import re
import shutil
import sqlite3
import stat
from pathlib import Path
from typing import Any

from visml.storage import data_root, detect_filesystem


def _database(path, check_storage):
    result: dict[str, Any] = {
        "id": path.stem,
        "status": "ok",
        "integrity": "not_checked",
    }
    if path.is_symlink():
        return {
            **result,
            "status": "unsafe",
            "error": "Database symlinks are not inspected",
        }
    try:
        conn = sqlite3.connect(
            path.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.2
        )
        try:
            conn.execute("PRAGMA query_only=ON")
            tables = {
                row[0]
                for row in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'"
                )
            }
            result["user_version"] = conn.execute("PRAGMA user_version").fetchone()[0]
            if "vis_migrations" in tables:
                result["vis_migration"] = conn.execute(
                    "SELECT MAX(version) FROM vis_migrations"
                ).fetchone()[0]
            if "vis_run_state" in tables:
                result["runs_by_status"] = dict(
                    conn.execute(
                        "SELECT status,COUNT(*) FROM vis_run_state GROUP BY status"
                    )
                )
            if "vis_import_jobs" in tables:
                result["imports_by_status"] = dict(
                    conn.execute(
                        "SELECT status,COUNT(*) FROM vis_import_jobs GROUP BY status"
                    )
                )
            if "vis_run_producers" in tables:
                result["producer_write_failures"] = conn.execute(
                    "SELECT COALESCE(SUM(write_failures),0) FROM vis_run_producers"
                ).fetchone()[0]
            if check_storage:
                rows = conn.execute("PRAGMA quick_check").fetchmany(20)
                result["integrity"] = "ok" if rows == [("ok",)] else "failed"
                if result["integrity"] != "ok":
                    result["status"] = "error"
                    # Deliberately do not return corrupt page content or arbitrary metadata.
                    result["error"] = (
                        "SQLite quick_check failed; recover from a verified backup"
                    )
        finally:
            conn.close()
    except (sqlite3.Error, OSError):
        result.update(
            status="error",
            error="Database could not be read; check permissions, locks and integrity",
        )
    return result


def report(*, check_storage=False, max_databases=500, max_inbox_files=10000):
    """Do not inspect project images while a move is pending or publishing."""
    from visml.admission import PendingRunMove, admission

    options = {
        "check_storage": check_storage,
        "max_databases": max_databases,
        "max_inbox_files": max_inbox_files,
    }
    root = data_root().expanduser().resolve()
    if not root.is_dir():
        return _report_admitted(**options)
    try:
        with admission(data_dir=root):
            return _report_admitted(**options)
    except PendingRunMove:
        return {
            "data_dir": str(root),
            "exists": True,
            "healthy": False,
            "move_state": "pending_or_busy",
            "databases": [],
            "action": "Stop writers and run vis recover-moves; database images were not inspected",
        }


def _scan_spool_dir(
    target: Path,
    max_files: int,
    *,
    suffixes: tuple[str, ...] = (".jsonl",),
    skip_dirs: frozenset[str] = frozenset(),
) -> dict[str, Any]:
    stats: dict[str, Any] = {
        "files": 0,
        "bytes": 0,
        "truncated": False,
        "symlinks_skipped": 0,
    }
    if not target.is_dir() or target.is_symlink():
        return stats
    for parent, dirs, files in os.walk(target, followlinks=False):
        dirs[:] = [
            name
            for name in dirs
            if name not in skip_dirs and not (Path(parent) / name).is_symlink()
        ]
        for name in files:
            path = Path(parent) / name
            if not name.endswith(suffixes):
                continue
            if path.is_symlink():
                stats["symlinks_skipped"] += 1
                continue
            if stats["files"] >= max_files:
                stats["truncated"] = True
                break
            try:
                info = path.stat(follow_symlinks=False)
                if stat.S_ISREG(info.st_mode):
                    stats["files"] += 1
                    stats["bytes"] += info.st_size
            except FileNotFoundError:
                continue
        if stats["truncated"]:
            break
    return stats


def _report_admitted(*, check_storage=False, max_databases=500, max_inbox_files=10000):
    """Inspect existing data only. Integrity checks are opt-in and may be slow.

    No migration, reconciliation, inbox import, mkdir, repair, agent launch or
    network request is performed. Counts are bounded observational readings,
    not a coherent cross-file snapshot. Stored user payloads are never returned.
    """
    if (
        type(check_storage) is not bool
        or type(max_databases) is not int
        or not 1 <= max_databases <= 10000
    ):
        raise ValueError("Invalid diagnostic options")
    if type(max_inbox_files) is not int or not 1 <= max_inbox_files <= 100000:
        raise ValueError("Invalid inbox limit")
    root = data_root().expanduser().resolve()
    disk_root = root
    while not disk_root.exists() and disk_root != disk_root.parent:
        disk_root = disk_root.parent
    usage = shutil.disk_usage(disk_root)
    databases = sorted(root.glob("*.db")) if root.is_dir() else []
    projects = [_database(path, check_storage) for path in databases[:max_databases]]
    inbox = _scan_spool_dir(
        root / "inbox",
        max_inbox_files,
        suffixes=(".jsonl",),
        skip_dirs=frozenset(("quarantine",)),
    )
    frag_quarantine = _scan_spool_dir(
        root / "quarantine",
        max_inbox_files,
        suffixes=(".jsonl",),
    )
    ep_quarantine = _scan_spool_dir(
        root / "inbox" / "episodes" / "quarantine",
        max_inbox_files,
        suffixes=(".epbatch",),
    )
    quarantine = {
        "files": frag_quarantine["files"] + ep_quarantine["files"],
        "bytes": frag_quarantine["bytes"] + ep_quarantine["bytes"],
        "truncated": frag_quarantine["truncated"] or ep_quarantine["truncated"],
        "symlinks_skipped": frag_quarantine["symlinks_skipped"]
        + ep_quarantine["symlinks_skipped"],
        "fragments": frag_quarantine["files"],
        "episodes": ep_quarantine["files"],
    }
    service = "not_running"
    service_owner: str | None = None
    lock = root / "service.lock"
    if lock.exists():
        if lock.is_symlink():
            service = "unsafe_lock"
        else:
            try:
                with lock.open("r", encoding="utf-8", errors="ignore") as handle:
                    try:
                        # Use LOCK_SH on an O_RDONLY fd: Linux NFS returns EBADF for
                        # LOCK_EX on read-only descriptors, and LOCK_SH still conflicts
                        # with an active LOCK_EX holder without racing startup.
                        fcntl.flock(handle, fcntl.LOCK_SH | fcntl.LOCK_NB)
                        fcntl.flock(handle, fcntl.LOCK_UN)
                    except BlockingIOError:
                        service = "running"
                        raw_owner = handle.read(256).strip()
                        if re.fullmatch(r"[A-Za-z0-9._-]+:[0-9]+", raw_owner):
                            service_owner = raw_owner
            except OSError:
                service = "unknown"
    fs_info = detect_filesystem(root)
    warnings_list: list[str] = []
    if fs_info.get("is_network_fs"):
        warnings_list.append(
            f"Data directory resides on network filesystem ({fs_info.get('fstype')}); "
            "SQLite mmap is disabled (mmap_size=0), though SQLite WAL -shm still uses "
            "shared memory mapping. Move TRACKIO_DIR to local disk/NVMe for cluster training."
        )
    if quarantine["files"] > 0:
        warnings_list.append(
            f"Found {quarantine['files']} quarantined record file(s) ({quarantine['bytes']} bytes) "
            f"under {root / 'quarantine'} or episode spool quarantine; inspect rejected writes."
        )
    total_producer_failures = sum(
        int(project.get("producer_write_failures") or 0) for project in projects
    )
    if total_producer_failures > 0:
        warnings_list.append(
            f"Detected {total_producer_failures} shared producer write failure(s) across project databases."
        )
    return {
        "data_dir": str(root),
        "exists": root.is_dir(),
        "writable": os.access(root, os.W_OK),
        "service": service,
        "service_owner": service_owner,
        "filesystem": fs_info,
        "warnings": warnings_list,
        "disk": {"total_bytes": usage.total, "free_bytes": usage.free},
        "databases": projects,
        "databases_truncated": len(databases) > max_databases,
        "inbox": inbox,
        "quarantine": quarantine,
        "healthy": all(project["status"] == "ok" for project in projects)
        and service != "unsafe_lock"
        and quarantine["files"] == 0,
        "limitations": "Read-only observations, not a transactionally consistent snapshot; quick_check is not a backup or repair",
    }
