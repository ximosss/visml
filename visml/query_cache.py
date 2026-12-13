"""Disposable per-project read-path cache sidecar. Writers never open these files.

Stores derived query projections outside `<project>.db` so live training writers
never contend on SQLite write locks with UI/CLI read paths (`runs`, `catalog`,
`metric_query`, and read-side auto-summary checkpoints).
"""

from __future__ import annotations

import hashlib
import sqlite3
import threading
import time
from collections.abc import Iterable, Mapping
from contextlib import closing, contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import orjson

_MAX_PAGES = 65536  # ~256 MiB at 4 KiB pages
_MAX_METRICS_BLOBS = 64
_LOCKS = [threading.Lock() for _ in range(64)]


@dataclass(frozen=True, slots=True)
class Provenance:
    """Identity binding a sidecar cache to one exact source DB instance."""

    db_path: str
    db_ino: int
    db_instance: str

    @property
    def valid(self) -> bool:
        return bool(self.db_path and self.db_ino > 0 and self.db_instance)


def _project_hash(project: str) -> str:
    return hashlib.sha256(project.encode("utf-8")).hexdigest()[:16]


def cache_path(root: Path, project: str, *, create: bool = False) -> Path:
    folder = root / ".visml-cache"
    if create:
        folder.mkdir(mode=0o700, exist_ok=True)
    path = folder / f"query-v1-{_project_hash(project)}.sqlite"
    if (
        folder.is_symlink()
        or path.is_symlink()
        or (path.exists() and not path.is_file())
        or (not create and not path.is_file())
    ):
        raise FileNotFoundError(path)
    return path


def _ensure_schema(conn: sqlite3.Connection) -> None:
    conn.execute(
        """CREATE TABLE IF NOT EXISTS provenance(
            id INTEGER PRIMARY KEY CHECK(id=1),
            db_path TEXT NOT NULL,
            db_ino INTEGER NOT NULL,
            db_instance TEXT NOT NULL
        )"""
    )
    conn.execute(
        """CREATE TABLE IF NOT EXISTS query_blobs(
            kind TEXT PRIMARY KEY,
            watermark TEXT NOT NULL,
            payload BLOB NOT NULL,
            touched_at REAL NOT NULL DEFAULT 0
        )"""
    )
    conn.execute(
        """CREATE TABLE IF NOT EXISTS run_agg_meta(
            run_id TEXT PRIMARY KEY,
            generation INTEGER NOT NULL,
            revision INTEGER NOT NULL,
            row_count INTEGER NOT NULL,
            last_step INTEGER,
            min_id INTEGER,
            max_id INTEGER,
            run_name TEXT,
            last_timestamp TEXT,
            mutation_seq INTEGER NOT NULL DEFAULT -1
        ) WITHOUT ROWID"""
    )
    conn.execute(
        """CREATE TABLE IF NOT EXISTS run_catalog_meta(
            run_id TEXT PRIMARY KEY,
            generation INTEGER NOT NULL,
            revision INTEGER NOT NULL,
            last_metric_id INTEGER NOT NULL,
            row_count INTEGER NOT NULL,
            total_bytes INTEGER NOT NULL,
            mutation_seq INTEGER NOT NULL DEFAULT -1
        ) WITHOUT ROWID"""
    )
    conn.execute(
        """CREATE TABLE IF NOT EXISTS run_catalog_keys(
            run_id TEXT NOT NULL,
            metric_key TEXT NOT NULL,
            count INTEGER NOT NULL,
            has_numeric INTEGER NOT NULL,
            has_non_numeric INTEGER NOT NULL,
            PRIMARY KEY(run_id, metric_key)
        ) WITHOUT ROWID"""
    )
    conn.execute(
        """CREATE TABLE IF NOT EXISTS summary_checkpoints(
            run_id TEXT PRIMARY KEY,
            generation INTEGER NOT NULL,
            revision INTEGER NOT NULL,
            last_rowid INTEGER NOT NULL,
            defs_hash TEXT NOT NULL,
            mutation_seq INTEGER NOT NULL,
            auto_summary BLOB NOT NULL,
            stats BLOB NOT NULL
        ) WITHOUT ROWID"""
    )
    conn.execute(
        """CREATE TABLE IF NOT EXISTS legacy_latest_summaries(
            run_id TEXT PRIMARY KEY,
            generation INTEGER NOT NULL,
            revision INTEGER NOT NULL,
            last_rowid INTEGER NOT NULL,
            mutation_seq INTEGER NOT NULL,
            payload BLOB NOT NULL
        ) WITHOUT ROWID"""
    )


