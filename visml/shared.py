"""Bounded local shared-run semantics for multiple native SDK producers.

This is not a distributed transport. SQLite allocates stored steps under its existing
process lock. The primary owns canonical config; the finisher requests terminal state,
which is committed only after all registered producers have stopped.
"""

from __future__ import annotations

import copy
import json
import os
import time
from pathlib import Path

from visml.storage import db, digest, dumps, uid

try:
    _BOOT_ID = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
except OSError:
    _BOOT_ID = "unknown"


class RunNotReadyError(RuntimeError):
    pass


def identity(pid):
    try:
        # Linux start time prevents accepting a recycled PID as the original producer.
        stat = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        return "exited" if stat[0] == "Z" else "linux:" + _BOOT_ID + ":" + stat[19]
    except (OSError, IndexError):
        return "pid:" + str(pid)


def alive(row):
    if os.name != "posix":
        return False
    try:
        os.kill(row["pid"], 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return identity(row["pid"]) == row["identity"]


def summary_values(values):
    """Keep rich native payloads out of scalar summaries and reducer state."""

    def rich(value):
        if isinstance(value, dict):
            kind = value.get("_type")
            return (isinstance(kind, str) and kind.startswith("trackio.")) or any(
                rich(item) for item in value.values()
            )
        if isinstance(value, (list, tuple)):
            return any(rich(item) for item in value)
        return False

    return {key: value for key, value in values.items() if not rich(value)}


def spec(settings):
    options = settings.options
    primary = options.get("x_primary", True)
    finisher = options.get("x_update_finish_state", primary)
    label = options.get("x_label", "primary" if primary else "worker")
    if type(primary) is not bool or type(finisher) is not bool:
        raise ValueError("x_primary and x_update_finish_state must be booleans")
    if not isinstance(label, str) or not label.strip() or len(label) > 128:
        raise ValueError(
            "Shared producers require a nonempty x_label of at most 128 characters"
        )
    return {"primary": primary, "finisher": finisher, "label": label}


def preflight(project, run_id, settings):
    if os.name != "posix":
        raise NotImplementedError("Local shared mode is currently POSIX-only")
    if not run_id:
        raise ValueError("Shared mode requires an explicit stable run id")
    from trackio.sqlite_storage import SQLiteStorage
    from trackio.utils import get_storage_mode

    if get_storage_mode() != "sqlite":
        raise NotImplementedError(
            "Shared mode currently requires same-machine SQLite storage"
        )
    SQLiteStorage.init_db(project)
    options = spec(settings)
    timeout = float(settings.options.get("init_timeout", 60))
    if not 0 <= timeout <= 300:
        raise ValueError("Shared init_timeout must be 0..300 seconds")
    deadline = time.monotonic() + timeout
    while True:
        with db(project) as conn:
            from visml.run_moves import check_run_not_redirected

            check_run_not_redirected(conn, run_id)
            from visml.lifecycle import check_reserved_identity

            check_reserved_identity(conn, run_id)
            state = conn.execute(
                "SELECT source,status FROM vis_run_state WHERE run_id=?", (run_id,)
            ).fetchone()
            shared = conn.execute(
                "SELECT finish_exit_code FROM vis_shared_state WHERE run_id=?",
                (run_id,),
            ).fetchone()
        if state:
            if state["source"] != "sdk-shared":
                raise ValueError(
                    "Cannot attach a shared producer to a non-shared/imported run"
                )
            if state["status"] != "running" or (shared and shared[0] is not None):
                raise ValueError(
                    "This shared run is closing/finished; use a new run ID for a new job"
                )
            return options
        if options["primary"]:
            return options
        if time.monotonic() >= deadline:
            raise RunNotReadyError(
                "Shared primary has not created the run before init_timeout"
            )
        time.sleep(min(0.05, max(0, deadline - time.monotonic())))


def _reap(conn, run_id):
    rows = conn.execute(
        "SELECT * FROM vis_run_producers WHERE run_id=? AND status='running'", (run_id,)
    ).fetchall()
    for row in rows:
        if not alive(row):
            conn.execute(
                "UPDATE vis_run_producers SET status='interrupted',finished_at=? WHERE id=?",
                (time.time(), row["id"]),
            )


def _finalize(conn, run_id):
    state = conn.execute(
        "SELECT finish_exit_code FROM vis_shared_state WHERE run_id=?", (run_id,)
    ).fetchone()
    if not state or state[0] is None:
        return
    rows = conn.execute(
        "SELECT label,status FROM vis_run_producers WHERE run_id=? ORDER BY rowid",
        (run_id,),
    ).fetchall()
    if any(row["status"] == "running" for row in rows):
        return
    latest = {row["label"]: row["status"] for row in rows}
    failed = state[0] != 0 or any(
        status in ("failed", "interrupted") for status in latest.values()
    )
    code = state[0] if state[0] else (1 if failed else 0)
    conn.execute(
        "UPDATE vis_run_state SET status=?,exit_code=?,finished_at=? WHERE run_id=? AND status='running'",
        ("failed" if failed else "finished", code, time.time(), run_id),
    )


def register(run):
    from visml.sdk import persist_config

    options = run._vis_shared
    with db(run.project) as conn:
        from visml.run_moves import check_run_not_redirected

        conn.execute("BEGIN IMMEDIATE")
        check_run_not_redirected(conn, run.id)
        from visml.lifecycle import check_reserved_identity

        check_reserved_identity(conn, run.id)
        _reap(conn, run.id)
        previous = conn.execute(
            "SELECT * FROM vis_run_state WHERE run_id=?", (run.id,)
        ).fetchone()
        if previous and previous["source"] != "sdk-shared":
            raise ValueError("Run is not shared")
        intent = conn.execute(
            "SELECT finish_exit_code FROM vis_shared_state WHERE run_id=?", (run.id,)
        ).fetchone()
        if previous and (
            previous["status"] != "running" or (intent and intent[0] is not None)
        ):
            raise ValueError("Shared run is no longer accepting new producers")
        active = conn.execute(
            "SELECT * FROM vis_run_producers WHERE run_id=? AND status='running'",
            (run.id,),
        ).fetchall()
        if any(r["label"] == options["label"] for r in active):
            raise ValueError("This shared producer label is already active")
        if options["primary"] and any(r["is_primary"] for r in active):
            raise ValueError("Shared run already has a live primary")
        if options["finisher"] and any(r["is_finisher"] for r in active):
            raise ValueError("Shared run already has a live finisher")
        if not previous and not options["primary"]:
            raise RunNotReadyError("Primary not yet registered")
        config_row = conn.execute(
            "SELECT config,run_name FROM configs WHERE run_id=?", (run.id,)
        ).fetchone()
        if config_row:
            old_config = json.loads(config_row["config"])
            if old_config.get("_Created"):
                run.config["_Created"] = old_config["_Created"]
            run.name = config_row["run_name"]
        source = {
            **run._vis_provenance,
            "producer_label": options["label"],
            "primary": options["primary"],
        }
        if previous:
            old_source = json.loads(previous["provenance"])
            mixed = old_source.get("mixed_source_history", False) or any(
                old_source.get(k) != source.get(k) for k in ("commit", "diff_hash")
            )
            canonical = {
                **(source if options["primary"] else old_source),
                "mixed_source_history": mixed,
            }
            conn.execute(
                "UPDATE vis_run_state SET provenance=? WHERE run_id=?",
                (dumps(canonical), run.id),
            )
        else:
            conn.execute(
                "INSERT INTO vis_run_state(run_id,status,started_at,provenance,source) VALUES(?,'running',?,?,'sdk-shared')",
                (run.id, time.time(), dumps(source)),
            )
            conn.execute("INSERT INTO vis_shared_state VALUES(?,NULL)", (run.id,))
        if options["primary"]:
            persist_config(conn, run)
            info_row = conn.execute(
                "SELECT payload FROM vis_project_info WHERE id=1"
            ).fetchone()
            info = json.loads(info_row[0]) if info_row else {}
            if not info.get("repo"):
                info["repo"] = source.get("repo") or source.get("cwd")
                conn.execute(
                    "INSERT INTO vis_project_info VALUES(1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
                    (dumps(info),),
                )
        run._vis_producer_id = uid("producer")
        now = time.time()
        conn.execute(
            "INSERT INTO vis_run_producers(id,run_id,label,pid,identity,is_primary,is_finisher,status,started_at,last_seen,config,provenance) VALUES(?,?,?,?,?,?,?,'running',?,?,?,?)",
            (
                run._vis_producer_id,
                run.id,
                options["label"],
                os.getpid(),
                identity(os.getpid()),
                int(options["primary"]),
                int(options["finisher"]),
                now,
                now,
                dumps(dict(run.config)),
                dumps(source),
            ),
        )
        conn.execute(
            "INSERT INTO vis_run_attempts(run_id,started_at,provenance) VALUES(?,?,?)",
            (run.id, now, dumps(source)),
        )
        if run.group:
            conn.execute(
                "INSERT OR IGNORE INTO vis_groups(id,name,meta,created_at) VALUES(?,?,?,?)",
                (
                    "group-" + digest(run.group)[:16],
                    run.group,
                    dumps({"source": "recorded"}),
                    now,
                ),
            )
            gid = conn.execute(
                "SELECT id FROM vis_groups WHERE name=?", (run.group,)
            ).fetchone()[0]
            conn.execute(
                "INSERT OR IGNORE INTO vis_group_runs VALUES(?,?)", (gid, run.id)
            )
        run._vis_metric_defs = json.loads(previous["metric_defs"]) if previous else {}
    run._vis_shared_summary_baseline = {}
    run._vis_shared_stats_baseline = {}
    run._vis_shared_versions_baseline = {}
    run._vis_registered = True


def refresh_metric_definitions(run):
    """Read the run-wide definitions before interpreting a committed log payload."""
    with run._vis_log_lock, db(run.project) as conn:
        row = conn.execute(
            "SELECT metric_defs FROM vis_run_state WHERE run_id=?", (run.id,)
        ).fetchone()
        if not row:
            raise FileNotFoundError("Shared run was deleted")
        run._vis_metric_defs = json.loads(row[0])


def define_metric(run, name, definition):
    with run._vis_log_lock, db(run.project) as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT metric_defs FROM vis_run_state WHERE run_id=?", (run.id,)
        ).fetchone()
        definitions = json.loads(row[0])
        existing = definitions.get(name, {})
        for key in ("step_metric", "summary", "goal"):
            if (
                existing.get(key) is not None
                and definition.get(key) is not None
                and existing[key] != definition[key]
            ):
                raise ValueError(f"Conflicting shared metric definition: {name}.{key}")
        merged = {**existing, **{k: v for k, v in definition.items() if v is not None}}
        definitions[name] = merged
        conn.execute(
            "UPDATE vis_run_state SET metric_defs=? WHERE run_id=?",
            (dumps(definitions), run.id),
        )
        run._vis_metric_defs = definitions
    return merged


