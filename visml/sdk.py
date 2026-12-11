"""Small SDK additions; failures warn and never make training depend on HTTP."""

from __future__ import annotations

import fnmatch
import inspect
import os
import shlex
import socket
import subprocess
import sys
import time
from pathlib import Path

from visml.storage import data_root, db, digest, dumps, project_path


class RunModeError(ValueError):
    """An explicit SDK mode conflicts with an existing run's ownership."""


def check_nonshared_run(conn, run_id):
    from visml.run_moves import check_run_not_redirected

    check_run_not_redirected(conn, run_id)
    from visml.lifecycle import check_reserved_identity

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
        from visml.run_moves import RunMoveError

        if fn is register_run and isinstance(e, RunMoveError):
            raise  # Never turn a move/identity violation into an unregistered writer.
        from trackio.utils import _emit_nonfatal_warning

        _emit_nonfatal_warning(
            f"Vis-ML recording extension failed: {type(e).__name__}: {e}",
            RuntimeWarning,
            stacklevel=2,
        )


def persist_config(conn, run):
    conn.execute(
        "INSERT INTO configs(run_id,run_name,config,created_at) VALUES(?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET config=excluded.config,run_name=excluded.run_name",
        (run.id, run.name, dumps(dict(run.config)), run.config["_Created"]),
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
            run.summary.update(json.loads(previous["summary"]))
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


def persist_state(run, exit_code=None):
    if not run._is_local or run._storage_mode != "sqlite" or not run._vis_registered:
        return

    if run._vis_data_dir != data_root().resolve():
        return  # A Run cannot migrate to a different storage root after construction.
    try:
        project_path(run.project)
    except FileNotFoundError:
        return  # Do not recreate a project deleted while the producer was idle.
    if run._vis_shared:
        if run._vis_owner_pid != os.getpid():
            return
        from visml.shared import persist

        persist(run, exit_code=exit_code)
        return
    from trackio.utils import serialize_values

    with db(run.project) as conn:
        conn.execute("BEGIN IMMEDIATE")
        if not conn.execute(
            "SELECT 1 FROM vis_run_state WHERE run_id=?", (run.id,)
        ).fetchone():
            return  # Do not resurrect a deleted run from an idle background flush.
        conn.execute(
            "UPDATE vis_run_state SET summary=?,metric_defs=?,tags=?,notes=?,reducer_state=? WHERE run_id=?",
            (
                dumps(serialize_values(dict(run.summary))),
                dumps(run._vis_metric_defs),
                dumps(run.tags),
                run.notes,
                dumps(run._vis_summary_stats),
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


def compile_definitions(definitions):
    """Split exact metric definitions from wildcard patterns while preserving precedence."""
    exact = {}
    wildcards = []
    for idx, (pattern, value) in enumerate(definitions.items()):
        if "*" in pattern or "?" in pattern or "[" in pattern:
            wildcards.append((len(pattern), idx, pattern, value))
        else:
            exact[pattern] = (len(pattern), idx, value)
    wildcards.sort()
    return exact, wildcards


def resolve_compiled_definition(compiled, key):
    exact, wildcards = compiled
    hit = exact.get(key)
    if not wildcards:
        if hit is None:
            return {}
        return {k: v for k, v in hit[2].items() if v is not None}
    matches = [
        (length, idx, value)
        for length, idx, pattern, value in wildcards
        if fnmatch.fnmatchcase(key, pattern)
    ]
    if hit is not None:
        matches.append(hit)
    if not matches:
        return {}
    matches.sort(key=lambda item: (item[0], item[1]))
    result = {}
    for _, _, definition in matches:
        result.update({k: v for k, v in definition.items() if v is not None})
    return result


def resolve_definition(definitions, key):
    if not definitions:
        return {}
    return resolve_compiled_definition(compile_definitions(definitions), key)
