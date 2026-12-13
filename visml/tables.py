"""Read/query services for logged Trackio Tables and multimodal media (images, GIF, audio, video).

Reads directly from Trackio's factual SQLite `metrics` rows and serves project-scoped
media files from `<data_root>/media/<canonical_project>/` with strict path and symlink
containment. Never invents synthetic data or mutates applied database migrations.
"""

from __future__ import annotations

import json
import math
import os
import sqlite3
import stat
from pathlib import Path
from typing import Any

import orjson

from trackio.utils import canonical_project_name
from visml import facts, read_guard
from visml.storage import data_root, db, digest, dumps, register_run_cleanup

_CACHE_WRITE_BUSY_TIMEOUT_MS = 250

register_run_cleanup("vis_run_table_catalog")
register_run_cleanup("vis_run_table_meta")
register_run_cleanup("vis_table_rows")
register_run_cleanup("vis_table_key_columns")

MAX_PAGE_SIZE = 500
MAX_MEDIA_BYTES = 64 * 1024 * 1024

_IMAGE_MIME = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".avif": "image/avif",
}
_AUDIO_MIME = {
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".flac": "audio/flac",
    ".m4a": "audio/mp4",
}
_VIDEO_MIME = {
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".m4v": "video/mp4",
}
_ALL_MEDIA_MIME = {**_IMAGE_MIME, **_AUDIO_MIME, **_VIDEO_MIME}
_TRACKIO_MEDIA_TYPES = {
    "trackio.image": "image",
    "trackio.audio": "audio",
    "trackio.video": "video",
}


