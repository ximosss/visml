"""Read/query services over Trackio's factual tables, not a second logger."""

from __future__ import annotations

import json
import math
import sqlite3
import threading
import time
import zlib
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

import numpy as np
import orjson

from visml import (
    columnar,
    contracts,
    facts,
    indexing,
    metric_projection,
    query_cache,
    read_guard,
    series_cache,
)
from visml import (
    groups as _groups_mod,
)
from visml.definitions import compile_definitions, resolve_compiled_definition
from visml.groups import (
    create_project,
    delete_group,
    group_member,
    groups,
    open_project,
    project_info,
    projects,
    save_group,
    update_group,
    update_group_runs,
    update_project,
)
from visml.storage import (
    db,
    digest,
    dumps,
    project_path,
    read_db_instance,
    read_run_instance_generations,
)

_SERIES_CACHE_MAX_POINTS = metric_projection.SERIES_CACHE_MAX_POINTS
_STREAMING_RUN_THRESHOLD = metric_projection.STREAMING_RUN_THRESHOLD
_NONFINITE_STRS = metric_projection.NONFINITE_STRS

_CATALOG_GATE = read_guard.KeyedGate()
_RUNS_AGG_GATE = read_guard.KeyedGate()
_CATALOG_CHECKPOINT_ROWS = 50_000
_CATALOG_CHECKPOINT_INTERVAL_S = 0.5


@dataclass(slots=True)
class _InflightMetricQuery:
    event: threading.Event
    result_bytes: bytes | None = None
    error: BaseException | None = None


_METRIC_QUERY_LOCK = threading.Lock()
_METRIC_QUERY_INFLIGHT: dict[tuple[str, int, str, str, str], _InflightMetricQuery] = {}

_SERIES_INCREMENTAL_MAX_DELTA = metric_projection.SERIES_INCREMENTAL_MAX_DELTA

_file_sig = facts.file_sig
_db_identity = facts.db_identity
_query_mem_get = facts.query_mem_get
_query_mem_put = facts.query_mem_put
clear_query_mem_cache = facts.clear_query_mem_cache
_read_mutation_seqs = facts.read_mutation_seqs
_minmax_sample_tuples = metric_projection.minmax_sample_tuples
_run_exists = _groups_mod.run_exists

__all__ = [
    "catalog",
    "clean",
    "clear_query_mem_cache",
    "create_project",
    "delete_group",
    "field",
    "group_member",
    "groups",
    "logs",
    "metric_query",
    "open_project",
    "project_info",
    "project_path",
    "projects",
    "query_runs",
    "run_detail",
    "runs",
    "save_group",
    "update_group",
    "update_group_runs",
    "update_project",
]


def _source_provenance(
    conn: sqlite3.Connection, db_id: tuple[str, int]
) -> query_cache.Provenance:
    return query_cache.Provenance(db_id[0], db_id[1], read_db_instance(conn))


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


def _has_warm_agg_meta(sidecar: dict[str, Any], revisions: dict[str, int]) -> bool:
    """Return True when sidecar `run_agg_meta` covers enough runs for incremental updates.

    Single-run `run_detail` queries seed individual entries into `run_agg_meta` so
    repeated detail reads stay O(1); if many runs are still missing, `runs()` should
    still prefer the two covering-index `GROUP BY` cold scans over per-run scans.
    """
    if not sidecar.get("has_agg_meta"):
        return False
    meta_by_run: dict[str, Any] = sidecar.get("agg_meta", {})
    if not revisions:
        return True
    missing = sum(1 for rid in revisions if rid not in meta_by_run)
    return missing <= 16


def _load_runs_agg(
    conn,
    db_id: tuple[str, int],
    db_instance: str,
    watermark: str,
    revisions: dict[str, int],
    generations: dict[str, int],
    tracker_ready: bool,
    mut_seqs: dict[str, int],
    sidecar: dict[str, Any],
) -> tuple[
    dict[str, dict[str, Any]],
    bool,
    list[tuple[Any, ...]],
    list[str],
]:
    """Load per-run row counts and metadata from memory/sidecar cache or incrementally per run.

    Returns `(records, write_query_cache, meta_updates, deleted_runs)` where each item in
    `meta_updates` is `(run_id, generation, revision, row_count, last_step, min_id, max_id,
    run_name, last_timestamp, mutation_seq)`.
    """
    mem_key = ("runs_agg", db_id, db_instance, watermark)
    mem_hit = _query_mem_get(mem_key)
    if mem_hit is not None:
        return mem_hit, False, [], []

    has_agg_meta = _has_warm_agg_meta(sidecar, revisions) and tracker_ready
    cached_agg = sidecar.get("agg_blob") if tracker_ready else None

    def _meta_row(rid: str, rev: int, rec: dict[str, Any] | None) -> tuple[Any, ...]:
        return (
            rid,
            generations.get(rid, 0),
            rev,
            int(rec["n"]) if rec else 0,
            rec.get("last_step") if rec else None,
            rec.get("min_id") if rec else None,
            rec.get("max_id") if rec else None,
            rec.get("run_name") if rec else None,
            rec.get("last_timestamp") if rec else None,
            mut_seqs.get(rid, 0) if tracker_ready else -1,
        )

    if cached_agg is not None:
        parsed: dict[str, dict[str, Any]] = cached_agg
        _query_mem_put(mem_key, parsed)
        if not has_agg_meta:
            seed_updates = [
                _meta_row(rid, rev, parsed.get(rid)) for rid, rev in revisions.items()
            ]
            return parsed, False, seed_updates, []
        return parsed, False, [], []

    if has_agg_meta:
        meta_by_run: dict[str, dict[str, Any]] = sidecar.get("agg_meta", {})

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
        meta_updates: list[tuple[Any, ...]] = []
        for rid, rev in eff_revisions.items():
            read_guard.check_cancelled()
            meta = meta_by_run.get(rid)
            run_gen = generations.get(rid, 0)
            run_mut = mut_seqs.get(rid, 0)
            if (
                meta is not None
                and rev > 0
                and meta["generation"] == run_gen
                and meta["revision"] == rev
                and meta["mutation_seq"] == run_mut
            ):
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
                and meta["generation"] == run_gen
                and 0 < meta["revision"] < rev
                and meta["mutation_seq"] >= 0
                and run_mut == meta["mutation_seq"]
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
            meta_updates.append(_meta_row(rid, rev, rec))

        deleted_runs = [rid for rid in meta_by_run if rid not in eff_revisions]
        _query_mem_put(mem_key, records)
        return records, True, meta_updates, deleted_runs

    # Cold initial build (no sidecar run_agg_meta yet): split into two covering-index scans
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
        _meta_row(rid, revisions.get(rid, 0), records.get(rid))
        for rid in sorted(all_rids)
    ]
    _query_mem_put(mem_key, records)
    return records, True, cold_updates, []


def _warm_runs_agg(
    project: str, db_id: tuple[str, int], root: Path, db_instance: str
) -> None:
    """Coalesce cold initial runs_agg scans under singleflight + heavy-scan bulkhead."""
    with _RUNS_AGG_GATE.acquire((db_id, db_instance)):
        with read_guard.HEAVY_SCAN_BULKHEAD.acquire():
            records_to_cache: tuple[str, bytes] | None = None
            agg_meta_updates: list[tuple[Any, ...]] = []
            agg_deleted_runs: list[str] = []
            prov = query_cache.Provenance("", 0, "")
            tracker_ready = False
            with db(project, readonly=True, streaming_scan=True) as conn:
                conn.execute("BEGIN")
                prov = _source_provenance(conn, db_id)
                revisions = dict(
                    conn.execute(
                        "SELECT run_id,revision FROM vis_data_revisions ORDER BY run_id"
                    )
                )
                generations = read_run_instance_generations(conn, list(revisions))
                tracker_ready, mut_seqs = _read_mutation_seqs(conn)
                watermark = digest(
                    [
                        (rid, rev, generations.get(rid, 0))
                        for rid, rev in sorted(revisions.items())
                    ]
                )
                mem_key = ("runs_agg", db_id, prov.db_instance, watermark)
                if _query_mem_get(mem_key) is not None:
                    return
                sidecar = (
                    query_cache.read_runs_bundle(root, project, prov, watermark)
                    if prov.valid and tracker_ready
                    else {}
                )
                if sidecar.get("agg_blob") is not None:
                    _query_mem_put(mem_key, sidecar["agg_blob"])
                    return
                records, computed, agg_meta_updates, agg_deleted_runs = _load_runs_agg(
                    conn,
                    db_id,
                    prov.db_instance,
                    watermark,
                    revisions,
                    generations,
                    tracker_ready,
                    mut_seqs,
                    sidecar,
                )
                if computed and tracker_ready:
                    records_to_cache = (watermark, orjson.dumps(records))
            if tracker_ready and prov.valid and (records_to_cache or agg_meta_updates):
                query_cache.publish_runs_bundle(
                    root,
                    project,
                    prov,
                    agg_blob=records_to_cache,
                    agg_meta_updates=agg_meta_updates,
                    agg_deleted_runs=agg_deleted_runs,
                    summary_checkpoints=[],
                    legacy_latest_updates=[],
                )


