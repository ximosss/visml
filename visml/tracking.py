"""Read/query services over Trackio's factual tables, not a second logger."""

from __future__ import annotations

import json
import math
import os
import re
import threading
import time
from collections import OrderedDict
from datetime import datetime
from typing import Any

import orjson

from visml.storage import db, digest, dumps, project_path, uid

_RUN_BUNDLE_CACHE_MAX = 128
_RUN_BUNDLE_CACHE: OrderedDict[tuple[Any, ...], dict[str, Any]] = OrderedDict()
_RUN_BUNDLE_LOCK = threading.Lock()


def _bundle_cache_get(key: tuple[Any, ...]) -> dict[str, Any] | None:
    with _RUN_BUNDLE_LOCK:
        hit = _RUN_BUNDLE_CACHE.get(key)
        if hit is not None:
            _RUN_BUNDLE_CACHE.move_to_end(key)
        return hit


def _bundle_cache_put(key: tuple[Any, ...], value: dict[str, Any]) -> None:
    with _RUN_BUNDLE_LOCK:
        _RUN_BUNDLE_CACHE[key] = value
        _RUN_BUNDLE_CACHE.move_to_end(key)
        while len(_RUN_BUNDLE_CACHE) > _RUN_BUNDLE_CACHE_MAX:
            _RUN_BUNDLE_CACHE.popitem(last=False)


def clean(value):
    if isinstance(value, float) and not math.isfinite(value):
        return {"nonfinite": str(value)}
    if isinstance(value, dict):
        return {str(k): clean(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [clean(v) for v in value]
    return value


def create_project(project: str, **info):
    from trackio.sqlite_storage import SQLiteStorage

    project_path(project, must_exist=False)
    if project.startswith(("vis-", "registry-")):
        raise ValueError("Reserved project prefix")
    SQLiteStorage.init_db(project)
    return update_project(project, info)


def project_info(project):
    with db(project) as conn:
        row = conn.execute("SELECT payload FROM vis_project_info WHERE id=1").fetchone()
    return {"id": project, **(json.loads(row[0]) if row else {})}


def update_project(project, patch):
    allowed = {"name", "brief", "repo", "primary_metric", "target", "baseline_run"}
    if set(patch) - allowed:
        raise ValueError(f"Unknown project fields: {sorted(set(patch) - allowed)}")
    with db(project) as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT payload FROM vis_project_info WHERE id=1").fetchone()
        value = {**(json.loads(row[0]) if row else {}), **patch}
        conn.execute(
            "INSERT INTO vis_project_info VALUES(1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
            (dumps(value),),
        )
    return {"id": project, **value}


def open_project(project):
    """Explicit navigation receipt; reads alone do not reorder the homepage."""
    info = project_info(project)
    with db(project) as conn:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS vis_project_access(id INTEGER PRIMARY KEY CHECK(id=1),opened_at REAL NOT NULL)"
        )
        opened_at = time.time()
        conn.execute(
            "INSERT INTO vis_project_access VALUES(1,?) ON CONFLICT(id) DO UPDATE SET opened_at=excluded.opened_at",
            (opened_at,),
        )
    return {**info, "last_opened_at": opened_at}


def projects():
    from trackio.sqlite_storage import SQLiteStorage

    result = []
    for project in SQLiteStorage.get_projects():
        if not re.fullmatch(
            r"[A-Za-z0-9][A-Za-z0-9_-]{0,119}", project
        ) or project.startswith(("registry-", "vis-")):
            continue
        info = project_info(project)
        with db(project) as conn:
            exists = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE name='vis_project_access'"
            ).fetchone()
            row = (
                conn.execute(
                    "SELECT opened_at FROM vis_project_access WHERE id=1"
                ).fetchone()
                if exists
                else None
            )
        result.append({**info, "last_opened_at": row[0] if row else None})
    return sorted(result, key=lambda item: (-(item["last_opened_at"] or 0), item["id"]))