def _clean_json(value: Any) -> Any:
    if isinstance(value, float) and not math.isfinite(value):
        return {"nonfinite": str(value)}
    if isinstance(value, dict):
        return {str(k): _clean_json(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_clean_json(v) for v in value]
    return value


def _infer_kind_and_mime(raw_kind: str, rel_path: str) -> tuple[str, str]:
    ext = Path(rel_path).suffix.lower()
    if ext == ".gif":
        return "image", "image/gif"
    if ext in _IMAGE_MIME:
        return "image", _IMAGE_MIME[ext]
    if ext in _AUDIO_MIME:
        return "audio", _AUDIO_MIME[ext]
    if ext in _VIDEO_MIME:
        if raw_kind == "audio" and ext == ".webm":
            return "audio", "audio/webm"
        return "video", _VIDEO_MIME[ext]
    fallback_mime = {
        "image": "image/png",
        "audio": "audio/wav",
        "video": "video/mp4",
    }.get(raw_kind, "application/octet-stream")
    return raw_kind, fallback_mime


def _is_media_dict(value: Any) -> bool:
    if not isinstance(value, dict):
        return False
    tag = value.get("_type")
    if tag in _TRACKIO_MEDIA_TYPES and isinstance(value.get("file_path"), str):
        return True
    if (
        tag == "vis.media"
        and value.get("kind") in ("image", "audio", "video")
        and isinstance(value.get("path"), str)
    ):
        return True
    return False


def _normalize_media(value: dict[str, Any]) -> dict[str, Any]:
    tag = value.get("_type")
    if tag == "vis.media":
        rel_path = str(value["path"]).replace("\\", "/")
        raw_kind = str(value["kind"])
    else:
        rel_path = str(value["file_path"]).replace("\\", "/")
        raw_kind = _TRACKIO_MEDIA_TYPES[str(tag)]
    kind, mime = _infer_kind_and_mime(raw_kind, rel_path)
    out: dict[str, Any] = {
        "_type": "vis.media",
        "kind": kind,
        "path": rel_path,
        "mime": value.get("mime") or mime,
    }
    if value.get("caption") is not None:
        out["caption"] = str(value["caption"])
    if isinstance(value.get("meta"), dict):
        out["meta"] = _clean_json(value["meta"])
    return out


def _is_media_value(value: Any) -> bool:
    if _is_media_dict(value):
        return True
    if (
        isinstance(value, list)
        and len(value) > 0
        and all(_is_media_dict(v) for v in value)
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
    if _is_media_dict(value):
        return _normalize_media(value)
    if (
        isinstance(value, list)
        and len(value) > 0
        and all(_is_media_dict(v) for v in value)
    ):
        return [_normalize_media(v) for v in value]
    return _clean_json(value)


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


def _scan_run_tables(conn, rid: str) -> dict[str, dict[str, Any]]:
    """Scan a single run's metrics rows containing Trackio tables/media."""
    per_key: dict[str, dict[str, Any]] = {}
    cursor = conn.execute(
        "SELECT id, step, timestamp, metrics FROM metrics "
        "WHERE run_id=? AND instr(metrics, '\"_type\"') > 0 ORDER BY id",
        (rid,),
    )
    while True:
        read_guard.check_cancelled()
        batch = cursor.fetchmany(1024)
        if not batch:
            break
        for row in batch:
            payload = orjson.loads(row["metrics"])
            if not isinstance(payload, dict):
                continue
            step_val = int(row["step"])
            rec_id = int(row["id"])
            ts = row["timestamp"]
            for key, value in payload.items():
                kind, expanded = _expand_entry_rows(
                    rid, rec_id, step_val, ts, key, value
                )
                if kind is None:
                    continue
                info = per_key.setdefault(
                    key,
                    {
                        "kind": kind,
                        "media_kinds": set(),
                        "count": 0,
                        "columns": [],
                        "_col_set": set(),
                        "steps": set(),
                    },
                )
                if kind == "table":
                    info["kind"] = "table"
                info["count"] += len(expanded)
                info["steps"].add(step_val)
                for item in expanded:
                    for col, cell in item["cells"].items():
                        if col not in info["_col_set"]:
                            info["_col_set"].add(col)
                            info["columns"].append(col)
                        _collect_media_kinds(cell, info["media_kinds"])
    return {
        key: {
            "kind": info["kind"],
            "media_kinds": sorted(info["media_kinds"]),
            "count": info["count"],
            "columns": info["columns"],
            "steps": sorted(info["steps"]),
        }
        for key, info in per_key.items()
    }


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


def _load_or_build_table_catalog(project: str) -> list[dict[str, Any]]:
    """Shared implementation for table_catalog and lightweight table_summary.

    Uses fine-grained `vis_table_revisions` triggers so pure scalar metric appends
    never trigger `_scan_run_tables` rescans, while mixed rows, UPDATEs, DELETEs,
    and legacy DBs remain conservatively safe.
    """
    facts.project_info(project)
    db_id = facts.db_identity(project)
    updated_runs: dict[str, tuple[int, int, dict[str, dict[str, Any]]]] = {}
    deleted_runs: list[str] = []
    tbl_tracker_ready = False
    with db(project, readonly=True) as conn:
        conn.execute("BEGIN")
        revisions = facts.run_data_revisions(conn)
        tbl_tracker_ready, tbl_revs = facts.read_table_revisions(conn)
        if tbl_tracker_ready:
            watermark = digest(
                ("tbl", [(rid, tbl_revs.get(rid, 0)) for rid in sorted(revisions)])
            )
        else:
            watermark = digest(sorted(revisions.items()))
        mem_hit = facts.query_mem_get(("table_catalog", db_id, watermark))
        if mem_hit is not None:
            return mem_hit
        cached = conn.execute(
            "SELECT payload FROM vis_query_cache WHERE kind='table_catalog' AND watermark=?",
            (watermark,),
        ).fetchone()
        if cached:
            parsed = orjson.loads(cached[0])
            facts.query_mem_put(("table_catalog", db_id, watermark), parsed)
            return parsed

        has_run_cache = bool(
            conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_run_table_catalog'"
            ).fetchone()
        )
        cached_per_run: dict[str, tuple[int, int, dict[str, dict[str, Any]]]] = {}
        if has_run_cache:
            cat_cols = {
                r["name"]
                for r in conn.execute("PRAGMA table_info(vis_run_table_catalog)")
            }
            if "table_rev" in cat_cols:
                q_cat = "SELECT run_id, revision, table_rev, payload FROM vis_run_table_catalog"
            else:
                q_cat = "SELECT run_id, revision, -1 AS table_rev, payload FROM vis_run_table_catalog"
            for row in conn.execute(q_cat):
                cached_per_run[row["run_id"]] = (
                    int(row["revision"]),
                    int(row["table_rev"]),
                    orjson.loads(row["payload"]),
                )

        run_payloads: dict[str, dict[str, dict[str, Any]]] = {}
        for rid, rev in revisions.items():
            read_guard.check_cancelled()
            hit = cached_per_run.get(rid)
            cur_tbl_rev = tbl_revs.get(rid, 0)
            if hit is not None and (
                (rev > 0 and hit[0] == rev)
                or (tbl_tracker_ready and hit[1] >= 0 and hit[1] == cur_tbl_rev)
            ):
                run_payloads[rid] = hit[2]
            else:
                scanned = _scan_run_tables(conn, rid)
                run_payloads[rid] = scanned
                updated_runs[rid] = (rev, cur_tbl_rev, scanned)
        deleted_runs = [rid for rid in cached_per_run if rid not in revisions]

    _result_cat = _merge_run_table_entries(run_payloads)
    read_guard.check_cancelled()
    try:
        with facts.open_cache_db(
            db, project, busy_timeout_ms=_CACHE_WRITE_BUSY_TIMEOUT_MS
        ) as conn:
            conn.execute("BEGIN IMMEDIATE")
            facts.ensure_table_change_tracker(conn)
            conn.execute(
                "CREATE TABLE IF NOT EXISTS vis_run_table_catalog("
                "run_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, "
                "payload TEXT NOT NULL, table_rev INTEGER NOT NULL DEFAULT -1) WITHOUT ROWID"
            )
            cat_cols = {
                r["name"]
                for r in conn.execute("PRAGMA table_info(vis_run_table_catalog)")
            }
            if "table_rev" not in cat_cols:
                conn.execute(
                    "ALTER TABLE vis_run_table_catalog ADD COLUMN table_rev INTEGER NOT NULL DEFAULT -1"
                )
            conn.execute(
                "CREATE TABLE IF NOT EXISTS vis_table_summary_runs("
                "run_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, "
                "table_rev INTEGER NOT NULL DEFAULT -1, payload TEXT NOT NULL) WITHOUT ROWID"
            )
            if deleted_runs:
                conn.executemany(
                    "DELETE FROM vis_run_table_catalog WHERE run_id=?",
                    [(rid,) for rid in deleted_runs],
                )
                conn.executemany(
                    "DELETE FROM vis_table_summary_runs WHERE run_id=?",
                    [(rid,) for rid in deleted_runs],
                )
            if updated_runs:
                rows_to_store = []
                summary_rows_to_store = []
                for rid, (rev, tbl_rev, pl) in updated_runs.items():
                    resolved_tr = facts.resolve_write_table_rev(
                        conn, rid, rev, tbl_tracker_ready, tbl_rev
                    )
                    rows_to_store.append((rid, rev, dumps(pl), resolved_tr))
                    compact_pl = {
                        k: {
                            "kind": v["kind"],
                            "media_kinds": list(v.get("media_kinds") or []),
                            "count": v["count"],
                            "columns": list(v.get("columns") or [])[:12],
                            "steps": [],
                        }
                        for k, v in pl.items()
                    }
                    summary_rows_to_store.append(
                        (rid, rev, resolved_tr, dumps(compact_pl))
                    )
                conn.executemany(
                    "INSERT INTO vis_run_table_catalog(run_id,revision,payload,table_rev) VALUES(?,?,?,?) "
                    "ON CONFLICT(run_id) DO UPDATE SET revision=excluded.revision,"
                    "payload=excluded.payload,table_rev=excluded.table_rev",
                    rows_to_store,
                )
                conn.executemany(
                    "INSERT INTO vis_table_summary_runs(run_id,revision,table_rev,payload) VALUES(?,?,?,?) "
                    "ON CONFLICT(run_id) DO UPDATE SET revision=excluded.revision,"
                    "table_rev=excluded.table_rev,payload=excluded.payload",
                    summary_rows_to_store,
                )
            if not tbl_tracker_ready and not updated_runs and revisions:
                for rid, rev in revisions.items():
                    resolved_tr = facts.resolve_write_table_rev(
                        conn, rid, rev, False, 0
                    )
                    if resolved_tr >= 0:
                        conn.execute(
                            "UPDATE vis_run_table_catalog SET table_rev=? WHERE run_id=? AND revision=?",
                            (resolved_tr, rid, rev),
                        )
                        conn.execute(
                            "UPDATE vis_table_summary_runs SET table_rev=? WHERE run_id=? AND revision=?",
                            (resolved_tr, rid, rev),
                        )
            conn.execute(
                "INSERT INTO vis_query_cache VALUES('table_catalog',?,?) "
                "ON CONFLICT(kind) DO UPDATE SET watermark=excluded.watermark,payload=excluded.payload",
                (watermark, dumps(_result_cat)),
            )
    except Exception:
        # Derived cache persistence is best-effort; never fail a read under write contention.
        pass
    facts.query_mem_put(("table_catalog", db_id, watermark), _result_cat)
    return _result_cat


def table_catalog(
    project: str, run_ids: list[str] | None = None
) -> list[dict[str, Any]]:
    """Discover all logged Table and Media keys across a project's metrics rows.

    Uses per-run table-change-indexed caching (`vis_run_table_catalog` + `vis_table_revisions`)
    so live scalar writes never rescan tables and table writes only scan the changed run.
    """
    facts.project_info(project)
    if run_ids is not None:
        if not isinstance(run_ids, list) or not 1 <= len(run_ids) <= 2000:
            raise ValueError("run_ids must contain 1..2000 run IDs")
        run_payloads: dict[str, dict[str, dict[str, Any]]] = {}
        with db(project, readonly=True) as conn:
            for rid in sorted(set(run_ids)):
                run_payloads[rid] = _scan_run_tables(conn, rid)
        return _merge_run_table_entries(run_payloads)

    return _load_or_build_table_catalog(project)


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

    Reads only persisted per-run table summaries (`vis_table_summary_runs` or
    `vis_run_table_catalog`) and NEVER triggers online `_scan_run_tables`.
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
        existing_tables = {
            r[0]
            for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' "
                "AND name IN ('vis_table_summary_runs','vis_run_table_catalog')"
            )
        }
        persisted: dict[str, tuple[int, int, dict[str, dict[str, Any]]]] = {}
        if "vis_table_summary_runs" in existing_tables:
            for row in conn.execute(
                "SELECT run_id, revision, table_rev, payload FROM vis_table_summary_runs"
            ):
                persisted[row["run_id"]] = (
                    int(row["revision"]),
                    int(row["table_rev"]),
                    orjson.loads(row["payload"]),
                )
        if "vis_run_table_catalog" in existing_tables:
            cat_cols = {
                r["name"]
                for r in conn.execute("PRAGMA table_info(vis_run_table_catalog)")
            }
            q_cat = (
                "SELECT run_id, revision, table_rev, payload FROM vis_run_table_catalog"
                if "table_rev" in cat_cols
                else "SELECT run_id, revision, -1 AS table_rev, payload FROM vis_run_table_catalog"
            )
            for row in conn.execute(q_cat):
                rid = row["run_id"]
                if rid not in persisted:
                    persisted[rid] = (
                        int(row["revision"]),
                        int(row["table_rev"]),
                        orjson.loads(row["payload"]),
                    )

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
            is_current = (rev > 0 and hit_rev == rev) or (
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
    only falls back to `_load_or_build_table_catalog` on cold/stale DBs when `allow_scan=True`.
    """
    snap = read_table_summary(project)
    if snap["status"] == "current" and snap["items"] is not None:
        return snap["items"]
    if not allow_scan:
        raise LookupError(
            f"Table summary is {snap['status']} and online detail scanning is disabled"
        )
    return _compact_table_summary_items(_load_or_build_table_catalog(project))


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


def _normalize_filter_rules(
    filters: list[dict[str, Any]] | None,
) -> list[tuple[str, str, Any]]:
    if not filters:
        return []
    if not isinstance(filters, list) or len(filters) > 30:
        raise ValueError("filters must be a list of at most 30 rules")
    normalized: list[tuple[str, str, Any]] = []
    for rule in filters:
        if not isinstance(rule, dict):
            raise ValueError("Each filter rule must be an object")
        field = rule.get("field")
        op = rule.get("op")
        if not isinstance(field, str) or not field.strip() or len(field) > 256:
            raise ValueError("Invalid filter field")
        if not isinstance(op, str) or op not in _FILTER_OPS:
            raise ValueError(f"Invalid filter op: {op}")
        normalized.append((field.strip(), op, rule.get("value")))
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


def _table_row_field(item: dict[str, Any], field: str) -> Any:
    if field in ("run", "run_id", "__run__"):
        return item["run_id"]
    if field in ("step", "__step__"):
        return item["step"]
    if field in ("row_index", "#row"):
        return item["row_index"]
    if field == "key":
        return item["key"]
    return item["cells"].get(field)


def _sort_key_for_value(val: Any) -> tuple[int, float, str]:
    if val is None:
        return (2, 0.0, "")
    if isinstance(val, bool):
        return (0, 1.0 if val else 0.0, "")
    if isinstance(val, (int, float)):
        return (0, float(val), "")
    return (1, 0.0, _cell_search_text(val).lower())


def _ensure_table_row_schema(conn: sqlite3.Connection) -> None:
    facts.ensure_mutation_tracker(conn)
    facts.ensure_table_change_tracker(conn)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_run_table_meta("
        "run_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, "
        "last_metric_id INTEGER NOT NULL, row_count INTEGER NOT NULL, "
        "mutation_seq INTEGER NOT NULL DEFAULT -1, "
        "table_rev INTEGER NOT NULL DEFAULT -1) WITHOUT ROWID"
    )
    cols = {r["name"] for r in conn.execute("PRAGMA table_info(vis_run_table_meta)")}
    if "mutation_seq" not in cols:
        conn.execute(
            "ALTER TABLE vis_run_table_meta ADD COLUMN mutation_seq INTEGER NOT NULL DEFAULT -1"
        )
    if "table_rev" not in cols:
        conn.execute(
            "ALTER TABLE vis_run_table_meta ADD COLUMN table_rev INTEGER NOT NULL DEFAULT -1"
        )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_table_key_columns("
        "run_id TEXT NOT NULL, metric_key TEXT NOT NULL, columns_json TEXT NOT NULL, "
        "PRIMARY KEY(run_id, metric_key)) WITHOUT ROWID"
    )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_table_rows("
        "row_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, metric_id INTEGER NOT NULL, "
        "step INTEGER NOT NULL, timestamp TEXT, metric_key TEXT NOT NULL, "
        "kind TEXT NOT NULL, row_index INTEGER NOT NULL, "
        "cells_json TEXT NOT NULL, search_text TEXT NOT NULL)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_vis_table_rows_key_step "
        "ON vis_table_rows(metric_key, step DESC, run_id ASC, metric_id ASC, row_index ASC)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_vis_table_rows_run_key "
        "ON vis_table_rows(run_id, metric_key, step DESC)"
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


def _scan_run_table_rows(
    conn: sqlite3.Connection, rid: str, *, after_id: int = 0
) -> tuple[list[tuple[Any, ...]], dict[str, list[str]]]:
    """Scan table/media rows for a single run (optionally only id > after_id)."""
    rows_out: list[tuple[Any, ...]] = []
    cols_by_key: dict[str, list[str]] = {}
    col_sets: dict[str, set[str]] = {}
    if after_id > 0:
        cursor = conn.execute(
            "SELECT id, step, timestamp, metrics FROM metrics "
            "WHERE run_id=? AND id>? AND instr(metrics, '\"_type\"') > 0 ORDER BY id",
            (rid, after_id),
        )
    else:
        cursor = conn.execute(
            "SELECT id, step, timestamp, metrics FROM metrics "
            "WHERE run_id=? AND instr(metrics, '\"_type\"') > 0 ORDER BY id",
            (rid,),
        )
    while True:
        read_guard.check_cancelled()
        batch = cursor.fetchmany(1024)
        if not batch:
            break
        for row in batch:
            payload = orjson.loads(row["metrics"])
            if not isinstance(payload, dict):
                continue
            step_val = int(row["step"])
            rec_id = int(row["id"])
            ts = row["timestamp"]
            for key, value in payload.items():
                kind, expanded = _expand_entry_rows(
                    rid, rec_id, step_val, ts, key, value
                )
                if kind is None:
                    continue
                c_list = cols_by_key.setdefault(key, [])
                c_set = col_sets.setdefault(key, set())
                for item in expanded:
                    for col in item["cells"]:
                        if col not in c_set:
                            c_set.add(col)
                            c_list.append(col)
                    rows_out.append(
                        (
                            item["id"],
                            rid,
                            rec_id,
                            step_val,
                            ts,
                            key,
                            kind,
                            int(item["row_index"]),
                            dumps(item["cells"]),
                            _table_row_search_text(item),
                        )
                    )
    return rows_out, cols_by_key


def _sync_table_rows(project: str, run_ids: list[str] | None) -> bool:
    """Incrementally keep `vis_table_rows` synced per run so `query_tables` never scans scalar metrics."""
    meta_updates: list[tuple[str, int, int, int]] = []
    full_replace_runs: dict[
        str, tuple[list[tuple[Any, ...]], dict[str, list[str]]]
    ] = {}
    append_runs: dict[str, tuple[list[tuple[Any, ...]], dict[str, list[str]]]] = {}
    deleted_runs: list[str] = []

    with db(project, readonly=True) as conn:
        conn.execute("BEGIN")
        revisions = {
            r[0]: int(r[1])
            for r in conn.execute(
                "SELECT run_id,revision FROM vis_data_revisions ORDER BY run_id"
            )
        }
        if not revisions and conn.execute("SELECT 1 FROM metrics LIMIT 1").fetchone():
            for (rid,) in conn.execute("SELECT DISTINCT run_id FROM metrics"):
                read_guard.check_cancelled()
                revisions.setdefault(rid, 0)

        existing_tables = {
            r[0]
            for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' "
                "AND name IN ('vis_run_table_meta','vis_table_rows','vis_table_key_columns','vis_run_table_catalog')"
            )
        }
        has_index = {
            "vis_run_table_meta",
            "vis_table_rows",
            "vis_table_key_columns",
        }.issubset(existing_tables)

        tracker_ready, mut_seqs = facts.read_mutation_seqs(conn)
        tbl_tracker_ready, tbl_revs = facts.read_table_revisions(conn)
        meta_by_run: dict[str, tuple[int, int, int, int, int]] = {}
        if has_index:
            meta_cols = {
                r["name"] for r in conn.execute("PRAGMA table_info(vis_run_table_meta)")
            }
            mut_col = (
                "mutation_seq" if "mutation_seq" in meta_cols else "-1 AS mutation_seq"
            )
            tbl_col = "table_rev" if "table_rev" in meta_cols else "-1 AS table_rev"
            q_tmeta = (
                f"SELECT run_id, revision, last_metric_id, row_count, {mut_col}, {tbl_col} "
                "FROM vis_run_table_meta"
            )
            for row in conn.execute(q_tmeta):
                meta_by_run[row["run_id"]] = (
                    int(row["revision"]),
                    int(row["last_metric_id"]),
                    int(row["row_count"]),
                    int(row["mutation_seq"]),
                    int(row["table_rev"]),
                )

        empty_catalog_runs: dict[str, int] = {}
        if "vis_run_table_catalog" in existing_tables:
            for row in conn.execute(
                "SELECT run_id, revision FROM vis_run_table_catalog WHERE payload='{}'"
            ):
                empty_catalog_runs[row["run_id"]] = int(row["revision"])

        target_runs = (
            sorted(set(run_ids)) if run_ids is not None else sorted(revisions.keys())
        )
        deleted_runs = [rid for rid in meta_by_run if rid not in revisions]

        existing_cols_by_run: dict[str, dict[str, list[str]]] = {}
        for rid in target_runs:
            read_guard.check_cancelled()
            rev = revisions.get(rid, 0)
            meta = meta_by_run.get(rid)
            cur_tbl_rev = tbl_revs.get(rid, 0)
            if (
                has_index
                and meta is not None
                and (
                    (rev > 0 and meta[0] == rev)
                    or (tbl_tracker_ready and meta[4] >= 0 and meta[4] == cur_tbl_rev)
                )
            ):
                continue
            if rev == 0 and rid not in revisions:
                continue
            # If table_catalog already verified this run has 0 tables at `rev`, skip scanning metrics.
            if rev > 0 and empty_catalog_runs.get(rid) == rev:
                meta_updates.append((rid, rev, 0, 0))
                full_replace_runs[rid] = ([], {})
                continue

            stat_row = conn.execute(
                "SELECT COUNT(*) n, MAX(id) max_id FROM metrics WHERE run_id=?",
                (rid,),
            ).fetchone()
            cur_n = int(stat_row["n"]) if stat_row else 0
            cur_max_id = int(stat_row["max_id"] or 0) if stat_row else 0
            if has_index and meta is not None and meta[0] == rev and meta[2] == cur_n:
                continue
            if cur_n == 0:
                meta_updates.append((rid, rev, 0, 0))
                full_replace_runs[rid] = ([], {})
                continue

            can_incremental = False
            if has_index and meta is not None and tracker_ready:
                _, prev_last_id, prev_rows, prev_mut_seq, _ = meta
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
                _, prev_last_id, _, _, _ = meta
                new_rows, new_cols = _scan_run_table_rows(
                    conn, rid, after_id=prev_last_id
                )
                if rid not in existing_cols_by_run:
                    cur_cols: dict[str, list[str]] = {}
                    for crow in conn.execute(
                        "SELECT metric_key, columns_json FROM vis_table_key_columns WHERE run_id=?",
                        (rid,),
                    ):
                        cur_cols[crow["metric_key"]] = orjson.loads(
                            crow["columns_json"]
                        )
                    existing_cols_by_run[rid] = cur_cols
                merged_cols = dict(existing_cols_by_run[rid])
                for mk, cols in new_cols.items():
                    base = list(merged_cols.get(mk, []))
                    seen = set(base)
                    for col in cols:
                        if col not in seen:
                            seen.add(col)
                            base.append(col)
                    merged_cols[mk] = base
                append_runs[rid] = (new_rows, merged_cols)
            else:
                all_r, cols_map = _scan_run_table_rows(conn, rid)
                full_replace_runs[rid] = (all_r, cols_map)
            meta_updates.append((rid, rev, cur_max_id, cur_n))

        if has_index and not meta_updates and not deleted_runs:
            return True

    read_guard.check_cancelled()
    try:
        with facts.open_cache_db(
            db, project, busy_timeout_ms=_CACHE_WRITE_BUSY_TIMEOUT_MS
        ) as conn:
            conn.execute("BEGIN IMMEDIATE")
            _ensure_table_row_schema(conn)
            for rid in deleted_runs:
                conn.execute("DELETE FROM vis_table_rows WHERE run_id=?", (rid,))
                conn.execute("DELETE FROM vis_table_key_columns WHERE run_id=?", (rid,))
                conn.execute("DELETE FROM vis_run_table_meta WHERE run_id=?", (rid,))
            for rid, (r_rows, r_cols) in full_replace_runs.items():
                conn.execute("DELETE FROM vis_table_rows WHERE run_id=?", (rid,))
                conn.execute("DELETE FROM vis_table_key_columns WHERE run_id=?", (rid,))
                if r_rows:
                    conn.executemany(
                        "INSERT OR REPLACE INTO vis_table_rows VALUES(?,?,?,?,?,?,?,?,?,?)",
                        r_rows,
                    )
                if r_cols:
                    conn.executemany(
                        "INSERT OR REPLACE INTO vis_table_key_columns VALUES(?,?,?)",
                        [(rid, mk, dumps(cols)) for mk, cols in r_cols.items()],
                    )
            for rid, (r_rows, r_cols) in append_runs.items():
                if r_rows:
                    conn.executemany(
                        "INSERT OR REPLACE INTO vis_table_rows VALUES(?,?,?,?,?,?,?,?,?,?)",
                        r_rows,
                    )
                if r_cols:
                    conn.executemany(
                        "INSERT OR REPLACE INTO vis_table_key_columns VALUES(?,?,?)",
                        [(rid, mk, dumps(cols)) for mk, cols in r_cols.items()],
                    )
            if meta_updates:
                meta_with_mut = [
                    (
                        rid,
                        rev,
                        last_id,
                        rc,
                        facts.resolve_write_mutation_seq(
                            conn, rid, rev, tracker_ready, mut_seqs.get(rid, 0)
                        ),
                        facts.resolve_write_table_rev(
                            conn, rid, rev, tbl_tracker_ready, tbl_revs.get(rid, 0)
                        ),
                    )
                    for rid, rev, last_id, rc in meta_updates
                ]
                conn.executemany(
                    "INSERT INTO vis_run_table_meta(run_id,revision,last_metric_id,row_count,mutation_seq,table_rev) VALUES(?,?,?,?,?,?) "
                    "ON CONFLICT(run_id) DO UPDATE SET "
                    "revision=excluded.revision,last_metric_id=excluded.last_metric_id,"
                    "row_count=excluded.row_count,mutation_seq=excluded.mutation_seq,"
                    "table_rev=excluded.table_rev",
                    meta_with_mut,
                )
        return True
    except sqlite3.OperationalError:
        return False


def _query_tables_indexed(
    project: str,
    *,
    run_ids: list[str] | None,
    keys: list[str] | None,
    step: int | None,
    step_min: int | None,
    step_max: int | None,
    needle: str | None,
    rules: list[tuple[str, str, Any]],
    sort_field: str,
    descending: bool,
    limit: int,
    offset: int,
) -> dict[str, Any]:
    base_clauses: list[str] = []
    base_args: list[Any] = []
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
    remaining_rules: list[tuple[str, str, Any]] = []
    for field, op, target in rules:
        target_str = "" if target is None else str(target).strip()
        if not target_str:
            continue
        if field in ("step", "__step__", "row_index", "#row"):
            col = "step" if field in ("step", "__step__") else "row_index"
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
        elif field in ("run", "run_id", "__run__", "key"):
            col = "metric_key" if field == "key" else "run_id"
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
        remaining_rules.append((field, op, target))

    if needle is not None:
        sql_clauses.append("instr(search_text, ?) > 0")
        sql_args.append(needle)

    base_where = " WHERE " + " AND ".join(base_clauses) if base_clauses else ""
    full_where = " WHERE " + " AND ".join(sql_clauses) if sql_clauses else ""

    sql_sort_map = {
        "step": f"step {'DESC' if descending else 'ASC'}, run_id ASC, metric_id ASC, row_index ASC",
        "__step__": f"step {'DESC' if descending else 'ASC'}, run_id ASC, metric_id ASC, row_index ASC",
        "run": f"lower(run_id) {'DESC' if descending else 'ASC'}, step DESC, metric_id ASC, row_index ASC",
        "run_id": f"lower(run_id) {'DESC' if descending else 'ASC'}, step DESC, metric_id ASC, row_index ASC",
        "__run__": f"lower(run_id) {'DESC' if descending else 'ASC'}, step DESC, metric_id ASC, row_index ASC",
        "key": f"lower(metric_key) {'DESC' if descending else 'ASC'}, step DESC, run_id ASC, metric_id ASC, row_index ASC",
        "row_index": f"row_index {'DESC' if descending else 'ASC'}, step DESC, run_id ASC, metric_id ASC",
        "#row": f"row_index {'DESC' if descending else 'ASC'}, step DESC, run_id ASC, metric_id ASC",
    }
    order_sql = sql_sort_map.get(sort_field)
    use_sql_fast_path = not remaining_rules and order_sql is not None

    def _row_to_item(r: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": str(r["row_id"]),
            "run_id": str(r["run_id"]),
            "step": int(r["step"]),
            "key": str(r["metric_key"]),
            "record_id": int(r["metric_id"]),
            "timestamp": r["timestamp"],
            "row_index": int(r["row_index"]),
            "cells": orjson.loads(r["cells_json"]),
        }

    with db(project, readonly=True) as conn:
        conn.execute("BEGIN")
        steps = [
            int(r[0])
            for r in conn.execute(
                f"SELECT DISTINCT step FROM vis_table_rows{base_where} ORDER BY step",
                base_args,
            )
        ]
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
        for crow in conn.execute(
            f"SELECT columns_json FROM vis_table_key_columns{col_where} ORDER BY run_id, metric_key",
            col_args,
        ):
            for col in orjson.loads(crow[0]):
                if col not in col_set:
                    col_set.add(col)
                    columns.append(col)

        if use_sql_fast_path and order_sql is not None:
            total = int(
                conn.execute(
                    f"SELECT COUNT(*) FROM vis_table_rows{full_where}",
                    sql_args,
                ).fetchone()[0]
            )
            read_guard.check_cancelled()
            rows = conn.execute(
                "SELECT row_id, run_id, metric_id, step, timestamp, metric_key, row_index, cells_json "
                f"FROM vis_table_rows{full_where} ORDER BY {order_sql} LIMIT ? OFFSET ?",
                [*sql_args, limit, offset],
            ).fetchall()
            page = [_row_to_item(r) for r in rows]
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

        cursor = conn.execute(
            "SELECT row_id, run_id, metric_id, step, timestamp, metric_key, row_index, cells_json "
            f"FROM vis_table_rows{full_where} ORDER BY step DESC, run_id ASC, metric_id ASC, row_index ASC",
            sql_args,
        )
        matched: list[dict[str, Any]] = []
        while True:
            read_guard.check_cancelled()
            batch = cursor.fetchmany(1024)
            if not batch:
                break
            for r in batch:
                item = _row_to_item(r)
                if remaining_rules and not all(
                    _matches_filter_value(_table_row_field(item, f), op, target)
                    for f, op, target in remaining_rules
                ):
                    continue
                matched.append(item)

    non_null: list[dict[str, Any]] = []
    null_rows: list[dict[str, Any]] = []
    for item in matched:
        val = _table_row_field(item, sort_field)
        if val is None:
            null_rows.append(item)
        else:
            non_null.append(item)
    non_null.sort(
        key=lambda item: _sort_key_for_value(_table_row_field(item, sort_field)),
        reverse=descending,
    )
    ordered = non_null + null_rows
    total = len(ordered)
    page = ordered[offset : offset + limit]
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
    step: int | None = None,
    step_min: int | None = None,
    step_max: int | None = None,
    search: str | None = None,
    filters: list[dict[str, Any]] | None = None,
    sort_by: str = "step",
    descending: bool = True,
    limit: int = 200,
    offset: int = 0,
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
    rules = _normalize_filter_rules(filters)
    needle = (
        search.strip().lower() if isinstance(search, str) and search.strip() else None
    )
    sort_field = (sort_by or "step").strip()

    if _sync_table_rows(project, run_ids):
        return _query_tables_indexed(
            project,
            run_ids=run_ids,
            keys=keys,
            step=step,
            step_min=step_min,
            step_max=step_max,
            needle=needle,
            rules=rules,
            sort_field=sort_field,
            descending=descending,
            limit=limit,
            offset=offset,
        )

    clauses: list[str] = ["instr(metrics, '\"_type\"') > 0"]
    args: list[Any] = []
    if run_ids is not None:
        clauses.append("run_id IN (" + ",".join("?" for _ in run_ids) + ")")
        args.extend(run_ids)
    if step is not None:
        clauses.append("step=?")
        args.append(step)
    if step_min is not None:
        clauses.append("step>=?")
        args.append(step_min)
    if step_max is not None:
        clauses.append("step<=?")
        args.append(step_max)

    where = " WHERE " + " AND ".join(clauses) if clauses else ""
    key_set = set(keys) if keys is not None else None

    all_rows: list[dict[str, Any]] = []
    columns: list[str] = []
    col_set: set[str] = set()
    steps_seen: set[int] = set()

    with db(project, readonly=True) as conn:
        cursor = conn.execute(
            f"SELECT id, run_id, step, timestamp, metrics FROM metrics{where} ORDER BY step DESC, run_id ASC, id ASC",
            args,
        )
        while True:
            read_guard.check_cancelled()
            batch = cursor.fetchmany(1024)
            if not batch:
                break
            for row in batch:
                payload = orjson.loads(row["metrics"])
                if not isinstance(payload, dict):
                    continue
                rid = str(row["run_id"])
                step_val = int(row["step"])
                rec_id = int(row["id"])
                ts = row["timestamp"]
                for key, value in payload.items():
                    if key_set is not None and key not in key_set:
                        continue
                    kind, expanded = _expand_entry_rows(
                        rid, rec_id, step_val, ts, key, value
                    )
                    if kind is None:
                        continue
                    steps_seen.add(step_val)
                    for item in expanded:
                        for col in item["cells"]:
                            if col not in col_set:
                                col_set.add(col)
                                columns.append(col)
                        if needle is not None:
                            haystack = " ".join(
                                [
                                    item["run_id"],
                                    item["key"],
                                    str(item["step"]),
                                    *(
                                        _cell_search_text(v)
                                        for v in item["cells"].values()
                                    ),
                                ]
                            ).lower()
                            if needle not in haystack:
                                continue
                        if rules and not all(
                            _matches_filter_value(
                                _table_row_field(item, field), op, value_target
                            )
                            for field, op, value_target in rules
                        ):
                            continue
                        all_rows.append(item)

    sort_field = (sort_by or "step").strip()
    non_null: list[dict[str, Any]] = []
    null_rows: list[dict[str, Any]] = []
    for item in all_rows:
        val = _table_row_field(item, sort_field)
        if val is None:
            null_rows.append(item)
        else:
            non_null.append(item)
    non_null.sort(
        key=lambda item: _sort_key_for_value(_table_row_field(item, sort_field)),
        reverse=descending,
    )
    ordered = non_null + null_rows

    total = len(ordered)
    page = ordered[offset : offset + limit]
    return {
        "items": page,
        "total": total,
        "columns": columns,
        "steps": sorted(steps_seen),
        "limit": limit,
        "offset": offset,
    }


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
    if parts[0] != expected_prefix or len(parts) < 2:
        raise ValueError("Media path must belong to the requested project")
    ext = Path(parts[-1]).suffix.lower()
    if ext not in _ALL_MEDIA_MIME:
        raise ValueError(f"Unsupported media file type: {ext or 'none'}")
    return parts


def read_media(project: str, relative_path: str) -> tuple[bytes, str]:
    """Read a project-scoped Trackio media file without following symlinks outside media root."""
    facts.project_info(project)
    parts = _safe_media_parts(project, relative_path)
    media_root = (data_root() / "media").resolve()
    if not media_root.is_dir():
        raise FileNotFoundError("Media file not found")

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
        if info.st_size > MAX_MEDIA_BYTES:
            raise ValueError("Media file exceeds maximum allowed size")
        with os.fdopen(file_fd, "rb") as handle:
            file_fd = -1
            data = handle.read(MAX_MEDIA_BYTES + 1)
    finally:
        if file_fd >= 0:
            os.close(file_fd)

    if len(data) > MAX_MEDIA_BYTES:
        raise ValueError("Media file exceeds maximum allowed size")
    ext = Path(parts[-1]).suffix.lower()
    return data, _ALL_MEDIA_MIME[ext]
