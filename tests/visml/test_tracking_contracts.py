"""Offline tracking contracts and differential property tests.

See docs/development/BENCHMARKS.md for public suite provenance.
"""

from __future__ import annotations

import json
import math
from typing import Any
from uuid import uuid4

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

import trackio
from trackio.sqlite_storage import SQLiteStorage
from visml import (
    cli,
    episodes,
    metric_projection,
    series_cache,
    storage,
    tables,
    tracking,
)


def _offline_run(project: str, run_id: str, **kwargs):
    return trackio.init(
        project=project,
        id=run_id,
        auto_log_cpu=False,
        auto_log_gpu=False,
        settings=trackio.Settings(disable_git=True),
        **kwargs,
    )


# ---------------------------------------------------------------------------
# W&B test_core/test_resume.py contracts
# ---------------------------------------------------------------------------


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


def test_resume_mode_matrix_and_state_preservation():
    """W&B test_core/test_resume.py: never/allow/must matrix & state survival across cycles."""
    project = f"resume-matrix-{uuid4().hex[:8]}"

    # resume="must" rejects a nonexistent run.
    with pytest.raises(ValueError):
        _offline_run(project, "missing-run", resume="must")

    # resume="allow" creates a new run when absent.
    with _offline_run(
        project,
        "lifecycle-run",
        name="alpha",
        resume="allow",
        config={"lr": 1e-4, "model": "v1"},
        tags=["baseline"],
        notes="initial hypothesis",
    ) as run:
        run.define_metric("*", step_metric="global_step")
        run.define_metric("loss", summary="min")
        run.define_metric("acc", summary="max")
        run.define_metric("avg", summary="mean")
        run.define_metric("ephemeral", summary="none")
        run.log(
            {"loss": 0.8, "acc": 0.4, "avg": 2.0, "ephemeral": 1.0, "global_step": 10},
            step=10,
        )
        run.summary["manual_note"] = "keep-me"
        run.summary["drop_me"] = 99
        del run.summary["drop_me"]
        run.finish(exit_code=1)

    detail1 = tracking.run_detail(project, "lifecycle-run")
    assert detail1["status"] == "failed"
    assert detail1["summary"]["loss"] == pytest.approx(0.8)
    assert detail1["summary"]["manual_note"] == "keep-me"
    assert "ephemeral" not in detail1["summary"]
    assert "drop_me" not in detail1["summary"]

    # resume="never" (default) rejects an existing run ID.
    with pytest.raises(ValueError):
        _offline_run(project, "lifecycle-run", resume="never")

    # Session 2: resume="must" after failed session preserves config/tags/summary/defs.
    with _offline_run(
        project,
        "lifecycle-run",
        resume="must",
        config={"batch_size": 32},
    ) as run:
        assert run.name == "alpha"
        assert run.config["lr"] == 1e-4
        assert run.config["batch_size"] == 32
        assert run.tags == ["baseline"]
        assert run.summary["manual_note"] == "keep-me"
        assert "drop_me" not in run.summary
        run.log(
            {"loss": 0.3, "acc": 0.9, "avg": 4.0, "ephemeral": 2.0, "global_step": 20}
        )

    # Session 3: resume="allow" continues step monotonicity & reducers cleanly.
    with _offline_run(project, "lifecycle-run", resume="allow") as run:
        run.log(
            {"loss": 0.5, "acc": 0.7, "avg": 6.0, "ephemeral": 3.0, "global_step": 30}
        )

    detail3 = tracking.run_detail(project, "lifecycle-run")
    assert detail3["status"] == "finished"
    assert detail3["row_count"] == 3
    assert detail3["summary"]["loss"] == pytest.approx(0.3)
    assert detail3["summary"]["acc"] == pytest.approx(0.9)
    assert detail3["summary"]["avg"] == pytest.approx(4.0)
    assert detail3["summary"]["manual_note"] == "keep-me"
    assert "ephemeral" not in detail3["summary"]
    assert "drop_me" not in detail3["summary"]

    raw_loss = tracking.metric_query(
        project, ["lifecycle-run"], ["loss"], raw=True, x_axis="defined"
    )["series"][0]["points"]
    assert [(p["step"], p["x"], p["y"]) for p in raw_loss] == [
        (10, 10, 0.8),
        (11, 20, 0.3),
        (12, 30, 0.5),
    ]


