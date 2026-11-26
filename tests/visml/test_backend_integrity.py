import json
import sqlite3

import pytest

from trackio.sqlite_storage import SQLiteStorage
from visml import import_jobs, sdk, storage, tracking
from visml.imports import import_export


def test_delete_error_rolls_back_factual_rows(experiment, monkeypatch):
    before = tracking.run_detail("test-project", "r1")["row_count"]

    def fail(cursor, run_id):
        raise sqlite3.OperationalError("Injected extension failure")

    monkeypatch.setattr(storage, "delete_run_extensions", fail)
    assert not SQLiteStorage.delete_run("test-project", "first", run_id="r1")
    assert tracking.run_detail("test-project", "r1")["row_count"] == before


def test_legacy_extension_cleanup_is_optional():
    conn = sqlite3.connect(":memory:")
    try:
        conn.execute("CREATE TABLE metrics(run_id TEXT)")
        storage.delete_run_extensions(conn.cursor(), "old-run")
    finally:
        conn.close()


def test_log_cleanup_never_deletes_symlink_target(tmp_path, monkeypatch):
    monkeypatch.setattr(storage, "data_root", lambda: tmp_path)
    parent = tmp_path / "runs" / "project"
    target = parent / "keep"
    target.mkdir(parents=True)
    (target / "stdout.log").write_text("Keep this evidence")
    link = parent / "remove"
    link.symlink_to(target, target_is_directory=True)
    storage.delete_run_files("project", "remove")
    assert (
        target.is_dir() and (target / "stdout.log").read_text() == "Keep this evidence"
    )
    assert not link.is_symlink()
    foreign = tmp_path / "runs" / "foreign"
    foreign.symlink_to(parent, target_is_directory=True)
    with pytest.warns(RuntimeWarning):
        storage.delete_run_files("foreign", "keep")
    assert target.is_dir()


def test_job_reserves_source_and_prevents_sdk_takeover(tmp_path):
    source = {
        "format": import_jobs.FORMAT,
        "source": {
            "base_url": "http://localhost",
            "path": "u/p/run",
            "method": "scan_history",
        },
        "run": {"id": "pending", "name": "Pending", "config": {}, "summary": {}},
    }
    file = tmp_path / "run.jsonl"
    file.write_text(
        json.dumps(source) + "\n" + json.dumps({"_step": 0, "loss": 1}) + "\n"
    )
    job = import_jobs.create_import_job("jobs", file)
    legacy = {
        **source,
        "format": "visml.wandb-export.v1",
        "run": {**source["run"], "id": "different"},
        "history": [{"_step": 0, "loss": 1}],
    }
    with pytest.raises(ValueError, match="source.*owned"):
        import_export("jobs", legacy)
    with storage.db("jobs") as conn:
        with pytest.raises(sdk.RunModeError, match="reserved"):
            sdk.check_nonshared_run(conn, "pending")
    assert SQLiteStorage.delete_run("jobs", "Pending", run_id="pending")
    with pytest.raises(FileNotFoundError):
        import_jobs.get_import_job("jobs", job["id"])
