"""Small SDK additions; failures warn and never make training depend on HTTP."""

from __future__ import annotations

import inspect
import os
import shlex
import socket
import subprocess
import sys
import time
from pathlib import Path

from visml.admission import (
    RunMoveError,
    check_reserved_identity,
    check_run_not_redirected,
)
from visml.committed_summary import sync_committed_summary
from visml.definitions import (
    compile_definitions,
    persist_config,
    resolve_compiled_definition,
    resolve_definition,
)
from visml.storage import data_root, db, digest, dumps, project_path

__all__ = [
    "Config",
    "DisabledRun",
    "RunModeError",
    "Settings",
    "TrackedSummary",
    "check_nonshared_run",
    "compile_definitions",
    "defined_axis",
    "git",
    "metric_definition",
    "persist_config",
    "persist_state",
    "provenance",
    "record_origins",
    "register_run",
    "resolve_compiled_definition",
    "resolve_definition",
    "safe",
]


class RunModeError(ValueError):
    """An explicit SDK mode conflicts with an existing run's ownership."""


def check_nonshared_run(conn, run_id):
    check_run_not_redirected(conn, run_id)
    check_reserved_identity(conn, run_id)
    if (
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE name='vis_import_jobs'"
        ).fetchone()
        and conn.execute(
            "SELECT 1 FROM vis_import_jobs WHERE run_id=? AND status!='completed'",
            (run_id,),
        ).fetchone()
    ):
        raise RunModeError(
            "Run ID is reserved by an incomplete import job; use a new SDK run ID"
        )
    row = conn.execute(
        "SELECT source FROM vis_run_state WHERE run_id=?", (run_id,)
    ).fetchone()
    if row and row[0] == "sdk-shared":
        raise RunModeError(
            "Cannot resume a shared run in non-shared mode; use shared mode or a new run ID"
        )


class Settings:
    """Local SDK settings, including bounded same-machine shared producers."""

    def __init__(self, mode="online", **kwargs):
        if mode not in ("online", "offline", "disabled", "shared"):
            raise ValueError("mode must be online, offline, disabled or shared")
        self.mode = mode
        self.options = kwargs


class Config(dict):
    def __getattr__(self, key):
        try:
            return self[key]
        except KeyError:
            raise AttributeError(key) from None

    def __setattr__(self, key, value):
        self[key] = value

    def update(self, *args, allow_val_change=None, **kwargs):
        super().update(*args, **kwargs)


class TrackedSummary(Config):
    """Training-side instant summary that distinguishes manual overrides from auto-logged values."""

    def __init__(self, *args, **kwargs):
        object.__setattr__(self, "_vis_manual_keys", set())
        object.__setattr__(self, "_vis_deleted_keys", set())
        super().__init__()
        if args or kwargs:
            self.update(*args, **kwargs)

    def __setitem__(self, key, value):
        super().__setitem__(key, value)
        object.__getattribute__(self, "_vis_manual_keys").add(key)
        object.__getattribute__(self, "_vis_deleted_keys").discard(key)

    def __setattr__(self, key, value):
        if key in ("_vis_manual_keys", "_vis_deleted_keys"):
            object.__setattr__(self, key, value)
            return
        self[key] = value

    def __delitem__(self, key):
        super().__delitem__(key)
        object.__getattribute__(self, "_vis_manual_keys").discard(key)
        object.__getattribute__(self, "_vis_deleted_keys").add(key)

    def pop(self, key, *args):
        existed = key in self
        result = super().pop(key, *args)
        if existed:
            object.__getattribute__(self, "_vis_manual_keys").discard(key)
            object.__getattribute__(self, "_vis_deleted_keys").add(key)
        return result

    def clear(self):
        deleted = object.__getattribute__(self, "_vis_deleted_keys")
        deleted.update(self.keys())
        object.__getattribute__(self, "_vis_manual_keys").clear()
        super().clear()

    def update(self, *args, allow_val_change=None, **kwargs):
        items = dict(*args, **kwargs)
        for key, value in items.items():
            self[key] = value

    def _set_auto(self, key, value):
        super().__setitem__(key, value)
        object.__getattribute__(self, "_vis_manual_keys").discard(key)
        object.__getattribute__(self, "_vis_deleted_keys").discard(key)

    def _pop_auto(self, key):
        super().pop(key, None)
        object.__getattribute__(self, "_vis_manual_keys").discard(key)

    def _load_persisted(self, values, manual_keys=(), deleted_keys=()):
        super().clear()
        super().update(values)
        object.__setattr__(self, "_vis_manual_keys", set(manual_keys))
        object.__setattr__(self, "_vis_deleted_keys", set(deleted_keys))

    def manual_items(self) -> dict:
        manual_keys = object.__getattribute__(self, "_vis_manual_keys")
        return {k: self[k] for k in manual_keys if k in self}

    def deleted_keys(self) -> set[str]:
        return set(object.__getattribute__(self, "_vis_deleted_keys"))


