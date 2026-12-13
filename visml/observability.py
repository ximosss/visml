"""Explicit local SDK episode logging, independent of any training framework."""

from __future__ import annotations

import os
import threading
from collections import deque
from concurrent.futures import Future, ThreadPoolExecutor


def log_episode(*, run=None, strict=False, **fields):
    """Record a bounded episode for the current Trackio run (or an explicit Run).

    This optional API is synchronous; scalar Run.log remains asynchronous. By
    default storage/validation failures warn, increment write_failures and return
    None rather than breaking training. strict=True propagates errors for callers
    that require acknowledgement. Disabled mode is a no-op. Remote/JSONL
    transports are not silently redirected into an unrelated local database.
    """
    result = log_episodes([fields], run=run, strict=strict)
    return result[0] if result else None


def log_episodes(records, *, run=None, strict=False):
    """Synchronously acknowledge one atomic batch (up to 256 episodes / 16 MiB).

    Pass an iterable of log_episode field mappings. Failure policy and run
    lifecycle checks are identical to log_episode. Retry with the same identities.
    """
    from trackio.utils import _emit_nonfatal_warning
    from visml.episodes import record_episodes

    run = _active_run(run)
    if getattr(run, "disabled", False):
        return None
    try:
        _check_run(run)
        return record_episodes(
            run.project,
            run.id,
            records,
            writer_token=getattr(run, "_vis_writer_token", "") or "",
        )
    except Exception as exc:
        if strict:
            raise
        run.write_failures += 1
        _emit_nonfatal_warning(
            f"Episode was not recorded: {exc}", RuntimeWarning, stacklevel=2
        )
        return None


def _active_run(run):
    from trackio.context_vars import current_run

    run = current_run.get() if run is None else run
    if run is None:
        raise ValueError("Initialize a run before logging an episode")
    return run


def _check_run(run):
    from visml.storage import data_root

    if not run._is_local or run._storage_mode != "sqlite":
        raise NotImplementedError("Episode SDK currently requires local SQLite storage")
    if run._vis_finished:
        raise ValueError("Cannot log an episode after finishing the run")
    if run._vis_owner_pid != os.getpid():
        raise ValueError("Do not inherit a Run across fork; initialize each producer")
    if run._vis_data_dir != data_root().resolve():
        raise ValueError("Run belongs to a different data directory")


class EpisodeWriter:
    """Bounded FIFO for a local actor with durable local disk spooling. Close before run.finish().

    submit validates, freezes, and (when durable=True) atomically spools one microbatch to
    `<data_root>/inbox/episodes/` before queueing the background SQLite commit. Its Future
    acknowledges committed IDs; spool files are unlinked only after SQLite commit so SIGKILL
    or OOM never drops accepted batches. At capacity, the next submit waits for the oldest
    write. flush and close drain all accepted work and surface failures, even for ignored Futures.
    """

    def __init__(self, *, run=None, max_pending=4, durable=True, fsync=False):
        if type(max_pending) is not int or not 1 <= max_pending <= 32:
            raise ValueError("max_pending must be 1..32")
        self._run = _active_run(run)
        self._pid = os.getpid()
        self._limit = max_pending
        self._durable = bool(durable)
        self._fsync = bool(fsync)
        self._pending: deque[Future[list[str]]] = deque()
        self._lock = threading.Lock()
        self._pool = ThreadPoolExecutor(
            max_workers=1, thread_name_prefix="visml-episodes"
        )
        self._closed = False

    def _check_owner(self):
        if self._pid != os.getpid():
            raise ValueError("Initialize an EpisodeWriter per producer process")

    def submit(self, records) -> Future[list[str]]:
        from visml.episodes import prepare_episodes, write_episode_spool

        self._check_owner()
        with self._lock:
            if self._closed:
                raise ValueError("EpisodeWriter is closed")
            if getattr(self._run, "disabled", False):
                done: Future[list[str]] = Future()
                done.set_result([])
                return done
            _check_run(self._run)
            while self._pending and (
                len(self._pending) >= self._limit or self._pending[0].done()
            ):
                self._pending.popleft().result()
            batch = prepare_episodes(self._run.id, records, summaries_only=True)
            spool_path = (
                write_episode_spool(
                    self._run.project,
                    self._run.id,
                    batch,
                    writer_token=getattr(self._run, "_vis_writer_token", "") or "",
                    data_dir=self._run._vis_data_dir,
                    fsync=self._fsync,
                )
                if self._durable and batch
                else None
            )
            future = self._pool.submit(self._write, batch, spool_path)
            self._pending.append(future)
            return future

    def _write(self, batch, spool_path=None):
        from visml.episodes import (
            Conflict,
            commit_episodes,
            quarantine_episode_spool,
            remove_episode_spool,
        )
        from visml.storage import StaleWrite

        run = self._run
        try:
            _check_run(run)
            result = commit_episodes(
                run.project,
                run.id,
                batch,
                writer_token=getattr(run, "_vis_writer_token", "") or "",
            )
            remove_episode_spool(spool_path)
            return [item["id"] for item in result]
        except (Conflict, StaleWrite):
            quarantine_episode_spool(spool_path)
            run.write_failures += 1
            raise
        except Exception:
            run.write_failures += 1
            raise

    def flush(self):
        self._check_owner()
        with self._lock:
            pending = list(self._pending)
            self._pending.clear()
        failures = []
        for future in pending:
            try:
                future.result()
            except Exception as exc:
                failures.append(exc)
        if failures:
            raise failures[0]

    def close(self):
        self._check_owner()
        with self._lock:
            self._closed = True
        self._pool.shutdown(wait=True)
        self.flush()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


def replay_episode_spool(data_dir=None):
    """Idempotently replay any durable episode microbatches left on disk after a crash."""
    from visml.episodes import replay_episode_spool as _replay

    return _replay(data_dir=data_dir)
