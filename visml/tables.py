"""Read/query services for logged Trackio Tables and multimodal media (images, GIF, audio, video).

Reads directly from Trackio's factual SQLite `metrics` rows and serves project-scoped
media files from `<data_root>/media/<canonical_project>/` with strict path and symlink
containment. Never invents synthetic data or mutates applied database migrations.
"""

from __future__ import annotations

import io
import json
import os
import re
import shutil
import sqlite3
import stat
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

import orjson

from trackio.utils import canonical_project_name
from visml import facts, read_guard, rollout_index
from visml.rollout_media import (
    ALL_MEDIA_MIME,
    clean_json,
    decode_episode_blob,
    encode_episode_blob,
    is_media_dict,
    normalize_media,
)
from visml.sidecar import sidecar_dir
from visml.storage import (
    data_root,
    db,
    digest,
    dumps,
    read_run_instance_generations,
)

MAX_PAGE_SIZE = 500
MAX_MEDIA_BYTES = 64 * 1024 * 1024
MAX_STREAM_MEDIA_BYTES = 2 * 1024 * 1024 * 1024
MEDIA_STREAM_CHUNK_BYTES = 256 * 1024
_PREVIEW_CACHE_MAX_FILES = 512


class RangeNotSatisfiable(ValueError):
    """HTTP Range header cannot be satisfied for the target file size."""

    def __init__(self, total_size: int) -> None:
        super().__init__("Requested range not satisfiable")
        self.total_size = total_size


def _is_media_value(value: Any) -> bool:
    if is_media_dict(value):
        return True
    if (
        isinstance(value, list)
        and len(value) > 0
        and all(is_media_dict(v) for v in value)
    ):
        return True
    return False


def _is_table_value(value: Any) -> bool:
    return (
        isinstance(value, dict)
        and value.get("_type") == "trackio.table"
        and isinstance(value.get("_value"), list)
    )


def _normalize_cell(value: Any) -> Any:
    if is_media_dict(value):
        return normalize_media(value)
    if (
        isinstance(value, list)
        and len(value) > 0
        and all(is_media_dict(v) for v in value)
    ):
        return [normalize_media(v) for v in value]
    return clean_json(value)


def _collect_media_kinds(value: Any, sink: set[str]) -> None:
    if isinstance(value, dict) and value.get("_type") == "vis.media":
        kind = value.get("kind")
        if isinstance(kind, str):
            sink.add(kind)
    elif isinstance(value, list):
        for item in value:
            _collect_media_kinds(item, sink)


def _expand_entry_rows(
    run_id: str,
    record_id: int,
    step: int,
    timestamp: str | None,
    key: str,
    value: Any,
) -> tuple[str | None, list[dict[str, Any]]]:
    """Return (kind, expanded_rows) for a metrics JSON key/value, or (None, []) if scalar."""
    if _is_table_value(value):
        rows: list[dict[str, Any]] = []
        for idx, raw_row in enumerate(value["_value"]):
            if isinstance(raw_row, dict):
                cells = {str(k): _normalize_cell(v) for k, v in raw_row.items()}
            else:
                cells = {"value": _normalize_cell(raw_row)}
            rows.append(
                {
                    "id": f"{run_id}:{record_id}:{key}:{idx}",
                    "run_id": run_id,
                    "step": step,
                    "key": key,
                    "record_id": record_id,
                    "timestamp": timestamp,
                    "row_index": idx,
                    "cells": cells,
                }
            )
        return "table", rows

    if _is_media_value(value):
        normalized = _normalize_cell(value)
        caption = None
        if isinstance(normalized, dict):
            caption = normalized.get("caption")
        elif isinstance(normalized, list):
            captions = [
                m.get("caption")
                for m in normalized
                if isinstance(m, dict) and m.get("caption")
            ]
            caption = " · ".join(str(c) for c in captions) if captions else None
        media_cells: dict[str, Any] = {"media": normalized}
        if caption is not None:
            media_cells["caption"] = caption
        return (
            "media",
            [
                {
                    "id": f"{run_id}:{record_id}:{key}:0",
                    "run_id": run_id,
                    "step": step,
                    "key": key,
                    "record_id": record_id,
                    "timestamp": timestamp,
                    "row_index": 0,
                    "cells": media_cells,
                }
            ],
        )

    return None, []


def _cell_search_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, dict):
        if value.get("_type") == "vis.media":
            parts = [
                str(value.get("kind", "")),
                str(value.get("caption", "")),
                str(value.get("path", "")),
            ]
            return " ".join(p for p in parts if p)
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        return " ".join(_cell_search_text(v) for v in value)
    return str(value)


def _scan_run_tables(conn, rid):
    return _scan_run_table_rows(conn, rid)


def _merge_run_table_entries(
    run_payloads: dict[str, dict[str, dict[str, Any]]],
) -> list[dict[str, Any]]:
    entries: dict[str, dict[str, Any]] = {}
    for rid in sorted(run_payloads):
        for key, info in run_payloads[rid].items():
            agg = entries.setdefault(
                key,
                {
                    "key": key,
                    "section": key.split("/")[0],
                    "kind": info["kind"],
                    "media_kinds": set(),
                    "runs": set(),
                    "count": 0,
                    "columns": [],
                    "_col_set": set(),
                    "steps_by_run": {},
                },
            )
            if info["kind"] == "table":
                agg["kind"] = "table"
            agg["runs"].add(rid)
            agg["count"] += int(info["count"])
            agg["media_kinds"].update(info["media_kinds"])
            agg["steps_by_run"][rid] = list(info["steps"])
            for col in info["columns"]:
                if col not in agg["_col_set"]:
                    agg["_col_set"].add(col)
                    agg["columns"].append(col)
    result = []
    for _, info in sorted(entries.items()):
        is_sample = (
            info["kind"] == "media"
            or bool(info["media_kinds"])
            or info["count"] > 50
            or any(c.lower() in _SAMPLE_COLUMN_HINTS for c in info["columns"])
        )
        result.append(
            {
                "key": info["key"],
                "section": info["section"],
                "kind": info["kind"],
                "category": "sample" if is_sample else "summary",
                "media_kinds": sorted(info["media_kinds"]),
                "runs": sorted(info["runs"]),
                "count": info["count"],
                "columns": info["columns"],
                "steps_by_run": {
                    rid: sorted(steps)
                    for rid, steps in sorted(info["steps_by_run"].items())
                },
            }
        )
    return result


def table_catalog(
    project: str, run_ids: list[str] | None = None, *, compact=False
) -> list[dict[str, Any]]:
    """One publication supplies the catalog, Overview summary and paged row index."""
    facts.project_info(project)
    if run_ids is not None and (
        not isinstance(run_ids, list) or not 1 <= len(run_ids) <= 2000
    ):
        raise ValueError("run_ids must contain 1..2000 run IDs")
    return _read_catalog(project, run_ids, compact)