def runs(project):
    records_to_cache: tuple[str, bytes] | None = None
    agg_meta_updates: list[tuple[Any, ...]] = []
    agg_deleted_runs: list[str] = []
    summary_checkpoints: list[dict[str, Any]] = []
    legacy_latest_updates: list[tuple[str, int, int, int, int, bytes]] = []
    db_id = _db_identity(project)
    root = Path(db_id[0]).parent
    prov = query_cache.Provenance("", 0, "")
    tracker_ready = False
    for attempt in range(2):
        need_cold_warm = False
        cold_instance = ""
        with db(project, readonly=True) as conn:
            conn.execute("BEGIN")
            prov = _source_provenance(conn, db_id)
            revisions = dict(
                conn.execute(
                    "SELECT run_id,revision FROM vis_data_revisions ORDER BY run_id"
                )
            )
            generations = read_run_instance_generations(conn, list(revisions))
            tracker_ready, mut_seqs = _read_mutation_seqs(conn)
            watermark = digest(
                [
                    (rid, rev, generations.get(rid, 0))
                    for rid, rev in sorted(revisions.items())
                ]
            )
            mem_key = ("runs_agg", db_id, prov.db_instance, watermark)
            sidecar = (
                query_cache.read_runs_bundle(root, project, prov, watermark)
                if prov.valid and tracker_ready
                else {}
            )
            if (
                attempt == 0
                and _query_mem_get(mem_key) is None
                and sidecar.get("agg_blob") is None
                and not _has_warm_agg_meta(sidecar, revisions)
            ):
                need_cold_warm = True
                cold_instance = prov.db_instance
            else:
                configs = {
                    r["run_id"]: dict(r) for r in conn.execute("SELECT * FROM configs")
                }
                states = {
                    r["run_id"]: dict(r)
                    for r in conn.execute("SELECT * FROM vis_run_state")
                }
                all_known_rids = sorted(
                    configs.keys() | revisions.keys() | states.keys()
                )
                extra_rids = [rid for rid in all_known_rids if rid not in generations]
                if extra_rids:
                    generations.update(read_run_instance_generations(conn, extra_rids))
                records, computed, agg_meta_updates, agg_deleted_runs = _load_runs_agg(
                    conn,
                    db_id,
                    prov.db_instance,
                    watermark,
                    revisions,
                    generations,
                    tracker_ready,
                    mut_seqs,
                    sidecar,
                )
                if computed and tracker_ready:
                    records_to_cache = (watermark, orjson.dumps(records))
                from visml.committed_summary import (
                    summaries_at_snapshot_with_checkpoints,
                )

                ext_summary_cps = sidecar.get("summary_checkpoints", {})
                summaries, summary_checkpoints = summaries_at_snapshot_with_checkpoints(
                    conn,
                    states,
                    external_checkpoints=ext_summary_cps,
                    revisions=revisions,
                    generations=generations,
                    records=records,
                    tracker_ready=tracker_ready,
                    mut_seqs=mut_seqs,
                )
                memberships: dict[str, list[str]] = {}
                for row in conn.execute("SELECT run_id,group_id FROM vis_group_runs"):
                    memberships.setdefault(row[0], []).append(row[1])
                from visml.shared import describe

                shared = {
                    rid: describe(conn, rid, full=False)
                    for rid, state in states.items()
                    if state["source"] == "sdk-shared"
                }
                ext_legacy = sidecar.get("legacy_latest", {})
                latest: dict[str, dict[str, Any]] = {}
                # Walk ordered source rows once (or incrementally from sidecar cursor for non-SDK runs).
                for rid in records.keys() - states.keys():
                    run_gen = generations.get(rid, 0)
                    run_rev = revisions.get(rid, 0)
                    run_mut = mut_seqs.get(rid, 0)
                    saved = ext_legacy.get(rid)
                    start_id = 0
                    acc: dict[str, Any] = {}
                    reused_legacy = False
                    if (
                        tracker_ready
                        and saved is not None
                        and saved["generation"] == run_gen
                        and saved["mutation_seq"] == run_mut
                        and saved["revision"] <= run_rev
                    ):
                        start_id = int(saved["last_rowid"])
                        acc = dict(saved["payload"])
                        reused_legacy = True
                    last_id = start_id
                    folded = 0
                    exact_legacy = (
                        reused_legacy
                        and saved is not None
                        and run_rev > 0
                        and saved["revision"] == run_rev
                    )
                    if not exact_legacy:
                        for row_id, raw in conn.execute(
                            "SELECT id, metrics FROM metrics WHERE run_id=? AND id>? ORDER BY id",
                            (rid, start_id),
                        ):
                            read_guard.check_cancelled()
                            last_id = int(row_id)
                            folded += 1
                            acc.update(orjson.loads(raw))
                    if acc:
                        latest[rid] = acc
                    if tracker_ready and (folded > 0 or not reused_legacy):
                        legacy_latest_updates.append(
                            (rid, run_gen, run_rev, last_id, run_mut, orjson.dumps(acc))
                        )
                run_bytes: dict[str, int] = {}
                for rid, (cached_gen, total_b) in sidecar.get("run_bytes", {}).items():
                    if cached_gen == generations.get(rid, 0):
                        run_bytes[rid] = total_b
        if need_cold_warm:
            _warm_runs_agg(project, db_id, root, cold_instance)
            continue
        break
    if tracker_ready and prov.valid:
        query_cache.publish_runs_bundle(
            root,
            project,
            prov,
            agg_blob=records_to_cache,
            agg_meta_updates=agg_meta_updates,
            agg_deleted_runs=agg_deleted_runs,
            summary_checkpoints=summary_checkpoints,
            legacy_latest_updates=legacy_latest_updates,
        )
    result = []
    for rid in sorted(configs.keys() | records.keys() | states.keys()):
        raw = records.get(rid, {})
        cfg = configs.get(rid, {})
        state = states.get(rid, {})
        summary = {
            **latest.get(rid, {}),
            **summaries.get(rid, {}),
        }
        result.append(
            _build_run_row(
                rid=rid,
                raw=raw,
                cfg=cfg,
                state=state,
                summary=summary,
                shared_info=shared.get(rid),
                total_bytes=run_bytes.get(rid, 0),
                revision=revisions.get(rid, 0),
                group_ids=memberships.get(rid, []),
            )
        )
    return result


def _compact_summary(summary: dict[str, Any]) -> dict[str, Any]:
    """Replace multi-KB inline `trackio.table` row payloads with compact row-count stubs."""
    if not summary:
        return summary
    changed = False
    out: dict[str, Any] | None = None
    for key, value in summary.items():
        if isinstance(value, dict) and value.get("_type") == "trackio.table":
            rows = value.get("_value")
            if isinstance(rows, list):
                if out is None:
                    out = dict(summary)
                out[key] = {"_type": "trackio.table", "_row_count": len(rows)}
                changed = True
    return out if changed and out is not None else summary


def _build_run_row(
    *,
    rid: str,
    raw: dict[str, Any],
    cfg: dict[str, Any],
    state: dict[str, Any],
    summary: dict[str, Any],
    shared_info: dict[str, Any] | None,
    total_bytes: int,
    revision: int,
    group_ids: list[str],
) -> dict[str, Any]:
    source = state.get("source")
    if source == "sdk-shared":
        from visml.shared import summary_values

        summary = summary_values(summary)
    elif source != "sdk":
        summary = _compact_summary(summary)
    return {
        "id": rid,
        "name": cfg.get("run_name", raw.get("run_name", rid)),
        "config": orjson.loads(cfg.get("config", "{}")),
        "status": "stale"
        if state.get("status") == "running"
        and shared_info
        and not shared_info["active_count"]
        and not shared_info["finish_requested"]
        else state.get("status", "unknown"),
        "shared": shared_info,
        "exit_code": state.get("exit_code"),
        "last_step": raw.get("last_step"),
        "last_timestamp": raw.get("last_timestamp"),
        "row_count": raw.get("n", 0),
        "total_bytes": total_bytes,
        "revision": revision,
        "summary": clean(summary),
        "tags": orjson.loads(state.get("tags", "[]")),
        "notes": state.get("notes", ""),
        "groups": group_ids,
        "source": state.get("source", "trackio"),
        "provenance": orjson.loads(state.get("provenance", "{}")),
    }


def batch_run_detail_extras(
    project: str,
    run_ids: list[str],
    *,
    shared_run_ids: list[str] = [],
) -> dict[str, dict[str, Any]]:
    """Batch-fetch `origins`, `attempts`, and full `shared` metadata for specific runs."""
    if not run_ids:
        return {}
    unique_ids = list(dict.fromkeys(run_ids))
    out: dict[str, dict[str, Any]] = {
        rid: {"origins": [], "attempts": []} for rid in unique_ids
    }
    with db(project, readonly=True) as conn:
        for i in range(0, len(unique_ids), 500):
            chunk = unique_ids[i : i + 500]
            marks = ",".join("?" for _ in chunk)
            for r in conn.execute(
                f"SELECT run_id,metric_key,file,line FROM vis_metric_origins WHERE run_id IN ({marks})",
                chunk,
            ):
                out[r["run_id"]]["origins"].append(
                    {
                        "metric_key": r["metric_key"],
                        "file": r["file"],
                        "line": r["line"],
                    }
                )
            for r in conn.execute(
                f"SELECT * FROM vis_run_attempts WHERE run_id IN ({marks}) ORDER BY id",
                chunk,
            ):
                out[r["run_id"]]["attempts"].append(
                    {
                        "id": r["id"],
                        "started_at": r["started_at"],
                        "provenance": orjson.loads(r["provenance"]),
                    }
                )
        if shared_run_ids:
            from visml.shared import describe

            for rid in dict.fromkeys(shared_run_ids):
                if rid in out:
                    out[rid]["shared"] = describe(conn, rid)
    return out


