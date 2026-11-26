"""Server-owned ACP turns. Browser connections do not own agent lifetime."""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import secrets
import signal
import sys
import time
from pathlib import Path

from visml import research, tracking
from visml.notes import Conflict
from visml.storage import db, dumps, emit, uid

ACTIVE = ("queued", "starting", "running", "waiting_permission", "cancelling")


class AgentManager:
    def __init__(
        self, profiles=None, max_active=2, permission_timeout=60, turn_timeout=600
    ):
        self.profiles = profiles or {}
        self.semaphore = asyncio.Semaphore(max_active)
        self.permission_timeout = permission_timeout
        self.turn_timeout = turn_timeout
        self.tasks = {}
        self.connections = {}
        self.waiters = {}
        self.cancelled = set()
        self.api_tokens = {}

    def permits(self, token, path, method):
        grant = self.api_tokens.get(token)
        if not grant or grant["expires"] < time.time():
            return False
        prefix = "/api/vis/v1/projects/" + grant["project"]
        if method in ("GET", "HEAD"):
            return (
                path.startswith(prefix + "/")
                or path in (prefix, "/api/vis/v1/notes", "/api/vis/v1/health")
                or path.startswith("/api/vis/v1/notes/")
            )
        return method == "POST" and path in (
            "/api/vis/v1/resolve",
            "/api/vis/v1/note-changes",
            prefix + "/metrics/query",
            prefix + "/runs/query",
            prefix + "/cards/proposals",
            prefix + "/analyses/proposals",
        )

    async def recover(self):
        for p in tracking.projects():
            with db(p["id"]) as conn:
                for turn in conn.execute(
                    "SELECT * FROM vis_turns WHERE status IN ('queued','starting','running','waiting_permission','cancelling')"
                ).fetchall():
                    conn.execute(
                        "UPDATE vis_turns SET status='interrupted',finished_at=? WHERE id=?",
                        (time.time(), turn["id"]),
                    )
                    conn.execute(
                        "UPDATE vis_permissions SET status='denied' WHERE turn_id=? AND status IN ('pending','decided')",
                        (turn["id"],),
                    )
                    emit(
                        conn,
                        turn["thread_id"],
                        "turn.interrupted",
                        {
                            "reason": "Service stopped; stored events preserved; external session is not assumed recoverable"
                        },
                        turn["id"],
                    )

    async def start(self, project, thread_id, snapshot_id, request_key):
        frozen = research.snapshot(project, snapshot_id)
        snap = frozen["payload"]
        if snap.get("render_version") != 2 or not snap.get("prompt"):
            raise Conflict(
                "This snapshot predates exact prompt rendering; compile a new preview"
            )
        profile = self.profiles.get(snap["agent"])
        if not profile:
            raise ValueError("Agent is disabled or profile not configured")
        if len(request_key) > 200 or not request_key:
            raise ValueError("Require a client idempotency key")
        if not snap["project"].get("repo"):
            raise ValueError(
                "Configure the project code repository before starting an agent"
            )
        if tracking.project_info(project) != snap["project"]:
            raise Conflict(
                "Project metadata changed after preview; compile a new context"
            )
        page = research.get_page(project, snap["page_id"])
        if page["thread_id"] != thread_id:
            raise ValueError("Snapshot belongs to another thread")
        if page["status"] != "open" or page["revision"] != snap["page_revision"]:
            raise Conflict("Page changed after preview; compile context again")
        with db(project) as conn:
            conn.execute("BEGIN IMMEDIATE")
            old = conn.execute(
                "SELECT * FROM vis_turns WHERE thread_id=? AND request_key=?",
                (thread_id, request_key),
            ).fetchone()
            if old:
                if old["snapshot_id"] != snapshot_id:
                    raise Conflict("Idempotency key was used with different context")
                return dict(old)
            if conn.execute(
                "SELECT 1 FROM vis_turns WHERE thread_id=? AND status IN ('queued','starting','running','waiting_permission','cancelling')",
                (thread_id,),
            ).fetchone():
                raise Conflict("A turn is already active in this thread")
            identity = uid("turn")
            conn.execute(
                "INSERT INTO vis_turns VALUES(?,?,?,?,?,?,?,NULL)",
                (
                    identity,
                    thread_id,
                    request_key,
                    snapshot_id,
                    "queued",
                    snap["agent"],
                    time.time(),
                ),
            )
            emit(
                conn,
                thread_id,
                "user.message",
                {
                    "text": snap["message"],
                    "snapshot_id": snapshot_id,
                    "snapshot_hash": frozen["hash"],
                    "prompt_hash": snap["prompt_hash"],
                    "context_changes": snap.get("changes", {}),
                },
                identity,
            )
        task = asyncio.create_task(
            self._run(project, thread_id, identity, snap, profile)
        )
        self.tasks[identity] = task
        task.add_done_callback(lambda _t: self.tasks.pop(identity, None))
        return {
            "id": identity,
            "thread_id": thread_id,
            "status": "queued",
            "snapshot_id": snapshot_id,
        }

    def event(self, project, thread, turn, kind, payload):
        # Synchronous short SQLite transactions: run in worker thread from ACP callbacks.
        with db(project) as conn:
            emit(conn, thread, kind, payload, turn)

    def state(self, project, identity, status):
        with db(project) as conn:
            conn.execute(
                "UPDATE vis_turns SET status=?,finished_at=? WHERE id=?",
                (status, time.time() if status not in ACTIVE else None, identity),
            )

    async def _run(self, project, thread, identity, snapshot, profile):
        terminal = "failed"
        api_token = None
        process = None
        drain_task = None
        try:
            async with self.semaphore:
                if identity in self.cancelled:
                    raise asyncio.CancelledError
                from acp import PROTOCOL_VERSION, Client, connect_to_agent
                from acp.schema import ClientCapabilities, TextContentBlock

                manager = self
                update_lock = asyncio.Lock()

                class Bridge(Client):
                    async def session_update(self, session_id, update, **kwargs):
                        value = update.model_dump(
                            mode="json", by_alias=True, exclude_none=True
                        )
                        kind = value.get("sessionUpdate", "unknown")
                        # Store bounded structured tool/chunk events, never parse tool output into authoritative cards.
                        if len(dumps(value).encode()) > 256000:
                            value = {
                                "sessionUpdate": kind,
                                "truncated": True,
                                "notice": "ACP update exceeds 256 KB",
                            }
                        # ACP dispatches notifications concurrently. Serialize before offloading DB writes,
                        # otherwise thread-pool scheduling reorders text chunks despite monotonic SQL seq.
                        async with update_lock:
                            await asyncio.to_thread(
                                manager.event,
                                project,
                                thread,
                                identity,
                                "acp." + kind,
                                value,
                            )

                    async def request_permission(
                        self, session_id, tool_call, options, **kwargs
                    ):
                        return await manager._permission(
                            project, thread, identity, tool_call, options
                        )

                cwd = Path(snapshot["project"].get("repo") or "").expanduser().resolve()
                if not cwd.is_dir():
                    raise ValueError("Project repository directory does not exist")
                allowed = profile.get("allowed_roots") or []
                if not allowed or not any(
                    cwd.is_relative_to(Path(p).expanduser().resolve()) for p in allowed
                ):
                    raise ValueError(
                        "Project cwd is not in the agent profile allowed_roots"
                    )
                argv = profile["argv"]
                if (
                    not isinstance(argv, list)
                    or not argv
                    or not all(isinstance(a, str) for a in argv)
                ):
                    raise ValueError("Invalid administrator agent argv")
                # No shell; no service authentication token inherited by the model's process.
                env = {
                    k: v
                    for k, v in os.environ.items()
                    if k
                    in (
                        "PATH",
                        "HOME",
                        "USER",
                        "LANG",
                        "TMPDIR",
                        "HTTP_PROXY",
                        "HTTPS_PROXY",
                        "ALL_PROXY",
                        "NO_PROXY",
                        "http_proxy",
                        "https_proxy",
                        "all_proxy",
                        "no_proxy",
                    )
                    or k.startswith(("CODEX_", "OPENAI_"))
                }
                api_token = secrets.token_urlsafe(32)
                self.api_tokens[api_token] = {
                    "project": project,
                    "turn_id": identity,
                    "expires": time.time() + self.turn_timeout + 30,
                }
                from visml.storage import data_root

                env.update(
                    {
                        "INITIAL_AGENT_MODE": "read-only",
                        "VISML_TOKEN": api_token,
                        "VISML_URL": os.environ.get(
                            "VISML_URL", "http://127.0.0.1:7861"
                        ),
                        "TRACKIO_DIR": str(data_root()),
                        "PATH": str(Path(sys.executable).parent)
                        + os.pathsep
                        + env.get("PATH", ""),
                    }
                )
                self.state(project, identity, "starting")
                process = await asyncio.create_subprocess_exec(
                    *argv,
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                    cwd=cwd,
                    env=env,
                    start_new_session=True,
                    limit=2**20,
                )
                stderr = bytearray()

                assert process.stderr is not None  # Requested PIPE above.
                stderr_reader = process.stderr

                async def drain():
                    while chunk := await stderr_reader.read(4096):
                        stderr.extend(chunk)
                        if len(stderr) > 8192:
                            del stderr[:-8192]

                drain_task = asyncio.create_task(drain())
                # Optional Client methods aren't advertised in ClientCapabilities().
                bridge = Bridge()  # type: ignore[abstract]
                async with connect_to_agent(
                    bridge, process.stdin, process.stdout
                ) as conn:
                    async with asyncio.timeout(self.turn_timeout):
                        initialized = await asyncio.wait_for(
                            conn.initialize(
                                protocol_version=PROTOCOL_VERSION,
                                client_capabilities=ClientCapabilities(),
                            ),
                            30,
                        )
                        if initialized.protocol_version != PROTOCOL_VERSION:
                            raise ValueError(
                                f"Unsupported negotiated ACP protocol: {initialized.protocol_version}"
                            )
                        session = await asyncio.wait_for(
                            conn.new_session(cwd=str(cwd), mcp_servers=[]), 30
                        )
                        modes = session.modes
                        if not modes or not any(
                            m.id == "read-only" for m in modes.available_modes
                        ):
                            raise ValueError(
                                "Agent did not advertise a read-only mode; refusing an interpretation session"
                            )
                        await conn.set_session_mode(
                            session_id=session.session_id, mode_id="read-only"
                        )
                        self.connections[identity] = (conn, session.session_id)
                        await asyncio.to_thread(
                            self.event,
                            project,
                            thread,
                            identity,
                            "session.started",
                            {
                                "agent": snapshot["agent"],
                                "initialize": initialized.model_dump(
                                    mode="json", by_alias=True, exclude_none=True
                                ),
                                "session_id": session.session_id,
                                "mode": "read-only",
                                "continuation": "new_session_with_bounded_transcript",
                            },
                        )
                        # Never re-read history/data or add hidden Vis-ML text after preview.
                        # CLI-owned system instructions are outside Vis-ML's preview boundary.
                        text = snapshot["prompt"]
                        self.state(project, identity, "running")
                        response = await conn.prompt(
                            session_id=session.session_id,
                            prompt=[TextContentBlock(type="text", text=text)],
                        )
                        terminal = (
                            "cancelled" if identity in self.cancelled else "completed"
                        )
                        async with update_lock:
                            await asyncio.to_thread(
                                self.event,
                                project,
                                thread,
                                identity,
                                "turn.result",
                                response.model_dump(mode="json", exclude_none=True),
                            )
        except asyncio.CancelledError:
            terminal = "cancelled"
        except Exception as exc:
            await asyncio.to_thread(
                self.event,
                project,
                thread,
                identity,
                "turn.error",
                {"type": type(exc).__name__, "message": str(exc)[:4000]},
            )
        finally:
            self.connections.pop(identity, None)
            if api_token:
                self.api_tokens.pop(api_token, None)
            for pid, (turn_id, future) in list(self.waiters.items()):
                if turn_id == identity and not future.done():
                    future.set_result(None)
            if process and process.returncode is None:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGTERM)
                try:
                    await asyncio.wait_for(process.wait(), 3)
                except asyncio.TimeoutError:
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(process.pid, signal.SIGKILL)
                    await process.wait()
            # Kill descendants left behind after an adapter exited as well.
            if process:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGTERM)
            if drain_task:
                drain_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await drain_task
            self.state(project, identity, terminal)
            with db(project) as conn:
                conn.execute(
                    "UPDATE vis_permissions SET status='denied' WHERE turn_id=? AND status IN ('pending','decided')",
                    (identity,),
                )
                emit(conn, thread, "turn." + terminal, {}, identity)
            self.cancelled.discard(identity)

    async def _permission(self, project, thread, turn, tool, options):
        from acp.schema import AllowedOutcome, DeniedOutcome, RequestPermissionResponse

        identity = uid("permission")
        payload = {
            "tool_call": tool.model_dump(mode="json", by_alias=True, exclude_none=True),
            "options": [
                o.model_dump(mode="json", by_alias=True, exclude_none=True)
                for o in options
            ],
        }
        future = asyncio.get_running_loop().create_future()
        self.waiters[identity] = (turn, future)
        with db(project) as conn:
            conn.execute(
                "INSERT INTO vis_permissions VALUES(?,?,?,?,?,?)",
                (
                    identity,
                    turn,
                    dumps(payload),
                    "pending",
                    None,
                    time.time() + self.permission_timeout,
                ),
            )
            emit(
                conn,
                thread,
                "permission.requested",
                {
                    "id": identity,
                    **payload,
                    "expires_at": time.time() + self.permission_timeout,
                },
                turn,
            )
        self.state(project, turn, "waiting_permission")
        try:
            option = await asyncio.wait_for(future, self.permission_timeout)
        except asyncio.TimeoutError:
            option = None
        finally:
            self.waiters.pop(identity, None)
        selected = option is not None and turn not in self.cancelled
        allowed = selected and any(
            o.option_id == option and o.kind.startswith("allow") for o in options
        )
        with db(project) as conn:
            conn.execute(
                "UPDATE vis_permissions SET status=?,decision=? WHERE id=? AND status IN ('pending','decided')",
                ("allowed" if allowed else "denied", option, identity),
            )
            emit(
                conn,
                thread,
                "permission.resolved",
                {"id": identity, "option_id": option, "allowed": allowed},
                turn,
            )
        self.state(project, turn, "running")
        return RequestPermissionResponse(
            outcome=AllowedOutcome(outcome="selected", option_id=option)
            if selected
            else DeniedOutcome(outcome="cancelled")
        )

    def decide(self, project, identity, option_id):
        with db(project) as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT * FROM vis_permissions WHERE id=?", (identity,)
            ).fetchone()
            if not row:
                raise FileNotFoundError("Permission not found")
            waiter = self.waiters.get(identity)
            if (
                row["status"] != "pending"
                or row["expires_at"] <= time.time()
                or not waiter
                or waiter[0] in self.cancelled
            ):
                raise Conflict("Permission expired or no longer active")
            options = json.loads(row["payload"])["options"]
            if option_id is not None and not any(
                o["optionId"] == option_id for o in options
            ):
                raise ValueError("Unknown permission option")
            conn.execute(
                "UPDATE vis_permissions SET status='decided',decision=? WHERE id=?",
                (option_id, identity),
            )
        if not waiter[1].done():
            waiter[1].set_result(option_id)
        return {"id": identity, "decision": option_id}

    async def cancel(self, project, identity):
        with db(project) as conn:
            row = conn.execute(
                "SELECT * FROM vis_turns WHERE id=?", (identity,)
            ).fetchone()
            if not row:
                raise FileNotFoundError("Turn not found")
        if row["status"] not in ACTIVE:
            return {"id": identity, "status": row["status"]}
        self.cancelled.add(identity)
        self.state(project, identity, "cancelling")
        for turn, future in list(self.waiters.values()):
            if turn == identity and not future.done():
                future.set_result(None)
        connection = self.connections.get(identity)
        if connection:
            with contextlib.suppress(Exception):
                await asyncio.wait_for(
                    connection[0].cancel(session_id=connection[1]), 2
                )
        task = self.tasks.get(identity)
        if task:
            try:
                await asyncio.wait_for(asyncio.shield(task), 3)
            except asyncio.TimeoutError:
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task
        return {"id": identity, "status": "cancelled"}

    async def close(self):
        for identity, task in list(self.tasks.items()):
            self.cancelled.add(identity)
            task.cancel()
        if self.tasks:
            await asyncio.gather(*list(self.tasks.values()), return_exceptions=True)