def _read_catalog(project, run_ids, compact):
    selected = set(run_ids) if run_ids is not None else None
    with rollout_index.snapshot(project, "samples", db, _sync_table_rows) as conn:
        payloads = {
            rid: orjson.loads(payload)
            for rid, payload in conn.execute(
                "SELECT run_id,payload FROM vis_run_table_meta"
            )
            if selected is None or rid in selected
        }
        if not compact:
            for rid, key, step in conn.execute(
                "SELECT run_id,metric_key,step FROM sample_steps"
            ):
                if rid in payloads:
                    payloads[rid][key]["steps"].append(step)
        entries = _merge_run_table_entries(payloads)
        if compact:
            generation = conn.execute("SELECT generation FROM provenance").fetchone()[0]
            for entry in entries:
                latest = max(
                    payloads[rid][entry["key"]]["last_metric"] for rid in entry["runs"]
                )
                entry["revision"] = f"{generation}.{latest}"
                entry["steps_by_run"] = {}
        return entries


def _compact_table_summary_items(
    entries: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    return [
        {
            "key": entry["key"],
            "category": entry["category"],
            "count": entry["count"],
            "columns": list(entry.get("columns") or [])[:12],
        }
        for entry in entries
    ]


def read_table_summary(project: str) -> dict[str, Any]:
    """Pure read-only table summary accessor (A3).

    Reads only the last complete sidecar publication, without scanning samples.
    Returns one of three explicit states:
    - ``current``: all non-empty runs match current version (exact deduplicated summary).
    - ``stale``: at least one persisted run summary exists, but some runs are behind/missing.
    - ``unknown``: cold DB with runs/metrics and zero persisted summaries (``total=None``,
      ``items=None`` — never falsely reporting 0 tables).
    """
    facts.project_info(project)
    with db(project, readonly=True) as conn:
        conn.execute("BEGIN")
        revisions = facts.run_data_revisions(conn)
        if not revisions:
            return {
                "status": "current",
                "items": [],
                "total": 0,
                "source_revisions": {},
                "stale_runs": [],
                "missing_runs": [],
            }
        tbl_tracker_ready, tbl_revs = facts.read_table_revisions(conn)
        generations = read_run_instance_generations(conn, list(revisions))
        persisted = {
            row["run_id"]: (
                row["revision"],
                row["table_rev"],
                orjson.loads(row["payload"]),
            )
            for row in rollout_index.published_meta(
                project, rollout_index.identity(project, conn)
            )
            if row["generation"] == generations.get(row["run_id"])
        }

        run_payloads: dict[str, dict[str, dict[str, Any]]] = {}
        source_revisions: dict[str, int] = {}
        stale_runs: list[str] = []
        missing_runs: list[str] = []

        for rid, rev in sorted(revisions.items()):
            hit = persisted.get(rid)
            cur_tbl_rev = tbl_revs.get(rid, 0)
            if hit is None:
                missing_runs.append(rid)
                continue
            hit_rev, hit_tbl_rev, payload = hit
            run_payloads[rid] = payload
            source_revisions[rid] = hit_rev
            is_current = (
                tbl_tracker_ready and hit_tbl_rev >= 0 and hit_tbl_rev == cur_tbl_rev
            )
            if not is_current:
                stale_runs.append(rid)

        if not missing_runs and not stale_runs:
            items = _compact_table_summary_items(_merge_run_table_entries(run_payloads))
            return {
                "status": "current",
                "items": items,
                "total": len(items),
                "source_revisions": source_revisions,
                "stale_runs": [],
                "missing_runs": [],
            }
        if run_payloads:
            items = _compact_table_summary_items(_merge_run_table_entries(run_payloads))
            return {
                "status": "stale",
                "items": items,
                "total": len(items),
                "source_revisions": source_revisions,
                "stale_runs": stale_runs,
                "missing_runs": missing_runs,
            }
        return {
            "status": "unknown",
            "items": None,
            "total": None,
            "source_revisions": {},
            "stale_runs": [],
            "missing_runs": missing_runs,
        }


def table_summary(project: str, *, allow_scan: bool = True) -> list[dict[str, Any]]:
    """Versioned table summary port for Overview (A3).

    Uses pure read-only persisted summaries when current (zero `_scan_run_tables` calls);
    only falls back to `table_catalog` on cold/stale DBs when `allow_scan=True`.
    """
    snap = read_table_summary(project)
    if snap["status"] == "current" and snap["items"] is not None:
        return snap["items"]
    if not allow_scan:
        raise LookupError(
            f"Table summary is {snap['status']} and online detail scanning is disabled"
        )
    return _compact_table_summary_items(_read_catalog(project, None, True))


_FILTER_OPS = frozenset({"eq", "ne", "gt", "gte", "lt", "lte", "contains"})
_SAMPLE_COLUMN_HINTS = frozenset(
    {
        "sample_id",
        "prompt",
        "question",
        "input",
        "output",
        "prediction",
        "response",
        "transcript",
        "trajectory",
        "messages",
        "audio",
        "image",
        "video",
        "media",
    }
)


MAX_TABLE_FIELD_LENGTH = 256
_FIELD_SCOPES = frozenset({"cell", "meta"})
_META_FIELD_ALIASES: dict[str, str] = {
    "run": "run_id",
    "run_id": "run_id",
    "__run__": "run_id",
    "step": "step",
    "__step__": "step",
    "row_index": "row_index",
    "#row": "row_index",
    "key": "key",
    "record_id": "record_id",
    "id": "id",
    "row_id": "id",
}
_LEGACY_META_FIELDS = frozenset(
    {"run", "run_id", "__run__", "step", "__step__", "row_index", "#row", "key"}
)


def _resolve_table_field_ref(
    field: str,
    scope: str | None = None,
    *,
    error_label: str = "Invalid filter field",
) -> tuple[str, str]:
    """Resolve a table field reference into `(kind, name)`.

    When `scope` is omitted (`None`), preserve legacy raw-column semantics so
    literal column names such as `cell:price` or `meta:step` are never
    reinterpreted as prefixes. Explicit `scope="cell"` preserves exact column
    characters (including trailing spaces) and checks raw column length <= 256.
    """
    if scope is not None and (not isinstance(scope, str) or scope not in _FIELD_SCOPES):
        raise ValueError(f"Invalid field scope: {scope}")
    if not isinstance(field, str):
        raise ValueError(error_label)
    if scope == "cell":
        if not field or len(field) > MAX_TABLE_FIELD_LENGTH:
            raise ValueError(error_label)
        return ("cell", field)
    if scope == "meta":
        stripped = field.strip()
        meta_name = _META_FIELD_ALIASES.get(stripped)
        if meta_name is None:
            raise ValueError(error_label)
        return ("meta", meta_name)
    stripped = field.strip()
    if not stripped or len(field) > MAX_TABLE_FIELD_LENGTH:
        raise ValueError(error_label)
    if stripped in _LEGACY_META_FIELDS:
        return ("meta", _META_FIELD_ALIASES[stripped])
    return ("cell", stripped)


def _normalize_filter_rules(
    filters: list[dict[str, Any]] | None,
) -> list[tuple[str, str, str, Any]]:
    if not filters:
        return []
    if not isinstance(filters, list) or len(filters) > 30:
        raise ValueError("filters must be a list of at most 30 rules")
    normalized: list[tuple[str, str, str, Any]] = []
    for rule in filters:
        if not isinstance(rule, dict):
            raise ValueError("Each filter rule must be an object")
        field = rule.get("field")
        scope = rule.get("scope")
        op = rule.get("op")
        kind, name = _resolve_table_field_ref(
            field,  # type: ignore[arg-type]
            scope,
            error_label="Invalid filter field",
        )
        if not isinstance(op, str) or op not in _FILTER_OPS:
            raise ValueError(f"Invalid filter op: {op}")
        normalized.append((kind, name, op, rule.get("value")))
    return normalized


def _to_float(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            return float(text)
        except ValueError:
            return None
    return None


def _matches_filter_value(raw: Any, op: str, target: Any) -> bool:
    target_str = "" if target is None else str(target).strip()
    if not target_str:
        return True
    if op == "contains":
        if raw is None:
            return False
        hay = _cell_search_text(raw).lower()
        return target_str.lower() in hay
    if op in ("eq", "ne"):
        if isinstance(raw, bool):
            low = target_str.lower()
            if low in ("true", "1", "yes"):
                equal = raw is True
            elif low in ("false", "0", "no"):
                equal = raw is False
            else:
                equal = False
            return equal if op == "eq" else not equal
        raw_num = _to_float(raw)
        tgt_num = _to_float(target)
        if raw_num is not None and tgt_num is not None:
            equal = raw_num == tgt_num
        else:
            equal = (
                raw is not None and _cell_search_text(raw).lower() == target_str.lower()
            )
        return equal if op == "eq" else not equal
    raw_num = _to_float(raw)
    tgt_num = _to_float(target)
    if raw_num is None or tgt_num is None:
        return False
    if op == "gt":
        return raw_num > tgt_num
    if op == "gte":
        return raw_num >= tgt_num
    if op == "lt":
        return raw_num < tgt_num
    return raw_num <= tgt_num


def _table_row_field(item: dict[str, Any], field_kind: str, field_name: str) -> Any:
    if field_kind == "meta":
        return item.get(field_name)
    return item["cells"].get(field_name)


def _sort_key_for_value(val: Any) -> tuple[int, float, str]:
    if val is None:
        return (2, 0.0, "")
    if isinstance(val, bool):
        return (0, 1.0 if val else 0.0, "")
    if isinstance(val, (int, float)):
        return (0, float(val), "")
    return (1, 0.0, _cell_search_text(val).lower())


def _ensure_table_row_schema(conn):
    conn.execute("""CREATE TABLE IF NOT EXISTS vis_run_table_meta(
        run_id TEXT PRIMARY KEY, revision INTEGER, table_rev INTEGER,
        mutation INTEGER, generation INTEGER, last_id INTEGER, payload TEXT)""")
    conn.execute("""CREATE TABLE IF NOT EXISTS sample_steps(run_id TEXT,metric_key TEXT,step INTEGER,
        PRIMARY KEY(run_id,metric_key,step)) WITHOUT ROWID""")
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_table_key_columns("
        "run_id TEXT NOT NULL, metric_key TEXT NOT NULL, columns_json TEXT NOT NULL, row_count INTEGER NOT NULL, "
        "PRIMARY KEY(run_id, metric_key)) WITHOUT ROWID"
    )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_table_rows("
        "row_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, metric_id INTEGER NOT NULL, "
        "step INTEGER NOT NULL, timestamp TEXT, metric_key TEXT NOT NULL, "
        "kind TEXT NOT NULL, row_index INTEGER NOT NULL, "
        "search_text TEXT NOT NULL)"
    )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_table_row_cells("
        "row_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, cells_blob BLOB NOT NULL) WITHOUT ROWID"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_vis_table_row_cells_run "
        "ON vis_table_row_cells(run_id)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_vis_table_rows_key_step "
        "ON vis_table_rows(metric_key, step DESC, run_id ASC, metric_id ASC, row_index ASC)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_vis_table_rows_run_key "
        "ON vis_table_rows(run_id, metric_key, step DESC)"
    )

    conn.execute(
        "CREATE INDEX IF NOT EXISTS samples_live ON vis_table_rows(metric_key,step DESC,metric_id DESC,row_index)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS samples_watermark ON vis_table_rows(metric_id)"
    )


def _table_row_search_text(item: dict[str, Any]) -> str:
    return " ".join(
        [
            item["run_id"],
            item["key"],
            str(item["step"]),
            *(_cell_search_text(v) for v in item["cells"].values()),
        ]
    ).lower()


def _yield_expanded_rows(rid, cursor):
    for row in cursor:
        read_guard.check_cancelled()
        payload = orjson.loads(row["metrics"])
        if not isinstance(payload, dict):
            continue
        for key, value in payload.items():
            kind, expanded = _expand_entry_rows(
                rid, row["id"], row["step"], row["timestamp"], key, value
            )
            if kind:
                yield row, key, kind, expanded


def _scan_run_table_rows(conn, rid, *, after_id=0):
    """Stream table/media rows for one run.

    Uses the sparse `vis_table_record_ids` pointer index for every `id > ptr_watermark`
    so runs with millions of scalar rows and few media/table rollouts execute in
    O(media rows) instead of scanning scalar JSON blobs.
    """
    ptr_watermark = facts.read_table_pointer_watermark(conn)
    if ptr_watermark is not None:
        use_sparse_only = after_id >= ptr_watermark
        if not use_sparse_only and after_id == 0:
            min_row = conn.execute(
                "SELECT MIN(id) FROM metrics WHERE run_id=?", (rid,)
            ).fetchone()
            min_id = min_row[0] if min_row else None
            if min_id is None:
                return
            if int(min_id) > ptr_watermark:
                use_sparse_only = True
        if use_sparse_only:
            cursor = conn.execute(
                "SELECT m.id, m.step, m.timestamp, m.metrics "
                "FROM vis_table_record_ids AS p "
                "JOIN metrics AS m ON m.id = p.metric_id "
                "WHERE p.run_id=? AND p.metric_id>? ORDER BY p.metric_id",
                (rid, after_id),
            )
            yield from _yield_expanded_rows(rid, cursor)
            return
        # Pre-upgrade historical prefix (id <= ptr_watermark), followed by sparse tail.
        hist_cursor = conn.execute(
            "SELECT id,step,timestamp,metrics FROM metrics "
            "WHERE run_id=? AND id>? AND id<=? AND instr(metrics, '\"_type\"')>0 ORDER BY id",
            (rid, after_id, ptr_watermark),
        )
        yield from _yield_expanded_rows(rid, hist_cursor)
        tail_cursor = conn.execute(
            "SELECT m.id, m.step, m.timestamp, m.metrics "
            "FROM vis_table_record_ids AS p "
            "JOIN metrics AS m ON m.id = p.metric_id "
            "WHERE p.run_id=? AND p.metric_id>? ORDER BY p.metric_id",
            (rid, ptr_watermark),
        )
        yield from _yield_expanded_rows(rid, tail_cursor)
        return

    cursor = conn.execute(
        "SELECT id,step,timestamp,metrics FROM metrics "
        "WHERE run_id=? AND id>? AND instr(metrics, '\"_type\"')>0 ORDER BY id",
        (rid, after_id),
    )
    yield from _yield_expanded_rows(rid, cursor)


def _index_entries(conn, rid, entries, payload):
    media = {k: set(v["media_kinds"]) for k, v in payload.items()}
    columns = {k: set(v["columns"]) for k, v in payload.items()}
    for row, key, kind, expanded in entries:
        info = payload.setdefault(key, dict(kind=kind, count=0, columns=[], steps=[]))
        if kind == "table":
            info["kind"] = kind
        info["count"] += len(expanded)
        info["last_metric"] = row["id"]
        conn.execute(
            "INSERT OR IGNORE INTO sample_steps VALUES(?,?,?)", (rid, key, row["step"])
        )
        kinds = media.setdefault(key, set())
        seen = columns.setdefault(key, set())
        for index, item in enumerate(expanded):
            if index % 128 == 0:
                read_guard.check_cancelled()
            for col, cell in item["cells"].items():
                if col not in seen:
                    seen.add(col)
                    info["columns"].append(col)
                _collect_media_kinds(cell, kinds)
            conn.execute(
                "INSERT INTO vis_table_rows VALUES(?,?,?,?,?,?,?,?,?)",
                (
                    item["id"],
                    rid,
                    row["id"],
                    row["step"],
                    row["timestamp"],
                    key,
                    kind,
                    item["row_index"],
                    _table_row_search_text(item),
                ),
            )
            conn.execute(
                "INSERT INTO vis_table_row_cells VALUES(?,?,?)",
                (
                    item["id"],
                    rid,
                    encode_episode_blob(dumps(item["cells"])),
                ),
            )
    for key, info in payload.items():
        info["media_kinds"] = sorted(media[key])
        conn.execute(
            "INSERT OR REPLACE INTO vis_table_key_columns VALUES(?,?,?,?)",
            (rid, key, dumps(info["columns"]), info["count"]),
        )


def _sync_table_rows(src, conn, reset):
    _ensure_table_row_schema(conn)
    if reset:
        rollout_index.invalidate_pages(conn)
        for table in (
            "vis_run_table_meta",
            "vis_table_key_columns",
            "vis_table_rows",
            "vis_table_row_cells",
            "sample_steps",
        ):
            conn.execute(f"DELETE FROM {table}")
    revisions = facts.run_data_revisions(src)
    tracked, tables = facts.read_table_revisions(src)
    guarded, mutations = facts.read_mutation_seqs(src)
    generations = read_run_instance_generations(src, list(revisions))
    previous = (
        {}
        if reset
        else {
            r["run_id"]: r
            for r in conn.execute(
                "SELECT run_id,revision,table_rev,mutation,generation,last_id FROM vis_run_table_meta"
            )
        }
    )
    dirty_runs = 0
    last_ckpt = time.monotonic()
    for rid in sorted(previous.keys() | revisions.keys()):
        read_guard.check_cancelled()
        old = previous.get(rid)
        version = tables.get(rid, 0)
        mutation = mutations.get(rid, 0)
        generation = generations.get(rid, 0)
        tail = (
            not reset
            and tracked
            and guarded
            and old is not None
            and rid in revisions
            and old["mutation"] == mutation
            and old["generation"] == generation
            and old["table_rev"] <= version
            and old["revision"] <= revisions[rid]
        )
        if old is not None and tail and old["table_rev"] == version:
            continue
        if old and not tail:
            rollout_index.invalidate_pages(conn)
            for table in (
                "vis_run_table_meta",
                "vis_table_key_columns",
                "vis_table_rows",
                "vis_table_row_cells",
                "sample_steps",
            ):
                conn.execute(f"DELETE FROM {table} WHERE run_id=?", (rid,))
        if rid not in revisions:
            dirty_runs += 1
            continue
        payload = (
            orjson.loads(
                conn.execute(
                    "SELECT payload FROM vis_run_table_meta WHERE run_id=?", (rid,)
                ).fetchone()[0]
            )
            if tail
            else {}
        )
        entries = (
            _scan_run_table_rows(src, rid, after_id=old["last_id"])
            if tail and old is not None and payload
            else _scan_run_tables(src, rid)
        )
        _index_entries(conn, rid, entries, payload)
        last = src.execute(
            "SELECT coalesce(max(id),0) FROM metrics WHERE run_id=?", (rid,)
        ).fetchone()[0]
        conn.execute(
            "INSERT OR REPLACE INTO vis_run_table_meta VALUES(?,?,?,?,?,?,?)",
            (
                rid,
                revisions[rid],
                version if tracked and guarded else -1,
                mutation,
                generation,
                last,
                dumps(payload),
            ),
        )
        dirty_runs += 1
        now = time.monotonic()
        if dirty_runs >= 16 or (now - last_ckpt >= 0.5):
            rollout_index.checkpoint(conn)
            dirty_runs = 0
            last_ckpt = now


def _query_tables_indexed(
    conn,
    high,
    rank_token,
    compact,
    live,
    *,
    run_ids: list[str] | None,
    keys: list[str] | None,
    row_ids: list[str] | None,
    record_id: int | None,
    step: int | None,
    step_min: int | None,
    step_max: int | None,
    needle: str | None,
    rules: list[tuple[str, str, str, Any]],
    sort_kind: str,
    sort_name: str,
    descending: bool,
    limit: int,
    offset: int,
) -> dict[str, Any]:
    base_clauses: list[str] = []
    base_args: list[Any] = []
    if high is not None:
        base_clauses.append("metric_id<=?")
        base_args.append(high)
    if run_ids is not None:
        base_clauses.append("run_id IN (" + ",".join("?" for _ in run_ids) + ")")
        base_args.extend(run_ids)
    if keys is not None:
        if not keys:
            return {
                "items": [],
                "total": 0,
                "columns": [],
                "steps": [],
                "limit": limit,
                "offset": offset,
            }
        base_clauses.append("metric_key IN (" + ",".join("?" for _ in keys) + ")")
        base_args.extend(keys)
    if row_ids is not None:
        if not row_ids:
            return {
                "items": [],
                "total": 0,
                "columns": [],
                "steps": [],
                "limit": limit,
                "offset": offset,
            }
        base_clauses.append("row_id IN (" + ",".join("?" for _ in row_ids) + ")")
        base_args.extend(row_ids)
    if record_id is not None:
        base_clauses.append("metric_id=?")
        base_args.append(record_id)
    if step is not None:
        base_clauses.append("step=?")
        base_args.append(step)
    if step_min is not None:
        base_clauses.append("step>=?")
        base_args.append(step_min)
    if step_max is not None:
        base_clauses.append("step<=?")
        base_args.append(step_max)

    sql_clauses = list(base_clauses)
    sql_args = list(base_args)
    remaining_rules: list[tuple[str, str, str, Any]] = []
    for field_kind, field_name, op, target in rules:
        target_str = "" if target is None else str(target).strip()
        if not target_str:
            continue
        if field_kind == "meta" and field_name in ("step", "row_index", "record_id"):
            col = "metric_id" if field_name == "record_id" else field_name
            num = _to_float(target)
            if num is not None and op in ("eq", "ne", "gt", "gte", "lt", "lte"):
                op_sql = {
                    "eq": "=",
                    "ne": "!=",
                    "gt": ">",
                    "gte": ">=",
                    "lt": "<",
                    "lte": "<=",
                }[op]
                sql_clauses.append(f"{col} {op_sql} ?")
                sql_args.append(num)
                continue
        elif field_kind == "meta" and field_name in ("run_id", "key", "id"):
            col = (
                "metric_key"
                if field_name == "key"
                else ("row_id" if field_name == "id" else "run_id")
            )
            if op == "contains":
                sql_clauses.append(f"instr(lower({col}), ?) > 0")
                sql_args.append(target_str.lower())
                continue
            if op == "eq":
                sql_clauses.append(f"lower({col}) = ?")
                sql_args.append(target_str.lower())
                continue
            if op == "ne":
                sql_clauses.append(f"lower({col}) != ?")
                sql_args.append(target_str.lower())
                continue
        remaining_rules.append((field_kind, field_name, op, target))

    if needle is not None:
        sql_clauses.append("instr(search_text, ?) > 0")
        sql_args.append(needle)

    base_where = " WHERE " + " AND ".join(base_clauses) if base_clauses else ""
    full_where = " WHERE " + " AND ".join(sql_clauses) if sql_clauses else ""

    sql_sort_map = {
        "step": f"step {'DESC' if descending else 'ASC'}, run_id ASC, metric_id ASC, row_index ASC",
        "run_id": f"lower(run_id) {'DESC' if descending else 'ASC'}, step DESC, metric_id ASC, row_index ASC",
        "key": f"lower(metric_key) {'DESC' if descending else 'ASC'}, step DESC, run_id ASC, metric_id ASC, row_index ASC",
        "row_index": f"row_index {'DESC' if descending else 'ASC'}, step DESC, run_id ASC, metric_id ASC",
        "record_id": f"metric_id {'DESC' if descending else 'ASC'}, row_index ASC",
        "id": f"row_id {'DESC' if descending else 'ASC'}",
    }
    if live:
        sql_sort_map["step"] = (
            f"step {'DESC' if descending else 'ASC'},metric_id DESC,row_index ASC,metric_key ASC"
        )
    order_sql = sql_sort_map.get(sort_name) if sort_kind == "meta" else None
    use_sql_fast_path = not remaining_rules and order_sql is not None

    def _row_to_item(
        r: sqlite3.Row, cells_raw: bytes | memoryview | str
    ) -> dict[str, Any]:
        return {
            "id": str(r["row_id"]),
            "run_id": str(r["run_id"]),
            "step": int(r["step"]),
            "key": str(r["metric_key"]),
            "record_id": int(r["metric_id"]),
            "timestamp": r["timestamp"],
            "row_index": int(r["row_index"]),
            "cells": orjson.loads(decode_episode_blob(cells_raw)),
        }

    steps = (
        []
        if compact
        else [
            int(r[0])
            for r in conn.execute(
                f"SELECT DISTINCT step FROM vis_table_rows{base_where} ORDER BY step",
                base_args,
            )
        ]
    )
    # Collect complete column list from vis_table_key_columns for matching runs/keys
    col_clauses: list[str] = []
    col_args: list[Any] = []
    if run_ids is not None:
        col_clauses.append("run_id IN (" + ",".join("?" for _ in run_ids) + ")")
        col_args.extend(run_ids)
    if keys is not None:
        col_clauses.append("metric_key IN (" + ",".join("?" for _ in keys) + ")")
        col_args.extend(keys)
    col_where = " WHERE " + " AND ".join(col_clauses) if col_clauses else ""
    columns: list[str] = []
    col_set: set[str] = set()
    indexed_count = 0
    for crow in conn.execute(
        f"SELECT columns_json,row_count FROM vis_table_key_columns{col_where} ORDER BY run_id, metric_key",
        col_args,
    ):
        indexed_count += crow[1]
        for col in orjson.loads(crow[0]):
            if col not in col_set:
                col_set.add(col)
                columns.append(col)

    if use_sql_fast_path and order_sql is not None:
        total = (
            indexed_count
            if full_where == col_where
            else int(
                conn.execute(
                    f"SELECT COUNT(*) FROM vis_table_rows{full_where}",
                    sql_args,
                ).fetchone()[0]
            )
        )
        read_guard.check_cancelled()
        rows = conn.execute(
            "SELECT row_id, run_id, metric_id, step, timestamp, metric_key, row_index "
            f"FROM vis_table_rows{full_where} ORDER BY {order_sql} LIMIT ? OFFSET ?",
            [*sql_args, limit, offset],
        ).fetchall()
        cells_by_id: dict[str, bytes] = {}
        if rows:
            page_ids = [str(r["row_id"]) for r in rows]
            marks = ",".join("?" for _ in page_ids)
            for cid, cblob in conn.execute(
                f"SELECT row_id, cells_blob FROM vis_table_row_cells WHERE row_id IN ({marks})",
                page_ids,
            ):
                cells_by_id[str(cid)] = cblob
        page = [_row_to_item(r, cells_by_id.get(str(r["row_id"]), b"{}")) for r in rows]
        for item in page:
            for col in item["cells"]:
                if col not in col_set:
                    col_set.add(col)
                    columns.append(col)
        return {
            "items": page,
            "total": total,
            "columns": columns,
            "steps": steps,
            "limit": limit,
            "offset": offset,
        }

    def matches(after):
        # Force the tail range. SQLite otherwise prefers scanning a complete key
        # in step order even when only one new metric record is eligible.
        access = " INDEXED BY samples_watermark" if after is not None else ""
        qualified_where = (
            re.sub(r"\b(row_id|run_id)\b", r"r.\1", full_where) if full_where else ""
        )
        tail_clause = (
            (" AND " if qualified_where else " WHERE ") + "r.metric_id>?"
            if after is not None
            else ""
        )
        cursor = conn.execute(
            "SELECT r.row_id, r.run_id, r.metric_id, r.step, r.timestamp, r.metric_key, r.row_index, c.cells_blob "
            f"FROM vis_table_rows AS r{access} "
            "JOIN vis_table_row_cells AS c ON c.row_id = r.row_id"
            f"{qualified_where}{tail_clause}"
            " ORDER BY r.step DESC, r.run_id ASC, r.metric_id ASC, r.row_index ASC, r.metric_key ASC",
            [*sql_args, *([after] if after is not None else [])],
        )
        for row in cursor:
            read_guard.check_cancelled()
            item = _row_to_item(row, row["cells_blob"])
            if all(
                _matches_filter_value(_table_row_field(item, fk, fn), op, target)
                for fk, fn, op, target in remaining_rules
            ):
                yield item

    page, total = rollout_index.ranked_page(
        matches,
        lambda item: _table_row_field(item, sort_kind, sort_name),
        _sort_key_for_value,
        descending,
        offset,
        limit,
        token=rank_token,
        query=[full_where, sql_args, remaining_rules, sort_kind, sort_name],
        tie=lambda item: (
            -item["step"],
            item["run_id"],
            item["record_id"],
            item["row_index"],
            item["key"],
        ),
    )
    return {
        "items": page,
        "total": total,
        "columns": columns,
        "steps": steps,
        "limit": limit,
        "offset": offset,
    }


def query_tables(
    project: str,
    *,
    run_ids: list[str] | None = None,
    keys: list[str] | None = None,
    row_ids: list[str] | None = None,
    record_id: int | None = None,
    step: int | None = None,
    step_min: int | None = None,
    step_max: int | None = None,
    search: str | None = None,
    filters: list[dict[str, Any]] | None = None,
    sort_by: str = "step",
    sort_scope: str | None = None,
    descending: bool = True,
    limit: int = 200,
    offset: int = 0,
    live: bool = False,
    compact: bool = False,
    snapshot: str | None = None,
) -> dict[str, Any]:
    """Query normalized Table and Media rows across runs and steps."""
    facts.project_info(project)
    if type(limit) is not int or not 1 <= limit <= MAX_PAGE_SIZE:
        raise ValueError(f"limit must be 1..{MAX_PAGE_SIZE}")
    if type(offset) is not int or offset < 0:
        raise ValueError("offset must be nonnegative")
    if type(descending) is not bool:
        raise ValueError("descending must be bool")
    if step_min is not None and step_max is not None and step_min > step_max:
        raise ValueError("step_min exceeds step_max")
    if run_ids is not None and (
        not isinstance(run_ids, list) or not 1 <= len(run_ids) <= 2000
    ):
        raise ValueError("run_ids must contain 1..2000 run IDs")
    if row_ids is not None and (
        not isinstance(row_ids, list)
        or not 1 <= len(row_ids) <= 100
        or any(not isinstance(rid, str) or not rid.strip() for rid in row_ids)
    ):
        raise ValueError("row_ids must contain 1..100 non-empty row IDs")
    if record_id is not None and (type(record_id) is not int or record_id < 1):
        raise ValueError("record_id must be a positive integer")
    rules = _normalize_filter_rules(filters)
    needle = (
        search.strip().lower() if isinstance(search, str) and search.strip() else None
    )
    if sort_scope is None and (not isinstance(sort_by, str) or not sort_by.strip()):
        sort_kind, sort_name = ("meta", "step")
    else:
        sort_kind, sort_name = _resolve_table_field_ref(
            sort_by,
            sort_scope,
            error_label="Invalid sort_by",
        )

    with rollout_index.snapshot(project, "samples", db, _sync_table_rows) as conn:
        high, token = rollout_index.window(
            conn, "vis_table_rows", "metric_id", snapshot
        )
        result = _query_tables_indexed(
            conn,
            high if snapshot else None,
            token if live and not snapshot else None,
            compact,
            live,
            run_ids=run_ids,
            keys=keys,
            row_ids=row_ids,
            record_id=record_id,
            step=step,
            step_min=step_min,
            step_max=step_max,
            needle=needle,
            rules=rules,
            sort_kind=sort_kind,
            sort_name=sort_name,
            descending=descending,
            limit=limit,
            offset=offset,
        )

        if live or snapshot:
            result["snapshot"] = token
        return result


_BORROWED_MEDIA_LOCK = threading.Lock()
_BORROWED_MEDIA_CACHE: dict[tuple[str, str, int, int, int, str], bool] = {}
_BORROWED_MEDIA_CACHE_MAX = 512


def _json_contains_media_ref(value: Any, target: str, depth: int = 0) -> bool:
    if depth > 48:
        return False
    if isinstance(value, dict):
        tag = value.get("_type")
        if isinstance(tag, str) and tag.startswith("trackio."):
            if value.get("file_path") == target:
                return True
        elif tag == "vis.media" or value.get("type") == "media":
            if value.get("path") == target:
                return True
        for child in value.values():
            if _json_contains_media_ref(child, target, depth + 1):
                return True
    elif isinstance(value, list):
        for child in value:
            if _json_contains_media_ref(child, target, depth + 1):
                return True
    return False


def _text_references_media(raw: Any, target: str) -> bool:
    if isinstance(raw, (bytes, memoryview)):
        raw_bytes = bytes(raw)
        if target.encode("utf-8") not in raw_bytes:
            return False
        try:
            text = raw_bytes.decode("utf-8")
        except UnicodeDecodeError:
            return False
    elif isinstance(raw, str):
        if target not in raw:
            return False
        text = raw
    else:
        return False
    try:
        parsed = json.loads(text)
    except (ValueError, RecursionError):
        return False
    return _json_contains_media_ref(parsed, target)


def _project_references_borrowed_media(project: str, relative_path: str) -> bool:
    """Return True iff `project.db` explicitly references `relative_path`.

    Authorizes borrowed cross-project media (e.g. after `vis move-run` or inside a
    standalone imported project bundle) without exposing unmoved source runs and
    without requiring the original source project DB to exist.
    """
    from visml.admission import validate_project_id
    from visml.storage import project_path

    try:
        validate_project_id(project)
        db_file = project_path(project)
        st = os.stat(db_file)
    except (ValueError, FileNotFoundError, OSError):
        return False

    cache_key = (
        str(db_file),
        project,
        st.st_ino,
        st.st_mtime_ns,
        st.st_size,
        relative_path,
    )
    with _BORROWED_MEDIA_LOCK:
        cached = _BORROWED_MEDIA_CACHE.get(cache_key)
    if cached is not None:
        return cached

    found = False
    root = data_root()
    try:
        with db(project, readonly=True, streaming_scan=True) as conn:
            tables = {
                row[0]
                for row in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'"
                )
            }
            for table, fields in (
                ("metrics", ("metrics",)),
                ("system_metrics", ("metrics",)),
                ("traces", ("messages", "metadata", "spans")),
                ("vis_episodes", ("metadata", "summary", "media_json", "payload")),
            ):
                if table not in tables:
                    continue
                cols = {row[1] for row in conn.execute(f'PRAGMA table_info("{table}")')}
                for field in fields:
                    if field not in cols:
                        continue
                    for (val,) in conn.execute(
                        f'SELECT "{field}" FROM "{table}" '
                        f'WHERE instr(CAST("{field}" AS TEXT), ?) > 0',
                        (relative_path,),
                    ):
                        read_guard.check_cancelled()
                        if _text_references_media(val, relative_path):
                            found = True
                            break
                    if found:
                        break
                if found:
                    break
            if not found and "vis_episode_payloads" in tables:
                for (raw,) in conn.execute("SELECT payload FROM vis_episode_payloads"):
                    read_guard.check_cancelled()
                    if raw is None:
                        continue
                    try:
                        decoded = decode_episode_blob(raw, root=root)
                    except Exception:
                        continue
                    if _text_references_media(decoded, relative_path):
                        found = True
                        break
    except (FileNotFoundError, ValueError, sqlite3.Error, OSError):
        return False

    with _BORROWED_MEDIA_LOCK:
        if len(_BORROWED_MEDIA_CACHE) >= _BORROWED_MEDIA_CACHE_MAX:
            _BORROWED_MEDIA_CACHE.clear()
        _BORROWED_MEDIA_CACHE[cache_key] = found
    return found


def _safe_media_parts(project: str, relative_path: str) -> list[str]:
    if (
        not isinstance(relative_path, str)
        or not relative_path
        or len(relative_path) > 2048
        or "\x00" in relative_path
        or "\\" in relative_path
    ):
        raise ValueError("Invalid media path")
    parts = relative_path.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise ValueError("Unsafe media path")
    expected_prefix = canonical_project_name(project)
    if len(parts) < 2:
        raise ValueError("Media path must belong to the requested project")
    if parts[0] != expected_prefix and not _project_references_borrowed_media(
        project, relative_path
    ):
        raise ValueError("Media path must belong to the requested project")
    ext = Path(parts[-1]).suffix.lower()
    if ext not in ALL_MEDIA_MIME:
        raise ValueError(f"Unsupported media file type: {ext or 'none'}")
    return parts


def parse_byte_range(header: str | None, total_size: int) -> tuple[int, int] | None:
    """Parse a single RFC 9110 `bytes=...` Range header into inclusive `(start, end)`."""
    if not header:
        return None
    raw = header.strip()
    if not raw.lower().startswith("bytes="):
        return None
    spec = raw[6:].strip()
    if not spec or "," in spec or "-" not in spec:
        return None
    start_s, end_s = spec.split("-", 1)
    start_s, end_s = start_s.strip(), end_s.strip()
    if not start_s and not end_s:
        return None
    try:
        if not start_s:
            suffix = int(end_s)
            if suffix <= 0 or total_size <= 0:
                raise RangeNotSatisfiable(total_size)
            start = max(0, total_size - suffix)
            end = total_size - 1
            return start, end
        start = int(start_s)
        if start < 0:
            return None
        if total_size <= 0 or start >= total_size:
            raise RangeNotSatisfiable(total_size)
        if not end_s:
            return start, total_size - 1
        end = int(end_s)
        if end < start:
            raise RangeNotSatisfiable(total_size)
        return start, min(end, total_size - 1)
    except ValueError as exc:
        if isinstance(exc, RangeNotSatisfiable):
            raise
        return None


def open_media_file(
    project: str, relative_path: str, *, max_bytes: int | None = None
) -> tuple[int, int, str, int, Path]:
    """Open a project-scoped Trackio media file with strict O_NOFOLLOW containment.

    Returns `(file_fd, file_size, mime, mtime_ns, safe_path)`. Caller owns `file_fd`.
    """
    facts.project_info(project)
    parts = _safe_media_parts(project, relative_path)
    media_root = (data_root() / "media").resolve()
    if not media_root.is_dir():
        raise FileNotFoundError("Media file not found")

    ext = Path(parts[-1]).suffix.lower()
    mime = ALL_MEDIA_MIME[ext]
    limit = (
        max_bytes
        if max_bytes is not None
        else (
            MAX_STREAM_MEDIA_BYTES
            if mime.startswith(("video/", "audio/"))
            else MAX_MEDIA_BYTES
        )
    )

    dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    try:
        fd = os.open(media_root, os.O_RDONLY | os.O_DIRECTORY)
    except OSError as exc:
        raise FileNotFoundError("Media file not found") from exc

    try:
        for segment in parts[:-1]:
            try:
                child = os.open(segment, dir_flags, dir_fd=fd)
            except OSError as exc:
                raise FileNotFoundError("Media file not found") from exc
            os.close(fd)
            fd = child

        try:
            file_fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd)
        except OSError as exc:
            raise FileNotFoundError("Media file not found") from exc
    finally:
        os.close(fd)

    try:
        info = os.fstat(file_fd)
        if not stat.S_ISREG(info.st_mode):
            raise FileNotFoundError("Media path is not a regular file")
        if info.st_size > limit:
            raise ValueError("Media file exceeds maximum allowed size")
        safe_path = media_root.joinpath(*parts)
        return file_fd, int(info.st_size), mime, int(info.st_mtime_ns), safe_path
    except BaseException:
        os.close(file_fd)
        raise


