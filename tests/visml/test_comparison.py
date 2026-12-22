import json
import subprocess

import pytest

import trackio
from visml import comparison, tracking
from visml.storage import db

PROJECT = "test-project"


def make_run(rid, seed, points, *, config=None, definition=True):
    run = trackio.init(
        project=PROJECT,
        id=rid,
        config={"seed": seed, **(config or {})},
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    if definition:
        run.define_metric("loss", step_metric="epoch", summary="mean")
    for epoch, loss in points:
        run.log({"epoch": epoch, "loss": loss})
    run.finish()
    return run


def group(*ids):
    result = tracking.save_group(PROJECT, "seeds", replicate_key="seed")
    for rid in ids:
        tracking.group_member(PROJECT, result["id"], rid)
    return result["id"]


def test_real_sdk_exact_alignment_and_summary():
    make_run("a", 1, [(0, 1), (1, 100), (2, 3)])
    make_run("b", 2, [(0, 3), (2, 5), (3, 80)])
    gid = group("a", "b")
    result = comparison.aggregate_group(
        PROJECT, gid, metric_keys=["loss"], x_axis="defined", max_points=1
    )
    metric = result["metrics"][0]
    assert metric["common_x_count"] == 2 and metric["truncated"]
    assert metric["points"] == [
        {"x": 0, "n": 2, "mean": 2, "std": pytest.approx(2**0.5), "min": 1, "max": 3}
    ]
    assert metric["coverage"][0]["excluded_noncommon_x"] == 1
    assert metric["stored_summary"]["n"] == 2
    assert len(result["replicates"]) == 2
    diff = comparison.compare_runs(
        PROJECT, "a", "b", metric_keys=["loss"], x_axis="defined", max_points=1
    )
    assert diff["metrics"][0]["left"]["mean"] == pytest.approx(104 / 3)
    assert diff["metrics"][0]["left"]["max"] == 100
    assert diff["metrics"][0]["delta_points"][0]["delta"] == 2
    assert any(d["key"] == "seed" for d in diff["config_diff"])


@pytest.mark.parametrize(
    "issue",
    [
        "duplicate_seed",
        "missing_seed",
        "config_conflict",
        "unknown_definition",
        "different_definition",
        "duplicate_x",
    ],
)
def test_aggregation_rejects_ambiguous_replicates(issue):
    make_run("a", 1, [(0, 1)])
    make_run(
        "b",
        1 if issue == "duplicate_seed" else 2,
        [(0, 2), (0, 3)] if issue == "duplicate_x" else [(0, 2)],
        config={"lr": 1} if issue == "config_conflict" else None,
        definition=issue != "unknown_definition",
    )
    if issue in ("missing_seed", "different_definition"):
        with db(PROJECT) as conn:
            if issue == "missing_seed":
                conn.execute("UPDATE configs SET config='{}' WHERE run_id='b'")
            else:
                conn.execute(
                    "UPDATE vis_run_state SET metric_defs=? WHERE run_id='b'",
                    (json.dumps({"loss": {"step_metric": "epoch", "summary": "max"}}),),
                )
    with pytest.raises(ValueError):
        comparison.aggregate_group(
            PROJECT, group("a", "b"), metric_keys=["loss"], x_axis="defined"
        )


def test_definition_unknown_diff_and_missing_vs_null():
    make_run("a", 1, [(0, 1)], config={"optional": None}, definition=False)
    make_run("b", 2, [(0, 3)], definition=False)
    result = comparison.compare_runs(PROJECT, "a", "b", metric_keys=["loss", "absent"])
    assert result["metrics"][0]["definition_status"] == "unknown"
    assert result["metrics"][0]["delta_points"] == []
    assert result["metrics"][1]["left"]["n"] == 0
    cfg = next(d for d in result["config_diff"] if d["key"] == "optional")
    assert cfg["left_present"] and not cfg["right_present"]


def test_three_runs_no_fill_and_single_seed():
    make_run("a", 1, [(0, 1), (1, 9)])
    make_run("b", 2, [(0, 2)])
    make_run("c", 3, [(0, 3), (2, 8)])
    result = comparison.aggregate_group(
        PROJECT, group("a", "b", "c"), metric_keys=["loss"], x_axis="defined"
    )
    assert result["metrics"][0]["points"] == [
        {"x": 0, "n": 3, "mean": 2, "std": 1, "min": 1, "max": 3}
    ]


def test_raw_budget_fails_not_truncates(monkeypatch):
    make_run("a", 1, [(i, i) for i in range(5)])
    monkeypatch.setattr(comparison, "MAX_ROWS", 2)
    with pytest.raises(ValueError, match="Raw row budget"):
        comparison.compare_runs(PROJECT, "a", "a", metric_keys=["loss"])


def test_nonfinite_and_missing_axis_are_explicit():
    make_run("a", 1, [(0, 1)])
    make_run("b", 2, [(0, 3)])
    with db(PROJECT) as conn:
        conn.execute(
            "UPDATE metrics SET metrics=? WHERE run_id='b'", (json.dumps({"loss": 3}),)
        )
    result = comparison.aggregate_group(
        PROJECT, group("a", "b"), metric_keys=["loss"], x_axis="defined"
    )
    metric = result["metrics"][0]
    assert metric["points"] == []
    assert metric["coverage"][1]["invalid_or_missing_axis"] == 1


def git(repo, *args):
    return subprocess.check_output(["git", "-C", str(repo), *args], text=True).strip()


def test_historical_code_allowed_only_and_no_external_diff(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    repo.mkdir()
    git(repo, "init", "-q")
    git(repo, "config", "user.email", "test@example.invalid")
    git(repo, "config", "user.name", "test")
    path = repo / "train.py"
    path.write_text("old\n")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "one")
    first = git(repo, "rev-parse", "HEAD")
    path.write_text("new\n")
    git(repo, "commit", "-qam", "two")
    second = git(repo, "rev-parse", "HEAD")
    make_run("a", 1, [(0, 1)])
    make_run("b", 2, [(0, 2)])
    with db(PROJECT) as conn:
        for rid, commit in [("a", first), ("b", second)]:
            source = json.dumps(
                {
                    "repo": str(repo),
                    "commit": commit,
                    "dirty": False,
                    "capture_status": "complete",
                }
            )
            conn.execute(
                "UPDATE vis_run_state SET provenance=? WHERE run_id=?", (source, rid)
            )
            conn.execute(
                "UPDATE vis_run_attempts SET provenance=? WHERE run_id=?", (source, rid)
            )

    def query():
        return comparison.compare_runs(
            PROJECT, "a", "b", metric_keys=["loss"], include_code=True
        )

    assert query()["code"]["status"] == "repo_not_allowed"
    tracking.update_project(PROJECT, {"repo": str(repo)})
    monkeypatch.setenv("GIT_EXTERNAL_DIFF", "/does/not/exist")
    path.write_text("working tree must not be read\n")
    result = query()["code"]
    assert result["status"] == "available"
    assert "+new" in result["diff"] and "working tree" not in result["diff"]
    with db(PROJECT) as conn:
        conn.execute(
            "UPDATE vis_run_state SET provenance=? WHERE run_id='b'",
            (
                json.dumps(
                    {
                        "repo": str(repo),
                        "commit": second,
                        "dirty": True,
                        "capture_status": "complete",
                        "mixed_source_history": True,
                    }
                ),
            ),
        )
    result = query()["code"]
    assert result["status"] == "untrusted_version"
    assert "dirty" in result["right_flags"] and "mixed" in result["right_flags"]


def test_comparison_does_not_write():
    from visml.storage import project_path

    make_run("a", 1, [(0, 1)])
    db_file = project_path(PROJECT)
    st_before = db_file.stat()
    with db(PROJECT, readonly=True) as conn:
        tables = {
            r[0]
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert "vis_query_cache" not in tables
        version_before = conn.execute("PRAGMA data_version").fetchone()[0]
    comparison.compare_runs(PROJECT, "a", "a", metric_keys=["loss"])
    st_after = db_file.stat()
    assert (st_after.st_mtime_ns, st_after.st_size) == (
        st_before.st_mtime_ns,
        st_before.st_size,
    )
    with db(PROJECT, readonly=True) as conn:
        assert conn.execute("PRAGMA data_version").fetchone()[0] == version_before


def test_different_definitions_suppress_deltas():
    make_run("a", 1, [(0, 1)])
    make_run("b", 2, [(0, 3)])
    with db(PROJECT) as conn:
        conn.execute(
            "UPDATE vis_run_state SET metric_defs=? WHERE run_id='b'",
            (json.dumps({"loss": {"step_metric": "epoch", "summary": "max"}}),),
        )
    metric = comparison.compare_runs(PROJECT, "a", "b", metric_keys=["loss"])[
        "metrics"
    ][0]
    assert metric["definition_status"] == "different"
    assert metric["delta_points"] == []
    assert metric["stored_summary"]["delta"] is None


def test_shared_producers_are_not_replicates():
    run = trackio.init(
        project=PROJECT,
        id="shared",
        config={"seed": 7},
        settings=trackio.Settings(
            mode="shared", disable_git=True, x_disable_stats=True, x_label="main"
        ),
    )
    run.define_metric("loss", step_metric="epoch", summary="mean")
    run.log({"epoch": 0, "loss": 1})
    run.finish()
    gid = group("shared")
    result = comparison.aggregate_group(
        PROJECT, gid, metric_keys=["loss"], x_axis="defined"
    )
    assert len(result["replicates"]) == 1
    assert result["metrics"][0]["points"][0]["n"] == 1
    assert result["metrics"][0]["points"][0]["std"] is None
    with db(PROJECT) as conn:
        conn.execute(
            "UPDATE vis_run_producers SET config=? WHERE run_id='shared'",
            (json.dumps({"seed": 99}),),
        )
    with pytest.raises(ValueError, match="Producer replicate definition conflict"):
        comparison.aggregate_group(PROJECT, gid, metric_keys=["loss"])


def test_output_limit_and_duplicate_x_fail_closed(monkeypatch):
    make_run("a", 1, [(0, 1), (0, 2)])
    with pytest.raises(ValueError, match="Duplicate x"):
        comparison.compare_runs(
            PROJECT, "a", "a", metric_keys=["loss"], x_axis="defined"
        )
    monkeypatch.setattr(comparison, "MAX_OUTPUT_BYTES", 1)
    with pytest.raises(ValueError, match="Output budget"):
        comparison.compare_runs(PROJECT, "a", "a", metric_keys=["loss"], x_axis="step")


def test_long_run_downsampling_preserves_late_collapse_and_supports_x_range():
    make_run("base", 1, [(i, 0.8) for i in range(1500)])
    make_run(
        "cand",
        2,
        [(i, 0.8 if i < 1200 else 0.1) for i in range(1500)],
    )
    gid = group("base", "cand")

    diff = comparison.compare_runs(
        PROJECT,
        "base",
        "cand",
        metric_keys=["loss"],
        x_axis="defined",
        max_points=200,
    )
    m_diff = diff["metrics"][0]
    assert m_diff["common_x_count"] == 1500
    assert m_diff["total_common_x_count"] == 1500
    assert m_diff["x_bounds"] == [0, 1499]
    assert m_diff["downsampled"] is True
    assert len(m_diff["delta_points"]) <= 200
    assert m_diff["delta_points"][0]["x"] == 0
    assert m_diff["delta_points"][-1]["x"] == 1499
    assert m_diff["final_common"]["delta"] == pytest.approx(-0.7)
    assert min(pt["delta"] for pt in m_diff["delta_points"]) == pytest.approx(-0.7)
    assert m_diff["delta_summary"]["min"] == pytest.approx(-0.7)
    assert m_diff["delta_summary"]["mean"] == pytest.approx((-0.7 * 300) / 1500)

    ranged_diff = comparison.compare_runs(
        PROJECT,
        "base",
        "cand",
        metric_keys=["loss"],
        x_axis="defined",
        max_points=200,
        x_range=[1195, 1205],
    )
    rm = ranged_diff["metrics"][0]
    assert rm["common_x_count"] == 11
    assert rm["total_common_x_count"] == 1500
    assert rm["x_bounds"] == [1195, 1205]
    assert rm["downsampled"] is False
    assert rm["delta_points"][0]["delta"] == pytest.approx(0.0)
    assert rm["delta_points"][-1]["delta"] == pytest.approx(-0.7)

    agg = comparison.aggregate_group(
        PROJECT,
        gid,
        metric_keys=["loss"],
        x_axis="defined",
        max_points=200,
    )
    m_agg = agg["metrics"][0]
    assert m_agg["common_x_count"] == 1500
    assert m_agg["x_bounds"] == [0, 1499]
    assert m_agg["downsampled"] is True
    assert m_agg["points"][-1]["x"] == 1499
    assert m_agg["final_common"]["mean"] == pytest.approx(0.45)
    assert min(pt["mean"] for pt in m_agg["points"]) == pytest.approx(0.45)
    assert m_agg["mean_summary"]["min"] == pytest.approx(0.45)


def test_flat_mean_preserves_seed_spread_and_exact_peak_under_tiny_budget():
    for seed, rid in enumerate(("left", "right")):
        make_run(rid, seed, [(i, seed if i == 62 else 0.5) for i in range(100)])
    gid = group("left", "right")
    for budget in [1, 3, 20]:
        metric = comparison.aggregate_group(
            PROJECT, gid, metric_keys=["loss"], x_axis="defined", max_points=budget
        )["metrics"][0]
        points = metric["points"]
        assert len(points) <= budget
        assert metric["peak_std"]["x"] == 62
        assert metric["peak_std"]["std"] == pytest.approx(0.5**0.5)
        if budget >= 3:
            assert metric["peak_std"] in points
            assert (points[0]["x"], points[-1]["x"]) == (0, 99)


def test_sampling_metadata_and_exact_statistics_are_independent_of_budget():
    for seed, rid in enumerate(("a", "b")):
        make_run(rid, seed, [(i, seed if i in (3, 6) else 0.5) for i in range(50)])
    gid = group("a", "b")

    def fetch(budget):
        return comparison.aggregate_group(
            PROJECT, gid, metric_keys=["loss"], x_axis="defined", max_points=budget
        )["metrics"][0]

    full = fetch(50)
    for budget in (1, 2, 3, 30, 50, 100):
        metric = fetch(budget)
        assert metric["sampling"] == {
            "method": "adaptive_band_v1",
            "original_count": 50,
            "returned_count": min(50, budget),
            "budget": budget,
            "downsampled": budget < 50,
        }
        assert all(
            metric[k] == full[k]
            for k in ("peak_std", "mean_summary", "final_common", "coverage")
        )
        assert all(p in full["points"] for p in metric["points"])
        if budget >= 30:
            assert {3, 6} <= {p["x"] for p in metric["points"]}


def test_partial_metrics_mode_isolates_ineligible_metrics_while_preserving_strict_default():
    for seed, rid in enumerate(("s0", "s1")):
        run = trackio.init(
            project=PROJECT,
            id=rid,
            config={"seed": seed, "lr": 1e-3},
            auto_log_cpu=False,
            auto_log_gpu=False,
        )
        run.define_metric("reward", step_metric="epoch", summary="max")
        run.define_metric("train/loss", step_metric="epoch", summary="min")
        for ep in range(1, 5):
            run.log(
                {
                    "epoch": ep,
                    "reward": ep * 10 + seed,
                    "train/loss": 1.0 / ep + seed * 0.1,
                }
            )
        run.finish()
    gid = group("s0", "s1")

    # Strict default API rejects unknown/undefined `epoch` metric.
    with pytest.raises(ValueError, match="Unknown/different metric definitions: epoch"):
        comparison.aggregate_group(
            PROJECT, gid, metric_keys=["reward", "epoch", "train/loss"], x_axis="step"
        )

    # Explicit partial_metrics mode returns eligible metrics identically and reports skipped ones.
    solo = comparison.aggregate_group(
        PROJECT, gid, metric_keys=["reward", "train/loss"], x_axis="step"
    )
    partial = comparison.aggregate_group(
        PROJECT,
        gid,
        metric_keys=["reward", "epoch", "train/loss"],
        x_axis="step",
        partial_metrics=True,
    )
    assert partial["metrics"] == solo["metrics"]
    assert len(partial["skipped_metrics"]) == 1
    assert partial["skipped_metrics"][0]["metric_key"] == "epoch"
    assert (
        "Unknown/different metric definitions"
        in partial["skipped_metrics"][0]["reason"]
    )

    # Group-level errors (e.g. non-replicate config mismatch) still fail the whole request.
    run_bad = trackio.init(
        project=PROJECT,
        id="s2",
        config={"seed": 2, "lr": 2e-3},
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    run_bad.log({"reward": 1})
    run_bad.finish()
    bad_gid = tracking.save_group(PROJECT, "seeds-mismatch", replicate_key="seed")["id"]
    tracking.update_group_runs(PROJECT, bad_gid, add=["s0", "s2"])
    with pytest.raises(ValueError, match="Replicate definition conflict"):
        comparison.aggregate_group(
            PROJECT, bad_gid, metric_keys=["reward"], partial_metrics=True
        )
