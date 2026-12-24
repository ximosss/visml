"""HTTP security middleware, response encoding, endpoint runner, and background inbox poller."""

from __future__ import annotations

import asyncio
import gzip
import importlib.metadata
import json
import logging
import math
import os
import sqlite3
from pathlib import Path
from urllib.parse import urlsplit

import orjson
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse, Response

from visml import episodes, notes, read_guard, run_moves, shared, sidecar, tracking
from visml.storage import db, maybe_checkpoint_wal, project_path, uid

MAX_JSON_BODY_BYTES = 2_100_000


def runtime_version() -> tuple[str, str]:
    """Return ``(package_version, upstream_backend_label)`` from package metadata."""
    version = ""
    try:
        version = importlib.metadata.version("trackio")
    except importlib.metadata.PackageNotFoundError:
        pkg_json = Path(__file__).resolve().parents[1] / "trackio" / "package.json"
        try:
            version = str(json.loads(pkg_json.read_text(encoding="utf-8"))["version"])
        except (OSError, KeyError, ValueError):
            version = "0.0.0"
    upstream = version.split("+", 1)[0] or version
    return version, f"trackio-{upstream}"


class Security:
    """Loopback Host and Origin allowlist middleware for HTTP and WebSocket scopes."""

    def __init__(self, app, allowed_hosts):
        self.app, self.allowed_hosts = app, set(allowed_hosts)

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        headers = dict(scope["headers"])
        raw_host = headers.get(b"host", b"").decode("latin1").strip()
        host = (urlsplit(f"http://{raw_host}").hostname or "") if raw_host else ""
        origin = headers.get(b"origin", b"").decode("latin1").strip()
        safe_origin = (
            not origin or (urlsplit(origin).hostname or "") in self.allowed_hosts
        )
        safe_host = host in self.allowed_hosts
        if not safe_host or not safe_origin:
            if scope["type"] == "websocket":
                return await send({"type": "websocket.close", "code": 4403})
            response = JSONResponse(
                {
                    "error": {
                        "code": "forbidden",
                        "message": "Invalid host or origin",
                    }
                },
                status_code=403,
            )
            return await response(scope, receive, send)
        return await self.app(scope, receive, send)


def accepts_gzip(accept_encoding: str) -> bool:
    for item in accept_encoding.split(","):
        parts = [part.strip().lower() for part in item.split(";") if part.strip()]
        if not parts or parts[0] != "gzip":
            continue
        q = 1.0
        for param in parts[1:]:
            if param.startswith("q="):
                try:
                    q = float(param[2:].strip())
                except ValueError:
                    q = 0.0
        if math.isfinite(q) and q > 0.0:
            return True
    return False


def encode_response(result, request_id: str, accept_encoding: str = "") -> Response:
    """Serialize JSON results with orjson and optional gzip compression."""
    if isinstance(result, Response):
        result.headers.setdefault("X-Request-ID", request_id)
        return result
    cleaned = tracking.clean(result)
    raw_json = orjson.dumps(cleaned)
    headers = {"X-Request-ID": request_id}
    if len(raw_json) >= 8192:
        headers["Vary"] = "Accept-Encoding"
        if accepts_gzip(accept_encoding):
            raw_json = gzip.compress(raw_json, compresslevel=1)
            headers["Content-Encoding"] = "gzip"
    return Response(
        content=raw_json,
        media_type="application/json",
        headers=headers,
    )


