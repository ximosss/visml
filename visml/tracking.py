"""Read/query services over Trackio's factual tables, not a second logger."""

from __future__ import annotations

import json
import math
import re
import sqlite3
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any

import orjson

from visml import facts, metric_projection, read_guard
from visml.definitions import compile_definitions, resolve_compiled_definition
from visml.storage import db, digest, dumps, project_path, register_run_cleanup, uid

_SERIES_CACHE_MAX_POINTS = metric_projection.SERIES_CACHE_MAX_POINTS
_STREAMING_RAW_THRESHOLD = metric_projection.STREAMING_RAW_THRESHOLD
_STREAMING_RUN_THRESHOLD = metric_projection.STREAMING_RUN_THRESHOLD
_NONFINITE_STRS = frozenset(("NaN", "Infinity", "-Infinity"))

_PROJECT_META_LOCK = threading.Lock()
_PROJECT_META_CACHE: dict[str, tuple[tuple[Any, ...], dict[str, Any]]] = {}

_CATALOG_SCHEMA_LOCK = threading.Lock()
_CATALOG_SCHEMA_READY: set[tuple[str, int]] = set()

_SERIES_INCREMENTAL_MAX_DELTA = metric_projection.SERIES_INCREMENTAL_MAX_DELTA

register_run_cleanup("vis_run_agg_meta")
register_run_cleanup("vis_run_catalog_meta")
register_run_cleanup("vis_run_catalog_keys")

_file_sig = facts.file_sig
_db_identity = facts.db_identity
_QUERY_MEM_LOCK = facts._QUERY_MEM_LOCK
_QUERY_MEM_CACHE = facts._QUERY_MEM_CACHE
_query_mem_get = facts.query_mem_get
_query_mem_put = facts.query_mem_put
_series_mem_get = metric_projection.series_mem_get
_series_mem_put = metric_projection.series_mem_put
_ensure_mutation_tracker = facts.ensure_mutation_tracker
_read_mutation_seqs = facts.read_mutation_seqs
_resolve_write_mutation_seq = facts.resolve_write_mutation_seq
_ensure_series_cache_schema = metric_projection.ensure_series_cache_schema
_has_series_cache_tables = metric_projection.has_series_cache_tables
_minmax_sample_tuples = metric_projection.minmax_sample_tuples
_scan_run_rows_sql = metric_projection.scan_run_rows_sql
_StreamingSeriesAccumulator = metric_projection.StreamingSeriesAccumulator
_materialize_cached_series = metric_projection.materialize_cached_series
_read_cached_series_for_run = metric_projection.read_cached_series_for_run


def _ensure_run_agg_schema(conn) -> None:
    _ensure_mutation_tracker(conn)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_run_agg_meta("
        "run_id TEXT PRIMARY KEY, revision INTEGER NOT NULL,"
        " row_count INTEGER NOT NULL, last_step INTEGER,"
        " min_id INTEGER, max_id INTEGER, run_name TEXT,"
        " last_timestamp TEXT, mutation_seq INTEGER NOT NULL DEFAULT -1) WITHOUT ROWID"
    )


def _ensure_run_catalog_schema(conn, db_id: tuple[str, int]) -> None:
    with _CATALOG_SCHEMA_LOCK:
        if db_id[1] != 0 and db_id in _CATALOG_SCHEMA_READY:
            return
    _ensure_mutation_tracker(conn)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_run_catalog_meta("
        "run_id TEXT PRIMARY KEY, revision INTEGER NOT NULL,"
        " last_metric_id INTEGER NOT NULL, row_count INTEGER NOT NULL,"
        " total_bytes INTEGER NOT NULL,"
        " mutation_seq INTEGER NOT NULL DEFAULT -1) WITHOUT ROWID"
    )
    cols = {r["name"] for r in conn.execute("PRAGMA table_info(vis_run_catalog_meta)")}
    if "mutation_seq" not in cols:
        conn.execute(
            "ALTER TABLE vis_run_catalog_meta ADD COLUMN mutation_seq INTEGER NOT NULL DEFAULT -1"
        )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_run_catalog_keys("
        "run_id TEXT NOT NULL, metric_key TEXT NOT NULL,"
        " count INTEGER NOT NULL, has_numeric INTEGER NOT NULL,"
        " has_non_numeric INTEGER NOT NULL,"
        " PRIMARY KEY(run_id, metric_key)) WITHOUT ROWID"
    )
    if db_id[1] != 0:
        with _CATALOG_SCHEMA_LOCK:
            if len(_CATALOG_SCHEMA_READY) >= 512:
                _CATALOG_SCHEMA_READY.clear()
            _CATALOG_SCHEMA_READY.add(db_id)


