import sys

import trackio
from trackio.sqlite_storage import SQLiteStorage
from visml import research, tracking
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
    page = research.open_page("lifecycle", "loss", ["r"])
    snap = research.compile_context("lifecycle", page["id"], "check")
    analysis = research.analysis_propose(
        "lifecycle",
        {
            "page_id": page["id"],
            "snapshot_id": snap["id"],
            "conclusion": "old observations",
            "evidence": [{"run_id": "r", "metric_key": "loss", "step": 0, "value": 1}],
            "uncertainty": ["one run"],
            "next": ["repeat"],
        },
    )
    assert SQLiteStorage.delete_run("lifecycle", "run", run_id="r")
    source["history"][0]["loss"] = 9
    assert not import_export("lifecycle", source)["skipped"]
    new = tracking.run_detail("lifecycle", "r")["revision"]
    assert new > old
    assert research.analysis_status("lifecycle", analysis["id"])["stale"]
    assert (
        research.snapshot("lifecycle", snap["id"])["payload"]["data"]["series"][0][
            "points"
        ][0]["y"]
        == 1
    )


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