def _provenance_matches(conn: sqlite3.Connection, prov: Provenance) -> bool:
    row = conn.execute(
        "SELECT db_path, db_ino, db_instance FROM provenance WHERE id=1"
    ).fetchone()
    if row is None:
        return False
    return (
        row[0] == prov.db_path
        and int(row[1]) == prov.db_ino
        and row[2] == prov.db_instance
    )


def _reset_all_tables(conn: sqlite3.Connection, prov: Provenance) -> None:
    for table in (
        "query_blobs",
        "run_agg_meta",
        "run_catalog_meta",
        "run_catalog_keys",
        "summary_checkpoints",
        "legacy_latest_summaries",
    ):
        conn.execute(f"DELETE FROM {table}")
    conn.execute(
        "INSERT INTO provenance(id, db_path, db_ino, db_instance) VALUES(1, ?, ?, ?) "
        "ON CONFLICT(id) DO UPDATE SET db_path=excluded.db_path, "
        "db_ino=excluded.db_ino, db_instance=excluded.db_instance",
        (prov.db_path, prov.db_ino, prov.db_instance),
    )


@contextmanager
def open_read(root: Path, project: str, prov: Provenance):
    """Open a read-only snapshot of the sidecar cache, or yield None on miss/mismatch."""
    if not prov.valid:
        yield None
        return
    try:
        path = cache_path(root, project, create=False)
        conn = sqlite3.connect(
            f"{path.absolute().as_uri()}?mode=ro",
            uri=True,
            timeout=0.05,
        )
    except (OSError, sqlite3.Error):
        yield None
        return
    with closing(conn):
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("BEGIN")
            if not _provenance_matches(conn, prov):
                yield None
                return
        except sqlite3.Error:
            yield None
            return
        yield conn


@contextmanager
def _open_write(root: Path, project: str, prov: Provenance, *, timeout_ms: int = 50):
    lock = _LOCKS[hash((str(root), project)) % len(_LOCKS)]
    if not lock.acquire(timeout=max(0.05, timeout_ms / 1000.0)):
        raise sqlite3.OperationalError("query_cache lock busy")
    try:
        path = cache_path(root, project, create=True)
        with closing(
            sqlite3.connect(
                f"{path.absolute().as_uri()}?mode=rwc",
                uri=True,
                timeout=max(0.01, timeout_ms / 1000.0),
            )
        ) as conn:
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            conn.execute(f"PRAGMA max_page_count={_MAX_PAGES}")
            conn.execute("BEGIN IMMEDIATE")
            _ensure_schema(conn)
            if not _provenance_matches(conn, prov):
                _reset_all_tables(conn, prov)
            with conn:
                yield conn
    finally:
        lock.release()


def read_blob(
    root: Path, project: str, prov: Provenance, kind: str, watermark: str
) -> Any | None:
    with open_read(root, project, prov) as conn:
        if conn is None:
            return None
        try:
            row = conn.execute(
                "SELECT payload FROM query_blobs WHERE kind=? AND watermark=?",
                (kind, watermark),
            ).fetchone()
            return orjson.loads(row[0]) if row is not None else None
        except (sqlite3.Error, orjson.JSONDecodeError, ValueError):
            return None