def runs(project):
    records_to_cache: tuple[str, dict[str, dict[str, Any]]] | None = None
    with db(project) as conn:
        conn.execute("BEGIN")
        configs = {r["run_id"]: dict(r) for r in conn.execute("SELECT * FROM configs")}
        revisions = dict(
            conn.execute(
                "SELECT run_id,revision FROM vis_data_revisions ORDER BY run_id"
            )
        )
        watermark = digest(list(revisions.items()))
        cached_agg = conn.execute(
            "SELECT payload FROM vis_query_cache WHERE kind='runs_agg' AND watermark=?",
            (watermark,),
        ).fetchone()
        if cached_agg:
            records = orjson.loads(cached_agg[0])
        else:
            # Split into two covering-index scans (idx_metrics_run_step + idx_metrics_run_record)
            # so SQLite never full-scans gigabytes of inline `metrics` JSON text.
            records = {
                r["run_id"]: {
                    "run_id": r["run_id"],
                    "n": r["n"],
                    "last_step": r["last_step"],
                    "min_id": r["min_id"],
                    "max_id": r["max_id"],
                }
                for r in conn.execute(
                    "SELECT run_id,COUNT(*) n,MAX(step) last_step,MIN(id) min_id,MAX(id) max_id "
                    "FROM metrics GROUP BY run_id"
                )
            }
            for r in conn.execute(
                "SELECT run_id,MAX(run_name) run_name,MAX(timestamp) last_timestamp FROM metrics GROUP BY run_id"
            ):
                entry = records.setdefault(r["run_id"], {"run_id": r["run_id"], "n": 0})
                entry["run_name"] = r["run_name"]
                entry["last_timestamp"] = r["last_timestamp"]
            records_to_cache = (watermark, records)
        states = {
            r["run_id"]: dict(r) for r in conn.execute("SELECT * FROM vis_run_state")
        }
        memberships: dict[str, list[str]] = {}
        for row in conn.execute("SELECT run_id,group_id FROM vis_group_runs"):
            memberships.setdefault(row[0], []).append(row[1])
        from visml.shared import describe

        shared = {
            rid: describe(conn, rid, full=False)
            for rid, state in states.items()
            if state["source"] == "sdk-shared"
        }
        latest: dict[str, dict[str, Any]] = {}
        # Walk ordered source rows once. Sparse keys retain their latest observation.
        for rid in records.keys() - states.keys():
            for row in conn.execute(
                "SELECT metrics FROM metrics WHERE run_id=? ORDER BY id", (rid,)
            ):
                latest.setdefault(rid, {}).update(orjson.loads(row[0]))
    if records_to_cache is not None:
        with db(project) as conn:
            conn.execute(
                "INSERT INTO vis_query_cache VALUES('runs_agg',?,?) "
                "ON CONFLICT(kind) DO UPDATE SET watermark=excluded.watermark,payload=excluded.payload",
                (records_to_cache[0], dumps(records_to_cache[1])),
            )
    result = []
    for rid in sorted(configs.keys() | records.keys() | states.keys()):
        raw = records.get(rid, {})
        cfg = configs.get(rid, {})
        state = states.get(rid, {})
        summary = {
            **latest.get(rid, {}),
            **orjson.loads(state.get("summary", "{}")),
        }
        if state.get("source") == "sdk-shared":
            from visml.shared import summary_values

            summary = summary_values(summary)
        result.append(
            {
                "id": rid,
                "name": cfg.get("run_name", raw.get("run_name", rid)),
                "config": orjson.loads(cfg.get("config", "{}")),
                "status": "stale"
                if state.get("status") == "running"
                and shared.get(rid)
                and not shared[rid]["active_count"]
                and not shared[rid]["finish_requested"]
                else state.get("status", "unknown"),
                "shared": shared.get(rid),
                "exit_code": state.get("exit_code"),
                "last_step": raw.get("last_step"),
                "last_timestamp": raw.get("last_timestamp"),
                "row_count": raw.get("n", 0),
                "revision": revisions.get(rid, 0),
                "summary": clean(summary),
                "tags": orjson.loads(state.get("tags", "[]")),
                "notes": state.get("notes", ""),
                "groups": memberships.get(rid, []),
                "source": state.get("source", "trackio"),
                "provenance": orjson.loads(state.get("provenance", "{}")),
            }
        )
    return result


def run_detail(project, rid):
    row = next((r for r in runs(project) if r["id"] == rid), None)
    if row is None:
        raise FileNotFoundError(f"Run not found: {rid}")
    with db(project) as conn:
        row["origins"] = [
            dict(r)
            for r in conn.execute(
                "SELECT metric_key,file,line FROM vis_metric_origins WHERE run_id=?",
                (rid,),
            )
        ]
        if row["source"] == "sdk-shared":
            from visml.shared import describe

            row["shared"] = describe(conn, rid)
        row["attempts"] = [
            {
                "id": r["id"],
                "started_at": r["started_at"],
                "provenance": json.loads(r["provenance"]),
            }
            for r in conn.execute(
                "SELECT * FROM vis_run_attempts WHERE run_id=? ORDER BY id", (rid,)
            )
        ]
    return row


def field(row, path):
    if path.startswith("config."):
        value = row["config"]
        path = path[7:]
    elif path.startswith("summary."):
        value = row["summary"]
        path = path[8:]
    else:
        return row.get(path)
    # Configs imported from training often have filename keys such as orchestrator.json.
    # Prefer exact keys, then the longest dotted prefix at each level.
    while isinstance(value, dict):
        if path in value:
            return value[path]
        matches = [
            key for key in value if isinstance(key, str) and path.startswith(key + ".")
        ]
        if not matches:
            return None
        key = max(matches, key=len)
        value, path = value[key], path[len(key) + 1 :]
    return None


def query_runs(
    project,
    filters=None,
    sort_by="name",
    descending=False,
    offset=0,
    limit=50,
    group_id=None,
    group_by=None,
):
    if not 1 <= limit <= 500 or offset < 0:
        raise ValueError("limit must be 1..500 and offset nonnegative")
    result = runs(project)
    if group_id:
        result = [r for r in result if group_id in r["groups"]]
    for f in filters or []:
        key, op, want = f["field"], f["op"], f.get("value")
        if op not in ("eq", "ne", "gt", "gte", "lt", "lte", "in", "contains", "exists"):
            raise ValueError(f"Unsupported filter: {op}")

        def match(r):
            got = field(r, key)
            if op == "exists":
                return (got is not None) == bool(want)
            if op == "eq":
                return got == want
            if op == "ne":
                return got != want
            if op == "in":
                return got in want
            if op == "contains":
                return got is not None and want in got
            if (
                got is None
                or type(got) is not type(want)
                and not (
                    isinstance(got, (int, float)) and isinstance(want, (int, float))
                )
            ):
                return False
            return {
                "gt": lambda: got > want,
                "gte": lambda: got >= want,
                "lt": lambda: got < want,
                "lte": lambda: got <= want,
            }[op]()

        result = [r for r in result if match(r)]
    nonnull = [r for r in result if field(r, sort_by) is not None]
    nonnull.sort(
        key=lambda r: (
            (0, field(r, sort_by))
            if isinstance(field(r, sort_by), (int, float))
            else (1, str(field(r, sort_by)))
        ),
        reverse=descending,
    )
    result = nonnull + [r for r in result if field(r, sort_by) is None]
    page = result[offset : offset + limit]
    return {
        "total": len(result),
        "items": page,
        "groups": {
            str(field(r, group_by)): [
                x["id"] for x in result if field(x, group_by) == field(r, group_by)
            ]
            for r in result
        }
        if group_by
        else None,
    }