class DisabledRun:
    """No-op mode: no database, git capture, background thread or network access."""

    def __init__(
        self,
        project,
        name=None,
        id=None,
        config=None,
        entity=None,
        tags=None,
        notes=None,
    ):
        import uuid

        self.id = id or uuid.uuid4().hex
        self.name = name or self.id
        self.project, self.entity = project, entity
        self.config, self.summary = Config(config or {}), Config()
        self.tags, self.notes = tags or [], notes or ""
        self.url = None
        self.disabled = True
        self.write_failures = 0

    def log(self, *args, **kwargs):
        pass

    def log_system(self, *args, **kwargs):
        pass

    def alert(self, *args, **kwargs):
        pass

    def finish(self, *args, **kwargs):
        pass

    def define_metric(self, *args, **kwargs):
        return None

    def flush(self, *args, **kwargs):
        return True

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def git(cwd: str | Path, *args: str, binary=False):
    result = subprocess.run(
        ["git", "-C", str(cwd), *args], capture_output=True, timeout=3, check=True
    )
    return (
        result.stdout
        if binary
        else result.stdout.decode("utf-8", errors="replace").strip()
    )


def provenance(capture_git=True):
    cwd = str(Path.cwd().resolve())
    value = {
        "cwd": cwd,
        "command": shlex.join(sys.argv),
        "host": socket.gethostname(),
        "pid": os.getpid(),
        "captured_at": time.time(),
        "capture_status": "unknown",
        "sdk_version": getattr(sys.modules.get("trackio"), "__version__", None),
    }
    if not capture_git:
        value["capture_status"] = "disabled"
        return value
    try:
        root = git(cwd, "rev-parse", "--show-toplevel")
        value.update(
            repo=root,
            commit=git(root, "rev-parse", "HEAD"),
            dirty=bool(git(root, "status", "--porcelain")),
            capture_status="complete",
        )
        diff = git(root, "diff", "HEAD", "--binary", binary=True)
        # Never store unbounded diffs or pretend untracked files are captured.
        value["untracked"] = git(
            root, "ls-files", "--others", "--exclude-standard"
        ).splitlines()
        max_diff_bytes = 256_000
        if value["untracked"] or len(diff) > max_diff_bytes:
            value["capture_status"] = "partial"
        value["diff"] = diff[:max_diff_bytes].decode("utf-8", errors="replace")
        import hashlib

        value["diff_hash"] = hashlib.sha256(diff).hexdigest()
    except (subprocess.SubprocessError, OSError):
        pass
    return value


def safe(fn, *args, **kwargs):
    try:
        return fn(*args, **kwargs)
    except RunModeError:
        raise  # Ownership violations must not degrade into an unregistered writer.
    except Exception as e:
        if fn is register_run and isinstance(e, RunMoveError):
            raise  # Never turn a move/identity violation into an unregistered writer.
        from trackio.utils import _emit_nonfatal_warning

        _emit_nonfatal_warning(
            f"Vis-ML recording extension failed: {type(e).__name__}: {e}",
            RuntimeWarning,
            stacklevel=2,
        )


