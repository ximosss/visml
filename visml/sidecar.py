"""Shared Layer-0 substrate for disposable `.visml-cache/` SQLite sidecars.

Zero imports from other `visml.*` or `trackio.*` modules. Centralizes:
- Symlink-safe `.visml-cache/` directory and file resolution
- Striped per-key in-process mutexes for sidecar serialization
- Bounded WAL SQLite sidecar connection setup (ro vs rwc)
"""

from __future__ import annotations

import hashlib
import sqlite3
import threading
from pathlib import Path

CACHE_DIRNAME = ".visml-cache"
DEFAULT_MAX_PAGES = 65536  # ~256 MiB at 4 KiB pages


class StripedLocks:
    """Fixed-size striped lock table keyed by arbitrary strings."""

    def __init__(self, stripes: int = 64) -> None:
        self._locks = tuple(threading.Lock() for _ in range(stripes))

    def for_key(self, key: str) -> threading.Lock:
        slot = int.from_bytes(
            hashlib.blake2b(key.encode("utf-8"), digest_size=4).digest(), "little"
        ) % len(self._locks)
        return self._locks[slot]


def sidecar_path(
    root: Path,
    filename: str,
    *,
    create: bool = False,
    require_existing_file: bool = False,
) -> Path:
    """Resolve a symlink-safe regular file path inside `<root>/.visml-cache/`."""
    folder = root / CACHE_DIRNAME
    if create:
        folder.mkdir(mode=0o700, exist_ok=True)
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
) -> sqlite3.Connection:
    """Open a disposable sidecar SQLite file in ro or rwc WAL mode."""
    mode = "rwc" if write else "ro"
    conn = sqlite3.connect(
        f"{path.absolute().as_uri()}?mode={mode}",
        uri=True,
        timeout=timeout_s,
    )
    if write:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        if max_pages is not None:
            conn.execute(f"PRAGMA max_page_count={int(max_pages)}")
    return conn