# ---------------------------------------------------------------------------
# W&B test_core/test_history.py & test_logging.py contracts
# ---------------------------------------------------------------------------


def test_commit_false_batching_step_jump_and_finish_flush():
    """W&B test_history/test_logging: commit=False merges, step jump flushes, finish flushes."""
    project = f"commit-contract-{uuid4().hex[:8]}"
    with _offline_run(project, "r1") as run:
        # Empty dict is a harmless no-op / empty row that must not corrupt steps.
        run.log({}, commit=False)
        # Multiple commit=False calls merge into step 0; later key overwrites earlier.
        run.log({"a": 1.0, "b": 10.0}, commit=False)
        run.log({"b": 20.0, "c": 3.0}, commit=True)
        # Uncommitted data flushed automatically when explicit step jumps ahead.
        run.log({"a": 2.0}, commit=False)
        run.log({"a": 5.0}, step=10)
        # Trailing commit=False data must be flushed on run.finish().
        run.log({"a": 9.0, "tail": 42.0}, commit=False)

    res = tracking.metric_query(project, ["r1"], ["a", "b", "c", "tail"], raw=True)
    by_key = {
        s["metric_key"]: [(p["step"], p["y"]) for p in s["points"]]
        for s in res["series"]
    }
    assert by_key["a"] == [(0, 1.0), (1, 2.0), (10, 5.0), (11, 9.0)]
    assert by_key["b"] == [(0, 20.0)]
    assert by_key["c"] == [(0, 3.0)]
    assert by_key["tail"] == [(11, 42.0)]


def test_non_monotonic_and_duplicate_steps_contract():
    """Explicit out-of-order and duplicate steps preserve all facts and accurate summaries."""
    project = f"nonmono-{uuid4().hex[:8]}"
    with _offline_run(project, "r1") as run:
        run.define_metric("loss", summary="min")
        run.define_metric("reward", summary="mean")
        run.log({"loss": 4.0, "reward": 1.0}, step=10)
        run.log({"loss": 2.0, "reward": 3.0}, step=5)
        run.log({"loss": 3.0, "reward": 5.0}, step=10)
        run.log({"loss": 1.0, "reward": 7.0}, step=20)

    detail = tracking.run_detail(project, "r1")
    assert detail["row_count"] == 4
    assert detail["summary"]["loss"] == pytest.approx(1.0)
    assert detail["summary"]["reward"] == pytest.approx(4.0)

    q = tracking.metric_query(project, ["r1"], ["loss", "reward"], max_points=50)
    by_key = {s["metric_key"]: s for s in q["series"]}
    assert by_key["loss"]["original_count"] == 4
    assert by_key["loss"]["statistics"] == {
        "count": 4,
        "min": pytest.approx(1.0),
        "max": pytest.approx(4.0),
        "mean": pytest.approx(2.5),
    }
    assert by_key["reward"]["statistics"]["mean"] == pytest.approx(4.0)


# ---------------------------------------------------------------------------
# W&B test_core/test_metric.py & test_summary.py + differential oracle
# ---------------------------------------------------------------------------


def test_numeric_summary_reducers_ignore_nonfinite_and_null():
    """NaN, +/-Inf, None, and booleans must not corrupt min/max/mean summary reducers."""
    project = f"nan-reducers-{uuid4().hex[:8]}"
    with _offline_run(project, "r1") as run:
        run.define_metric("loss", summary="min")
        run.define_metric("reward", summary="max")
        run.define_metric("score", summary="mean")
        run.define_metric("latest", summary="last")
        run.log({"loss": 1.5, "reward": 2.0, "score": 10.0, "latest": 1.0}, step=0)
        run.log(
            {
                "loss": float("nan"),
                "reward": float("inf"),
                "score": float("-inf"),
                "latest": float("nan"),
            },
            step=1,
        )
        run.log({"loss": None, "reward": True, "score": None, "latest": "done"}, step=2)
        assert run.summary["loss"] == pytest.approx(1.5)
        assert run.summary["reward"] == pytest.approx(2.0)
        assert run.summary["score"] == pytest.approx(10.0)
        assert run.summary["latest"] == "done"

    committed = tracking.run_detail(project, "r1")["summary"]
    assert committed["loss"] == pytest.approx(1.5)
    assert committed["reward"] == pytest.approx(2.0)
    assert committed["score"] == pytest.approx(10.0)
    assert committed["latest"] == "done"


