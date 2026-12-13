"""Compact series projection & CAS-guarded cache publication (T06 SeriesProjection).

Separates derived chart cache extraction and atomic publication from factual
metric query coordination (T05 MetricTruth).

Invariants enforced by this module:
- Snapshot isolation: responses are materialized strictly from the caller's pinned
  read snapshot, never by re-opening a newer shared cache row.
- Monotonic CAS publication: incremental writes verify exact base token match
  `(revision, defs_hash, last_metric_id, cached_row_count, mutation_seq)` and
  current source invariants under `BEGIN IMMEDIATE`; full writes reject stale
  revisions or mutated sources so an older request can never rewind or corrupt
  a newer published cache entry.
- Writer priority: cache persistence uses a short busy timeout (`250ms`) and
  `section="cache"` so it yields to live training writers and never triggers
  unrelated workspace invalidations.
"""

from __future__ import annotations

import math
import sqlite3
import threading
import zlib
from collections import OrderedDict
from datetime import datetime
from typing import Any

import orjson

from visml import facts, read_guard
from visml.definitions import compile_definitions, resolve_compiled_definition
from visml.storage import db as storage_db
from visml.storage import digest, register_run_cleanup

SERIES_CACHE_MAX_POINTS = 512
STREAMING_RAW_THRESHOLD = 2048
STREAMING_RUN_THRESHOLD = 40_000
SERIES_INCREMENTAL_MAX_DELTA = 2000
CACHE_WRITE_BUSY_TIMEOUT_MS = 250
_NONFINITE_STRS = frozenset(("NaN", "Infinity", "-Infinity"))

_SERIES_MEM_CACHE_MAX = 16384
_SERIES_MEM_CACHE: OrderedDict[tuple[Any, ...], dict[str, Any]] = OrderedDict()
_SERIES_MEM_LOCK = threading.Lock()

_SERIES_SCHEMA_LOCK = threading.Lock()
_SERIES_SCHEMA_READY: set[tuple[str, int]] = set()

_EXTRACT_LOCK = threading.Lock()
_EXTRACT_INFLIGHT: dict[tuple[Any, ...], threading.Event] = {}

register_run_cleanup("vis_series_cache")
register_run_cleanup("vis_series_cache_runs")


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


