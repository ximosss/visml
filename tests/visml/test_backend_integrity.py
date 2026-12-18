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


@pytest.mark.parametrize("mode", ["symlink-ancestor", "symlink-root"])
def test_symlinked_data_root_allows_sdk_and_still_rejects_inner_symlinks(
    tmp_path, monkeypatch, mode
):
    import trackio
    import trackio.utils
    import visml
    from visml import admission, episodes

    real_parent = tmp_path / "real"
    real_parent.mkdir()
    if mode == "symlink-ancestor":
        alias = tmp_path / "alias"
        alias.symlink_to(real_parent, target_is_directory=True)
        configured = alias / "visml-data"
    else:
        target = real_parent / "visml-data"
        target.mkdir()
        configured = tmp_path / "visml-link"
        configured.symlink_to(target, target_is_directory=True)

    for target_mod in (
        "trackio",
        "trackio.sqlite_storage",
        "trackio.utils",
        "trackio.registry_bucket",
        "trackio.bucket_storage",
    ):
        monkeypatch.setattr(f"{target_mod}.TRACKIO_DIR", configured)
    monkeypatch.setenv("TRACKIO_DIR", str(configured))

    resolved = configured.resolve()
    assert storage.data_root() == resolved
    assert admission.data_root() == resolved
    assert trackio.utils._get_trackio_dir() == resolved

    run = trackio.init(
        project="symlink-proj",
        id="r-sym",
        name="sym",
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    try:
        run.log({"loss": 0.5}, step=0)
        ep = visml.log_episode(
            run=run,
            strict=True,
            step=0,
            sample_id="s-0",
            reward=1.0,
            messages=[{"turn": 0, "role": "user", "content": "hi"}],
        )
        assert ep["sample_id"] == "s-0"
    finally:
        run.finish()

    queried = episodes.list_episodes("symlink-proj")
    assert queried["total"] == 1
    assert queried["items"][0]["sample_id"] == "s-0"

    # Symlinks inside the resolved data root must remain rejected.
    outside = tmp_path / "outside.txt"
    outside.write_text("secret")
    inner_link = resolved / "escape.txt"
    inner_link.symlink_to(outside)
    with pytest.raises(admission.BackupError, match="Symlink path is not allowed"):
        admission.safe_path(inner_link)