def persist(run, exit_code=None):
    # Serialize snapshot -> SQL commit -> baseline advancement for this producer.
    # The separate lock never blocks the metric enqueue path while SQLite is busy.
    with run._vis_persist_lock:
        return _persist(run, exit_code=exit_code)


def _persist(run, exit_code=None):
    from trackio.utils import serialize_values
    from visml.sdk import persist_config, resolve_definition

    with run._vis_log_lock:
        summary = summary_values(serialize_values(copy.deepcopy(dict(run.summary))))
        stats = copy.deepcopy(run._vis_summary_stats)
        versions = dict(run._vis_summary_versions)
        config = copy.deepcopy(dict(run.config))
        origins = dict(run._vis_origins)
        definitions = copy.deepcopy(run._vis_metric_defs)
    with db(run.project) as conn:
        conn.execute("BEGIN IMMEDIATE")
        producer = conn.execute(
            "SELECT status FROM vis_run_producers WHERE id=?", (run._vis_producer_id,)
        ).fetchone()
        state = conn.execute(
            "SELECT * FROM vis_run_state WHERE run_id=?", (run.id,)
        ).fetchone()
        if not producer or not state:
            return
        # No metadata resurrecting or status reversal after finish.
        if producer[0] != "running":
            return
        global_summary = summary_values(json.loads(state["summary"]))
        global_stats = json.loads(state["reducer_state"])
        for key, value in summary.items():
            if (
                key in run._vis_shared_summary_baseline
                and run._vis_shared_summary_baseline[key] == value
                and versions.get(key) == run._vis_shared_versions_baseline.get(key)
            ):
                continue
            reducer = resolve_definition(definitions, key).get("summary") or "last"
            if (
                reducer in ("min", "max")
                and isinstance(value, (int, float))
                and isinstance(global_summary.get(key), (int, float))
            ):
                value = (
                    min(value, global_summary[key])
                    if reducer == "min"
                    else max(value, global_summary[key])
                )
            global_summary[key] = value
        for key, current in stats.items():
            baseline = run._vis_shared_stats_baseline.get(key, {"count": 0, "sum": 0})
            delta_n = current["count"] - baseline["count"]
            delta_sum = current["sum"] - baseline["sum"]
            if not delta_n:
                continue
            aggregate = global_stats.setdefault(key, {"count": 0, "sum": 0})
            aggregate["count"] += delta_n
            aggregate["sum"] += delta_sum
            if resolve_definition(definitions, key).get("summary") == "mean":
                global_summary[key] = aggregate["sum"] / aggregate["count"]
        if run._vis_shared_summary_baseline.keys() - summary.keys():
            run._warn_once(
                "shared-summary-delete",
                "Deleting shared summary keys is not supported; retaining global values to avoid removing another producer's data.",
            )
        tags = sorted(set(json.loads(state["tags"])) | set(run.tags))
        conn.execute(
            "UPDATE vis_run_state SET summary=?,reducer_state=?,tags=? WHERE run_id=?",
            (dumps(global_summary), dumps(global_stats), dumps(tags), run.id),
        )
        if run._vis_shared["primary"]:
            persist_config(conn, run)
            conn.execute(
                "UPDATE vis_run_state SET notes=? WHERE run_id=?", (run.notes, run.id)
            )
        conn.execute(
            "UPDATE vis_run_producers SET last_seen=?,config=?,write_failures=? WHERE id=?",
            (time.time(), dumps(config), run.write_failures, run._vis_producer_id),
        )
        conn.executemany(
            "INSERT OR IGNORE INTO vis_metric_origins VALUES(?,?,?,?)",
            [(run.id, key, loc[0], loc[1]) for key, loc in origins.items()],
        )
        if exit_code is not None:
            conn.execute(
                "UPDATE vis_run_producers SET status=?,finished_at=? WHERE id=?",
                (
                    "finished" if exit_code == 0 else "failed",
                    time.time(),
                    run._vis_producer_id,
                ),
            )
            if run._vis_shared["finisher"]:
                conn.execute(
                    "UPDATE vis_shared_state SET finish_exit_code=? WHERE run_id=?",
                    (exit_code, run.id),
                )
            _reap(conn, run.id)
            _finalize(conn, run.id)
    # Advance to the captured copy, not to mutable state which may have changed during SQL.
    run._vis_shared_summary_baseline = summary
    run._vis_shared_stats_baseline = stats
    run._vis_shared_versions_baseline = versions