_SUMMARY_VALUE = st.one_of(
    st.integers(-50, 50),
    st.floats(-50.0, 50.0, allow_nan=False, allow_infinity=False),
    st.just(None),
    st.just(float("nan")),
    st.just(float("inf")),
    st.just(float("-inf")),
    st.booleans(),
)
_SUMMARY_KEYS = ("k_min", "k_max", "k_mean", "k_last", "k_none")
_SUMMARY_REDUCERS = {
    "k_min": "min",
    "k_max": "max",
    "k_mean": "mean",
    "k_last": "last",
    "k_none": "none",
}
_SUMMARY_OP = st.one_of(
    st.tuples(
        st.just("log"),
        st.dictionaries(
            st.sampled_from(_SUMMARY_KEYS), _SUMMARY_VALUE, min_size=1, max_size=4
        ),
    ),
    st.tuples(
        st.just("manual_set"),
        st.sampled_from(_SUMMARY_KEYS + ("custom",)),
        st.one_of(st.integers(-20, 20), st.text("abc", min_size=1, max_size=4)),
    ),
    st.tuples(st.just("manual_del"), st.sampled_from(_SUMMARY_KEYS + ("custom",))),
    st.tuples(st.just("resume")),
    st.tuples(st.just("mutate_first"), st.integers(-30, 30)),
)


def _wire_normalize(value: Any) -> Any:
    if isinstance(value, float):
        if math.isnan(value):
            return "NaN"
        if math.isinf(value):
            return "Infinity" if value > 0 else "-Infinity"
    return value


def _oracle_summary(
    rows: list[dict[str, Any]],
    manual: dict[str, Any],
    deleted: set[str],
) -> dict[str, Any]:
    auto: dict[str, Any] = {}
    stats: dict[str, list[float]] = {}
    for row in rows:
        for key, raw_val in row.items():
            val = _wire_normalize(raw_val)
            reducer = _SUMMARY_REDUCERS.get(key, "last")
            if reducer == "none":
                auto.pop(key, None)
            elif reducer in ("min", "max", "mean"):
                if (
                    isinstance(val, (int, float))
                    and not isinstance(val, bool)
                    and math.isfinite(val)
                ):
                    nums = stats.setdefault(key, [])
                    nums.append(float(val))
                    if reducer == "min":
                        auto[key] = min(nums)
                    elif reducer == "max":
                        auto[key] = max(nums)
                    else:
                        auto[key] = sum(nums) / len(nums)
            else:
                auto[key] = val
    merged = {k: v for k, v in auto.items() if k not in deleted}
    merged.update(manual)
    return merged


