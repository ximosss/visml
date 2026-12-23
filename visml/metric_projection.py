"""Compute series from one pinned facts snapshot and immutable per-key prefixes."""

import math
import threading
from datetime import datetime
from pathlib import Path
from typing import Any

import orjson

from visml import columnar, facts, read_guard, series_cache
from visml.definitions import compile_definitions, resolve_compiled_definition
from visml.projections import SERIES_PROJECTION_GENERATION
from visml.series_cache import Checkpoint
from visml.storage import digest

SERIES_CACHE_MAX_POINTS = 512
STREAMING_RAW_THRESHOLD = 2048
STREAMING_RUN_THRESHOLD = 40_000
SERIES_INCREMENTAL_MAX_DELTA = 2000
NONFINITE_STRS = frozenset(("NaN", "Infinity", "-Infinity"))

_EXTRACT_LOCK = threading.Lock()
_EXTRACT_INFLIGHT: dict[tuple[Any, ...], threading.Event] = {}


_SCOPED_MIN_ROWS = 10_000
_JSON_OPPORTUNISTIC_MAX_KEYS = 256


def minmax_sample_tuples(points, budget):
    if len(points) <= budget:
        return points
    if budget < 4:
        if budget == 3:
            for pt in points[1:-1]:
                if len(pt) > 5 and pt[5] is not None:
                    return [points[0], pt, points[-1]]
        return [points[0], points[-1]]

    buckets = (budget - 2) // 2
    interior = points[1:-1]
    n_int = len(interior)

    g_lo_idx = -1
    g_hi_idx = -1
    g_lo_val = 0.0
    g_hi_val = 0.0
    bucket_picks: list[list[tuple[int, bool]]] = []

    for i in range(buckets):
        start = i * n_int // buckets
        end = (i + 1) * n_int // buckets
        if start >= end:
            continue
        lo_idx = -1
        hi_idx = -1
        lo_val = 0.0
        hi_val = 0.0
        nf_idx = -1
        for j in range(start, end):
            pt = interior[j]
            if nf_idx < 0 and len(pt) > 5 and pt[5] is not None:
                nf_idx = j
            y = pt[1]
            if (
                isinstance(y, (int, float))
                and not isinstance(y, bool)
                and math.isfinite(y)
            ):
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
        if lo_idx >= 0:
            if g_lo_idx < 0 or lo_val < g_lo_val:
                g_lo_val = lo_val
                g_lo_idx = lo_idx
            if g_hi_idx < 0 or hi_val > g_hi_val:
                g_hi_val = hi_val
                g_hi_idx = hi_idx
        picked: dict[int, bool] = {}
        if lo_idx >= 0:
            picked[lo_idx] = False
            picked[hi_idx] = False
        if nf_idx >= 0:
            picked[nf_idx] = True
        if not picked:
            picked[start] = False
        bucket_picks.append(sorted(picked.items()))

    max_interior = budget - 2
    total_picked = sum(len(b) for b in bucket_picks)
    if total_picked > max_interior:
        excess = total_picked - max_interior
        protected = {g_lo_idx, g_hi_idx}
        for b in bucket_picks:
            if excess <= 0:
                break
            if len(b) > 2:
                for k in range(len(b) - 1, -1, -1):
                    idx, is_nf = b[k]
                    if not is_nf and idx not in protected:
                        del b[k]
                        excess -= 1
                        break
        if excess > 0:
            for b in bucket_picks:
                if excess <= 0:
                    break
                if len(b) > 1:
                    for k in range(len(b) - 1, -1, -1):
                        idx, is_nf = b[k]
                        if not is_nf and idx not in protected:
                            del b[k]
                            excess -= 1
                            if excess <= 0 or len(b) <= 1:
                                break

    result = [points[0]]
    for b in bucket_picks:
        for idx, _ in b:
            result.append(interior[idx])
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
        "c_nonfinite_pt",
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
        self.c_nonfinite_pt: tuple[Any, ...] | None = None
        self.c_min_y = 0.0
        self.c_max_y = 0.0

    def _flush_chunk(self) -> None:
        if self.chunk_len == 0:
            return
        candidates: list[tuple[Any, ...]] = []
        for pt in (
            self.c_first,
            self.c_min_pt,
            self.c_max_pt,
            self.c_nonfinite_pt,
            self.c_last,
        ):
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
        self.c_nonfinite_pt = None

    def _push_chunk_point(self, pt: tuple[Any, ...]) -> None:
        if self.chunk_len == 0:
            self.c_first = pt
        self.c_last = pt
        if self.c_nonfinite_pt is None and len(pt) > 5 and pt[5] is not None:
            self.c_nonfinite_pt = pt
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
        if isinstance(y, (int, float)) and not isinstance(y, bool) and math.isfinite(y):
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
        if len(pt) >= 7 and pt[6] is not None:
            item["producer_id"] = pt[6]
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


