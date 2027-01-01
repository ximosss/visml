"""WebSocket pub-sub event hub multiplexing project updates across browser tabs."""

from __future__ import annotations

import asyncio
import sqlite3
import time
from collections.abc import Callable

import anyio
from starlette.websockets import WebSocketDisconnect, WebSocketState

from visml import indexing, subscriptions, tracking


class Subscriber:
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


class ProjectChannel:
    """Single shared MetricWatch + workspace poller fanning out to all project sockets."""

    def __init__(
        self,
        project: str,
        on_dead: Callable[[ProjectChannel], None],
    ) -> None:
        self.project = project
        self._on_dead = on_dead
        self.subscribers: set[Subscriber] = set()
        self.latest_metrics: dict[str, object] | None = None
        self.latest_workspace: dict[str, object] | None = None
        self.latest_indexing: dict[str, object] | None = None
        self.initial_metrics_sent = asyncio.Event()
        self.failed: BaseException | None = None
        self.tasks: list[asyncio.Task[None]] = []
        self._metrics_burst_until = 0.0

    def start(self) -> None:
        self.tasks = [
            asyncio.create_task(self._metrics_producer()),
            asyncio.create_task(self._workspace_producer()),
            asyncio.create_task(self._indexing_producer()),
        ]

    def add(self, sub: Subscriber) -> None:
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

    def remove(self, sub: Subscriber) -> bool:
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
                    if self.initial_metrics_sent.is_set():
                        self._metrics_burst_until = time.monotonic() + 5.0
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
                poll_delay = (
                    2.0 if time.monotonic() < self._metrics_burst_until else 1.0
                )
                await asyncio.sleep(poll_delay)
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


class ProjectEventHub:
    """Per-app singleton pub-sub broker eliminating O(N_ws) duplicate project polling."""

    def __init__(self) -> None:
        self._channels: dict[str, ProjectChannel] = {}

    def _evict(self, channel: ProjectChannel) -> None:
        if self._channels.get(channel.project) is channel:
            self._channels.pop(channel.project, None)

    def subscribe(self, project: str) -> tuple[ProjectChannel, Subscriber]:
        channel = self._channels.get(project)
        if channel is None or channel.failed is not None:
            channel = ProjectChannel(project, self._evict)
            self._channels[project] = channel
            channel.start()
        sub = Subscriber()
        channel.add(sub)
        return channel, sub

    async def unsubscribe(self, channel: ProjectChannel, sub: Subscriber) -> None:
        if channel.remove(sub):
            self._evict(channel)
            await channel.stop()

    async def close_all(self) -> None:
        channels = list(self._channels.values())
        self._channels.clear()
        for channel in channels:
            await channel.stop()


def make_websocket_endpoint(event_hub: ProjectEventHub):
    """Build the Starlette WebSocket endpoint bound to ``event_hub``."""

    async def websocket(ws):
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

            channel: ProjectChannel | None = None
            sub: Subscriber | None = None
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

    return websocket