def _group_source(row: dict[str, Any]) -> str:
    meta = row.get("meta")
    if isinstance(meta, dict) and meta.get("source") in ("recorded", "manual"):
        return str(meta["source"])
    expected_recorded_id = "group-" + digest(row["name"])[:16]
    return "recorded" if row["id"] == expected_recorded_id else "manual"


def _run_exists(conn, rid: str) -> bool:
    return (
        conn.execute("SELECT 1 FROM configs WHERE run_id=? LIMIT 1", (rid,)).fetchone()
        is not None
        or conn.execute(
            "SELECT 1 FROM vis_run_state WHERE run_id=? LIMIT 1", (rid,)
        ).fetchone()
        is not None
        or conn.execute(
            "SELECT 1 FROM metrics WHERE run_id=? LIMIT 1", (rid,)
        ).fetchone()
        is not None
    )


def groups(project):
    with db(project) as conn:
        result = [
            dict(r)
            for r in conn.execute("SELECT * FROM vis_groups ORDER BY created_at")
        ]
        members_by_group: dict[str, list[str]] = {}
        for gid, rid in conn.execute(
            "SELECT group_id,run_id FROM vis_group_runs ORDER BY group_id,run_id"
        ):
            members_by_group.setdefault(gid, []).append(rid)
        for row in result:
            row["runs"] = members_by_group.get(row["id"], [])
            row["meta"] = json.loads(row["meta"])
            row["source"] = _group_source(row)
    return result


def save_group(
    project,
    name,
    id=None,
    objective_metric=None,
    goal=None,
    replicate_key=None,
    meta=None,
):
    if goal not in (None, "min", "max") or not name:
        raise ValueError("Group needs a name and goal min/max/null")
    gid = id or uid("group")
    with db(project) as conn:
        existing = conn.execute(
            "SELECT meta,name FROM vis_groups WHERE id=?", (gid,)
        ).fetchone()
        merged_meta = dict(meta or {})
        if "source" not in merged_meta:
            if existing:
                prev_meta = json.loads(existing["meta"])
                merged_meta["source"] = _group_source(
                    {"id": gid, "name": existing["name"], "meta": prev_meta}
                )
            else:
                merged_meta["source"] = "manual"
        conn.execute(
            "INSERT INTO vis_groups VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,objective_metric=excluded.objective_metric,goal=excluded.goal,replicate_key=excluded.replicate_key,meta=excluded.meta",
            (
                gid,
                name,
                objective_metric,
                goal,
                replicate_key,
                dumps(merged_meta),
                time.time(),
            ),
        )
    return next(g for g in groups(project) if g["id"] == gid)


def delete_group(project, gid):
    with db(project) as conn:
        cur = conn.execute("DELETE FROM vis_groups WHERE id=?", (gid,))
        if cur.rowcount == 0:
            raise FileNotFoundError("Group not found")
    return {"id": gid, "deleted": True}


def group_member(project, gid, rid, add=True):
    with db(project) as conn:
        if not _run_exists(conn, rid):
            raise FileNotFoundError(f"Run not found: {rid}")
        if not conn.execute("SELECT 1 FROM vis_groups WHERE id=?", (gid,)).fetchone():
            raise FileNotFoundError("Group not found")
        if add:
            conn.execute("INSERT OR IGNORE INTO vis_group_runs VALUES(?,?)", (gid, rid))
        else:
            conn.execute(
                "DELETE FROM vis_group_runs WHERE group_id=? AND run_id=?", (gid, rid)
            )
    return {"group_id": gid, "run_id": rid, "member": add}


def update_group_runs(project, gid, add=None, remove=None):
    add_ids = list(dict.fromkeys(add or []))
    remove_ids = list(dict.fromkeys(remove or []))
    with db(project) as conn:
        conn.execute("BEGIN IMMEDIATE")
        if not conn.execute("SELECT 1 FROM vis_groups WHERE id=?", (gid,)).fetchone():
            raise FileNotFoundError("Group not found")
        for rid in add_ids:
            if not _run_exists(conn, rid):
                raise FileNotFoundError(f"Run not found: {rid}")
            conn.execute("INSERT OR IGNORE INTO vis_group_runs VALUES(?,?)", (gid, rid))
        for rid in remove_ids:
            conn.execute(
                "DELETE FROM vis_group_runs WHERE group_id=? AND run_id=?", (gid, rid)
            )
    return next(g for g in groups(project) if g["id"] == gid)


