"""Bounded, read-only run comparison and descriptive independent-replicate statistics.

No chart query/cache/downsampling is used. Limits fail closed, never compute statistics
from a truncated input. Group bands use the exact intersection of observed finite x,
without interpolation, carry-forward or imputation. std is sample std (n=1 => None).
"""

from __future__ import annotations

import contextlib
import heapq
import json
import math
import os
import re
import sqlite3
import statistics
import subprocess
import threading
from pathlib import Path

from visml import columnar, facts, read_guard
from visml.definitions import resolve_definition
from visml.storage import dumps, project_path

MAX_ROWS = 100_000
MAX_OUTPUT_BYTES = 2_000_000
MAX_METADATA_BYTES = 1_000_000


@contextlib.contextmanager
def _snapshot(project):
    # Unlike storage.db this must not migrate legacy projects on read.
    conn = sqlite3.connect(
        project_path(project).resolve().as_uri() + "?mode=ro", uri=True
    )
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA query_only=ON")
    read_guard.install_progress_handler(conn)
    conn.execute("BEGIN")
    try:
        yield conn
    finally:
        read_guard.clear_progress_handler(conn)
        conn.rollback()
        conn.close()


def _rows(conn, sql, args=()):
    rows = conn.execute(sql, args).fetchmany(MAX_ROWS + 1)
    if len(rows) > MAX_ROWS:
        raise ValueError("Raw row budget exceeded; statistics were not computed")
    return rows


def _json(text):
    raw = text if isinstance(text, (bytes, bytearray)) else text.encode()
    if len(raw) > MAX_METADATA_BYTES:
        raise ValueError("Metadata budget exceeded")
    return json.loads(raw)


def _bounded(value):
    if len(dumps(value).encode()) > MAX_OUTPUT_BYTES:
        raise ValueError("Output budget exceeded; request fewer metrics/runs/points")
    return value


def _number(value):
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    )


def _stats(values):
    if not values:
        return {"n": 0, "mean": None, "std": None, "min": None, "max": None}
    result = {
        "n": len(values),
        "mean": statistics.mean(values),
        "std": statistics.stdev(values) if len(values) > 1 else None,
        "min": min(values),
        "max": max(values),
    }
    if any(v is not None and not _number(v) for v in result.values()):
        raise ValueError("Statistics exceed finite numeric range")
    return result


def _run(conn, rid):
    tables = {
        r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }
    cfg = conn.execute("SELECT config FROM configs WHERE run_id=?", (rid,)).fetchone()
    state = (
        conn.execute("SELECT * FROM vis_run_state WHERE run_id=?", (rid,)).fetchone()
        if "vis_run_state" in tables
        else None
    )
    if (
        not cfg
        and not state
        and not conn.execute(
            "SELECT 1 FROM metrics WHERE run_id=? LIMIT 1", (rid,)
        ).fetchone()
    ):
        raise FileNotFoundError(f"Run not found: {rid}")
    from visml.committed_summary import summary_at_snapshot

    raw = dict(state) if state else {}
    result = {
        "id": rid,
        "config": _json(cfg[0]) if cfg else {},
        "config_present": bool(cfg),
        "source": raw.get("source", "unknown"),
        "definitions": _json(raw.get("metric_defs", "{}")),
        "summary": summary_at_snapshot(conn, raw),
        "provenance": _json(raw.get("provenance", "{}")),
    }
    result["origins"] = (
        [
            dict(r)
            for r in _rows(
                conn,
                "SELECT metric_key,file,line FROM vis_metric_origins WHERE run_id=?",
                (rid,),
            )
        ]
        if "vis_metric_origins" in tables
        else []
    )
    result["producer_configs"] = (
        [
            _json(r[0])
            for r in _rows(
                conn, "SELECT config FROM vis_run_producers WHERE run_id=?", (rid,)
            )
        ]
        if "vis_run_producers" in tables
        else []
    )
    sources = [result["provenance"]]
    for table in ("vis_run_attempts", "vis_run_producers"):
        if table in tables:
            sources.extend(
                _json(r[0])
                for r in _rows(
                    conn, f"SELECT provenance FROM {table} WHERE run_id=?", (rid,)
                )
            )
    signatures = {(p.get("repo"), p.get("commit"), p.get("diff_hash")) for p in sources}
    flags = []
    if len(signatures) > 1 or any(p.get("mixed_source_history") for p in sources):
        flags.append("mixed")
    if any(p.get("dirty") is True for p in sources):
        flags.append("dirty")
    if any(
        p.get("capture_status") != "complete"
        or p.get("dirty") is not False
        or not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", str(p.get("commit", "")))
        for p in sources
    ):
        flags.append("unknown_version")
    result["version_flags"] = flags
    if isinstance(result["provenance"], dict) and "diff" in result["provenance"]:
        result["provenance"] = {
            k: v for k, v in result["provenance"].items() if k != "diff"
        }
    return result


