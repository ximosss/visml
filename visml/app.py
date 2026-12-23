"""One Trackio ASGI application with versioned Vis-ML routes and durable subscriptions."""

from __future__ import annotations

import asyncio
import contextlib
import fcntl
import gzip
import importlib.metadata
import json
import mimetypes
import os
import socket
import sqlite3
import stat
from collections.abc import Callable
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit

import anyio
import orjson
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse, Response, StreamingResponse
from starlette.routing import BaseRoute, Route, WebSocketRoute
from starlette.websockets import WebSocketDisconnect, WebSocketState

from visml import (
    comparison,
    context_index,
    diagnostics,
    episodes,
    ideas,
    import_jobs,
    indexing,
    layouts,
    lifecycle,
    materializer,
    notes,
    overview,
    read_guard,
    resources,
    run_moves,
    subscriptions,
    tables,
    tracking,
)
from visml import contracts as c
from visml.address import resolve
from visml.capture import captured_logs
from visml.storage import data_root, db, project_path, uid

API = "/api/vis/v1"


def _runtime_version() -> tuple[str, str]:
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


def create_app(
    *, lock=True, allowed_hosts=None, materialize_legacy: bool | None = None
):
    from trackio.asgi_app import create_trackio_starlette_app
    from trackio.server import WRITE_APIS, _api_registry
    from trackio.sqlite_storage import SQLiteStorage
    from visml.sidecar import file_sig

    async def poll_inbox():
        from trackio.fragments import import_inbox_dir, local_inbox_dir

        # Cache per-project DB file signature when a project has no active sdk-shared runs
        # so idle background polling avoids opening every project SQLite DB every second.
        idle_reconcile_sigs: dict[str, tuple[tuple[int, int, int], ...]] = {}

        def _poll_once() -> None:
            inbox = local_inbox_dir()
            if inbox.is_dir():
                with os.scandir(inbox) as it:
                    if any(it):
                        import_inbox_dir()
            ep_spool = episodes.episode_spool_dir()
            if ep_spool.is_dir() and not ep_spool.is_symlink():
                with os.scandir(ep_spool) as it:
                    if any(
                        entry.name.endswith(".epbatch")
                        and not entry.name.startswith(".")
                        for entry in it
                    ):
                        episodes.replay_episode_spool()
            from visml.shared import reconcile

            for project in tracking.projects():
                pid = project["id"]
                try:
                    db_p = project_path(pid)
                except (FileNotFoundError, ValueError):
                    continue
                sig = (
                    file_sig(db_p),
                    file_sig(Path(f"{db_p}-wal")),
                )
                if idle_reconcile_sigs.get(pid) == sig:
                    continue
                reconcile(pid)
                with db(pid, readonly=True) as conn:
                    has_active_shared = bool(
                        conn.execute(
                            "SELECT 1 FROM vis_run_state WHERE source='sdk-shared' AND status='running' LIMIT 1"
                        ).fetchone()
                    )
                if has_active_shared:
                    idle_reconcile_sigs.pop(pid, None)
                else:
                    idle_reconcile_sigs[pid] = (
                        file_sig(db_p),
                        file_sig(Path(f"{db_p}-wal")),
                    )

        while True:
            try:
                await asyncio.to_thread(_poll_once)
            except Exception:
                import logging

                logging.getLogger(__name__).exception(
                    "Local recovery inbox import failed"
                )
            await asyncio.sleep(1)

    @asynccontextmanager
    async def lifespan(app):
        data_root().mkdir(parents=True, exist_ok=True)
        journal = data_root() / run_moves.JOURNAL
        if journal.exists() or journal.is_symlink():
            await asyncio.to_thread(run_moves.recover_run_moves)
        lock_fd = os.open(
            data_root() / "service.lock",
            os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW,
            0o600,
        )
        handle = os.fdopen(lock_fd, "r+", encoding="utf-8")
        try:
            if lock:
                try:
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    raise RuntimeError(
                        "Another Vis-ML service owns this data directory; use one worker"
                    ) from None
                handle.seek(0)
                handle.truncate(0)
                handle.write(f"{socket.gethostname()}:{os.getpid()}\n")
                handle.flush()
            await asyncio.to_thread(SQLiteStorage.migrate_all_projects)
            poller = asyncio.create_task(poll_inbox())
            enable_mat = (
                (lock and os.environ.get("VISML_BACKGROUND_MATERIALIZE", "1") != "0")
                if materialize_legacy is None
                else bool(materialize_legacy)
            )
            bg_materializer = (
                materializer.BackgroundMaterializer(tracking.projects)
                if enable_mat
                else None
            )
            if bg_materializer is not None:
                bg_materializer.start()
            try:
                yield
            finally:
                if bg_materializer is not None:
                    await asyncio.to_thread(bg_materializer.stop)
                poller.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await poller
                await event_hub.close_all()
        finally:
            handle.close()

    # Isolate interactive chart queries from slower table/overview/comparison scans.
    metric_read_slots = asyncio.Semaphore(4)
    heavy_read_slots = asyncio.Semaphore(2)

    def _accepts_gzip(accept_encoding: str) -> bool:
        import math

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
        if isinstance(result, Response):
            result.headers.setdefault("X-Request-ID", request_id)
            return result
        cleaned = tracking.clean(result)
        raw_json = orjson.dumps(cleaned)
        headers = {"X-Request-ID": request_id}
        if len(raw_json) >= 8192:
            headers["Vary"] = "Accept-Encoding"
            if _accepts_gzip(accept_encoding):
                raw_json = gzip.compress(raw_json, compresslevel=1)
                headers["Content-Encoding"] = "gzip"
        return Response(
            content=raw_json,
            media_type="application/json",
            headers=headers,
        )

    async def endpoint(
        request,
        fn,
        model=None,
        *,
        bounded_read=False,
        metric_read=False,
        cancellable=False,
    ):
        request_id = uid("req")
        try:
            params = dict(request.path_params)
            if model:
                size = int(request.headers.get("content-length", "0"))
                if size > 2_100_000:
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
                    if received > 2_100_000:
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
                    request, invoke, metric_read_slots
                )
            if bounded_read:
                return await read_guard.run_cancellable(
                    request, invoke, heavy_read_slots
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
            import logging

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

    routes: list[BaseRoute] = []

    def route(
        path,
        method,
        fn,
        model=None,
        *,
        bounded_read=False,
        metric_read=False,
        cancellable: bool | None = None,
        fast_meta: bool = False,
    ):
        # Cancel-by-Default for all GET read routes unless explicitly exempted
        # as trivial in-memory metadata (`fast_meta=True`), preventing zombie
        # scans from outliving disconnected clients.
        effective_cancellable = (
            (method == "GET" and not fast_meta)
            if cancellable is None
            else bool(cancellable)
        )

        async def handler(request):
            return await endpoint(
                request,
                fn,
                model,
                bounded_read=bounded_read,
                metric_read=metric_read,
                cancellable=effective_cancellable,
            )

        route_obj = Route(API + path, handler, methods=[method])
        route_obj._visml_cancellable = bool(  # type: ignore[attr-defined]
            effective_cancellable or bounded_read or metric_read
        )
        route_obj._visml_fast_meta = bool(fast_meta)  # type: ignore[attr-defined]
        routes.append(route_obj)

    pkg_version, backend_label = _runtime_version()
    route(
        "/health",
        "GET",
        lambda req: {
            "status": "ok",
            "version": pkg_version,
            "backend": backend_label,
        },
        fast_meta=True,
    )
    route(
        "/schema",
        "GET",
        lambda req: {
            name: value.model_json_schema()
            for name, value in vars(c).items()
            if isinstance(value, type) and issubclass(value, c.RequestModel)
        },
        fast_meta=True,
    )
    route(
        "/diagnostics",
        "GET",
        lambda req: diagnostics.report(
            check_storage=req.query_params.get("check_storage") == "1"
        ),
    )
    route("/projects", "GET", lambda req: tracking.projects())
    route(
        "/projects",
        "POST",
        lambda req, id, **kw: tracking.create_project(id, **kw),
        c.ProjectCreate,
    )
    route("/projects/{p}", "GET", lambda req, p: tracking.project_info(p))
    route(
        "/projects/{p}/overview",
        "GET",
        lambda req, p: overview.project_overview(
            p,
            allow_partial=req.query_params.get("partial", "").lower()
            in ("1", "true", "yes"),
        ),
        bounded_read=True,
    )
    route("/projects/{p}/state", "GET", lambda req, p: subscriptions.state(p))
    route(
        "/projects/{p}/indexing",
        "GET",
        lambda req, p: indexing.snapshot(p),
        fast_meta=True,
    )
    route(
        "/projects/{p}/columnar/status",
        "GET",
        lambda req, p: materializer.project_columnar_status(p),
    )
    route(
        "/projects/{p}/columnar/materialize",
        "POST",
        lambda req, p: materializer.materialize_project_step(
            p,
            max_runs=max(1, min(16, int(req.query_params.get("max_runs", "1")))),
            max_batches=max(1, min(32, int(req.query_params.get("max_batches", "4")))),
        ),
    )
    route("/projects/{p}/open", "POST", lambda req, p: tracking.open_project(p))
    route(
        "/projects/{p}",
        "PATCH",
        lambda req, p, **kw: tracking.update_project(p, kw),
        c.ProjectPatch,
    )
    route(
        "/projects/{p}/runs/query",
        "POST",
        lambda req, p, **kw: tracking.query_runs(p, **kw),
        c.RunQuery,
        cancellable=True,
    )
    route("/projects/{p}/runs/{r}", "GET", lambda req, p, r: tracking.run_detail(p, r))
    route(
        "/projects/{p}/runs/compare",
        "POST",
        lambda req, p, **kw: comparison.compare_runs(p, **kw),
        c.RunCompare,
        bounded_read=True,
    )
    route(
        "/projects/{p}/groups/{g}/aggregate",
        "POST",
        lambda req, p, g, **kw: comparison.aggregate_group(p, g, **kw),
        c.GroupAggregate,
        bounded_read=True,
    )
    route(
        "/projects/{p}/layouts/{name}",
        "GET",
        lambda req, p, name: (
            layouts.get_saved_layout(p, name)
            if req.query_params.get("include_catalog", "").lower()
            in ("0", "false", "no")
            else layouts.get_layout(p, name)
        ),
    )
    route(
        "/projects/{p}/layouts/{name}",
        "PUT",
        lambda req, p, name, **kw: (
            layouts.commit_layout(p, name=name, **kw)
            if req.query_params.get("include_catalog", "").lower()
            in ("0", "false", "no")
            else layouts.save_layout(p, name=name, **kw)
        ),
        c.LayoutSave,
    )
    route(
        "/projects/{p}/runs/{r}/logs",
        "GET",
        lambda req, p, r: tracking.logs(
            p,
            r,
            int(req.query_params.get("after", 0)),
            int(req.query_params.get("limit", 200)),
        ),
    )
    route(
        "/projects/{p}/runs/{r}/console",
        "GET",
        lambda req, p, r: captured_logs(
            p,
            r,
            req.query_params.get("stream", "stderr"),
            int(req.query_params.get("offset", 0)),
            int(req.query_params.get("limit", 65536)),
        ),
    )
    route(
        "/projects/{p}/metrics/catalog",
        "GET",
        lambda req, p: tracking.catalog(p),
        cancellable=True,
    )
    route(
        "/projects/{p}/metrics/query",
        "POST",
        lambda req, p, **kw: tracking.metric_query(p, **kw),
        c.MetricQuery,
        metric_read=True,
    )
    route(
        "/projects/{p}/tables/catalog",
        "GET",
        lambda req, p: tables.table_catalog(
            p, compact=req.query_params.get("compact") == "1"
        ),
        bounded_read=True,
    )
    route(
        "/projects/{p}/tables/query",
        "POST",
        lambda req, p, **kw: tables.query_tables(p, **kw),
        c.TableQuery,
        bounded_read=True,
    )

    def serve_media(req, p):
        rel_path = req.query_params.get("path", "")
        preview = req.query_params.get("preview")
        raw_max_width = req.query_params.get("max_width")
        max_width: int | None = None
        if raw_max_width is not None:
            try:
                max_width = int(raw_max_width)
            except ValueError as exc:
                raise ValueError("max_width must be an integer") from exc

        if preview == "poster":
            rendered = tables.read_media_preview(
                p, rel_path, preview="poster", max_width=max_width
            )
            if rendered is None:
                return Response(
                    status_code=204,
                    headers={
                        "Cache-Control": "private, max-age=60",
                        "X-Content-Type-Options": "nosniff",
                    },
                )
            data, mime = rendered
            return Response(
                data,
                media_type=mime,
                headers={
                    "Cache-Control": "private, max-age=3600",
                    "X-Content-Type-Options": "nosniff",
                },
            )

        if max_width is not None and not req.headers.get("range"):
            rendered = tables.read_media_preview(p, rel_path, max_width=max_width)
            if rendered is not None:
                data, mime = rendered
                return Response(
                    data,
                    media_type=mime,
                    headers={
                        "Cache-Control": "private, max-age=3600",
                        "X-Content-Type-Options": "nosniff",
                    },
                )

        file_fd, size, mime, mtime_ns, _safe_path = tables.open_media_file(p, rel_path)
        etag = f'"{size:x}-{mtime_ns:x}"'
        base_headers = {
            "Accept-Ranges": "bytes",
            "ETag": etag,
            "Cache-Control": "private, max-age=300",
            "X-Content-Type-Options": "nosniff",
        }
        try:
            byte_range = tables.parse_byte_range(req.headers.get("range"), size)
        except tables.RangeNotSatisfiable:
            os.close(file_fd)
            return Response(
                status_code=416,
                headers={
                    **base_headers,
                    "Content-Range": f"bytes */{size}",
                },
            )

        if req.method == "HEAD":
            os.close(file_fd)
            if byte_range is not None:
                start, end = byte_range
                return Response(
                    status_code=206,
                    media_type=mime,
                    headers={
                        **base_headers,
                        "Content-Range": f"bytes {start}-{end}/{size}",
                        "Content-Length": str(end - start + 1),
                    },
                )
            return Response(
                status_code=200,
                media_type=mime,
                headers={
                    **base_headers,
                    "Content-Length": str(size),
                },
            )

        if byte_range is not None:
            start, end = byte_range
            length = end - start + 1
            status_code = 206
            headers = {
                **base_headers,
                "Content-Range": f"bytes {start}-{end}/{size}",
                "Content-Length": str(length),
            }
        else:
            start = 0
            length = size
            status_code = 200
            headers = {
                **base_headers,
                "Content-Length": str(length),
            }

        def _stream(fd: int, offset: int, remaining: int):
            try:
                with os.fdopen(fd, "rb") as handle:
                    fd = -1
                    if offset:
                        handle.seek(offset)
                    while remaining > 0:
                        chunk = handle.read(
                            min(tables.MEDIA_STREAM_CHUNK_BYTES, remaining)
                        )
                        if not chunk:
                            break
                        remaining -= len(chunk)
                        yield chunk
            finally:
                if fd >= 0:
                    os.close(fd)

        return StreamingResponse(
            _stream(file_fd, start, length),
            status_code=status_code,
            media_type=mime,
            headers=headers,
        )

    route("/projects/{p}/media", "GET", serve_media)
    route("/projects/{p}/groups", "GET", lambda req, p: tracking.groups(p))
    route(
        "/projects/{p}/groups",
        "POST",
        lambda req, p, **kw: tracking.save_group(p, **kw),
        c.GroupSave,
    )
    route(
        "/projects/{p}/groups/{g}",
        "DELETE",
        lambda req, p, g: tracking.delete_group(p, g),
    )
    route(
        "/projects/{p}/groups/{g}/runs",
        "POST",
        lambda req, p, g, **kw: tracking.update_group_runs(p, g, **kw),
        c.GroupRunsUpdate,
    )
    route(
        "/projects/{p}/groups/{g}/runs/{r}",
        "PUT",
        lambda req, p, g, r: tracking.group_member(p, g, r),
    )
    route(
        "/projects/{p}/groups/{g}/runs/{r}",
        "DELETE",
        lambda req, p, g, r: tracking.group_member(p, g, r, False),
    )
    route(
        "/resolve",
        "POST",
        lambda req, **kw: resolve(**kw),
        c.Resolve,
        cancellable=True,
    )
    route(
        "/projects/{p}/contexts/search",
        "POST",
        lambda req, p, **kw: context_index.search(p, **kw),
        c.ContextSearch,
        cancellable=True,
    )
    route(
        "/projects/{p}/runs/{r}/resources",
        "GET",
        lambda req, p, r: resources.list_resources(p, r),
    )
    route(
        "/projects/{p}/runs/{r}/resources/{identity}",
        "GET",
        lambda req, p, r, identity: Response(
            resources.read_resource(p, r, identity),
            media_type="application/octet-stream",
            headers={
                "X-Content-Type-Options": "nosniff",
                "Content-Disposition": "attachment; filename=resource.bin",
            },
        ),
    )
    route(
        "/notes", "GET", lambda req: notes.list_notes(req.query_params.get("project"))
    )
    route(
        "/notes/search",
        "GET",
        lambda req: notes.search_notes(
            req.query_params.get("q", ""),
            project=req.query_params.get("project") or None,
            limit=int(req.query_params.get("limit", 100)),
        ),
    )
    route(
        "/notes/rename",
        "POST",
        lambda req, **kw: notes.rename_note(kw["old_path"], kw["new_path"]),
        c.NoteRename,
    )
    route("/notes/{path:path}", "GET", lambda req, path: notes.read_note(path))

    # Preserve explicit expected_hash=null (create-only CAS) vs omitted expected_hash (direct write).
    def put_note_handler(req, path, **kw):
        text = kw["text"]
        if kw.get("force") or "expected_hash" not in kw:
            return notes.write_note(path, text, force=True)
        return notes.write_note(path, text, kw["expected_hash"])

    route("/notes/{path:path}", "PUT", put_note_handler, c.NoteWrite)
    route("/notes/{path:path}", "DELETE", lambda req, path: notes.delete_note(path))

    async def upload_note_asset(req):
        raw_len = req.headers.get("content-length")
        if raw_len is not None:
            try:
                if int(raw_len) > notes.MAX_NOTE_ASSET_BYTES:
                    return JSONResponse(
                        {
                            "error": {
                                "code": "too_large",
                                "message": "Image exceeds 10 MB limit",
                            }
                        },
                        status_code=413,
                    )
            except ValueError as exc:
                raise ValueError("Invalid Content-Length header") from exc
        chunks: list[bytes] = []
        received = 0
        async for chunk in req.stream():
            received += len(chunk)
            if received > notes.MAX_NOTE_ASSET_BYTES:
                return JSONResponse(
                    {
                        "error": {
                            "code": "too_large",
                            "message": "Image exceeds 10 MB limit",
                        }
                    },
                    status_code=413,
                )
            chunks.append(chunk)
        data = b"".join(chunks)
        note_path = req.query_params.get("note_path") or None
        filename = req.query_params.get("filename") or None
        return await run_in_threadpool(
            notes.save_note_asset,
            data,
            note_path=note_path,
            filename=filename,
        )

    def serve_note_asset(req, path):
        fd, size, mime, mtime_ns = notes.open_note_asset(path)
        etag = f'"{size:x}-{mtime_ns:x}"'
        headers = {
            "ETag": etag,
            "Cache-Control": "private, max-age=60",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; img-src 'self'; sandbox",
        }
        if req.headers.get("if-none-match") == etag:
            os.close(fd)
            return Response(status_code=304, headers=headers)

        def _stream(file_fd: int):
            try:
                with os.fdopen(file_fd, "rb") as handle:
                    file_fd = -1
                    while True:
                        chunk = handle.read(65536)
                        if not chunk:
                            break
                        yield chunk
            finally:
                if file_fd >= 0:
                    os.close(file_fd)

        return StreamingResponse(
            _stream(fd),
            status_code=200,
            media_type=mime,
            headers={**headers, "Content-Length": str(size)},
        )

    route(
        "/notes-assets",
        "GET",
        lambda req: notes.list_note_assets(req.query_params.get("project") or None),
    )
    route(
        "/notes-assets/rename",
        "POST",
        lambda req, **kw: notes.rename_note_asset(
            kw["old_path"],
            kw["new_path"],
            update_references=kw.get("update_references", True),
        ),
        c.NoteAssetRename,
    )
    route("/notes-assets", "POST", upload_note_asset)
    route("/notes-assets/{path:path}", "GET", serve_note_asset)
    route(
        "/notes-assets/{path:path}",
        "DELETE",
        lambda req, path: notes.delete_note_asset(path),
    )
    route(
        "/projects/{p}/ideas",
        "POST",
        lambda req, p, **kw: ideas.create_card(p, **kw),
        c.IdeaCreate,
    )
    route("/projects/{p}/ideas", "GET", lambda req, p: ideas.snapshot(p))
    route("/projects/{p}/ideas/lineage", "GET", lambda req, p: ideas.lineage(p))
    route("/projects/{p}/notes/tree", "GET", lambda req, p: ideas.file_tree(p))
    route(
        "/projects/{p}/notes/search",
        "GET",
        lambda req, p: ideas.search(
            p, req.query_params.get("q", ""), int(req.query_params.get("limit", 100))
        ),
    )

    def patch_idea_handler(req, path, patch, **kw):
        return ideas.update_card(
            path,
            patch,
            kw.get("expected_hash"),
            force=kw.get("force", False),
            body=kw.get("body"),
        )

    route("/ideas/properties", "PATCH", patch_idea_handler, c.IdeaPatch)

    def status_idea_handler(req, path, status, **kw):
        if kw.get("force") or "expected_hash" not in kw or kw["expected_hash"] is None:
            return ideas.update_card(path, {"status": status}, force=True)
        return ideas.update_card(path, {"status": status}, kw["expected_hash"])

    route("/ideas/status", "POST", status_idea_handler, c.IdeaStatus)
    route(
        "/projects/{p}/episodes/query",
        "POST",
        lambda req, p, **kw: episodes.list_episodes(p, **kw),
        c.EpisodeQuery,
        bounded_read=True,
    )
    route(
        "/projects/{p}/episodes/{identity}",
        "GET",
        lambda req, p, identity: episodes.get_episode(p, identity),
        cancellable=True,
    )
    route(
        "/projects/{p}/runs/{r}/episodes",
        "POST",
        lambda req, p, r, **kw: episodes.record_episode(p, r, **kw),
        c.EpisodeWrite,
    )
    route(
        "/projects/{p}/runs/{r}/episodes/{identity}",
        "GET",
        lambda req, p, r, identity: episodes.get_episode(p, identity, run_id=r),
        cancellable=True,
    )
    route(
        "/projects/{p}/imports", "GET", lambda req, p: import_jobs.list_import_jobs(p)
    )
    route(
        "/projects/{p}/imports/{identity}",
        "GET",
        lambda req, p, identity: import_jobs.get_import_job(p, identity),
    )
    route(
        "/projects/{p}/imports/{identity}/cancel",
        "POST",
        lambda req, p, identity: import_jobs.cancel_import_job(p, identity),
    )
    route(
        "/projects/{p}/artifacts", "GET", lambda req, p: lifecycle.artifact_catalog(p)
    )
    route(
        "/projects/{p}/runs/{r}/artifacts",
        "GET",
        lambda req, p, r: SQLiteStorage.get_run_artifacts(p, run_name=None, run_id=r),
    )

    class _Subscriber:
        """Coalescing per-connection mailbox so slow sockets never stall the shared broker."""

        def __init__(self) -> None:
            self.pending_metrics: dict[str, object] | None = None
            self.pending_workspace: dict[str, object] | None = None
            self.pending_indexing: dict[str, object] | None = None
            self.metrics_delivered = False
            self.error: BaseException | None = None
            self.wakeup = asyncio.Event()

        def deliver_metrics(self, message: dict[str, object]) -> None:
            self.pending_metrics = message
            self.wakeup.set()

        def deliver_workspace(self, message: dict[str, object]) -> None:
            self.pending_workspace = message
            self.wakeup.set()

        def deliver_indexing(self, message: dict[str, object]) -> None:
            self.pending_indexing = message
            self.wakeup.set()

        def fail(self, exc: BaseException) -> None:
            self.error = exc
            self.wakeup.set()

    class _ProjectChannel:
        """Single shared MetricWatch + workspace poller fanning out to all project sockets."""

        def __init__(
            self,
            project: str,
            on_dead: Callable[[_ProjectChannel], None],
        ) -> None:
            self.project = project
            self._on_dead = on_dead
            self.subscribers: set[_Subscriber] = set()
            self.latest_metrics: dict[str, object] | None = None
            self.latest_workspace: dict[str, object] | None = None
            self.latest_indexing: dict[str, object] | None = None
            self.initial_metrics_sent = asyncio.Event()
            self.failed: BaseException | None = None
            self.tasks: list[asyncio.Task[None]] = []

        def start(self) -> None:
            self.tasks = [
                asyncio.create_task(self._metrics_producer()),
                asyncio.create_task(self._workspace_producer()),
                asyncio.create_task(self._indexing_producer()),
            ]

        def add(self, sub: _Subscriber) -> None:
            self.subscribers.add(sub)
            if self.failed is not None:
                sub.fail(self.failed)
                return
            if self.latest_indexing is not None and self.latest_indexing.get("active"):
                sub.deliver_indexing(self.latest_indexing)
            if self.latest_metrics is not None:
                sub.deliver_metrics(self.latest_metrics)
            if self.latest_workspace is not None:
                sub.deliver_workspace(self.latest_workspace)

        def remove(self, sub: _Subscriber) -> bool:
            self.subscribers.discard(sub)
            return not self.subscribers

        def _fail_channel(self, exc: BaseException) -> None:
            """Evict dying channel immediately so new clients never bind to a zombie."""
            if self.failed is None:
                self.failed = exc
            self._on_dead(self)
            self.initial_metrics_sent.set()
            current = asyncio.current_task()
            for task in self.tasks:
                if task is not current and not task.done():
                    task.cancel()
            for sub in tuple(self.subscribers):
                sub.fail(exc)

        async def stop(self) -> None:
            tasks = self.tasks
            self.tasks = []
            if not tasks:
                return
            with anyio.CancelScope(shield=True):
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)

        async def _metrics_producer(self) -> None:
            """Independent metric revision producer with bounded transient-lock retry."""
            watch = subscriptions.MetricWatch(self.project)
            lock_retries = 0
            backoff = 0.25
            try:
                while True:
                    try:
                        current = await asyncio.to_thread(watch.poll)
                    except sqlite3.OperationalError as exc:
                        msg_lower = str(exc).lower()
                        if (
                            "locked" in msg_lower or "busy" in msg_lower
                        ) and lock_retries < 5:
                            lock_retries += 1
                            await asyncio.sleep(backoff)
                            backoff = min(backoff * 2.0, 4.0)
                            continue
                        raise
                    lock_retries = 0
                    backoff = 0.25
                    if current is not None:
                        msg: dict[str, object] = {
                            "type": "metrics.changed",
                            "project": self.project,
                            "revisions": current,
                        }
                        self.latest_metrics = msg
                        for sub in tuple(self.subscribers):
                            sub.deliver_metrics(msg)
                    if not self.initial_metrics_sent.is_set():
                        self.initial_metrics_sent.set()
                    await asyncio.sleep(watch.interval())
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._fail_channel(exc)

        async def _workspace_producer(self) -> None:
            """Independent workspace section producer."""
            try:
                await self.initial_metrics_sent.wait()
                if self.failed is not None:
                    return
                workspace_revision = None
                last_degraded: tuple[str, ...] = ()
                last_sections: dict[str, str] | None = None
                backoff = 1.0
                while True:
                    try:
                        workspace = await asyncio.to_thread(
                            subscriptions.resilient_state, self.project, last_sections
                        )
                    except (ValueError, KeyError, FileNotFoundError, sqlite3.Error):
                        await asyncio.sleep(backoff)
                        backoff = min(backoff * 2.0, 15.0)
                        continue
                    backoff = 1.0
                    last_sections = workspace["sections"]
                    cur_degraded = tuple(workspace.get("degraded") or ())
                    if (
                        workspace_revision != workspace["revision"]
                        or cur_degraded != last_degraded
                    ):
                        ws_payload: dict[str, object] = {
                            "type": "workspace.changed",
                            "project": workspace["project"],
                            "revision": workspace["revision"],
                            "sections": workspace["sections"],
                        }
                        if cur_degraded:
                            ws_payload["degraded"] = list(cur_degraded)
                        self.latest_workspace = ws_payload
                        for sub in tuple(self.subscribers):
                            sub.deliver_workspace(ws_payload)
                        workspace_revision = workspace["revision"]
                        last_degraded = cur_degraded
                    await asyncio.sleep(1)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._fail_channel(exc)

        async def _indexing_producer(self) -> None:
            """Lightweight in-memory progress broadcaster for cold catalog / materialization."""
            try:
                last_seq = -1
                was_active = False
                while True:
                    cur_seq = indexing.version(self.project)
                    if cur_seq != last_seq:
                        snap = indexing.snapshot(self.project)
                        last_seq = int(snap["seq"])
                        is_active = bool(snap["active"])
                        if is_active or was_active:
                            msg: dict[str, object] = {
                                "type": "indexing.progress",
                                **snap,
                            }
                            self.latest_indexing = msg
                            for sub in tuple(self.subscribers):
                                sub.deliver_indexing(msg)
                        was_active = is_active
                    await asyncio.sleep(0.3 if was_active else 0.5)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._fail_channel(exc)

    class _ProjectEventHub:
        """Per-app singleton pub-sub broker eliminating O(N_ws) duplicate project polling."""

        def __init__(self) -> None:
            self._channels: dict[str, _ProjectChannel] = {}

        def _evict(self, channel: _ProjectChannel) -> None:
            if self._channels.get(channel.project) is channel:
                self._channels.pop(channel.project, None)

        def subscribe(self, project: str) -> tuple[_ProjectChannel, _Subscriber]:
            channel = self._channels.get(project)
            if channel is None or channel.failed is not None:
                channel = _ProjectChannel(project, self._evict)
                self._channels[project] = channel
                channel.start()
            sub = _Subscriber()
            channel.add(sub)
            return channel, sub

        async def unsubscribe(self, channel: _ProjectChannel, sub: _Subscriber) -> None:
            if channel.remove(sub):
                self._evict(channel)
                await channel.stop()

        async def close_all(self) -> None:
            channels = list(self._channels.values())
            self._channels.clear()
            for channel in channels:
                await channel.stop()

    event_hub = _ProjectEventHub()

    async def websocket(ws):
        import time

        send_lock = asyncio.Lock()
        last_sent = time.monotonic()

        async def send(message):
            nonlocal last_sent
            async with send_lock:
                try:
                    await asyncio.wait_for(ws.send_json(message), 5)
                    last_sent = time.monotonic()
                except RuntimeError:
                    if (
                        ws.client_state == WebSocketState.DISCONNECTED
                        or ws.application_state == WebSocketState.DISCONNECTED
                    ):
                        raise WebSocketDisconnect() from None
                    raise

        async def disconnected():
            while (await ws.receive())["type"] != "websocket.disconnect":
                pass

        await ws.accept()
        try:
            hello = await asyncio.wait_for(ws.receive_json(), 10)
            project = hello["project"]
            await asyncio.to_thread(tracking.project_info, project)

            channel: _ProjectChannel | None = None
            sub: _Subscriber | None = None
            tasks: list[asyncio.Task[None]] = []
            try:
                channel, sub = event_hub.subscribe(project)

                async def delivery_loop():
                    assert sub is not None
                    while True:
                        await sub.wakeup.wait()
                        sub.wakeup.clear()
                        if sub.error is not None:
                            raise sub.error
                        if sub.pending_indexing is not None:
                            idx_msg = sub.pending_indexing
                            sub.pending_indexing = None
                            await send(idx_msg)
                        if sub.pending_metrics is not None:
                            msg = sub.pending_metrics
                            sub.pending_metrics = None
                            await send(msg)
                            sub.metrics_delivered = True
                        if sub.metrics_delivered and sub.pending_workspace is not None:
                            ws_msg = sub.pending_workspace
                            sub.pending_workspace = None
                            await send(ws_msg)

                async def heartbeat_producer():
                    """Periodic heartbeat detects dead/half-open SSH tunnels promptly."""
                    while True:
                        await asyncio.sleep(1)
                        if time.monotonic() - last_sent >= 15.0:
                            await send({"type": "ping", "project": project})

                tasks = [
                    asyncio.create_task(delivery_loop()),
                    asyncio.create_task(heartbeat_producer()),
                    asyncio.create_task(disconnected()),
                ]
                done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    task.result()
            finally:
                with anyio.CancelScope(shield=True):
                    for task in tasks:
                        task.cancel()
                    if tasks:
                        await asyncio.gather(*tasks, return_exceptions=True)
                    if channel is not None and sub is not None:
                        await event_hub.unsubscribe(channel, sub)
        except (WebSocketDisconnect, asyncio.TimeoutError):
            pass
        except (ValueError, KeyError, FileNotFoundError):
            try:
                await ws.close(code=4400)
            except WebSocketDisconnect:
                pass
            except RuntimeError:
                if (
                    ws.client_state != WebSocketState.DISCONNECTED
                    and ws.application_state != WebSocketState.DISCONNECTED
                ):
                    raise

    routes.append(WebSocketRoute(API + "/events", websocket))

    _STATIC_MIME = {
        ".html": "text/html; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".mjs": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".svg": "image/svg+xml",
        ".json": "application/json; charset=utf-8",
        ".map": "application/json; charset=utf-8",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".ico": "image/x-icon",
        ".webp": "image/webp",
        ".woff": "font/woff",
        ".woff2": "font/woff2",
        ".wasm": "application/wasm",
        ".txt": "text/plain; charset=utf-8",
    }

    def _resolve_web_dist() -> Path | None:
        override = os.environ.get("VISML_WEB_DIST")
        if override:
            try:
                resolved = Path(override).expanduser().resolve()
            except OSError:
                return None
            return resolved if (resolved / "index.html").is_file() else None
        pkg_dir = Path(__file__).resolve().parent
        candidates: list[Path] = []
        # Only probe sibling `web/dist` when running from a source checkout.
        if (pkg_dir.parent / "pyproject.toml").is_file():
            candidates.append(pkg_dir.parent / "web" / "dist")
        candidates.append(pkg_dir / "_web_dist")
        for cand in candidates:
            try:
                resolved = cand.resolve()
            except OSError:
                continue
            if (resolved / "index.html").is_file():
                return resolved
        return None

    def _read_dist_file(
        dist_root: Path, parts: list[str], *, max_bytes: int = 32 * 1024 * 1024
    ) -> tuple[bytes, str] | None:
        if not parts or any(
            seg in ("", ".", "..") or "/" in seg or "\\" in seg or "\x00" in seg
            for seg in parts
        ):
            return None
        dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        leaf_flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_NONBLOCK", 0)
        try:
            fd = os.open(dist_root, os.O_RDONLY | os.O_DIRECTORY)
        except OSError:
            return None
        try:
            for seg in parts[:-1]:
                try:
                    nxt = os.open(seg, dir_flags, dir_fd=fd)
                except OSError:
                    return None
                os.close(fd)
                fd = nxt
            try:
                file_fd = os.open(parts[-1], leaf_flags, dir_fd=fd)
            except OSError:
                return None
        finally:
            os.close(fd)
        try:
            info = os.fstat(file_fd)
            if not stat.S_ISREG(info.st_mode) or info.st_size > max_bytes:
                return None
            with os.fdopen(file_fd, "rb") as handle:
                file_fd = -1
                data = handle.read(max_bytes + 1)
            if len(data) > max_bytes:
                return None
        finally:
            if file_fd >= 0:
                os.close(file_fd)
        ext = Path(parts[-1]).suffix.lower()
        mime = (
            _STATIC_MIME.get(ext)
            or mimetypes.guess_type(parts[-1])[0]
            or "application/octet-stream"
        )
        return data, mime

    async def serve_spa_index(request):
        dist = _resolve_web_dist()
        if dist is None:
            return Response(
                content=(
                    "Vis-ML Web UI is not built yet. Run `make build-web` "
                    "(or `make dev-web` for hot-reload development)."
                ),
                status_code=503,
                media_type="text/plain; charset=utf-8",
            )
        found = await run_in_threadpool(_read_dist_file, dist, ["index.html"])
        if found is None:
            return Response("Not found", status_code=404)
        data, mime = found
        return Response(
            content=data,
            media_type=mime,
            headers={
                "Cache-Control": "no-cache",
                "X-Content-Type-Options": "nosniff",
            },
        )

    async def serve_spa_asset(request):
        dist = _resolve_web_dist()
        if dist is None:
            return Response("Not found", status_code=404)
        rel = request.path_params.get("rel_path", "")
        parts = ["assets", *rel.split("/")]
        found = await run_in_threadpool(_read_dist_file, dist, parts)
        if found is None:
            return Response("Not found", status_code=404)
        data, mime = found
        return Response(
            content=data,
            media_type=mime,
            headers={
                "Cache-Control": "public, max-age=31536000, immutable",
                "X-Content-Type-Options": "nosniff",
            },
        )

    def _make_spa_root_file_handler(filename: str):
        async def _handler(request):
            dist = _resolve_web_dist()
            if dist is None:
                return Response("Not found", status_code=404)
            found = await run_in_threadpool(_read_dist_file, dist, [filename])
            if found is None:
                return Response("Not found", status_code=404)
            data, mime = found
            return Response(
                content=data,
                media_type=mime,
                headers={
                    "Cache-Control": "public, max-age=3600",
                    "X-Content-Type-Options": "nosniff",
                },
            )

        return _handler

    routes.extend(
        [
            Route("/", serve_spa_index, methods=["GET"]),
            Route("/index.html", serve_spa_index, methods=["GET"]),
            Route("/assets/{rel_path:path}", serve_spa_asset, methods=["GET"]),
            Route(
                "/favicon.svg",
                _make_spa_root_file_handler("favicon.svg"),
                methods=["GET"],
            ),
            Route(
                "/favicon.ico",
                _make_spa_root_file_handler("favicon.ico"),
                methods=["GET"],
            ),
        ]
    )

    app = create_trackio_starlette_app(
        [],
        _api_registry(),
        extra_routes=routes,
        write_apis=WRITE_APIS,
        mcp_lifespan=lifespan,
        allowed_file_roots=[data_root() / "media"],
    )
    app.add_middleware(
        Security,
        allowed_hosts=allowed_hosts or ["localhost", "127.0.0.1", "::1"],
    )
    return app
