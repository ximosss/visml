"""Shared Layer-0 substrate for disposable `.visml-cache/` SQLite sidecars.

Zero imports from other `visml.*` or `trackio.*` modules. Centralizes:
- Symlink-safe `.visml-cache/` directory and file resolution
- Striped per-key in-process mutexes for sidecar serialization
- Bounded WAL SQLite sidecar connection setup (ro vs rwc)
"""

from __future__ import annotations

import hashlib
import os
import sqlite3
import threading
from collections.abc import Callable
from pathlib import Path

CACHE_DIRNAME = ".visml-cache"
DEFAULT_MAX_PAGES = 65536  # ~256 MiB at 4 KiB pages


def file_sig(path: Path) -> tuple[int, int, int]:
    """Return `(inode, mtime_ns, size)` for a file path, or `(0, 0, 0)` if missing."""
    try:
        st = os.stat(path)
        return (st.st_ino, st.st_mtime_ns, st.st_size)
    except OSError:
        return (0, 0, 0)


class StripedLocks:
    """Fixed-size striped lock table keyed by arbitrary strings."""

    def __init__(self, stripes: int = 64) -> None:
        self._locks = tuple(threading.Lock() for _ in range(stripes))

    def for_key(self, key: str) -> threading.Lock:
        slot = int.from_bytes(
            hashlib.blake2b(key.encode("utf-8"), digest_size=4).digest(), "little"
        ) % len(self._locks)
        return self._locks[slot]


def sidecar_dir(root: Path, *parts: str, create: bool = False) -> Path:
    """Resolve a symlink-safe directory inside `<root>/.visml-cache/`."""
    folder = root / CACHE_DIRNAME
    if folder.is_symlink() or (folder.exists() and not folder.is_dir()):
        raise FileNotFoundError(folder)
    if create:
        folder.mkdir(mode=0o700, exist_ok=True)
    current = folder
    for part in parts:
        current = current / part
        if current.is_symlink() or (current.exists() and not current.is_dir()):
            raise FileNotFoundError(current)
        if create:
            current.mkdir(mode=0o700, exist_ok=True)
    return current


def sidecar_path(
    root: Path,
    filename: str,
    *,
    create: bool = False,
    require_existing_file: bool = False,
) -> Path:
    """Resolve a symlink-safe regular file path inside `<root>/.visml-cache/`."""
    folder = sidecar_dir(root, create=create)
    path = folder / filename
    if (
        folder.is_symlink()
        or path.is_symlink()
        or (path.exists() and not path.is_file())
        or (require_existing_file and not path.is_file())
    ):
        raise FileNotFoundError(path)
    return path


def open_sidecar_sqlite(
    path: Path,
    *,
    write: bool = False,
    timeout_s: float = 0.05,
    max_pages: int | None = None,
    on_open: Callable[[sqlite3.Connection], None] | None = None,
) -> sqlite3.Connection:
    """Open a disposable sidecar SQLite file in ro or rwc WAL mode.

    Closes the connection automatically if post-open setup or PRAGMAs fail.
    """
    mode = "rwc" if write else "ro"
    conn = sqlite3.connect(
        f"{path.absolute().as_uri()}?mode={mode}",
        uri=True,
        timeout=timeout_s,
    )
    try:
        if on_open is not None:
            on_open(conn)
        if write:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            if max_pages is not None:
                conn.execute(f"PRAGMA max_page_count={int(max_pages)}")
    except BaseException:
        conn.close()
        raise
    return conn