def run_detail(project, rid):
    db_id = _db_identity(project)
    root = Path(db_id[0]).parent
    summary_checkpoints: list[dict[str, Any]] = []
    legacy_latest_updates: list[tuple[str, int, int, int, int, bytes]] = []
    agg_meta_updates: list[tuple[Any, ...]] = []
    prov = query_cache.Provenance("", 0, "")
    tracker_ready = False
    with db(project, readonly=True) as conn:
        conn.execute("BEGIN")
        prov = _source_provenance(conn, db_id)
        cfg_row = conn.execute(
            "SELECT * FROM configs WHERE run_id=?", (rid,)
        ).fetchone()
        state_row = conn.execute(
            "SELECT * FROM vis_run_state WHERE run_id=?", (rid,)
        ).fetchone()
        rev_row = conn.execute(
            "SELECT revision FROM vis_data_revisions WHERE run_id=?", (rid,)
        ).fetchone()
        run_rev = int(rev_row[0]) if rev_row else 0
        run_gen = read_run_instance_generations(conn, [rid]).get(rid, 0)
        tracker_ready = bool(facts.tracked_schema(conn))
        mut_row = (
            conn.execute(
                "SELECT mutation_seq FROM vis_metrics_mutations WHERE run_id=?",
                (rid,),
            ).fetchone()
            if tracker_ready
            else None
        )
        run_mut = int(mut_row[0]) if mut_row else 0

        sc = (
            query_cache.read_single_run_meta(root, project, prov, rid)
            if prov.valid and tracker_ready
            else {}
        )
        raw: dict[str, Any] | None = None
        sc_agg = sc.get("agg_meta")
        if (
            tracker_ready
            and sc_agg is not None
            and run_rev > 0
            and sc_agg["generation"] == run_gen
            and sc_agg["revision"] == run_rev
            and sc_agg["mutation_seq"] == run_mut
        ):
            if sc_agg["row_count"] > 0:
                raw = {
                    "run_id": rid,
                    "n": sc_agg["row_count"],
                    "last_step": sc_agg["last_step"],
                    "min_id": sc_agg["min_id"],
                    "max_id": sc_agg["max_id"],
                    "run_name": sc_agg["run_name"],
                    "last_timestamp": sc_agg["last_timestamp"],
                }
        else:
            raw = _scan_single_run_agg(conn, rid)
            if tracker_ready and (raw is not None or run_rev > 0):
                agg_meta_updates.append(
                    (
                        rid,
                        run_gen,
                        run_rev,
                        int(raw["n"]) if raw else 0,
                        raw.get("last_step") if raw else None,
                        raw.get("min_id") if raw else None,
                        raw.get("max_id") if raw else None,
                        raw.get("run_name") if raw else None,
                        raw.get("last_timestamp") if raw else None,
                        run_mut,
                    )
                )

        if cfg_row is None and state_row is None and raw is None:
            raise FileNotFoundError(f"Run not found: {rid}")

        cfg = dict(cfg_row) if cfg_row is not None else {}
        state = dict(state_row) if state_row is not None else {}
        summary: dict[str, Any] = {}
        if state_row is not None:
            from visml.committed_summary import summary_at_snapshot_with_checkpoint

            merged_summary, cp = summary_at_snapshot_with_checkpoint(
                conn,
                state,
                external_checkpoint=sc.get("summary_checkpoint"),
                run_revision=run_rev,
                run_generation=run_gen,
                tracker_ready=tracker_ready,
                mutation_seq=run_mut,
                max_metric_id=raw.get("max_id") if raw else None,
            )
            summary = merged_summary
            if cp is not None:
                summary_checkpoints.append(cp)
        elif raw is not None:
            saved = sc.get("legacy_latest")
            start_id = 0
            acc: dict[str, Any] = {}
            reused_legacy = False
            if (
                tracker_ready
                and saved is not None
                and saved["generation"] == run_gen
                and saved["mutation_seq"] == run_mut
                and saved["revision"] <= run_rev
            ):
                start_id = int(saved["last_rowid"])
                acc = dict(saved["payload"])
                reused_legacy = True
            last_id = start_id
            folded = 0
            exact_legacy = (
                reused_legacy
                and saved is not None
                and run_rev > 0
                and saved["revision"] == run_rev
            )
            if not exact_legacy:
                for row_id, raw_metrics in conn.execute(
                    "SELECT id, metrics FROM metrics WHERE run_id=? AND id>? ORDER BY id",
                    (rid, start_id),
                ):
                    read_guard.check_cancelled()
                    last_id = int(row_id)
                    folded += 1
                    acc.update(orjson.loads(raw_metrics))
            summary = acc
            if tracker_ready and (folded > 0 or not reused_legacy):
                legacy_latest_updates.append(
                    (rid, run_gen, run_rev, last_id, run_mut, orjson.dumps(acc))
                )

        group_ids = [
            r[0]
            for r in conn.execute(
                "SELECT group_id FROM vis_group_runs WHERE run_id=?", (rid,)
            )
        ]
        sc_bytes = sc.get("run_bytes")
        total_bytes = (
            sc_bytes[1] if sc_bytes is not None and sc_bytes[0] == run_gen else 0
        )

        shared_brief = None
        shared_full = None
        if state.get("source") == "sdk-shared":
            from visml.shared import describe

            shared_brief = describe(conn, rid, full=False)
            shared_full = describe(conn, rid)

        row = _build_run_row(
            rid=rid,
            raw=raw or {},
            cfg=cfg,
            state=state,
            summary=summary,
            shared_info=shared_brief,
            total_bytes=total_bytes,
            revision=run_rev,
            group_ids=group_ids,
        )
        row["origins"] = [
            dict(r)
            for r in conn.execute(
                "SELECT metric_key,file,line FROM vis_metric_origins WHERE run_id=?",
                (rid,),
            )
        ]
        if shared_full is not None:
            row["shared"] = shared_full
        row["attempts"] = [
            {
                "id": r["id"],
                "started_at": r["started_at"],
                "provenance": orjson.loads(r["provenance"]),
            }
            for r in conn.execute(
                "SELECT * FROM vis_run_attempts WHERE run_id=? ORDER BY id", (rid,)
            )
        ]
    if (
        tracker_ready
        and prov.valid
        and (agg_meta_updates or summary_checkpoints or legacy_latest_updates)
    ):
        query_cache.publish_runs_bundle(
            root,
            project,
            prov,
            agg_meta_updates=agg_meta_updates,
            summary_checkpoints=summary_checkpoints,
            legacy_latest_updates=legacy_latest_updates,
        )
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
    if not isinstance(sort_by, str) or not sort_by:
        raise ValueError("sort_by must be a non-empty string")
    norm_filters: list[tuple[str, str, Any]] = []
    if filters is not None:
        if not isinstance(filters, list) or len(filters) > 30:
            raise ValueError("filters must be a list of at most 30 rules")
        for f in filters:
            if not isinstance(f, dict):
                raise ValueError("Each filter rule must be an object")
            key = f.get("field")
            op = f.get("op")
            want = f.get("value")
            if not isinstance(key, str) or not key.strip():
                raise ValueError("Filter rule requires a non-empty string 'field'")
            if not isinstance(op, str) or op not in (
                "eq",
                "ne",
                "gt",
                "gte",
                "lt",
                "lte",
                "in",
                "contains",
                "exists",
            ):
                raise ValueError(f"Unsupported filter: {op}")
            if op == "in" and not isinstance(want, (list, tuple, set, str)):
                raise ValueError("Filter op 'in' requires a list or string value")
            norm_filters.append((key, op, want))
    result = runs(project)
    if group_id:
        result = [r for r in result if group_id in r["groups"]]
    for key, op, want in norm_filters:

        def match(r, _key=key, _op=op, _want=want):
            got = field(r, _key)
            if _op == "exists":
                return (got is not None) == bool(_want)
            if _op == "eq":
                return got == _want
            if _op == "ne":
                return got != _want
            if _op == "in":
                if isinstance(_want, str):
                    return isinstance(got, str) and got in _want
                try:
                    return got in _want
                except TypeError:
                    return False
            if _op == "contains":
                if got is None:
                    return False
                if isinstance(got, str):
                    return isinstance(_want, str) and _want in got
                if isinstance(got, (list, tuple, set, dict)):
                    try:
                        return _want in got
                    except TypeError:
                        return False
                return False
            if (
                got is None
                or _want is None
                or isinstance(got, bool)
                or isinstance(_want, bool)
            ):
                return False
            if isinstance(got, (int, float)) and isinstance(_want, (int, float)):
                pass
            elif isinstance(got, str) and isinstance(_want, str):
                pass
            else:
                return False
            return {
                "gt": lambda: got > _want,
                "gte": lambda: got >= _want,
                "lt": lambda: got < _want,
                "lte": lambda: got <= _want,
            }[_op]()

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


def _is_contiguous_bounds(bounds: tuple[int, int, int] | None) -> bool:
    if bounds is None:
        return False
    min_id, max_id, row_count = bounds
    return max_id >= min_id > 0 and (max_id - min_id + 1) <= max(row_count * 4, 10_000)


def _fold_catalog_row(
    keys: dict[str, list[int]],
    raw_metrics: Any,
    loads: Any,
    nonfinite_strs: frozenset[str],
) -> int:
    byte_len = len(raw_metrics) if isinstance(raw_metrics, (str, bytes)) else 0
    parsed = loads(raw_metrics)
    if type(parsed) is not dict:
        return byte_len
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
    return byte_len