def catalog(project):
    entries: dict[str, dict[str, Any]] = {}
    with db(project) as conn:
        conn.execute("BEGIN")
        watermark = digest(
            [
                (r[0], r[1])
                for r in conn.execute(
                    "SELECT run_id,revision FROM vis_data_revisions ORDER BY run_id"
                )
            ]
        )
        cached = conn.execute(
            "SELECT payload FROM vis_query_cache WHERE kind='catalog' AND watermark=?",
            (watermark,),
        ).fetchone()
        if cached:
            return orjson.loads(cached[0])
        for row in conn.execute("SELECT run_id,metrics FROM metrics ORDER BY id"):
            rid = row[0]
            for key, value in orjson.loads(row[1]).items():
                info = entries.get(key)
                if info is None:
                    info = {
                        "key": key,
                        "section": key.split("/")[0],
                        "runs": set(),
                        "count": 0,
                        "has_numeric": False,
                        "has_non_numeric": False,
                    }
                    entries[key] = info
                info["runs"].add(rid)
                info["count"] += 1
                if value is None:
                    continue
                if (
                    isinstance(value, (int, float)) and not isinstance(value, bool)
                ) or (
                    isinstance(value, str) and value in ("NaN", "Infinity", "-Infinity")
                ):
                    info["has_numeric"] = True
                else:
                    info["has_non_numeric"] = True
        result = [
            {
                "key": v["key"],
                "section": v["section"],
                "runs": sorted(v["runs"]),
                "count": v["count"],
                "numeric": v["has_numeric"] and not v["has_non_numeric"],
            }
            for _, v in sorted(entries.items())
        ]
    # Cache is derived and tagged with its read watermark; concurrent SDK writes make it a miss.
    with db(project) as conn:
        conn.execute(
            "INSERT INTO vis_query_cache VALUES('catalog',?,?) ON CONFLICT(kind) DO UPDATE SET watermark=excluded.watermark,payload=excluded.payload",
            (watermark, dumps(result)),
        )
    return result


def _empty_series(rid: str, key: str, rev: int) -> dict[str, Any]:
    return {
        "run_id": rid,
        "metric_key": key,
        "revision": rev,
        "points": [],
        "original_count": 0,
        "downsampled": False,
        "algorithm": "none",
        "next_cursor": None,
        "statistics": {"count": 0, "min": None, "max": None, "mean": None},
    }


def _finalize_series_tuples(
    rid: str,
    key: str,
    rev: int,
    source: list[tuple[Any, ...]],
    *,
    range_lo: float | None,
    range_hi: float | None,
    max_points: int,
    smooth: float,
    after: int,
    raw: bool,
) -> dict[str, Any]:
    # Bias-corrected EMA over all prior raw observations; never smooth sparse downsampled data.
    # Compute exact statistics and select/downsample over compact tuples before materializing dicts.
    selected: list[tuple[Any, ...]] = []
    last, n = 0.0, 0
    stat_count = 0
    stat_min: float | None = None
    stat_max: float | None = None
    stat_sum = 0.0
    for x, y, step, rec_id, ts, nonfinite, prod in source:
        in_range = range_lo is None or range_hi is None or (range_lo <= x <= range_hi)
        y_is_finite = isinstance(y, (int, float)) and math.isfinite(y)
        if y_is_finite and in_range:
            stat_count += 1
            stat_sum += y
            if stat_min is None or y < stat_min:
                stat_min = y
            if stat_max is None or y > stat_max:
                stat_max = y
        raw_y = None
        out_y = y
        if smooth and y_is_finite:
            n += 1
            last = last * smooth + (1 - smooth) * y
            raw_y = y
            out_y = last / (1 - smooth**n)
        if in_range and (not raw or rec_id > after):
            selected.append((x, out_y, step, rec_id, ts, nonfinite, prod, raw_y))
    total = len(selected)
    if raw:
        shown_tuples = selected[:max_points]
        cursor = shown_tuples[-1][3] if len(shown_tuples) < total else None
    else:
        shown_tuples = _minmax_sample_tuples(selected, max_points)
        cursor = None
    shown = []
    for x, y, step, rec_id, ts, nonfinite, prod, raw_y in shown_tuples:
        point: dict[str, Any] = {
            "x": x,
            "y": y,
            "step": step,
            "record_id": rec_id,
            "timestamp": ts,
        }
        if nonfinite:
            point["nonfinite"] = nonfinite
        if prod:
            point["producer_id"] = prod
        if raw_y is not None:
            point["raw_y"] = raw_y
        shown.append(point)
    return {
        "run_id": rid,
        "metric_key": key,
        "revision": rev,
        "points": clean(shown),
        "original_count": total,
        "downsampled": not raw and len(shown) < total,
        "algorithm": "minmax" if not raw and len(shown) < total else "none",
        "next_cursor": cursor,
        "statistics": {
            "count": stat_count,
            "min": stat_min,
            "max": stat_max,
            "mean": stat_sum / stat_count if stat_count else None,
        },
    }


def _scan_run_rows_sql(
    bounds: dict[str, Any] | None,
) -> tuple[str, tuple[Any, ...], bool]:
    """Choose a zero-temp-B-tree scan plan for a single run's metrics rows.

    When the run's primary-key span is reasonably dense (<= 4x row count), a clustered
    PK range scan (`WHERE id BETWEEN ? AND ? AND run_id=? ORDER BY id`) avoids secondary
    index random I/O and returns rows already ordered by `id`. Otherwise, scanning via
    `idx_metrics_run_step` (`ORDER BY step`) avoids SQLite's disk-spilling temp B-tree;
    callers check `rec_id` monotonicity in O(1) and sort only if out of order.
    """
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
                "SELECT id,step,timestamp,metrics FROM metrics "
                "WHERE id BETWEEN ? AND ? AND run_id=? ORDER BY id",
                (min_id, max_id),
                True,
            )
    return (
        "SELECT id,step,timestamp,metrics FROM metrics WHERE run_id=? ORDER BY step",
        (),
        False,
    )


