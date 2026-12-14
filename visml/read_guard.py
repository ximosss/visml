"""Bounded admission and cooperative cancellation for expensive read endpoints."""

from __future__ import annotations

import asyncio
import contextlib
import sqlite3
import subprocess
import threading
import time
from collections.abc import Callable, Hashable, Iterator
from contextvars import ContextVar
from typing import TypeVar

from starlette.concurrency import run_in_threadpool

T = TypeVar("T")

_cancellation: ContextVar[threading.Event | None] = ContextVar(
    "visml_read_cancellation", default=None
)
_foreground_reads_lock = threading.Lock()
_foreground_reads = 0


@contextlib.contextmanager
def track_foreground_read() -> Iterator[None]:
    """Mark an interactive foreground read active so background workers yield."""
    global _foreground_reads
    with _foreground_reads_lock:
        _foreground_reads += 1
    try:
        yield
    finally:
        with _foreground_reads_lock:
            _foreground_reads = max(0, _foreground_reads - 1)


def has_active_foreground_reads() -> bool:
    """Return True if any foreground interactive read or heavy scan is active."""
    with _foreground_reads_lock:
        return _foreground_reads > 0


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


class KeyedGate:
    """Per-key singleflight serialization with cooperative waiter cancellation.

    Only one caller executes the critical section for a given key at a time;
    concurrent callers wait in 50ms slices and raise ``ReadCancelled`` promptly
    if their HTTP client disconnects. When the leader finishes (or cancels),
    waiting callers wake up and re-check their cache before electing a new
    leader if still needed.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._inflight: dict[Hashable, threading.Event] = {}

    @contextlib.contextmanager
    def acquire(self, key: Hashable) -> Iterator[bool]:
        """Acquire exclusive leadership for ``key``.

        Yields ``waited`` (True if this caller waited behind an earlier leader,
        meaning it should re-check caches before recomputing).
        """
        waited = False
        while True:
            check_cancelled()
            with self._lock:
                event = self._inflight.get(key)
                if event is None:
                    self._inflight[key] = threading.Event()
                    break
            waited = True
            while not event.wait(0.05):
                check_cancelled()
        try:
            yield waited
        finally:
            with self._lock:
                done = self._inflight.pop(key, None)
            if done is not None:
                done.set()


class Bulkhead:
    """Bounded concurrency bulkhead with cooperative cancellation while queued."""

    def __init__(self, limit: int) -> None:
        if limit < 1:
            raise ValueError("Bulkhead limit must be >= 1")
        self.limit = limit
        self._sem = threading.BoundedSemaphore(limit)

    @contextlib.contextmanager
    def acquire(self) -> Iterator[None]:
        while not self._sem.acquire(timeout=0.05):
            check_cancelled()
        try:
            check_cancelled()
            with track_foreground_read():
                yield
        finally:
            self._sem.release()


# Shared runtime bulkheads isolating heavy cold scans and media transcoding
# from lightweight interactive reads and preventing CPU/memory saturation.
HEAVY_SCAN_BULKHEAD = Bulkhead(2)
MEDIA_TRANSCODE_BULKHEAD = Bulkhead(2)


def run_cancellable_subprocess(
    args: list[str],
    *,
    timeout: float,
    poll_interval: float = 0.05,
) -> int:
    """Run an external helper (e.g. ffmpeg) and kill it promptly on disconnect or timeout."""
    check_cancelled()
    proc = subprocess.Popen(
        args,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    deadline = time.monotonic() + timeout
    try:
        while True:
            rc = proc.poll()
            if rc is not None:
                return rc
            if is_cancelled():
                proc.kill()
                proc.wait()
                raise ReadCancelled
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                proc.kill()
                proc.wait()
                raise subprocess.TimeoutExpired(args, timeout)
            try:
                return proc.wait(timeout=min(poll_interval, remaining))
            except subprocess.TimeoutExpired:
                continue
    except BaseException:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        raise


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
            with track_foreground_read():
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