def clean(value):
    t = type(value)
    if t is str or t is int or t is bool or value is None:
        return value
    if t is float:
        return value if math.isfinite(value) else {"nonfinite": str(value)}
    if t is dict:
        changed = False
        out = {}
        for k, v in value.items():
            sk = k if type(k) is str else str(k)
            cv = clean(v)
            if sk is not k or cv is not v:
                changed = True
            out[sk] = cv
        return out if changed else value
    if t is list:
        changed = False
        out_list = []
        for v in value:
            cv = clean(v)
            if cv is not v:
                changed = True
            out_list.append(cv)
        return out_list if changed else value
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
    with db(project, readonly=True) as conn:
        row = conn.execute("SELECT payload FROM vis_project_info WHERE id=1").fetchone()
    return {"id": project, **(orjson.loads(row[0]) if row else {})}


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
    with _PROJECT_META_LOCK:
        _PROJECT_META_CACHE.pop(project, None)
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
    with _PROJECT_META_LOCK:
        _PROJECT_META_CACHE.pop(project, None)
    return {**info, "last_opened_at": opened_at}


def projects():
    from trackio.sqlite_storage import SQLiteStorage

    result = []
    for project in SQLiteStorage.get_projects():
        if not re.fullmatch(
            r"[A-Za-z0-9][A-Za-z0-9_-]{0,119}", project
        ) or project.startswith(("registry-", "vis-")):
            continue
        try:
            db_p = project_path(project)
        except (FileNotFoundError, ValueError):
            continue
        sig = (str(db_p), _file_sig(db_p), _file_sig(Path(f"{db_p}-wal")))
        with _PROJECT_META_LOCK:
            cached = _PROJECT_META_CACHE.get(project)
            if cached is not None and cached[0] == sig:
                result.append(dict(cached[1]))
                continue
        with db(project, readonly=True) as conn:
            info_row = conn.execute(
                "SELECT payload FROM vis_project_info WHERE id=1"
            ).fetchone()
            info = {"id": project, **(orjson.loads(info_row[0]) if info_row else {})}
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
        entry = {**info, "last_opened_at": row[0] if row else None}
        with _PROJECT_META_LOCK:
            if len(_PROJECT_META_CACHE) > 256:
                _PROJECT_META_CACHE.clear()
            _PROJECT_META_CACHE[project] = (sig, entry)
        result.append(dict(entry))
    return sorted(result, key=lambda item: (-(item["last_opened_at"] or 0), item["id"]))


def _scan_single_run_agg(conn, rid: str) -> dict[str, Any] | None:
    """Compute aggregate metadata for one run using covering indexes only."""
    r1 = conn.execute(
        "SELECT COUNT(*) n,MAX(step) last_step,MIN(id) min_id,MAX(id) max_id "
        "FROM metrics WHERE run_id=?",
        (rid,),
    ).fetchone()
    if not r1 or not r1["n"]:
        return None
    r2 = conn.execute(
        "SELECT MAX(run_name) run_name,MAX(timestamp) last_timestamp "
        "FROM metrics WHERE run_id=?",
        (rid,),
    ).fetchone()
    return {
        "run_id": rid,
        "n": int(r1["n"]),
        "last_step": r1["last_step"],
        "min_id": r1["min_id"],
        "max_id": r1["max_id"],
        "run_name": r2["run_name"] if r2 else None,
        "last_timestamp": r2["last_timestamp"] if r2 else None,
    }


