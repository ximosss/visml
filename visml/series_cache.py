"""Disposable local series checkpoints. No source connections or training locks."""

from __future__ import annotations

import logging
import sqlite3
import threading
import time
import zlib
from collections import OrderedDict
from collections.abc import Set
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from dataclasses import dataclass
from pathlib import Path

import orjson

_MAX_MEMORY = 64 << 20
_MAX_ENTRY = 1 << 20
_MAX_PAGES = 65536  # 256 MiB with default 4 KiB pages, shared by local projects


@dataclass(frozen=True, slots=True)
class Checkpoint:
    revision: int
    last_id: int
    payload: bytes


_memory: OrderedDict[tuple[str, str | None], Checkpoint] = OrderedDict()
_memory_size = 0
_lock = threading.Lock()


def _disk_key(key: str | None) -> str | bytes:
    # SQLite distinguishes the manifest (BLOB) from every possible TEXT key.
    return b"" if key is None else key


def remember(scope: str, entries: dict[str | None, Checkpoint]):
    """Hand off completed immutable results before scheduling optional disk I/O."""
    global _memory_size
    with _lock:
        for key, entry in entries.items():
            if len(entry.payload) > _MAX_ENTRY:
                continue
            token = (scope, key)
            old = _memory.get(token)
            if old and old.revision > entry.revision:
                continue
            if old:
                _memory_size -= len(old.payload)
            _memory[token] = entry
            _memory.move_to_end(token)
            _memory_size += len(entry.payload)
            while _memory_size > _MAX_MEMORY or len(_memory) > 8192:
                _memory_size -= len(_memory.popitem(last=False)[1].payload)


@contextmanager
def connection(root: Path, *, write=False, timeout_ms=0):
    folder = root / ".visml-cache"
    path = folder / "series-v3.sqlite"
    if write:
        folder.mkdir(mode=0o700, exist_ok=True)
    if (
        folder.is_symlink()
        or path.is_symlink()
        or (path.exists() and not path.is_file())
        or (not write and not path.is_file())
    ):
        raise FileNotFoundError(path)
    mode = "rwc" if write else "ro"
    with closing(
        sqlite3.connect(
            f"{path.absolute().as_uri()}?mode={mode}",
            uri=True,
            timeout=timeout_ms / 1000,
        )
    ) as conn:
        if write:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            conn.execute(f"PRAGMA max_page_count={_MAX_PAGES}")
            conn.execute("BEGIN IMMEDIATE")
            conn.execute("""CREATE TABLE IF NOT EXISTS checkpoints(
                scope TEXT, metric_key TEXT, revision INTEGER, last_id INTEGER,
                payload BLOB, touched_at REAL NOT NULL DEFAULT 0,
                UNIQUE(scope,metric_key))""")
            cols = {row[1] for row in conn.execute("PRAGMA table_info(checkpoints)")}
            if "touched_at" not in cols:
                conn.execute(
                    "ALTER TABLE checkpoints ADD COLUMN touched_at REAL NOT NULL DEFAULT 0"
                )
        with conn:
            yield conn


def read(
    root: Path, scope: str, keys: Set[str | None], revision: int
) -> dict[str | None, Checkpoint]:
    hits = {}
    with _lock:
        for key in keys:
            entry = _memory.get((scope, key))
            if entry and entry.revision <= revision:
                _memory.move_to_end((scope, key))
                hits[key] = entry
    if len(hits) == len(keys):
        return hits
    loaded = {}
    try:
        with connection(root) as conn:
            for key in keys - hits.keys():
                row = conn.execute(
                    "SELECT revision,last_id,payload FROM checkpoints "
                    "WHERE scope=? AND metric_key=? AND revision<=?",
                    (scope, _disk_key(key), revision),
                ).fetchone()
                if row:
                    # Bind compressed data to its cursor and identity. A damaged
                    # checkpoint is a miss, never a partial incremental baseline,
                    # and must not abort loading other healthy keys in the batch.
                    try:
                        decoder = zlib.decompressobj()
                        raw = decoder.decompress(row[2], _MAX_ENTRY + 1)
                        if decoder.eof and len(raw) <= _MAX_ENTRY:
                            identity, payload = orjson.loads(raw)
                            if identity == [scope, key, row[0], row[1]]:
                                loaded[key] = Checkpoint(
                                    row[0], row[1], orjson.dumps(payload)
                                )
                    except (zlib.error, ValueError, TypeError):
                        continue
    except (OSError, sqlite3.Error):
        pass
    remember(scope, loaded)
    return hits | loaded


