"""Read/query services for logged Trackio Tables and multimodal media (images, GIF, audio, video).

Reads directly from Trackio's factual SQLite `metrics` rows and serves project-scoped
media files from `<data_root>/media/<canonical_project>/` with strict path and symlink
containment. Never invents synthetic data or mutates applied database migrations.
"""

from __future__ import annotations

import json
import math
import os
import stat
from pathlib import Path
from typing import Any

import orjson

from trackio.utils import canonical_project_name
from visml import read_guard, tracking
from visml.storage import data_root, db, digest, dumps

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


def table_catalog(
    project: str, run_ids: list[str] | None = None
) -> list[dict[str, Any]]:
    """Discover all logged Table and Media keys across a project's metrics rows."""
    tracking.project_info(project)
    clauses: list[str] = ["instr(metrics, '\"_type\"') > 0"]
    args: list[Any] = []
    if run_ids is not None:
        if not isinstance(run_ids, list) or not 1 <= len(run_ids) <= 500:
            raise ValueError("run_ids must contain 1..500 run IDs")
        clauses.append("run_id IN (" + ",".join("?" for _ in run_ids) + ")")
        args.extend(run_ids)
    where = " WHERE " + " AND ".join(clauses)

    entries: dict[str, dict[str, Any]] = {}
    watermark: str | None = None
    db_id = tracking._db_identity(project)
    with db(project, readonly=True) as conn:
        if run_ids is None:
            conn.execute("BEGIN")
            watermark = digest(
                [
                    (r[0], r[1])
                    for r in conn.execute(
                        "SELECT run_id,revision FROM vis_data_revisions ORDER BY run_id"
                    )
                ]
            )
            mem_hit = tracking._query_mem_get(("table_catalog", db_id, watermark))
            if mem_hit is not None:
                return mem_hit
            cached = conn.execute(
                "SELECT payload FROM vis_query_cache WHERE kind='table_catalog' AND watermark=?",
                (watermark,),
            ).fetchone()
            if cached:
                parsed = orjson.loads(cached[0])
                tracking._query_mem_put(("table_catalog", db_id, watermark), parsed)
                return parsed
        cursor = conn.execute(
            f"SELECT id, run_id, step, timestamp, metrics FROM metrics{where} ORDER BY id",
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
                    kind, expanded = _expand_entry_rows(
                        rid, rec_id, step_val, ts, key, value
                    )
                    if kind is None:
                        continue
                    info = entries.setdefault(
                        key,
                        {
                            "key": key,
                            "section": key.split("/")[0],
                            "kind": kind,
                            "media_kinds": set(),
                            "runs": set(),
                            "count": 0,
                            "columns": [],
                            "_col_set": set(),
                            "steps_by_run": {},
                        },
                    )
                    if kind == "table":
                        info["kind"] = "table"
                    info["runs"].add(rid)
                    info["count"] += len(expanded)
                    info["steps_by_run"].setdefault(rid, set()).add(step_val)
                    for item in expanded:
                        for col, cell in item["cells"].items():
                            if col not in info["_col_set"]:
                                info["_col_set"].add(col)
                                info["columns"].append(col)
                            _collect_media_kinds(cell, info["media_kinds"])

    _result_cat = []
    for _, info in sorted(entries.items()):
        is_sample = (
            info["kind"] == "media"
            or bool(info["media_kinds"])
            or info["count"] > 50
            or any(c.lower() in _SAMPLE_COLUMN_HINTS for c in info["columns"])
        )
        _result_cat.append(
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
    if run_ids is None and watermark is not None:
        read_guard.check_cancelled()
        with db(project) as conn:
            conn.execute(
                "INSERT INTO vis_query_cache VALUES('table_catalog',?,?) "
                "ON CONFLICT(kind) DO UPDATE SET watermark=excluded.watermark,payload=excluded.payload",
                (watermark, dumps(_result_cat)),
            )
        tracking._query_mem_put(("table_catalog", db_id, watermark), _result_cat)
    return _result_cat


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
    tracking.project_info(project)
    if type(limit) is not int or not 1 <= limit <= MAX_PAGE_SIZE:
        raise ValueError(f"limit must be 1..{MAX_PAGE_SIZE}")
    if type(offset) is not int or offset < 0:
        raise ValueError("offset must be nonnegative")
    if type(descending) is not bool:
        raise ValueError("descending must be bool")
    if step_min is not None and step_max is not None and step_min > step_max:
        raise ValueError("step_min exceeds step_max")
    rules = _normalize_filter_rules(filters)

    clauses: list[str] = ["instr(metrics, '\"_type\"') > 0"]
    args: list[Any] = []
    if run_ids is not None:
        if not isinstance(run_ids, list) or not 1 <= len(run_ids) <= 500:
            raise ValueError("run_ids must contain 1..500 run IDs")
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
    needle = (
        search.strip().lower() if isinstance(search, str) and search.strip() else None
    )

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
    tracking.project_info(project)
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