def _load_runs_agg(
    conn,
    db_id: tuple[str, int],
    watermark: str,
    revisions: dict[str, int],
) -> tuple[
    dict[str, dict[str, Any]],
    bool,
    list[tuple[str, int, dict[str, Any] | None, bool, int]],
    list[str],
]:
    """Load per-run row counts and metadata from memory/SQLite cache or incrementally per run.

    Returns `(records, write_query_cache, meta_updates, deleted_runs)` where each item in
    `meta_updates` is `(run_id, revision, record_or_none, read_tracker_ready, read_mut_seq)`.
    """
    mem_key = ("runs_agg", db_id, watermark)
    mem_hit = _query_mem_get(mem_key)
    if mem_hit is not None:
        return mem_hit, False, [], []

    has_agg_meta = bool(
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_run_agg_meta'"
        ).fetchone()
    )
    tracker_ready, mut_seqs = _read_mutation_seqs(conn)

    cached_agg = conn.execute(
        "SELECT payload FROM vis_query_cache WHERE kind='runs_agg' AND watermark=?",
        (watermark,),
    ).fetchone()
    if cached_agg:
        parsed: dict[str, dict[str, Any]] = orjson.loads(cached_agg[0])
        _query_mem_put(mem_key, parsed)
        if not has_agg_meta:
            # Opportunistically seed per-run vis_run_agg_meta from the exact warm snapshot
            # so the very next live write on a large project updates in O(delta) instead of full scan.
            seed_updates = [
                (rid, rev, parsed.get(rid), tracker_ready, mut_seqs.get(rid, 0))
                for rid, rev in revisions.items()
            ]
            return parsed, False, seed_updates, []
        return parsed, False, [], []

    if has_agg_meta:
        meta_by_run: dict[str, dict[str, Any]] = {}
        for row in conn.execute(
            "SELECT run_id, revision, row_count, last_step, min_id, max_id, "
            "run_name, last_timestamp, mutation_seq FROM vis_run_agg_meta"
        ):
            meta_by_run[row["run_id"]] = {
                "revision": int(row["revision"]),
                "row_count": int(row["row_count"]),
                "last_step": row["last_step"],
                "min_id": row["min_id"],
                "max_id": row["max_id"],
                "run_name": row["run_name"],
                "last_timestamp": row["last_timestamp"],
                "mutation_seq": int(row["mutation_seq"]),
            }

        eff_revisions = dict(revisions)
        if (
            not eff_revisions
            and conn.execute("SELECT 1 FROM metrics LIMIT 1").fetchone()
        ):
            for (rid,) in conn.execute("SELECT DISTINCT run_id FROM metrics"):
                read_guard.check_cancelled()
                eff_revisions.setdefault(rid, 0)

        table_max_id: int | None = None
        records: dict[str, dict[str, Any]] = {}
        meta_updates: list[tuple[str, int, dict[str, Any] | None, bool, int]] = []
        for rid, rev in eff_revisions.items():
            read_guard.check_cancelled()
            meta = meta_by_run.get(rid)
            if meta is not None and rev > 0 and meta["revision"] == rev:
                if meta["row_count"] > 0:
                    records[rid] = {
                        "run_id": rid,
                        "n": meta["row_count"],
                        "last_step": meta["last_step"],
                        "min_id": meta["min_id"],
                        "max_id": meta["max_id"],
                        "run_name": meta["run_name"],
                        "last_timestamp": meta["last_timestamp"],
                    }
                continue

            # Fast O(delta) PK-range append when no UPDATE/DELETE occurred on this run.
            rec: dict[str, Any] | None = None
            used_incremental = False
            if (
                meta is not None
                and tracker_ready
                and meta["mutation_seq"] >= 0
                and mut_seqs.get(rid, 0) == meta["mutation_seq"]
                and meta["row_count"] > 0
                and isinstance(meta["max_id"], int)
                and meta["max_id"] > 0
            ):
                if table_max_id is None:
                    tm = conn.execute("SELECT MAX(id) FROM metrics").fetchone()
                    table_max_id = int(tm[0] or 0) if tm else 0
                if table_max_id >= meta["max_id"] and (
                    table_max_id - meta["max_id"] <= 50_000
                ):
                    delta_row = conn.execute(
                        "SELECT COUNT(*) n, MAX(step) last_step, MAX(id) max_id, "
                        "MAX(run_name) run_name, MAX(timestamp) last_timestamp "
                        "FROM metrics NOT INDEXED WHERE id > ? AND run_id = ?",
                        (meta["max_id"], rid),
                    ).fetchone()
                    delta_n = int(delta_row["n"]) if delta_row else 0
                    if delta_n > 0:
                        prev_step = meta["last_step"]
                        d_step = delta_row["last_step"]
                        last_step = (
                            d_step
                            if prev_step is None
                            else (
                                prev_step if d_step is None else max(prev_step, d_step)
                            )
                        )
                        prev_ts = meta["last_timestamp"]
                        d_ts = delta_row["last_timestamp"]
                        last_ts = (
                            d_ts
                            if prev_ts is None
                            else (prev_ts if d_ts is None else max(prev_ts, d_ts))
                        )
                        prev_name = meta["run_name"]
                        d_name = delta_row["run_name"]
                        run_name = (
                            d_name
                            if prev_name is None
                            else (
                                prev_name if d_name is None else max(prev_name, d_name)
                            )
                        )
                        rec = {
                            "run_id": rid,
                            "n": meta["row_count"] + delta_n,
                            "last_step": last_step,
                            "min_id": meta["min_id"],
                            "max_id": delta_row["max_id"],
                            "run_name": run_name,
                            "last_timestamp": last_ts,
                        }
                        used_incremental = True

            if not used_incremental:
                rec = _scan_single_run_agg(conn, rid)
            if rec is not None:
                records[rid] = rec
            meta_updates.append((rid, rev, rec, tracker_ready, mut_seqs.get(rid, 0)))

        deleted_runs = [rid for rid in meta_by_run if rid not in eff_revisions]
        _query_mem_put(mem_key, records)
        return records, True, meta_updates, deleted_runs

    # Cold initial build (no vis_run_agg_meta yet): split into two covering-index scans
    # so SQLite never full-scans gigabytes of inline `metrics` JSON text.
    records = {}
    for r in conn.execute(
        "SELECT run_id,COUNT(*) n,MAX(step) last_step,MIN(id) min_id,MAX(id) max_id "
        "FROM metrics GROUP BY run_id"
    ):
        read_guard.check_cancelled()
        records[r["run_id"]] = {
            "run_id": r["run_id"],
            "n": r["n"],
            "last_step": r["last_step"],
            "min_id": r["min_id"],
            "max_id": r["max_id"],
        }
    for r in conn.execute(
        "SELECT run_id,MAX(run_name) run_name,MAX(timestamp) last_timestamp FROM metrics GROUP BY run_id"
    ):
        read_guard.check_cancelled()
        entry = records.setdefault(r["run_id"], {"run_id": r["run_id"], "n": 0})
        entry["run_name"] = r["run_name"]
        entry["last_timestamp"] = r["last_timestamp"]
    all_rids = set(revisions.keys()) | set(records.keys())
    cold_updates = [
        (
            rid,
            revisions.get(rid, 0),
            records.get(rid),
            tracker_ready,
            mut_seqs.get(rid, 0),
        )
        for rid in sorted(all_rids)
    ]
    _query_mem_put(mem_key, records)
    return records, True, cold_updates, []


