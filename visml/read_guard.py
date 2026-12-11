"""Bounded admission and cooperative cancellation for expensive read endpoints."""

from __future__ import annotations

import asyncio
import contextlib
import sqlite3
import threading
from collections.abc import Callable
from contextvars import ContextVar
from typing import TypeVar

from starlette.concurrency import run_in_threadpool

T = TypeVar("T")

_cancellation: ContextVar[threading.Event | None] = ContextVar(
    "visml_read_cancellation", default=None
)


class ReadCancelled(Exception):
    """Raised when the HTTP client disconnects before a read finishes."""


def current_cancel_event() -> threading.Event | None:
    return _cancellation.get()


def is_cancelled() -> bool:
    event = _cancellation.get()
    return event is not None and event.is_set()


def check_cancelled() -> None:
    event = _cancellation.get()
    if event is not None and event.is_set():
        raise ReadCancelled


def install_progress_handler(conn: sqlite3.Connection, *, steps: int = 4000) -> None:
    event = _cancellation.get()
    if event is not None:
        conn.set_progress_handler(event.is_set, steps)


def clear_progress_handler(conn: sqlite3.Connection) -> None:
    conn.set_progress_handler(None, 0)


async def run_cancellable(
    request,
    operation: Callable[[], T],
    slots: asyncio.Semaphore | None = None,
) -> T:
    """Run a sync read operation in a threadpool, cancelling promptly on client disconnect.

    When `slots` is provided, heavy reads are admitted through a bounded semaphore so they
    cannot starve lightweight navigation endpoints or saturate SQLite/GIL.
    """
    stopped = threading.Event()

    async def watch_disconnect() -> None:
        try:
            while True:
                message = await request.receive()
                if message.get("type") == "http.disconnect":
                    stopped.set()
                    return
        except Exception:
            stopped.set()

    def run_sync() -> T:
        token = _cancellation.set(stopped)
        try:
            check_cancelled()
            result = operation()
            check_cancelled()
            return result
        except sqlite3.OperationalError:
            check_cancelled()
            raise
        finally:
            _cancellation.reset(token)

    disconnect_task = asyncio.create_task(watch_disconnect())
    acquire_task: asyncio.Task[bool] | None = None
    acquired = False
    try:
        if slots is not None:
            acquire_task = asyncio.create_task(slots.acquire())
            await asyncio.wait(
                (disconnect_task, acquire_task),
                return_when=asyncio.FIRST_COMPLETED,
            )
            if acquire_task.done() and not acquire_task.cancelled():
                acquired = True
            if stopped.is_set():
                raise ReadCancelled
            if not acquired:
                await acquire_task
                acquired = True
                if stopped.is_set():
                    raise ReadCancelled
        return await run_in_threadpool(run_sync)
    finally:
        stopped.set()
        if acquire_task is not None and not acquired:
            acquire_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await acquire_task
            if acquire_task.done() and not acquire_task.cancelled():
                acquired = True
        if slots is not None and acquired:
            slots.release()
        disconnect_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await disconnect_task
