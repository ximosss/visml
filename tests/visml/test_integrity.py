"""Regression tests for SDK recording, nonfinite values, recovery inbox, and axis semantics."""

from pathlib import Path
from types import SimpleNamespace

import pytest

import trackio
from trackio.sqlite_storage import SQLiteStorage
from visml import tracking
from visml.imports import metric_definitions


def test_disabled_mode_does_not_touch_disk(isolated_storage):
    with trackio.init(project="disabled", mode="disabled") as run:
        run.log({"loss": 1})
        trackio.define_metric("*", step_metric="step")
        trackio.log({"loss": 2})
        run.summary["custom"] = 3
    trackio.finish()
    assert not list(Path(isolated_storage).rglob("*.db"))


def test_summary_reducers_survive_resume():
    run = trackio.init(
        project="reducers", id="same", auto_log_cpu=False, auto_log_gpu=False
    )
    run.define_metric("loss", summary="min")
    run.define_metric("accuracy", summary="mean")
    run.log({"loss": 0.5, "accuracy": 0.2})
    run.log({"loss": 0.2, "accuracy": 0.6})
    assert run.summary["loss"] == 0.2
    run.finish()
    resumed = trackio.init(
        project="reducers",
        id="same",
        resume="must",
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    resumed.log({"loss": 0.4, "accuracy": 0.4})
    resumed.finish()
    summary = tracking.run_detail("reducers", "same")["summary"]
    assert summary["loss"] == 0.2 and summary["accuracy"] == pytest.approx(0.4)


def test_nonfinite_is_visible_not_silently_dropped():
    run = trackio.init(project="nonfinite", auto_log_cpu=False, auto_log_gpu=False)
    for value in [1, float("nan"), float("inf"), float("-inf")]:
        run.log({"loss": value})
    run.finish()
    series = tracking.metric_query("nonfinite", [run.id], ["loss"])["series"][0]
    assert series["original_count"] == 4
    assert [p.get("nonfinite") for p in series["points"]] == [
        None,
        "NaN",
        "Infinity",
        "-Infinity",
    ]
    assert series["statistics"]["count"] == 1


def test_sqlite_failure_nonfatal_and_recoverable(monkeypatch):
    run = trackio.init(project="fallback", auto_log_cpu=False, auto_log_gpu=False)
    real = SQLiteStorage.bulk_log

    def unavailable(*args, **kwargs):
        raise OSError("simulated SQLite failure")

    monkeypatch.setattr(SQLiteStorage, "bulk_log", unavailable)
    run.log({"loss": 0.5})
    assert not run.flush()
    assert run.write_failures >= 1
    run.finish()
    monkeypatch.setattr(SQLiteStorage, "bulk_log", real)
    from trackio.fragments import import_inbox_dir

    assert import_inbox_dir() > 0
    assert tracking.run_detail("fallback", run.id)["row_count"] == 1


def test_wandb_axis_metadata_index():
    fake = SimpleNamespace(
        _attrs={
            "rawconfig": {
                "_wandb": {"m": [{"1": "reward", "5": 2}, {"1": "prime_step"}]}
            }
        }
    )
    assert metric_definitions(fake)["reward"]["step_metric"] == "prime_step"
    fake._attrs["rawconfig"]["_wandb"]["m"][0]["5"] = 99
    with pytest.raises(ValueError):
        metric_definitions(fake)


def test_defined_axis_selection_is_frozen():
    run = trackio.init(project="axes", auto_log_cpu=False, auto_log_gpu=False)
    run.define_metric("*", step_metric="train_step")
    for i in range(20):
        run.log({"loss": i / 20, "train_step": i * 10})
    run.finish()
    query = tracking.metric_query(
        "axes", [run.id], ["loss"], range=[100, 150], x_axis="defined"
    )
    points = query["series"][0]["points"]
    assert [p["x"] for p in points] == [100, 110, 120, 130, 140, 150]
    assert [p["step"] for p in points] == [10, 11, 12, 13, 14, 15]