def runs(project):
    records_to_cache: tuple[str, dict[str, dict[str, Any]]] | None = None
    agg_meta_updates: list[tuple[str, int, dict[str, Any] | None, bool, int]] = []
    agg_deleted_runs: list[str] = []
    db_id = _db_identity(project)
    with db(project, readonly=True) as conn:
        conn.execute("BEGIN")
        configs = {r["run_id"]: dict(r) for r in conn.execute("SELECT * FROM configs")}
        revisions = dict(
            conn.execute(
                "SELECT run_id,revision FROM vis_data_revisions ORDER BY run_id"
            )
        )
        watermark = digest(list(revisions.items()))
        records, computed, agg_meta_updates, agg_deleted_runs = _load_runs_agg(
            conn, db_id, watermark, revisions
        )
        if computed:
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
        run_bytes: dict[str, int] = {}
        if conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_run_catalog_meta'"
        ).fetchone():
            for row in conn.execute(
                "SELECT run_id, total_bytes FROM vis_run_catalog_meta"
            ):
                run_bytes[row["run_id"]] = int(row["total_bytes"])
    if records_to_cache is not None or agg_meta_updates or agg_deleted_runs:
        try:
            with facts.open_cache_db(
                db,
                project,
                busy_timeout_ms=metric_projection.CACHE_WRITE_BUSY_TIMEOUT_MS,
            ) as conn:
                conn.execute("BEGIN IMMEDIATE")
                if agg_meta_updates or agg_deleted_runs:
                    _ensure_run_agg_schema(conn)
                    if agg_deleted_runs:
                        conn.executemany(
                            "DELETE FROM vis_run_agg_meta WHERE run_id=?",
                            [(rid,) for rid in agg_deleted_runs],
                        )
                    if agg_meta_updates:
                        rows_to_upsert = []
                        for rid, rev, rec, tr_ready, r_mut in agg_meta_updates:
                            m_seq = _resolve_write_mutation_seq(
                                conn, rid, rev, tr_ready, r_mut
                            )
                            rows_to_upsert.append(
                                (
                                    rid,
                                    rev,
                                    int(rec["n"]) if rec else 0,
                                    rec.get("last_step") if rec else None,
                                    rec.get("min_id") if rec else None,
                                    rec.get("max_id") if rec else None,
                                    rec.get("run_name") if rec else None,
                                    rec.get("last_timestamp") if rec else None,
                                    m_seq,
                                )
                            )
                        conn.executemany(
                            "INSERT INTO vis_run_agg_meta VALUES(?,?,?,?,?,?,?,?,?) "
                            "ON CONFLICT(run_id) DO UPDATE SET "
                            "revision=excluded.revision,row_count=excluded.row_count,"
                            "last_step=excluded.last_step,min_id=excluded.min_id,"
                            "max_id=excluded.max_id,run_name=excluded.run_name,"
                            "last_timestamp=excluded.last_timestamp,"
                            "mutation_seq=excluded.mutation_seq",
                            rows_to_upsert,
                        )
                if records_to_cache is not None:
                    conn.execute(
                        "INSERT INTO vis_query_cache VALUES('runs_agg',?,?) "
                        "ON CONFLICT(kind) DO UPDATE SET watermark=excluded.watermark,payload=excluded.payload",
                        (records_to_cache[0], dumps(records_to_cache[1])),
                    )
        except sqlite3.OperationalError:
            pass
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
                "total_bytes": run_bytes.get(rid, 0),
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
    with db(project, readonly=True) as conn:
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
    grouped: dict[str, list[str]] | None = None
    if group_by:
        grouped = {}
        for r in result:
            grouped.setdefault(str(field(r, group_by)), []).append(r["id"])
    return {
        "total": len(result),
        "items": page,
        "groups": grouped,
    }


