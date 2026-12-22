"""Shared offline filesystem, archive-safety, and SQLite atomic maintenance primitives.

Layer-1 storage infrastructure shared by ``backup``, ``project_bundle``, and
``run_moves`` so backup business logic is decoupled from low-level file hashing,
directory fsync, atomic no-replace directory publication, and SQLite checks.
"""

from __future__ import annotations

import ctypes
import errno
import hashlib
import json
import os
import sqlite3
import stat
import sys
from pathlib import Path, PurePosixPath
from typing import NamedTuple

from visml.admission import BackupError, alive, safe_path
from visml.sidecar import CACHE_DIRNAME

MAX_FILES = 100_000
MAX_BYTES = 20 * 1024**3
MAX_MANIFEST_BYTES = 16 * 1024**2
CHUNK = 1024 * 1024


class FileIdentity(NamedTuple):
    """Usable only for a single, quiescent filesystem snapshot."""

    device: int
    inode: int


def file_identity(path: Path) -> FileIdentity | None:
    """Missing references cannot alias an existing entry. Fail on lookup errors."""
    try:
        meta = safe_path(path).lstat()
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise BackupError(f"Cannot inspect file identity: {path}: {exc}") from exc
    if not meta.st_ino or not (
        stat.S_ISREG(meta.st_mode) or stat.S_ISDIR(meta.st_mode)
    ):
        raise BackupError(f"Unreliable file identity: {path}")
    return FileIdentity(meta.st_dev, meta.st_ino)


def is_within(path: Path, root: Path) -> bool:
    """Return True when ``path`` equals or resides inside ``root``."""
    return path == root or root in path.parents


def is_excluded_name(name: str) -> bool:
    """Return True for local-only lock/credential/config filenames omitted from bundles."""
    lowered = name.lower()
    return (
        lowered in {"locks", "lock", "service.token", ".env", "config", "settings"}
        or lowered.startswith(("agent-profiles", "secret", "credential", ".env."))
        or lowered.endswith((".lock", ".token", ".key", ".pem"))
        or lowered
        in {
            "config.json",
            "config.yaml",
            "config.yml",
            "config.toml",
            "settings.json",
            "settings.yaml",
            "settings.yml",
            "settings.toml",
        }
    )


def validate_member_path(name: object) -> list[str]:
    """Validate a relative POSIX archive member path and return its segments."""
    if not isinstance(name, str) or not name or "\\" in name or "\x00" in name:
        raise BackupError("Invalid archive path")
    parts = name.split("/")
    if any(p in {"", ".", ".."} for p in parts) or PurePosixPath(name).is_absolute():
        raise BackupError("Unsafe archive path")
    return parts


def hash_file(path: Path) -> str:
    """Return lowercase SHA-256 hex digest of a regular file."""
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while block := handle.read(CHUNK):
            digest.update(block)
    return digest.hexdigest()


def fingerprint_tree(
    root: Path,
) -> dict[str, tuple[str, tuple[int, int, int, int, int, int], str | None, bool]]:
    """Fingerprint a data directory tree, rejecting symlinks, hardlinks, and special files."""
    result: dict[
        str, tuple[str, tuple[int, int, int, int, int, int], str | None, bool]
    ] = {}
    count = size = 0

    def walk(directory: Path, omitted: bool = False) -> None:
        nonlocal count, size
        for path in sorted(directory.iterdir()):
            if (
                directory == root
                and path.name == CACHE_DIRNAME
                and path.is_dir()
                and not path.is_symlink()
            ):
                continue
            info = path.lstat()
            name = path.relative_to(root).as_posix()
            validate_member_path(name)
            if stat.S_ISLNK(info.st_mode):
                raise BackupError(f"Symlink in data directory: {name}")
            if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                raise BackupError(f"Non-regular data path: {name}")
            count += 1
            if count > MAX_FILES:
                raise BackupError("Too many data paths")
            excluded = omitted or is_excluded_name(path.name)
            metadata = (
                info.st_dev,
                info.st_ino,
                info.st_mode,
                info.st_size,
                info.st_mtime_ns,
                info.st_ctime_ns,
            )
            if path.is_dir():
                result[name] = ("directory", metadata, None, excluded)
                walk(path, excluded)
            else:
                if info.st_nlink != 1:
                    raise BackupError(f"Hardlinked source file: {name}")
                size += info.st_size
                if size > MAX_BYTES:
                    raise BackupError("Data directory exceeds size limit")
                # SQLite shared memory and locks change as our own readers attach.
                if path.name.endswith(("-shm", ".lock")):
                    continue
                result[name] = ("file", metadata, hash_file(path), excluded)

    walk(root)
    return result