def _definition(run, key):
    value = resolve_definition(run["definitions"], key)
    return {"status": "known" if value else "unknown", "value": value}


def _points_from_columnar(conn, rid, key, axis, xkey):
    """Read exact `(x, y)` observations from columnar chunks when provably exact.

    Returns `None` if columnar storage is absent/untracked or if the target key
    (or axis key) contains non-numeric observations that require JSON inspection.
    """
    if not facts.tracked_schema(conn):
        return None
    mut_row = conn.execute(
        "SELECT mutation_seq FROM vis_metrics_mutations WHERE run_id=?", (rid,)
    ).fetchone()
    mut_seq = int(mut_row[0]) if mut_row else 0
    col_watermark = columnar.read_chunk_watermark(conn, rid, mut_seq=mut_seq)
    if col_watermark <= 0:
        return None

    needed_meta = [key] if axis == "step" else sorted({key, xkey})
    marks = ",".join("?" for _ in needed_meta)
    key_meta = {
        r[0]: (int(r[1]), int(r[2]))
        for r in conn.execute(
            f"SELECT metric_key, count, has_non_numeric FROM vis_run_metric_keys "
            f"WHERE run_id=? AND metric_key IN ({marks})",
            (rid, *needed_meta),
        )
    }
    key_info = key_meta.get(key)
    if key_info is not None and key_info[1]:
        return None
    if axis != "step":
        x_info = key_meta.get(xkey)
        if x_info is not None and x_info[1]:
            return None

    needed_chunks = {key} if axis == "step" else {key, xkey}
    chunks_by_key = columnar.read_chunks_raw(
        conn, rid, needed_chunks, max_id=col_watermark
    )

    points: list[tuple[int | float, int | float]] = []
    invalid = 0
    raw_obs = 0

    aux_x: dict[int, int | float] | None = None
    if axis != "step":
        aux_x = {}
        for _, _, pc, _, _, _, _, codec, payload in chunks_by_key.get(xkey, ()):
            read_guard.check_cancelled()
            c_ids, _, c_vals, c_tags = columnar.unpack_chunk(codec, payload, pc)
            if c_tags is None:
                for i, raw_id in enumerate(c_ids):
                    v = float(c_vals[i])
                    if _number(v):
                        aux_x[int(raw_id)] = v
            else:
                for i, raw_id in enumerate(c_ids):
                    v_out, _ = columnar.decode_point_value(c_vals[i], c_tags[i])
                    if _number(v_out):
                        aux_x[int(raw_id)] = v_out

    for _, _, pc, _, _, _, _, codec, payload in chunks_by_key.get(key, ()):
        read_guard.check_cancelled()
        raw_obs += pc
        if raw_obs > MAX_ROWS:
            raise ValueError("Raw row budget exceeded; statistics were not computed")
        c_ids, c_steps, c_vals, c_tags = columnar.unpack_chunk(codec, payload, pc)
        if c_tags is None and aux_x is None:
            for i in range(pc):
                x_val = int(c_steps[i])
                y_val = float(c_vals[i])
                if not _number(y_val):
                    invalid += 1
                    continue
                points.append((x_val, y_val))
        else:
            for i in range(pc):
                rec_id = int(c_ids[i])
                x_cand = int(c_steps[i]) if aux_x is None else aux_x.get(rec_id)
                if c_tags is None:
                    y_cand: object = float(c_vals[i])
                else:
                    y_cand, _ = columnar.decode_point_value(c_vals[i], c_tags[i])
                if not _number(y_cand) or not _number(x_cand):
                    invalid += 1
                    continue
                points.append((x_cand, y_cand))  # type: ignore[arg-type]

    # Scan only the small unchunked tail above col_watermark, if any.
    max_row = conn.execute(
        "SELECT MAX(id) FROM metrics WHERE run_id=?", (rid,)
    ).fetchone()
    actual_max_id = int(max_row[0] or 0) if max_row else 0
    if actual_max_id > col_watermark:
        path_k = "$." + json.dumps(key, ensure_ascii=False)
        path_x = "$." + json.dumps(xkey, ensure_ascii=False)
        tail_rows = conn.execute(
            "SELECT id,step,json_extract(metrics,?) y,json_type(metrics,?) kind,"
            "json_extract(metrics,?) axis_value FROM metrics "
            "WHERE run_id=? AND id>? AND json_type(metrics,?) IS NOT NULL ORDER BY id",
            (path_k, path_k, path_x, rid, col_watermark, path_k),
        ).fetchmany(MAX_ROWS - raw_obs + 1)
        if raw_obs + len(tail_rows) > MAX_ROWS:
            raise ValueError("Raw row budget exceeded; statistics were not computed")
        raw_obs += len(tail_rows)
        for row in tail_rows:
            x = row["step"] if axis == "step" else row["axis_value"]
            y = row["y"]
            if (
                row["kind"] not in ("integer", "real")
                or not _number(y)
                or not _number(x)
            ):
                invalid += 1
                continue
            points.append((x, y))

    return points, {"raw_observations": raw_obs, "invalid_or_missing_axis": invalid}