_group_source = facts.group_source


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
    with db(project, readonly=True) as conn:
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


def _scan_run_catalog_rows(
    conn,
    rid: str,
    *,
    after_id: int = 0,
    seed_keys: dict[str, list[int]] | None = None,
    seed_rows: int = 0,
    seed_bytes: int = 0,
) -> tuple[int, int, int, dict[str, list[int]]]:
    """Scan metric rows for one run (all rows or only id > after_id) and update per-key stats."""
    keys: dict[str, list[int]] = (
        {k: list(v) for k, v in seed_keys.items()} if seed_keys else {}
    )
    last_id = after_id
    row_count = seed_rows
    total_bytes = seed_bytes
    loads = orjson.loads
    nonfinite_strs = _NONFINITE_STRS
    if after_id > 0:
        cursor = conn.execute(
            "SELECT id, metrics FROM metrics WHERE run_id=? AND id>? ORDER BY id",
            (rid, after_id),
        )
    else:
        cursor = conn.execute(
            "SELECT id, metrics FROM metrics WHERE run_id=? ORDER BY id",
            (rid,),
        )
    while True:
        read_guard.check_cancelled()
        batch = cursor.fetchmany(2048)
        if not batch:
            break
        for rec_id, raw_metrics in batch:
            row_count += 1
            if rec_id > last_id:
                last_id = rec_id
            total_bytes += (
                len(raw_metrics) if isinstance(raw_metrics, (str, bytes)) else 0
            )
            parsed = loads(raw_metrics)
            if type(parsed) is not dict:
                continue
            for key, value in parsed.items():
                info = keys.get(key)
                if info is None:
                    info = [0, 0, 0]  # [count, has_numeric, has_non_numeric]
                    keys[key] = info
                info[0] += 1
                if value is None:
                    continue
                vt = type(value)
                if vt is float or vt is int or (vt is str and value in nonfinite_strs):
                    info[1] = 1
                else:
                    info[2] = 1
    return last_id, row_count, total_bytes, keys


