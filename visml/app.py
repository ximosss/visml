"""One Trackio ASGI application with versioned Vis-ML routes and durable subscriptions."""

from __future__ import annotations

import asyncio
import contextlib
import fcntl
import os
import socket
from contextlib import asynccontextmanager

from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse, Response, StreamingResponse
from starlette.routing import BaseRoute, Route, WebSocketRoute

from visml import (
    app_runtime,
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
    resources,
    run_moves,
    spa_serving,
    subscriptions,
    tables,
    tracking,
    ws_hub,
)
from visml import contracts as c
from visml.address import resolve
from visml.app_runtime import Security
from visml.capture import captured_logs
from visml.storage import data_root

API = "/api/vis/v1"

__all__ = ["API", "Security", "create_app"]


def _serve_media(req, p):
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
                    chunk = handle.read(min(tables.MEDIA_STREAM_CHUNK_BYTES, remaining))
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


async def _upload_note_asset(req):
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


def _serve_note_asset(req, path):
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


def _put_note_handler(req, path, **kw):
    text = kw["text"]
    if kw.get("force") or "expected_hash" not in kw:
        return notes.write_note(path, text, force=True)
    return notes.write_note(path, text, kw["expected_hash"])


def _patch_idea_handler(req, path, patch, **kw):
    return ideas.update_card(
        path,
        patch,
        kw.get("expected_hash"),
        force=kw.get("force", False),
        body=kw.get("body"),
    )


def _status_idea_handler(req, path, status, **kw):
    if kw.get("force") or "expected_hash" not in kw or kw["expected_hash"] is None:
        return ideas.update_card(path, {"status": status}, force=True)
    return ideas.update_card(path, {"status": status}, kw["expected_hash"])


def _build_api_routes(
    runner: app_runtime.EndpointRunner, SQLiteStorage
) -> list[BaseRoute]:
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
            return await runner.execute(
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

    pkg_version, backend_label = app_runtime.runtime_version()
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

    # Projects, Runs, Metrics, Groups, Layouts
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

    # Tables, Media, Groups, Search, Resources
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
    route("/projects/{p}/media", "GET", _serve_media)
    route("/projects/{p}/groups", "GET", lambda req, p: tracking.groups(p))
    route(
        "/projects/{p}/groups",
        "POST",
        lambda req, p, **kw: tracking.save_group(p, **kw),
        c.GroupSave,
    )
    route(
        "/projects/{p}/groups/{g}",
        "PATCH",
        lambda req, p, g, **kw: tracking.update_group(p, g, **kw),
        c.GroupPatch,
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

    # Notes, Note Assets, Ideas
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
    route("/notes/{path:path}", "PUT", _put_note_handler, c.NoteWrite)
    route("/notes/{path:path}", "DELETE", lambda req, path: notes.delete_note(path))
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
    route("/notes-assets", "POST", _upload_note_asset)
    route("/notes-assets/{path:path}", "GET", _serve_note_asset)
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
    route(
        "/projects/{p}/ideas",
        "GET",
        lambda req, p: subscriptions.cached_ideas_snapshot(p),
    )
    route("/projects/{p}/ideas/lineage", "GET", lambda req, p: ideas.lineage(p))
    route("/projects/{p}/notes/tree", "GET", lambda req, p: ideas.file_tree(p))
    route(
        "/projects/{p}/notes/search",
        "GET",
        lambda req, p: ideas.search(
            p, req.query_params.get("q", ""), int(req.query_params.get("limit", 100))
        ),
    )
    route("/ideas/properties", "PATCH", _patch_idea_handler, c.IdeaPatch)
    route("/ideas/status", "POST", _status_idea_handler, c.IdeaStatus)

    # Episodes, Imports, Artifacts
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
    return routes


def create_app(
    *, lock=True, allowed_hosts=None, materialize_legacy: bool | None = None
):
    from trackio.asgi_app import create_trackio_starlette_app
    from trackio.server import WRITE_APIS, _api_registry
    from trackio.sqlite_storage import SQLiteStorage

    event_hub = ws_hub.ProjectEventHub()
    runner = app_runtime.EndpointRunner()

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
            poller = asyncio.create_task(app_runtime.poll_inbox_loop())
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

    routes = _build_api_routes(runner, SQLiteStorage)
    routes.append(
        WebSocketRoute(API + "/events", ws_hub.make_websocket_endpoint(event_hub))
    )
    routes.extend(spa_serving.spa_routes())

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
