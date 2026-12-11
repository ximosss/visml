"""Bounded-memory scalar import jobs, with project-local durable checkpoints.

Integration contract:
* ONLY trusted CLI code calls create_import_job(project, explicit_local_path).
  Do not expose that function or convert_export paths in HTTP request schemas.
* HTTP may call list_import_jobs, get_import_job and cancel_import_job using
  project + opaque job ID. Responses never include the input file path.
* run_import_job is for explicit CLI/background execution, not an HTTP path
  handler. It is synchronous and commits
  at most batch_size rows at once. max_batches provides cooperative scheduling.
  Re-invocation after process death resumes the last committed byte offset.
* queued/running/failed jobs can be retried; completed/cancelled are terminal.
  Cancellation is checked between transactions; already committed rows remain.
  A failure preserves committed rows and exposes error type/message/line, not a
  success claim. The input must remain unchanged and available until completion.

JSONL v1: first line is {format:'visml.wandb-export.jsonl.v1',run:{...},
source:{...}}; each subsequent line is a history object including original _step.
UTF-8, no blank lines, one object per line. Only scalar/null history values are
imported. Unsupported media/structured values are counted and omitted, never
claimed as transferred. Summary/config are metadata, not migrated artifacts.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import stat
import time
import uuid
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

from visml.imports import _unique_object, validate_export
from visml.storage import db, digest, dumps, project_path

FORMAT = "visml.wandb-export.jsonl.v1"
DEFAULT_MAX_BYTES = 10 * 1024**3
DEFAULT_MAX_LINE_BYTES = 4 * 1024**2
DEFAULT_MAX_ROWS = 1_000_000
UNSUPPORTED = ["media files", "artifacts", "console logs", "structured history values"]
_SCHEMA = """CREATE TABLE IF NOT EXISTS vis_import_jobs(
 id TEXT PRIMARY KEY, source TEXT NOT NULL UNIQUE, run_id TEXT NOT NULL UNIQUE,
 path TEXT NOT NULL, input_hash TEXT NOT NULL, metadata_hash TEXT NOT NULL,
 metadata TEXT NOT NULL, status TEXT NOT NULL, offset INTEGER NOT NULL,
 rows INTEGER NOT NULL DEFAULT 0, report TEXT NOT NULL, error TEXT,
 limits TEXT NOT NULL, created_at REAL NOT NULL, updated_at REAL NOT NULL)"""


def _schema(conn):
    conn.execute(_SCHEMA)


def _positive(value, name):
    if type(value) is not int or value < 1:
        raise ValueError(f"{name} must be a positive integer")


def _open_local(path):
    # No implicit sidecars, URLs, directories, devices or FIFOs. Symlinks are
    # resolved only by the explicit CLI selection in create_import_job.
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    handle = os.fdopen(fd, "rb")
    if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
        handle.close()
        raise ValueError("Import input must be a regular local file")
    return handle


def _hash(handle, max_bytes):
    handle.seek(0)
    result, size = hashlib.sha256(), 0
    while chunk := handle.read(1024 * 1024):
        size += len(chunk)
        if size > max_bytes:
            raise ValueError("Input exceeds max_bytes")
        result.update(chunk)
    handle.seek(0)
    return result.hexdigest()


def _reject_nonfinite(token):
    raise ValueError(f"Out of range float values are not JSON compliant: {token}")


def _parse_finite_float(text):
    value = float(text)
    if not math.isfinite(value):
        raise ValueError("Out of range float values are not JSON compliant")
    return value


def _line(handle, limit):
    raw = handle.readline(limit + 1)
    if len(raw) > limit:
        raise ValueError("JSONL line exceeds max_line_bytes")
    if not raw:
        return None
    value = json.loads(
        raw,
        object_pairs_hook=_unique_object,
        parse_constant=_reject_nonfinite,
        parse_float=_parse_finite_float,
    )
    if not isinstance(value, dict):
        raise ValueError("JSONL line must be an object")
    return value


def _header(value):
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


def _public(row):
    return {
        "id": row["id"],
        "run_id": row["run_id"],
        "source": row["source"],
        "status": row["status"],
        "rows": row["rows"],
        "checkpoint": row["offset"],
        "input_hash": row["input_hash"],
        "metadata_hash": row["metadata_hash"],
        "report": json.loads(row["report"]),
        "error": json.loads(row["error"]) if row["error"] else None,
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def _find(conn, job_id):
    row = conn.execute("SELECT * FROM vis_import_jobs WHERE id=?", (job_id,)).fetchone()
    if row is None:
        raise FileNotFoundError("Import job not found")
    return row


def get_import_job(project, job_id):
    """Return durable status/report without revealing the CLI-selected input path."""
    with db(project) as conn:
        _schema(conn)
        return _public(_find(conn, job_id))


def list_import_jobs(project, limit=100):
    """Return newest jobs first (created_at then ID descending), without paths.

    ``limit`` must be an integer from 1 to 1000. An existing project with no
    registered tasks returns []; a nonexistent project raises FileNotFoundError.
    """
    _positive(limit, "limit")
    if limit > 1000:
        raise ValueError("limit exceeds 1000")
    with db(project) as conn:
        _schema(conn)
        return [
            _public(row)
            for row in conn.execute(
                "SELECT * FROM vis_import_jobs ORDER BY created_at DESC,id DESC LIMIT ?",
                (limit,),
            )
        ]


def create_import_job(
    project,
    path,
    *,
    max_bytes=DEFAULT_MAX_BYTES,
    max_line_bytes=DEFAULT_MAX_LINE_BYTES,
    max_rows=DEFAULT_MAX_ROWS,
    max_metric_keys=10_000,
):
    """CLI ONLY: register an explicitly selected local JSONL file, without importing.

    Hashes input in bounded chunks and validates metadata before claiming source
    and run ID. Repeated identical creation returns the existing job (and may
    rebind its input to an explicitly selected identical local copy); any changed
    input/metadata or existing run ID fails, never overwrites. Limits persist with
    the job (including max_metric_keys, which counts reserved keys such as _step).
    Partial imports remain visible; consult job status for completeness.
    No sidecar or file referenced by the export is opened.
    """
    limits = {
        "max_bytes": max_bytes,
        "max_line_bytes": max_line_bytes,
        "max_rows": max_rows,
        "max_metric_keys": max_metric_keys,
    }
    for key, value in limits.items():
        _positive(value, key)
    path = Path(path).resolve(strict=True)
    with _open_local(path) as handle:
        fingerprint = _hash(handle, max_bytes)
        meta = _line(handle, max_line_bytes)
        source = _header(meta)
        offset = handle.tell()
    run = meta["run"]
    from trackio.sqlite_storage import SQLiteStorage

    project_path(project, must_exist=False)
    SQLiteStorage.init_db(project)
    with db(project) as conn:
        _schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        from visml.lifecycle import check_reserved_identity
        from visml.run_moves import check_run_not_redirected

        check_run_not_redirected(conn, run["id"])
        check_reserved_identity(conn, run["id"])
        existing = conn.execute(
            "SELECT * FROM vis_import_jobs WHERE source=? OR run_id=?",
            (source, run["id"]),
        ).fetchone()
        if existing:
            if (
                existing["source"] != source
                or existing["run_id"] != run["id"]
                or existing["metadata_hash"] != digest(meta)
                or existing["input_hash"] != fingerprint
            ):
                raise ValueError("Input hash/metadata/source/run ID conflict")
            if existing["path"] != str(path):
                conn.execute(
                    "UPDATE vis_import_jobs SET path=?,updated_at=? WHERE id=?",
                    (str(path), time.time(), existing["id"]),
                )
            return _public(_find(conn, existing["id"]))
        if conn.execute(
            "SELECT 1 FROM configs WHERE run_id=?", (run["id"],)
        ).fetchone():
            raise ValueError("Run ID collides with an existing run")
        if conn.execute(
            "SELECT 1 FROM vis_imports WHERE source=?", (source,)
        ).fetchone():
            raise ValueError("Source already belongs to a legacy import")
        job_id, now = "import-" + uuid.uuid4().hex, time.time()
        report = {
            "rows": 0,
            "complete": False,
            "metric_counts": {},
            "first_step": None,
            "last_step": None,
            "unsupported": UNSUPPORTED,
            "unsupported_values": 0,
            "config_hash": digest(run["config"]),
            "summary_hash": digest(run["summary"]),
            "source_method": meta["source"].get("method"),
            "completeness": "partial until completed; only rows present in export; upstream sampling/loss is not recoverable",
        }
        conn.execute(
            "INSERT INTO vis_import_jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                job_id,
                source,
                run["id"],
                str(path),
                fingerprint,
                digest(meta),
                dumps(meta),
                "queued",
                offset,
                0,
                dumps(report),
                None,
                dumps(limits),
                now,
                now,
            ),
        )
        # Reserve the ID atomically, so SDK and legacy imports cannot take it.
        conn.execute(
            "INSERT INTO configs(run_id,run_name,config,created_at) VALUES(?,?,?,?)",
            (
                run["id"],
                run["name"],
                dumps(run["config"]),
                run.get("created_at") or datetime.now(timezone.utc).isoformat(),
            ),
        )
        _metadata(conn, run, source, partial=True)
        return _public(_find(conn, job_id))


def _metadata(conn, run, source, *, partial):
    state = {"finished": "finished", "failed": "failed", "crashed": "interrupted"}.get(
        run.get("state"), "unknown"
    )
    provenance = {
        "source": source,
        "original_state": run.get("state"),
        "capture_status": "partial" if run.get("commit") else "unknown",
        "commit": run.get("commit"),
        "import_complete": not partial,
        "unsupported": UNSUPPORTED,
    }
    conn.execute(
        "INSERT INTO vis_run_state(run_id,status,summary,tags,notes,started_at,provenance,source,metric_defs) "
        "VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET status=excluded.status,"
        "provenance=excluded.provenance",
        (
            run["id"],
            "unknown" if partial else state,
            dumps(run["summary"]),
            dumps(run.get("tags", [])),
            run.get("notes", ""),
            time.time(),
            dumps(provenance),
            "wandb",
            dumps(run.get("metric_defs", {})),
        ),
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


def cancel_import_job(project, job_id):
    """Cancel between batches. Committed rows are retained; cancellation is terminal."""
    with db(project) as conn:
        _schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        row = _find(conn, job_id)
        if row["status"] not in ("completed", "cancelled"):
            conn.execute(
                "UPDATE vis_import_jobs SET status='cancelled',updated_at=? WHERE id=?",
                (time.time(), job_id),
            )
        return _public(_find(conn, job_id))


def _scalar_row(row):
    if type(row.get("_step")) is not int or row["_step"] < 0:
        raise ValueError("History row has no valid original _step")
    scalar = {
        k: v
        for k, v in row.items()
        if v is None or isinstance(v, (str, bool, int, float))
    }
    stamp = scalar.get("_timestamp")
    timestamp = datetime.now(timezone.utc).isoformat()
    if isinstance(stamp, (int, float)) and not isinstance(stamp, bool):
        if not math.isfinite(stamp):
            raise ValueError("Non-finite timestamp")
        timestamp = datetime.fromtimestamp(stamp, timezone.utc).isoformat()
    return scalar, len(row) - len(scalar), timestamp


def run_import_job(project, job_id, *, batch_size=1000, max_batches=None):
    """Execute/resume by ID; return status (including structured failure, no traceback).

    Each batch and its row/byte checkpoint commit in the same SQLite transaction.
    Concurrent workers serialize and re-read that checkpoint, so no duplicates.
    Every invocation verifies the full SHA-256 before writing (O(input bytes),
    O(chunk memory)); final verification detects changes during execution. Failures
    roll back the current batch, not earlier batches. max_batches stops without
    declaring completion; the persisted 'running' status needs no stale lease.
    """
    _positive(batch_size, "batch_size")
    if batch_size > 10000:
        raise ValueError("batch_size exceeds 10000")
    if max_batches is not None:
        _positive(max_batches, "max_batches")
    row = get_import_job(project, job_id)
    if row["status"] in ("completed", "cancelled"):
        return row
    line_number = row["rows"] + 2
    try:
        with db(project) as conn:
            saved = _find(conn, job_id)
            path, limits = saved["path"], json.loads(saved["limits"])
        with _open_local(path) as handle:
            if _hash(handle, limits["max_bytes"]) != saved["input_hash"]:
                raise ValueError("Input hash conflict; original file has changed")
            if (
                digest(_line(handle, limits["max_line_bytes"]))
                != saved["metadata_hash"]
            ):
                raise ValueError("Input metadata conflict")
            identity = os.fstat(handle.fileno())
            batches = 0
            # Keep one SQLite connection open across batches so B-tree index pages stay
            # warm in cache while still committing every batch atomically with BEGIN IMMEDIATE.
            with db(project) as conn:
                conn.execute("PRAGMA cache_size=-262144")
                while max_batches is None or batches < max_batches:
                    conn.execute("BEGIN IMMEDIATE")
                    saved = _find(conn, job_id)
                    if saved["status"] in ("completed", "cancelled"):
                        conn.rollback()
                        return _public(saved)
                    current = os.fstat(handle.fileno())
                    if (current.st_size, current.st_mtime_ns, current.st_ctime_ns) != (
                        identity.st_size,
                        identity.st_mtime_ns,
                        identity.st_ctime_ns,
                    ):
                        raise ValueError("Input changed during import")
                    meta, report = (
                        json.loads(saved["metadata"]),
                        json.loads(saved["report"]),
                    )
                    run, ordinal = meta["run"], saved["rows"]
                    counts = Counter(report["metric_counts"])
                    handle.seek(saved["offset"])
                    complete = False
                    batch_rows = []
                    for _ in range(batch_size):
                        line_number = ordinal + 2
                        value = _line(handle, limits["max_line_bytes"])
                        if value is None:
                            complete = True
                            break
                        if ordinal >= limits["max_rows"]:
                            raise ValueError("History exceeds max_rows")
                        scalar, omitted, timestamp = _scalar_row(value)
                        batch_rows.append(
                            (
                                timestamp,
                                run["id"],
                                run["name"],
                                scalar["_step"],
                                dumps(scalar),
                                "wandb:" + digest([saved["source"], ordinal]),
                            )
                        )
                        counts.update(scalar.keys())
                        if len(counts) > limits["max_metric_keys"]:
                            raise ValueError("History exceeds max_metric_keys")
                        report["unsupported_values"] += omitted
                        step = scalar["_step"]
                        report["first_step"] = (
                            min(report["first_step"], step)
                            if report["first_step"] is not None
                            else step
                        )
                        report["last_step"] = (
                            max(report["last_step"], step)
                            if report["last_step"] is not None
                            else step
                        )
                        ordinal += 1
                    if batch_rows:
                        conn.executemany(
                            "INSERT INTO metrics(timestamp,run_id,run_name,step,metrics,log_id) VALUES(?,?,?,?,?,?)",
                            batch_rows,
                        )
                    offset = handle.tell()
                    if complete:
                        if _hash(handle, limits["max_bytes"]) != saved["input_hash"]:
                            raise ValueError("Input hash conflict during import")
                        _metadata(conn, run, saved["source"], partial=False)
                    report.update(
                        rows=ordinal, complete=complete, metric_counts=dict(counts)
                    )
                    conn.execute(
                        "UPDATE vis_import_jobs SET status=?,offset=?,rows=?,report=?,error=NULL,updated_at=? WHERE id=?",
                        (
                            "completed" if complete else "running",
                            offset,
                            ordinal,
                            dumps(report),
                            time.time(),
                            job_id,
                        ),
                    )
                    conn.commit()
                    batches += 1
                    if complete:
                        break
    except Exception as exc:
        # Do not leak local filesystem paths through HTTP-visible exception text.
        message = (
            str(exc)
            if isinstance(exc, ValueError)
            else "Import input or storage operation failed"
        )
        with db(project) as conn:
            conn.execute("BEGIN IMMEDIATE")
            saved = _find(conn, job_id)
            if saved["status"] not in ("completed", "cancelled"):
                conn.execute(
                    "UPDATE vis_import_jobs SET status='failed',error=?,updated_at=? WHERE id=?",
                    (
                        dumps(
                            {
                                "type": type(exc).__name__,
                                "message": message,
                                "line": line_number,
                            }
                        ),
                        time.time(),
                        job_id,
                    ),
                )
    return get_import_job(project, job_id)