def write_blob(
    root: Path,
    project: str,
    prov: Provenance,
    kind: str,
    watermark: str,
    payload: bytes,
    *,
    prune_metrics: bool = False,
) -> None:
    if not prov.valid:
        return
    try:
        with _open_write(root, project, prov) as conn:
            conn.execute(
                "INSERT INTO query_blobs(kind, watermark, payload, touched_at) VALUES(?,?,?,?) "
                "ON CONFLICT(kind) DO UPDATE SET watermark=excluded.watermark, "
                "payload=excluded.payload, touched_at=excluded.touched_at",
                (kind, watermark, payload, time.time()),
            )
            if prune_metrics:
                conn.execute(
                    "DELETE FROM query_blobs WHERE kind LIKE 'metrics:%' "
                    "AND kind NOT IN ("
                    "  SELECT kind FROM query_blobs WHERE kind LIKE 'metrics:%' "
                    "  ORDER BY touched_at DESC, rowid DESC LIMIT ?"
                    ")",
                    (_MAX_METRICS_BLOBS,),
                )
    except (OSError, sqlite3.Error):
        pass


def read_runs_bundle(
    root: Path,
    project: str,
    prov: Provenance,
    watermark: str,
) -> dict[str, Any]:
    """Read runs_agg blob, per-run agg meta, run_bytes, summary & legacy checkpoints in one open."""
    out: dict[str, Any] = {
        "agg_blob": None,
        "has_agg_meta": False,
        "agg_meta": {},
        "run_bytes": {},
        "summary_checkpoints": {},
        "legacy_latest": {},
    }
    with open_read(root, project, prov) as conn:
        if conn is None:
            return out
        try:
            blob_row = conn.execute(
                "SELECT payload FROM query_blobs WHERE kind='runs_agg' AND watermark=?",
                (watermark,),
            ).fetchone()
            if blob_row is not None:
                out["agg_blob"] = orjson.loads(blob_row[0])
            agg_rows = conn.execute(
                "SELECT run_id, generation, revision, row_count, last_step, min_id, max_id, "
                "run_name, last_timestamp, mutation_seq FROM run_agg_meta"
            ).fetchall()
            if agg_rows:
                out["has_agg_meta"] = True
                out["agg_meta"] = {
                    r["run_id"]: {
                        "generation": int(r["generation"]),
                        "revision": int(r["revision"]),
                        "row_count": int(r["row_count"]),
                        "last_step": r["last_step"],
                        "min_id": r["min_id"],
                        "max_id": r["max_id"],
                        "run_name": r["run_name"],
                        "last_timestamp": r["last_timestamp"],
                        "mutation_seq": int(r["mutation_seq"]),
                    }
                    for r in agg_rows
                }
            for r in conn.execute(
                "SELECT run_id, generation, total_bytes FROM run_catalog_meta"
            ):
                out["run_bytes"][r["run_id"]] = (
                    int(r["generation"]),
                    int(r["total_bytes"]),
                )
            for r in conn.execute(
                "SELECT run_id, generation, revision, last_rowid, defs_hash, "
                "mutation_seq, auto_summary, stats FROM summary_checkpoints"
            ):
                out["summary_checkpoints"][r["run_id"]] = {
                    "generation": int(r["generation"]),
                    "revision": int(r["revision"]),
                    "last_rowid": int(r["last_rowid"]),
                    "defs_hash": str(r["defs_hash"]),
                    "mutation_seq": int(r["mutation_seq"]),
                    "auto_summary": orjson.loads(r["auto_summary"]),
                    "stats": orjson.loads(r["stats"]),
                }
            for r in conn.execute(
                "SELECT run_id, generation, revision, last_rowid, mutation_seq, payload "
                "FROM legacy_latest_summaries"
            ):
                out["legacy_latest"][r["run_id"]] = {
                    "generation": int(r["generation"]),
                    "revision": int(r["revision"]),
                    "last_rowid": int(r["last_rowid"]),
                    "mutation_seq": int(r["mutation_seq"]),
                    "payload": orjson.loads(r["payload"]),
                }
        except (sqlite3.Error, orjson.JSONDecodeError, ValueError):
            pass
    return out


