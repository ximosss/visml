"""Generation-isolated series projection, chunked delta catch-up, and budgeted CAS publication (A1 + A2).

Separates derived chart cache extraction and atomic publication from factual
metric query coordination (T05 MetricTruth).

Invariants enforced by this module:
- Generation & instance isolation (A1): v2 projection tables
  (`vis_series_proj_v2_runs`, `vis_series_proj_v2_points`) are isolated from
  legacy v1 `vis_series_cache*` tables and carry `(generation, db_instance_id,
  run_generation, revision, defs_hash, max_points, last_metric_id,
  cached_row_count, mutation_seq)`. Legacy or mismatched-generation entries are
  never trusted as exact hits or delta baselines.
- Snapshot isolation (A1): responses are materialized strictly from the caller's
  pinned read snapshot, never by re-opening a newer shared cache row.
- Chunked delta catch-up (A2a): trusted append-only tails are read in bounded
  chunks (`SERIES_INCREMENTAL_MAX_DELTA`, default 2000 rows per chunk) rather
  than falling back to full-history rescans when backlog exceeds one chunk.
- Shared lock wait budget (A2b): a single `PublishBudget` caps total optional
  cache-write lock wait across all runs in one query; once busy or exhausted,
  remaining optional publishes are skipped immediately while computed results
  return normally.
"""

from __future__ import annotations

import math
import sqlite3
import threading
import time
import zlib
from collections import OrderedDict
from datetime import datetime
from typing import Any

import orjson

from visml import facts, read_guard
from visml.definitions import compile_definitions, resolve_compiled_definition
from visml.projections import SERIES_PROJECTION_GENERATION
from visml.storage import db as storage_db
from visml.storage import (
    digest,
    ensure_db_instance,
    read_db_instance,
    read_run_instance_generations,
)

SERIES_CACHE_MAX_POINTS = 512
STREAMING_RAW_THRESHOLD = 2048
STREAMING_RUN_THRESHOLD = 40_000
SERIES_INCREMENTAL_MAX_DELTA = 2000
CACHE_WRITE_BUSY_TIMEOUT_MS = 250
CACHE_PUBLISH_ENABLED = True
_NONFINITE_STRS = frozenset(("NaN", "Infinity", "-Infinity"))

_PROJ_RUNS_TABLE = "vis_series_proj_v2_runs"
_PROJ_POINTS_TABLE = "vis_series_proj_v2_points"

_SERIES_MEM_CACHE_MAX = 16384
_SERIES_MEM_CACHE: OrderedDict[tuple[Any, ...], dict[str, Any]] = OrderedDict()
_SERIES_MEM_LOCK = threading.Lock()

_SERIES_SCHEMA_LOCK = threading.Lock()
_SERIES_SCHEMA_READY: set[tuple[str, int]] = set()

_EXTRACT_LOCK = threading.Lock()
_EXTRACT_INFLIGHT: dict[tuple[Any, ...], threading.Event] = {}


class PublishBudget:
    """Shared per-request wait budget for optional derived-cache publication (A2b).

    Once any optional write hits a busy SQLite lock or exhausts the budget,
    all remaining optional writes in the same request are skipped immediately.
    """

    __slots__ = ("enabled", "max_wait_s", "remaining_s", "exhausted")

    def __init__(
        self,
        max_wait_ms: int = CACHE_WRITE_BUSY_TIMEOUT_MS,
        *,
        enabled: bool | None = None,
    ) -> None:
        self.enabled = CACHE_PUBLISH_ENABLED if enabled is None else enabled
        self.max_wait_s = max(0.0, max_wait_ms / 1000.0)
        self.remaining_s = self.max_wait_s
        self.exhausted = not self.enabled

    def can_publish(self) -> bool:
        return self.enabled and not self.exhausted and self.remaining_s > 0.0

    def remaining_ms(self) -> int:
        if not self.can_publish():
            return 0
        return max(1, int(self.remaining_s * 1000))

    def record(self, elapsed_s: float, *, busy: bool) -> None:
        self.remaining_s = max(0.0, self.remaining_s - max(0.0, elapsed_s))
        if busy or self.remaining_s <= 0.0:
            self.exhausted = True


def series_mem_get(key: tuple[Any, ...]) -> dict[str, Any] | None:
    with _SERIES_MEM_LOCK:
        hit = _SERIES_MEM_CACHE.get(key)
        if hit is not None:
            _SERIES_MEM_CACHE.move_to_end(key)
        return hit


def series_mem_put(key: tuple[Any, ...], value: dict[str, Any]) -> None:
    with _SERIES_MEM_LOCK:
        _SERIES_MEM_CACHE[key] = value
        _SERIES_MEM_CACHE.move_to_end(key)
        while len(_SERIES_MEM_CACHE) > _SERIES_MEM_CACHE_MAX:
            _SERIES_MEM_CACHE.popitem(last=False)


def _mem_key(
    db_id: tuple[str, int],
    db_inst: str,
    run_gen: int,
    rid: str,
    x_axis: str,
    rev: int,
    defs_hash: str,
    mk: str,
) -> tuple[Any, ...]:
    return (
        db_id,
        db_inst,
        run_gen,
        SERIES_PROJECTION_GENERATION,
        rid,
        x_axis,
        rev,
        defs_hash,
        mk,
    )


def ensure_series_cache_schema(conn, db_id: tuple[str, int]) -> str:
    """Ensure v2 projection tables and DB/run instance tracking exist; return db_instance_id."""
    db_inst = ensure_db_instance(conn)
    with _SERIES_SCHEMA_LOCK:
        if db_id[1] != 0 and db_id in _SERIES_SCHEMA_READY:
            return db_inst
    facts.ensure_mutation_tracker(conn)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_run_instances("
        "run_id TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 0)"
    )
    conn.execute(
        f"CREATE TABLE IF NOT EXISTS {_PROJ_RUNS_TABLE}("
        "run_id TEXT NOT NULL, x_axis TEXT NOT NULL,"
        " generation INTEGER NOT NULL,"
        " db_instance_id TEXT NOT NULL,"
        " run_generation INTEGER NOT NULL DEFAULT 0,"
        " revision INTEGER NOT NULL,"
        " defs_hash TEXT NOT NULL, max_points INTEGER NOT NULL,"
        " last_metric_id INTEGER NOT NULL DEFAULT 0,"
        " cached_row_count INTEGER NOT NULL DEFAULT 0,"
        " mutation_seq INTEGER NOT NULL DEFAULT -1,"
        " PRIMARY KEY(run_id, x_axis)) WITHOUT ROWID"
    )
    conn.execute(
        f"CREATE TABLE IF NOT EXISTS {_PROJ_POINTS_TABLE}("
        "run_id TEXT NOT NULL, x_axis TEXT NOT NULL, metric_key TEXT NOT NULL,"
        " original_count INTEGER NOT NULL, stat_count INTEGER NOT NULL,"
        " stat_min REAL, stat_max REAL, stat_sum REAL NOT NULL, points BLOB NOT NULL,"
        " PRIMARY KEY(run_id, x_axis, metric_key)) WITHOUT ROWID"
    )
    if db_id[1] != 0:
        with _SERIES_SCHEMA_LOCK:
            if len(_SERIES_SCHEMA_READY) >= 512:
                _SERIES_SCHEMA_READY.clear()
            _SERIES_SCHEMA_READY.add(db_id)
    return db_inst