def _extract_run_bundle(
    conn,
    rid: str,
    rev: int,
    *,
    x_axis: str,
    max_points: int,
    smooth: float,
    run_defs: dict[str, Any],
    bounds: dict[str, Any] | None,
) -> dict[str, dict[str, Any]]:
    """Single-pass extraction and downsampling of every numeric metric for one run."""
    from visml.sdk import compile_definitions, resolve_compiled_definition

    compiled = compile_definitions(run_defs) if x_axis == "defined" else None
    resolved_axes: dict[str, str | None] = {}
    buckets: dict[str, list[tuple[Any, ...]]] = {}

    sql, prefix_args, id_ordered = _scan_run_rows_sql(bounds)
    last_id = -1
    need_sort = False

    for rec_id, rec_step, rec_ts, raw_metrics in conn.execute(sql, (*prefix_args, rid)):
        if not id_ordered:
            if rec_id < last_id:
                need_sort = True
            last_id = rec_id
        values = orjson.loads(raw_metrics)
        if not isinstance(values, dict):
            continue

        parsed_ts: float | None = None
        if x_axis == "timestamp":
            raw_ts = values.get("_timestamp")
            if (
                isinstance(raw_ts, (int, float))
                and not isinstance(raw_ts, bool)
                and math.isfinite(raw_ts)
            ):
                parsed_ts = raw_ts
            else:
                try:
                    parsed_ts = datetime.fromisoformat(rec_ts).timestamp()
                except (TypeError, ValueError):
                    parsed_ts = None

        for key, value in values.items():
            nonfinite = (
                value
                if isinstance(value, str) and value in ("NaN", "Infinity", "-Infinity")
                else None
            )
            if nonfinite is not None:
                val: Any = None
            elif value is None:
                val = None
            elif isinstance(value, bool) or not isinstance(value, (int, float)):
                continue
            else:
                val = value

            if x_axis == "step":
                x: Any = rec_step
            elif x_axis == "record":
                x = rec_id
            elif x_axis == "timestamp":
                x = parsed_ts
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
                if x is None:
                    continue

            if (
                not isinstance(x, (int, float))
                or isinstance(x, bool)
                or not math.isfinite(x)
            ):
                continue

            bucket = buckets.get(key)
            if bucket is None:
                buckets[key] = [(x, val, rec_step, rec_id, rec_ts, nonfinite, None)]
            else:
                bucket.append((x, val, rec_step, rec_id, rec_ts, nonfinite, None))

    bundle: dict[str, dict[str, Any]] = {}
    for key, source in buckets.items():
        if need_sort:
            source.sort(key=lambda t: t[3])
        bundle[key] = _finalize_series_tuples(
            rid,
            key,
            rev,
            source,
            range_lo=None,
            range_hi=None,
            max_points=max_points,
            smooth=smooth,
            after=0,
            raw=False,
        )
    return bundle


