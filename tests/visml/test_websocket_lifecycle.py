"""Idle sockets must not keep event pollers (or the service lock) alive."""

import asyncio
import fcntl
import json
import os
import signal
import socket
import subprocess
import sys
import time

import anyio
import pytest
from starlette.websockets import WebSocket, WebSocketDisconnect, WebSocketState
from websockets.sync.client import connect

from visml import subscriptions
from visml.app import API, create_app


@pytest.mark.parametrize(
    "exit_mode", ["disconnect", "cancel", "send_error", "closed_runtime", "bug"]
)
def test_event_tasks_are_joined(experiment, monkeypatch, exit_mode):
    async def exercise():
        app = create_app(lock=False)
        endpoint = next(
            route.endpoint for route in app.routes if route.path == API + "/events"
        )
        incoming = asyncio.Queue()
        incoming.put_nowait({"type": "websocket.connect"})
        incoming.put_nowait(
            {
                "type": "websocket.receive",
                "text": json.dumps({"project": "test-project"}),
            }
        )
        ready = asyncio.Event()
        polled = []
        original = subscriptions.state

        def state(project):
            polled.append(project)
            return original(project)

        monkeypatch.setattr(subscriptions, "state", state)

        async def send(message):
            if message["type"] == "websocket.send":
                if exit_mode == "send_error":
                    raise WebSocketDisconnect(1006)
                if exit_mode == "closed_runtime":
                    ws.application_state = WebSocketState.DISCONNECTED
                    raise RuntimeError(
                        'Cannot call "send" once a close message has been sent.'
                    )
                if exit_mode == "bug":
                    raise RuntimeError("unexpected application bug")
                if json.loads(message["text"])["type"] == "workspace.changed":
                    ready.set()

        before = asyncio.all_tasks()
        ws = WebSocket(
            {"type": "websocket", "path": API + "/events"}, incoming.get, send
        )
        handler = asyncio.create_task(endpoint(ws))
        try:
            if exit_mode in ("send_error", "closed_runtime", "bug"):
                if exit_mode == "bug":
                    with pytest.raises(
                        RuntimeError, match="unexpected application bug"
                    ):
                        await asyncio.wait_for(handler, 2)
                else:
                    await asyncio.wait_for(handler, 2)
            else:
                await asyncio.wait_for(ready.wait(), 2)
                # Subsequent text and binary messages cannot change the subscription.
                incoming.put_nowait(
                    {
                        "type": "websocket.receive",
                        "text": '{"project":"other","thread_id":"other"}',
                    }
                )
                incoming.put_nowait({"type": "websocket.receive", "bytes": b"ignored"})
                await asyncio.sleep(1.1)
                assert len(polled) >= 2
                assert set(polled) == {"test-project"}
                if exit_mode == "cancel":
                    handler.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await handler
                else:
                    incoming.put_nowait({"type": "websocket.disconnect", "code": 1000})
                    await asyncio.wait_for(asyncio.shield(handler), 1)
                count = len(polled)
                await asyncio.sleep(1.1)
                assert len(polled) == count
            assert not (asyncio.all_tasks() - before)
        finally:
            handler.cancel()
            await asyncio.gather(handler, return_exceptions=True)

    asyncio.run(exercise())


def test_scope_cancel_during_idle_disconnect_join(experiment):
    """TestClient cancels its scope just after delivering the peer disconnect."""

    async def exercise():
        app = create_app(lock=False)
        endpoint = next(
            route.endpoint for route in app.routes if route.path == API + "/events"
        )
        incoming = asyncio.Queue()
        incoming.put_nowait({"type": "websocket.connect"})
        incoming.put_nowait(
            {
                "type": "websocket.receive",
                "text": json.dumps({"project": "test-project"}),
            }
        )
        metrics = asyncio.Event()

        async def send(message):
            if message["type"] == "websocket.send":
                assert json.loads(message["text"])["type"] == "metrics.changed"
                metrics.set()
                try:
                    # The client has its first metrics, but the send has not yet
                    # returned to the poller (workspace work has not completed).
                    await asyncio.Future()
                except asyncio.CancelledError:
                    # Peer close cancels the poller. Cancel TestClient's enclosing
                    # scope at precisely the ensuing child-join checkpoint.
                    scope.cancel()
                    raise

        ws = WebSocket(
            {"type": "websocket", "path": API + "/events"}, incoming.get, send
        )

        async def serve():
            nonlocal scope
            with anyio.CancelScope() as scope:
                await endpoint(ws)

        scope = None
        before = asyncio.all_tasks()
        handler = asyncio.create_task(serve())
        try:
            await metrics.wait()
            incoming.put_nowait({"type": "websocket.disconnect", "code": 1000})
            await handler
            assert scope.cancel_called
            assert not (asyncio.all_tasks() - before)
        finally:
            handler.cancel()
            await asyncio.gather(handler, return_exceptions=True)

    asyncio.run(exercise())


