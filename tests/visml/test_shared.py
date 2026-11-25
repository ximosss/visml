import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

import trackio
from visml import tracking
from visml.shared import RunNotReadyError
from visml.storage import db


def settings(**kwargs):
    return trackio.Settings(
        mode="shared", disable_git=True, x_disable_stats=True, **kwargs
    )


def test_shared_single_primary_and_explicit_step_guard():
    run = trackio.init(
        project="one-shared", id="one", settings=settings(x_label="main")
    )
    run.define_metric("*", step_metric="train_step")
    run.define_metric("loss", summary="min")
    run.log({"loss": 0.4, "train_step": 10})
    with pytest.raises(NotImplementedError, match="explicit SDK step"):
        run.log({"loss": 0.2}, step=20)
    run.finish()
    info = tracking.run_detail("one-shared", "one")
    assert info["status"] == "finished" and info["shared"]["active_count"] == 0
    point = tracking.metric_query("one-shared", ["one"], ["loss"], x_axis="defined")[
        "series"
    ][0]["points"][0]
    assert (
        point["x"] == 10
        and point["producer_id"] == info["shared"]["producers"][0]["id"]
    )


def test_secondary_requires_primary_and_settings_are_validated():
    with pytest.raises(RunNotReadyError):
        trackio.init(
            project="wait",
            id="job",
            resume="allow",
            settings=settings(x_primary=False, x_label="worker", init_timeout=0),
        )
    with pytest.raises(ValueError, match="booleans"):
        trackio.init(project="bad", id="job", settings=settings(x_primary="yes"))


def test_primary_can_not_append_to_completed_shared_or_normal_run():
    r = trackio.init(project="closed", id="job", settings=settings())
    r.finish()
    with pytest.raises(ValueError, match="closing/finished"):
        trackio.init(project="closed", id="job", resume="allow", settings=settings())
    r = trackio.init(
        project="normal", id="normal", auto_log_cpu=False, auto_log_gpu=False
    )
    r.finish()
    with pytest.raises(ValueError, match="non-shared"):
        trackio.init(project="normal", id="normal", resume="allow", settings=settings())


def wait(path, children, timeout=30):
    until = time.monotonic() + timeout
    while not path.exists():
        for child in children:
            if child.poll() not in (None, 0):
                raise AssertionError(child.communicate()[1].decode())
        if time.monotonic() > until:
            raise AssertionError(f"Timed out waiting for {path}")
        time.sleep(0.02)


def test_three_real_processes_shared_primary_finisher_and_reducers(
    tmp_path, isolated_storage
):
    script = str(Path(__file__).with_name("shared_producer.py"))
    env = {**os.environ, "TRACKIO_DIR": isolated_storage}
    children = []
    try:
        # Worker starts first and waits for the primary; no platform service is running.
        worker = subprocess.Popen(
            [sys.executable, script, "trainer", str(tmp_path)],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        children.append(worker)
        primary = subprocess.Popen(
            [sys.executable, script, "orch", str(tmp_path)],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        children.append(primary)
        evaluator = subprocess.Popen(
            [sys.executable, script, "eval", str(tmp_path)],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        children.append(evaluator)
        for role in ("orch", "trainer", "eval"):
            wait(tmp_path / ("ready-" + role), children)
        (tmp_path / "start").touch()
        for role in ("orch", "trainer", "eval"):
            wait(tmp_path / ("logged-" + role), children)
        wait(tmp_path / "done-orch", children)
        first = tracking.run_detail("shared-test", "job")
        assert first["status"] == "running" and first["config"]["owner"] == "orch"
        assert first["name"] == "canonical"
        assert first["shared"]["active_count"] == 2
        (tmp_path / "release-eval").touch()
        wait(tmp_path / "done-eval", children)
        during = tracking.run_detail("shared-test", "job")
        assert during["status"] == "running" and during["shared"]["finish_requested"]
        assert during["shared"]["active_count"] == 1
        (tmp_path / "release-trainer").touch()
        wait(tmp_path / "done-trainer", children)
        for child in children:
            _out, err = child.communicate(timeout=15)
            assert child.returncode == 0, err.decode()
            assert b"failed" not in err, err.decode()
        result = tracking.run_detail("shared-test", "job")
        assert result["status"] == "finished" and result["row_count"] == 90
        assert result["last_step"] == 89
        assert result["summary"]["shared/value"] == pytest.approx(114.5)
        assert result["summary"]["shared/min"] == 0
        assert result["summary"]["shared/max"] == 229
        assert all(
            result["summary"][role + "/manual"] == index + 10
            for index, role in enumerate(("orch", "trainer", "eval"))
        )
        assert set(result["tags"]) == {"orch", "trainer", "eval"}
        assert {
            p["label"]: p["config"]["owner"] for p in result["shared"]["producers"]
        } == {"orch": "orch", "trainer": "trainer", "eval": "eval"}
        data = tracking.metric_query(
            "shared-test", ["job"], ["shared/value"], x_axis="defined"
        )["series"][0]["points"]
        assert len(data) == 90 and len({p["producer_id"] for p in data}) == 3
        assert {p["x"] for p in data} == set(range(30))
        evaluator_id = next(
            p["id"] for p in result["shared"]["producers"] if p["label"] == "eval"
        )
        selected = tracking.metric_query(
            "shared-test",
            ["job"],
            ["shared/value"],
            x_axis="defined",
            producer_ids=[evaluator_id],
        )["series"][0]
        assert selected["original_count"] == 30 and selected["statistics"][
            "mean"
        ] == pytest.approx(214.5)
        with pytest.raises(FileNotFoundError):
            tracking.metric_query(
                "shared-test", ["job"], ["shared/value"], producer_ids=["unknown"]
            )
        with db("shared-test") as conn:
            assert (
                conn.execute("SELECT COUNT(DISTINCT step) FROM metrics").fetchone()[0]
                == 90
            )
    finally:
        for child in children:
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=10)


def test_definition_conflicts_rejected():
    run = trackio.init(project="definitions", id="job", settings=settings())
    run.define_metric("loss", step_metric="step")
    with pytest.raises(ValueError, match="Conflicting shared"):
        run.define_metric("loss", step_metric="_timestamp")
    run.finish()


def test_shared_recovery_inbox_preserves_producer(monkeypatch):
    from trackio.fragments import import_inbox_dir
    from trackio.sqlite_storage import SQLiteStorage

    run = trackio.init(project="shared-fallback", id="job", settings=settings())
    original = SQLiteStorage.bulk_log

    def fail(*args, **kwargs):
        raise OSError("simulated SQLite write outage")

    monkeypatch.setattr(SQLiteStorage, "bulk_log", fail)
    run.log({"loss": 0.5})
    assert not run.flush()
    run.finish()
    monkeypatch.setattr(SQLiteStorage, "bulk_log", original)
    assert import_inbox_dir() == 1
    point = tracking.metric_query("shared-fallback", ["job"], ["loss"])["series"][0][
        "points"
    ][0]
    assert (
        point["producer_id"]
        == tracking.run_detail("shared-fallback", "job")["shared"]["producers"][0]["id"]
    )