def _points(conn, rid, key, axis, definition):
    step_key = definition["value"].get("step_metric")
    if axis == "defined" and not step_key:
        raise ValueError(f"Explicit step_metric required for defined axis: {rid}/{key}")
    xkey = step_key if axis == "defined" else "_timestamp"

    col_hit = _points_from_columnar(conn, rid, key, axis, xkey)
    if col_hit is not None:
        return col_hit

    def path(k):
        return "$." + json.dumps(k, ensure_ascii=False)

    # Project requested scalars in SQLite instead of loading large media-bearing rows.
    rows = _rows(
        conn,
        "SELECT id,step,json_extract(metrics,?) y,json_type(metrics,?) kind,json_extract(metrics,?) axis_value FROM metrics WHERE run_id=? AND json_type(metrics,?) IS NOT NULL ORDER BY id",
        (path(key), path(key), path(xkey), rid, path(key)),
    )
    points, invalid = [], 0
    for row in rows:
        x = row["step"] if axis == "step" else row["axis_value"]
        y = row["y"]
        if row["kind"] not in ("integer", "real") or not _number(y) or not _number(x):
            invalid += 1
            continue
        points.append((x, y))
    return points, {"raw_observations": len(rows), "invalid_or_missing_axis": invalid}


def _unique(points):
    result = {}
    for x, y in points:
        if x in result:
            raise ValueError(
                f"Duplicate x={x!r}; no implicit last/mean reduction is allowed"
            )
        result[x] = y
    return result