def metric_query(
    project,
    run_ids,
    metric_keys,
    x_axis="step",
    range=None,
    max_points=1000,
    smooth=0.0,
    after=0,
    raw=False,
    producer_ids=None,
):
    if not run_ids or len(run_ids) > 200 or not metric_keys or len(metric_keys) > 200:
        raise ValueError("Require 1..200 runs and 1..200 metrics")
    if not 2 <= max_points <= 10000 or not 0 <= smooth < 1 or after < 0:
        raise ValueError("max_points: 2..10000; smooth: [0,1); cursor nonnegative")
    if len(run_ids) * len(metric_keys) * max_points > 200000:
        raise ValueError(
            "Query exceeds 200000 returned point budget; split runs/metrics or reduce max_points"
        )
    if x_axis not in ("step", "timestamp", "record", "defined"):
        raise ValueError("x_axis must be step, timestamp, record or defined")
    if range and (len(range) != 2 or range[0] > range[1]):
        raise ValueError("Invalid range")
    if producer_ids is not None and not 1 <= len(producer_ids) <= 200:
        raise ValueError("Require 1..200 producer IDs when filtering")
    producer_ids = sorted(set(producer_ids)) if producer_ids is not None else None
    definitions: dict[str, Any] = {}
    db_file = project_path(project)
    try:
        db_ino = os.stat(db_file).st_ino
    except OSError:
        db_ino = 0
    db_identity = (str(db_file), db_ino)

    bundles_to_persist: list[tuple[str, str, dict[str, Any]]] = []
    use_per_run_bundle = (
        range is None and not raw and producer_ids is None and after == 0
    )
    params_hash = (
        digest(["bundle-v1", x_axis, max_points, smooth]) if use_per_run_bundle else ""
    )

    with db(project) as conn:
        conn.execute(
            "BEGIN"
        )  # One consistent read watermark for revisions AND all points.
        revisions = dict(
            conn.execute(
                "SELECT run_id,revision FROM vis_data_revisions ORDER BY run_id"
            )
        )
        run_placeholders = ",".join("?" for _ in run_ids)
        if x_axis == "defined":
            for state in conn.execute(
                f"SELECT run_id,metric_defs FROM vis_run_state WHERE run_id IN ({run_placeholders})",
                run_ids,
            ):
                definitions[state[0]] = orjson.loads(state[1])
        known = {
            r[0]
            for r in conn.execute(
                f"SELECT run_id FROM configs WHERE run_id IN ({run_placeholders})",
                run_ids,
            )
        }
        for rid in set(run_ids) - known:
            if conn.execute(
                "SELECT 1 FROM metrics WHERE run_id=? LIMIT 1", (rid,)
            ).fetchone():
                known.add(rid)
        if set(run_ids) - known:
            raise FileNotFoundError(f"Unknown runs: {sorted(set(run_ids) - known)}")
        if producer_ids:
            known_producers = {
                r[0]
                for r in conn.execute(
                    f"SELECT id FROM vis_run_producers WHERE run_id IN ({run_placeholders})",
                    run_ids,
                )
            }
            if set(producer_ids) - known_producers:
                raise FileNotFoundError("Unknown producer IDs for the selected runs")

        from visml.sdk import compile_definitions, resolve_compiled_definition

        axis_cache = {}
        for rid in run_ids:
            if x_axis == "defined":
                compiled = compile_definitions(definitions.get(rid, {}))
                for key in metric_keys:
                    axis_cache[(rid, key)] = resolve_compiled_definition(
                        compiled, key
                    ).get("step_metric")
            else:
                for key in metric_keys:
                    axis_cache[(rid, key)] = None

        # If a fresh project catalog exists at the exact same read snapshot, determine the
        # exact subset of requested metric keys present in each run so irrelevant runs are skipped.
        run_to_keys: dict[str, list[str]] | None = None
        full_watermark = digest(list(revisions.items()))
        cached_catalog = conn.execute(
            "SELECT payload FROM vis_query_cache WHERE kind='catalog' AND watermark=?",
            (full_watermark,),
        ).fetchone()
        if cached_catalog:
            wanted = set(metric_keys)
            run_key_sets: dict[str, set[str]] = {}
            for entry in orjson.loads(cached_catalog[0]):
                mk = entry["key"]
                if mk in wanted:
                    for rid_entry in entry["runs"]:
                        run_key_sets.setdefault(rid_entry, set()).add(mk)
            run_to_keys = {
                rid: [mk for mk in metric_keys if mk in run_key_sets.get(rid, ())]
                for rid in run_ids
            }

        cached_bounds: dict[str, dict[str, Any]] = {}
        cached_runs_agg = conn.execute(
            "SELECT payload FROM vis_query_cache WHERE kind='runs_agg' AND watermark=?",
            (full_watermark,),
        ).fetchone()
        if cached_runs_agg:
            cached_bounds = orjson.loads(cached_runs_agg[0])

        # Fast path: separable per-run downsampled bundles (in-memory LRU + SQLite cache).
        # Toggling runs, switching groups, or scrolling to any other section for the same
        # runs hits cache directly with zero metrics table scans.
        if use_per_run_bundle:
            producers_runs = {
                r[0]
                for r in conn.execute(
                    f"SELECT DISTINCT run_id FROM vis_metric_producers WHERE run_id IN ({run_placeholders})",
                    run_ids,
                )
            }
            if not producers_runs:
                series: list[dict[str, Any]] = []
                for rid in run_ids:
                    rev = revisions.get(rid, 0)
                    if run_to_keys is not None and not run_to_keys[rid]:
                        for key in metric_keys:
                            series.append(_empty_series(rid, key, rev))
                        continue
                    run_defs = definitions.get(rid, {}) if x_axis == "defined" else {}
                    run_wm = digest([rev, run_defs])
                    mem_key = (
                        db_identity,
                        rid,
                        run_wm,
                        x_axis,
                        max_points,
                        smooth,
                    )
                    bundle = _bundle_cache_get(mem_key)
                    if bundle is None:
                        db_cache_kind = f"run_bundle:{rid}:{params_hash}"
                        row_cached = conn.execute(
                            "SELECT payload FROM vis_query_cache WHERE kind=? AND watermark=?",
                            (db_cache_kind, run_wm),
                        ).fetchone()
                        if row_cached:
                            bundle = orjson.loads(row_cached[0])
                        else:
                            bundle = _extract_run_bundle(
                                conn,
                                rid,
                                rev,
                                x_axis=x_axis,
                                max_points=max_points,
                                smooth=smooth,
                                run_defs=run_defs,
                                bounds=cached_bounds.get(rid),
                            )
                            bundles_to_persist.append((db_cache_kind, run_wm, bundle))
                        _bundle_cache_put(mem_key, bundle)
                    for key in metric_keys:
                        item = bundle.get(key)
                        series.append(
                            item if item is not None else _empty_series(rid, key, rev)
                        )

                result = {
                    "series": series,
                    "watermark": {rid: revisions.get(rid, 0) for rid in run_ids},
                    "x_axis": x_axis,
                    "axis_definitions": {
                        rid: {key: axis_cache[(rid, key)] for key in metric_keys}
                        for rid in run_ids
                    }
                    if x_axis == "defined"
                    else None,
                    "producer_ids": producer_ids,
                    "smooth": smooth,
                    "read_at": time.time(),
                }
                if bundles_to_persist:
                    with db(project) as write_conn:
                        for db_cache_kind, run_wm, bundle in bundles_to_persist:
                            write_conn.execute(
                                "INSERT INTO vis_query_cache VALUES(?,?,?) "
                                "ON CONFLICT(kind) DO UPDATE SET watermark=excluded.watermark,payload=excluded.payload",
                                (db_cache_kind, run_wm, dumps(bundle)),
                            )
                        write_conn.execute(
                            "DELETE FROM vis_query_cache WHERE kind LIKE 'run_bundle:%' "
                            "AND rowid NOT IN ("
                            "SELECT rowid FROM vis_query_cache WHERE kind LIKE 'run_bundle:%' "
                            "ORDER BY rowid DESC LIMIT 256)"
                        )
                return result

        # Non-standard path (range filter, raw cursor pagination, or producer-scoped runs).
        cache_key = "metrics:" + digest(
            [
                "query-v3",
                run_ids,
                metric_keys,
                x_axis,
                range,
                max_points,
                smooth,
                after,
                raw,
                producer_ids,
            ]
        )
        watermark = digest(
            [
                {rid: revisions.get(rid, 0) for rid in run_ids},
                definitions if x_axis == "defined" else {},
            ]
        )
        cached = conn.execute(
            "SELECT payload FROM vis_query_cache WHERE kind=? AND watermark=?",
            (cache_key, watermark),
        ).fetchone()
        if cached:
            return orjson.loads(cached[0])
        points: dict[tuple[str, str], list[tuple[Any, ...]]] = {
            (rid, key): [] for rid in run_ids for key in metric_keys
        }
        runs_need_sort: set[str] = set()

        for rid in run_ids:
            run_keys = run_to_keys[rid] if run_to_keys is not None else metric_keys
            if not run_keys:
                continue
            fetch_keys = sorted(
                set(run_keys)
                | {"_timestamp"}
                | {axis_cache[(rid, key)] for key in run_keys if axis_cache[(rid, key)]}
            )
            key_to_idx = {key: idx for idx, key in enumerate(fetch_keys)}
            ts_idx = key_to_idx["_timestamp"]
            key_specs = [
                (
                    key,
                    key_to_idx[key],
                    axis_cache[(rid, key)],
                    key_to_idx[axis_cache[(rid, key)]]
                    if axis_cache[(rid, key)]
                    else None,
                    points[(rid, key)],
                )
                for key in run_keys
            ]
            paths = ["$." + json.dumps(key, ensure_ascii=False) for key in fetch_keys]
            extract_paths = paths if len(paths) >= 2 else [paths[0], paths[0]]
            extract_expr = (
                "json_extract(m.metrics," + ",".join("?" for _ in extract_paths) + ")"
            )
            has_producers = (
                producer_ids is not None
                or conn.execute(
                    "SELECT 1 FROM vis_metric_producers WHERE run_id=? LIMIT 1",
                    (rid,),
                ).fetchone()
                is not None
            )
            bounds = cached_bounds.get(rid)
            use_pk_scan = (
                not has_producers
                and bounds is not None
                and isinstance(bounds.get("min_id"), int)
                and isinstance(bounds.get("max_id"), int)
                and bounds["max_id"] >= bounds["min_id"]
                and (bounds["max_id"] - bounds["min_id"] + 1)
                <= max(bounds.get("n", 0) * 4, 10000)
            )
            if has_producers:
                query = (
                    "SELECT m.id,m.step,m.timestamp,p.producer_id,"
                    "CASE WHEN instr(m.metrics,'null')>0 THEN m.metrics ELSE NULL END,"
                    f"CASE WHEN instr(m.metrics,'null')>0 THEN NULL ELSE {extract_expr} END"
                    " FROM metrics AS m LEFT JOIN vis_metric_producers AS p"
                    " ON p.log_id=m.log_id AND p.run_id=m.run_id WHERE m.run_id=?"
                    + (
                        " AND p.producer_id IN (SELECT value FROM json_each(?))"
                        if producer_ids
                        else ""
                    )
                    + " ORDER BY m.id"
                )
                q_args: tuple[Any, ...] = (
                    *extract_paths,
                    rid,
                    *([dumps(producer_ids)] if producer_ids else []),
                )
                id_ordered = True
            elif use_pk_scan and bounds is not None:
                query = (
                    "SELECT m.id,m.step,m.timestamp,NULL,"
                    "CASE WHEN instr(m.metrics,'null')>0 THEN m.metrics ELSE NULL END,"
                    f"CASE WHEN instr(m.metrics,'null')>0 THEN NULL ELSE {extract_expr} END"
                    " FROM metrics AS m WHERE m.id BETWEEN ? AND ? AND m.run_id=? ORDER BY m.id"
                )
                q_args = (*extract_paths, bounds["min_id"], bounds["max_id"], rid)
                id_ordered = True
            else:
                query = (
                    "SELECT m.id,m.step,m.timestamp,NULL,"
                    "CASE WHEN instr(m.metrics,'null')>0 THEN m.metrics ELSE NULL END,"
                    f"CASE WHEN instr(m.metrics,'null')>0 THEN NULL ELSE {extract_expr} END"
                    " FROM metrics AS m WHERE m.run_id=? ORDER BY m.step"
                )
                q_args = (*extract_paths, rid)
                id_ordered = False

            last_id = -1
            for row in conn.execute(query, q_args):
                rec_id, rec_step, rec_ts, rec_prod, raw_metrics, vals_json = (
                    row[0],
                    row[1],
                    row[2],
                    row[3],
                    row[4],
                    row[5],
                )
                if not id_ordered:
                    if rec_id < last_id:
                        runs_need_sort.add(rid)
                    last_id = rec_id
                if raw_metrics is not None:
                    values = orjson.loads(raw_metrics)
                    for key, _, axis_name, _, bucket in key_specs:
                        if key not in values:
                            continue
                        if x_axis == "timestamp":
                            x = values.get("_timestamp")
                            if not isinstance(x, (int, float)):
                                x = datetime.fromisoformat(rec_ts).timestamp()
                        elif x_axis == "record":
                            x = rec_id
                        elif x_axis == "defined":
                            x = values.get(axis_name) if axis_name else rec_step
                            if x is None:
                                continue
                        else:
                            x = rec_step
                        if (
                            not isinstance(x, (int, float))
                            or isinstance(x, bool)
                            or not math.isfinite(x)
                        ):
                            continue
                        value = values[key]
                        nonfinite = (
                            value
                            if isinstance(value, str)
                            and value in ("NaN", "Infinity", "-Infinity")
                            else None
                        )
                        if nonfinite:
                            value = None
                        if isinstance(value, bool) or not isinstance(
                            value, (int, float)
                        ):
                            if value is not None:
                                continue
                        bucket.append(
                            (x, value, rec_step, rec_id, rec_ts, nonfinite, rec_prod)
                        )
                else:
                    extracted = orjson.loads(vals_json)
                    for _, k_idx, axis_name, axis_idx, bucket in key_specs:
                        value = extracted[k_idx]
                        if value is None:
                            continue
                        if x_axis == "timestamp":
                            x = extracted[ts_idx]
                            if not isinstance(x, (int, float)):
                                x = datetime.fromisoformat(rec_ts).timestamp()
                        elif x_axis == "record":
                            x = rec_id
                        elif x_axis == "defined":
                            x = (
                                extracted[axis_idx]
                                if axis_idx is not None
                                else rec_step
                            )
                            if x is None:
                                continue
                        else:
                            x = rec_step
                        if (
                            not isinstance(x, (int, float))
                            or isinstance(x, bool)
                            or not math.isfinite(x)
                        ):
                            continue
                        nonfinite = (
                            value
                            if isinstance(value, str)
                            and value in ("NaN", "Infinity", "-Infinity")
                            else None
                        )
                        if nonfinite:
                            value = None
                        elif isinstance(value, bool) or not isinstance(
                            value, (int, float)
                        ):
                            continue
                        bucket.append(
                            (x, value, rec_step, rec_id, rec_ts, nonfinite, rec_prod)
                        )
    range_lo = range[0] if range else None
    range_hi = range[1] if range else None
    series = []
    for (rid, key), source in points.items():
        if rid in runs_need_sort and source:
            source.sort(key=lambda t: t[3])
        series.append(
            _finalize_series_tuples(
                rid,
                key,
                revisions.get(rid, 0),
                source,
                range_lo=range_lo,
                range_hi=range_hi,
                max_points=max_points,
                smooth=smooth,
                after=after,
                raw=raw,
            )
        )
    result = {
        "series": series,
        "watermark": {rid: revisions.get(rid, 0) for rid in run_ids},
        "x_axis": x_axis,
        "axis_definitions": {
            rid: {key: axis_cache[(rid, key)] for key in metric_keys} for rid in run_ids
        }
        if x_axis == "defined"
        else None,
        "producer_ids": producer_ids,
        "smooth": smooth,
        "read_at": time.time(),
    }
    with db(project) as conn:
        conn.execute(
            "INSERT INTO vis_query_cache VALUES(?,?,?) ON CONFLICT(kind) DO UPDATE SET watermark=excluded.watermark,payload=excluded.payload",
            (cache_key, watermark, dumps(result)),
        )
        conn.execute(
            "DELETE FROM vis_query_cache WHERE kind LIKE 'metrics:%' AND rowid NOT IN (SELECT rowid FROM vis_query_cache WHERE kind LIKE 'metrics:%' ORDER BY rowid DESC LIMIT 64)"
        )
    return result