@settings(max_examples=24, derandomize=True, deadline=None)
@given(ops=st.lists(_SUMMARY_OP, min_size=2, max_size=14))
def test_committed_summary_matches_reference_oracle(ops):
    """Differential oracle: committed_summary across logs, overrides, deletes, resumes, and SQL mutations."""
    project = f"sum-oracle-{uuid4().hex}"
    rid = "run"
    rows: list[dict[str, Any]] = []
    manual: dict[str, Any] = {}
    deleted: set[str] = set()

    run = _offline_run(project, rid)
    for key, reducer in _SUMMARY_REDUCERS.items():
        run.define_metric(key, summary=reducer)

    try:
        for op in ops:
            kind = op[0]
            if kind == "log":
                payload = op[1]
                run.log(payload)
                rows.append(dict(payload))
                for key, raw_val in payload.items():
                    reducer = _SUMMARY_REDUCERS[key]
                    val = _wire_normalize(raw_val)
                    if reducer == "none":
                        manual.pop(key, None)
                    elif reducer in ("min", "max", "mean"):
                        if (
                            isinstance(val, (int, float))
                            and not isinstance(val, bool)
                            and math.isfinite(val)
                        ):
                            manual.pop(key, None)
                            deleted.discard(key)
                    else:
                        manual.pop(key, None)
                        deleted.discard(key)
            elif kind == "manual_set":
                key, val = op[1], op[2]
                run.summary[key] = val
                manual[key] = val
                deleted.discard(key)
            elif kind == "manual_del":
                key = op[1]
                if key in run.summary:
                    del run.summary[key]
                    manual.pop(key, None)
                    deleted.add(key)
            elif kind == "resume":
                run.finish()
                run = _offline_run(project, rid, resume="must")
            elif kind == "mutate_first" and rows:
                new_val = op[1]
                run.finish()
                with storage.db(project) as conn:
                    first = conn.execute(
                        "SELECT id, metrics FROM metrics WHERE run_id=? ORDER BY id LIMIT 1",
                        (rid,),
                    ).fetchone()
                    assert first is not None
                    doc = json.loads(first["metrics"])
                    doc["k_min"] = new_val
                    conn.execute(
                        "UPDATE metrics SET metrics=? WHERE id=?",
                        (json.dumps(doc), first["id"]),
                    )
                rows[0]["k_min"] = new_val
                run = _offline_run(project, rid, resume="must")
    finally:
        run.finish()

    expected = _oracle_summary(rows, manual, deleted)
    actual = tracking.run_detail(project, rid)["summary"]
    assert set(actual) == set(expected)
    for key, exp_val in expected.items():
        if isinstance(exp_val, float):
            assert actual[key] == pytest.approx(exp_val)
        else:
            assert actual[key] == exp_val


# ---------------------------------------------------------------------------
# Metric history, streaming chunk-minmax, and disk-cache differential oracles
# ---------------------------------------------------------------------------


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


_MIXED_METRIC_VAL = st.one_of(
    st.floats(-500.0, 500.0, allow_nan=False, allow_infinity=False),
    st.just(None),
    st.just("NaN"),
    st.just("Infinity"),
    st.just("-Infinity"),
)


@settings(max_examples=20, derandomize=True, deadline=None)
@given(
    values=st.lists(_MIXED_METRIC_VAL, min_size=40, max_size=90),
    budget=st.integers(6, 20),
    split_ratio=st.floats(0.4, 0.8),
)
def test_streaming_and_disk_cache_match_exact_oracle(values, budget, split_ratio):
    """Streaming chunk-minmax, disk-cache reload, non-finite values, and incremental append parity."""
    mp = pytest.MonkeyPatch()
    mp.setattr(tracking, "_STREAMING_RUN_THRESHOLD", 24)
    mp.setattr(metric_projection, "STREAMING_RAW_THRESHOLD", 16)
    mp.setattr(metric_projection, "SERIES_CACHE_MAX_POINTS", 32)
    mp.setattr(tracking, "_SERIES_CACHE_MAX_POINTS", 32)
    try:
        project = f"stream-oracle-{uuid4().hex}"
        rows = [
            {"loss": v, "flag": (i % 2 == 0), "custom_x": i * 3}
            for i, v in enumerate(values)
        ]
        split = max(25, int(len(rows) * split_ratio))
        SQLiteStorage.bulk_log(
            project, "run", rows[:split], steps=list(range(split)), run_id="run"
        )

        # 1. Cold streaming build + publish to SQLite series-v3 cache.
        mem_res = tracking.metric_query(
            project, ["run"], ["loss", "flag"], max_points=budget
        )
        series_cache.flush()

        # 2. Clear in-memory LRU and force disk-cache reload; must match memory output identically.
        series_cache.clear_memory()
        disk_res = tracking.metric_query(
            project, ["run"], ["loss", "flag"], max_points=budget
        )
        assert {k: v for k, v in disk_res.items() if k != "read_at"} == {
            k: v for k, v in mem_res.items() if k != "read_at"
        }

        # 3. Append tail and re-query through incremental checkpoint path.
        if split < len(rows):
            SQLiteStorage.bulk_log(
                project,
                "run",
                rows[split:],
                steps=list(range(split, len(rows))),
                run_id="run",
            )
        final_res = tracking.metric_query(
            project, ["run"], ["loss", "flag"], max_points=budget
        )
        by_key = {s["metric_key"]: s for s in final_res["series"]}

        # Booleans must never leak as numeric 0/1.
        assert by_key["flag"]["points"] == []
        assert by_key["flag"]["original_count"] == 0

        loss = by_key["loss"]
        finite = [v for v in values if isinstance(v, float) and math.isfinite(v)]
        assert loss["original_count"] == len(values)
        assert len(loss["points"]) <= budget
        assert loss["statistics"]["count"] == len(finite)
        if finite:
            assert loss["statistics"]["min"] == pytest.approx(min(finite))
            assert loss["statistics"]["max"] == pytest.approx(max(finite))
            assert loss["statistics"]["mean"] == pytest.approx(
                sum(finite) / len(finite)
            )
            shown_finite = [p["y"] for p in loss["points"] if p["y"] is not None]
            assert min(shown_finite) == pytest.approx(min(finite))
            assert max(shown_finite) == pytest.approx(max(finite))
        else:
            assert loss["statistics"]["min"] is None
            assert loss["statistics"]["max"] is None
            assert loss["statistics"]["mean"] is None

        # Every returned point must match the exact input row at its step.
        steps = [p["step"] for p in loss["points"]]
        assert steps == sorted(set(steps))
        assert (steps[0], steps[-1]) == (0, len(values) - 1)
        for pt in loss["points"]:
            expected_raw = values[pt["step"]]
            if expected_raw in ("NaN", "Infinity", "-Infinity"):
                assert pt["y"] is None and pt.get("nonfinite") == expected_raw
            elif expected_raw is None:
                assert pt["y"] is None and "nonfinite" not in pt
            else:
                assert pt["y"] == pytest.approx(expected_raw)
    finally:
        series_cache.flush()
        mp.undo()


