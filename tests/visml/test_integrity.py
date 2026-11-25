"""Regression tests for guarantees found during real-data/real-agent integration."""

import asyncio
import hashlib
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

import trackio
from trackio.sqlite_storage import SQLiteStorage
from visml import research, tracking
from visml.agents import AgentManager
from visml.app import create_app
from visml.imports import metric_definitions
from visml.notes import Conflict
from visml.storage import db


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
    page = research.open_page(
        "axes", "loss", [run.id], view={"x_axis": "defined", "selection": [100, 150]}
    )
    snap = research.compile_context("axes", page["id"], "explain")
    points = snap["payload"]["data"]["series"][0]["points"]
    assert [p["x"] for p in points] == [100, 110, 120, 130, 140, 150]
    assert [p["step"] for p in points] == [10, 11, 12, 13, 14, 15]
    assert (
        hashlib.sha256(snap["payload"]["prompt"].encode()).hexdigest()
        == snap["payload"]["prompt_hash"]
    )


def test_stream_chunks_keep_wire_order(experiment, tmp_path):
    async def run():
        tracking.update_project("test-project", {"repo": str(tmp_path)})
        page = research.open_page("test-project", "train/loss", ["r1"])
        snap = research.compile_context("test-project", page["id"], "hi", agent="test")
        manager = AgentManager(
            {
                "test": {
                    "argv": [
                        sys.executable,
                        str(Path(__file__).with_name("fake_acp.py")),
                        "--chunks",
                    ],
                    "allowed_roots": [str(tmp_path)],
                }
            }
        )
        turn = await manager.start(
            "test-project", page["thread_id"], snap["id"], "ordered"
        )
        await manager.tasks[turn["id"]]
        events = research.events("test-project", page["thread_id"])
        text = "".join(
            e["payload"]["content"]["text"]
            for e in events
            if e["type"] == "acp.agent_message_chunk"
        )
        assert text == "".join(str(i) + "," for i in range(30))
        assert events[0]["payload"]["prompt_hash"] == snap["payload"]["prompt_hash"]
        assert events[-1]["type"] == "turn.completed"

    asyncio.run(run())


def test_permission_is_one_shot_and_late_approval_rejected(experiment, tmp_path):
    async def run():
        tracking.update_project("test-project", {"repo": str(tmp_path)})
        page = research.open_page("test-project", "train/loss", ["r1"])
        snap = research.compile_context("test-project", page["id"], "hi", agent="test")
        manager = AgentManager(
            {
                "test": {
                    "argv": [
                        sys.executable,
                        str(Path(__file__).with_name("fake_acp.py")),
                        "--permission",
                    ],
                    "allowed_roots": [str(tmp_path)],
                }
            },
            permission_timeout=3,
        )
        turn = await manager.start(
            "test-project", page["thread_id"], snap["id"], "permission"
        )
        for _ in range(100):
            if manager.waiters:
                break
            await asyncio.sleep(0.01)
        identity = next(iter(manager.waiters))
        manager.decide("test-project", identity, "allow")
        with pytest.raises(Conflict):
            manager.decide("test-project", identity, "allow")
        await manager.tasks[turn["id"]]
        with db("test-project") as conn:
            assert (
                conn.execute(
                    "SELECT status FROM vis_permissions WHERE id=?", (identity,)
                ).fetchone()[0]
                == "allowed"
            )
        with pytest.raises(Conflict):
            manager.decide("test-project", identity, "allow")

    asyncio.run(run())


def test_agent_token_cannot_approve_or_apply(experiment):
    import time

    from starlette.testclient import TestClient

    app = create_app(token="master", lock=False, allowed_hosts=["testserver"])
    app.state.vis_agents.api_tokens["scoped"] = {
        "project": "test-project",
        "expires": time.time() + 60,
    }
    with TestClient(app) as client:
        client.headers["Authorization"] = "Bearer scoped"
        response = client.post(
            "/api/vis/v1/projects/test-project/metrics/query",
            json={"run_ids": ["r1"], "metric_keys": ["train/loss"]},
        )
        assert response.status_code == 200, response.text
        assert client.post("/api/vis/v1/note-changes/anything/apply").status_code == 403
        assert (
            client.patch(
                "/api/vis/v1/projects/test-project", json={"brief": "changed"}
            ).status_code
            == 403
        )
        assert (
            client.post(
                "/api/vis/v1/projects/test-project/permissions/anything/decision",
                json={"option_id": "allow"},
            ).status_code
            == 403
        )