def has_series_cache_tables(conn, db_id: tuple[str, int]) -> bool:
    with _SERIES_SCHEMA_LOCK:
        if db_id[1] != 0 and db_id in _SERIES_SCHEMA_READY:
            return True
    exists = bool(
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
            (_PROJ_RUNS_TABLE,),
        ).fetchone()
    )
    if exists and db_id[1] != 0:
        with _SERIES_SCHEMA_LOCK:
            if len(_SERIES_SCHEMA_READY) >= 512:
                _SERIES_SCHEMA_READY.clear()
            _SERIES_SCHEMA_READY.add(db_id)
    return exists


def minmax_sample_tuples(points, budget):
    if len(points) <= budget:
        return points
    if budget < 4:
        return [points[0], points[-1]]
    buckets = (budget - 2) // 2
    result = [points[0]]
    interior = points[1:-1]
    n_int = len(interior)
    for i in range(buckets):
        chunk = interior[i * n_int // buckets : (i + 1) * n_int // buckets]
        lo_idx = -1
        hi_idx = -1
        lo_val = 0.0
        hi_val = 0.0
        for j, pt in enumerate(chunk):
            y = pt[1]
            if isinstance(y, (int, float)) and math.isfinite(y):
                if lo_idx < 0:
                    lo_idx = hi_idx = j
                    lo_val = hi_val = y
                else:
                    if y < lo_val:
                        lo_val = y
                        lo_idx = j
                    if y > hi_val:
                        hi_val = y
                        hi_idx = j
        if lo_idx < 0:
            result.append(chunk[0])
        elif lo_idx == hi_idx:
            result.append(chunk[lo_idx])
        elif lo_idx < hi_idx:
            result.append(chunk[lo_idx])
            result.append(chunk[hi_idx])
        else:
            result.append(chunk[hi_idx])
            result.append(chunk[lo_idx])
    result.append(points[-1])
    return result


def scan_run_rows_sql(
    bounds: dict[str, Any] | None,
) -> tuple[str, tuple[Any, ...], bool]:
    """Choose a zero-temp-B-tree scan plan for a single run's metrics rows."""
    if bounds is not None:
        min_id = bounds.get("min_id")
        max_id = bounds.get("max_id")
        count = bounds.get("n", 0)
        if (
            isinstance(min_id, int)
            and isinstance(max_id, int)
            and max_id >= min_id
            and (max_id - min_id + 1) <= max(count * 4, 10000)
        ):
            return (
                "SELECT id,step,timestamp,metrics FROM metrics NOT INDEXED "
                "WHERE id BETWEEN ? AND ? AND run_id=? ORDER BY id",
                (min_id, max_id),
                True,
            )
    return (
        "SELECT id,step,timestamp,metrics FROM metrics WHERE run_id=? ORDER BY step",
        (),
        False,
    )


class StreamingSeriesAccumulator:
    """Exact for <=2048 points; O(1)-memory uniform chunk-minmax for giant dense runs."""

    __slots__ = (
        "original_count",
        "stat_count",
        "stat_min",
        "stat_max",
        "stat_sum",
        "raw",
        "emitted",
        "chunk_cap",
        "chunk_len",
        "c_first",
        "c_last",
        "c_min_pt",
        "c_max_pt",
        "c_min_y",
        "c_max_y",
    )

    def __init__(self) -> None:
        self.original_count = 0
        self.stat_count = 0
        self.stat_min: float | None = None
        self.stat_max: float | None = None
        self.stat_sum = 0.0
        self.raw: list[tuple[Any, ...]] | None = []
        self.emitted: list[tuple[Any, ...]] = []
        self.chunk_cap = 0
        self.chunk_len = 0
        self.c_first: tuple[Any, ...] | None = None
        self.c_last: tuple[Any, ...] | None = None
        self.c_min_pt: tuple[Any, ...] | None = None
        self.c_max_pt: tuple[Any, ...] | None = None
        self.c_min_y = 0.0
        self.c_max_y = 0.0

    def _flush_chunk(self) -> None:
        if self.chunk_len == 0:
            return
        candidates: list[tuple[Any, ...]] = []
        for pt in (self.c_first, self.c_min_pt, self.c_max_pt, self.c_last):
            if pt is not None:
                candidates.append(pt)
        by_id: dict[int, tuple[Any, ...]] = {}
        for pt in candidates:
            by_id[pt[3]] = pt
        if len(by_id) == 1:
            self.emitted.append(next(iter(by_id.values())))
        else:
            for rec_id in sorted(by_id):
                self.emitted.append(by_id[rec_id])
        self.chunk_len = 0
        self.c_first = None
        self.c_last = None
        self.c_min_pt = None
        self.c_max_pt = None

    def _push_chunk_point(self, pt: tuple[Any, ...]) -> None:
        if self.chunk_len == 0:
            self.c_first = pt
        self.c_last = pt
        y = pt[1]
        if isinstance(y, (int, float)) and math.isfinite(y):
            if self.c_min_pt is None:
                self.c_min_pt = self.c_max_pt = pt
                self.c_min_y = self.c_max_y = y
            else:
                if y < self.c_min_y:
                    self.c_min_y = y
                    self.c_min_pt = pt
                if y > self.c_max_y:
                    self.c_max_y = y
                    self.c_max_pt = pt
        self.chunk_len += 1
        if self.chunk_len >= self.chunk_cap:
            self._flush_chunk()

    def add(self, pt: tuple[Any, ...], rows_seen: int, est_total_rows: int) -> None:
        self.original_count += 1
        y = pt[1]
        if isinstance(y, (int, float)) and math.isfinite(y):
            self.stat_count += 1
            self.stat_sum += y
            if self.stat_min is None or y < self.stat_min:
                self.stat_min = y
            if self.stat_max is None or y > self.stat_max:
                self.stat_max = y

        if self.raw is not None:
            self.raw.append(pt)
            if len(self.raw) >= STREAMING_RAW_THRESHOLD:
                est_key_points = (
                    int(
                        len(self.raw)
                        * max(est_total_rows, rows_seen)
                        / max(1, rows_seen)
                    )
                    if est_total_rows > rows_seen
                    else len(self.raw) * 2
                )
                self.chunk_cap = max(8, est_key_points // SERIES_CACHE_MAX_POINTS)
                raw_pts = self.raw
                self.raw = None
                for p in raw_pts:
                    self._push_chunk_point(p)
        else:
            self._push_chunk_point(pt)
            if len(self.emitted) >= SERIES_CACHE_MAX_POINTS * 8:
                self.emitted = minmax_sample_tuples(
                    self.emitted, SERIES_CACHE_MAX_POINTS * 2
                )
                self.chunk_cap = max(self.chunk_cap * 2, 16)

    def finalize(
        self, budget: int, *, need_sort: bool
    ) -> tuple[int, int, float | None, float | None, float, list[tuple[Any, ...]]]:
        if self.raw is not None:
            pts = self.raw
            if need_sort and pts:
                pts.sort(key=lambda t: t[3])
            sampled = minmax_sample_tuples(pts, budget)
        else:
            self._flush_chunk()
            pts = self.emitted
            if need_sort and pts:
                pts.sort(key=lambda t: t[3])
            sampled = minmax_sample_tuples(pts, budget)
        return (
            self.original_count,
            self.stat_count,
            self.stat_min,
            self.stat_max,
            self.stat_sum,
            sampled,
        )


def materialize_cached_series(
    rid: str,
    metric_key: str,
    rev: int,
    *,
    original_count: int,
    stat_count: int,
    stat_min: float | None,
    stat_max: float | None,
    stat_sum: float,
    compact_points: list[list[Any]],
    max_points: int,
) -> dict[str, Any]:
    if len(compact_points) > max_points:
        sampled = minmax_sample_tuples(compact_points, max_points)
    else:
        sampled = compact_points
    out_points: list[dict[str, Any]] = []
    for pt in sampled:
        item: dict[str, Any] = {
            "x": pt[0],
            "y": pt[1],
            "step": pt[2],
            "record_id": pt[3],
            "timestamp": pt[4],
        }
        if pt[5] is not None:
            item["nonfinite"] = pt[5]
        out_points.append(item)
    downsampled = len(out_points) < original_count
    return {
        "run_id": rid,
        "metric_key": metric_key,
        "revision": rev,
        "points": out_points,
        "original_count": original_count,
        "downsampled": downsampled,
        "algorithm": "minmax" if downsampled else "none",
        "next_cursor": None,
        "statistics": {
            "count": stat_count,
            "min": stat_min,
            "max": stat_max,
            "mean": stat_sum / stat_count if stat_count else None,
        },
    }


def extract_run_series_cache(
    conn,
    rid: str,
    *,
    x_axis: str,
    run_defs: dict[str, Any],
    bounds: dict[str, Any] | None = None,
    streaming_run_threshold: int = STREAMING_RUN_THRESHOLD,
) -> dict[str, tuple[int, int, float | None, float | None, float, list[list[Any]]]]:
    """Single-pass extraction of ALL scalar metric keys for `(rid, x_axis)`."""
    is_step = x_axis == "step"
    is_record = x_axis == "record"
    is_ts = x_axis == "timestamp"
    is_defined = x_axis == "defined"
    compiled = compile_definitions(run_defs) if is_defined else None
    resolved_axes: dict[str, str | None] = {}
    est_rows = int(bounds.get("n", 0)) if bounds else 0
    use_streaming = est_rows >= streaming_run_threshold
    buckets: dict[str, list[tuple[Any, ...]]] = {}
    accs: dict[str, StreamingSeriesAccumulator] = {}

    isfinite = math.isfinite
    loads = orjson.loads
    nonfinite_strs = _NONFINITE_STRS

    sql, prefix_params, ordered_by_id = scan_run_rows_sql(bounds)
    cursor = conn.execute(sql, (*prefix_params, rid))
    prev_id = -1
    need_sort = False
    rows_seen = 0
    while True:
        batch = cursor.fetchmany(2048)
        if not batch:
            break
        read_guard.check_cancelled()
        for rec_id, rec_step, rec_ts, raw_metrics in batch:
            rows_seen += 1
            if not ordered_by_id:
                if rec_id < prev_id:
                    need_sort = True
                prev_id = rec_id
            values = loads(raw_metrics)
            if type(values) is not dict:
                continue
            row_x: Any = None
            if is_step:
                row_x = rec_step
            elif is_record:
                row_x = rec_id
            elif is_ts:
                raw_ts = values.get("_timestamp")
                if type(raw_ts) is float:
                    row_x = raw_ts if isfinite(raw_ts) else None
                elif type(raw_ts) is int:
                    row_x = raw_ts
                else:
                    try:
                        row_x = datetime.fromisoformat(rec_ts).timestamp()
                    except (TypeError, ValueError):
                        row_x = None
                if row_x is None:
                    continue

            for key, value in values.items():
                vt = type(value)
                if vt is float:
                    if isfinite(value):
                        val: Any = value
                        nonfinite: str | None = None
                    else:
                        val = None
                        nonfinite = str(value)
                elif vt is int:
                    val = value
                    nonfinite = None
                elif value is None:
                    val = None
                    nonfinite = None
                elif vt is str and value in nonfinite_strs:
                    val = None
                    nonfinite = value
                else:
                    continue

                if not is_defined:
                    x = row_x
                else:
                    axis_name = resolved_axes.get(key)
                    if axis_name is None and key not in resolved_axes:
                        axis_name = (
                            resolve_compiled_definition(compiled, key).get(
                                "step_metric"
                            )
                            if compiled is not None
                            else None
                        )
                        resolved_axes[key] = axis_name
                    x = values.get(axis_name) if axis_name else rec_step
                    if type(x) is float:
                        if not isfinite(x):
                            continue
                    elif type(x) is not int:
                        continue

                if not use_streaming:
                    b = buckets.get(key)
                    if b is None:
                        buckets[key] = [(x, val, rec_step, rec_id, rec_ts, nonfinite)]
                    else:
                        b.append((x, val, rec_step, rec_id, rec_ts, nonfinite))
                else:
                    acc = accs.get(key)
                    if acc is None:
                        acc = StreamingSeriesAccumulator()
                        accs[key] = acc
                    acc.add(
                        (x, val, rec_step, rec_id, rec_ts, nonfinite),
                        rows_seen,
                        est_rows,
                    )

    extracted: dict[
        str, tuple[int, int, float | None, float | None, float, list[list[Any]]]
    ] = {}
    if not use_streaming:
        for key, pts in buckets.items():
            if need_sort and pts:
                pts.sort(key=lambda t: t[3])
            orig = len(pts)
            sc = 0
            smin: float | None = None
            smax: float | None = None
            ssum = 0.0
            for pt in pts:
                y = pt[1]
                if y is not None:
                    sc += 1
                    ssum += y
                    if smin is None or y < smin:
                        smin = y
                    if smax is None or y > smax:
                        smax = y
            sampled = minmax_sample_tuples(pts, SERIES_CACHE_MAX_POINTS)
            compact = [[t[0], t[1], t[2], t[3], t[4], t[5]] for t in sampled]
            extracted[key] = (orig, sc, smin, smax, ssum, compact)
    else:
        for key, acc in accs.items():
            orig, sc, smin, smax, ssum, sampled = acc.finalize(
                SERIES_CACHE_MAX_POINTS, need_sort=need_sort
            )
            compact = [[t[0], t[1], t[2], t[3], t[4], t[5]] for t in sampled]
            extracted[key] = (orig, sc, smin, smax, ssum, compact)
    return extracted


def _is_eligible_exact_meta(
    meta,
    *,
    db_inst: str,
    run_gen: int,
    rev: int,
    defs_hash: str,
    max_points: int,
    tracker_ready: bool,
    cur_mut_seq: int,
) -> bool:
    if meta is None:
        return False
    if int(meta["generation"]) != SERIES_PROJECTION_GENERATION:
        return False
    if not db_inst or str(meta["db_instance_id"]) != db_inst:
        return False
    if int(meta["run_generation"]) != run_gen:
        return False
    if int(meta["revision"]) != rev:
        return False
    if str(meta["defs_hash"]) != defs_hash:
        return False
    if int(meta["max_points"]) < max_points:
        return False
    if tracker_ready and int(meta["mutation_seq"]) >= 0:
        if int(meta["mutation_seq"]) != cur_mut_seq:
            return False
    return True


def _is_eligible_delta_meta(
    meta,
    *,
    db_inst: str,
    run_gen: int,
    rev: int,
    defs_hash: str,
    max_points: int,
    tracker_ready: bool,
    cur_mut_seq: int,
    cur_n: int,
    cur_max_id: int,
) -> bool:
    if meta is None or not tracker_ready:
        return False
    if int(meta["generation"]) != SERIES_PROJECTION_GENERATION:
        return False
    if not db_inst or str(meta["db_instance_id"]) != db_inst:
        return False
    if int(meta["run_generation"]) != run_gen:
        return False
    prev_mut_seq = int(meta["mutation_seq"])
    if prev_mut_seq < 0 or prev_mut_seq != cur_mut_seq:
        return False
    prev_rev = int(meta["revision"])
    prev_last_id = int(meta["last_metric_id"])
    prev_row_count = int(meta["cached_row_count"])
    if (
        prev_last_id <= 0
        or prev_row_count <= 0
        or str(meta["defs_hash"]) != defs_hash
        or int(meta["max_points"]) < max_points
        or prev_rev >= rev
    ):
        return False
    if cur_n <= prev_row_count or cur_max_id <= prev_last_id:
        return False
    return True


def persist_run_series_cache(
    project: str,
    db_id: tuple[str, int],
    rid: str,
    x_axis: str,
    rev: int,
    defs_hash: str,
    extracted: dict[
        str, tuple[int, int, float | None, float | None, float, list[list[Any]]]
    ],
    *,
    run_gen: int = 0,
    read_db_inst: str = "",
    last_metric_id: int = 0,
    cached_row_count: int = 0,
    read_tracker_ready: bool = False,
    read_mut_seq: int = 0,
    db_fn=storage_db,
    publish_budget: PublishBudget | None = None,
) -> tuple[bool, str]:
    """CAS-guarded full v2 cache publication; returns ``(published, db_instance_id)``."""
    read_guard.check_cancelled()
    if publish_budget is not None:
        if not publish_budget.can_publish():
            return False, read_db_inst
        busy_ms = publish_budget.remaining_ms()
    else:
        if not CACHE_PUBLISH_ENABLED:
            return False, read_db_inst
        busy_ms = CACHE_WRITE_BUSY_TIMEOUT_MS

    rows = [
        (
            rid,
            x_axis,
            key,
            orig,
            sc,
            smin,
            smax,
            ssum,
            zlib.compress(orjson.dumps(compact), level=1),
        )
        for key, (orig, sc, smin, smax, ssum, compact) in extracted.items()
    ]
    t0 = time.monotonic()
    try:
        with facts.open_cache_db(db_fn, project, busy_timeout_ms=busy_ms) as write_conn:
            write_conn.execute("BEGIN IMMEDIATE")
            actual_db_inst = ensure_series_cache_schema(write_conn, db_id)
            if read_db_inst and actual_db_inst != read_db_inst:
                return False, actual_db_inst
            actual_run_gen = read_run_instance_generations(write_conn, [rid])[rid]
            if actual_run_gen != run_gen:
                return False, actual_db_inst
            m_seq = facts.resolve_write_mutation_seq(
                write_conn, rid, rev, read_tracker_ready, read_mut_seq
            )
            # Verify source has not been deleted/reset or mutated past our snapshot.
            cur_rev_row = write_conn.execute(
                "SELECT revision FROM vis_data_revisions WHERE run_id=?", (rid,)
            ).fetchone()
            cur_rev = int(cur_rev_row[0]) if cur_rev_row else 0
            if cur_rev < rev:
                return False, actual_db_inst
            if read_tracker_ready:
                cur_mut_row = write_conn.execute(
                    "SELECT mutation_seq FROM vis_metrics_mutations WHERE run_id=?",
                    (rid,),
                ).fetchone()
                cur_mut = int(cur_mut_row[0]) if cur_mut_row else 0
                if cur_mut != read_mut_seq:
                    return False, actual_db_inst

            # Reject stale overwrite if a same-or-newer revision for the same
            # generation/instance/definition/mutation is already published.
            existing = write_conn.execute(
                f"SELECT generation,db_instance_id,run_generation,revision,defs_hash,max_points,mutation_seq "
                f"FROM {_PROJ_RUNS_TABLE} WHERE run_id=? AND x_axis=?",
                (rid, x_axis),
            ).fetchone()
            if existing is not None:
                ex_gen = int(existing["generation"])
                ex_inst = str(existing["db_instance_id"])
                ex_rgen = int(existing["run_generation"])
                ex_mut = int(existing["mutation_seq"])
                ex_rev = int(existing["revision"])
                if (
                    ex_gen == SERIES_PROJECTION_GENERATION
                    and ex_inst == actual_db_inst
                    and ex_rgen == run_gen
                ):
                    if m_seq >= 0 and ex_mut > m_seq:
                        return False, actual_db_inst
                    if (
                        existing["defs_hash"] == defs_hash
                        and ex_mut == m_seq
                        and ex_rev >= rev
                        and int(existing["max_points"]) >= SERIES_CACHE_MAX_POINTS
                    ):
                        return False, actual_db_inst

            write_conn.execute(
                f"DELETE FROM {_PROJ_POINTS_TABLE} WHERE run_id=? AND x_axis=?",
                (rid, x_axis),
            )
            if rows:
                write_conn.executemany(
                    f"INSERT INTO {_PROJ_POINTS_TABLE} VALUES(?,?,?,?,?,?,?,?,?)",
                    rows,
                )
            write_conn.execute(
                f"INSERT INTO {_PROJ_RUNS_TABLE} VALUES(?,?,?,?,?,?,?,?,?,?,?) "
                "ON CONFLICT(run_id, x_axis) DO UPDATE SET "
                "generation=excluded.generation,db_instance_id=excluded.db_instance_id,"
                "run_generation=excluded.run_generation,revision=excluded.revision,"
                "defs_hash=excluded.defs_hash,max_points=excluded.max_points,"
                "last_metric_id=excluded.last_metric_id,"
                "cached_row_count=excluded.cached_row_count,"
                "mutation_seq=excluded.mutation_seq",
                (
                    rid,
                    x_axis,
                    SERIES_PROJECTION_GENERATION,
                    actual_db_inst,
                    run_gen,
                    rev,
                    defs_hash,
                    SERIES_CACHE_MAX_POINTS,
                    last_metric_id,
                    cached_row_count,
                    m_seq,
                ),
            )
        if publish_budget is not None:
            publish_budget.record(time.monotonic() - t0, busy=False)
        return True, actual_db_inst
    except sqlite3.OperationalError:
        if publish_budget is not None:
            publish_budget.record(time.monotonic() - t0, busy=True)
        return False, read_db_inst


def try_incremental_series_update(
    project: str,
    db_id: tuple[str, int],
    conn,
    rid: str,
    x_axis: str,
    rev: int,
    defs_hash: str,
    run_defs: dict[str, Any],
    metric_keys: list[str],
    max_points: int,
    run_bounds: dict[str, Any] | None,
    *,
    db_inst: str = "",
    run_gen: int = 0,
    incremental_max_delta: int = SERIES_INCREMENTAL_MAX_DELTA,
    db_fn=storage_db,
    publish_budget: PublishBudget | None = None,
) -> dict[str, dict[str, Any]] | None:
    """Chunked incremental merge of appended rows onto a trusted v2 baseline with CAS guard.

    - Reads newly appended rows in bounded chunks of `incremental_max_delta` rows
      (default 2000) up to `cur_max_id`, eliminating full-history rescan cliffs.
    - Materializes its response strictly from the caller's pinned `conn` snapshot.
    - Publishes under `BEGIN IMMEDIATE` within the shared `PublishBudget`.
    """
    if incremental_max_delta <= 0:
        return None
    if run_bounds is None or not has_series_cache_tables(conn, db_id):
        return None
    cur_n = int(run_bounds.get("n", 0))
    cur_max_id = run_bounds.get("max_id")
    if not isinstance(cur_max_id, int) or cur_n <= 0:
        return None
    try:
        meta = conn.execute(
            f"SELECT * FROM {_PROJ_RUNS_TABLE} WHERE run_id=? AND x_axis=?",
            (rid, x_axis),
        ).fetchone()
    except sqlite3.OperationalError:
        return None
    tracker_ready, mut_seqs = facts.read_mutation_seqs(conn)
    cur_mut_seq = mut_seqs.get(rid, 0)
    if not _is_eligible_delta_meta(
        meta,
        db_inst=db_inst,
        run_gen=run_gen,
        rev=rev,
        defs_hash=defs_hash,
        max_points=max_points,
        tracker_ready=tracker_ready,
        cur_mut_seq=cur_mut_seq,
        cur_n=cur_n,
        cur_max_id=cur_max_id,
    ):
        return None

    prev_rev = int(meta["revision"])
    prev_last_id = int(meta["last_metric_id"])
    prev_row_count = int(meta["cached_row_count"])
    prev_mut_seq = int(meta["mutation_seq"])
    delta = cur_n - prev_row_count
    chunk_size = max(1, int(incremental_max_delta))

    is_step = x_axis == "step"
    is_record = x_axis == "record"
    is_ts = x_axis == "timestamp"
    is_defined = x_axis == "defined"
    compiled = compile_definitions(run_defs) if is_defined else None
    resolved_axes: dict[str, str | None] = {}
    isfinite = math.isfinite
    loads = orjson.loads
    nonfinite_strs = _NONFINITE_STRS

    # Accumulate raw stats + bounded min/max-preserving envelope across chunks.
    # For each key touched in the appended tail:
    #   [orig_delta, sc_delta, smin_delta, smax_delta, ssum_delta, compact_pts]
    delta_accum: dict[str, list[Any]] = {}
    cursor_id = prev_last_id
    total_read = 0
    compress_cap = SERIES_CACHE_MAX_POINTS * 4
    compress_target = SERIES_CACHE_MAX_POINTS * 2

    while cursor_id < cur_max_id:
        read_guard.check_cancelled()
        chunk = conn.execute(
            "SELECT id,step,timestamp,metrics FROM metrics "
            "WHERE run_id=? AND id>? AND id<=? ORDER BY id LIMIT ?",
            (rid, cursor_id, cur_max_id, chunk_size),
        ).fetchall()
        if not chunk:
            break
        total_read += len(chunk)
        cursor_id = int(chunk[-1][0])

        for rec_id, rec_step, rec_ts, raw_metrics in chunk:
            values = loads(raw_metrics)
            if type(values) is not dict:
                continue
            row_x: Any = None
            if is_step:
                row_x = rec_step
            elif is_record:
                row_x = rec_id
            elif is_ts:
                raw_ts = values.get("_timestamp")
                if type(raw_ts) is float:
                    row_x = raw_ts if isfinite(raw_ts) else None
                elif type(raw_ts) is int:
                    row_x = raw_ts
                else:
                    try:
                        row_x = datetime.fromisoformat(rec_ts).timestamp()
                    except (TypeError, ValueError):
                        row_x = None
                if row_x is None:
                    continue

            for key, value in values.items():
                vt = type(value)
                if vt is float:
                    if isfinite(value):
                        val: Any = value
                        nonfinite: str | None = None
                    else:
                        val = None
                        nonfinite = str(value)
                elif vt is int:
                    val = value
                    nonfinite = None
                elif value is None:
                    val = None
                    nonfinite = None
                elif vt is str and value in nonfinite_strs:
                    val = None
                    nonfinite = value
                else:
                    continue

                if not is_defined:
                    x = row_x
                else:
                    axis_name = resolved_axes.get(key)
                    if axis_name is None and key not in resolved_axes:
                        axis_name = (
                            resolve_compiled_definition(compiled, key).get(
                                "step_metric"
                            )
                            if compiled is not None
                            else None
                        )
                        resolved_axes[key] = axis_name
                    x = values.get(axis_name) if axis_name else rec_step
                    if type(x) is float:
                        if not isfinite(x):
                            continue
                    elif type(x) is not int:
                        continue

                pt = (x, val, rec_step, rec_id, rec_ts, nonfinite)
                acc = delta_accum.get(key)
                if acc is None:
                    if val is not None:
                        delta_accum[key] = [1, 1, val, val, float(val), [pt]]
                    else:
                        delta_accum[key] = [1, 0, None, None, 0.0, [pt]]
                else:
                    acc[0] += 1
                    if val is not None:
                        acc[1] += 1
                        acc[4] += val
                        if acc[2] is None or val < acc[2]:
                            acc[2] = val
                        if acc[3] is None or val > acc[3]:
                            acc[3] = val
                    pts_list = acc[5]
                    pts_list.append(pt)
                    if len(pts_list) >= compress_cap:
                        acc[5] = minmax_sample_tuples(pts_list, compress_target)

    # Verify exact row coverage across all chunks before trusting the delta.
    if total_read != delta or cursor_id != cur_max_id:
        return None

    # Load existing base rows from our PINNED read snapshot `conn`.
    needed_keys = sorted(set(delta_accum.keys()) | set(metric_keys))
    existing_by_key: dict[
        str, tuple[int, int, float | None, float | None, float, list[list[Any]]]
    ] = {}
    if needed_keys:
        ph = ",".join("?" for _ in needed_keys)
        for row in conn.execute(
            "SELECT metric_key,original_count,stat_count,stat_min,stat_max,stat_sum,points "
            f"FROM {_PROJ_POINTS_TABLE} WHERE run_id=? AND x_axis=? AND metric_key IN ({ph})",
            (rid, x_axis, *needed_keys),
        ):
            existing_by_key[row["metric_key"]] = (
                int(row["original_count"]),
                int(row["stat_count"]),
                row["stat_min"],
                row["stat_max"],
                float(row["stat_sum"]),
                orjson.loads(zlib.decompress(row["points"])),
            )

    upsert_rows: list[tuple[Any, ...]] = []
    updated_entries: dict[str, dict[str, Any]] = {}
    for mk, (d_orig, d_sc, d_min, d_max, d_sum, d_pts) in delta_accum.items():
        prev = existing_by_key.get(mk)
        if prev is not None:
            orig, sc, smin, smax, ssum, prev_compact = prev
            combined: list[tuple[Any, ...]] = [
                (pt[0], pt[1], pt[2], pt[3], pt[4], pt[5]) for pt in prev_compact
            ]
        else:
            orig, sc, smin, smax, ssum = 0, 0, None, None, 0.0
            combined = []
        orig += d_orig
        sc += d_sc
        ssum += d_sum
        if d_min is not None:
            smin = d_min if smin is None else min(smin, d_min)
        if d_max is not None:
            smax = d_max if smax is None else max(smax, d_max)
        combined.extend(d_pts)
        sampled = minmax_sample_tuples(combined, SERIES_CACHE_MAX_POINTS)
        compact = [[t[0], t[1], t[2], t[3], t[4], t[5]] for t in sampled]
        upsert_rows.append(
            (
                rid,
                x_axis,
                mk,
                orig,
                sc,
                smin,
                smax,
                ssum,
                zlib.compress(orjson.dumps(compact), level=1),
            )
        )
        updated_entries[mk] = {
            "original_count": orig,
            "stat_count": sc,
            "stat_min": smin,
            "stat_max": smax,
            "stat_sum": ssum,
            "compact": compact,
        }

    # Atomic CAS publication within the shared PublishBudget.
    read_guard.check_cancelled()
    published = False
    can_pub = (
        publish_budget.can_publish()
        if publish_budget is not None
        else CACHE_PUBLISH_ENABLED
    )
    if can_pub:
        busy_ms = (
            publish_budget.remaining_ms()
            if publish_budget is not None
            else CACHE_WRITE_BUSY_TIMEOUT_MS
        )
        t0 = time.monotonic()
        try:
            with facts.open_cache_db(
                db_fn, project, busy_timeout_ms=busy_ms
            ) as write_conn:
                write_conn.execute("BEGIN IMMEDIATE")
                actual_db_inst = ensure_series_cache_schema(write_conn, db_id)
                actual_run_gen = read_run_instance_generations(write_conn, [rid])[rid]
                cur_meta = write_conn.execute(
                    f"SELECT generation,db_instance_id,run_generation,revision,defs_hash,"
                    f"max_points,last_metric_id,cached_row_count,mutation_seq "
                    f"FROM {_PROJ_RUNS_TABLE} WHERE run_id=? AND x_axis=?",
                    (rid, x_axis),
                ).fetchone()
                cur_rev_row = write_conn.execute(
                    "SELECT revision FROM vis_data_revisions WHERE run_id=?", (rid,)
                ).fetchone()
                cur_mut_row = write_conn.execute(
                    "SELECT mutation_seq FROM vis_metrics_mutations WHERE run_id=?",
                    (rid,),
                ).fetchone()
                cur_src_rev = int(cur_rev_row[0]) if cur_rev_row else 0
                cur_src_mut = int(cur_mut_row[0]) if cur_mut_row else 0
                if (
                    cur_meta is not None
                    and actual_db_inst == db_inst
                    and actual_run_gen == run_gen
                    and int(cur_meta["generation"]) == SERIES_PROJECTION_GENERATION
                    and str(cur_meta["db_instance_id"]) == db_inst
                    and int(cur_meta["run_generation"]) == run_gen
                    and int(cur_meta["revision"]) == prev_rev
                    and str(cur_meta["defs_hash"]) == defs_hash
                    and int(cur_meta["max_points"]) >= max_points
                    and int(cur_meta["last_metric_id"]) == prev_last_id
                    and int(cur_meta["cached_row_count"]) == prev_row_count
                    and int(cur_meta["mutation_seq"]) == prev_mut_seq
                    and cur_src_mut == cur_mut_seq
                    and cur_src_rev >= rev
                ):
                    if upsert_rows:
                        write_conn.executemany(
                            f"INSERT INTO {_PROJ_POINTS_TABLE} VALUES(?,?,?,?,?,?,?,?,?) "
                            "ON CONFLICT(run_id, x_axis, metric_key) DO UPDATE SET "
                            "original_count=excluded.original_count,stat_count=excluded.stat_count,"
                            "stat_min=excluded.stat_min,stat_max=excluded.stat_max,"
                            "stat_sum=excluded.stat_sum,points=excluded.points",
                            upsert_rows,
                        )
                    write_conn.execute(
                        f"UPDATE {_PROJ_RUNS_TABLE} "
                        "SET revision=?, last_metric_id=?, cached_row_count=?, mutation_seq=? "
                        "WHERE run_id=? AND x_axis=?",
                        (rev, cur_max_id, cur_n, cur_mut_seq, rid, x_axis),
                    )
                    published = True
            if publish_budget is not None:
                publish_budget.record(time.monotonic() - t0, busy=False)
        except sqlite3.OperationalError:
            published = False
            if publish_budget is not None:
                publish_budget.record(time.monotonic() - t0, busy=True)

    if published:
        for mk, entry in updated_entries.items():
            series_mem_put(
                _mem_key(db_id, db_inst, run_gen, rid, x_axis, rev, defs_hash, mk),
                entry,
            )

    # Materialize strictly from our pinned snapshot.
    out: dict[str, dict[str, Any]] = {}
    for mk in metric_keys:
        if mk in updated_entries:
            entry = updated_entries[mk]
            out[mk] = materialize_cached_series(
                rid,
                mk,
                rev,
                original_count=entry["original_count"],
                stat_count=entry["stat_count"],
                stat_min=entry["stat_min"],
                stat_max=entry["stat_max"],
                stat_sum=entry["stat_sum"],
                compact_points=entry["compact"],
                max_points=max_points,
            )
        elif mk in existing_by_key:
            orig, sc, smin, smax, ssum, compact = existing_by_key[mk]
            if published:
                series_mem_put(
                    _mem_key(db_id, db_inst, run_gen, rid, x_axis, rev, defs_hash, mk),
                    {
                        "original_count": orig,
                        "stat_count": sc,
                        "stat_min": smin,
                        "stat_max": smax,
                        "stat_sum": ssum,
                        "compact": compact,
                    },
                )
            out[mk] = materialize_cached_series(
                rid,
                mk,
                rev,
                original_count=orig,
                stat_count=sc,
                stat_min=smin,
                stat_max=smax,
                stat_sum=ssum,
                compact_points=compact,
                max_points=max_points,
            )
    return out


def read_cached_series_for_run(
    conn,
    db_id: tuple[str, int],
    rid: str,
    x_axis: str,
    rev: int,
    defs_hash: str,
    metric_keys: list[str],
    max_points: int,
    *,
    db_inst: str | None = None,
    run_gen: int | None = None,
) -> dict[str, dict[str, Any]] | None:
    """Return {metric_key: series_dict} iff a v2 projection passes exact eligibility."""
    if not has_series_cache_tables(conn, db_id):
        return None
    if db_inst is None:
        db_inst = read_db_instance(conn)
    if run_gen is None:
        run_gen = read_run_instance_generations(conn, [rid])[rid]
    try:
        meta = conn.execute(
            f"SELECT generation,db_instance_id,run_generation,revision,defs_hash,max_points,mutation_seq "
            f"FROM {_PROJ_RUNS_TABLE} WHERE run_id=? AND x_axis=?",
            (rid, x_axis),
        ).fetchone()
    except sqlite3.OperationalError as exc:
        if "no such table" in str(exc).lower():
            return None
        raise
    tracker_ready, mut_seqs = facts.read_mutation_seqs(conn)
    if not _is_eligible_exact_meta(
        meta,
        db_inst=db_inst,
        run_gen=run_gen,
        rev=rev,
        defs_hash=defs_hash,
        max_points=max_points,
        tracker_ready=tracker_ready,
        cur_mut_seq=mut_seqs.get(rid, 0),
    ):
        return None

    out: dict[str, dict[str, Any]] = {}
    missing_keys: list[str] = []
    for mk in metric_keys:
        mem_k = _mem_key(db_id, db_inst, run_gen, rid, x_axis, rev, defs_hash, mk)
        cached_entry = series_mem_get(mem_k)
        if cached_entry is not None:
            out[mk] = materialize_cached_series(
                rid,
                mk,
                rev,
                original_count=cached_entry["original_count"],
                stat_count=cached_entry["stat_count"],
                stat_min=cached_entry["stat_min"],
                stat_max=cached_entry["stat_max"],
                stat_sum=cached_entry["stat_sum"],
                compact_points=cached_entry["compact"],
                max_points=max_points,
            )
        else:
            missing_keys.append(mk)
    if missing_keys:
        ph = ",".join("?" for _ in missing_keys)
        for row in conn.execute(
            "SELECT metric_key,original_count,stat_count,stat_min,stat_max,stat_sum,points "
            f"FROM {_PROJ_POINTS_TABLE} WHERE run_id=? AND x_axis=? AND metric_key IN ({ph})",
            (rid, x_axis, *missing_keys),
        ):
            mk = row["metric_key"]
            compact = orjson.loads(zlib.decompress(row["points"]))
            entry = {
                "original_count": row["original_count"],
                "stat_count": row["stat_count"],
                "stat_min": row["stat_min"],
                "stat_max": row["stat_max"],
                "stat_sum": row["stat_sum"],
                "compact": compact,
            }
            series_mem_put(
                _mem_key(db_id, db_inst, run_gen, rid, x_axis, rev, defs_hash, mk),
                entry,
            )
            out[mk] = materialize_cached_series(
                rid,
                mk,
                rev,
                original_count=entry["original_count"],
                stat_count=entry["stat_count"],
                stat_min=entry["stat_min"],
                stat_max=entry["stat_max"],
                stat_sum=entry["stat_sum"],
                compact_points=compact,
                max_points=max_points,
            )
    return out


def get_or_build_run_series(
    project: str,
    db_id: tuple[str, int],
    conn,
    rid: str,
    x_axis: str,
    rev: int,
    run_defs: dict[str, Any],
    metric_keys: list[str],
    max_points: int,
    bounds: dict[str, Any] | None,
    *,
    db_fn=storage_db,
    extract_fn=extract_run_series_cache,
    incremental_max_delta: int = SERIES_INCREMENTAL_MAX_DELTA,
    publish_budget: PublishBudget | None = None,
) -> dict[str, dict[str, Any]]:
    defs_hash = digest(run_defs) if run_defs else ""
    db_inst = read_db_instance(conn)
    run_gen = read_run_instance_generations(conn, [rid])[rid]
    hit = read_cached_series_for_run(
        conn,
        db_id,
        rid,
        x_axis,
        rev,
        defs_hash,
        metric_keys,
        max_points,
        db_inst=db_inst,
        run_gen=run_gen,
    )
    if hit is not None:
        return hit

    # Singleflight per (db_id, db_inst, run_gen, generation, run, axis, rev, defs)
    # so concurrent requests for the exact same eligible snapshot never double-scan.
    sf_key = (
        db_id,
        db_inst,
        run_gen,
        SERIES_PROJECTION_GENERATION,
        rid,
        x_axis,
        rev,
        defs_hash,
    )
    waited_once = False
    while True:
        read_guard.check_cancelled()
        with _EXTRACT_LOCK:
            existing_event = _EXTRACT_INFLIGHT.get(sf_key)
            if existing_event is None or waited_once:
                my_event = threading.Event()
                if existing_event is None:
                    _EXTRACT_INFLIGHT[sf_key] = my_event
                leader = True
            else:
                my_event = existing_event
                leader = False
        if not leader:
            while not my_event.wait(0.05):
                read_guard.check_cancelled()
            waited_once = True
            with db_fn(project, readonly=True) as fresh_conn:
                hit = read_cached_series_for_run(
                    fresh_conn,
                    db_id,
                    rid,
                    x_axis,
                    rev,
                    defs_hash,
                    metric_keys,
                    max_points,
                )
            if hit is not None:
                return hit
            continue

        try:
            run_bounds = bounds
            if run_bounds is None or "min_id" not in run_bounds:
                bounds_key = ("run_bounds", db_id, db_inst, run_gen, rid, rev)
                run_bounds = facts.query_mem_get(bounds_key)
                if run_bounds is None:
                    row = conn.execute(
                        "SELECT COUNT(*) n,MIN(id) min_id,MAX(id) max_id FROM metrics WHERE run_id=?",
                        (rid,),
                    ).fetchone()
                    if row and row["n"]:
                        run_bounds = {
                            "n": row["n"],
                            "min_id": row["min_id"],
                            "max_id": row["max_id"],
                        }
                        facts.query_mem_put(bounds_key, run_bounds)

            inc_hit = try_incremental_series_update(
                project,
                db_id,
                conn,
                rid,
                x_axis,
                rev,
                defs_hash,
                run_defs,
                metric_keys,
                max_points,
                run_bounds,
                db_inst=db_inst,
                run_gen=run_gen,
                incremental_max_delta=incremental_max_delta,
                db_fn=db_fn,
                publish_budget=publish_budget,
            )
            if inc_hit is not None:
                return inc_hit

            tracker_ready, mut_seqs = facts.read_mutation_seqs(conn)
            extracted = extract_fn(
                conn,
                rid,
                x_axis=x_axis,
                run_defs=run_defs,
                bounds=run_bounds,
            )
            published, pub_db_inst = persist_run_series_cache(
                project,
                db_id,
                rid,
                x_axis,
                rev,
                defs_hash,
                extracted,
                run_gen=run_gen,
                read_db_inst=db_inst,
                last_metric_id=int(run_bounds["max_id"])
                if run_bounds and isinstance(run_bounds.get("max_id"), int)
                else 0,
                cached_row_count=int(run_bounds["n"]) if run_bounds else 0,
                read_tracker_ready=tracker_ready,
                read_mut_seq=mut_seqs.get(rid, 0),
                db_fn=db_fn,
                publish_budget=publish_budget,
            )
            out: dict[str, dict[str, Any]] = {}
            wanted = set(metric_keys)
            for mk, (orig, sc, smin, smax, ssum, compact) in extracted.items():
                if mk in wanted:
                    if published and pub_db_inst:
                        entry = {
                            "original_count": orig,
                            "stat_count": sc,
                            "stat_min": smin,
                            "stat_max": smax,
                            "stat_sum": ssum,
                            "compact": compact,
                        }
                        series_mem_put(
                            _mem_key(
                                db_id,
                                pub_db_inst,
                                run_gen,
                                rid,
                                x_axis,
                                rev,
                                defs_hash,
                                mk,
                            ),
                            entry,
                        )
                    out[mk] = materialize_cached_series(
                        rid,
                        mk,
                        rev,
                        original_count=orig,
                        stat_count=sc,
                        stat_min=smin,
                        stat_max=smax,
                        stat_sum=ssum,
                        compact_points=compact,
                        max_points=max_points,
                    )
            return out
        finally:
            with _EXTRACT_LOCK:
                if _EXTRACT_INFLIGHT.get(sf_key) is my_event:
                    del _EXTRACT_INFLIGHT[sf_key]
                my_event.set()
