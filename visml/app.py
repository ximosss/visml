"""One Trackio ASGI application with versioned Vis-ML routes and durable subscriptions."""

from __future__ import annotations

import asyncio
import contextlib
import fcntl
import hmac
import json
import os
import secrets
import sqlite3
from contextlib import asynccontextmanager
from urllib.parse import urlsplit

import anyio
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse, Response
from starlette.routing import BaseRoute, Route, WebSocketRoute
from starlette.websockets import WebSocketDisconnect, WebSocketState

from visml import annotations as chart_comments
from visml import (
    comparison,
    context_index,
    diagnostics,
    episodes,
    ideas,
    import_jobs,
    layouts,
    lifecycle,
    maintenance,
    metric_chain,
    note_evidence,
    notes,
    research,
    resources,
    run_moves,
    subscriptions,
    tables,
    tracking,
)
from visml import contracts as c
from visml.address import resolve
from visml.agents import AgentManager
from visml.capture import captured_logs
from visml.storage import data_root, db, uid

API = "/api/vis/v1"


def token_file():
    path = data_root() / "service.token"
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as handle:
            handle.write(secrets.token_urlsafe(32))
    except FileExistsError:
        pass
    if path.stat().st_mode & 0o077:
        raise PermissionError(
            "service.token must not be readable by other users (chmod 600)"
        )
    return path.read_text().strip()


class Security:
    def __init__(self, app, token, allowed_hosts, agent_manager):
        self.app, self.token, self.allowed_hosts = app, token, set(allowed_hosts)
        self.agent_manager = agent_manager

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        headers = dict(scope["headers"])
        host = headers.get(b"host", b"").decode().split(":")[0]
        origin = headers.get(b"origin", b"").decode()
        safe_origin = not origin or urlsplit(origin).hostname in self.allowed_hosts
        safe_host = host in self.allowed_hosts
        auth = headers.get(b"authorization", b"").decode()
        # Local read-only HTTP requests still validate Host and Origin; all mutations need a token.
        authorized = (
            scope["type"] == "websocket"
            or scope.get("method") in ("GET", "HEAD", "OPTIONS")
            or hmac.compare_digest(auth, "Bearer " + self.token)
            or (
                auth.startswith("Bearer ")
                and self.agent_manager.permits(
                    auth[7:], scope["path"], scope.get("method")
                )
            )
        )
        if not safe_host or not safe_origin or not authorized:
            if scope["type"] == "websocket":
                return await send({"type": "websocket.close", "code": 4403})
            response = JSONResponse(
                {
                    "error": {
                        "code": "forbidden",
                        "message": "Invalid host/origin or missing bearer token",
                    }
                },
                status_code=403,
            )
            return await response(scope, receive, send)
        return await self.app(scope, receive, send)


