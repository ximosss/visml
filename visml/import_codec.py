"""Shared export/JSONL validation and safe local file helpers for imports and import_jobs."""

from __future__ import annotations

import hashlib
import os
import stat
from collections import Counter  # noqa: F401
from urllib.parse import urlsplit

from visml.storage import dumps

FORMAT = "visml.wandb-export.jsonl.v1"


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate JSON object key")
        result[key] = value
    return result


def open_local(path):
    # No implicit sidecars, URLs, directories, devices or FIFOs. Symlinks are
    # resolved only by the explicit CLI selection in create_import_job.
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    handle = os.fdopen(fd, "rb")
    if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
        handle.close()
        raise ValueError("Import input must be a regular local file")
    return handle


def hash_handle(handle, max_bytes):
    handle.seek(0)
    result, size = hashlib.sha256(), 0
    while chunk := handle.read(1024 * 1024):
        size += len(chunk)
        if size > max_bytes:
            raise ValueError("Input exceeds max_bytes")
        result.update(chunk)
    handle.seek(0)
    return result.hexdigest()


def validate_export(value):
    if not isinstance(value, dict) or value.get("format") != "visml.wandb-export.v1":
        raise ValueError("Unsupported export format")
    run = value.get("run")
    history = value.get("history")
    source = value.get("source")
    if not isinstance(run, dict) or not isinstance(source, dict):
        raise ValueError("Invalid run/source metadata")
    if (
        not isinstance(run.get("id"), str)
        or not run.get("id")
        or not isinstance(run.get("name"), str)
        or not isinstance(run.get("config"), dict)
        or not isinstance(run.get("summary"), dict)
    ):
        raise ValueError("Invalid run metadata")
    if not isinstance(history, list) or len(history) > 1_000_000:
        raise ValueError("Invalid/oversized history")
    for i, row in enumerate(history):
        if not isinstance(row, dict):
            raise ValueError(f"History row {i} is not an object")
        if type(row.get("_step")) is not int or row["_step"] < 0:
            raise ValueError(f"History row {i} has no valid original _step")
    if (
        not isinstance(source.get("base_url"), str)
        or not isinstance(source.get("path"), str)
        or not source["path"]
    ):
        raise ValueError("Invalid source URL/path")
    parsed = urlsplit(source["base_url"])
    if (
        parsed.scheme not in ("http", "https")
        or not parsed.hostname
        or parsed.username
        or parsed.password
    ):
        raise ValueError("Source URL must be HTTP(S) and must not contain credentials")
    dumps(value)
    return run, history, source


def validate_header(value):
    if not isinstance(value, dict) or value.get("format") != FORMAT:
        raise ValueError("Expected JSONL metadata header; convert legacy JSON first")
    if set(value) != {"format", "source", "run"}:
        raise ValueError("Header must contain only format, source and run")
    validate_export({**value, "format": "visml.wandb-export.v1", "history": []})
    run, source = value["run"], value["source"]
    if not run["id"] or not isinstance(source.get("path"), str) or not source["path"]:
        raise ValueError("Empty run ID or source path")
    if (
        not isinstance(run.get("tags", []), list)
        or not all(isinstance(tag, str) for tag in run.get("tags", []))
        or not isinstance(run.get("metric_defs", {}), dict)
        or not isinstance(run.get("notes", ""), str)
        or (run.get("group") is not None and not isinstance(run["group"], str))
        or (
            run.get("created_at") is not None and not isinstance(run["created_at"], str)
        )
    ):
        raise ValueError("Invalid tags/metric definitions/notes/group/created_at")
    return source["base_url"].rstrip("/") + "/" + source["path"]


_unique_object = unique_object
_open_local = open_local
_hash = hash_handle
_header = validate_header