def publish_runs_bundle(
    root: Path,
    project: str,
    prov: Provenance,
    *,
    agg_blob: tuple[str, bytes] | None = None,
    agg_meta_updates: list[tuple[Any, ...]] = [],
    agg_deleted_runs: list[str] = [],
    summary_checkpoints: list[dict[str, Any]] = [],
    legacy_latest_updates: list[tuple[str, int, int, int, int, bytes]] = [],
) -> None:
    """Persist derived runs/summary checkpoints exclusively to the sidecar DB."""
    if not prov.valid:
        return
    if (
        agg_blob is None
        and not agg_meta_updates
        and not agg_deleted_runs
        and not summary_checkpoints
        and not legacy_latest_updates
    ):
        return
    try:
        with _open_write(root, project, prov) as conn:
            if agg_deleted_runs:
                conn.executemany(
                    "DELETE FROM run_agg_meta WHERE run_id=?",
                    [(rid,) for rid in agg_deleted_runs],
                )
                conn.executemany(
                    "DELETE FROM summary_checkpoints WHERE run_id=?",
                    [(rid,) for rid in agg_deleted_runs],
                )
                conn.executemany(
                    "DELETE FROM legacy_latest_summaries WHERE run_id=?",
                    [(rid,) for rid in agg_deleted_runs],
                )
            if agg_meta_updates:
                conn.executemany(
                    """INSERT INTO run_agg_meta(
                        run_id, generation, revision, row_count, last_step,
                        min_id, max_id, run_name, last_timestamp, mutation_seq
                    ) VALUES(?,?,?,?,?,?,?,?,?,?)
                    ON CONFLICT(run_id) DO UPDATE SET
                        generation=excluded.generation,
                        revision=excluded.revision,
                        row_count=excluded.row_count,
                        last_step=excluded.last_step,
                        min_id=excluded.min_id,
                        max_id=excluded.max_id,
                        run_name=excluded.run_name,
                        last_timestamp=excluded.last_timestamp,
                        mutation_seq=excluded.mutation_seq
                    WHERE excluded.generation > run_agg_meta.generation
                       OR (excluded.generation = run_agg_meta.generation
                           AND excluded.revision >= run_agg_meta.revision)""",
                    agg_meta_updates,
                )
            if agg_blob is not None:
                conn.execute(
                    "INSERT INTO query_blobs(kind, watermark, payload, touched_at) "
                    "VALUES('runs_agg',?,?,?) "
                    "ON CONFLICT(kind) DO UPDATE SET watermark=excluded.watermark, "
                    "payload=excluded.payload, touched_at=excluded.touched_at",
                    (agg_blob[0], agg_blob[1], time.time()),
                )
            if summary_checkpoints:
                conn.executemany(
                    """INSERT INTO summary_checkpoints(
                        run_id, generation, revision, last_rowid, defs_hash,
                        mutation_seq, auto_summary, stats
                    ) VALUES(?,?,?,?,?,?,?,?)
                    ON CONFLICT(run_id) DO UPDATE SET
                        generation=excluded.generation,
                        revision=excluded.revision,
                        last_rowid=excluded.last_rowid,
                        defs_hash=excluded.defs_hash,
                        mutation_seq=excluded.mutation_seq,
                        auto_summary=excluded.auto_summary,
                        stats=excluded.stats
                    WHERE excluded.generation > summary_checkpoints.generation
                       OR (excluded.generation = summary_checkpoints.generation
                           AND excluded.revision >= summary_checkpoints.revision)""",
                    [
                        (
                            cp["run_id"],
                            int(cp["generation"]),
                            int(cp["revision"]),
                            int(cp["last_rowid"]),
                            str(cp["defs_hash"]),
                            int(cp["mutation_seq"]),
                            orjson.dumps(cp["auto_summary"]),
                            orjson.dumps(cp["stats"]),
                        )
                        for cp in summary_checkpoints
                    ],
                )
            if legacy_latest_updates:
                conn.executemany(
                    """INSERT INTO legacy_latest_summaries(
                        run_id, generation, revision, last_rowid, mutation_seq, payload
                    ) VALUES(?,?,?,?,?,?)
                    ON CONFLICT(run_id) DO UPDATE SET
                        generation=excluded.generation,
                        revision=excluded.revision,
                        last_rowid=excluded.last_rowid,
                        mutation_seq=excluded.mutation_seq,
                        payload=excluded.payload
                    WHERE excluded.generation > legacy_latest_summaries.generation
                       OR (excluded.generation = legacy_latest_summaries.generation
                           AND excluded.revision >= legacy_latest_summaries.revision)""",
                    legacy_latest_updates,
                )
    except (OSError, sqlite3.Error):
        pass


