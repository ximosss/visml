import json
import os
import sqlite3
import subprocess
import sys

import pytest

import trackio
from trackio.sqlite_storage import SQLiteStorage
from visml import tracking
from visml.address import metric_address, parse, resolve
from visml.storage import db


def init(**kwargs):
    return trackio.init(
        project="test-project", auto_log_cpu=False, auto_log_gpu=False, **kwargs
    )


def test_sdk_offline_resume_and_commit():
    run = init(
        id="stable", name="display", group="g", config={"lr": 1}, tags=["baseline"]
    )
    assert run.id == "stable"
    trackio.define_metric("*", step_metric="step")
    trackio.log({"loss": 1, "step": 10}, commit=False)
    trackio.log({"accuracy": 0.5})
    run.config.update({"nested": {"x": 1}}, allow_val_change=True)
    run.summary["custom"] = 42
    trackio.finish(exit_code=1)
    detail = tracking.run_detail("test-project", "stable")
    assert detail["status"] == "failed"
    assert detail["row_count"] == 1
    assert detail["summary"]["loss"] == 1
    assert detail["summary"]["custom"] == 42
    assert detail["summary"]["step"] == 10
    assert detail["origins"]
    resumed = init(id="stable", resume="must")
    assert resumed.id == "stable" and resumed.name == "display"
    assert resumed.config["nested"] == {"x": 1}
    assert resumed.summary["custom"] == 42
    assert resumed.tags == ["baseline"]
    resumed.log({"loss": 0.2})
    resumed.finish()
    assert tracking.run_detail("test-project", "stable")["row_count"] == 2


def test_zero_point_run_and_resume():
    run = init(id="empty")
    run.finish()
    assert tracking.run_detail("test-project", "empty")["row_count"] == 0
    run = init(id="empty", resume="must")
    run.finish()
    with pytest.raises(ValueError):
        init(id="empty")


def test_wandb_bird_surface():
    run = init(
        id="bird",
        entity="local",
        dir="/tmp",
        settings=trackio.Settings(mode="offline"),
        notes="hypothesis",
        tags=["s1"],
    )
    assert run.entity == "local"
    trackio.define_metric("*", step_metric="step")
    trackio.define_metric("time/*", step_metric="_timestamp")
    trackio.log({"train/reward": 0.5, "step": 100, "_timestamp": 123.5})
    trackio.finish(exit_code=0)
    result = tracking.metric_query(
        "test-project", ["bird"], ["train/reward"], x_axis="defined"
    )
    assert result["series"][0]["points"][0]["x"] == 100
    assert tracking.run_detail("test-project", "bird")["tags"] == ["s1"]
    with pytest.raises(ValueError, match="explicit stable run id"):
        init(settings=trackio.Settings(mode="shared"))


def test_failure_in_context_manager():
    with pytest.raises(RuntimeError):
        with init(id="failure") as run:
            run.log({"loss": 1})
            raise RuntimeError("training failed")
    assert tracking.run_detail("test-project", "failure")["status"] == "failed"


def test_query_and_groups(experiment):
    r = init(id="r2", config={"optimizer": {"lr": 2e-5}, "seed": 2})
    r.log({"eval/avg@1": 0.9})
    r.finish()
    result = tracking.query_runs(
        "test-project", sort_by="summary.eval/avg@1", descending=True, limit=1
    )
    assert result["total"] == 2 and result["items"][0]["id"] == "r2"
    result = tracking.query_runs(
        "test-project",
        filters=[{"field": "config.optimizer.lr", "op": "gt", "value": 1.5e-5}],
    )
    assert [r["id"] for r in result["items"]] == ["r2"]
    group = tracking.save_group(
        "test-project", "compare", objective_metric="eval/avg@1", goal="max"
    )
    tracking.group_member("test-project", group["id"], "r1")
    tracking.group_member("test-project", group["id"], "r2")
    assert set(
        next(g for g in tracking.groups("test-project") if g["id"] == group["id"])[
            "runs"
        ]
    ) == {"r1", "r2"}


