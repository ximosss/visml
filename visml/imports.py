"""Read-only W&B export and transactional, repeatable import into Trackio tables."""

from __future__ import annotations

import json
import math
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


def export_wandb(base_url, run_path, output, *, api=None):
    """No init/login/mutations; uses the existing authenticated Public API client."""
    if api is None:
        import wandb

        api = wandb.Api(overrides={"base_url": base_url}, timeout=60)
    run = api.run(run_path)
    history = [safe_json(dict(row)) for row in run.scan_history(page_size=1000)]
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
        "history": history,
    }
    out = Path(output)
    if out.exists():
        raise FileExistsError(f"Refusing to overwrite export: {out}")
    out.parent.mkdir(parents=True, exist_ok=True)
    encoded = json.dumps(exported, ensure_ascii=False, allow_nan=False)
    import os

    fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w") as handle:
            handle.write(encoded)
            handle.flush()
            os.fsync(handle.fileno())
    except BaseException:
        out.unlink(missing_ok=True)
        raise
    return {
        "path": str(out),
        "run_id": run.id,
        "rows": len(history),
        "metrics": len({k for row in history for k in row}),
    }


def load_export(path):
    path = Path(path)
    value = json.loads(path.read_text())
    sidecar = path.with_suffix(".definitions.json")
    if sidecar.exists():
        definitions = json.loads(sidecar.read_text())
        if definitions["run_id"] != value["run"]["id"]:
            raise ValueError("Metric definitions sidecar belongs to another run")
        value["run"]["metric_defs"] = definitions["metric_defs"]
    return value


def validate_export(value):
    if value.get("format") != "visml.wandb-export.v1":
        raise ValueError("Unsupported export format")
    run = value["run"]
    history = value["history"]
    source = value["source"]
    if (
        not isinstance(run.get("id"), str)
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
        if "_step" not in row or not isinstance(row["_step"], int) or row["_step"] < 0:
            raise ValueError(f"History row {i} has no valid original _step")
    parsed = urlsplit(source["base_url"])
    if parsed.scheme not in ("http", "https") or parsed.username or parsed.password:
        raise ValueError("Source URL must not contain credentials")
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
        existing = conn.execute(
            "SELECT * FROM vis_imports WHERE source=?", (source_key,)
        ).fetchone()
        if existing and existing["fingerprint"] == fingerprint:
            return {**json.loads(existing["report"]), "skipped": True}
        collision = conn.execute(
            "SELECT 1 FROM configs WHERE run_id=?", (run["id"],)
        ).fetchone()
        if collision and not existing:
            raise ValueError("Run ID collides with an existing non-imported run")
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
                "INSERT OR IGNORE INTO vis_groups(id,name,created_at) VALUES(?,?,?)",
                ("group-" + digest(run["group"])[:16], run["group"], time.time()),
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