def create_app(
    *, token=None, profiles=None, lock=True, allowed_hosts=None, permission_timeout=60
):
    from trackio.asgi_app import create_trackio_starlette_app
    from trackio.server import WRITE_APIS, _api_registry
    from trackio.sqlite_storage import SQLiteStorage

    token = token or os.environ.get("VISML_TOKEN") or token_file()
    manager = AgentManager(profiles=profiles, permission_timeout=permission_timeout)

    async def poll_inbox():
        from trackio.fragments import import_inbox_dir

        while True:
            try:
                await asyncio.to_thread(import_inbox_dir)
                from visml.shared import reconcile

                for project in await asyncio.to_thread(tracking.projects):
                    await asyncio.to_thread(reconcile, project["id"])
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
            # Recovery takes its own service/admission locks; do it BEFORE
            # claiming the service lock, never accept half-published databases.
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
            await manager.recover()
            poller = asyncio.create_task(poll_inbox())
            try:
                yield
            finally:
                poller.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await poller
        finally:
            await manager.close()
            handle.close()

    async def endpoint(request, fn, model=None):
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
            # Ordinary services perform blocking SQLite/files/git work in a worker thread.
            if asyncio.iscoroutinefunction(fn):
                result = await fn(request, **params)
            else:
                result = await run_in_threadpool(fn, request, **params)
            if isinstance(result, Response):
                result.headers.setdefault("X-Request-ID", request_id)
                return result
            return JSONResponse(
                tracking.clean(result), headers={"X-Request-ID": request_id}
            )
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

    def route(path, method, fn, model=None):
        async def handler(request):
            return await endpoint(request, fn, model)

        routes.append(Route(API + path, handler, methods=[method]))

    route(
        "/health",
        "GET",
        lambda req: {
            "status": "ok",
            "version": "0.1.0",
            "backend": "trackio-0.45.1",
            "agent_profiles": list(manager.profiles),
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
    route("/agents", "GET", lambda req: manager.public_profiles())
    route("/projects", "GET", lambda req: tracking.projects())
    route(
        "/projects",
        "POST",
        lambda req, id, **kw: tracking.create_project(id, **kw),
        c.ProjectCreate,
    )
    route("/projects/{p}", "GET", lambda req, p: tracking.project_info(p))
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
    )
    route("/projects/{p}/runs/{r}", "GET", lambda req, p, r: tracking.run_detail(p, r))
    route(
        "/projects/{p}/runs/compare",
        "POST",
        lambda req, p, **kw: comparison.compare_runs(p, **kw),
        c.RunCompare,
    )
    route(
        "/projects/{p}/groups/{g}/aggregate",
        "POST",
        lambda req, p, g, **kw: comparison.aggregate_group(p, g, **kw),
        c.GroupAggregate,
    )
    route(
        "/projects/{p}/layouts/{name}",
        "GET",
        lambda req, p, name: layouts.get_layout(p, name),
    )
    route(
        "/projects/{p}/layouts/{name}",
        "PUT",
        lambda req, p, name, **kw: layouts.save_layout(p, name=name, **kw),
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
    route("/projects/{p}/metrics/catalog", "GET", lambda req, p: tracking.catalog(p))
    route(
        "/projects/{p}/metrics/query",
        "POST",
        lambda req, p, **kw: tracking.metric_query(p, **kw),
        c.MetricQuery,
    )
    route(
        "/projects/{p}/tables/catalog",
        "GET",
        lambda req, p: tables.table_catalog(p),
    )
    route(
        "/projects/{p}/tables/query",
        "POST",
        lambda req, p, **kw: tables.query_tables(p, **kw),
        c.TableQuery,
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
        "/projects/{p}/pages",
        "GET",
        lambda req, p: research.pages(p, req.query_params.get("status")),
    )
    route(
        "/projects/{p}/pages/open",
        "POST",
        lambda req, p, **kw: research.open_page(p, **kw),
        c.PageOpen,
    )
    route(
        "/projects/{p}/pages/{pid}/comments",
        "GET",
        lambda req, p, pid: chart_comments.list_comments(
            p,
            pid,
            limit=int(req.query_params.get("limit", 100)),
            offset=int(req.query_params.get("offset", 0)),
        ),
    )
    route(
        "/projects/{p}/pages/{pid}/comments",
        "POST",
        lambda req, p, pid, **kw: chart_comments.create_comment(p, pid, **kw),
        c.CommentCreate,
    )
    route(
        "/projects/{p}/comments/{identity}",
        "GET",
        lambda req, p, identity: chart_comments.get_comment(p, identity),
    )
    route(
        "/projects/{p}/comments/{identity}",
        "PATCH",
        lambda req, p, identity, **kw: chart_comments.update_comment(p, identity, **kw),
        c.CommentPatch,
    )
    route(
        "/projects/{p}/comments/{identity}",
        "DELETE",
        lambda req, p, identity, **kw: chart_comments.delete_comment(p, identity, **kw),
        c.Revision,
    )
    route(
        "/projects/{p}/notes/verify",
        "POST",
        lambda req, p, **kw: chart_comments.verify_note(p, **kw),
        c.NoteVerify,
    )
    route(
        "/projects/{p}/pages/{pid}",
        "GET",
        lambda req, p, pid: research.get_page(p, pid),
    )

    async def patch_page(req, p, pid, **kw):
        # Commit the CAS before any cancellation side effects. Turn admission
        # rechecks the page under its write lock, so no new turn can slip past
        # a committed close. Never hold that lock while awaiting cancellation.
        page = await asyncio.to_thread(research.update_page, p, pid, **kw)
        if kw.get("status") == "closed":
            with db(p) as conn:
                active = conn.execute(
                    "SELECT id FROM vis_turns WHERE thread_id=? AND status IN ('queued','starting','running','waiting_permission','cancelling')",
                    (page["thread_id"],),
                ).fetchall()
            for turn in active:
                await manager.cancel(p, turn[0])
        return page

    route("/projects/{p}/pages/{pid}", "PATCH", patch_page, c.PagePatch)
    route(
        "/projects/{p}/pages/{pid}",
        "DELETE",
        lambda req, p, pid: research.delete_page(p, pid),
    )

    def compile_metric_context(req, p, **kw):
        manager.prepare_preview(p, kw.get("agent", "codex"))
        return research.compile_context(p, **kw)

    def compile_maintenance_context(req, p, **kw):
        manager.prepare_preview(p, kw.get("agent", "codex"))
        return maintenance.compile_context(p, **kw)

    route(
        "/projects/{p}/contexts/compile",
        "POST",
        compile_metric_context,
        c.ContextCompile,
    )
    route(
        "/projects/{p}/contexts/{identity}",
        "GET",
        lambda req, p, identity: research.snapshot(p, identity),
    )

    async def start_turn(req, p, t, **kw):
        return await manager.start(p, t, **kw)

    async def cancel_turn(req, p, identity):
        return await manager.cancel(p, identity)

    async def permission(req, p, identity, option_id=None):
        return manager.decide(p, identity, option_id)

    route("/projects/{p}/threads/{t}/turns", "POST", start_turn, c.TurnStart)
    route(
        "/projects/{p}/threads/{t}/events",
        "GET",
        lambda req, p, t: research.events(
            p,
            t,
            int(req.query_params.get("after", 0)),
            int(req.query_params.get("limit", 500)),
        ),
    )
    route("/projects/{p}/turns/{identity}/cancel", "POST", cancel_turn)
    route(
        "/projects/{p}/permissions/{identity}/decision",
        "POST",
        permission,
        c.PermissionDecision,
    )
    route(
        "/projects/{p}/cards",
        "GET",
        lambda req, p: research.cards(p, req.query_params.get("metric_key")),
    )
    route(
        "/projects/{p}/cards/proposals",
        "POST",
        lambda req, p, payload: research.card_propose(p, payload),
        c.Proposal,
    )
    route(
        "/projects/{p}/cards/selection",
        "POST",
        lambda req, p, metric_key, run_ids: research.card_selection(
            p, metric_key, run_ids
        ),
        c.CardSelection,
    )
    route(
        "/projects/{p}/cards/{identity}",
        "GET",
        lambda req, p, identity: research.get_card(p, identity),
    )
    route(
        "/projects/{p}/cards/{identity}/citations/{index:int}",
        "GET",
        lambda req, p, identity, index: research.card_citation_content(
            p, identity, index
        ),
    )
    route(
        "/projects/{p}/cards/{identity}/runs/{r}",
        "GET",
        lambda req, p, identity, r: research.card_applicability(p, identity, r),
    )
    route(
        "/projects/{p}/analyses/proposals",
        "POST",
        lambda req, p, payload: research.analysis_propose(p, payload),
        c.Proposal,
    )
    route(
        "/projects/{p}/analyses/{identity}",
        "GET",
        lambda req, p, identity: research.analysis_status(p, identity),
    )
    route(
        "/projects/{p}/analyses/{identity}/note",
        "POST",
        lambda req, p, identity, **kw: research.save_analysis_note(p, identity, **kw),
        c.AnalysisSaveNote,
    )
    route(
        "/projects/{p}/threads/{t}/turns/{identity}/note",
        "POST",
        lambda req, p, t, identity, **kw: note_evidence.save_answer_note(
            p, t, identity, **kw
        ),
        c.AnswerSaveNote,
    )
    route(
        "/projects/{p}/cards/{identity}/chain",
        "POST",
        lambda req, p, identity, **kw: metric_chain.resolve_chain(p, identity, **kw),
        c.ChainResolve,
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
    route("/notes/{path:path}", "GET", lambda req, path: notes.read_note(path))
    route(
        "/notes/{path:path}",
        "PUT",
        lambda req, path, **kw: notes.write_note(path, **kw),
        c.NoteWrite,
    )
    route(
        "/note-changes",
        "POST",
        lambda req, **kw: ideas.propose_maintenance(name=kw.pop("path"), **kw),
        c.NoteProposal,
    )
    route(
        "/note-changes/{identity}", "GET", lambda req, identity: notes.change(identity)
    )
    route(
        "/note-changes/{identity}/apply",
        "POST",
        lambda req, identity: notes.apply(identity),
    )
    route(
        "/note-changes/{identity}/revert",
        "POST",
        lambda req, identity: notes.revert(identity),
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
    route(
        "/ideas/properties",
        "PATCH",
        lambda req, path, **kw: ideas.update_card(path, **kw),
        c.IdeaPatch,
    )

    def idea_proposal(req, p, path, **kw):
        if notes.read_note(path)["frontmatter"].get("project") != p:
            raise ValueError("Idea property proposals must target the owning project")
        return ideas.propose_update(path, **kw)

    route("/projects/{p}/ideas/proposals", "POST", idea_proposal, c.IdeaProposal)
    route(
        "/projects/{p}/note-changes",
        "GET",
        lambda req, p: ideas.proposals(p, req.query_params.get("status")),
    )
    route(
        "/note-changes/{identity}/reject",
        "POST",
        lambda req, identity: ideas.reject_proposal(identity),
    )
    route(
        "/projects/{p}/episodes/query",
        "POST",
        lambda req, p, **kw: episodes.list_episodes(p, **kw),
        c.EpisodeQuery,
    )
    route(
        "/projects/{p}/episodes/{identity}",
        "GET",
        lambda req, p, identity: episodes.get_episode(p, identity),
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
        "/ideas/status",
        "POST",
        lambda req, path, status, expected_hash: ideas.update_card(
            path, {"status": status}, expected_hash
        ),
        c.IdeaStatus,
    )
    route("/projects/{p}/maintenance", "GET", lambda req, p: maintenance.sessions(p))
    route(
        "/projects/{p}/maintenance",
        "POST",
        lambda req, p, **kw: maintenance.create_session(p, **kw),
        c.MaintenanceCreate,
    )
    route(
        "/projects/{p}/maintenance/contexts/compile",
        "POST",
        compile_maintenance_context,
        c.MaintenanceCompile,
    )
    route(
        "/projects/{p}/maintenance/{identity}",
        "GET",
        lambda req, p, identity: maintenance.get_session(p, identity),
    )
    route(
        "/projects/{p}/maintenance/{identity}",
        "PATCH",
        lambda req, p, identity, **kw: maintenance.update_session(p, identity, **kw),
        c.MaintenancePatch,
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
        async def send(message):
            try:
                await asyncio.wait_for(ws.send_json(message), 5)
            except RuntimeError:
                # Only swallow socket state races, not errors in the poller.
                if (
                    ws.client_state == WebSocketState.DISCONNECTED
                    or ws.application_state == WebSocketState.DISCONNECTED
                ):
                    raise WebSocketDisconnect() from None
                raise

        async def disconnected():
            # The hello is the only subscription input. Drain later frames without
            # interpreting them, so idle peer/server closes are observed promptly.
            while (await ws.receive())["type"] != "websocket.disconnect":
                pass

        await ws.accept()
        try:
            hello = await asyncio.wait_for(ws.receive_json(), 10)
            if not hmac.compare_digest(str(hello.get("token", "")), token):
                await ws.close(code=4403)
                return
            project = hello["project"]
            thread = hello.get("thread_id")
            after = int(hello.get("after", 0))
            tracking.project_info(project)

            async def poll():
                nonlocal after
                watermark = None
                workspace_revision = None
                while True:
                    if thread:
                        batch = await asyncio.to_thread(
                            research.events, project, thread, after, 500
                        )
                        for event in batch:
                            await send({"type": "thread.event", "event": event})
                            after = event["seq"]
                    with db(project) as conn:
                        current = dict(
                            conn.execute(
                                "SELECT run_id,revision FROM vis_data_revisions"
                            )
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
                    workspace = await asyncio.to_thread(subscriptions.state, project)
                    if workspace_revision != workspace["revision"]:
                        await send({"type": "workspace.changed", **workspace})
                        workspace_revision = workspace["revision"]
                    await asyncio.sleep(1)

            tasks = [asyncio.create_task(poll()), asyncio.create_task(disconnected())]
            try:
                done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    task.result()
            finally:
                # Shield the join from AnyIO's repeated scope cancellation (e.g.
                # TestClient close). Otherwise gather can replace that cancellation
                # with a child's bare CancelledError, escaping the owning scope.
                # Cancellation of the connected handler still propagates after join.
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
    app.state.vis_agents = manager
    app.add_middleware(
        Security,
        token=token,
        allowed_hosts=allowed_hosts or ["localhost", "127.0.0.1"],
        agent_manager=manager,
    )
    return app