def ensure_series_cache_schema(conn, db_id: tuple[str, int]) -> None:
    with _SERIES_SCHEMA_LOCK:
        if db_id[1] != 0 and db_id in _SERIES_SCHEMA_READY:
            return
    facts.ensure_mutation_tracker(conn)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_series_cache_runs("
        "run_id TEXT NOT NULL, x_axis TEXT NOT NULL, revision INTEGER NOT NULL,"
        " defs_hash TEXT NOT NULL, max_points INTEGER NOT NULL,"
        " last_metric_id INTEGER NOT NULL DEFAULT 0,"
        " cached_row_count INTEGER NOT NULL DEFAULT 0,"
        " mutation_seq INTEGER NOT NULL DEFAULT -1,"
        " PRIMARY KEY(run_id, x_axis)) WITHOUT ROWID"
    )
    cols = {r["name"] for r in conn.execute("PRAGMA table_info(vis_series_cache_runs)")}
    if "last_metric_id" not in cols:
        conn.execute(
            "ALTER TABLE vis_series_cache_runs ADD COLUMN last_metric_id INTEGER NOT NULL DEFAULT 0"
        )
    if "cached_row_count" not in cols:
        conn.execute(
            "ALTER TABLE vis_series_cache_runs ADD COLUMN cached_row_count INTEGER NOT NULL DEFAULT 0"
        )
    if "mutation_seq" not in cols:
        conn.execute(
            "ALTER TABLE vis_series_cache_runs ADD COLUMN mutation_seq INTEGER NOT NULL DEFAULT -1"
        )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_series_cache("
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


def has_series_cache_tables(conn, db_id: tuple[str, int]) -> bool:
    with _SERIES_SCHEMA_LOCK:
        if db_id[1] != 0 and db_id in _SERIES_SCHEMA_READY:
            return True
    exists = bool(
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_series_cache_runs'"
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
                self.chunk_cap = max(4, est_key_points // 256)
                buf = self.raw
                self.raw = None
                for item in buf:
                    self._push_chunk_point(item)
        else:
            self._push_chunk_point(pt)

    def finalize(
        self, max_points: int, *, need_sort: bool
    ) -> tuple[int, int, float | None, float | None, float, list[tuple[Any, ...]]]:
        if self.raw is not None:
            pts = self.raw
            if need_sort and pts:
                pts.sort(key=lambda t: t[3])
            sampled = minmax_sample_tuples(pts, max_points)
        else:
            self._flush_chunk()
            pts = self.emitted
            if need_sort and pts:
                pts.sort(key=lambda t: t[3])
            sampled = minmax_sample_tuples(pts, max_points)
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
    key: str,
    rev: int,
    *,
    original_count: int,
    stat_count: int,
    stat_min: float | None,
    stat_max: float | None,
    stat_sum: float,
    compact_points: list[list[Any]] | list[tuple[Any, ...]],
    max_points: int,
) -> dict[str, Any]:
    tuples: list[tuple[Any, ...]] = [
        (pt[0], pt[1], pt[2], pt[3], pt[4], pt[5], None) for pt in compact_points
    ]
    if len(tuples) > max_points:
        tuples = minmax_sample_tuples(tuples, max_points)
    shown = []
    for x, y, step, rec_id, ts, nonfinite, _ in tuples:
        point: dict[str, Any] = {
            "x": x,
            "y": y,
            "step": step,
            "record_id": rec_id,
            "timestamp": ts,
        }
        if nonfinite:
            point["nonfinite"] = nonfinite
        shown.append(point)
    downsampled = len(shown) < original_count
    return {
        "run_id": rid,
        "metric_key": key,
        "revision": rev,
        "points": shown,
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
    bounds: dict[str, Any] | None,
    streaming_run_threshold: int = STREAMING_RUN_THRESHOLD,
) -> dict[str, tuple[int, int, float | None, float | None, float, list[list[Any]]]]:
    """Single-pass extraction of every numeric metric for one run."""
    is_step = x_axis == "step"
    is_record = x_axis == "record"
    is_ts = x_axis == "timestamp"
    is_defined = x_axis == "defined"

    compiled = compile_definitions(run_defs) if is_defined else None
    resolved_axes: dict[str, str | None] = {}

    sql, prefix_args, id_ordered = scan_run_rows_sql(bounds)
    est_total_rows = int(bounds.get("n", 0)) if bounds else 0
    use_streaming = est_total_rows > streaming_run_threshold

    accs: dict[str, StreamingSeriesAccumulator] = {}
    buckets: dict[str, list[tuple[Any, ...]]] = {}

    last_id = -1
    need_sort = False
    rows_seen = 0
    isfinite = math.isfinite
    loads = orjson.loads
    nonfinite_strs = _NONFINITE_STRS
    float_type = float
    int_type = int
    str_type = str

    cursor = conn.execute(sql, (*prefix_args, rid))
    while True:
        read_guard.check_cancelled()
        batch = cursor.fetchmany(2048)
        if not batch:
            break
        for rec_id, rec_step, rec_ts, raw_metrics in batch:
            rows_seen += 1
            if not id_ordered:
                if rec_id < last_id:
                    need_sort = True
                last_id = rec_id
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

            if not use_streaming:
                for key, value in values.items():
                    vt = type(value)
                    if vt is float_type:
                        if isfinite(value):
                            val: Any = value
                            nonfinite: str | None = None
                        else:
                            val = None
                            nonfinite = str(value)
                    elif vt is int_type:
                        val = value
                        nonfinite = None
                    elif value is None:
                        val = None
                        nonfinite = None
                    elif vt is str_type and value in nonfinite_strs:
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

                    bucket = buckets.get(key)
                    if bucket is None:
                        buckets[key] = [(x, val, rec_step, rec_id, rec_ts, nonfinite)]
                    else:
                        bucket.append((x, val, rec_step, rec_id, rec_ts, nonfinite))
            else:
                for key, value in values.items():
                    vt = type(value)
                    if vt is float_type:
                        if isfinite(value):
                            val = value
                            nonfinite = None
                        else:
                            val = None
                            nonfinite = str(value)
                    elif vt is int_type:
                        val = value
                        nonfinite = None
                    elif value is None:
                        val = None
                        nonfinite = None
                    elif vt is str_type and value in nonfinite_strs:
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

                    acc = accs.get(key)
                    if acc is None:
                        acc = StreamingSeriesAccumulator()
                        accs[key] = acc
                    acc.add(
                        (x, val, rec_step, rec_id, rec_ts, nonfinite, None),
                        rows_seen,
                        est_total_rows,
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
    last_metric_id: int = 0,
    cached_row_count: int = 0,
    read_tracker_ready: bool = False,
    read_mut_seq: int = 0,
    db_fn=storage_db,
) -> bool:
    """CAS-guarded full cache publication; never rewinds a newer published cache."""
    read_guard.check_cancelled()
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
    try:
        with facts.open_cache_db(
            db_fn, project, busy_timeout_ms=CACHE_WRITE_BUSY_TIMEOUT_MS
        ) as write_conn:
            write_conn.execute("BEGIN IMMEDIATE")
            ensure_series_cache_schema(write_conn, db_id)
            m_seq = facts.resolve_write_mutation_seq(
                write_conn, rid, rev, read_tracker_ready, read_mut_seq
            )
            # Verify source has not been deleted/reset or mutated past our snapshot.
            cur_rev_row = write_conn.execute(
                "SELECT revision FROM vis_data_revisions WHERE run_id=?", (rid,)
            ).fetchone()
            cur_rev = int(cur_rev_row[0]) if cur_rev_row else 0
            if cur_rev < rev:
                return False
            if read_tracker_ready:
                cur_mut_row = write_conn.execute(
                    "SELECT mutation_seq FROM vis_metrics_mutations WHERE run_id=?",
                    (rid,),
                ).fetchone()
                cur_mut = int(cur_mut_row[0]) if cur_mut_row else 0
                if cur_mut != read_mut_seq:
                    return False

            # Reject stale overwrite if a same-or-newer revision for the same
            # definition & mutation generation is already published.
            existing = write_conn.execute(
                "SELECT revision,defs_hash,max_points,mutation_seq "
                "FROM vis_series_cache_runs WHERE run_id=? AND x_axis=?",
                (rid, x_axis),
            ).fetchone()
            if existing is not None:
                ex_mut = int(existing["mutation_seq"])
                ex_rev = int(existing["revision"])
                if m_seq >= 0 and ex_mut > m_seq:
                    return False
                if (
                    existing["defs_hash"] == defs_hash
                    and ex_mut == m_seq
                    and ex_rev >= rev
                    and int(existing["max_points"]) >= SERIES_CACHE_MAX_POINTS
                ):
                    return False

            write_conn.execute(
                "DELETE FROM vis_series_cache WHERE run_id=? AND x_axis=?",
                (rid, x_axis),
            )
            if rows:
                write_conn.executemany(
                    "INSERT INTO vis_series_cache VALUES(?,?,?,?,?,?,?,?,?)",
                    rows,
                )
            write_conn.execute(
                "INSERT INTO vis_series_cache_runs VALUES(?,?,?,?,?,?,?,?) "
                "ON CONFLICT(run_id, x_axis) DO UPDATE SET "
                "revision=excluded.revision,defs_hash=excluded.defs_hash,"
                "max_points=excluded.max_points,last_metric_id=excluded.last_metric_id,"
                "cached_row_count=excluded.cached_row_count,"
                "mutation_seq=excluded.mutation_seq",
                (
                    rid,
                    x_axis,
                    rev,
                    defs_hash,
                    SERIES_CACHE_MAX_POINTS,
                    last_metric_id,
                    cached_row_count,
                    m_seq,
                ),
            )
        return True
    except sqlite3.OperationalError:
        # Yield cleanly when a live training writer holds the SQLite write lock.
        return False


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
    incremental_max_delta: int = SERIES_INCREMENTAL_MAX_DELTA,
    db_fn=storage_db,
) -> dict[str, dict[str, Any]] | None:
    """Incrementally merge newly appended rows into `vis_series_cache` with CAS guard.

    Always materializes its response strictly from the caller's pinned `conn` snapshot
    (never re-opening a newer cache row), and only commits to `vis_series_cache` if the
    persisted base token matches the exact base read from `conn`.
    """
    if run_bounds is None or not has_series_cache_tables(conn, db_id):
        return None
    cur_n = int(run_bounds.get("n", 0))
    cur_max_id = run_bounds.get("max_id")
    if not isinstance(cur_max_id, int) or cur_n <= 0:
        return None
    try:
        meta = conn.execute(
            "SELECT * FROM vis_series_cache_runs WHERE run_id=? AND x_axis=?",
            (rid, x_axis),
        ).fetchone()
    except sqlite3.OperationalError:
        return None
    if meta is None:
        return None
    meta_cols = set(meta.keys())
    if (
        "last_metric_id" not in meta_cols
        or "cached_row_count" not in meta_cols
        or "mutation_seq" not in meta_cols
    ):
        return None
    tracker_ready, mut_seqs = facts.read_mutation_seqs(conn)
    if not tracker_ready:
        return None
    prev_mut_seq = int(meta["mutation_seq"])
    cur_mut_seq = mut_seqs.get(rid, 0)
    if prev_mut_seq < 0 or cur_mut_seq != prev_mut_seq:
        return None
    prev_rev = int(meta["revision"])
    prev_last_id = int(meta["last_metric_id"])
    prev_row_count = int(meta["cached_row_count"])
    if (
        prev_last_id <= 0
        or prev_row_count <= 0
        or meta["defs_hash"] != defs_hash
        or int(meta["max_points"]) < max_points
        or prev_rev >= rev
    ):
        return None

    delta = cur_n - prev_row_count
    if not (0 < delta <= incremental_max_delta) or cur_max_id <= prev_last_id:
        return None

    delta_rows = conn.execute(
        "SELECT id,step,timestamp,metrics FROM metrics WHERE run_id=? AND id>? ORDER BY id",
        (rid, prev_last_id),
    ).fetchall()
    if len(delta_rows) != delta:
        return None

    is_step = x_axis == "step"
    is_record = x_axis == "record"
    is_ts = x_axis == "timestamp"
    is_defined = x_axis == "defined"
    compiled = compile_definitions(run_defs) if is_defined else None
    resolved_axes: dict[str, str | None] = {}
    isfinite = math.isfinite
    loads = orjson.loads
    nonfinite_strs = _NONFINITE_STRS

    delta_buckets: dict[str, list[tuple[Any, ...]]] = {}
    for rec_id, rec_step, rec_ts, raw_metrics in delta_rows:
        read_guard.check_cancelled()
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
                        resolve_compiled_definition(compiled, key).get("step_metric")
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

            delta_buckets.setdefault(key, []).append(
                (x, val, rec_step, rec_id, rec_ts, nonfinite)
            )

    # Load existing base rows from our PINNED read snapshot `conn` for both:
    # - touched keys (to compute incremental updates)
    # - requested metric_keys (so untouched keys are materialized strictly from our snapshot,
    #   never by re-reading a newer cache after publication).
    needed_keys = sorted(set(delta_buckets.keys()) | set(metric_keys))
    existing_by_key: dict[
        str, tuple[int, int, float | None, float | None, float, list[list[Any]]]
    ] = {}
    if needed_keys:
        ph = ",".join("?" for _ in needed_keys)
        for row in conn.execute(
            "SELECT metric_key,original_count,stat_count,stat_min,stat_max,stat_sum,points "
            f"FROM vis_series_cache WHERE run_id=? AND x_axis=? AND metric_key IN ({ph})",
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
    for mk, dpts in delta_buckets.items():
        prev = existing_by_key.get(mk)
        if prev is not None:
            orig, sc, smin, smax, ssum, prev_compact = prev
            combined: list[tuple[Any, ...]] = [
                (pt[0], pt[1], pt[2], pt[3], pt[4], pt[5]) for pt in prev_compact
            ]
        else:
            orig, sc, smin, smax, ssum = 0, 0, None, None, 0.0
            combined = []
        orig += len(dpts)
        for pt in dpts:
            y = pt[1]
            if y is not None:
                sc += 1
                ssum += y
                if smin is None or y < smin:
                    smin = y
                if smax is None or y > smax:
                    smax = y
            combined.append(pt)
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

    # Atomic CAS publication: commit ONLY if persisted base still matches the exact
    # base token we built from AND the source has not mutated/reset underneath us.
    read_guard.check_cancelled()
    published = False
    try:
        with facts.open_cache_db(
            db_fn, project, busy_timeout_ms=CACHE_WRITE_BUSY_TIMEOUT_MS
        ) as write_conn:
            write_conn.execute("BEGIN IMMEDIATE")
            ensure_series_cache_schema(write_conn, db_id)
            cur_meta = write_conn.execute(
                "SELECT revision,defs_hash,max_points,last_metric_id,cached_row_count,mutation_seq "
                "FROM vis_series_cache_runs WHERE run_id=? AND x_axis=?",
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
                and int(cur_meta["revision"]) == prev_rev
                and cur_meta["defs_hash"] == defs_hash
                and int(cur_meta["max_points"]) >= max_points
                and int(cur_meta["last_metric_id"]) == prev_last_id
                and int(cur_meta["cached_row_count"]) == prev_row_count
                and int(cur_meta["mutation_seq"]) == prev_mut_seq
                and cur_src_mut == cur_mut_seq
                and cur_src_rev >= rev
            ):
                if upsert_rows:
                    write_conn.executemany(
                        "INSERT INTO vis_series_cache VALUES(?,?,?,?,?,?,?,?,?) "
                        "ON CONFLICT(run_id, x_axis, metric_key) DO UPDATE SET "
                        "original_count=excluded.original_count,stat_count=excluded.stat_count,"
                        "stat_min=excluded.stat_min,stat_max=excluded.stat_max,"
                        "stat_sum=excluded.stat_sum,points=excluded.points",
                        upsert_rows,
                    )
                write_conn.execute(
                    "UPDATE vis_series_cache_runs SET revision=?, last_metric_id=?, cached_row_count=?, mutation_seq=? "
                    "WHERE run_id=? AND x_axis=?",
                    (rev, cur_max_id, cur_n, cur_mut_seq, rid, x_axis),
                )
                published = True
    except sqlite3.OperationalError:
        published = False

    if published:
        for mk, entry in updated_entries.items():
            series_mem_put((db_id, rid, x_axis, rev, defs_hash, mk), entry)

    # Materialize strictly from our pinned snapshot (updated_entries + existing_by_key).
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
                    (db_id, rid, x_axis, rev, defs_hash, mk),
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
) -> dict[str, dict[str, Any]] | None:
    """Return {metric_key: series_dict} if run is cached at exact (rev, defs_hash), else None."""
    if not has_series_cache_tables(conn, db_id):
        return None
    try:
        meta = conn.execute(
            "SELECT revision,defs_hash,max_points FROM vis_series_cache_runs "
            "WHERE run_id=? AND x_axis=?",
            (rid, x_axis),
        ).fetchone()
    except sqlite3.OperationalError as exc:
        if "no such table" in str(exc).lower():
            return None
        raise
    if (
        meta is None
        or meta["revision"] != rev
        or meta["defs_hash"] != defs_hash
        or meta["max_points"] < max_points
    ):
        return None
    out: dict[str, dict[str, Any]] = {}
    missing_keys: list[str] = []
    for mk in metric_keys:
        mem_key = (db_id, rid, x_axis, rev, defs_hash, mk)
        cached_entry = series_mem_get(mem_key)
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
            f"FROM vis_series_cache WHERE run_id=? AND x_axis=? AND metric_key IN ({ph})",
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
            series_mem_put((db_id, rid, x_axis, rev, defs_hash, mk), entry)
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
) -> dict[str, dict[str, Any]]:
    defs_hash = digest(run_defs) if run_defs else ""
    hit = read_cached_series_for_run(
        conn, db_id, rid, x_axis, rev, defs_hash, metric_keys, max_points
    )
    if hit is not None:
        return hit

    # Singleflight per (db, run, axis, rev, defs) so concurrent requests for the
    # same snapshot never double-scan. Wait at most once so a superseded leader
    # (whose CAS publication was rejected) never traps followers in a loop.
    sf_key = (db_id, rid, x_axis, rev, defs_hash)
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
            # Re-open a fresh read snapshot to see the leader's committed rows at EXACT `rev`.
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
            # Leader was cancelled, failed, or superseded by a newer revision; compute directly from our pinned `conn`.
            continue

        try:
            run_bounds = bounds
            if run_bounds is None or "min_id" not in run_bounds:
                bounds_key = ("run_bounds", db_id, rid, rev)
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
                incremental_max_delta=incremental_max_delta,
                db_fn=db_fn,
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
            published = persist_run_series_cache(
                project,
                db_id,
                rid,
                x_axis,
                rev,
                defs_hash,
                extracted,
                last_metric_id=int(run_bounds["max_id"])
                if run_bounds and isinstance(run_bounds.get("max_id"), int)
                else 0,
                cached_row_count=int(run_bounds["n"]) if run_bounds else 0,
                read_tracker_ready=tracker_ready,
                read_mut_seq=mut_seqs.get(rid, 0),
                db_fn=db_fn,
            )
            out: dict[str, dict[str, Any]] = {}
            wanted = set(metric_keys)
            for mk, (orig, sc, smin, smax, ssum, compact) in extracted.items():
                if mk in wanted:
                    if published:
                        entry = {
                            "original_count": orig,
                            "stat_count": sc,
                            "stat_min": smin,
                            "stat_max": smax,
                            "stat_sum": ssum,
                            "compact": compact,
                        }
                        series_mem_put((db_id, rid, x_axis, rev, defs_hash, mk), entry)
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
