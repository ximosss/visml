"""Read/query services over Trackio's factual tables, not a second logger."""

from __future__ import annotations

import json
import math
import re
import time
from datetime import datetime
from typing import Any

import orjson

from visml.storage import db, digest, dumps, project_path, uid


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
                }
                for r in conn.execute(
                    "SELECT run_id,COUNT(*) n,MAX(step) last_step FROM metrics GROUP BY run_id"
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


def groups(project):
    with db(project) as conn:
        result = [
            dict(r)
            for r in conn.execute("SELECT * FROM vis_groups ORDER BY created_at")
        ]
        for row in result:
            row["runs"] = [
                r[0]
                for r in conn.execute(
                    "SELECT run_id FROM vis_group_runs WHERE group_id=? ORDER BY run_id",
                    (row["id"],),
                )
            ]
            row["meta"] = json.loads(row["meta"])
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
        conn.execute(
            "INSERT INTO vis_groups VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,objective_metric=excluded.objective_metric,goal=excluded.goal,replicate_key=excluded.replicate_key,meta=excluded.meta",
            (
                gid,
                name,
                objective_metric,
                goal,
                replicate_key,
                dumps(meta or {}),
                time.time(),
            ),
        )
    return next(g for g in groups(project) if g["id"] == gid)


def group_member(project, gid, rid, add=True):
    run_detail(project, rid)
    with db(project) as conn:
        if not conn.execute("SELECT 1 FROM vis_groups WHERE id=?", (gid,)).fetchone():
            raise FileNotFoundError("Group not found")
        if add:
            conn.execute("INSERT OR IGNORE INTO vis_group_runs VALUES(?,?)", (gid, rid))
        else:
            conn.execute(
                "DELETE FROM vis_group_runs WHERE group_id=? AND run_id=?", (gid, rid)
            )
    return {"group_id": gid, "run_id": rid, "member": add}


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
    definitions = {}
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

        # If a fresh project catalog exists at the exact same read snapshot, skip runs
        # guaranteed to have zero observations for any requested metric key.
        relevant_runs: set[str] | None = None
        full_watermark = digest(list(revisions.items()))
        cached_catalog = conn.execute(
            "SELECT payload FROM vis_query_cache WHERE kind='catalog' AND watermark=?",
            (full_watermark,),
        ).fetchone()
        if cached_catalog:
            wanted = set(metric_keys)
            relevant_runs = set()
            for entry in orjson.loads(cached_catalog[0]):
                if entry["key"] in wanted:
                    relevant_runs.update(entry["runs"])

        for rid in run_ids:
            if relevant_runs is not None and rid not in relevant_runs:
                continue
            fetch_keys = sorted(
                set(metric_keys)
                | {"_timestamp"}
                | {
                    axis_cache[(rid, key)]
                    for key in metric_keys
                    if axis_cache[(rid, key)]
                }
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
                for key in metric_keys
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
            # Single-pass multi-path json_extract in SQLite when the row has no JSON `null`
            # literal (making `None` unambiguous for missing keys), falling back to orjson
            # on rows containing `null` so explicit null observations are preserved identically.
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
            else:
                query = (
                    "SELECT m.id,m.step,m.timestamp,NULL,"
                    "CASE WHEN instr(m.metrics,'null')>0 THEN m.metrics ELSE NULL END,"
                    f"CASE WHEN instr(m.metrics,'null')>0 THEN NULL ELSE {extract_expr} END"
                    " FROM metrics AS m WHERE m.run_id=? ORDER BY m.id"
                )
            for row in conn.execute(
                query,
                (*extract_paths, rid, *([dumps(producer_ids)] if producer_ids else [])),
            ):
                rec_id, rec_step, rec_ts, rec_prod, raw_metrics, vals_json = (
                    row[0],
                    row[1],
                    row[2],
                    row[3],
                    row[4],
                    row[5],
                )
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
        # Bias-corrected EMA over all prior raw observations; never smooth sparse downsampled data.
        # Compute exact statistics and select/downsample over compact tuples before materializing dicts.
        selected: list[tuple[Any, ...]] = []
        last, n = 0.0, 0
        stat_count = 0
        stat_min: float | None = None
        stat_max: float | None = None
        stat_sum = 0.0
        for x, y, step, rec_id, ts, nonfinite, prod in source:
            in_range = (
                range_lo is None or range_hi is None or (range_lo <= x <= range_hi)
            )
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
        series.append(
            {
                "run_id": rid,
                "metric_key": key,
                "revision": revisions.get(rid, 0),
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