def catalog(project):
    db_id = _db_identity(project)
    updated_meta: list[tuple[str, int, int, int, int]] = []
    updated_keys: dict[str, dict[str, list[int]]] = {}
    deleted_runs: list[str] = []

    with db(project, readonly=True) as conn:
        conn.execute("BEGIN")
        revisions = {
            r[0]: int(r[1])
            for r in conn.execute(
                "SELECT run_id,revision FROM vis_data_revisions ORDER BY run_id"
            )
        }
        # Only fall back to scanning `metrics` if `vis_data_revisions` is empty
        # (pre-trigger legacy DBs); never scan `metrics` on the hot cache-hit path.
        if not revisions and conn.execute("SELECT 1 FROM metrics LIMIT 1").fetchone():
            for (rid,) in conn.execute("SELECT DISTINCT run_id FROM metrics"):
                read_guard.check_cancelled()
                revisions.setdefault(rid, 0)

        watermark = digest(sorted(revisions.items()))
        mem_key = ("catalog", db_id, watermark)
        mem_hit = _query_mem_get(mem_key)
        if mem_hit is not None:
            return mem_hit
        cached = conn.execute(
            "SELECT payload FROM vis_query_cache WHERE kind='catalog' AND watermark=?",
            (watermark,),
        ).fetchone()
        if cached:
            parsed = orjson.loads(cached[0])
            _query_mem_put(mem_key, parsed)
            return parsed

        has_run_index = bool(
            conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_run_catalog_meta'"
            ).fetchone()
        )
        tracker_ready, mut_seqs = _read_mutation_seqs(conn)
        meta_by_run: dict[str, tuple[int, int, int, int, int]] = {}
        keys_by_run: dict[str, dict[str, list[int]]] = {}
        if has_run_index:
            meta_cols = {
                r["name"]
                for r in conn.execute("PRAGMA table_info(vis_run_catalog_meta)")
            }
            has_mut_col = "mutation_seq" in meta_cols
            q_meta = (
                "SELECT run_id, revision, last_metric_id, row_count, total_bytes, mutation_seq "
                "FROM vis_run_catalog_meta"
                if has_mut_col
                else "SELECT run_id, revision, last_metric_id, row_count, total_bytes, -1 AS mutation_seq "
                "FROM vis_run_catalog_meta"
            )
            for row in conn.execute(q_meta):
                meta_by_run[row["run_id"]] = (
                    int(row["revision"]),
                    int(row["last_metric_id"]),
                    int(row["row_count"]),
                    int(row["total_bytes"]),
                    int(row["mutation_seq"]),
                )
            for row in conn.execute(
                "SELECT run_id, metric_key, count, has_numeric, has_non_numeric "
                "FROM vis_run_catalog_keys"
            ):
                keys_by_run.setdefault(row["run_id"], {})[row["metric_key"]] = [
                    int(row["count"]),
                    int(row["has_numeric"]),
                    int(row["has_non_numeric"]),
                ]

        for rid, rev in revisions.items():
            read_guard.check_cancelled()
            meta = meta_by_run.get(rid)
            if meta is not None and rev > 0 and meta[0] == rev:
                continue
            stat = conn.execute(
                "SELECT COUNT(*) n, MAX(id) max_id FROM metrics WHERE run_id=?",
                (rid,),
            ).fetchone()
            cur_n = int(stat["n"]) if stat else 0
            cur_max_id = int(stat["max_id"] or 0) if stat else 0
            if meta is not None and meta[0] == rev and meta[2] == cur_n:
                continue
            if cur_n == 0:
                keys_by_run[rid] = {}
                updated_meta.append((rid, rev, 0, 0, 0))
                updated_keys[rid] = {}
                continue

            # Incremental fast-path: only when zero UPDATE/DELETE occurred on this run
            # since last sync AND all new rows strictly have id > prev_last_id.
            can_incremental = False
            if meta is not None and tracker_ready:
                _, prev_last_id, prev_rows, prev_bytes, prev_mut_seq = meta
                delta = cur_n - prev_rows
                if (
                    prev_mut_seq >= 0
                    and mut_seqs.get(rid, 0) == prev_mut_seq
                    and delta > 0
                    and prev_rows > 0
                    and cur_max_id > prev_last_id
                ):
                    gt_count = int(
                        conn.execute(
                            "SELECT COUNT(*) FROM metrics WHERE run_id=? AND id>?",
                            (rid, prev_last_id),
                        ).fetchone()[0]
                    )
                    if gt_count == delta:
                        can_incremental = True

            if can_incremental and meta is not None:
                _, prev_last_id, prev_rows, prev_bytes, _ = meta
                last_id, row_count, total_bytes, rkeys = _scan_run_catalog_rows(
                    conn,
                    rid,
                    after_id=prev_last_id,
                    seed_keys=keys_by_run.get(rid),
                    seed_rows=prev_rows,
                    seed_bytes=prev_bytes,
                )
            else:
                last_id, row_count, total_bytes, rkeys = _scan_run_catalog_rows(
                    conn, rid
                )
            keys_by_run[rid] = rkeys
            updated_meta.append((rid, rev, last_id, row_count, total_bytes))
            updated_keys[rid] = rkeys

        deleted_runs = [rid for rid in meta_by_run if rid not in revisions]
        for rid in deleted_runs:
            keys_by_run.pop(rid, None)

        entries: dict[str, dict[str, Any]] = {}
        for rid, rkeys in keys_by_run.items():
            for key, (cnt, has_num, has_non) in rkeys.items():
                info = entries.get(key)
                if info is None:
                    info = {
                        "key": key,
                        "section": key.split("/")[0],
                        "runs": [rid],
                        "count": cnt,
                        "has_numeric": bool(has_num),
                        "has_non_numeric": bool(has_non),
                    }
                    entries[key] = info
                else:
                    info["runs"].append(rid)
                    info["count"] += cnt
                    if has_num:
                        info["has_numeric"] = True
                    if has_non:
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

    # Persist derived per-run index & project catalog cache (best-effort under write contention).
    read_guard.check_cancelled()
    try:
        with facts.open_cache_db(
            db,
            project,
            busy_timeout_ms=metric_projection.CACHE_WRITE_BUSY_TIMEOUT_MS,
        ) as conn:
            conn.execute("BEGIN IMMEDIATE")
            _ensure_run_catalog_schema(conn, db_id)
            if deleted_runs:
                conn.executemany(
                    "DELETE FROM vis_run_catalog_meta WHERE run_id=?",
                    [(rid,) for rid in deleted_runs],
                )
                conn.executemany(
                    "DELETE FROM vis_run_catalog_keys WHERE run_id=?",
                    [(rid,) for rid in deleted_runs],
                )
            if updated_meta:
                meta_with_mut = [
                    (
                        rid,
                        rev,
                        last_id,
                        rc,
                        tb,
                        _resolve_write_mutation_seq(
                            conn, rid, rev, tracker_ready, mut_seqs.get(rid, 0)
                        ),
                    )
                    for rid, rev, last_id, rc, tb in updated_meta
                ]
                conn.executemany(
                    "INSERT INTO vis_run_catalog_meta VALUES(?,?,?,?,?,?) "
                    "ON CONFLICT(run_id) DO UPDATE SET "
                    "revision=excluded.revision,last_metric_id=excluded.last_metric_id,"
                    "row_count=excluded.row_count,total_bytes=excluded.total_bytes,"
                    "mutation_seq=excluded.mutation_seq",
                    meta_with_mut,
                )
            for rid, rkeys in updated_keys.items():
                conn.execute("DELETE FROM vis_run_catalog_keys WHERE run_id=?", (rid,))
                if rkeys:
                    conn.executemany(
                        "INSERT INTO vis_run_catalog_keys VALUES(?,?,?,?,?)",
                        [
                            (rid, mk, cnt, hnum, hnon)
                            for mk, (cnt, hnum, hnon) in rkeys.items()
                        ],
                    )
            conn.execute(
                "INSERT INTO vis_query_cache VALUES('catalog',?,?) "
                "ON CONFLICT(kind) DO UPDATE SET watermark=excluded.watermark,payload=excluded.payload",
                (watermark, dumps(result)),
            )
    except sqlite3.OperationalError:
        pass
    _query_mem_put(mem_key, result)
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