def _minmax_sample_tuples(points, budget):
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


def minmax_sample(points, budget):
    if len(points) <= budget:
        return points
    if budget < 4:
        return [points[0], points[-1]]
    buckets = (budget - 2) // 2
    result = [points[0]]
    interior = points[1:-1]
    for i in range(buckets):
        chunk = interior[
            i * len(interior) // buckets : (i + 1) * len(interior) // buckets
        ]
        finite = [
            (j, p)
            for j, p in enumerate(chunk)
            if isinstance(p["y"], (int, float)) and math.isfinite(p["y"])
        ]
        if not finite:
            result.append(chunk[0])
            continue
        lo = min(finite, key=lambda t: t[1]["y"])
        hi = max(finite, key=lambda t: t[1]["y"])
        for _, point in sorted({lo[0]: lo, hi[0]: hi}.values()):
            result.append(point)
    return result + [points[-1]]


def logs(project, rid, after=0, limit=200):
    if not 1 <= limit <= 1000:
        raise ValueError("limit must be 1..1000")
    run_detail(project, rid)
    with db(project) as conn:
        rows = conn.execute(
            "SELECT id,timestamp,metrics FROM system_metrics WHERE run_id=? AND id>? ORDER BY id LIMIT ?",
            (rid, after, limit),
        ).fetchall()
    return {
        "items": [
            {"id": r[0], "timestamp": r[1], "data": clean(json.loads(r[2]))}
            for r in rows
        ],
        "next_cursor": rows[-1][0] if len(rows) == limit else None,
    }
