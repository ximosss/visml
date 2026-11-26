import json
import sqlite3
from urllib.parse import quote

import pytest
from starlette.testclient import TestClient

import trackio
from trackio.sqlite_storage import SQLiteStorage
from visml import (
    backup,
    diagnostics,
    episodes,
    import_jobs,
    lifecycle,
    project_bundle,
    run_moves,
    tracking,
)
from visml.address import resolve
from visml.app import create_app
from visml.imports import import_export
from visml.storage import data_root, db

SOURCE = "test-project"
TARGET = "move-destination"
FINAL = "move-final"


def _target():
    tracking.create_project(TARGET)


def _export(run_id="r1"):
    return {
        "format": "visml.wandb-export.v1",
        "source": {
            "base_url": "http://localhost",
            "path": "u/p/r",
            "method": "scan_history",
        },
        "run": {"id": run_id, "name": "imported", "config": {}, "summary": {}},
        "history": [{"_step": 0, "loss": 2}],
    }


def _pending(monkeypatch):
    _target()
    original = run_moves._checkpoint

    def fail(label):
        if label == "publish:0:after_replace":
            raise RuntimeError("Interrupted publication")

    monkeypatch.setattr(run_moves, "_checkpoint", fail)
    with pytest.raises(RuntimeError, match="Interrupted"):
        run_moves.move_run(SOURCE, "r1", TARGET, offline=True)
    monkeypatch.setattr(run_moves, "_checkpoint", original)
    assert (data_root() / run_moves.JOURNAL).exists()


def test_run_and_episode_addresses_follow_multiple_moves_and_cannot_be_reused(
    experiment, tmp_path
):
    _target()
    tracking.create_project(FINAL)
    ep = episodes.record_episode(
        SOURCE, "r1", step=4, sample_id="q", episode_id="episode@with/slash"
    )
    run_moves.move_run(SOURCE, "r1", TARGET, offline=True)
    run_moves.move_run(TARGET, "r1", FINAL, offline=True)
    metric = resolve(f"vis://{SOURCE}/run/r1/metric/train/loss@4")
    assert metric["project"] == FINAL and len(metric["redirects"]) == 2
    assert metric["data"]["series"][0]["points"][0]["y"] == 0.2
    assert resolve(f"vis://{SOURCE}/run/r1/config/seed")["data"] == 1
    for address in (
        f"vis://{SOURCE}/episode/{quote(ep['id'], safe='')}",
        f"vis://{SOURCE}/run/r1/episode/{quote(ep['id'], safe='')}",
    ):
        result = resolve(address)
        assert result["project"] == FINAL and result["data"]["id"] == ep["id"]
        assert len(result["redirects"]) == 2
    for project in (SOURCE, TARGET, FINAL):
        with pytest.raises(run_moves.RunMoveError):
            trackio.delete_project(project, force=True)
    assert SQLiteStorage.delete_run(FINAL, "first", run_id="r1")
    with pytest.raises(FileNotFoundError):
        resolve(f"vis://{SOURCE}/run/r1")
    with pytest.raises(lifecycle.RunIdentityReserved):
        trackio.init(
            project=FINAL,
            id="r1",
            resume="allow",
            auto_log_cpu=False,
            auto_log_gpu=False,
        )
    for project in (SOURCE, FINAL):
        with pytest.raises(run_moves.RunMoveError):
            import_export(project, _export())
        file = tmp_path / (project + ".jsonl")
        value = _export()
        value["format"] = import_jobs.FORMAT
        history = value.pop("history")
        file.write_text(
            json.dumps(value)
            + "\n"
            + "\n".join(json.dumps(row) for row in history)
            + "\n"
        )
        with pytest.raises(run_moves.RunMoveError):
            import_jobs.create_import_job(project, file)
    run = trackio.init(
        project=FINAL, id="different", auto_log_cpu=False, auto_log_gpu=False
    )
    run.finish()
    with pytest.raises(episodes.Conflict, match="reserved"):
        episodes.record_episode(
            FINAL, "different", step=4, sample_id="other", episode_id=ep["id"]
        )


def test_pending_move_blocks_delete_export_backup_and_diagnostics(
    experiment, tmp_path, monkeypatch
):
    _pending(monkeypatch)
    with pytest.raises(run_moves.PendingRunMove):
        trackio.delete_project(SOURCE, force=True)
    with pytest.raises(run_moves.PendingRunMove):
        project_bundle.export_project(TARGET, tmp_path / "partial.tar")
    with pytest.raises(run_moves.PendingRunMove):
        backup.create_backup(tmp_path / "partial-backup.tar")
    monkeypatch.setattr(
        diagnostics,
        "_database",
        lambda *args: pytest.fail("Half-published database was inspected"),
    )
    report = diagnostics.report(check_storage=True)
    assert report["move_state"] == "pending_or_busy" and report["databases"] == []
    assert (
        not (tmp_path / "partial.tar").exists()
        and not (tmp_path / "partial-backup.tar").exists()
    )
    run_moves.recover_run_moves()
    assert tracking.run_detail(TARGET, "r1")["row_count"] == 50


def test_service_startup_recovers_before_accepting_requests(experiment, monkeypatch):
    _pending(monkeypatch)
    with TestClient(create_app(token="secret", allowed_hosts=["testserver"])) as api:
        assert api.get("/api/vis/v1/health").status_code == 200
        response = api.post(
            "/api/vis/v1/resolve",
            headers={"Authorization": "Bearer secret"},
            json={"address": f"vis://{SOURCE}/run/r1/metric/train/loss@4"},
        )
        assert response.status_code == 200, response.text
        assert response.json()["project"] == TARGET
    assert not (data_root() / run_moves.JOURNAL).exists()


def test_raw_recovery_records_cannot_resurrect_moved_identity(experiment):
    _target()
    run_moves.move_run(SOURCE, "r1", TARGET, offline=True)
    with pytest.raises(sqlite3.IntegrityError, match="reserved"):
        SQLiteStorage.bulk_log(SOURCE, "first", [{"rogue": 1}], steps=[99], run_id="r1")
    with db(SOURCE) as conn:
        assert (
            conn.execute("SELECT COUNT(*) FROM metrics WHERE run_id='r1'").fetchone()[0]
            == 0
        )
    SQLiteStorage.delete_run(TARGET, "first", run_id="r1")
    with pytest.raises(sqlite3.IntegrityError, match="reserved"):
        SQLiteStorage.bulk_log(TARGET, "first", [{"rogue": 2}], steps=[99], run_id="r1")


def test_unrecovered_inbox_is_not_stranded_by_move(experiment):
    _target()
    path = data_root() / "inbox" / "writer" / "pending.jsonl"
    path.parent.mkdir(parents=True)
    path.write_text("{}\n")
    with pytest.raises(run_moves.RunMoveError, match="inbox"):
        run_moves.move_run(SOURCE, "r1", TARGET, offline=True)
    assert tracking.run_detail(SOURCE, "r1")["row_count"] == 50
