"""Explicit local SDK episode logging, independent of any training framework."""

from __future__ import annotations

import os


def log_episode(*, run=None, strict=False, **fields):
    """Record a bounded episode for the current Trackio run (or an explicit Run).

    This optional API is synchronous; scalar Run.log remains asynchronous. By
    default storage/validation failures warn, increment write_failures and return
    None rather than breaking training. strict=True propagates errors for callers
    that require acknowledgement. Disabled mode is a no-op. Remote/JSONL
    transports are not silently redirected into an unrelated local database.
    """
    from trackio.context_vars import current_run
    from trackio.utils import _emit_nonfatal_warning
    from visml.episodes import record_episode
    from visml.storage import data_root

    run = current_run.get() if run is None else run
    if run is None:
        raise ValueError("Initialize a run before logging an episode")
    if getattr(run, "disabled", False):
        return None
    try:
        if not run._is_local or run._storage_mode != "sqlite":
            raise NotImplementedError(
                "Episode SDK currently requires local SQLite storage"
            )
        if run._vis_finished:
            raise ValueError("Cannot log an episode after finishing the run")
        if run._vis_owner_pid != os.getpid():
            raise ValueError(
                "Do not inherit a Run across fork; initialize each producer"
            )
        if run._vis_data_dir != data_root().resolve():
            raise ValueError("Run belongs to a different data directory")
        return record_episode(run.project, run.id, **fields)
    except Exception as exc:
        if strict:
            raise
        run.write_failures += 1
        _emit_nonfatal_warning(
            f"Episode was not recorded: {exc}", RuntimeWarning, stacklevel=2
        )
        return None
