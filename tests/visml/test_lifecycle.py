import sys

import trackio
from trackio.sqlite_storage import SQLiteStorage
from visml import tracking
from visml.capture import run_command
from visml.imports import import_export
from visml.storage import data_root


def test_delete_reimport_cannot_reuse_old_revision():
    source = {
        "format": "visml.wandb-export.v1",
        "source": {
            "base_url": "http://localhost",
            "path": "u/p/r",
            "method": "scan_history",
        },
        "run": {
            "id": "r",
            "name": "run",
            "state": "finished",
            "config": {},
            "summary": {},
        },
        "history": [{"_step": 0, "loss": 1}, {"_step": 1, "loss": 0.5}],
    }
    import_export("lifecycle", source)
    old = tracking.run_detail("lifecycle", "r")["revision"]
    assert SQLiteStorage.delete_run("lifecycle", "run", run_id="r")
    source["history"][0]["loss"] = 9
    assert not import_export("lifecycle", source)["skipped"]
    new = tracking.run_detail("lifecycle", "r")["revision"]
    assert new > old


def test_resume_preserves_source_attempts_and_renames(monkeypatch):
    from visml import sdk

    source = {
        "capture_status": "complete",
        "commit": "a" * 40,
        "diff_hash": "one",
        "dirty": False,
    }
    monkeypatch.setattr(sdk, "provenance", lambda capture_git=True: dict(source))
    run = trackio.init(
        project="attempts",
        id="stable",
        name="old",
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    created = run.config["_Created"]
    run.log({"loss": 1})
    run.finish()
    source["commit"] = "b" * 40
    resumed = trackio.init(
        project="attempts",
        id="stable",
        name="new",
        resume="must",
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    resumed.log({"loss": 0.5})
    resumed.finish()
    detail = tracking.run_detail("attempts", "stable")
    assert detail["name"] == "new"
    assert detail["config"]["_Created"] == created
    assert detail["provenance"]["commit"] == "b" * 40
    assert detail["provenance"]["mixed_source_history"]
    assert [a["provenance"]["commit"] for a in detail["attempts"]] == [
        "a" * 40,
        "b" * 40,
    ]
    assert len(SQLiteStorage.get_run_records("attempts")) == 1


def test_delete_cleans_capture_directory():
    run_command("cleanup", [sys.executable, "-c", 'print("record")'], run_id="capture")
    directory = data_root() / "runs" / "cleanup" / "capture"
    assert (directory / "stdout.log").is_file()
    assert SQLiteStorage.delete_run("cleanup", "capture", run_id="capture")
    assert not directory.exists()


def test_darwin_process_identity_uses_utc_handles_zombies_and_probe_timeout(
    monkeypatch,
):
    import os
    import subprocess

    from visml import admission

    monkeypatch.setattr(admission.sys, "platform", "darwin")
    monkeypatch.setattr(admission.os, "kill", lambda pid, sig: None)
    # Guard against Linux hosts where /proc/<pid>/stat exists even when testing darwin.
    monkeypatch.setattr(
        admission.Path,
        "read_text",
        lambda self, *a, **kw: "1 (py) S " + " ".join(["0"] * 18 + ["12345"]),
    )

    seen_envs: list[dict[str, str]] = []

    def fake_run(cmd, *, env=None, **kwargs):
        seen_envs.append(dict(env or {}))
        return subprocess.CompletedProcess(
            cmd, 0, stdout="S+   Wed Dec 23 12:20:28 2026\n", stderr=""
        )

    monkeypatch.setattr(admission.subprocess, "run", fake_run)
    ident = admission.process_identity(os.getpid())
    assert ident == "darwin:Wed Dec 23 12:20:28 2026"
    assert seen_envs[-1]["TZ"] == "UTC"
    assert seen_envs[-1]["LC_ALL"] == "C"
    assert admission.alive({"pid": os.getpid(), "identity": ident}) is True
    assert (
        admission.alive({"pid": os.getpid(), "identity": f"pid:{os.getpid()}"}) is True
    )

    # Zombie processes on macOS must report exited / not alive.
    monkeypatch.setattr(
        admission.subprocess,
        "run",
        lambda cmd, **kw: subprocess.CompletedProcess(
            cmd, 0, stdout="Z+   Wed Dec 23 12:20:28 2026\n", stderr=""
        ),
    )
    assert admission.process_identity(os.getpid()) == "exited"
    assert admission.alive({"pid": os.getpid(), "identity": ident}) is False

    # Transient `ps` timeout while os.kill(pid, 0) succeeds must not falsely mark dead.
    def raise_timeout(cmd, **kw):
        raise subprocess.TimeoutExpired(cmd, 2)

    monkeypatch.setattr(admission.subprocess, "run", raise_timeout)
    assert admission.alive({"pid": os.getpid(), "identity": ident}) is True


def test_reconcile_local_runs_does_not_clobber_resumed_run(monkeypatch):
    import json
    import socket

    from visml import shared
    from visml.storage import db, dumps

    run = trackio.init(
        project="reconcile-race",
        id="r-race",
        name="r-race",
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    run.log({"loss": 1.0})
    # Simulate a stale/dead provenance currently stored for this running row.
    stale_prov = dumps(
        {
            "host": socket.gethostname(),
            "pid": 999999,
            "process_identity": "darwin:stale",
        }
    )
    live_prov = dumps(
        {
            "host": socket.gethostname(),
            "pid": 123456,
            "process_identity": "darwin:resumed-live",
        }
    )
    with db("reconcile-race") as conn:
        conn.execute(
            "UPDATE vis_run_state SET status='running', provenance=? WHERE run_id='r-race'",
            (stale_prov,),
        )

    # Between the dead check and the UPDATE, a resumed process replaces provenance.
    def simulate_concurrent_resume(prov_raw: str) -> bool:
        if json.loads(prov_raw).get("pid") == 999999:
            with db("reconcile-race") as conn:
                conn.execute(
                    "UPDATE vis_run_state SET status='running', provenance=? WHERE run_id='r-race'",
                    (live_prov,),
                )
            return False
        return True

    monkeypatch.setattr(shared, "_local_run_alive", simulate_concurrent_resume)
    try:
        assert shared.reconcile_local_runs("reconcile-race") == 0
        detail = tracking.run_detail("reconcile-race", "r-race")
        assert detail["status"] == "running"
        assert detail["provenance"]["process_identity"] == "darwin:resumed-live"
    finally:
        run.finish()


def test_sanitize_json_value_handles_numpy_scalars_and_arrays():
    import numpy as np

    from visml.storage import sanitize_json_value

    sanitized = sanitize_json_value(
        {
            "scalar_int": np.int64(7),
            "scalar_nan": np.float32(float("nan")),
            "zero_d": np.array(2.5),
            "vec": np.array([1.0, 2.0]),
            "empty": np.array([]),
        }
    )
    assert sanitized["scalar_int"] == 7
    assert type(sanitized["scalar_int"]) is int
    assert sanitized["scalar_nan"] == "NaN"
    assert sanitized["zero_d"] == 2.5
    assert isinstance(sanitized["vec"], str)
    assert isinstance(sanitized["empty"], str)

    run = trackio.init(
        project="np-config-summary",
        id="np-run",
        name="np-run",
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    run.config["arr"] = np.array([1.0, 2.0])
    run.summary["empty_arr"] = np.array([])
    run.log({"loss": 0.25})
    run.finish()
    detail = tracking.run_detail("np-config-summary", "np-run")
    assert detail["status"] == "finished"
    assert "arr" in detail["config"]
    assert "empty_arr" in detail["summary"]