def read_media(project: str, relative_path: str) -> tuple[bytes, str]:
    """Read a project-scoped Trackio media file without following symlinks outside media root."""
    file_fd, _size, mime, _mtime_ns, _path = open_media_file(
        project, relative_path, max_bytes=MAX_MEDIA_BYTES
    )
    try:
        with os.fdopen(file_fd, "rb") as handle:
            file_fd = -1
            data = handle.read(MAX_MEDIA_BYTES + 1)
    finally:
        if file_fd >= 0:
            os.close(file_fd)

    if len(data) > MAX_MEDIA_BYTES:
        raise ValueError("Media file exceeds maximum allowed size")
    return data, mime


_MEDIA_PREVIEW_GATE = read_guard.KeyedGate()
_PREVIEW_PRUNE_LOCK = threading.Lock()
_PREVIEW_PRUNE_WRITES = 0
_PREVIEW_PRUNE_LAST_TS = 0.0
_PREVIEW_PRUNE_INTERVAL_S = 30.0
_PREVIEW_PRUNE_BATCH = 64


def _prune_preview_cache(cache_dir: Path) -> None:
    global _PREVIEW_PRUNE_WRITES, _PREVIEW_PRUNE_LAST_TS
    now = time.monotonic()
    with _PREVIEW_PRUNE_LOCK:
        _PREVIEW_PRUNE_WRITES += 1
        if (
            _PREVIEW_PRUNE_WRITES < _PREVIEW_PRUNE_BATCH
            and now - _PREVIEW_PRUNE_LAST_TS < _PREVIEW_PRUNE_INTERVAL_S
        ):
            return
        _PREVIEW_PRUNE_WRITES = 0
        _PREVIEW_PRUNE_LAST_TS = now
    try:
        entries = list(cache_dir.iterdir())
        if len(entries) <= _PREVIEW_CACHE_MAX_FILES:
            return
        entries.sort(key=lambda p: p.stat().st_mtime)
        for victim in entries[: len(entries) - (_PREVIEW_CACHE_MAX_FILES // 2)]:
            try:
                victim.unlink()
            except OSError:
                pass
    except OSError:
        pass


def read_media_preview(
    project: str,
    relative_path: str,
    *,
    preview: str | None = None,
    max_width: int | None = None,
) -> tuple[bytes, str] | None:
    """Return a cached low-bandwidth thumbnail (image) or poster frame (video), or None."""
    file_fd, size, mime, mtime_ns, safe_path = open_media_file(project, relative_path)
    try:
        width = max(64, min(int(max_width or 480), 2048))
        try:
            cache_dir = sidecar_dir(data_root(), "media-previews", create=False)
        except OSError:
            return None
        key = digest([project, relative_path, size, mtime_ns, preview or "", width])

        if preview == "poster":
            if not mime.startswith("video/"):
                return None
            cached = cache_dir / f"{key}.jpg"
            if cached.is_file() and not cached.is_symlink():
                return cached.read_bytes(), "image/jpeg"
            ffmpeg = shutil.which("ffmpeg")
            if not ffmpeg:
                return None
            # Re-verify path identity matches the O_NOFOLLOW fd before invoking ffmpeg.
            fd_info = os.fstat(file_fd)
            path_info = os.lstat(safe_path)
            if (
                stat.S_ISLNK(path_info.st_mode)
                or path_info.st_ino != fd_info.st_ino
                or path_info.st_dev != fd_info.st_dev
            ):
                return None
            with _MEDIA_PREVIEW_GATE.acquire(("poster", key)):
                if cached.is_file() and not cached.is_symlink():
                    return cached.read_bytes(), "image/jpeg"
                try:
                    cache_dir = sidecar_dir(data_root(), "media-previews", create=True)
                except OSError:
                    return None
                cached = cache_dir / f"{key}.jpg"
                with read_guard.MEDIA_TRANSCODE_BULKHEAD.acquire():
                    if cached.is_file() and not cached.is_symlink():
                        return cached.read_bytes(), "image/jpeg"
                    tmp_fd, tmp_name = tempfile.mkstemp(
                        prefix=".poster-", suffix=".jpg", dir=cache_dir
                    )
                    os.close(tmp_fd)
                    tmp_path = Path(tmp_name)
                    try:
                        rc = read_guard.run_cancellable_subprocess(
                            [
                                ffmpeg,
                                "-hide_banner",
                                "-loglevel",
                                "error",
                                "-y",
                                "-i",
                                str(safe_path),
                                "-frames:v",
                                "1",
                                "-vf",
                                f"scale='min({width},iw)':-2",
                                "-q:v",
                                "5",
                                str(tmp_path),
                            ],
                            timeout=6.0,
                        )
                        if (
                            rc != 0
                            or not tmp_path.is_file()
                            or tmp_path.stat().st_size == 0
                        ):
                            tmp_path.unlink(missing_ok=True)
                            return None
                        data = tmp_path.read_bytes()
                        os.replace(tmp_path, cached)
                        _prune_preview_cache(cache_dir)
                        return data, "image/jpeg"
                    except (OSError, subprocess.SubprocessError):
                        tmp_path.unlink(missing_ok=True)
                        return None
                    except BaseException:
                        tmp_path.unlink(missing_ok=True)
                        raise

        if max_width is not None and mime.startswith("image/") and mime != "image/gif":
            cached = cache_dir / f"{key}.webp"
            if cached.is_file() and not cached.is_symlink():
                return cached.read_bytes(), "image/webp"
            try:
                from PIL import Image
            except ImportError:
                return None
            with _MEDIA_PREVIEW_GATE.acquire(("thumb", key)):
                if cached.is_file() and not cached.is_symlink():
                    return cached.read_bytes(), "image/webp"
                with read_guard.MEDIA_TRANSCODE_BULKHEAD.acquire():
                    if cached.is_file() and not cached.is_symlink():
                        return cached.read_bytes(), "image/webp"
                    with os.fdopen(file_fd, "rb") as handle:
                        file_fd = -1
                        try:
                            with Image.open(handle) as img:
                                if img.width <= width:
                                    return None
                                img.thumbnail((width, width * 4))
                                buf = io.BytesIO()
                                img.save(buf, format="WEBP", quality=80)
                                data = buf.getvalue()
                        except Exception:
                            return None
                    read_guard.check_cancelled()
                    try:
                        cache_dir = sidecar_dir(
                            data_root(), "media-previews", create=True
                        )
                        cached = cache_dir / f"{key}.webp"
                        tmp_fd, tmp_name = tempfile.mkstemp(
                            prefix=".thumb-", suffix=".webp", dir=cache_dir
                        )
                        try:
                            with os.fdopen(tmp_fd, "wb") as out:
                                out.write(data)
                            os.replace(tmp_name, cached)
                            _prune_preview_cache(cache_dir)
                        except OSError:
                            Path(tmp_name).unlink(missing_ok=True)
                    except OSError:
                        pass
                    return data, "image/webp"

        return None
    finally:
        if file_fd >= 0:
            os.close(file_fd)