def _extract_run_series_cache(
    conn,
    rid: str,
    *,
    x_axis: str,
    run_defs: dict[str, Any],
    bounds: dict[str, Any] | None,
) -> dict[str, tuple[int, int, float | None, float | None, float, list[list[Any]]]]:
    return metric_projection.extract_run_series_cache(
        conn,
        rid,
        x_axis=x_axis,
        run_defs=run_defs,
        bounds=bounds,
        streaming_run_threshold=_STREAMING_RUN_THRESHOLD,
    )


def _persist_run_series_cache(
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
) -> bool:
    published, _ = metric_projection.persist_run_series_cache(
        project,
        db_id,
        rid,
        x_axis,
        rev,
        defs_hash,
        extracted,
        last_metric_id=last_metric_id,
        cached_row_count=cached_row_count,
        read_tracker_ready=read_tracker_ready,
        read_mut_seq=read_mut_seq,
        db_fn=db,
    )
    return published


def _try_incremental_series_update(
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
) -> dict[str, dict[str, Any]] | None:
    return metric_projection.try_incremental_series_update(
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
        incremental_max_delta=_SERIES_INCREMENTAL_MAX_DELTA,
        db_fn=db,
    )


def _get_or_build_run_series(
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
    publish_budget: metric_projection.PublishBudget | None = None,
) -> dict[str, dict[str, Any]]:
    return metric_projection.get_or_build_run_series(
        project,
        db_id,
        conn,
        rid,
        x_axis,
        rev,
        run_defs,
        metric_keys,
        max_points,
        bounds,
        db_fn=db,
        extract_fn=_extract_run_series_cache,
        incremental_max_delta=_SERIES_INCREMENTAL_MAX_DELTA,
        publish_budget=publish_budget,
    )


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
    db_identity = _db_identity(project)

    use_series_cache = (
        range is None
        and not raw
        and producer_ids is None
        and after == 0
        and smooth == 0.0
        and max_points <= _SERIES_CACHE_MAX_POINTS
    )

    with db(project, readonly=True) as conn:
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
        cat_entries = _query_mem_get(("catalog", db_identity, full_watermark))
        if cat_entries is None:
            cached_catalog = conn.execute(
                "SELECT payload FROM vis_query_cache WHERE kind='catalog' AND watermark=?",
                (full_watermark,),
            ).fetchone()
            if cached_catalog:
                cat_entries = orjson.loads(cached_catalog[0])
                _query_mem_put(("catalog", db_identity, full_watermark), cat_entries)
        if cat_entries is not None:
            wanted = set(metric_keys)
            run_key_sets: dict[str, set[str]] = {}
            for entry in cat_entries:
                mk = entry["key"]
                if mk in wanted:
                    for rid_entry in entry["runs"]:
                        run_key_sets.setdefault(rid_entry, set()).add(mk)
            run_to_keys = {
                rid: [mk for mk in metric_keys if mk in run_key_sets.get(rid, ())]
                for rid in run_ids
            }

        cached_bounds: dict[str, dict[str, Any]] = {}
        bounds_mem = _query_mem_get(("runs_agg", db_identity, full_watermark))
        if bounds_mem is not None:
            cached_bounds = bounds_mem
        else:
            cached_runs_agg = conn.execute(
                "SELECT payload FROM vis_query_cache WHERE kind='runs_agg' AND watermark=?",
                (full_watermark,),
            ).fetchone()
            if cached_runs_agg:
                parsed_bounds = orjson.loads(cached_runs_agg[0])
                cached_bounds = parsed_bounds
                _query_mem_put(("runs_agg", db_identity, full_watermark), parsed_bounds)

        # Fast path: compact per-(run, axis, metric) compressed cache + singleflight.
        # Reads ONLY the requested metric keys via PK lookup (<3ms) instead of loading
        # monolithic multi-megabyte bundles.
        if use_series_cache:
            producers_runs = {
                r[0]
                for r in conn.execute(
                    f"SELECT DISTINCT run_id FROM vis_metric_producers WHERE run_id IN ({run_placeholders})",
                    run_ids,
                )
            }
            if not producers_runs:
                publish_budget = metric_projection.PublishBudget()
                series: list[dict[str, Any]] = []
                for rid in run_ids:
                    read_guard.check_cancelled()
                    rev = revisions.get(rid, 0)
                    if run_to_keys is not None and not run_to_keys[rid]:
                        for key in metric_keys:
                            series.append(_empty_series(rid, key, rev))
                        continue
                    run_defs = definitions.get(rid, {}) if x_axis == "defined" else {}
                    run_series = _get_or_build_run_series(
                        project,
                        db_identity,
                        conn,
                        rid,
                        x_axis,
                        rev,
                        run_defs,
                        metric_keys,
                        max_points,
                        cached_bounds.get(rid),
                        publish_budget=publish_budget,
                    )
                    for key in metric_keys:
                        item = run_series.get(key)
                        series.append(
                            item if item is not None else _empty_series(rid, key, rev)
                        )

                return {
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
                    " FROM metrics AS m NOT INDEXED WHERE m.id BETWEEN ? AND ? AND m.run_id=? ORDER BY m.id"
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
            cursor = conn.execute(query, q_args)
            while True:
                read_guard.check_cancelled()
                batch_rows = cursor.fetchmany(2048)
                if not batch_rows:
                    break
                for row in batch_rows:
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
                                (
                                    x,
                                    value,
                                    rec_step,
                                    rec_id,
                                    rec_ts,
                                    nonfinite,
                                    rec_prod,
                                )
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
                                (
                                    x,
                                    value,
                                    rec_step,
                                    rec_id,
                                    rec_ts,
                                    nonfinite,
                                    rec_prod,
                                )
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
    try:
        with facts.open_cache_db(
            db,
            project,
            busy_timeout_ms=metric_projection.CACHE_WRITE_BUSY_TIMEOUT_MS,
        ) as conn:
            conn.execute(
                "INSERT INTO vis_query_cache VALUES(?,?,?) ON CONFLICT(kind) DO UPDATE SET watermark=excluded.watermark,payload=excluded.payload",
                (cache_key, watermark, dumps(result)),
            )
            conn.execute(
                "DELETE FROM vis_query_cache WHERE kind LIKE 'metrics:%' AND rowid NOT IN (SELECT rowid FROM vis_query_cache WHERE kind LIKE 'metrics:%' ORDER BY rowid DESC LIMIT 64)"
            )
    except sqlite3.OperationalError:
        pass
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
    with db(project, readonly=True) as conn:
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
