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
        assert conn.execute("PRAGMA auto_vacuum").fetchone()[0] == 2
        assert conn.execute("SELECT COUNT(*) FROM vis_migrations").fetchone()[0] == 1
        tables = {
            r[0]
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        for retired in (
            "vis_pages",
            "vis_threads",
            "vis_context_snapshots",
            "vis_turns",
            "vis_thread_events",
            "vis_permissions",
            "vis_metric_cards",
            "vis_analyses",
            "vis_query_cache",
        ):
            assert retired not in tables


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


def test_catalog_nulls_metric_query_null_vs_missing_and_compiled_defs():
    from visml import tables
    from visml.sdk import compile_definitions, resolve_compiled_definition

    run = init(id="nulls")
    run.define_metric("*", step_metric="step")
    run.define_metric("eval/*", step_metric="eval_step")
    run.define_metric("eval/acc.v1", step_metric="exact_step")
    run.log(
        {
            "step": 0,
            "eval_step": 0,
            "exact_step": 10,
            "loss": 1.0,
            "eval/acc.v1": 0.5,
            "flag": True,
            "only_null": None,
        }
    )
    run.log({"step": 1, "loss": None, "flag": False, "only_null": None})
    run.log(
        {"step": 2, "loss": 0.25, "eval_step": 2, "exact_step": 20, "eval/acc.v1": 0.8}
    )
    run.finish()

    # Empty run to test catalog-backed skip
    empty = init(id="empty-run")
    empty.finish()

    cat = {entry["key"]: entry for entry in tracking.catalog("test-project")}
    assert cat["loss"]["numeric"] is True
    assert cat["eval/acc.v1"]["numeric"] is True
    assert cat["only_null"]["numeric"] is False
    assert cat["flag"]["numeric"] is False

    # Warm catalog exists: querying both runs skips empty-run cleanly and preserves explicit null vs missing
    res = tracking.metric_query(
        "test-project",
        ["nulls", "empty-run"],
        ["loss", "eval/acc.v1", "flag"],
        x_axis="defined",
    )
    by_pair = {(s["run_id"], s["metric_key"]): s for s in res["series"]}
    loss_pts = by_pair[("nulls", "loss")]["points"]
    assert [(p["x"], p["y"]) for p in loss_pts] == [(0, 1.0), (1, None), (2, 0.25)]
    assert by_pair[("nulls", "loss")]["statistics"] == {
        "count": 2,
        "min": 0.25,
        "max": 1.0,
        "mean": pytest.approx(0.625),
    }
    acc_pts = by_pair[("nulls", "eval/acc.v1")]["points"]
    assert [(p["x"], p["y"]) for p in acc_pts] == [(10, 0.5), (20, 0.8)]
    # Booleans must never leak as numeric 0/1 through multi-path json_extract
    assert by_pair[("nulls", "flag")]["points"] == []
    assert by_pair[("empty-run", "loss")]["points"] == []

    # Compiled definition precedence matches wildcard/exact specificity
    defs = {
        "*": {"step_metric": "step", "summary": "last"},
        "eval/*": {"step_metric": "eval_step"},
        "eval/acc.v1": {"step_metric": "exact_step"},
    }
    compiled = compile_definitions(defs)
    assert resolve_compiled_definition(compiled, "eval/acc.v1") == {
        "step_metric": "exact_step",
        "summary": "last",
    }
    assert resolve_compiled_definition(compiled, "eval/other") == {
        "step_metric": "eval_step",
        "summary": "last",
    }
    assert resolve_compiled_definition(compiled, "loss") == {
        "step_metric": "step",
        "summary": "last",
    }

    # table_catalog cache populates cleanly and invalidates on new writes
    assert tables.table_catalog("test-project") == []


def test_per_run_bundle_cache_and_recorded_vs_manual_groups():
    r1 = init(id="g-r1", group="logged-exp")
    for step in range(5):
        r1.log({"loss": 1.0 - step * 0.1, "acc": 0.5 + step * 0.05}, step=step)
    r1.finish()

    r2 = init(id="g-r2", group="logged-exp")
    for step in range(5):
        r2.log({"loss": 2.0 - step * 0.2, "acc": 0.3 + step * 0.1}, step=step)
    r2.finish()

    # Querying one metric populates per-run bundles so querying another metric or subset hits cache
    res1 = tracking.metric_query(
        "test-project", ["g-r1", "g-r2"], ["loss"], max_points=50
    )
    assert len(res1["series"]) == 2
    assert res1["series"][0]["points"][-1]["y"] == pytest.approx(0.6)

    res2 = tracking.metric_query("test-project", ["g-r1"], ["acc"], max_points=50)
    assert len(res2["series"]) == 1
    assert res2["series"][0]["points"][-1]["y"] == pytest.approx(0.7)

    # Recorded group from SDK init(group=...) has source='recorded'
    all_groups = tracking.groups("test-project")
    recorded = next(g for g in all_groups if g["name"] == "logged-exp")
    assert recorded["source"] == "recorded"
    assert set(recorded["runs"]) == {"g-r1", "g-r2"}

    # Manual group created via save_group has source='manual', supports batch update & delete
    manual = tracking.save_group("test-project", name="manual-shortlist")
    assert manual["source"] == "manual"
    assert manual["runs"] == []

    updated = tracking.update_group_runs(
        "test-project", manual["id"], add=["g-r1", "g-r2"]
    )
    assert set(updated["runs"]) == {"g-r1", "g-r2"}

    trimmed = tracking.update_group_runs("test-project", manual["id"], remove=["g-r2"])
    assert trimmed["runs"] == ["g-r1"]

    deleted = tracking.delete_group("test-project", manual["id"])
    assert deleted == {"id": manual["id"], "deleted": True}
    assert all(g["id"] != manual["id"] for g in tracking.groups("test-project"))