def is_sqlite_file(path: Path) -> bool:
    """Return True if ``path`` has a SQLite header or standard SQLite extension."""
    with path.open("rb") as handle:
        header = handle.read(16)
    return header == b"SQLite format 3\x00" or path.suffix.lower() in {
        ".db",
        ".sqlite",
        ".sqlite3",
    }


def open_sqlite(
    path: Path, mode: str = "ro", *, immutable: bool = False
) -> sqlite3.Connection:
    """Open a local SQLite file with explicit URI mode and zero busy timeout."""
    uri = path.as_uri() + f"?mode={mode}" + ("&immutable=1" if immutable else "")
    conn = sqlite3.connect(uri, uri=True, timeout=0)
    conn.row_factory = sqlite3.Row
    return conn


def check_sqlite_integrity(conn: sqlite3.Connection) -> None:
    """Verify full SQLite integrity_check; raise BackupError on any anomaly."""
    if [r[0] for r in conn.execute("PRAGMA integrity_check")] != ["ok"]:
        raise BackupError("SQLite integrity check failed")


def assert_no_active_writers(conn: sqlite3.Connection) -> None:
    """Fail closed if any recorded SDK or shared producer process is still alive."""
    tables = {
        r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }
    if "vis_run_producers" in tables:
        for row in conn.execute(
            "SELECT * FROM vis_run_producers WHERE status='running'"
        ):
            if alive(row):
                raise BackupError("Active SDK writer; stop all producers before backup")
    if "vis_run_state" in tables:
        for row in conn.execute(
            "SELECT source,provenance FROM vis_run_state WHERE status='running'"
        ):
            if row["source"] != "sdk":
                continue
            try:
                pid = json.loads(row["provenance"])["pid"]
                if type(pid) is not int or pid <= 0:
                    raise ValueError("invalid PID")
            except (ValueError, KeyError, TypeError) as exc:
                raise BackupError("Cannot prove SDK writer is offline") from exc
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                continue
            except PermissionError:
                pass
            raise BackupError("Active SDK writer; stop all producers before backup")


def fsync_directory(path: Path) -> None:
    """Durably sync a directory's entries without following symlinks."""
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def fsync_tree_directories(root: Path) -> None:
    """Durably sync all directories bottom-up before publishing a staged tree."""
    for directory, _, _ in os.walk(root, topdown=False):
        fsync_directory(Path(directory))


def publish_directory(source: Path, destination: Path) -> None:
    """Atomically publish ``source`` to a non-existent ``destination`` without replacement."""
    libc = ctypes.CDLL(None, use_errno=True)
    rename = getattr(libc, "renameat2", None)
    if rename is not None:
        rename.argtypes = [
            ctypes.c_int,
            ctypes.c_char_p,
            ctypes.c_int,
            ctypes.c_char_p,
            ctypes.c_uint,
        ]
        rename.restype = ctypes.c_int
        failed = rename(-100, os.fsencode(source), -100, os.fsencode(destination), 1)
    elif sys.platform == "darwin" and getattr(libc, "renamex_np", None) is not None:
        renamex = libc.renamex_np
        renamex.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
        renamex.restype = ctypes.c_int
        # macOS <sys/stdio.h>: RENAME_EXCL (0x00000004) fails with EEXIST if target exists.
        failed = renamex(os.fsencode(source), os.fsencode(destination), 0x00000004)
    else:
        raise BackupError(
            "Atomic no-replace restore requires Linux renameat2 or macOS renamex_np"
        )
    if failed:
        code = ctypes.get_errno()
        if code == errno.EEXIST:
            raise FileExistsError(destination)
        raise OSError(code, os.strerror(code), str(destination))


__all__ = [
    "CHUNK",
    "MAX_BYTES",
    "MAX_FILES",
    "MAX_MANIFEST_BYTES",
    "assert_no_active_writers",
    "check_sqlite_integrity",
    "fingerprint_tree",
    "fsync_directory",
    "fsync_tree_directories",
    "hash_file",
    "is_excluded_name",
    "is_sqlite_file",
    "is_within",
    "open_sqlite",
    "publish_directory",
    "safe_path",
    "validate_member_path",
]
