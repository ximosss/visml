"""Offline tracking contracts. See docs/development/BENCHMARKS.md for provenance."""

import json
from uuid import uuid4

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

import trackio
from trackio.sqlite_storage import SQLiteStorage
from visml import cli, tracking


@pytest.mark.parametrize("resume", ["must", "allow"])
def test_resume_continues_explicit_step(resume):
    # W&B test_core/test_resume.py: check the visible history via our own read API.
    options = dict(
        project="resume-history",
        id="same-run",
        auto_log_cpu=False,
        auto_log_gpu=False,
        settings=trackio.Settings(disable_git=True),
    )
    with trackio.init(**options) as run:
        run.log({"score": 10}, step=15)
    with trackio.init(**options, resume=resume) as run:
        run.log({"score": 15})
    history = tracking.metric_query("resume-history", ["same-run"], ["score"], raw=True)
    assert [(p["step"], p["y"]) for p in history["series"][0]["points"]] == [
        (15, 10),
        (16, 15),
    ]


@settings(max_examples=32, derandomize=True, deadline=None)
@given(
    values=st.lists(st.integers(-1000, 1000), min_size=2, max_size=80),
    stride=st.integers(2, 10),
    budget=st.integers(2, 16),
)
def test_metric_history_matches_input_across_append_and_pagination(
    values, stride, budget
):
    # The autouse TRACKIO_DIR is shared across Hypothesis examples. Isolate each DB.
    project = f"history-{uuid4().hex}"
    keys = ["loss", "score"]
    rows = [
        {"loss": value, **({"score": -value} if step % stride == 0 else {})}
        for step, value in enumerate(values)
    ]
    split = len(rows) // 2
    for start, end in [(0, split), (split, len(rows))]:
        receipt = SQLiteStorage.bulk_log(
            project, "run", rows[start:end], steps=list(range(start, end)), run_id="run"
        )
        assert receipt["inserted_count"] == end - start
        result = tracking.metric_query(project, ["run"], keys, max_points=budget)
        assert [s["metric_key"] for s in result["series"]] == keys
        for key, series in zip(keys, result["series"], strict=True):
            expected = {i: row[key] for i, row in enumerate(rows[:end]) if key in row}
            assert series["original_count"] == len(expected)
            assert series["statistics"] == {
                "count": len(expected),
                "min": min(expected.values()),
                "max": max(expected.values()),
                "mean": pytest.approx(sum(expected.values()) / len(expected)),
            }
            points = series["points"]
            steps = [p["step"] for p in points]
            assert len(steps) <= budget
            assert steps == sorted(set(steps))
            assert (steps[0], steps[-1]) == (0, max(expected))
            assert all(
                p["x"] == p["step"] and p["y"] == expected[p["step"]] for p in points
            )
            if len(expected) <= budget:
                assert steps == list(expected)
            elif budget >= 4:
                shown = [p["y"] for p in points]
                assert (min(shown), max(shown)) == (
                    min(expected.values()),
                    max(expected.values()),
                )

    # Check the separate raw cursor path against the original rows, without sampling.
    cursor = 0
    history = []
    while True:
        page = tracking.metric_query(
            project, ["run"], ["loss"], raw=True, after=cursor, max_points=budget
        )["series"][0]
        history.extend((p["step"], p["y"]) for p in page["points"])
        assert len(page["points"]) <= budget and len(history) <= len(rows)
        if page["next_cursor"] is None:
            break
        assert page["points"] and page["next_cursor"] > cursor
        cursor = page["next_cursor"]
    assert history == list(enumerate(values))


def test_cli_scored_conversations_by_model_and_domain(capsys):
    """Local variant of Langfuse mcp-bench's mean-reward-by-model-domain question."""
    for model, rewards in {
        "alpha": [(1, 0), (0, 1), (1, None), (1, 0)],
        "beta": [(0, 1), (1, None), (0, 1), (None, None)],
    }.items():
        with trackio.init(
            project="support",
            id=model,
            auto_log_cpu=False,
            auto_log_gpu=False,
            settings=trackio.Settings(disable_git=True),
        ) as run:
            for step, (airline, retail) in enumerate(rewards):
                run.log({"airline": airline, "retail": retail}, step=step)
    capsys.readouterr()
    assert (
        cli.main(
            [
                "metrics",
                "support",
                "--runs",
                "alpha,beta",
                "--keys",
                "airline,retail",
                "--max-points",
                "2",
                "--offline",
            ]
        )
        == 0
    )
    series = json.loads(capsys.readouterr().out)["series"]
    assert len(series) == 4 and all(len(item["points"]) <= 2 for item in series)
    actual = {
        (s["run_id"], s["metric_key"]): (
            s["statistics"]["count"],
            s["statistics"]["mean"],
        )
        for s in series
    }
    assert actual == {
        ("alpha", "airline"): (4, 0.75),
        ("alpha", "retail"): (3, pytest.approx(1 / 3)),
        ("beta", "airline"): (3, pytest.approx(1 / 3)),
        ("beta", "retail"): (2, 1),
    }
