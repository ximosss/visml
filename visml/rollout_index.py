"""Disposable per-project rollout projections. Writers never open these files."""

from __future__ import annotations

import heapq
import json
import os
import sqlite3
import tempfile
import threading
import uuid
from collections import OrderedDict
from contextlib import closing, contextmanager
from functools import lru_cache
from pathlib import Path

from visml import facts, read_guard
from visml.sidecar import StripedLocks, open_sidecar_sqlite, sidecar_path
from visml.storage import data_root, digest, read_db_instance
from visml.storage import db as _storage_db

_LOCKS = StripedLocks(64)


def identity(project, src):
    return digest([facts.db_identity(project), read_db_instance(src)])


def _path(project, kind, *, create):
    ver = "v2" if kind == "samples" else "v1"
    return sidecar_path(
        data_root(),
        f"{kind}-{ver}-{digest(project)}.sqlite",
        create=create,
        require_existing_file=False,
    )


def published_meta(project, instance):
    """Read the last complete sample summary. Never initiate a build for Overview."""
    try:
        path = _path(project, "samples", create=False)
        with closing(open_sidecar_sqlite(path, write=False, timeout_s=0.05)) as conn:
            conn.row_factory = sqlite3.Row
            conn.execute("BEGIN")
            if conn.execute(
                "SELECT 1 FROM provenance WHERE instance=?", (instance,)
            ).fetchone():
                return conn.execute("SELECT * FROM vis_run_table_meta").fetchall()
    except (sqlite3.DatabaseError, OSError):
        pass
    return []


def invalidate_pages(conn):
    conn.execute("UPDATE provenance SET generation=?", (uuid.uuid4().hex,))


def checkpoint(conn: sqlite3.Connection) -> None:
    """Commit completed per-run rollout index progress and reopen the write txn."""
    conn.commit()
    conn.execute("BEGIN IMMEDIATE")


@lru_cache(maxsize=1)
def _scratch(pid):
    # Keep opaque cursors usable across requests on a read-only data volume.
    return tempfile.TemporaryDirectory(prefix="visml-rollouts-")


def _configure_write_conn(conn: sqlite3.Connection) -> None:
    conn.row_factory = sqlite3.Row
    read_guard.install_progress_handler(conn)


def _prepare(project, kind, db_fn, populate, *, temporary):
    path = (
        Path(_scratch(os.getpid()).name) / f"{kind}-{digest(project)}.sqlite"
        if temporary
        else _path(project, kind, create=True)
    )
    conn = open_sidecar_sqlite(
        path, write=True, timeout_s=1.0, on_open=_configure_write_conn
    )
    try:
        # Serialize publication before opening a source snapshot, including across
        # processes. Release both the writer and source before filtering/sorting.
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            "CREATE TABLE IF NOT EXISTS provenance(instance TEXT PRIMARY KEY,generation TEXT)"
        )
        db_kwargs = (
            {"readonly": True, "streaming_scan": True}
            if db_fn is _storage_db
            else {"readonly": True}
        )
        with db_fn(project, **db_kwargs) as src:
            src.execute("BEGIN")
            instance = identity(project, src)
            reset = not conn.execute(
                "SELECT 1 FROM provenance WHERE instance=?", (instance,)
            ).fetchone()
            if reset:
                conn.execute("DELETE FROM provenance")
                conn.execute(
                    "INSERT INTO provenance VALUES(?,?)", (instance, uuid.uuid4().hex)
                )
            populate(src, conn, reset)
        conn.commit()
        conn.execute("BEGIN")
        if not conn.execute(
            "SELECT 1 FROM provenance WHERE instance=?", (instance,)
        ).fetchone():
            raise sqlite3.OperationalError("rollout source changed during publication")
        return conn
    except BaseException:
        conn.close()
        raise


@contextmanager
def snapshot(project, kind, db_fn, populate):
    lock = _LOCKS.for_key(f"{project}:{kind}")
    while not lock.acquire(timeout=0.05):
        read_guard.check_cancelled()
    try:
        try:
            conn = _prepare(project, kind, db_fn, populate, temporary=False)
        except (OSError, sqlite3.DatabaseError):
            read_guard.check_cancelled()
            conn = _prepare(project, kind, db_fn, populate, temporary=True)
    finally:
        lock.release()
    with closing(conn):
        yield conn


def window(conn, table, column, token):
    """Pin append-only pagination. A destructive edit forces an explicit restart."""
    generation = conn.execute("SELECT generation FROM provenance").fetchone()[0]
    high = conn.execute(f"SELECT coalesce(max({column}),0) FROM {table}").fetchone()[0]
    if token is not None:
        prefix, _, value = str(token).partition(".")
        if (
            prefix != generation
            or len(value) > 19
            or not value.isdecimal()
            or int(value) > high
        ):
            raise ValueError("Rollout snapshot expired")
        high = int(value)
    return high, f"{generation}.{high}"


# A live dynamic ranking reuses the best K rows from its previous prefix.
# Encoded copies keep the byte budget explicit and prevent callers mutating hits.
_RANK_LOCK = threading.Lock()
_RANKS: OrderedDict[str, tuple[int, int, bytes]] = OrderedDict()


def ranked_page(matches, field, key, descending, offset, limit, *, token, query, tie):
    """Stream a dynamic ranking with stable ties. Cache only live first pages."""

    def rank(item):
        value = field(item)
        return (
            value is not None if descending else value is None,
            key(value) if value is not None else (),
        )

    select = heapq.nlargest if descending else heapq.nsmallest
    cache_key = None
    after = None
    saved = []
    total = 0
    if token and not offset:
        generation, watermark = token.split(".")
        high = int(watermark)
        cache_key = digest([generation, query, descending, limit])
        with _RANK_LOCK:
            prior = _RANKS.get(cache_key)
        if prior and prior[0] <= high:
            after, total, encoded = prior
            saved = json.loads(encoded)
            if after == high:
                return saved, total

    def counted():
        nonlocal total
        for item in matches(after):
            total += 1
            yield item

    page = select(offset + limit, counted(), key=rank)
    if saved:
        # Prior and delta are both ordered by the same deterministic tie breaker.
        page = select(limit, sorted(saved + page, key=tie), key=rank)
    if cache_key:
        encoded = json.dumps(page, ensure_ascii=False, separators=(",", ":")).encode()
        if len(encoded) <= 512 * 1024:
            with _RANK_LOCK:
                if cache_key not in _RANKS or _RANKS[cache_key][0] < high:
                    _RANKS[cache_key] = (high, total, encoded)
                    _RANKS.move_to_end(cache_key)
                    if len(_RANKS) > 32:
                        _RANKS.popitem(last=False)
    return page[offset:], total