class EndpointRunner:
    """Execute HTTP route handlers with JSON validation, bulkheads, cancellation, and error mapping."""

    def __init__(self, *, metric_slots: int = 4, heavy_slots: int = 2) -> None:
        self.metric_read_slots = asyncio.Semaphore(metric_slots)
        self.heavy_read_slots = asyncio.Semaphore(heavy_slots)

    async def execute(
        self,
        request,
        fn,
        model=None,
        *,
        bounded_read: bool = False,
        metric_read: bool = False,
        cancellable: bool = False,
    ) -> Response:
        request_id = uid("req")
        try:
            params = dict(request.path_params)
            if model:
                size = int(request.headers.get("content-length", "0"))
                if size > MAX_JSON_BODY_BYTES:
                    return JSONResponse(
                        {
                            "error": {
                                "code": "too_large",
                                "message": "Request exceeds 2 MB",
                            }
                        },
                        status_code=413,
                    )
                chunks = []
                received = 0
                async for chunk in request.stream():
                    received += len(chunk)
                    if received > MAX_JSON_BODY_BYTES:
                        return JSONResponse(
                            {
                                "error": {
                                    "code": "too_large",
                                    "message": "Request exceeds 2 MB",
                                }
                            },
                            status_code=413,
                        )
                    chunks.append(chunk)
                raw = b"".join(chunks)
                payload = model.model_validate_json(raw or b"{}").model_dump(
                    exclude_unset=True
                )
                params.update(payload)
            accept_encoding = request.headers.get("accept-encoding", "")
            if asyncio.iscoroutinefunction(fn):
                result = await fn(request, **params)
                return encode_response(result, request_id, accept_encoding)

            def invoke():
                result = fn(request, **params)
                read_guard.check_cancelled()
                return encode_response(result, request_id, accept_encoding)

            if metric_read:
                return await read_guard.run_cancellable(
                    request, invoke, self.metric_read_slots
                )
            if bounded_read:
                return await read_guard.run_cancellable(
                    request, invoke, self.heavy_read_slots
                )
            if cancellable:
                return await read_guard.run_cancellable(request, invoke, None)
            return await run_in_threadpool(invoke)
        except read_guard.ReadCancelled:
            return Response(status_code=499)
        except ValidationError as exc:
            status, code, message, details = (
                422,
                "validation_error",
                "Invalid request",
                exc.errors(include_url=False, include_input=False),
            )
        except (notes.Conflict, episodes.Conflict) as exc:
            status, code, message, details = 409, "conflict", str(exc), None
        except FileNotFoundError as exc:
            status, code, message, details = 404, "not_found", str(exc), None
        except NotImplementedError as exc:
            status, code, message, details = 501, "not_implemented", str(exc), None
        except run_moves.PendingRunMove as exc:
            status, code, message, details = 503, "run_move_pending", str(exc), None
        except (ValueError, json.JSONDecodeError) as exc:
            status, code, message, details = 400, "invalid_request", str(exc), None
        except sqlite3.IntegrityError as exc:
            status, code, message, details = 409, "conflict", str(exc), None
        except sqlite3.OperationalError as exc:
            status, code, message, details = 503, "storage_busy", str(exc), None
        except Exception:
            logging.getLogger(__name__).exception("Request failed: %s", request_id)
            status, code, message, details = (
                500,
                "internal_error",
                "See server log with request_id",
                None,
            )
        return JSONResponse(
            {
                "error": {
                    "code": code,
                    "message": message,
                    "details": details,
                    "request_id": request_id,
                }
            },
            status_code=status,
        )


def poll_inbox_once(
    idle_reconcile_sigs: dict[str, tuple[tuple[int, int, int], ...]],
) -> bool:
    """Run one recovery/reconcile pass; return True if any activity or active shared run was seen."""
    from trackio.fragments import import_inbox_dir, local_inbox_dir

    active = False
    inbox = local_inbox_dir()
    if inbox.is_dir():
        with os.scandir(inbox) as it:
            has_inbox_entries = any(entry.name != "episodes" for entry in it)
        if has_inbox_entries and import_inbox_dir() > 0:
            active = True
    ep_spool = episodes.episode_spool_dir()
    if ep_spool.is_dir() and not ep_spool.is_symlink():
        with os.scandir(ep_spool) as it:
            has_ep_batches = any(
                entry.name.endswith(".epbatch") and not entry.name.startswith(".")
                for entry in it
            )
        if has_ep_batches:
            stats = episodes.replay_episode_spool()
            still_pending = False
            if ep_spool.is_dir() and not ep_spool.is_symlink():
                with os.scandir(ep_spool) as it:
                    still_pending = any(
                        entry.name.endswith(".epbatch")
                        and not entry.name.startswith(".")
                        for entry in it
                    )
            if (
                stats["replayed_batches"] > 0
                or stats["quarantined"] > 0
                or still_pending
            ):
                active = True

    for project in tracking.projects():
        pid = project["id"]
        try:
            db_p = project_path(pid)
        except (FileNotFoundError, ValueError):
            continue
        sig = (
            sidecar.file_sig(db_p),
            sidecar.file_sig(Path(f"{db_p}-wal")),
        )
        if idle_reconcile_sigs.get(pid) == sig:
            ckpt = maybe_checkpoint_wal(pid)
            if ckpt is not None:
                active = True
                idle_reconcile_sigs[pid] = (
                    sidecar.file_sig(db_p),
                    sidecar.file_sig(Path(f"{db_p}-wal")),
                )
            continue
        active = True
        shared.reconcile(pid)
        with db(pid, readonly=True) as conn:
            has_active_runs = bool(
                conn.execute(
                    "SELECT 1 FROM vis_run_state WHERE status='running' AND source IN ('sdk', 'sdk-shared') LIMIT 1"
                ).fetchone()
            )
        maybe_checkpoint_wal(pid)
        if has_active_runs:
            idle_reconcile_sigs.pop(pid, None)
        else:
            idle_reconcile_sigs[pid] = (
                sidecar.file_sig(db_p),
                sidecar.file_sig(Path(f"{db_p}-wal")),
            )
    return active


async def poll_inbox_loop() -> None:
    """Replay local recovery inbox, episode spools, and reconcile active shared runs.

    Polls every 1s while work or shared producers are active, and backs off smoothly
    up to 5s when idle to avoid unnecessary filesystem scans across large workspaces.
    """
    idle_reconcile_sigs: dict[str, tuple[tuple[int, int, int], ...]] = {}
    sleep_s = 1.0

    while True:
        try:
            active = await asyncio.to_thread(poll_inbox_once, idle_reconcile_sigs)
            sleep_s = 1.0 if active else min(sleep_s * 2.0, 5.0)
        except Exception:
            logging.getLogger(__name__).exception("Local recovery inbox import failed")
            sleep_s = 1.0
        await asyncio.sleep(sleep_s)