@pytest.mark.parametrize("peer_close", [False, True])
def test_real_idle_websocket_allows_graceful_shutdown(experiment, tmp_path, peer_close):
    # An inherited listening socket avoids port allocation races. No forced uvicorn
    # graceful-shutdown timeout: a leaked ASGI task must fail this regression.
    with socket.socket() as listener, (tmp_path / "server.log").open("w+") as log:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        port = listener.getsockname()[1]
        server = subprocess.Popen(
            [
                sys.executable,
                "-c",
                "import uvicorn; from visml.app import create_app; "
                f"uvicorn.run(create_app(), fd={listener.fileno()}, log_level='info')",
            ],
            pass_fds=(listener.fileno(),),
            stdout=log,
            stderr=log,
        )
        try:
            deadline = time.monotonic() + 15
            while True:
                try:
                    ws = connect(f"ws://127.0.0.1:{port}{API}/events", open_timeout=0.5)
                    break
                except (OSError, TimeoutError):
                    assert server.poll() is None, "server exited during startup"
                    if time.monotonic() >= deadline:
                        pytest.fail("server did not start")
            with ws:
                ws.send(json.dumps({"project": "test-project"}))
                assert json.loads(ws.recv(timeout=5))["type"] == "metrics.changed"
                assert json.loads(ws.recv(timeout=5))["type"] == "workspace.changed"
                if peer_close:
                    ws.close()
                server.terminate()
                try:
                    # Uvicorn versions may re-raise the signal after cleanup.
                    assert server.wait(timeout=10) in (0, -signal.SIGTERM)
                except subprocess.TimeoutExpired:
                    pytest.fail("idle websocket prevented graceful server shutdown")
            with open(
                os.path.join(os.environ["TRACKIO_DIR"], "service.lock"), "a"
            ) as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            log.seek(0)
            output = log.read()
            assert "Application shutdown complete" in output
            assert "Exception in ASGI application" not in output
        finally:
            if server.poll() is None:
                server.kill()
                server.wait(timeout=5)


def test_multiple_websockets_share_single_project_poller(experiment, monkeypatch):
    """Concurrent sockets for the same project share one MetricWatch + workspace poller."""

    async def exercise():
        app = create_app(lock=False)
        endpoint = next(
            route.endpoint for route in app.routes if route.path == API + "/events"
        )
        poll_count = 0
        original_state = subscriptions.state

        def counted_state(project):
            nonlocal poll_count
            poll_count += 1
            return original_state(project)

        monkeypatch.setattr(subscriptions, "state", counted_state)

        async def connect_client():
            incoming: asyncio.Queue = asyncio.Queue()
            incoming.put_nowait({"type": "websocket.connect"})
            incoming.put_nowait(
                {
                    "type": "websocket.receive",
                    "text": json.dumps({"project": "test-project"}),
                }
            )
            received: list[dict] = []
            ready = asyncio.Event()

            async def send(message):
                if message["type"] == "websocket.send":
                    payload = json.loads(message["text"])
                    received.append(payload)
                    if payload["type"] == "workspace.changed":
                        ready.set()

            ws = WebSocket(
                {"type": "websocket", "path": API + "/events"}, incoming.get, send
            )
            task = asyncio.create_task(endpoint(ws))
            return incoming, received, ready, task

        before = asyncio.all_tasks()
        in1, rec1, ready1, task1 = await connect_client()
        in2, rec2, ready2, task2 = await connect_client()
        in3, rec3, ready3, task3 = await connect_client()
        try:
            await asyncio.wait_for(
                asyncio.gather(ready1.wait(), ready2.wait(), ready3.wait()), 3
            )
            for rec in (rec1, rec2, rec3):
                types = [m["type"] for m in rec]
                assert types[:2] == ["metrics.changed", "workspace.changed"]

            # Over ~1.2s, 3 concurrent clients must trigger only ~1 shared poll tick (not 3x).
            start_polls = poll_count
            await asyncio.sleep(1.2)
            delta = poll_count - start_polls
            assert 1 <= delta <= 2, f"Expected single shared poller, saw {delta} polls"

            # Disconnect first two clients; third remains alive and channel stays active.
            in1.put_nowait({"type": "websocket.disconnect", "code": 1000})
            in2.put_nowait({"type": "websocket.disconnect", "code": 1000})
            await asyncio.wait_for(asyncio.gather(task1, task2), 2)

            mid_polls = poll_count
            await asyncio.sleep(1.1)
            assert poll_count > mid_polls

            # Disconnect last client; shared broker channel stops and leaks zero tasks.
            in3.put_nowait({"type": "websocket.disconnect", "code": 1000})
            await asyncio.wait_for(task3, 2)
            end_polls = poll_count
            await asyncio.sleep(1.1)
            assert poll_count == end_polls
            assert not (asyncio.all_tasks() - before)
        finally:
            for task in (task1, task2, task3):
                task.cancel()
            await asyncio.gather(task1, task2, task3, return_exceptions=True)

    asyncio.run(exercise())