# ---------------------------------------------------------------------------
# Langfuse MCP Bench & MLflow search/query differential oracles
# ---------------------------------------------------------------------------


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


@settings(max_examples=18, derandomize=True, deadline=None)
@given(
    records=st.lists(
        st.tuples(
            st.sampled_from(["r1", "r2"]),
            st.integers(0, 6),
            st.one_of(st.none(), st.integers(0, 100)),
            st.sampled_from(["sql", "json", "rank", "join"]),
        ),
        min_size=3,
        max_size=24,
    ),
    threshold=st.integers(0, 100),
    page_size=st.integers(2, 7),
    descending=st.booleans(),
)
def test_tables_query_matches_reference_oracle(
    records, threshold, page_size, descending
):
    """Differential oracle for tables.query_tables: SQL fast-path, JSON filter/sort, and pagination."""
    project = f"tbl-oracle-{uuid4().hex}"
    by_run_step: dict[tuple[str, int], list[list[Any]]] = {}
    for idx, (rid, step, score, tag) in enumerate(records):
        by_run_step.setdefault((rid, step), []).append([f"s{idx}", score, tag])

    for rid in sorted({r for r, _ in by_run_step}):
        with _offline_run(project, rid) as run:
            for (r, step), rows in sorted(by_run_step.items()):
                if r == rid:
                    run.log(
                        {
                            "samples": trackio.Table(
                                columns=["sid", "score", "tag"], data=rows
                            )
                        },
                        step=step,
                    )

    # 1. SQL fast-path: search + step ordering + complete disjoint pagination.
    sql_seen: list[str] = []
    offset = 0
    expected_sql = [
        f"s{idx}" for idx, (_r, _st, _sc, tag) in enumerate(records) if "sql" in tag
    ]
    while True:
        page = tables.query_tables(
            project,
            keys=["samples"],
            search="sql",
            sort_by="step",
            descending=descending,
            limit=page_size,
            offset=offset,
        )
        assert page["total"] == len(expected_sql)
        sql_seen.extend(item["cells"]["sid"] for item in page["items"])
        if len(page["items"]) < page_size:
            break
        offset += page_size
    assert sorted(sql_seen) == sorted(expected_sql)
    assert len(sql_seen) == len(set(sql_seen))

    # 2. JSON cell filter + sort path: numeric >= threshold, nulls excluded by gte, ordered by score.
    expected_filtered = [
        (score, f"s{idx}")
        for idx, (_r, _st, score, _t) in enumerate(records)
        if score is not None and score >= threshold
    ]
    expected_scores = sorted((sc for sc, _ in expected_filtered), reverse=descending)
    filtered_items: list[dict[str, Any]] = []
    offset = 0
    while True:
        page = tables.query_tables(
            project,
            keys=["samples"],
            filters=[{"field": "score", "op": "gte", "value": str(threshold)}],
            sort_by="score",
            descending=descending,
            limit=page_size,
            offset=offset,
        )
        assert page["total"] == len(expected_filtered)
        filtered_items.extend(page["items"])
        if len(page["items"]) < page_size:
            break
        offset += page_size
    assert [item["cells"]["score"] for item in filtered_items] == expected_scores
    assert sorted(item["cells"]["sid"] for item in filtered_items) == sorted(
        sid for _, sid in expected_filtered
    )