def read_catalog_bundle(
    root: Path,
    project: str,
    prov: Provenance,
    watermark: str,
) -> dict[str, Any]:
    """Read catalog blob and per-run catalog index from the sidecar DB."""
    out: dict[str, Any] = {
        "blob": None,
        "meta_by_run": {},
        "keys_by_run": {},
    }
    with open_read(root, project, prov) as conn:
        if conn is None:
            return out
        try:
            blob_row = conn.execute(
                "SELECT payload FROM query_blobs WHERE kind='catalog' AND watermark=?",
                (watermark,),
            ).fetchone()
            if blob_row is not None:
                out["blob"] = orjson.loads(blob_row[0])
                return out
            for r in conn.execute(
                "SELECT run_id, generation, revision, last_metric_id, row_count, "
                "total_bytes, mutation_seq FROM run_catalog_meta"
            ):
                out["meta_by_run"][r["run_id"]] = (
                    int(r["generation"]),
                    int(r["revision"]),
                    int(r["last_metric_id"]),
                    int(r["row_count"]),
                    int(r["total_bytes"]),
                    int(r["mutation_seq"]),
                )
            for r in conn.execute(
                "SELECT run_id, metric_key, count, has_numeric, has_non_numeric "
                "FROM run_catalog_keys"
            ):
                out["keys_by_run"].setdefault(r["run_id"], {})[r["metric_key"]] = [
                    int(r["count"]),
                    int(r["has_numeric"]),
                    int(r["has_non_numeric"]),
                ]
        except (sqlite3.Error, orjson.JSONDecodeError, ValueError):
            pass
    return out


def publish_catalog_bundle(
    root: Path,
    project: str,
    prov: Provenance,
    *,
    watermark: str,
    result_bytes: bytes,
    updated_meta: list[tuple[str, int, int, int, int, int, int]],
    updated_keys: Mapping[str, Mapping[str, list[int]]],
    deleted_runs: list[str],
) -> None:
    """Persist per-run catalog index & catalog blob to the sidecar DB."""
    if not prov.valid:
        return
    try:
        with _open_write(root, project, prov) as conn:
            if deleted_runs:
                conn.executemany(
                    "DELETE FROM run_catalog_meta WHERE run_id=?",
                    [(rid,) for rid in deleted_runs],
                )
                conn.executemany(
                    "DELETE FROM run_catalog_keys WHERE run_id=?",
                    [(rid,) for rid in deleted_runs],
                )
            for rid, gen, rev, last_id, rc, tb, mut_seq in updated_meta:
                existing = conn.execute(
                    "SELECT generation, revision FROM run_catalog_meta WHERE run_id=?",
                    (rid,),
                ).fetchone()
                if existing is not None:
                    old_gen, old_rev = int(existing[0]), int(existing[1])
                    if (gen, rev) < (old_gen, old_rev):
                        continue
                conn.execute(
                    """INSERT INTO run_catalog_meta(
                        run_id, generation, revision, last_metric_id,
                        row_count, total_bytes, mutation_seq
                    ) VALUES(?,?,?,?,?,?,?)
                    ON CONFLICT(run_id) DO UPDATE SET
                        generation=excluded.generation,
                        revision=excluded.revision,
                        last_metric_id=excluded.last_metric_id,
                        row_count=excluded.row_count,
                        total_bytes=excluded.total_bytes,
                        mutation_seq=excluded.mutation_seq""",
                    (rid, gen, rev, last_id, rc, tb, mut_seq),
                )
                rkeys = updated_keys.get(rid)
                if rkeys is not None:
                    conn.execute("DELETE FROM run_catalog_keys WHERE run_id=?", (rid,))
                    if rkeys:
                        conn.executemany(
                            "INSERT INTO run_catalog_keys VALUES(?,?,?,?,?)",
                            [
                                (rid, mk, int(cnt), int(hnum), int(hnon))
                                for mk, (cnt, hnum, hnon) in rkeys.items()
                            ],
                        )
            conn.execute(
                "INSERT INTO query_blobs(kind, watermark, payload, touched_at) "
                "VALUES('catalog',?,?,?) "
                "ON CONFLICT(kind) DO UPDATE SET watermark=excluded.watermark, "
                "payload=excluded.payload, touched_at=excluded.touched_at",
                (watermark, result_bytes, time.time()),
            )
    except (OSError, sqlite3.Error):
        pass


