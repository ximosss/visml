"""Read-only W&B export and transactional, repeatable import into Trackio tables."""

from __future__ import annotations

import io
import json
import math
import os
import time
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

from visml import tracking
from visml.storage import db, digest, dumps


def safe_json(value):
    if isinstance(value, float) and not math.isfinite(value):
        return "NaN" if math.isnan(value) else "Infinity" if value > 0 else "-Infinity"
    if isinstance(value, dict):
        return {k: safe_json(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [safe_json(v) for v in value]
    return value


def metric_definitions(run):
    """Decode W&B's compact MetricRecord metadata (field numbers from its protobuf).

    Kept at the import boundary; unknown/malformed indices fail rather than inventing an axis.
    """
    raw = run._attrs.get("rawconfig") or {}
    if isinstance(raw, str):
        raw = json.loads(raw)
    meta = raw.get("_wandb", {})
    meta = meta.get("value", meta)
    records = meta.get("m", [])
    result = {}
    for record in records:
        name = record.get("1") or record.get("2")
        if not name:
            continue
        axis = record.get("4")
        if record.get("5") is not None:
            index = record["5"]
            if not isinstance(index, int) or not 1 <= index <= len(records):
                raise ValueError("Invalid W&B step_metric_index")
            axis = records[index - 1].get("1") or records[index - 1].get("2")
            if not axis:
                raise ValueError("Unresolvable W&B metric axis")
        result[name] = {"step_metric": axis, "origin": "wandb_metric_record"}
    return result


def export_wandb(base_url, run_path, output, *, api=None, jsonl=False):
    """Read-only Public API export, streaming history to an exclusive local file.

    ``jsonl=True`` writes the resumable job format (metadata header, then one
    history object per line). Default output retains the legacy JSON contract.
    Neither mode calls init/login or migrates media/artifact files.
    """
    if api is None:
        import wandb

        api = wandb.Api(overrides={"base_url": base_url}, timeout=60)
    run = api.run(run_path)
    exported = {
        "format": "visml.wandb-export.v1",
        "source": {
            "base_url": base_url.rstrip("/"),
            "path": run_path,
            "read_at": time.time(),
            "method": "scan_history",
            "complete_to_last_step": run.lastHistoryStep,
        },
        "run": {
            "id": run.id,
            "name": run.name,
            "state": run.state,
            "config": safe_json(dict(run.config)),
            "summary": safe_json(run.summary._json_dict),
            "tags": list(run.tags),
            "group": run.group,
            "notes": run.notes or "",
            "created_at": run.created_at,
            "commit": run._attrs.get("commit"),
            "metric_defs": metric_definitions(run),
        },
    }
    out = Path(output)
    if out.exists():
        raise FileExistsError(f"Refusing to overwrite export: {out}")
    out.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    rows, keys = 0, set()
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            if jsonl:
                exported["format"] = "visml.wandb-export.jsonl.v1"
                handle.write(dumps(exported) + "\n")
            else:
                handle.write(dumps(exported)[:-1] + ',"history":[')
            for row in run.scan_history(page_size=1000):
                row = safe_json(dict(row))
                if not jsonl and rows:
                    handle.write(",")
                handle.write(dumps(row) + ("\n" if jsonl else ""))
                rows += 1
                keys.update(row)
            if not jsonl:
                handle.write("]}")
            handle.flush()
            os.fsync(handle.fileno())
    except BaseException:
        out.unlink(missing_ok=True)
        raise
    return {
        "path": str(out),
        "run_id": run.id,
        "rows": rows,
        "metrics": len(keys),
        "unsupported": ["media files", "artifacts", "console logs"],
    }


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate JSON object key")
        result[key] = value
    return result


class _JSONStream:
    """Small stdlib-only decoder: bounded individual values, not whole histories."""

    def __init__(self, handle, max_value_bytes):
        self.handle = handle
        self.limit = max_value_bytes
        self.buffer = ""
        self.eof = False
        self.decoder = json.JSONDecoder(object_pairs_hook=_unique_object)

    def fill(self):
        chunk = self.handle.read(min(65536, self.limit + 1))
        self.buffer += chunk
        self.eof = not chunk

    def peek(self):
        while True:
            self.buffer = self.buffer.lstrip(" \r\n\t")
            if self.buffer or self.eof:
                return self.buffer[:1]
            self.fill()

    def take(self, expected):
        if self.peek() != expected:
            raise ValueError(f"Expected JSON token {expected!r}")
        self.buffer = self.buffer[1:]

    def value(self, expected_type):
        self.peek()
        while True:
            try:
                value, end = self.decoder.raw_decode(self.buffer)
            except json.JSONDecodeError as exc:
                if self.eof or len(self.buffer.encode("utf-8")) > self.limit:
                    raise ValueError("Malformed/oversized JSON value") from exc
                self.fill()
                continue
            if len(self.buffer[:end].encode("utf-8")) > self.limit:
                raise ValueError("JSON value exceeds max_value_bytes")
            if not isinstance(value, expected_type):
                raise ValueError("Unexpected JSON value type")
            dumps(value)
            self.buffer = self.buffer[end:]
            return value


def iter_export_json(path, *, max_value_bytes=4 * 1024**2, max_rows=1_000_000):
    """CLI-local legacy JSON reader yielding (field, value) pairs in file order.

    History is yielded one object at a time as ('history', row), including when
    it precedes metadata. Only format/source/run/history top-level keys are
    accepted, once each. Memory is bounded by max_value_bytes (one metadata
    object or history row). Does NOT open implicit definitions sidecars.
    """
    if type(max_value_bytes) is not int or max_value_bytes < 1:
        raise ValueError("max_value_bytes must be positive")
    if type(max_rows) is not int or max_rows < 1:
        raise ValueError("max_rows must be positive")
    from visml.import_jobs import _open_local

    with io.TextIOWrapper(_open_local(path), encoding="utf-8") as handle:
        stream = _JSONStream(handle, max_value_bytes)
        stream.take("{")
        seen = set()
        if stream.peek() == "}":
            raise ValueError("Missing export fields")
        while True:
            key = stream.value(str)
            if key not in {"format", "source", "run", "history"} or key in seen:
                raise ValueError("Unknown/duplicate export field")
            seen.add(key)
            stream.take(":")
            if key == "history":
                stream.take("[")
                ordinal = 0
                if stream.peek() != "]":
                    while True:
                        row = stream.value(dict)
                        if ordinal >= max_rows:
                            raise ValueError("History exceeds max_rows")
                        if type(row.get("_step")) is not int or row["_step"] < 0:
                            raise ValueError("History row has no valid original _step")
                        yield key, row
                        ordinal += 1
                        if stream.peek() == "]":
                            break
                        stream.take(",")
                stream.take("]")
            else:
                yield key, stream.value(str if key == "format" else dict)
            if stream.peek() == "}":
                break
            stream.take(",")
        stream.take("}")
        if stream.peek() or seen != {"format", "source", "run", "history"}:
            raise ValueError("Trailing data or missing export fields")


def convert_export(path, output, *, max_value_bytes=4 * 1024**2, max_rows=1_000_000):
    """CLI ONLY: convert an explicit legacy JSON file to resumable JSONL v1.

    Two bounded-memory passes handle history appearing before metadata. Input is
    read only; output is exclusive, mode 0600, removed on failure. No sidecars,
    media paths or artifact references are opened. Existing load_export remains
    an in-memory compatibility API; large imports should convert then create a
    job. Each metadata object and history row is bounded by max_value_bytes.
    """
    from visml.import_jobs import FORMAT, _hash, _header, _open_local

    path = Path(path).resolve(strict=True)
    metadata = {}
    with _open_local(path) as handle:
        fingerprint = _hash(handle, os.fstat(handle.fileno()).st_size)
    for key, value in iter_export_json(
        path, max_value_bytes=max_value_bytes, max_rows=max_rows
    ):
        if key != "history":
            metadata[key] = value
    validate_export({**metadata, "history": []})
    metadata["format"] = FORMAT
    _header(metadata)
    if len((dumps(metadata) + "\n").encode("utf-8")) > max_value_bytes:
        raise ValueError("Combined metadata exceeds max_value_bytes")
    out = Path(output)
    out.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    rows = 0
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(dumps(metadata) + "\n")
            for key, row in iter_export_json(
                path, max_value_bytes=max_value_bytes, max_rows=max_rows
            ):
                if key == "history":
                    encoded = dumps(row) + "\n"
                    if len(encoded.encode("utf-8")) > max_value_bytes:
                        raise ValueError("Encoded row exceeds max_value_bytes")
                    handle.write(encoded)
                    rows += 1
            with _open_local(path) as original:
                if _hash(original, os.fstat(original.fileno()).st_size) != fingerprint:
                    raise ValueError("Input changed during conversion")
            handle.flush()
            os.fsync(handle.fileno())
    except BaseException:
        out.unlink(missing_ok=True)
        raise
    return {"path": str(out), "rows": rows, "format": FORMAT}


def load_export(path, *, definitions_path=None):
    """Legacy in-memory API; use convert_export for large files.

    A definitions sidecar is read ONLY if explicitly passed as definitions_path;
    adjacent files and paths inside metadata are never opened implicitly.
    """
    value = json.loads(Path(path).read_text(encoding="utf-8"))
    if definitions_path is not None:
        definitions = json.loads(Path(definitions_path).read_text(encoding="utf-8"))
        if definitions["run_id"] != value["run"]["id"]:
            raise ValueError("Metric definitions sidecar belongs to another run")
        value["run"]["metric_defs"] = definitions["metric_defs"]
    return value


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


def import_export(project, value, *, dry_run=False):
    run, history, source = validate_export(value)
    source_key = source["base_url"].rstrip("/") + "/" + source["path"]
    fingerprint = digest({"run": run, "history": history})
    counts = dict(Counter(key for row in history for key in row))
    report = {
        "project": project,
        "run_id": run["id"],
        "source": source_key,
        "rows": len(history),
        "metric_counts": counts,
        "first_step": min((r["_step"] for r in history), default=None),
        "last_step": max((r["_step"] for r in history), default=None),
        "config_hash": digest(run["config"]),
        "summary_hash": digest(run["summary"]),
        "source_method": source.get("method"),
        "completeness": "all rows returned by source scan_history; upstream pre-existing sampling/loss is not recoverable",
        "dry_run": dry_run,
    }
    if dry_run:
        return report
    from trackio.sqlite_storage import SQLiteStorage

    tracking.project_path(project, must_exist=False)
    SQLiteStorage.init_db(project)
    with db(project) as conn:
        conn.execute("BEGIN IMMEDIATE")
        from visml.lifecycle import check_reserved_identity
        from visml.run_moves import check_run_not_redirected

        check_run_not_redirected(conn, run["id"])
        check_reserved_identity(conn, run["id"])
        existing = conn.execute(
            "SELECT * FROM vis_imports WHERE source=?", (source_key,)
        ).fetchone()
        if existing and existing["fingerprint"] == fingerprint:
            return {**json.loads(existing["report"]), "skipped": True}
        collision = conn.execute(
            "SELECT 1 FROM configs WHERE run_id=?", (run["id"],)
        ).fetchone()
        if existing and existing["run_id"] != run["id"]:
            raise ValueError("Source metadata conflicts with its imported run ID")
        if collision and not existing:
            raise ValueError("Run ID collides with an existing non-imported run")
        if (
            conn.execute(
                "SELECT 1 FROM sqlite_master WHERE name='vis_import_jobs'"
            ).fetchone()
            and conn.execute(
                "SELECT 1 FROM vis_import_jobs WHERE run_id=? OR source=?",
                (run["id"], source_key),
            ).fetchone()
        ):
            raise ValueError("Run ID or source is owned by a persistent import job")
        if existing:
            conn.execute("DELETE FROM metrics WHERE run_id=?", (run["id"],))
        now = datetime.now(timezone.utc).isoformat()
        conn.execute(
            "INSERT INTO configs(run_id,run_name,config,created_at) VALUES(?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET run_name=excluded.run_name,config=excluded.config",
            (
                run["id"],
                run["name"],
                dumps(run["config"]),
                run.get("created_at") or now,
            ),
        )
        for ordinal, row in enumerate(history):
            stamp = row.get("_timestamp")
            timestamp = (
                datetime.fromtimestamp(stamp, timezone.utc).isoformat()
                if isinstance(stamp, (int, float))
                else now
            )
            conn.execute(
                "INSERT INTO metrics(timestamp,run_id,run_name,step,metrics,log_id) VALUES(?,?,?,?,?,?)",
                (
                    timestamp,
                    run["id"],
                    run["name"],
                    row["_step"],
                    dumps(row),
                    "wandb:" + digest([source_key, ordinal]),
                ),
            )
        state = {
            "finished": "finished",
            "failed": "failed",
            "crashed": "interrupted",
            "running": "unknown",
        }.get(run.get("state"), "unknown")
        provenance = {
            "capture_status": "partial" if run.get("commit") else "unknown",
            "commit": run.get("commit"),
            "source": source_key,
            "original_state": run.get("state"),
        }
        conn.execute(
            "INSERT INTO vis_run_state(run_id,status,summary,tags,notes,started_at,provenance,source) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET status=excluded.status,summary=excluded.summary,tags=excluded.tags,notes=excluded.notes,provenance=excluded.provenance",
            (
                run["id"],
                state,
                dumps(run["summary"]),
                dumps(run.get("tags", [])),
                run.get("notes", ""),
                time.time(),
                dumps(provenance),
                "wandb",
            ),
        )
        conn.execute(
            "UPDATE vis_run_state SET metric_defs=? WHERE run_id=?",
            (dumps(run.get("metric_defs", {})), run["id"]),
        )
        if run.get("group"):
            conn.execute(
                "INSERT OR IGNORE INTO vis_groups(id,name,meta,created_at) VALUES(?,?,?,?)",
                (
                    "group-" + digest(run["group"])[:16],
                    run["group"],
                    dumps({"source": "recorded"}),
                    time.time(),
                ),
            )
            gid = conn.execute(
                "SELECT id FROM vis_groups WHERE name=?", (run["group"],)
            ).fetchone()[0]
            conn.execute(
                "INSERT OR IGNORE INTO vis_group_runs VALUES(?,?)", (gid, run["id"])
            )
        conn.execute(
            "INSERT INTO vis_imports VALUES(?,?,?,?,?) ON CONFLICT(source) DO UPDATE SET fingerprint=excluded.fingerprint,report=excluded.report,imported_at=excluded.imported_at",
            (source_key, run["id"], fingerprint, dumps(report), time.time()),
        )
    return {**report, "skipped": False}


def verify_import(project, value):
    run, history, _ = validate_export(value)
    actual = tracking.run_detail(project, run["id"])
    with db(project) as conn:
        stored = [
            json.loads(r[0])
            for r in conn.execute(
                "SELECT metrics FROM metrics WHERE run_id=? ORDER BY id", (run["id"],)
            )
        ]
    checks = {
        "name": actual["name"] == run["name"],
        "config": actual["config"] == run["config"],
        "history_exact": stored == history,
        "summary_preserved": all(
            actual["summary"].get(k) == v for k, v in run["summary"].items()
        ),
        "tags": actual["tags"] == run.get("tags", []),
    }
    with db(project) as conn:
        defs = conn.execute(
            "SELECT metric_defs FROM vis_run_state WHERE run_id=?", (run["id"],)
        ).fetchone()
        checks["metric_definitions"] = json.loads(defs[0]) == run.get("metric_defs", {})
    return {
        "ok": all(checks.values()),
        "checks": checks,
        "rows": len(stored),
        "run_id": run["id"],
    }