def _scan_run_catalog_rows(
    conn,
    rid: str,
    *,
    after_id: int = 0,
    seed_keys: dict[str, list[int]] | None = None,
    seed_rows: int = 0,
    seed_bytes: int = 0,
    bounds: tuple[int, int, int] | None = None,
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
    elif _is_contiguous_bounds(bounds) and bounds is not None:
        # Pure sequential primary-key leaf scan; avoids secondary-index hopping.
        cursor = conn.execute(
            "SELECT id, metrics FROM metrics NOT INDEXED "
            "WHERE id BETWEEN ? AND ? AND run_id=? ORDER BY id",
            (bounds[0], bounds[1], rid),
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
            total_bytes += _fold_catalog_row(keys, raw_metrics, loads, nonfinite_strs)
    return last_id, row_count, total_bytes, keys


def _scan_interleaved_catalog_rows(
    conn,
    target_rids: set[str],
    min_id: int,
    max_id: int,
) -> dict[str, tuple[int, int, int, dict[str, list[int]]]]:
    """Scan multiple interleaved cold runs in one sequential primary-key table pass."""
    states: dict[str, list[Any]] = {rid: [0, 0, 0, {}] for rid in target_rids}
    loads = orjson.loads
    nonfinite_strs = _NONFINITE_STRS
    cursor = conn.execute(
        "SELECT id, run_id, metrics FROM metrics NOT INDEXED "
        "WHERE id BETWEEN ? AND ? ORDER BY id",
        (min_id, max_id),
    )
    while True:
        read_guard.check_cancelled()
        batch = cursor.fetchmany(2048)
        if not batch:
            break
        for rec_id, rid, raw_metrics in batch:
            st = states.get(rid)
            if st is None:
                continue
            if rec_id > st[0]:
                st[0] = rec_id
            st[1] += 1
            st[2] += _fold_catalog_row(st[3], raw_metrics, loads, nonfinite_strs)
    return {rid: (st[0], st[1], st[2], st[3]) for rid, st in states.items()}


def _build_catalog_entries(
    keys_by_run: dict[str, dict[str, list[int]]],
) -> list[dict[str, Any]]:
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
    return [
        {
            "key": v["key"],
            "section": v["section"],
            "runs": sorted(v["runs"]),
            "count": v["count"],
            "numeric": v["has_numeric"] and not v["has_non_numeric"],
        }
        for _, v in sorted(entries.items())
    ]


def _read_catalog_header(conn, db_id: tuple[str, int]):
    prov = _source_provenance(conn, db_id)
    revisions = {
        r[0]: int(r[1])
        for r in conn.execute(
            "SELECT run_id,revision FROM vis_data_revisions ORDER BY run_id"
        )
    }
    # Only fall back to scanning `metrics` if `vis_data_revisions` is empty
    # (unmigrated raw Trackio DBs); never scan `metrics` on the hot cache-hit path.
    if not revisions and conn.execute("SELECT 1 FROM metrics LIMIT 1").fetchone():
        for (rid,) in conn.execute("SELECT DISTINCT run_id FROM metrics"):
            read_guard.check_cancelled()
            revisions.setdefault(rid, 0)
    generations = read_run_instance_generations(conn, list(revisions))
    tracker_ready, mut_seqs = _read_mutation_seqs(conn)
    watermark = digest(
        [(rid, rev, generations.get(rid, 0)) for rid, rev in sorted(revisions.items())]
    )
    mem_key = ("catalog", db_id, prov.db_instance, watermark)
    return prov, revisions, generations, tracker_ready, mut_seqs, watermark, mem_key


def catalog(project):
    db_id = _db_identity(project)
    root = Path(db_id[0]).parent

    # Fast cache-hit path (zero gate/bulkhead contention, releases source DB promptly).
    with db(project, readonly=True) as conn:
        conn.execute("BEGIN")
        prov, _revs, _gens, tracker_ready, _muts, watermark, mem_key = (
            _read_catalog_header(conn, db_id)
        )
        mem_hit = _query_mem_get(mem_key)
        if mem_hit is not None:
            return mem_hit
        if prov.valid and tracker_ready:
            blob_hit = query_cache.read_blob(root, project, prov, "catalog", watermark)
            if blob_hit is not None:
                _query_mem_put(mem_key, blob_hit)
                return blob_hit
        gate_instance = prov.db_instance

    # Cold / stale path: coalesce per-project builds via singleflight so parallel
    # workspace boot endpoints (metrics/catalog + layouts/runs) never duplicate
    # multi-GB scans, and isolate under the shared heavy-scan bulkhead.
    with _CATALOG_GATE.acquire((db_id, gate_instance)):
        with db(project, readonly=True) as conn:
            conn.execute("BEGIN")
            prov, _revs, _gens, tracker_ready, _muts, watermark, mem_key = (
                _read_catalog_header(conn, db_id)
            )
            mem_hit = _query_mem_get(mem_key)
            if mem_hit is not None:
                return mem_hit
            if prov.valid and tracker_ready:
                blob_hit = query_cache.read_blob(
                    root, project, prov, "catalog", watermark
                )
                if blob_hit is not None:
                    _query_mem_put(mem_key, blob_hit)
                    return blob_hit

        with read_guard.HEAVY_SCAN_BULKHEAD.acquire():
            updated_meta: list[tuple[str, int, int, int, int, int, int]] = []
            updated_keys: dict[str, dict[str, list[int]]] = {}
            deleted_runs: list[str] = []
            flushed_rows = 0
            last_flush = time.monotonic()
            progress_active = False
            progress_runs_done = 0
            progress_runs_total = 0
            progress_rows_scanned = 0
            progress_rows_total: int | None = None
            last_progress_emit = 0.0

            def _emit_catalog_progress(*, force: bool = False) -> None:
                nonlocal last_progress_emit
                if not progress_active:
                    return
                now = time.monotonic()
                if not force and (now - last_progress_emit) < 0.2:
                    return
                last_progress_emit = now
                indexing.update(
                    project,
                    "catalog",
                    runs_done=progress_runs_done,
                    runs_total=progress_runs_total,
                    rows_scanned=progress_rows_scanned,
                    rows_total=progress_rows_total,
                )

            try:
                with db(project, readonly=True, streaming_scan=True) as conn:
                    conn.execute("BEGIN")
                    (
                        prov,
                        revisions,
                        generations,
                        tracker_ready,
                        mut_seqs,
                        watermark,
                        mem_key,
                    ) = _read_catalog_header(conn, db_id)
                    mem_hit = _query_mem_get(mem_key)
                    if mem_hit is not None:
                        return mem_hit

                    sidecar = (
                        query_cache.read_catalog_bundle(root, project, prov, watermark)
                        if prov.valid and tracker_ready
                        else {
                            "blob": None,
                            "meta_by_run": {},
                            "keys_by_run": {},
                            "agg_bounds": {},
                        }
                    )
                    if sidecar["blob"] is not None:
                        parsed = sidecar["blob"]
                        _query_mem_put(mem_key, parsed)
                        return parsed

                    meta_by_run: dict[str, tuple[int, int, int, int, int, int]] = (
                        sidecar["meta_by_run"]
                    )
                    keys_by_run: dict[str, dict[str, list[int]]] = sidecar[
                        "keys_by_run"
                    ]
                    raw_agg_bounds: dict[str, tuple[int, int, int, int, int, int]] = (
                        sidecar.get("agg_bounds", {})
                    )
                    agg_bounds: dict[str, tuple[int, int, int]] = {}
                    for rid, (
                        ag_gen,
                        ag_rev,
                        ag_mut,
                        mn,
                        mx,
                        cnt,
                    ) in raw_agg_bounds.items():
                        rev = revisions.get(rid, 0)
                        if (
                            tracker_ready
                            and rev > 0
                            and ag_gen == generations.get(rid, 0)
                            and ag_rev == rev
                            and ag_mut == mut_seqs.get(rid, 0)
                        ):
                            agg_bounds[rid] = (mn, mx, cnt)

                    pending_cold: list[str] = []
                    pending_incremental: list[str] = []
                    for rid, rev in revisions.items():
                        read_guard.check_cancelled()
                        meta = meta_by_run.get(rid)
                        run_gen = generations.get(rid, 0)
                        run_mut = mut_seqs.get(rid, 0)
                        if (
                            meta is not None
                            and tracker_ready
                            and rev > 0
                            and meta[0] == run_gen
                            and meta[1] == rev
                            and meta[5] == run_mut
                        ):
                            continue
                        can_incremental = (
                            meta is not None
                            and tracker_ready
                            and meta[0] == run_gen
                            and 0 < meta[1] < rev
                            and meta[2] > 0
                            and meta[3] > 0
                            and meta[5] == run_mut
                        )
                        if can_incremental:
                            pending_incremental.append(rid)
                        else:
                            pending_cold.append(rid)

                    progress_runs_total = len(revisions)
                    progress_runs_done = (
                        progress_runs_total
                        - len(pending_incremental)
                        - len(pending_cold)
                    )
                    if pending_cold:
                        progress_active = True
                        _emit_catalog_progress(force=True)

                    def _record_run(
                        rid: str,
                        last_id: int,
                        row_count: int,
                        total_bytes: int,
                        rkeys: dict[str, list[int]],
                        scanned_rows: int,
                    ) -> None:
                        nonlocal flushed_rows, last_flush
                        nonlocal progress_runs_done, progress_rows_scanned
                        keys_by_run[rid] = rkeys
                        run_gen = generations.get(rid, 0)
                        run_mut = mut_seqs.get(rid, 0)
                        rev = revisions[rid]
                        updated_meta.append(
                            (
                                rid,
                                run_gen,
                                rev,
                                last_id,
                                row_count,
                                total_bytes,
                                run_mut,
                            )
                        )
                        updated_keys[rid] = rkeys
                        flushed_rows += scanned_rows
                        progress_runs_done += 1
                        progress_rows_scanned += scanned_rows
                        _emit_catalog_progress()
                        now = time.monotonic()
                        if (
                            tracker_ready
                            and prov.valid
                            and updated_meta
                            and (
                                flushed_rows >= _CATALOG_CHECKPOINT_ROWS
                                or (
                                    flushed_rows > 0
                                    and now - last_flush
                                    >= _CATALOG_CHECKPOINT_INTERVAL_S
                                )
                            )
                        ):
                            query_cache.publish_catalog_progress(
                                root,
                                project,
                                prov,
                                updated_meta=updated_meta,
                                updated_keys=updated_keys,
                            )
                            updated_meta.clear()
                            updated_keys.clear()
                            flushed_rows = 0
                            last_flush = now

                    # 1. Incremental appends (fast index tail scans).
                    for rid in pending_incremental:
                        read_guard.check_cancelled()
                        meta = meta_by_run[rid]
                        _, _, prev_last_id, prev_rows, prev_bytes, _ = meta
                        last_id, row_count, total_bytes, rkeys = _scan_run_catalog_rows(
                            conn,
                            rid,
                            after_id=prev_last_id,
                            seed_keys=keys_by_run.get(rid),
                            seed_rows=prev_rows,
                            seed_bytes=prev_bytes,
                        )
                        _record_run(
                            rid,
                            last_id,
                            row_count,
                            total_bytes,
                            rkeys,
                            max(0, row_count - prev_rows),
                        )

                    # 2. Cold runs: try columnar first; collect remaining non-columnar runs.
                    non_columnar_cold: list[str] = []
                    for rid in pending_cold:
                        read_guard.check_cancelled()
                        run_mut = mut_seqs.get(rid, 0)
                        col_hit = (
                            columnar.read_run_catalog(conn, rid, mut_seq=run_mut)
                            if tracker_ready
                            else None
                        )
                        if col_hit is not None:
                            col_last_id, col_rows, col_bytes, col_keys = col_hit
                            max_row = conn.execute(
                                "SELECT MAX(id) FROM metrics WHERE run_id=?", (rid,)
                            ).fetchone()
                            actual_max_id = int(max_row[0] or 0) if max_row else 0
                            if actual_max_id <= col_last_id:
                                last_id, row_count, total_bytes, rkeys = (
                                    col_last_id,
                                    col_rows,
                                    col_bytes,
                                    col_keys,
                                )
                                scanned = 0
                            else:
                                last_id, row_count, total_bytes, rkeys = (
                                    _scan_run_catalog_rows(
                                        conn,
                                        rid,
                                        after_id=col_last_id,
                                        seed_keys=col_keys,
                                        seed_rows=col_rows,
                                        seed_bytes=col_bytes,
                                    )
                                )
                                scanned = max(0, row_count - col_rows)
                            _record_run(
                                rid, last_id, row_count, total_bytes, rkeys, scanned
                            )
                        else:
                            non_columnar_cold.append(rid)

                    # 3. Non-columnar cold runs: resolve PK bounds from covering index
                    #    so contiguous runs scan sequentially in physical PK order and
                    #    multiple interleaved runs share one single sequential table pass.
                    if non_columnar_cold:
                        missing_bounds = [
                            rid for rid in non_columnar_cold if rid not in agg_bounds
                        ]
                        if missing_bounds:
                            if len(missing_bounds) >= 4:
                                for r in conn.execute(
                                    "SELECT run_id, COUNT(*), MIN(id), MAX(id) "
                                    "FROM metrics GROUP BY run_id"
                                ):
                                    read_guard.check_cancelled()
                                    if r[1] and r[2] is not None and r[3] is not None:
                                        agg_bounds[r[0]] = (
                                            int(r[2]),
                                            int(r[3]),
                                            int(r[1]),
                                        )
                            else:
                                for rid in missing_bounds:
                                    read_guard.check_cancelled()
                                    r = conn.execute(
                                        "SELECT COUNT(*), MIN(id), MAX(id) "
                                        "FROM metrics WHERE run_id=?",
                                        (rid,),
                                    ).fetchone()
                                    if (
                                        r
                                        and r[0]
                                        and r[1] is not None
                                        and r[2] is not None
                                    ):
                                        agg_bounds[rid] = (
                                            int(r[1]),
                                            int(r[2]),
                                            int(r[0]),
                                        )

                        progress_rows_total = progress_rows_scanned + sum(
                            agg_bounds[rid][2]
                            for rid in non_columnar_cold
                            if rid in agg_bounds
                        )
                        _emit_catalog_progress(force=True)

                        contiguous_cold: list[
                            tuple[int, str, tuple[int, int, int]]
                        ] = []
                        interleaved_cold: list[str] = []
                        empty_cold: list[str] = []
                        for rid in non_columnar_cold:
                            b = agg_bounds.get(rid)
                            if b is None or b[2] == 0:
                                empty_cold.append(rid)
                            elif _is_contiguous_bounds(b):
                                contiguous_cold.append((b[0], rid, b))
                            else:
                                interleaved_cold.append(rid)

                        for rid in empty_cold:
                            _record_run(rid, 0, 0, 0, {}, 0)

                        # Scan contiguous runs in ascending min_id order for linear disk I/O.
                        contiguous_cold.sort(key=lambda item: item[0])
                        for _, rid, b in contiguous_cold:
                            read_guard.check_cancelled()
                            last_id, row_count, total_bytes, rkeys = (
                                _scan_run_catalog_rows(conn, rid, bounds=b)
                            )
                            _record_run(
                                rid, last_id, row_count, total_bytes, rkeys, row_count
                            )

                        if len(interleaved_cold) >= 2:
                            lo = min(agg_bounds[rid][0] for rid in interleaved_cold)
                            hi = max(agg_bounds[rid][1] for rid in interleaved_cold)
                            batch_res = _scan_interleaved_catalog_rows(
                                conn, set(interleaved_cold), lo, hi
                            )
                            for rid in interleaved_cold:
                                last_id, row_count, total_bytes, rkeys = batch_res[rid]
                                _record_run(
                                    rid,
                                    last_id,
                                    row_count,
                                    total_bytes,
                                    rkeys,
                                    row_count,
                                )
                        else:
                            for rid in interleaved_cold:
                                read_guard.check_cancelled()
                                last_id, row_count, total_bytes, rkeys = (
                                    _scan_run_catalog_rows(conn, rid)
                                )
                                _record_run(
                                    rid,
                                    last_id,
                                    row_count,
                                    total_bytes,
                                    rkeys,
                                    row_count,
                                )

                    deleted_runs = [rid for rid in meta_by_run if rid not in revisions]
                    for rid in deleted_runs:
                        keys_by_run.pop(rid, None)

                    result = _build_catalog_entries(keys_by_run)

                # Persist remaining per-run index entries & final catalog blob to sidecar DB.
                read_guard.check_cancelled()
                if tracker_ready and prov.valid:
                    query_cache.publish_catalog_bundle(
                        root,
                        project,
                        prov,
                        watermark=watermark,
                        result_bytes=orjson.dumps(result),
                        updated_meta=updated_meta,
                        updated_keys=updated_keys,
                        deleted_runs=deleted_runs,
                    )
                _query_mem_put(mem_key, result)
                return result
            finally:
                if progress_active:
                    indexing.finish(project, "catalog")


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
    seed_stats: tuple[int, float | None, float | None, float] | None = None,
) -> dict[str, Any]:
    # Bias-corrected EMA over all prior raw observations; never smooth sparse downsampled data.
    # Compute exact statistics and select/downsample over compact tuples before materializing dicts.
    selected: list[tuple[Any, ...]] = []
    last, n = 0.0, 0
    if seed_stats is not None:
        stat_count, stat_min, stat_max, stat_sum = seed_stats
    else:
        stat_count = 0
        stat_min = None
        stat_max = None
        stat_sum = 0.0
    for x, y, step, rec_id, ts, nonfinite, prod in source:
        in_range = range_lo is None or range_hi is None or (range_lo <= x <= range_hi)
        y_is_finite = (
            isinstance(y, (int, float)) and not isinstance(y, bool) and math.isfinite(y)
        )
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


def _finalize_columnar_series_numpy(
    rid: str,
    key: str,
    rev: int,
    chunks: list[tuple[Any, ...]],
    tail_tuples: list[tuple[Any, ...]],
    *,
    x_axis: str,
    aux_key_name: str | None,
    aux_arrays: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray | None]],
    range_lo: float | None,
    range_hi: float | None,
    max_points: int,
    smooth: float,
    after: int,
    raw: bool,
    seed_stats: tuple[int, float | None, float | None, float] | None = None,
) -> dict[str, Any] | None:
    """Vectorized NumPy fast-path for finite columnar chunks (+ optional small numeric tail).

    Returns `None` when any chunk or tail row requires the general Python tuple path
    (e.g., `None`, `NaN`/`Infinity`, or >2^53 JSON-encoded integers).
    """
    if aux_key_name is not None and aux_key_name not in aux_arrays:
        return None
    unpacked = metric_projection.unpack_chunks_numpy(chunks, cursor_id=0)
    if unpacked is None:
        return None
    ids_arr, steps_arr, vals_arr, y_is_int = unpacked

    x_is_int: np.ndarray | None = None
    if aux_key_name is not None:
        a_ids, a_vals, a_is_int = aux_arrays[aux_key_name]
        valid, x_arr, x_is_int = metric_projection.align_aux_x(
            ids_arr, a_ids, a_vals, a_is_int
        )
        if not bool(np.all(valid)):
            ids_arr = ids_arr[valid]
            steps_arr = steps_arr[valid]
            vals_arr = vals_arr[valid]
            if y_is_int is not None:
                y_is_int = y_is_int[valid]
    elif x_axis == "record":
        x_arr = ids_arr
    else:
        x_arr = steps_arr

    tail_meta: dict[int, tuple[str, str | None]] = {}
    if tail_tuples:
        t_ids_l: list[int] = []
        t_steps_l: list[int] = []
        t_vals_l: list[float] = []
        t_x_l: list[float] = []
        t_y_int_l: list[bool] = []
        t_x_int_l: list[bool] = []
        any_t_y_int = False
        any_t_x_int = False
        for tx, ty, tstep, tid, tts, tnf, tprod in tail_tuples:
            if tnf is not None:
                return None
            if (
                not isinstance(ty, (int, float))
                or isinstance(ty, bool)
                or not math.isfinite(ty)
            ):
                return None
            if (
                not isinstance(tx, (int, float))
                or isinstance(tx, bool)
                or not math.isfinite(tx)
            ):
                return None
            if (
                isinstance(ty, int) and not isinstance(ty, bool) and abs(ty) > (1 << 53)
            ) or (
                isinstance(tx, int) and not isinstance(tx, bool) and abs(tx) > (1 << 53)
            ):
                return None
            tid_i = int(tid)
            t_ids_l.append(tid_i)
            t_steps_l.append(int(tstep))
            t_vals_l.append(float(ty))
            t_x_l.append(float(tx))
            yi = type(ty) is int
            xi = type(tx) is int
            t_y_int_l.append(yi)
            t_x_int_l.append(xi)
            if yi:
                any_t_y_int = True
            if xi:
                any_t_x_int = True
            if tts or tprod is not None:
                tail_meta[tid_i] = (str(tts or ""), tprod)

        t_ids_arr = np.asarray(t_ids_l, dtype=np.int64)
        t_steps_arr = np.asarray(t_steps_l, dtype=np.int64)
        t_vals_arr = np.asarray(t_vals_l, dtype=np.float64)
        if aux_key_name is None:
            t_x_arr = t_ids_arr if x_axis == "record" else t_steps_arr
        else:
            t_x_arr = np.asarray(t_x_l, dtype=np.float64)

        if ids_arr.size == 0:
            ids_arr = t_ids_arr
            steps_arr = t_steps_arr
            vals_arr = t_vals_arr
            x_arr = t_x_arr
            y_is_int = np.asarray(t_y_int_l, dtype=np.bool_) if any_t_y_int else None
            x_is_int = (
                np.asarray(t_x_int_l, dtype=np.bool_)
                if aux_key_name is not None and any_t_x_int
                else None
            )
        else:
            base_n = int(ids_arr.size)
            ids_arr = np.concatenate((ids_arr, t_ids_arr))
            steps_arr = np.concatenate((steps_arr, t_steps_arr))
            vals_arr = np.concatenate((vals_arr, t_vals_arr))
            x_arr = np.concatenate((x_arr, t_x_arr))
            if y_is_int is not None or any_t_y_int:
                left_yi = (
                    y_is_int
                    if y_is_int is not None
                    else np.zeros(base_n, dtype=np.bool_)
                )
                y_is_int = np.concatenate(
                    (left_yi, np.asarray(t_y_int_l, dtype=np.bool_))
                )
            if aux_key_name is not None and (x_is_int is not None or any_t_x_int):
                left_xi = (
                    x_is_int
                    if x_is_int is not None
                    else np.zeros(base_n, dtype=np.bool_)
                )
                x_is_int = np.concatenate(
                    (left_xi, np.asarray(t_x_int_l, dtype=np.bool_))
                )

    if seed_stats is not None:
        stat_count, stat_min, stat_max, stat_sum = seed_stats
    else:
        stat_count = 0
        stat_min = None
        stat_max = None
        stat_sum = 0.0

    if vals_arr.size == 0:
        return {
            "run_id": rid,
            "metric_key": key,
            "revision": rev,
            "points": [],
            "original_count": 0,
            "downsampled": False,
            "algorithm": "none",
            "next_cursor": None,
            "statistics": {
                "count": stat_count,
                "min": stat_min,
                "max": stat_max,
                "mean": stat_sum / stat_count if stat_count else None,
            },
        }

    if range_lo is not None and range_hi is not None:
        in_range: np.ndarray | None = (x_arr >= range_lo) & (x_arr <= range_hi)
    else:
        in_range = None

    vals_for_stats = vals_arr[in_range] if in_range is not None else vals_arr
    if vals_for_stats.size > 0:
        stat_count += int(vals_for_stats.size)
        stat_sum += float(vals_for_stats.sum())
        c_min = float(vals_for_stats.min())
        c_max = float(vals_for_stats.max())
        if stat_min is None or c_min < stat_min:
            stat_min = c_min
        if stat_max is None or c_max > stat_max:
            stat_max = c_max

    if smooth > 0.0:
        out_y_arr = metric_projection.numpy_ema(vals_arr, smooth)
        raw_y_arr: np.ndarray | None = vals_arr
    else:
        out_y_arr = vals_arr
        raw_y_arr = None

    if raw and after > 0:
        after_mask = ids_arr > after
        sel_mask: np.ndarray | None = (
            after_mask if in_range is None else (in_range & after_mask)
        )
    else:
        sel_mask = in_range

    if sel_mask is not None and not bool(np.all(sel_mask)):
        sel_x = x_arr[sel_mask]
        sel_y = out_y_arr[sel_mask]
        sel_steps = steps_arr[sel_mask]
        sel_ids = ids_arr[sel_mask]
        sel_raw_y = raw_y_arr[sel_mask] if raw_y_arr is not None else None
        sel_x_int = x_is_int[sel_mask] if x_is_int is not None else None
        sel_y_int = y_is_int[sel_mask] if y_is_int is not None else None
    else:
        sel_x = x_arr
        sel_y = out_y_arr
        sel_steps = steps_arr
        sel_ids = ids_arr
        sel_raw_y = raw_y_arr
        sel_x_int = x_is_int
        sel_y_int = y_is_int

    total = int(sel_ids.size)
    if total == 0:
        return {
            "run_id": rid,
            "metric_key": key,
            "revision": rev,
            "points": [],
            "original_count": 0,
            "downsampled": False,
            "algorithm": "none",
            "next_cursor": None,
            "statistics": {
                "count": stat_count,
                "min": stat_min,
                "max": stat_max,
                "mean": stat_sum / stat_count if stat_count else None,
            },
        }

    if raw:
        take = min(total, max_points)
        picks = list(range(take))
        cursor: int | None = int(sel_ids[take - 1]) if take < total else None
    else:
        picks = metric_projection.numpy_minmax_indices(sel_y, max_points)
        cursor = None

    shown: list[dict[str, Any]] = []
    for idx in picks:
        rec_id = int(sel_ids[idx])
        rec_step = int(sel_steps[idx])
        if aux_key_name is None:
            x_out: Any = rec_id if x_axis == "record" else rec_step
        elif sel_x_int is not None and bool(sel_x_int[idx]):
            x_out = int(sel_x[idx])
        else:
            x_out = float(sel_x[idx])
        if smooth > 0.0:
            y_out: Any = float(sel_y[idx])
        elif sel_y_int is not None and bool(sel_y_int[idx]):
            y_out = int(sel_y[idx])
        else:
            y_out = float(sel_y[idx])
        meta = tail_meta.get(rec_id)
        point: dict[str, Any] = {
            "x": x_out,
            "y": y_out,
            "step": rec_step,
            "record_id": rec_id,
            "timestamp": meta[0] if meta is not None else "",
        }
        if meta is not None and meta[1] is not None:
            point["producer_id"] = meta[1]
        if sel_raw_y is not None:
            point["raw_y"] = (
                int(sel_raw_y[idx])
                if sel_y_int is not None and bool(sel_y_int[idx])
                else float(sel_raw_y[idx])
            )
        shown.append(point)

    return {
        "run_id": rid,
        "metric_key": key,
        "revision": rev,
        "points": shown,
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
    requested: frozenset[str] | None = None,
    include_producers: bool = False,
    extra_key_budget: int = 0,
) -> dict[str, tuple[int, int, float | None, float | None, float, list[list[Any]]]]:
    return metric_projection.extract_run_series_cache(
        conn,
        rid,
        x_axis=x_axis,
        run_defs=run_defs,
        bounds=bounds,
        requested=requested,
        streaming_run_threshold=_STREAMING_RUN_THRESHOLD,
        include_producers=include_producers,
        extra_key_budget=extra_key_budget,
    )


