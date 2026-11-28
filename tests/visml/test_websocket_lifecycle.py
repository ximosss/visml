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
        app = create_app(token="secret", lock=False)
        endpoint = next(
            route.endpoint for route in app.routes if route.path == API + "/events"
        )
        incoming = asyncio.Queue()
        incoming.put_nowait({"type": "websocket.connect"})
        incoming.put_nowait(
            {
                "type": "websocket.receive",
                "text": json.dumps({"token": "secret", "project": "test-project"}),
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
        app = create_app(token="secret", lock=False)
        endpoint = next(
            route.endpoint for route in app.routes if route.path == API + "/events"
        )
        incoming = asyncio.Queue()
        incoming.put_nowait({"type": "websocket.connect"})
        incoming.put_nowait(
            {
                "type": "websocket.receive",
                "text": json.dumps({"token": "secret", "project": "test-project"}),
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
                f"uvicorn.run(create_app(token='secret'), fd={listener.fileno()}, log_level='info')",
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
                ws.send(json.dumps({"token": "secret", "project": "test-project"}))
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