def test_metric_watermark_downsample_and_raw(experiment):
    result = tracking.metric_query(
        "test-project", ["r1"], ["train/loss"], max_points=10
    )
    series = result["series"][0]
    assert len(series["points"]) <= 10 and series["downsampled"]
    assert series["statistics"]["min"] == pytest.approx(0.02)
    assert series["points"][0]["step"] == 0 and series["points"][-1]["step"] == 49
    first = tracking.metric_query(
        "test-project", ["r1"], ["train/loss"], raw=True, max_points=10
    )["series"][0]
    second = tracking.metric_query(
        "test-project",
        ["r1"],
        ["train/loss"],
        raw=True,
        max_points=10,
        after=first["next_cursor"],
    )["series"][0]
    assert first["points"][-1]["record_id"] < second["points"][0]["record_id"]
    with db("test-project") as conn:
        conn.execute(
            "UPDATE metrics SET metrics=? WHERE run_id=? AND step=0",
            (json.dumps({"train/loss": 9}), "r1"),
        )
    updated = tracking.metric_query("test-project", ["r1"], ["train/loss"])
    assert updated["watermark"]["r1"] > result["watermark"]["r1"]
    assert updated["series"][0]["statistics"]["max"] == 9


def test_smoothing_uses_prefix_before_range(experiment):
    all_ = tracking.metric_query("test-project", ["r1"], ["train/loss"], smooth=0.9)[
        "series"
    ][0]["points"]
    region = tracking.metric_query(
        "test-project", ["r1"], ["train/loss"], smooth=0.9, range=[30, 40]
    )["series"][0]["points"]
    assert region == [p for p in all_ if 30 <= p["x"] <= 40]


@pytest.mark.parametrize(
    "key", ["eval/bird-validation/avg@1", "训练/奖励", "a%/b#?@final", "a/b/c"]
)
def test_address_roundtrip(experiment, key):
    address = metric_address("test-project", key, run_id="r1", selector="3..9")
    parsed = parse(address)
    assert parsed["metric_key"] == key and parsed["selector"] == "3..9"


def test_address_resolve(experiment):
    result = resolve(
        metric_address("test-project", "eval/avg@1", run_id="r1", selector="final")
    )
    assert result["data"]["series"][0]["points"][0]["step"] == 49
    with pytest.raises(ValueError):
        parse("vis://test-project/metric/bad@1@oops")


def test_migrations_idempotent_and_upstream_version(experiment):
    path = SQLiteStorage.init_db("test-project")
    for _ in range(3):
        SQLiteStorage.init_db("test-project")
    with sqlite3.connect(path) as conn:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == 2
        assert conn.execute("SELECT COUNT(*) FROM vis_migrations").fetchone()[0] == 7


def test_rename_delete_and_move(experiment):
    SQLiteStorage.rename_run("test-project", "first", "renamed", run_id="r1")
    assert tracking.run_detail("test-project", "r1")["name"] == "renamed"
    with pytest.raises(NotImplementedError):
        SQLiteStorage.move_run("test-project", "renamed", "other", run_id="r1")
    assert SQLiteStorage.delete_run("test-project", "renamed", run_id="r1")
    with db("test-project") as conn:
        for table in (
            "vis_run_state",
            "vis_metric_origins",
            "vis_group_runs",
            "vis_data_revisions",
            "vis_run_attempts",
            "vis_imports",
            "vis_shared_state",
            "vis_run_producers",
            "vis_metric_producers",
        ):
            assert (
                conn.execute(
                    f"SELECT COUNT(*) FROM {table} WHERE run_id=?", ("r1",)
                ).fetchone()[0]
                == 0
            )


def test_service_absent_multiprocess_writes(isolated_storage):
    code = """import trackio,sys
r=trackio.init(project="parallel",id=sys.argv[1],auto_log_cpu=False,auto_log_gpu=False)
for i in range(100): r.log({"loss":i},step=i)
r.finish()
"""
    env = {**os.environ, "TRACKIO_DIR": isolated_storage}
    children = [
        subprocess.Popen(
            [sys.executable, "-c", code, str(i)],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        for i in range(3)
    ]
    for process in children:
        _out, err = process.communicate(timeout=60)
        assert process.returncode == 0, err.decode()
        assert b"failed" not in err, err.decode()
    assert [r["row_count"] for r in tracking.runs("parallel")] == [100, 100, 100]
