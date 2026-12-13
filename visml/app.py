"""One Trackio ASGI application with versioned Vis-ML routes and durable subscriptions."""

from __future__ import annotations

import asyncio
import contextlib
import fcntl
import json
import os
import sqlite3
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit

import anyio
import orjson
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse, Response
from starlette.routing import BaseRoute, Route, WebSocketRoute
from starlette.websockets import WebSocketDisconnect, WebSocketState

from visml import (
    comparison,
    context_index,
    diagnostics,
    episodes,
    ideas,
    import_jobs,
    layouts,
    lifecycle,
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


def create_app(*, token=None, lock=True, allowed_hosts=None):
    del token
    from trackio.asgi_app import create_trackio_starlette_app
    from trackio.server import WRITE_APIS, _api_registry
    from trackio.sqlite_storage import SQLiteStorage

    async def poll_inbox():
        from trackio.fragments import import_inbox_dir, local_inbox_dir

        # Cache per-project DB file signature when a project has no active sdk-shared runs
        # so idle background polling avoids opening every project SQLite DB every second.
        idle_reconcile_sigs: dict[str, tuple[tuple[int, int, int], ...]] = {}

        def _file_sig(p: Path) -> tuple[int, int, int]:
            try:
                st = os.stat(p)
                return (st.st_ino, st.st_mtime_ns, st.st_size)
            except OSError:
                return (0, 0, 0)

        def _poll_once() -> None:
            inbox = local_inbox_dir()
            if inbox.is_dir():
                with os.scandir(inbox) as it:
                    if any(it):
                        import_inbox_dir()
            from visml.shared import reconcile

            for project in tracking.projects():
                pid = project["id"]
                try:
                    db_p = project_path(pid)
                except (FileNotFoundError, ValueError):
                    continue
                sig = (
                    _file_sig(db_p),
                    _file_sig(Path(f"{db_p}-wal")),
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
                        _file_sig(db_p),
                        _file_sig(Path(f"{db_p}-wal")),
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
        handle = (data_root() / "service.lock").open("a")
        try:
            if lock:
                try:
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    raise RuntimeError(
                        "Another Vis-ML service owns this data directory; use one worker"
                    ) from None
            await asyncio.to_thread(SQLiteStorage.migrate_all_projects)
            poller = asyncio.create_task(poll_inbox())
            try:
                yield
            finally:
                poller.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await poller
        finally:
            handle.close()

    # Isolate interactive chart queries from slower table/overview/comparison scans.
    metric_read_slots = asyncio.Semaphore(4)
    heavy_read_slots = asyncio.Semaphore(2)

    def encode_response(result, request_id: str) -> Response:
        if isinstance(result, Response):
            result.headers.setdefault("X-Request-ID", request_id)
            return result
        cleaned = tracking.clean(result)
        raw_json = orjson.dumps(cleaned)
        return Response(
            content=raw_json,
            media_type="application/json",
            headers={"X-Request-ID": request_id},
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
            if asyncio.iscoroutinefunction(fn):
                result = await fn(request, **params)
                return encode_response(result, request_id)

            def invoke():
                result = fn(request, **params)
                read_guard.check_cancelled()
                return encode_response(result, request_id)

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
        except (ValueError, KeyError, TypeError, json.JSONDecodeError) as exc:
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
        cancellable=False,
    ):
        async def handler(request):
            return await endpoint(
                request,
                fn,
                model,
                bounded_read=bounded_read,
                metric_read=metric_read,
                cancellable=cancellable,
            )

        routes.append(Route(API + path, handler, methods=[method]))

    route(
        "/health",
        "GET",
        lambda req: {
            "status": "ok",
            "version": "0.1.0",
            "backend": "trackio-0.45.1",
        },
    )
    route(
        "/schema",
        "GET",
        lambda req: {
            name: value.model_json_schema()
            for name, value in vars(c).items()
            if isinstance(value, type) and issubclass(value, c.RequestModel)
        },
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
        lambda req, p: tables.table_catalog(p),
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
        data, mime = tables.read_media(p, req.query_params.get("path", ""))
        return Response(
            data,
            media_type=mime,
            headers={
                "Cache-Control": "private, max-age=300",
                "X-Content-Type-Options": "nosniff",
            },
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
    route("/resolve", "POST", lambda req, **kw: resolve(**kw), c.Resolve)
    route(
        "/projects/{p}/contexts/search",
        "POST",
        lambda req, p, **kw: context_index.search(p, **kw),
        c.ContextSearch,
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
        if kw.get("force") or "expected_hash" not in kw or kw["expected_hash"] is None:
            return ideas.update_card(path, patch, force=True)
        return ideas.update_card(path, patch, kw["expected_hash"])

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

            def _poll_revisions(
                prev_sig: tuple[tuple[int, int, int], ...] | None,
                prev_revs: dict[str, int] | None,
            ) -> tuple[tuple[tuple[int, int, int], ...], dict[str, int]]:
                db_p = project_path(project)

                def _sig(p: Path) -> tuple[int, int, int]:
                    try:
                        st = os.stat(p)
                        return (st.st_ino, st.st_mtime_ns, st.st_size)
                    except OSError:
                        return (0, 0, 0)

                sig = (_sig(db_p), _sig(Path(f"{db_p}-wal")))
                if prev_revs is not None and prev_sig == sig:
                    return sig, prev_revs
                with db(project, readonly=True) as conn:
                    revs = dict(
                        conn.execute("SELECT run_id,revision FROM vis_data_revisions")
                    )
                return sig, revs

            initial_metrics_sent = asyncio.Event()

            async def metrics_producer():
                """Independent metric revision producer (T16 MetricLive).

                Never blocked by workspace/Idea summary errors or latency.
                """
                watermark = None
                rev_sig = None
                while True:
                    rev_sig, current = await asyncio.to_thread(
                        _poll_revisions, rev_sig, watermark
                    )
                    if watermark != current:
                        await send(
                            {
                                "type": "metrics.changed",
                                "project": project,
                                "revisions": current,
                            }
                        )
                        watermark = current
                    if not initial_metrics_sent.is_set():
                        initial_metrics_sent.set()
                    await asyncio.sleep(1)

            async def workspace_producer():
                """Independent workspace section producer (T15 SectionVersions).

                Isolates section failures with backoff so broken Idea/Note state
                never closes the WebSocket or starves live metric notifications.
                """
                await initial_metrics_sent.wait()
                workspace_revision = None
                last_degraded: tuple[str, ...] = ()
                last_sections: dict[str, str] | None = None
                backoff = 1.0
                while True:
                    try:
                        workspace = await asyncio.to_thread(
                            subscriptions.resilient_state, project, last_sections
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
                        await send(ws_payload)
                        workspace_revision = workspace["revision"]
                        last_degraded = cur_degraded
                    await asyncio.sleep(1)

            async def heartbeat_producer():
                """Periodic heartbeat detects dead/half-open SSH tunnels promptly."""
                while True:
                    await asyncio.sleep(1)
                    if time.monotonic() - last_sent >= 15.0:
                        await send({"type": "ping", "project": project})

            tasks = [
                asyncio.create_task(metrics_producer()),
                asyncio.create_task(workspace_producer()),
                asyncio.create_task(heartbeat_producer()),
                asyncio.create_task(disconnected()),
            ]
            try:
                done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    task.result()
            finally:
                with anyio.CancelScope(shield=True):
                    for task in tasks:
                        task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)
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