def register_run(run):
    if not run._is_local or run._storage_mode != "sqlite":
        return
    from trackio.sqlite_storage import SQLiteStorage

    SQLiteStorage.init_db(run.project)
    run._vis_provenance = provenance(capture_git=run._vis_capture_git)
    if run._vis_shared:
        from visml.shared import register

        register(run)
        return
    with db(run.project) as conn:
        import json

        conn.execute("BEGIN IMMEDIATE")
        check_nonshared_run(conn, run.id)
        info_row = conn.execute(
            "SELECT payload FROM vis_project_info WHERE id=1"
        ).fetchone()
        info = json.loads(info_row[0]) if info_row else {}
        if not info.get("repo"):
            info["repo"] = run._vis_provenance.get("repo") or run._vis_provenance.get(
                "cwd"
            )
            conn.execute(
                "INSERT INTO vis_project_info VALUES(1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
                (dumps(info),),
            )
        previous = conn.execute(
            "SELECT * FROM vis_run_state WHERE run_id=?", (run.id,)
        ).fetchone()
        if previous:
            loaded_summary = json.loads(previous["summary"])
            manual_keys: set[str] = set()
            deleted_keys: set[str] = set()
            has_committed_table = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_committed_summaries'"
            ).fetchone()
            if has_committed_table:
                cs_row = conn.execute(
                    "SELECT manual_summary, deleted_keys FROM vis_committed_summaries WHERE run_id=?",
                    (run.id,),
                ).fetchone()
                if cs_row:
                    manual_keys = set(json.loads(cs_row[0]).keys())
                    deleted_keys = set(json.loads(cs_row[1]))
            else:
                # Upgraded DB without vis_committed_summaries: treat persisted keys
                # absent from reducer_state as manual so resume preserves custom summaries.
                prev_reducers = json.loads(previous["reducer_state"])
                manual_keys = set(loaded_summary.keys()) - set(prev_reducers.keys())
            if hasattr(run.summary, "_load_persisted"):
                run.summary._load_persisted(loaded_summary, manual_keys, deleted_keys)
            else:
                run.summary.update(loaded_summary)
            run.tags = json.loads(previous["tags"])
            run.notes = previous["notes"]
            run._vis_metric_defs = json.loads(previous["metric_defs"])
            run._vis_summary_stats = json.loads(previous["reducer_state"])
            old_source = json.loads(previous["provenance"])
            run._vis_provenance["mixed_source_history"] = old_source.get(
                "mixed_source_history", False
            ) or any(
                old_source.get(key) != run._vis_provenance.get(key)
                for key in ("commit", "diff_hash")
            )
            if not conn.execute(
                "SELECT 1 FROM vis_run_attempts WHERE run_id=?", (run.id,)
            ).fetchone():
                conn.execute(
                    "INSERT INTO vis_run_attempts(run_id,started_at,provenance) VALUES(?,?,?)",
                    (run.id, previous["started_at"], previous["provenance"]),
                )
            existing_config = conn.execute(
                "SELECT config FROM configs WHERE run_id=?", (run.id,)
            ).fetchone()
            created = (
                json.loads(existing_config[0]).get("_Created")
                if existing_config
                else None
            )
            if created:
                run.config["_Created"] = created
        conn.execute(
            "INSERT INTO vis_run_attempts(run_id,started_at,provenance) VALUES(?,?,?)",
            (run.id, time.time(), dumps(run._vis_provenance)),
        )
        conn.execute(
            "INSERT INTO vis_run_state(run_id,started_at,provenance) VALUES(?,?,?) ON CONFLICT(run_id) DO UPDATE SET status='running',finished_at=NULL,provenance=excluded.provenance",
            (run.id, time.time(), dumps(run._vis_provenance)),
        )
        persist_config(conn, run)
        if run.group:
            conn.execute(
                "INSERT OR IGNORE INTO vis_groups(id,name,meta,created_at) VALUES(?,?,?,?)",
                (
                    "group-" + digest(run.group)[:16],
                    run.group,
                    dumps({"source": "recorded"}),
                    time.time(),
                ),
            )
            gid = conn.execute(
                "SELECT id FROM vis_groups WHERE name=?", (run.group,)
            ).fetchone()[0]
            conn.execute(
                "INSERT OR IGNORE INTO vis_group_runs VALUES(?,?)", (gid, run.id)
            )
    run._vis_registered = True
    run._vis_last_persisted_fingerprint = _state_fingerprint(run)


def _extract_manual_summary(run) -> tuple[dict, set[str]]:
    from trackio.utils import serialize_values

    if hasattr(run.summary, "manual_items"):
        manual = serialize_values(run.summary.manual_items())
        deleted = run.summary.deleted_keys()
        return manual, deleted
    return serialize_values(dict(run.summary)), set()


def _state_fingerprint(run) -> str:
    from trackio.utils import serialize_values

    manual_summary, deleted_keys = _extract_manual_summary(run)
    return digest(
        {
            "manual_summary": manual_summary,
            "deleted_keys": sorted(deleted_keys),
            "metric_defs": run._vis_metric_defs,
            "tags": list(run.tags),
            "notes": run.notes,
            "config": serialize_values(dict(run.config)),
            "origins": sorted(
                (k, list(v)) for k, v in getattr(run, "_vis_origins", {}).items()
            ),
            "write_failures": run.write_failures,
            "last_persisted_step": run.last_persisted_step,
        }
    )