def read_run_query_hints(
    root: Path,
    project: str,
    prov: Provenance,
    run_ids: Iterable[str],
    metric_keys: list[str],
    revisions: Mapping[str, int],
    generations: Mapping[str, int],
    mutations: Mapping[str, int],
) -> tuple[dict[str, list[str]], dict[str, dict[str, Any]]]:
    """Read optional per-run bounds and key-presence hints from the sidecar DB."""
    rids = list(run_ids)
    if not rids or not prov.valid:
        return {}, {}
    keys: dict[str, list[str]] = {}
    bounds: dict[str, dict[str, Any]] = {}
    with open_read(root, project, prov) as conn:
        if conn is None:
            return {}, {}
        try:
            placeholders = ",".join("?" for _ in rids)
            for row in conn.execute(
                "SELECT run_id, generation, revision, row_count, min_id, max_id, mutation_seq "
                f"FROM run_agg_meta WHERE run_id IN ({placeholders})",
                rids,
            ):
                rid = row["run_id"]
                rev = int(row["revision"])
                if (
                    rev > 0
                    and revisions.get(rid) == rev
                    and int(row["generation"]) == generations.get(rid, 0)
                    and int(row["mutation_seq"]) == mutations.get(rid, 0)
                    and int(row["row_count"]) > 0
                ):
                    bounds[rid] = {
                        "min_id": row["min_id"],
                        "max_id": row["max_id"],
                        "n": int(row["row_count"]),
                    }
            valid: set[str] = set()
            for row in conn.execute(
                "SELECT run_id, generation, revision, mutation_seq "
                f"FROM run_catalog_meta WHERE run_id IN ({placeholders})",
                rids,
            ):
                rid = row["run_id"]
                rev = int(row["revision"])
                if (
                    rev > 0
                    and revisions.get(rid) == rev
                    and int(row["generation"]) == generations.get(rid, 0)
                    and int(row["mutation_seq"]) == mutations.get(rid, 0)
                ):
                    valid.add(rid)
            if valid and metric_keys:
                wanted = ",".join("?" for _ in metric_keys)
                present: dict[str, set[str]] = {rid: set() for rid in valid}
                for row in conn.execute(
                    "SELECT run_id, metric_key FROM run_catalog_keys "
                    f"WHERE run_id IN ({placeholders}) AND metric_key IN ({wanted})",
                    (*rids, *metric_keys),
                ):
                    rid = row["run_id"]
                    if rid in valid:
                        present[rid].add(row["metric_key"])
                keys = {
                    rid: [k for k in metric_keys if k in found]
                    for rid, found in present.items()
                }
        except sqlite3.Error:
            return {}, {}
    return keys, bounds