def reconcile(project):
    with db(project) as conn:
        ids = [
            r[0]
            for r in conn.execute(
                "SELECT s.run_id FROM vis_shared_state s JOIN vis_run_state r ON r.run_id=s.run_id WHERE r.status='running'"
            )
        ]
        if not ids:
            return
        conn.execute("BEGIN IMMEDIATE")
        for rid in ids:
            _reap(conn, rid)
            _finalize(conn, rid)


def describe(conn, run_id, full=True):
    rows = [
        dict(r)
        for r in conn.execute(
            "SELECT * FROM vis_run_producers WHERE run_id=? ORDER BY started_at",
            (run_id,),
        )
    ]
    if not rows:
        return None
    for row in rows:
        row["alive"] = row["status"] == "running" and alive(row)
        if full:
            row["config"] = json.loads(row["config"])
            row["provenance"] = json.loads(row["provenance"])
        else:
            row.pop("config")
            row.pop("provenance")
    intent = conn.execute(
        "SELECT finish_exit_code FROM vis_shared_state WHERE run_id=?", (run_id,)
    ).fetchone()
    return {
        "producers": rows,
        "active_count": sum(r["alive"] for r in rows),
        "finish_requested": bool(intent and intent[0] is not None),
        "canonical_config_owner": "primary",
        "interrupted_attempts": sum(r["status"] == "interrupted" for r in rows),
    }