def persist_state(run, exit_code=None):
    if not run._is_local or run._storage_mode != "sqlite" or not run._vis_registered:
        return

    if run._vis_data_dir != data_root().resolve():
        return  # A Run cannot migrate to a different storage root after construction.
    if run._vis_shared:
        try:
            project_path(run.project)
        except FileNotFoundError:
            return  # Do not recreate a project deleted while the producer was idle.
        if run._vis_owner_pid != os.getpid():
            return
        from visml.shared import persist

        persist(run, exit_code=exit_code)
        return

    fingerprint = _state_fingerprint(run)
    if (
        exit_code is None
        and getattr(run, "_vis_last_persisted_fingerprint", None) == fingerprint
    ):
        return  # Skip idle SQLite write transactions when non-metric state is unchanged.

    try:
        project_path(run.project)
    except FileNotFoundError:
        return  # Do not recreate a project deleted while the producer was idle.

    manual_summary, deleted_keys = _extract_manual_summary(run)
    with db(run.project) as conn:
        conn.execute("BEGIN IMMEDIATE")
        if not conn.execute(
            "SELECT 1 FROM vis_run_state WHERE run_id=?", (run.id,)
        ).fetchone():
            return  # Do not resurrect a deleted run from an idle background flush.
        merged_summary, projected_stats = sync_committed_summary(
            conn,
            run.id,
            metric_defs=run._vis_metric_defs,
            is_shared=False,
            manual_summary=manual_summary,
            deleted_keys=deleted_keys,
            merge_manual=False,
        )
        conn.execute(
            "UPDATE vis_run_state SET summary=?,metric_defs=?,tags=?,notes=?,reducer_state=? WHERE run_id=?",
            (
                dumps(merged_summary),
                dumps(run._vis_metric_defs),
                dumps(run.tags),
                run.notes,
                dumps(projected_stats),
                run.id,
            ),
        )
        conn.execute(
            "UPDATE vis_run_state SET provenance=json_set(provenance,'$.write_failures',?,'$.last_persisted_step',?) WHERE run_id=?",
            (run.write_failures, run.last_persisted_step, run.id),
        )
        if exit_code is not None:
            conn.execute(
                "UPDATE vis_run_state SET status=?,exit_code=?,finished_at=? WHERE run_id=?",
                (
                    "finished" if exit_code == 0 else "failed",
                    exit_code,
                    time.time(),
                    run.id,
                ),
            )
        persist_config(conn, run)
        conn.executemany(
            "INSERT OR IGNORE INTO vis_metric_origins VALUES(?,?,?,?)",
            [(run.id, key, loc[0], loc[1]) for key, loc in run._vis_origins.items()],
        )
    run._vis_last_persisted_fingerprint = fingerprint


def record_origins(run, metrics):
    missing = set(metrics) - run._vis_origins.keys()
    if not missing:
        return
    frame = inspect.currentframe()
    if frame is None:
        return
    try:
        frame = frame.f_back
        while frame:
            module = frame.f_globals.get("__name__", "")
            if module not in ("trackio", "visml") and not module.startswith(
                ("trackio.", "visml.")
            ):
                break
            frame = frame.f_back
        if frame:
            loc = (str(Path(frame.f_code.co_filename).resolve()), frame.f_lineno)
            for key in missing:
                run._vis_origins[key] = loc
    finally:
        del frame


def metric_definition(
    run, name, *, step_metric=None, summary=None, goal=None, **kwargs
):
    if summary is not None and summary not in ("min", "max", "mean", "last", "none"):
        raise NotImplementedError(
            "Supported summary reducers: min, max, mean, last, none"
        )
    if kwargs:
        raise NotImplementedError(
            f"Unsupported define_metric options: {sorted(kwargs)}"
        )
    definition = {"step_metric": step_metric, "summary": summary, "goal": goal}
    if run._vis_shared:
        from visml.shared import define_metric

        return define_metric(run, name, definition)
    run._vis_metric_defs[name] = definition
    return definition


def defined_axis(run, key):
    # Most specific matching definition wins; exact names override wildcard prefixes.
    return resolve_definition(run._vis_metric_defs, key)