_extract_run_series_cache._supports_extra_key_budget = True  # type: ignore[attr-defined]


def _get_or_build_run_series(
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
    source: facts.SeriesSource | None,
    publish_budget: series_cache.PublishBudget,
    include_producers: bool = False,
) -> dict[str, dict[str, Any]]:
    return metric_projection.get_or_build_run_series(
        db_id,
        conn,
        rid,
        x_axis,
        rev,
        run_defs,
        metric_keys,
        max_points,
        bounds,
        source=source,
        extract_fn=_extract_run_series_cache,
        incremental_max_delta=_SERIES_INCREMENTAL_MAX_DELTA,
        publish_budget=publish_budget,
        include_producers=include_producers,
    )


def _run_query_hints(
    root: Path,
    project: str,
    prov: query_cache.Provenance,
    run_ids: list[str],
    metric_keys: list[str],
    revisions: dict[str, int],
    sources: dict[str, facts.SeriesSource],
):
    """Read optional per-run indexes from the external sidecar, never a project-wide blob."""
    if not sources or not prov.valid:
        return {}, {}
    generations = {rid: src.generation for rid, src in sources.items()}
    mutations = {rid: src.mutation for rid, src in sources.items()}
    return query_cache.read_run_query_hints(
        root, project, prov, run_ids, metric_keys, revisions, generations, mutations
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
    if (
        not run_ids
        or len(run_ids) > contracts.MAX_METRIC_QUERY_RUNS
        or not metric_keys
        or len(metric_keys) > contracts.MAX_METRIC_QUERY_KEYS
    ):
        raise ValueError(
            f"Require 1..{contracts.MAX_METRIC_QUERY_RUNS} runs and 1..{contracts.MAX_METRIC_QUERY_KEYS} metrics"
        )
    if (
        not contracts.MIN_METRIC_QUERY_POINTS
        <= max_points
        <= contracts.MAX_METRIC_QUERY_POINTS
        or not 0 <= smooth < 1
        or after < 0
    ):
        raise ValueError(
            f"max_points: {contracts.MIN_METRIC_QUERY_POINTS}..{contracts.MAX_METRIC_QUERY_POINTS}; smooth: [0,1); cursor nonnegative"
        )
    if len(run_ids) * len(metric_keys) * max_points > contracts.MAX_METRIC_QUERY_BUDGET:
        raise ValueError(
            f"Query exceeds {contracts.MAX_METRIC_QUERY_BUDGET} returned point budget; split runs/metrics or reduce max_points"
        )
    if x_axis not in ("step", "timestamp", "record", "defined"):
        raise ValueError("x_axis must be step, timestamp, record or defined")
    if range and (len(range) != 2 or range[0] > range[1]):
        raise ValueError("Invalid range")
    if (
        producer_ids is not None
        and not 1 <= len(producer_ids) <= contracts.MAX_METRIC_QUERY_PRODUCERS
    ):
        raise ValueError(
            f"Require 1..{contracts.MAX_METRIC_QUERY_PRODUCERS} producer IDs when filtering"
        )
    run_ids = list(dict.fromkeys(run_ids))
    metric_keys = list(dict.fromkeys(metric_keys))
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

    sf_key: tuple[str, int, str, str, str] | None = None
    wait_slot: _InflightMetricQuery | None = None
    leader_slot: _InflightMetricQuery | None = None

    try:
        with db(project, readonly=True) as conn:
            conn.execute(
                "BEGIN"
            )  # One consistent read watermark for revisions AND all points.
            run_placeholders = ",".join("?" for _ in run_ids)
            revisions = dict(
                conn.execute(
                    f"SELECT run_id,revision FROM vis_data_revisions WHERE run_id IN ({run_placeholders})",
                    run_ids,
                )
            )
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
                    raise FileNotFoundError(
                        "Unknown producer IDs for the selected runs"
                    )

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

            schema = facts.tracked_schema(conn)
            sources = facts.series_sources(conn, schema, run_ids)
            root = Path(db_identity[0]).parent
            db_instance = (
                next(iter(sources.values())).instance
                if sources
                else read_db_instance(conn)
            )
            prov = query_cache.Provenance(db_identity[0], db_identity[1], db_instance)
            run_to_keys, cached_bounds = _run_query_hints(
                root, project, prov, run_ids, metric_keys, revisions, sources
            )
            if use_series_cache:
                producers_runs = {
                    rid
                    for rid in run_ids
                    if conn.execute(
                        "SELECT 1 FROM vis_metric_producers WHERE run_id=? LIMIT 1",
                        (rid,),
                    ).fetchone()
                    is not None
                }
                publish_budget = series_cache.PublishBudget()
                series: list[dict[str, Any]] = []
                for rid in run_ids:
                    read_guard.check_cancelled()
                    rev = revisions.get(rid, 0)
                    if rid in run_to_keys and not run_to_keys[rid]:
                        for key in metric_keys:
                            series.append(_empty_series(rid, key, rev))
                        continue
                    run_defs = definitions.get(rid, {}) if x_axis == "defined" else {}
                    run_series = _get_or_build_run_series(
                        db_identity,
                        conn,
                        rid,
                        x_axis,
                        rev,
                        run_defs,
                        run_to_keys.get(rid, metric_keys),
                        max_points,
                        cached_bounds.get(rid),
                        source=sources.get(rid),
                        publish_budget=publish_budget,
                        include_producers=rid in producers_runs,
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
                    "query-v4",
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
                    {
                        rid: (
                            revisions.get(rid, 0),
                            sources[rid].generation if rid in sources else 0,
                            sources[rid].mutation if rid in sources else -1,
                        )
                        for rid in run_ids
                    },
                    definitions if x_axis == "defined" else {},
                ]
            )
            if schema and prov.valid:
                cached_result = query_cache.read_blob(
                    root, project, prov, cache_key, watermark
                )
                if cached_result is not None:
                    return cached_result

                # Coalesce identical concurrent cache-miss queries so followers release
                # the SQLite readonly lease immediately instead of duplicating scan + EMA.
                sf_key = (
                    db_identity[0],
                    db_identity[1],
                    db_instance,
                    cache_key,
                    watermark,
                )
                with _METRIC_QUERY_LOCK:
                    existing_slot = _METRIC_QUERY_INFLIGHT.get(sf_key)
                    if existing_slot is not None:
                        wait_slot = existing_slot
                    else:
                        leader_slot = _InflightMetricQuery(event=threading.Event())
                        _METRIC_QUERY_INFLIGHT[sf_key] = leader_slot

            points: dict[tuple[str, str], list[tuple[Any, ...]]] = {
                (rid, key): [] for rid in run_ids for key in metric_keys
            }
            seed_stats: dict[
                tuple[str, str], tuple[int, float | None, float | None, float]
            ] = {}
            runs_need_sort: set[str] = set()
            runs_need_producers: set[str] = set()
            run_raw_chunks: dict[
                str,
                tuple[
                    dict[str, list[tuple[Any, ...]]],
                    list[str],
                ],
            ] = {}

            if wait_slot is None:
                for rid in run_ids:
                    run_keys = run_to_keys.get(rid, metric_keys)
                    if not run_keys:
                        continue
                    fetch_keys = sorted(
                        set(run_keys)
                        | {"_timestamp"}
                        | {
                            axis_cache[(rid, key)]
                            for key in run_keys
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
                        for key in run_keys
                    ]
                    paths = [
                        "$." + json.dumps(key, ensure_ascii=False) for key in fetch_keys
                    ]
                    extract_paths = paths if len(paths) >= 2 else [paths[0], paths[0]]
                    extract_expr = (
                        "json_extract(m.metrics,"
                        + ",".join("?" for _ in extract_paths)
                        + ")"
                    )
                    has_producers = (
                        producer_ids is not None
                        or conn.execute(
                            "SELECT 1 FROM vis_metric_producers WHERE run_id=? LIMIT 1",
                            (rid,),
                        ).fetchone()
                        is not None
                    )
                    col_watermark = 0
                    if producer_ids is None and schema:
                        run_mut = sources[rid].mutation if rid in sources else 0
                        col_watermark = columnar.read_chunk_watermark(
                            conn, rid, mut_seq=run_mut
                        )
                    if col_watermark > 0:
                        if has_producers:
                            runs_need_producers.add(rid)
                        needed_col_keys: set[str] = set(run_keys)
                        if x_axis == "timestamp":
                            needed_col_keys.add(columnar.TS_KEY)
                        elif x_axis == "defined":
                            for k in run_keys:
                                ax = axis_cache[(rid, k)]
                                if ax:
                                    needed_col_keys.add(ax)
                        can_prune_step = (
                            x_axis == "step" and range is not None and not smooth
                        )
                        can_skip_prefix = (
                            raw
                            and not smooth
                            and after > 0
                            and range is None
                            and x_axis in ("step", "record")
                        )
                        if can_skip_prefix:
                            prefix_stats = columnar.read_chunk_stats_up_to(
                                conn,
                                rid,
                                run_keys,
                                max_last_id=min(after, col_watermark),
                            )
                            for p_key, p_st in prefix_stats.items():
                                seed_stats[(rid, p_key)] = p_st
                        chunks_by_key = columnar.read_chunks_raw(
                            conn,
                            rid,
                            needed_col_keys,
                            after_id=after if can_skip_prefix else 0,
                            max_id=col_watermark,
                            step_lo=range[0] if can_prune_step and range else None,
                            step_hi=range[1] if can_prune_step and range else None,
                        )
                        # Defer zlib decompression + EMA + downsampling until AFTER
                        # releasing the SQLite readonly connection.
                        run_raw_chunks[rid] = (chunks_by_key, list(run_keys))
                        max_row = conn.execute(
                            "SELECT MAX(id) FROM metrics WHERE run_id=?", (rid,)
                        ).fetchone()
                        actual_max_id = int(max_row[0] or 0) if max_row else 0
                        if actual_max_id <= col_watermark:
                            continue
                        # Only scan the small unchunked tail above col_watermark.
                        if has_producers:
                            query = (
                                "SELECT m.id,m.step,m.timestamp,p.producer_id,"
                                "CASE WHEN instr(m.metrics,'null')>0 THEN m.metrics ELSE NULL END,"
                                f"CASE WHEN instr(m.metrics,'null')>0 THEN NULL ELSE {extract_expr} END"
                                " FROM metrics AS m LEFT JOIN vis_metric_producers AS p"
                                " ON p.log_id=m.log_id AND p.run_id=m.run_id"
                                " WHERE m.run_id=? AND m.id>? ORDER BY m.id"
                            )
                        else:
                            query = (
                                "SELECT m.id,m.step,m.timestamp,NULL,"
                                "CASE WHEN instr(m.metrics,'null')>0 THEN m.metrics ELSE NULL END,"
                                f"CASE WHEN instr(m.metrics,'null')>0 THEN NULL ELSE {extract_expr} END"
                                " FROM metrics AS m WHERE m.run_id=? AND m.id>? ORDER BY m.id"
                            )
                        q_args: tuple[Any, ...] = (*extract_paths, rid, col_watermark)
                        id_ordered = True
                    else:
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
                            q_args = (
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
                            q_args = (
                                *extract_paths,
                                bounds["min_id"],
                                bounds["max_id"],
                                rid,
                            )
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
                            (
                                rec_id,
                                rec_step,
                                rec_ts,
                                rec_prod,
                                raw_metrics,
                                vals_json,
                            ) = (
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
                                            x = datetime.fromisoformat(
                                                rec_ts
                                            ).timestamp()
                                    elif x_axis == "record":
                                        x = rec_id
                                    elif x_axis == "defined":
                                        x = (
                                            values.get(axis_name)
                                            if axis_name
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
                                for (
                                    _,
                                    k_idx,
                                    axis_name,
                                    axis_idx,
                                    bucket,
                                ) in key_specs:
                                    value = extracted[k_idx]
                                    if value is None:
                                        continue
                                    if x_axis == "timestamp":
                                        x = extracted[ts_idx]
                                        if not isinstance(x, (int, float)):
                                            x = datetime.fromisoformat(
                                                rec_ts
                                            ).timestamp()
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

        if wait_slot is not None:
            while not wait_slot.event.wait(0.05):
                read_guard.check_cancelled()
            if wait_slot.result_bytes is not None:
                return orjson.loads(wait_slot.result_bytes)
            if wait_slot.error is not None and not isinstance(
                wait_slot.error, read_guard.ReadCancelled
            ):
                raise wait_slot.error
            return metric_query(
                project,
                run_ids,
                metric_keys,
                x_axis=x_axis,
                range=range,
                max_points=max_points,
                smooth=smooth,
                after=after,
                raw=raw,
                producer_ids=producer_ids,
            )

        # Release the SQLite readonly connection and WAL read-mark BEFORE running
        # chunk decompression, NumPy/Python sorting, EMA smoothing, and downsampling
        # so concurrent writers and background WAL checkpoints are never starved.
        range_lo = range[0] if range else None
        range_hi = range[1] if range else None
        precomputed_series: dict[tuple[str, str], dict[str, Any]] = {}

        for rid, (chunks_by_key, run_keys) in run_raw_chunks.items():
            aux_arrays: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray | None]] = {}
            aux_dict_cache: dict[str, dict[int, float | int]] = {}
            aux_needed: set[str] = set()
            if x_axis == "timestamp":
                aux_needed.add(columnar.TS_KEY)
            elif x_axis == "defined":
                aux_needed.update(
                    ax for k in run_keys if (ax := axis_cache[(rid, k)]) is not None
                )
            for ak in aux_needed:
                ak_chunks = chunks_by_key.get(ak, [])
                built = metric_projection.build_aux_x_arrays(ak_chunks)
                if built is not None:
                    aux_arrays[ak] = built
                else:
                    amap: dict[int, float | int] = {}
                    for _, _, pc, _, _, _, _, codec, payload in ak_chunks:
                        read_guard.check_cancelled()
                        c_ids, _, c_vals, c_tags = columnar.unpack_chunk(
                            codec, payload, pc
                        )
                        if c_tags is None:
                            for i, raw_id in enumerate(c_ids):
                                amap[int(raw_id)] = float(c_vals[i])
                        else:
                            for i, raw_id in enumerate(c_ids):
                                tg = c_tags[i]
                                if tg == 0:
                                    amap[int(raw_id)] = float(c_vals[i])
                                elif tg == 1:
                                    amap[int(raw_id)] = int(c_vals[i])
                    aux_dict_cache[ak] = amap

            def _aux_dict(
                ak: str,
                _cache: dict[str, dict[int, float | int]] = aux_dict_cache,
                _arrs: dict[
                    str, tuple[np.ndarray, np.ndarray, np.ndarray | None]
                ] = aux_arrays,
            ) -> dict[int, float | int]:
                d = _cache.get(ak)
                if d is not None:
                    return d
                arr_t = _arrs.get(ak)
                if arr_t is None:
                    return {}
                a_ids, a_vals, a_is_int = arr_t
                if a_is_int is None:
                    d = dict(zip(a_ids.tolist(), a_vals.tolist(), strict=False))
                else:
                    d = {
                        rid_i: (int(v) if is_i else float(v))
                        for rid_i, v, is_i in zip(
                            a_ids.tolist(),
                            a_vals.tolist(),
                            a_is_int.tolist(),
                            strict=False,
                        )
                    }
                _cache[ak] = d
                return d

            for key in run_keys:
                read_guard.check_cancelled()
                key_chunks = chunks_by_key.get(key, [])
                tail_tuples = points[(rid, key)]
                aux_key_name: str | None = None
                if x_axis == "timestamp":
                    aux_key_name = columnar.TS_KEY
                elif x_axis == "defined":
                    aux_key_name = axis_cache[(rid, key)]

                if key_chunks:
                    fast = _finalize_columnar_series_numpy(
                        rid,
                        key,
                        revisions.get(rid, 0),
                        key_chunks,
                        tail_tuples,
                        x_axis=x_axis,
                        aux_key_name=aux_key_name,
                        aux_arrays=aux_arrays,
                        range_lo=range_lo,
                        range_hi=range_hi,
                        max_points=max_points,
                        smooth=smooth,
                        after=after,
                        raw=raw,
                        seed_stats=seed_stats.get((rid, key)),
                    )
                    if fast is not None:
                        precomputed_series[(rid, key)] = fast
                        continue

                    # Fallback for nonfinite / None / bigint JSON chunks: decode chunks
                    # ahead of any unchunked tail rows and let _finalize_series_tuples run.
                    chunk_tuples: list[tuple[Any, ...]] = []
                    ax_map = (
                        _aux_dict(aux_key_name) if aux_key_name is not None else None
                    )
                    for _, _, pc, _, _, _, _, codec, payload in key_chunks:
                        c_ids, c_steps, c_vals, c_tags = columnar.unpack_chunk(
                            codec, payload, pc
                        )
                        for i, raw_id in enumerate(c_ids):
                            rec_id = int(raw_id)
                            rec_step = int(c_steps[i])
                            if ax_map is not None:
                                xv = ax_map.get(rec_id)
                                if xv is None:
                                    continue
                                x_out: Any = xv
                            elif x_axis == "record":
                                x_out = rec_id
                            else:
                                x_out = rec_step
                            if c_tags is None:
                                v_out: Any = float(c_vals[i])
                                nf_out: str | None = None
                            else:
                                v_out, nf_out = columnar.decode_point_value(
                                    c_vals[i], c_tags[i]
                                )
                            chunk_tuples.append(
                                (
                                    x_out,
                                    v_out,
                                    rec_step,
                                    rec_id,
                                    "",
                                    nf_out,
                                    None,
                                )
                            )
                    if tail_tuples:
                        chunk_tuples.extend(tail_tuples)
                    points[(rid, key)] = chunk_tuples

        series = []
        for (rid, key), source in points.items():
            done_item = precomputed_series.get((rid, key))
            if done_item is not None:
                series.append(done_item)
                continue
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
                    seed_stats=seed_stats.get((rid, key)),
                )
            )
        missing_ts_ids = [
            int(pt["record_id"])
            for s_item in series
            for pt in s_item["points"]
            if not pt["timestamp"]
        ]
        missing_prod_by_run: dict[str, list[int]] = {}
        if runs_need_producers:
            for s_item in series:
                s_rid = s_item["run_id"]
                if s_rid not in runs_need_producers:
                    continue
                for pt in s_item["points"]:
                    if "producer_id" not in pt:
                        missing_prod_by_run.setdefault(s_rid, []).append(
                            int(pt["record_id"])
                        )
        if missing_ts_ids or missing_prod_by_run:
            with db(project, readonly=True) as ts_conn:
                ts_lookup = (
                    columnar.lookup_timestamps(ts_conn, missing_ts_ids)
                    if missing_ts_ids
                    else {}
                )
                prod_lookup: dict[str, dict[int, str]] = {
                    p_rid: columnar.lookup_producers(ts_conn, p_rid, p_ids)
                    for p_rid, p_ids in missing_prod_by_run.items()
                }
            for s_item in series:
                s_rid = s_item["run_id"]
                p_map = prod_lookup.get(s_rid)
                for pt in s_item["points"]:
                    rec_id_i = int(pt["record_id"])
                    if not pt["timestamp"]:
                        pt["timestamp"] = ts_lookup.get(rec_id_i, "")
                    if p_map is not None and "producer_id" not in pt:
                        prod_val = p_map.get(rec_id_i)
                        if prod_val is not None:
                            pt["producer_id"] = prod_val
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
        result_bytes = orjson.dumps(result)
        if leader_slot is not None:
            leader_slot.result_bytes = result_bytes
        if schema and prov.valid:
            query_cache.write_blob(
                root,
                project,
                prov,
                cache_key,
                watermark,
                result_bytes,
                prune_metrics=True,
            )
        return result
    except BaseException as exc:
        if leader_slot is not None:
            leader_slot.error = exc
        raise
    finally:
        if leader_slot is not None and sf_key is not None:
            with _METRIC_QUERY_LOCK:
                if _METRIC_QUERY_INFLIGHT.get(sf_key) is leader_slot:
                    _METRIC_QUERY_INFLIGHT.pop(sf_key, None)
            leader_slot.event.set()


def _decode_system_metrics_payload(raw: Any) -> dict[str, Any]:
    if isinstance(raw, memoryview):
        raw = raw.tobytes()
    if isinstance(raw, (bytes, bytearray)) and raw[:2] == b"Z1":
        raw = zlib.decompress(raw[2:])
    return clean(orjson.loads(raw))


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
            {
                "id": r[0],
                "timestamp": r[1],
                "data": _decode_system_metrics_payload(r[2]),
            }
            for r in rows
        ],
        "next_cursor": rows[-1][0] if len(rows) == limit else None,
    }