def test_producer_error_evicts_channel_so_new_subscriber_recovers(
    experiment, monkeypatch
):
    """When _metrics_producer fails, the dying channel is evicted immediately so
    a new subscriber never binds to a zombie channel and keeps receiving live updates."""
    import sqlite3

    import trackio

    async def exercise():
        app = create_app(lock=False)
        endpoint = next(
            route.endpoint for route in app.routes if route.path == API + "/events"
        )
        orig_poll = subscriptions.MetricWatch.poll
        poll_calls = 0
        first_delivered = asyncio.Event()
        fail_triggered = asyncio.Event()

        def flaky_poll(self):
            nonlocal poll_calls
            poll_calls += 1
            if poll_calls == 2:
                fail_triggered.set()
                raise sqlite3.OperationalError("simulated transient lock")
            return orig_poll(self)

        monkeypatch.setattr(subscriptions.MetricWatch, "poll", flaky_poll)

        q1: asyncio.Queue = asyncio.Queue()
        q2: asyncio.Queue = asyncio.Queue()
        for q in (q1, q2):
            q.put_nowait({"type": "websocket.connect"})
            q.put_nowait(
                {
                    "type": "websocket.receive",
                    "text": json.dumps({"project": "test-project"}),
                }
            )

        release_c1 = asyncio.Event()

        async def send1(message):
            if message["type"] == "websocket.send":
                first_delivered.set()
                await release_c1.wait()

        rec2: list[dict] = []
        c2_saw_new_run = asyncio.Event()

        async def send2(message):
            if message["type"] == "websocket.send":
                payload = json.loads(message["text"])
                rec2.append(payload)
                if payload[
                    "type"
                ] == "metrics.changed" and "recovered-run" in payload.get(
                    "revisions", {}
                ):
                    c2_saw_new_run.set()

        before = asyncio.all_tasks()
        ws1 = WebSocket({"type": "websocket", "path": API + "/events"}, q1.get, send1)
        ws2 = WebSocket({"type": "websocket", "path": API + "/events"}, q2.get, send2)
        t1 = asyncio.create_task(endpoint(ws1))
        t2 = None
        try:
            await asyncio.wait_for(first_delivered.wait(), 3)
            await asyncio.wait_for(fail_triggered.wait(), 3)
            await asyncio.sleep(0.05)

            # Client 2 connects while Client 1 is still stuck; it must get a fresh channel.
            t2 = asyncio.create_task(endpoint(ws2))
            release_c1.set()
            with pytest.raises(sqlite3.OperationalError, match="transient lock"):
                await asyncio.wait_for(t1, 3)

            # Write a new run; Client 2's fresh channel must deliver metrics.changed.
            with trackio.init(
                project="test-project",
                id="recovered-run",
                name="recovered-run",
                auto_log_cpu=False,
                auto_log_gpu=False,
                settings=trackio.Settings(disable_git=True),
            ) as run:
                run.log({"loss": 0.42}, step=0)

            await asyncio.wait_for(c2_saw_new_run.wait(), 3)
            q2.put_nowait({"type": "websocket.disconnect", "code": 1000})
            await asyncio.wait_for(t2, 3)
            assert not (asyncio.all_tasks() - before)
        finally:
            release_c1.set()
            for task in (t1, t2):
                if task is not None:
                    task.cancel()
            await asyncio.gather(
                *(task for task in (t1, t2) if task is not None),
                return_exceptions=True,
            )

    asyncio.run(exercise())


def test_workspace_producer_unexpected_error_fails_and_evicts_channel(
    experiment, monkeypatch
):
    """Unexpected bugs in _workspace_producer must fail/evict rather than dying silently."""

    async def exercise():
        app = create_app(lock=False)
        endpoint = next(
            route.endpoint for route in app.routes if route.path == API + "/events"
        )

        def boom(*_args, **_kwargs):
            raise RuntimeError("unexpected workspace bug")

        monkeypatch.setattr(subscriptions, "resilient_state", boom)

        q: asyncio.Queue = asyncio.Queue()
        q.put_nowait({"type": "websocket.connect"})
        q.put_nowait(
            {
                "type": "websocket.receive",
                "text": json.dumps({"project": "test-project"}),
            }
        )

        async def send(_message):
            pass

        before = asyncio.all_tasks()
        ws = WebSocket({"type": "websocket", "path": API + "/events"}, q.get, send)
        task = asyncio.create_task(endpoint(ws))
        try:
            with pytest.raises(RuntimeError, match="unexpected workspace bug"):
                await asyncio.wait_for(task, 3)
            assert not (asyncio.all_tasks() - before)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    asyncio.run(exercise())