def persist(
    root: Path, scope: str, entries: dict[str | None, Checkpoint], timeout_ms: int
):
    now = time.time()
    rows = []
    for key, entry in entries.items():
        identity = (scope, key, entry.revision, entry.last_id)
        raw = b"[" + orjson.dumps(identity) + b"," + entry.payload + b"]"
        if len(raw) <= _MAX_ENTRY:
            rows.append(
                (
                    scope,
                    _disk_key(key),
                    entry.revision,
                    entry.last_id,
                    zlib.compress(raw, 1),
                    now,
                )
            )
    if not rows:
        return
    with connection(root, write=True, timeout_ms=timeout_ms) as conn:
        if (
            conn.execute("PRAGMA page_count").fetchone()[0]
            - conn.execute("PRAGMA freelist_count").fetchone()[0]
            > _MAX_PAGES * 0.9
        ):
            conn.execute(
                "DELETE FROM checkpoints WHERE rowid IN "
                "(SELECT rowid FROM checkpoints ORDER BY touched_at ASC, rowid ASC LIMIT 512)"
            )
        conn.executemany(
            """INSERT INTO checkpoints(scope,metric_key,revision,last_id,payload,touched_at)
            VALUES(?,?,?,?,?,?)
            ON CONFLICT(scope,metric_key) DO UPDATE SET
            revision=excluded.revision,last_id=excluded.last_id,
            payload=excluded.payload,touched_at=excluded.touched_at
            WHERE excluded.revision>=checkpoints.revision""",
            rows,
        )


CACHE_PUBLISH_ENABLED = True


class PublishBudget:
    """One busy store ends optional writes for the entire direct query."""

    def __init__(self):
        self.remaining = 0.250 if CACHE_PUBLISH_ENABLED else 0.0

    def write(self, root: Path, scope: str, entries: dict[str | None, Checkpoint]):
        if self.remaining <= 0:
            return
        start = time.monotonic()
        try:
            persist(root, scope, entries, min(25, int(1000 * self.remaining)))
        except (sqlite3.Error, OSError):
            self.remaining = 0
        finally:
            self.remaining -= time.monotonic() - start


# Queue keys only. All pending payloads share the memory bound with readers.
_WRITER = ThreadPoolExecutor(max_workers=1, thread_name_prefix="visml-projection")
_pending: OrderedDict[tuple[Path, str], set[str | None]] = OrderedDict()
_draining = False


def _drain():
    global _draining
    while True:
        with _lock:
            if not _pending:
                _draining = False
                return
            (root, scope), keys = _pending.popitem(last=False)
            entries = {
                key: _memory[scope, key] for key in keys if (scope, key) in _memory
            }
        try:
            if entries:
                PublishBudget().write(root, scope, entries)
        except Exception:
            logging.getLogger(__name__).exception("Optional chart publication failed")


def publish(root, scope, entries, budget: PublishBudget, *, background: bool):
    global _draining
    if budget.remaining <= 0:
        return
    if not background:
        budget.write(root, scope, entries)
        return
    with _lock:
        token = (root, scope)
        keys = _pending.setdefault(token, set())
        keys.update(key for key in entries if (scope, key) in _memory)
        if len(keys) > 8192:
            keys.intersection_update(k for s, k in _memory if s == scope)
        _pending.move_to_end(token)
        if len(_pending) > 16:
            _pending.popitem(last=False)
        if not _draining:
            try:
                _WRITER.submit(_drain)
            except RuntimeError:
                _pending.clear()
                return
            _draining = True


def flush(timeout: float = 5.0) -> None:
    """Wait for queued optional background cache writes to finish."""
    _WRITER.submit(lambda: None).result(timeout=timeout)


def clear_memory() -> None:
    """Drop in-memory checkpoints without touching the on-disk SQLite cache."""
    global _memory_size
    with _lock:
        _memory.clear()
        _memory_size = 0