@settings(max_examples=18, derandomize=True, deadline=None)
@given(
    ep_specs=st.lists(
        st.tuples(
            st.integers(0, 5),
            st.one_of(
                st.none(), st.floats(-1.0, 1.0, allow_nan=False, allow_infinity=False)
            ),
            st.sampled_from(["normal", "error"]),
            st.sampled_from(["alpha", "beta", "gamma"]),
        ),
        min_size=3,
        max_size=20,
    ),
    min_reward=st.floats(-1.0, 1.0, allow_nan=False, allow_infinity=False),
    page_size=st.integers(2, 6),
    descending=st.booleans(),
)
def test_episodes_and_runs_query_match_reference_oracle(
    ep_specs, min_reward, page_size, descending
):
    """MLflow-style search/filter/sort/pagination oracle for episodes.list_episodes and query_runs."""
    project = f"ep-oracle-{uuid4().hex}"
    for rid, lr, final_loss in [
        ("r1", 1e-4, 0.9),
        ("r2", 5e-4, 0.4),
        ("r3", 1e-3, 0.2),
    ]:
        with _offline_run(project, rid, config={"opt": {"lr": lr}}) as run:
            run.log({"loss": final_loss}, step=0)

    # Verify tracking.query_runs config filter + summary sort.
    qruns = tracking.query_runs(
        project,
        filters=[{"field": "config.opt.lr", "op": "gte", "value": 5e-4}],
        sort_by="summary.loss",
        descending=False,
    )
    assert qruns["total"] == 2
    assert [r["id"] for r in qruns["items"]] == ["r3", "r2"]

    # Seed episodes and verify SQL-pushed filter, search, nulls-last sort, and pagination.
    expected: list[tuple[float, str]] = []
    for idx, (step, reward, status, domain) in enumerate(ep_specs):
        sid = f"{domain}-{idx}"
        episodes.record_episode(
            project,
            "r1",
            step=step,
            sample_id=sid,
            reward=reward,
            status=status,
        )
        if status == "normal" and reward is not None and reward >= min_reward:
            expected.append((reward, sid))

    collected: list[dict[str, Any]] = []
    offset = 0
    while True:
        page = episodes.list_episodes(
            project,
            filters=[
                {"field": "status", "op": "eq", "value": "normal"},
                {"field": "reward", "op": "gte", "value": str(min_reward)},
            ],
            sort_by="reward",
            descending=descending,
            limit=page_size,
            offset=offset,
        )
        assert page["total"] == len(expected)
        collected.extend(page["items"])
        if len(page["items"]) < page_size:
            break
        offset += page_size

    assert len(collected) == len(expected)
    assert sorted(item["sample_id"] for item in collected) == sorted(
        sid for _, sid in expected
    )
    actual_rewards = [item["reward"] for item in collected]
    expected_rewards = sorted((r for r, _ in expected), reverse=descending)
    assert actual_rewards == pytest.approx(expected_rewards)


def test_comparison_handles_bulk_logged_bytes_configs():
    """SQLiteStorage.bulk_log stores config as UTF-8 bytes; comparison must decode it cleanly."""
    from visml import comparison

    project = f"cmp-bytes-{uuid4().hex[:8]}"
    for rid, lr in [("left", 1e-4), ("right", 2e-4)]:
        SQLiteStorage.bulk_log(
            project,
            rid,
            [{"loss": 0.5}],
            steps=[0],
            config={"lr": lr},
            run_id=rid,
        )
    diff = comparison.compare_runs(project, "left", "right", metric_keys=["loss"])
    assert diff["left"]["config"]["lr"] == 1e-4
    assert diff["right"]["config"]["lr"] == 2e-4