def _validate(metric_keys, x_axis, max_points, x_range=None):
    if (
        not metric_keys
        or len(metric_keys) > 30
        or len(set(metric_keys)) != len(metric_keys)
    ):
        raise ValueError("Require 1..30 unique metric keys")
    if any(not isinstance(k, str) or not k or len(k) > 512 for k in metric_keys):
        raise ValueError("Invalid metric key")
    if x_axis not in ("step", "defined", "timestamp"):
        raise ValueError(
            "Axis must be step, defined or timestamp (logged _timestamp only)"
        )
    if not isinstance(max_points, int) or not 1 <= max_points <= 10_000:
        raise ValueError("max_points must be 1..10000")
    if x_range is not None:
        if (
            not isinstance(x_range, (list, tuple))
            or len(x_range) != 2
            or not _number(x_range[0])
            or not _number(x_range[1])
            or x_range[0] > x_range[1]
        ):
            raise ValueError(
                "x_range must be [min_x, max_x] with finite min_x <= max_x"
            )


def _sample_minmax_dicts(items: list[dict], budget: int, y_key: str) -> list[dict]:
    """Full-range endpoint + bucket extrema downsampling over precomputed exact points."""
    if len(items) <= budget:
        return items
    if budget <= 1:
        return [items[0]]
    if budget < 4:
        return [items[0], items[-1]]
    buckets = (budget - 2) // 2
    result = [items[0]]
    interior = items[1:-1]
    n_int = len(interior)
    for i in range(buckets):
        chunk = interior[i * n_int // buckets : (i + 1) * n_int // buckets]
        if not chunk:
            continue
        lo_idx = -1
        hi_idx = -1
        lo_val = 0.0
        hi_val = 0.0
        for j, pt in enumerate(chunk):
            y = pt.get(y_key)
            if (
                isinstance(y, (int, float))
                and not isinstance(y, bool)
                and math.isfinite(y)
            ):
                yf = float(y)
                if lo_idx < 0:
                    lo_idx = hi_idx = j
                    lo_val = hi_val = yf
                else:
                    if yf < lo_val:
                        lo_val = yf
                        lo_idx = j
                    if yf > hi_val:
                        hi_val = yf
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
    result.append(items[-1])
    return result


def _coerce_large_mixed_ints(values):
    """Promote mixed INTEGER/REAL sequences beyond 2**53 to exact ints (all floats there are integral)."""
    has_large_int = any(isinstance(v, int) and abs(v) > (1 << 53) for v in values)
    if has_large_int and any(isinstance(v, float) for v in values):
        if all(isinstance(v, int) or v.is_integer() for v in values):
            return [int(v) for v in values]
    return values


def _unit_channel(values):
    """Normalize a finite channel without overflowing at opposite extremes."""
    values = _coerce_large_mixed_ints(values)
    lo, hi = min(values), max(values)
    if lo == hi:
        return []
    span = hi - lo
    # A mixed INTEGER/REAL pair beyond 2**53 can compare unequal but
    # subtract to zero. At that magnitude all representable floats are integral.
    if not span:
        return _unit_channel([int(v) for v in values])
    if not math.isfinite(span):
        return _unit_channel([v * 0.5 for v in values])
    return [(v - lo) / span for v in values]


def _sample_seed_band(points: list[dict], budget: int) -> list[dict]:
    """Best-first refinement of the mean, spread and visible band edges.

    Return original observations only. Interpolation estimates display error,
    never a missing observation or a statistic. Ties favor wider intervals.
    """
    n = len(points)
    if n <= budget:
        return points
    if budget <= 2:
        return [points[0]] if budget == 1 else [points[0], points[-1]]

    read_guard.check_cancelled()
    xs = _coerce_large_mixed_ints([p["x"] for p in points])
    mean = [p["mean"] for p in points]
    spread = [p["std"] or 0 for p in points]
    has_spread = any(spread)
    # A common factor keeps edge sums finite without changing their order.
    low = [m * 0.5 - s * 0.5 for m, s in zip(mean, spread)] if has_spread else mean
    high = [m * 0.5 + s * 0.5 for m, s in zip(mean, spread)] if has_spread else mean
    chosen = {0, n - 1}
    for values, extreme in (
        (spread, max),
        (mean, min),
        (mean, max),
        (low, min),
        (high, max),
    ):
        chosen.add(values.index(extreme(values)))
        if len(chosen) == budget:
            return [points[i] for i in sorted(chosen)]

    raw_channels = (mean, spread, low, high) if has_spread else (mean,)
    channels = [c for c in map(_unit_channel, raw_channels) if c]
    queue: list[tuple[float, int, int, int, int, int]] = []

    def enqueue(left: int, right: int, depth: int) -> None:
        if right - left <= 1:
            return
        read_guard.check_cancelled()
        middle = (left + right) // 2
        pivot, error = middle, 0.0
        # Bound repeated scans on adversarial curves with highly skewed splits.
        # After 16 levels, every other level halves the remaining interval.
        if channels and (depth < 16 or depth % 2):
            x0 = xs[left]
            span = xs[right] - x0
            if not span:
                x0 = int(x0)
                span = int(xs[right]) - x0
            scaled = not math.isfinite(span)
            if scaled:
                x0 *= 0.5
                span = xs[right] * 0.5 - x0
            segments = [(c, c[left], c[right] - c[left]) for c in channels]
            for i in range(left + 1, right):
                if i % 4096 == 0:
                    read_guard.check_cancelled()
                t = ((xs[i] * 0.5 if scaled else xs[i]) - x0) / span
                for c, start, delta in segments:
                    deviation = abs(c[i] - (start + t * delta))
                    if deviation > error or (
                        deviation == error and abs(i - middle) < abs(pivot - middle)
                    ):
                        pivot, error = i, deviation
            if error < 1e-12:
                pivot, error = middle, 0.0
        heapq.heappush(queue, (-error, left - right, left, right, pivot, depth))

    anchors = sorted(chosen)
    for left, right in zip(anchors, anchors[1:]):
        enqueue(left, right, 0)
    while len(chosen) < budget:
        _, _, left, right, pivot, depth = heapq.heappop(queue)
        chosen.add(pivot)
        enqueue(left, pivot, depth + 1)
        enqueue(pivot, right, depth + 1)
    return [points[i] for i in sorted(chosen)]


def _git(repo, args, limit):
    # No shell, external diff, textconv, global config or inherited GIT_* overrides.
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(
        GIT_CONFIG_NOSYSTEM="1",
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_TERMINAL_PROMPT="0",
        GIT_OPTIONAL_LOCKS="0",
    )
    with subprocess.Popen(
        ["git", "--no-pager", "-C", str(repo), *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        env=env,
    ) as process:
        timer = threading.Timer(3, process.kill)
        timer.start()
        try:
            assert process.stdout is not None
            data = process.stdout.read(limit + 1)
            if len(data) > limit:
                process.kill()
            code = process.wait()
        finally:
            timer.cancel()
    if len(data) > limit:
        return data[:limit].decode(errors="replace"), True
    if code:
        raise ValueError("Historical git objects unavailable or git timed out")
    return data.decode(errors="replace"), False


def _code(conn, left, right, enabled, limit):
    result = {
        "status": "disabled",
        "left_flags": left["version_flags"],
        "right_flags": right["version_flags"],
    }
    if not enabled:
        return result
    if left["version_flags"] or right["version_flags"]:
        return {**result, "status": "untrusted_version"}
    row = conn.execute("SELECT payload FROM vis_project_info WHERE id=1").fetchone()
    allowed = _json(row[0]).get("repo") if row else None
    if not allowed:
        return {**result, "status": "repo_not_allowed"}
    repo = Path(allowed).resolve()
    sources = [r["provenance"] for r in (left, right)]
    if any(not p.get("repo") or Path(p["repo"]).resolve() != repo for p in sources):
        return {**result, "status": "repo_not_allowed"}
    try:
        root, _ = _git(repo, ["rev-parse", "--show-toplevel"], 4096)
        if Path(root.strip()).resolve() != repo:
            return {**result, "status": "repo_not_allowed"}
        commits = [p["commit"] for p in sources]
        for commit in commits:
            kind, _ = _git(repo, ["cat-file", "-t", commit], 100)
            if kind.strip() != "commit":
                raise ValueError("Not a commit")
        diff, truncated = _git(
            repo,
            [
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--no-color",
                "--src-prefix=a/",
                "--dst-prefix=b/",
                *commits,
                "--",
            ],
            limit,
        )
        return {
            **result,
            "status": "available",
            "commits": commits,
            "diff": diff,
            "truncated": truncated,
            "historical_only": True,
        }
    except (OSError, ValueError):
        return {**result, "status": "history_unavailable"}


def compare_runs(
    project: str,
    left_run_id: str,
    right_run_id: str,
    *,
    metric_keys: list[str],
    x_axis: str = "step",
    max_points: int = 1000,
    x_range: tuple[float, float] | list[float] | None = None,
    include_code: bool = False,
    max_diff_bytes: int = 65536,
) -> dict:
    """Compare config, definitions, raw metrics and optionally authorized historical code.

    Deltas are right-left. Unknown/different definitions suppress metric deltas.
    Exact statistics are computed over all common x before endpoint+minmax sampling.
    """
    _validate(metric_keys, x_axis, max_points, x_range)
    if not 1 <= max_diff_bytes <= 262144:
        raise ValueError("max_diff_bytes must be 1..262144")
    with _snapshot(project) as conn:
        left, right = (_run(conn, rid) for rid in (left_run_id, right_run_id))
        config = [
            {
                "key": k,
                "left_present": k in left["config"],
                "right_present": k in right["config"],
                "left": left["config"].get(k),
                "right": right["config"].get(k),
            }
            for k in sorted(left["config"].keys() | right["config"].keys())
            if k not in left["config"]
            or k not in right["config"]
            or dumps(left["config"][k]) != dumps(right["config"][k])
        ]
        metrics = []
        for key in metric_keys:
            ld, rd = _definition(left, key), _definition(right, key)
            status = (
                "different"
                if ld != rd
                else ("unknown" if ld["status"] == "unknown" else "same")
            )
            lp, lc = _points(conn, left_run_id, key, x_axis, ld)
            rp, rc = _points(conn, right_run_id, key, x_axis, rd)
            item = {
                "metric_key": key,
                "definition_status": status,
                "left_definition": ld,
                "right_definition": rd,
                "left": {**_stats([p[1] for p in lp]), **lc},
                "right": {**_stats([p[1] for p in rp]), **rc},
                "delta_points": [],
            }
            lv, rv = left["summary"].get(key), right["summary"].get(key)
            item["stored_summary"] = {
                "left_present": key in left["summary"],
                "right_present": key in right["summary"],
                "left": lv,
                "right": rv,
                "delta": rv - lv
                if status == "same" and _number(lv) and _number(rv)
                else None,
            }
            if status == "same":
                lm, rm = _unique(lp), _unique(rp)
                common_all = sorted(lm.keys() & rm.keys())
                common = (
                    [x for x in common_all if x_range[0] <= x <= x_range[1]]
                    if x_range is not None
                    else common_all
                )
                full_deltas = [
                    {"x": x, "left": lm[x], "right": rm[x], "delta": rm[x] - lm[x]}
                    for x in common
                ]
                sampled = _sample_minmax_dicts(full_deltas, max_points, "delta")
                is_downsampled = len(full_deltas) > max_points
                item.update(
                    common_x_count=len(full_deltas),
                    total_common_x_count=len(common_all),
                    x_bounds=[common[0], common[-1]] if common else None,
                    downsampled=is_downsampled,
                    truncated=is_downsampled,
                    delta_summary=_stats([pt["delta"] for pt in full_deltas]),
                    final_common=full_deltas[-1] if full_deltas else None,
                    delta_points=sampled,
                )
            metrics.append(item)
        code = _code(conn, left, right, include_code, max_diff_bytes)
        return _bounded(
            {
                "left": left,
                "right": right,
                "config_diff": config,
                "metrics": metrics,
                "code": code,
                "x_axis": x_axis,
                "alignment": "exact_common_x_no_interpolation",
                "limits": _limits(max_points),
            }
        )


def _limits(max_points):
    return {
        "max_raw_rows_per_run_metric": MAX_ROWS,
        "max_output_bytes": MAX_OUTPUT_BYTES,
        "replicate_config_ignored_keys": ["_Created"],
        "max_points": max_points,
        "std": "sample_ddof_1; null for n<2",
        "missing": "no imputation; exact common finite x only",
        "interpretation": "descriptive only; not confidence intervals, causal effects or significance tests",
    }


def _config_value(config, key):
    # Exact top-level key wins, otherwise a dotted nested path. Missing != null.
    if key in config:
        return True, config[key]
    value = config
    for part in key.split("."):
        if not isinstance(value, dict) or part not in value:
            return False, None
        value = value[part]
    return True, value


def _suggest_replicate_keys(runs: list[dict]) -> list[str]:
    if len(runs) < 2:
        return []
    common_keys = set(runs[0]["config"].keys())
    for run in runs[1:]:
        common_keys &= set(run["config"].keys())
    candidates: list[str] = []
    for key in sorted(common_keys):
        if key.startswith("_"):
            continue
        vals = [run["config"].get(key) for run in runs]
        if all(
            isinstance(v, (str, int, float))
            and not isinstance(v, bool)
            and (not isinstance(v, (int, float)) or _number(v))
            for v in vals
        ) and len(set(vals)) == len(runs):
            candidates.append(key)
    return candidates[:5]


def aggregate_group(
    project: str,
    group_id: str,
    *,
    metric_keys: list[str],
    x_axis: str = "step",
    max_points: int = 1000,
    x_range: tuple[float, float] | list[float] | None = None,
    partial_metrics: bool = False,
    replicate_key: str | None = None,
) -> dict:
    """Aggregate one run per distinct config[replicate_key]; never producers as seeds.

    Reject missing/duplicate seeds, config conflicts outside the replicate key,
    unknown/different metric definitions and repeated x within a run. Summary values
    are separately labelled stored summaries, never conflated with raw-point means.
    """
    _validate(metric_keys, x_axis, max_points, x_range)
    with _snapshot(project) as conn:
        group = conn.execute(
            "SELECT * FROM vis_groups WHERE id=?", (group_id,)
        ).fetchone()
        if group is None:
            raise FileNotFoundError(f"Group not found: {group_id}")
        ids = [
            r[0]
            for r in conn.execute(
                "SELECT run_id FROM vis_group_runs WHERE group_id=? ORDER BY run_id",
                (group_id,),
            )
        ]
        if not 1 <= len(ids) <= 200:
            raise ValueError("Group must contain 1..200 runs")
        runs = [_run(conn, rid) for rid in ids]
        effective_key = replicate_key or group["replicate_key"]
        if not effective_key:
            suggestions = _suggest_replicate_keys(runs)
            hint = (
                f" Candidate config keys with distinct values: {', '.join(suggestions)}."
                if suggestions
                else ""
            )
            raise ValueError(
                f"Group '{group['name']}' requires an explicit replicate_key. "
                f"Pass --replicate-key <key> or run `vis group update {project} --id {group_id} --replicate-key <key>`.{hint}"
            )
        replicate_key = effective_key
        seeds, configs = {}, []
        for run in runs:
            present, seed = _config_value(run["config"], replicate_key)
            if (
                not present
                or seed is None
                or isinstance(seed, bool)
                or not isinstance(seed, (str, int, float))
                or (isinstance(seed, (int, float)) and not _number(seed))
            ):
                raise ValueError(f"Missing/invalid replicate value: {run['id']}")
            for producer_config in run["producer_configs"]:
                producer_present, producer_seed = _config_value(
                    producer_config, replicate_key
                )
                if producer_present and producer_seed != seed:
                    raise ValueError(
                        f"Producer replicate definition conflict: {run['id']}"
                    )
            # Numeric equality intentionally treats 1 and 1.0 as the same seed.
            if seed in seeds:
                raise ValueError(f"Duplicate replicate value: {seed!r}")
            seeds[seed] = run["id"]
            cfg = json.loads(dumps(run["config"]))
            # SDK-generated creation time is not a training parameter.
            cfg.pop("_Created", None)
            if replicate_key in cfg:
                del cfg[replicate_key]
            else:
                target = cfg
                parts = replicate_key.split(".")
                for part in parts[:-1]:
                    target = target[part]
                del target[parts[-1]]
            configs.append(dumps(cfg))
        if len(set(configs)) != 1:
            raise ValueError(
                "Replicate definition conflict: non-replicate config differs"
            )
        metrics = []
        skipped_metrics = []
        for key in metric_keys:
            try:
                definitions = [_definition(run, key) for run in runs]
                if (
                    any(d["status"] != "known" for d in definitions)
                    or len({dumps(d) for d in definitions}) != 1
                ):
                    raise ValueError(f"Unknown/different metric definitions: {key}")
                maps, coverage = [], []
                for run, definition in zip(runs, definitions):
                    points, counts = _points(conn, run["id"], key, x_axis, definition)
                    mapping = _unique(points)
                    maps.append(mapping)
                    coverage.append(
                        {"run_id": run["id"], **counts, "finite_points": len(mapping)}
                    )
                common_all = sorted(set.intersection(*(set(m) for m in maps)))
                common = (
                    [x for x in common_all if x_range[0] <= x <= x_range[1]]
                    if x_range is not None
                    else common_all
                )
                full_points = [{"x": x, **_stats([m[x] for m in maps])} for x in common]
                sampled_points = _sample_seed_band(full_points, max_points)
                is_downsampled = len(full_points) > max_points
                summaries = [r["summary"].get(key) for r in runs]
                metrics.append(
                    {
                        "metric_key": key,
                        "definition": definitions[0],
                        "common_x_count": len(full_points),
                        "total_common_x_count": len(common_all),
                        "x_bounds": [common[0], common[-1]] if common else None,
                        "downsampled": is_downsampled,
                        "truncated": is_downsampled,
                        "mean_summary": _stats(
                            [pt["mean"] for pt in full_points if pt["mean"] is not None]
                        ),
                        "final_common": full_points[-1] if full_points else None,
                        "peak_std": max(
                            (pt for pt in full_points if pt["std"] is not None),
                            key=lambda pt: pt["std"],
                            default=None,
                        ),
                        "sampling": {
                            "method": "adaptive_band_v1",
                            "original_count": len(full_points),
                            "returned_count": len(sampled_points),
                            "budget": max_points,
                            "downsampled": is_downsampled,
                        },
                        "points": sampled_points,
                        "coverage": [
                            {**c, "excluded_noncommon_x": len(m) - len(common_all)}
                            for c, m in zip(coverage, maps)
                        ],
                        "stored_summary": {
                            **_stats([v for v in summaries if _number(v)]),
                            "missing_or_nonnumeric": sum(
                                not _number(v) for v in summaries
                            ),
                            "semantics": "one stored summary per run; reducer defined by metric definition",
                        },
                    }
                )
            except ValueError as exc:
                if not partial_metrics:
                    raise
                skipped_metrics.append({"metric_key": key, "reason": str(exc)})
        payload = {
            "group_id": group_id,
            "replicate_key": replicate_key,
            "replicates": [
                {"value": seed, "run_id": rid} for seed, rid in seeds.items()
            ],
            "runs": runs,
            "metrics": metrics,
            "x_axis": x_axis,
            "alignment": "exact_common_x_no_interpolation",
            "limits": _limits(max_points),
            "warnings": ["Single replicate: sample std unavailable"]
            if len(runs) == 1
            else [],
        }
        if partial_metrics:
            payload["skipped_metrics"] = skipped_metrics
        return _bounded(payload)