def _downsample_float_arrays(
    ids: Any,
    steps: Any,
    vals: Any,
    *,
    is_record: bool,
    budget: int,
) -> list[tuple[Any, ...]]:
    """Fast minmax downsampling directly on C arrays of finite floats."""
    n = len(ids)
    if n == 0:
        return []
    if n <= budget:
        return [
            (
                int(ids[i]) if is_record else int(steps[i]),
                float(vals[i]),
                int(steps[i]),
                int(ids[i]),
                "",
                None,
            )
            for i in range(n)
        ]
    if budget < 4:
        return [
            (
                int(ids[i]) if is_record else int(steps[i]),
                float(vals[i]),
                int(steps[i]),
                int(ids[i]),
                "",
                None,
            )
            for i in (0, n - 1)
        ]
    buckets = (budget - 2) // 2
    n_int = n - 2
    out: list[tuple[Any, ...]] = [
        (
            int(ids[0]) if is_record else int(steps[0]),
            float(vals[0]),
            int(steps[0]),
            int(ids[0]),
            "",
            None,
        )
    ]
    for b in range(buckets):
        start = 1 + (b * n_int // buckets)
        end = 1 + ((b + 1) * n_int // buckets)
        if start >= end:
            continue
        lo_i = start
        hi_i = start
        lo_v = vals[start]
        hi_v = lo_v
        for i in range(start + 1, end):
            v = vals[i]
            if v < lo_v:
                lo_v = v
                lo_i = i
            elif v > hi_v:
                hi_v = v
                hi_i = i
        if lo_i == hi_i:
            out.append(
                (
                    int(ids[lo_i]) if is_record else int(steps[lo_i]),
                    float(lo_v),
                    int(steps[lo_i]),
                    int(ids[lo_i]),
                    "",
                    None,
                )
            )
        elif lo_i < hi_i:
            out.append(
                (
                    int(ids[lo_i]) if is_record else int(steps[lo_i]),
                    float(lo_v),
                    int(steps[lo_i]),
                    int(ids[lo_i]),
                    "",
                    None,
                )
            )
            out.append(
                (
                    int(ids[hi_i]) if is_record else int(steps[hi_i]),
                    float(hi_v),
                    int(steps[hi_i]),
                    int(ids[hi_i]),
                    "",
                    None,
                )
            )
        else:
            out.append(
                (
                    int(ids[hi_i]) if is_record else int(steps[hi_i]),
                    float(hi_v),
                    int(steps[hi_i]),
                    int(ids[hi_i]),
                    "",
                    None,
                )
            )
            out.append(
                (
                    int(ids[lo_i]) if is_record else int(steps[lo_i]),
                    float(lo_v),
                    int(steps[lo_i]),
                    int(ids[lo_i]),
                    "",
                    None,
                )
            )
    last = n - 1
    out.append(
        (
            int(ids[last]) if is_record else int(steps[last]),
            float(vals[last]),
            int(steps[last]),
            int(ids[last]),
            "",
            None,
        )
    )
    return out


def _extract_from_columnar(
    conn,
    rid: str,
    *,
    x_axis: str,
    run_defs: dict[str, Any],
    requested: frozenset[str] | None,
    cursors: dict[str, int] | None,
    chunk_last_id: int,
    max_id: int,
    chunk_size: int,
) -> dict[str, tuple[int, int, float | None, float | None, float, list[list[Any]]]]:
    """Extract requested (or all) scalar keys directly from binary columnar chunks."""
    import array as _array

    is_step = x_axis == "step"
    is_record = x_axis == "record"
    is_ts = x_axis == "timestamp"
    is_defined = x_axis == "defined"
    compiled = compile_definitions(run_defs) if is_defined else None
    resolved_axes: dict[str, str | None] = {}
    needed_keys: set[str] | None = None
    if requested is not None:
        needed_keys = set(requested)
        if is_defined and compiled is not None:
            for key in requested:
                axis_name = resolve_compiled_definition(compiled, key).get(
                    "step_metric"
                )
                resolved_axes[key] = axis_name
                if axis_name:
                    needed_keys.add(axis_name)
        elif is_ts:
            needed_keys.add(columnar.TS_KEY)

    min_cursor = min(cursors.values()) if cursors else 0
    chunks_by_key = columnar.read_chunks_raw(
        conn, rid, needed_keys, after_id=min_cursor, max_id=chunk_last_id
    )
    target_keys: list[str] = (
        list(requested)
        if requested is not None
        else [k for k in chunks_by_key if k != columnar.TS_KEY]
    )
    if requested is None and is_defined and compiled is not None:
        for key in target_keys:
            resolved_axes[key] = resolve_compiled_definition(compiled, key).get(
                "step_metric"
            )

    # Build auxiliary rec_id -> x lookup only for timestamp / defined step_metric axes.
    aux_x: dict[str, dict[int, float | int]] = {}
    aux_keys: set[str] = set()
    if is_ts:
        aux_keys.add(columnar.TS_KEY)
    elif is_defined:
        aux_keys.update(a for a in resolved_axes.values() if a)
    for ak in aux_keys:
        mapping: dict[int, float | int] = {}
        for _, _, pc, _, _, _, _, codec, payload in chunks_by_key.get(ak, ()):
            read_guard.check_cancelled()
            ids, _, vals, tags = columnar.unpack_chunk(codec, payload, pc)
            if tags is None:
                for i in range(pc):
                    mapping[int(ids[i])] = float(vals[i])
            else:
                for i in range(pc):
                    tag = tags[i]
                    if tag == 0:
                        mapping[int(ids[i])] = float(vals[i])
                    elif tag == 1:
                        mapping[int(ids[i])] = int(vals[i])
        aux_x[ak] = mapping

    has_tail = max_id > chunk_last_id
    extracted: dict[
        str, tuple[int, int, float | None, float | None, float, list[list[Any]]]
    ] = {}
    sampled_ids: set[int] = set()

    for key in target_keys:
        read_guard.check_cancelled()
        key_chunks = chunks_by_key.get(key)
        if not key_chunks:
            continue
        cursor_id = cursors[key] if cursors else 0
        # Ultra-fast path: step/record axis, no cursor cutoff inside chunks, all finite floats.
        if (is_step or is_record) and cursor_id == 0 and not has_tail:
            all_float = True
            total_pts = 0
            stat_count = 0
            stat_min: float | None = None
            stat_max: float | None = None
            stat_sum = 0.0
            unpacked: list[tuple[Any, Any, Any, bytes | None]] = []
            for _, _, pc, sc, smin, smax, ssum, codec, payload in key_chunks:
                ids, steps, vals, tags = columnar.unpack_chunk(codec, payload, pc)
                unpacked.append((ids, steps, vals, tags))
                if tags is not None:
                    all_float = False
                total_pts += pc
                stat_count += sc
                stat_sum += ssum
                if smin is not None and (stat_min is None or smin < stat_min):
                    stat_min = smin
                if smax is not None and (stat_max is None or smax > stat_max):
                    stat_max = smax
            if all_float and total_pts > 0:
                if len(unpacked) == 1:
                    c_ids, c_steps, c_vals, _ = unpacked[0]
                    pts = _downsample_float_arrays(
                        c_ids,
                        c_steps,
                        c_vals,
                        is_record=is_record,
                        budget=SERIES_CACHE_MAX_POINTS,
                    )
                else:
                    # Concatenate compact C arrays in C speed then downsample once.
                    all_ids = _array.array("q")
                    all_steps = _array.array("q")
                    all_vals = _array.array("d")
                    for u_ids, u_steps, u_vals, _ in unpacked:
                        all_ids.extend(u_ids)
                        all_steps.extend(u_steps)
                        all_vals.extend(u_vals)
                    pts = _downsample_float_arrays(
                        all_ids,
                        all_steps,
                        all_vals,
                        is_record=is_record,
                        budget=SERIES_CACHE_MAX_POINTS,
                    )
                for pt in pts:
                    sampled_ids.add(int(pt[3]))
                extracted[key] = (
                    total_pts,
                    stat_count,
                    stat_min,
                    stat_max,
                    stat_sum,
                    [list(pt) for pt in pts],
                )
                continue

        # General columnar path (handles tags/None/int/nonfinite, defined/ts axis, cursors).
        axis_map: dict[int, float | int] | None = None
        if is_ts:
            axis_map = aux_x.get(columnar.TS_KEY, {})
        elif is_defined:
            axis_name = resolved_axes.get(key)
            if axis_name:
                axis_map = aux_x.get(axis_name, {})

        pts_list: list[tuple[Any, ...]] = []
        sc = 0
        smin = None
        smax = None
        ssum = 0.0
        for _, last_cid, pc, _, _, _, _, codec, payload in key_chunks:
            if cursor_id and last_cid <= cursor_id:
                continue
            ids, steps, vals, tags = columnar.unpack_chunk(codec, payload, pc)
            for i in range(pc):
                rec_id = int(ids[i])
                if rec_id <= cursor_id:
                    continue
                rec_step = int(steps[i])
                if axis_map is not None:
                    x_val = axis_map.get(rec_id)
                    if x_val is None:
                        continue
                    x: Any = x_val
                elif is_record:
                    x = rec_id
                else:
                    x = rec_step
                if tags is None:
                    val: Any = float(vals[i])
                    nonfinite: str | None = None
                else:
                    val, nonfinite = columnar.decode_point_value(vals[i], tags[i])
                if val is not None:
                    sc += 1
                    ssum += val
                    if smin is None or val < smin:
                        smin = val
                    if smax is None or val > smax:
                        smax = val
                pts_list.append((x, val, rec_step, rec_id, "", nonfinite))
        if pts_list:
            sampled = minmax_sample_tuples(pts_list, SERIES_CACHE_MAX_POINTS)
            for pt in sampled:
                sampled_ids.add(int(pt[3]))
            extracted[key] = (
                len(pts_list),
                sc,
                smin,
                smax,
                ssum,
                [list(pt) for pt in sampled],
            )

    if sampled_ids:
        ts_map = columnar.lookup_timestamps(conn, sampled_ids)
        for entry in extracted.values():
            for pt_row in entry[5]:
                pt_row[4] = ts_map.get(int(pt_row[3]), "")

    # Seamlessly merge any small unchunked tail (e.g. raw SQL appends or <16-row flushes).
    if has_tail:
        if requested is not None:
            tail_cursors = {
                k: max(chunk_last_id, cursors[k] if cursors else 0) for k in requested
            }
            tail = extract_run_series_cache(
                conn,
                rid,
                x_axis=x_axis,
                run_defs=run_defs,
                bounds={"n": max(1, max_id - chunk_last_id)},
                requested=requested,
                cursors=tail_cursors,
                chunk_size=chunk_size,
                include_producers=False,
                _allow_columnar=False,
            )
        else:
            # Unscoped short run with tail: fall back to full tail scan over all keys > chunk_last_id.
            tail = extract_run_series_cache(
                conn,
                rid,
                x_axis=x_axis,
                run_defs=run_defs,
                bounds={"n": max(1, max_id - chunk_last_id)},
                requested=None,
                cursors={"__tail__": chunk_last_id},
                chunk_size=chunk_size,
                include_producers=False,
                _allow_columnar=False,
            )
        for key, tail_entry in tail.items():
            prev = extracted.get(key)
            if prev is None:
                extracted[key] = tail_entry
            else:
                extracted[key] = _merge(prev, tail_entry)

    return extracted


def extract_run_series_cache(
    conn,
    rid: str,
    *,
    x_axis: str,
    run_defs: dict[str, Any],
    bounds: dict[str, Any] | None = None,
    streaming_run_threshold: int = STREAMING_RUN_THRESHOLD,
    requested: frozenset[str] | None = None,
    cursors: dict[str, int] | None = None,
    chunk_size: int = 2048,
    include_producers: bool = False,
    extra_key_budget: int = 0,
    _allow_columnar: bool = True,
) -> dict[str, tuple[int, int, float | None, float | None, float, list[list[Any]]]]:
    """Extract a complete run or one explicitly scoped set of scalar keys."""
    if _allow_columnar and not include_producers:
        if facts.tracked_schema(conn):
            mut_row = conn.execute(
                "SELECT mutation_seq FROM vis_metrics_mutations WHERE run_id=?",
                (rid,),
            ).fetchone()
            mut_seq = int(mut_row[0]) if mut_row else 0
            chunk_last_id = columnar.read_chunk_watermark(conn, rid, mut_seq=mut_seq)
            if chunk_last_id > 0:
                if bounds and isinstance(bounds.get("max_id"), int):
                    actual_max_id = int(bounds["max_id"])
                else:
                    max_row = conn.execute(
                        "SELECT MAX(id) FROM metrics WHERE run_id=?", (rid,)
                    ).fetchone()
                    actual_max_id = int(max_row[0] or 0) if max_row else 0
                min_cursor = min(cursors.values()) if cursors else 0
                if chunk_last_id > min_cursor and (
                    requested is not None or actual_max_id <= chunk_last_id
                ):
                    return _extract_from_columnar(
                        conn,
                        rid,
                        x_axis=x_axis,
                        run_defs=run_defs,
                        requested=requested,
                        cursors=cursors,
                        chunk_last_id=chunk_last_id,
                        max_id=actual_max_id,
                        chunk_size=chunk_size,
                    )
    is_step = x_axis == "step"
    is_record = x_axis == "record"
    is_ts = x_axis == "timestamp"
    is_defined = x_axis == "defined"
    compiled = compile_definitions(run_defs) if is_defined else None
    resolved_axes: dict[str, str | None] = {}
    est_rows = int(bounds.get("n", 0)) if bounds else 0
    # Bound RAM strictly to O(1) per key whenever opportunistically caching
    # sibling keys on a large non-columnar JSON run.
    use_streaming = est_rows >= streaming_run_threshold or (
        extra_key_budget > 0 and est_rows >= _SCOPED_MIN_ROWS
    )
    buckets: dict[str, list[tuple[Any, ...]]] = {}
    accs: dict[str, StreamingSeriesAccumulator] = {}
    extra_keys: set[str] = set()
    extra_truncated = False

    isfinite = math.isfinite
    loads = orjson.loads
    nonfinite_strs = NONFINITE_STRS

    if include_producers:
        ordered_by_id = True
        if not cursors:
            cursor = conn.execute(
                "SELECT m.id,m.step,m.timestamp,m.metrics,p.producer_id "
                "FROM metrics AS m LEFT JOIN vis_metric_producers AS p "
                "ON p.log_id=m.log_id AND p.run_id=m.run_id "
                "WHERE m.run_id=? ORDER BY m.id",
                (rid,),
            )
        else:
            cursor = conn.execute(
                "SELECT m.id,m.step,m.timestamp,m.metrics,p.producer_id "
                "FROM metrics AS m LEFT JOIN vis_metric_producers AS p "
                "ON p.log_id=m.log_id AND p.run_id=m.run_id "
                "WHERE m.run_id=? AND m.id>? ORDER BY m.id",
                (rid, min(cursors.values())),
            )
    elif not cursors:
        sql, prefix_params, ordered_by_id = scan_run_rows_sql(bounds)
        cursor = conn.execute(sql, (*prefix_params, rid))
    else:
        ordered_by_id = True
        cursor = conn.execute(
            "SELECT id,step,timestamp,metrics FROM metrics "
            "WHERE run_id=? AND id>? ORDER BY id",
            (rid, min(cursors.values())),
        )

    prev_id = -1
    need_sort = False
    rows_seen = 0
    while True:
        batch = cursor.fetchmany(min(2048, chunk_size))
        if not batch:
            break
        read_guard.check_cancelled()
        for row in batch:
            if include_producers:
                rec_id, rec_step, rec_ts, raw_metrics, rec_prod = row
            else:
                rec_id, rec_step, rec_ts, raw_metrics = row
                rec_prod = None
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
                is_extra = False
                if requested is not None and key not in requested:
                    if extra_key_budget <= 0:
                        continue
                    if key not in extra_keys:
                        if extra_truncated or len(extra_keys) >= extra_key_budget:
                            extra_truncated = True
                            continue
                        is_extra = True
                if cursors and rec_id <= cursors[key]:
                    continue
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
                if is_extra:
                    extra_keys.add(key)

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

                pt = (
                    (x, val, rec_step, rec_id, rec_ts, nonfinite, rec_prod)
                    if rec_prod is not None
                    else (x, val, rec_step, rec_id, rec_ts, nonfinite)
                )
                if not use_streaming:
                    b = buckets.get(key)
                    if b is None:
                        buckets[key] = [pt]
                    else:
                        b.append(pt)
                else:
                    acc = accs.get(key)
                    if acc is None:
                        acc = StreamingSeriesAccumulator()
                        accs[key] = acc
                    acc.add(pt, rows_seen, est_rows)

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
            compact = [list(t) for t in sampled]
            extracted[key] = (orig, sc, smin, smax, ssum, compact)
    else:
        for key, acc in accs.items():
            orig, sc, smin, smax, ssum, sampled = acc.finalize(
                SERIES_CACHE_MAX_POINTS, need_sort=need_sort
            )
            compact = [list(t) for t in sampled]
            extracted[key] = (orig, sc, smin, smax, ssum, compact)
    return extracted


_EMPTY: tuple[int, int, None, None, float, list] = (0, 0, None, None, 0.0, [])


def _merge(prefix, tail):
    if not tail[0]:
        return prefix
    if not prefix[0]:
        return tail
    return (
        prefix[0] + tail[0],
        prefix[1] + tail[1],
        min((x for x in (prefix[2], tail[2]) if x is not None), default=None),
        max((x for x in (prefix[3], tail[3]) if x is not None), default=None),
        prefix[4] + tail[4],
        minmax_sample_tuples(prefix[5] + tail[5], SERIES_CACHE_MAX_POINTS),
    )


def _build_missing(
    conn,
    rid,
    axis,
    run_defs,
    rev,
    keys,
    hits,
    bounds,
    extract_fn,
    chunk_size,
    *,
    include_producers: bool = False,
    source: facts.SeriesSource | None = None,
):
    # A revision can advance by more than the number of new rows (other runs
    # share the clock). Only a stable mutation sequence proves append-only.
    cursors: dict[str, int] = {}
    cold = keys - hits.keys()
    for key, entry in hits.items():
        if entry.revision < rev:
            if chunk_size > 0 and entry.last_id > 0:
                cursors[key] = entry.last_id
            else:
                cold.add(key)
    changed = {}
    if cold:
        col_info = (
            columnar.read_run_columnar_info(conn, rid, mut_seq=source.mutation)
            if (not include_producers and source is not None)
            else None
        )
        if not bounds or "min_id" not in bounds:
            if col_info is not None:
                max_row = conn.execute(
                    "SELECT MAX(id) FROM metrics WHERE run_id=?", (rid,)
                ).fetchone()
                bounds = {
                    "n": col_info[1],
                    "min_id": 0,
                    "max_id": int(max_row[0] or 0),
                }
            else:
                n, first, last = conn.execute(
                    "SELECT COUNT(*),MIN(id),MAX(id) FROM metrics WHERE run_id=?",
                    (rid,),
                ).fetchone()
                bounds = {"n": n, "min_id": first, "max_id": last}
        last_id = bounds["max_id"] or 0
        wide_columnar = (
            col_info is not None and col_info[1] * max(1, col_info[2]) >= 50_000
        )
        scoped = wide_columnar or bounds["n"] >= _SCOPED_MIN_ROWS
        extra_kwargs: dict[str, Any] = {}
        if scoped:
            extra_kwargs["requested"] = frozenset(cold)
            # Without columnar storage we must decode every JSON row anyway:
            # opportunistically cache up to 256 sibling scalar keys in O(1)
            # streaming memory so subsequent charts hit series-v4 in ~2ms
            # instead of rescanning multi-million-row runs once per panel.
            if (
                col_info is None
                and not include_producers
                and (
                    extract_fn is extract_run_series_cache
                    or getattr(extract_fn, "_supports_extra_key_budget", False)
                )
            ):
                extra_kwargs["extra_key_budget"] = _JSON_OPPORTUNISTIC_MAX_KEYS
        if include_producers:
            extra_kwargs["include_producers"] = True
        changed = extract_fn(
            conn,
            rid,
            x_axis=axis,
            run_defs=run_defs,
            bounds=bounds,
            **extra_kwargs,
        )
        for key in cold:
            changed.setdefault(key, _EMPTY)
        if not scoped:
            # The short-run scan already covered all keys, including sparse ones.
            for key in cursors:
                changed.setdefault(key, _EMPTY)
            cursors.clear()
            changed[None] = list(changed)
    else:
        last_id = (
            conn.execute(
                "SELECT MAX(id) FROM metrics WHERE run_id=?", (rid,)
            ).fetchone()[0]
            or 0
        )
    if cursors:
        read_guard.check_cancelled()
        tail = extract_run_series_cache(
            conn,
            rid,
            x_axis=axis,
            run_defs=run_defs,
            bounds={"n": last_id - min(cursors.values()), "max_id": last_id},
            requested=frozenset(cursors),
            cursors=cursors,
            chunk_size=chunk_size,
            include_producers=include_producers,
        )
        for key in cursors:
            changed[key] = _merge(
                orjson.loads(hits[key].payload), tail.get(key, _EMPTY)
            )
    return {
        key: Checkpoint(rev, last_id, orjson.dumps(value))
        for key, value in changed.items()
    }


def get_or_build_run_series(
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
    extract_fn=extract_run_series_cache,
    incremental_max_delta: int = SERIES_INCREMENTAL_MAX_DELTA,
    source: facts.SeriesSource | None,
    publish_budget: series_cache.PublishBudget,
    include_producers: bool = False,
) -> dict[str, dict[str, Any]]:
    scope = None
    if source and db_id[1]:
        scope_parts: tuple[Any, ...] = (
            SERIES_PROJECTION_GENERATION,
            SERIES_CACHE_MAX_POINTS,
            db_id,
            rid,
            source,
            x_axis,
            run_defs,
        )
        if include_producers:
            scope_parts = (*scope_parts, "producers")
        scope = digest(scope_parts)
    root = Path(db_id[0]).parent
    keys = set(metric_keys)
    flight = (scope, rev)
    while True:
        read_guard.check_cancelled()
        if not scope:
            hits = _build_missing(
                conn,
                rid,
                x_axis,
                run_defs,
                rev,
                keys,
                {},
                bounds,
                extract_fn,
                incremental_max_delta,
                include_producers=include_producers,
            )
            break
        # Elect before reading so a finishing leader cannot slip between
        # the cache check and registration. Waiters retain their own snapshot.
        with _EXTRACT_LOCK:
            event = _EXTRACT_INFLIGHT.get(flight)
            if event is None:
                _EXTRACT_INFLIGHT[flight] = threading.Event()
        if event is not None:
            while not event.wait(0.05):
                read_guard.check_cancelled()
            continue
        try:
            hits = series_cache.read(root, scope, keys, rev)
            if len(hits) < len(keys):
                # A complete short-run scan proves a new key was absent. A
                # missing/evicted row alone can never establish that fact.
                manifest = series_cache.read(root, scope, {None}, rev).get(None)
                if manifest:
                    absent = keys - hits.keys() - set(orjson.loads(manifest.payload))
                    for key in absent:
                        hits[key] = Checkpoint(
                            manifest.revision, manifest.last_id, orjson.dumps(_EMPTY)
                        )
            if len(hits) == len(keys) and all(e.revision == rev for e in hits.values()):
                break
            changed = _build_missing(
                conn,
                rid,
                x_axis,
                run_defs,
                rev,
                keys,
                hits,
                bounds,
                extract_fn,
                incremental_max_delta,
                include_producers=include_producers,
                source=source,
            )
            read_guard.check_cancelled()
            hits.update(changed)
            series_cache.remember(scope, changed)
        finally:
            with _EXTRACT_LOCK:
                _EXTRACT_INFLIGHT.pop(flight).set()
        series_cache.publish(
            root,
            scope,
            changed,
            publish_budget,
            background=read_guard.current_cancel_event() is not None,
        )
        break

    out = {}
    for key in keys:
        orig, count, low, high, total, points = orjson.loads(hits[key].payload)
        out[key] = materialize_cached_series(
            rid,
            key,
            rev,
            original_count=orig,
            stat_count=count,
            stat_min=low,
            stat_max=high,
            stat_sum=total,
            compact_points=points,
            max_points=max_points,
        )
    return out
