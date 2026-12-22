import pytest

from visml import comparison


@pytest.mark.parametrize("channel", ["mean", "std", "single"])
def test_nearby_seed_peaks_share_remaining_budget(channel):
    points = [
        {
            "x": i,
            "mean": 0.5 if channel == "std" else {3: 1, 6: 0.9}.get(i, 0),
            "std": None
            if channel == "single"
            else int(channel == "std" and i in (3, 6)),
        }
        for i in range(1500)
    ]
    sample = comparison._sample_seed_band(points, 1000)
    assert {0, 3, 6, 1499} <= {p["x"] for p in sample}
    assert len(sample) == 1000
    assert sample == comparison._sample_seed_band(points, 1000)


def test_seed_band_global_anchors_and_small_budgets():
    points = [
        {
            "x": i**2,
            "mean": {5: -9, 6: 9, 7: -8, 8: 8}.get(i, 0),
            "std": {4: 7, 7: 6, 8: 6}.get(i, 0),
        }
        for i in range(50)
    ]
    for budget in range(1, 52):
        sample = comparison._sample_seed_band(points, budget)
        assert len(sample) == min(budget, len(points))
        assert sample[0] is points[0]
        assert all(a["x"] < b["x"] for a, b in zip(sample, sample[1:]))
        if budget >= 2:
            assert sample[-1] is points[-1]
        if budget >= 3:
            assert points[4] in sample
        if budget >= 7:
            assert all(p in sample for p in points[4:9])


def test_seed_interpolation_uses_observed_x_and_normalizes_channels():
    # Index interpolation would see a large deviation at x=2 on a straight line.
    points = [
        {"x": x, "mean": 1e10 * x, "std": {1: 1e-9, 502: 9e-10}.get(x, 0)}
        for x in (0, 1, 2, 500, 502, 504, 1000)
    ]
    assert [p["x"] for p in comparison._sample_seed_band(points, 5)] == [
        0,
        1,
        2,
        502,
        1000,
    ]


def test_seed_constant_and_oscillating_large_input():
    for amplitude in (0, 1e308):
        points = [
            {"x": i, "mean": (-1 if i % 2 else 1) * amplitude, "std": amplitude}
            for i in range(20000)
        ]
        sample = comparison._sample_seed_band(points, 400)
        assert len(sample) == 400
        assert any(9000 <= p["x"] <= 11000 for p in sample)
        assert sample == comparison._sample_seed_band(points, 400)


def test_mixed_float_integer_coordinates_remain_distinct():
    # SQLite can return REAL and INTEGER on the same defined axis.
    start = 2**58
    points = [
        {
            "x": float(start) if i == 0 else start + i,
            "mean": float(start) if i == 0 else start + i,
            "std": 0,
        }
        for i in range(20)
    ]
    sample = comparison._sample_seed_band(points, 8)
    assert len(sample) == 8
    assert sample[-1] is points[-1]


def test_mixed_float_integer_nonzero_span_preserves_interior_precision():
    base = 2**58
    assert comparison._unit_channel([base - 10, float(base), base + 10]) == [
        0.0,
        0.5,
        1.0,
    ]
    pts = [
        {"x": base - 10, "mean": 0.0, "std": 0.0},
        {"x": float(base), "mean": 10.0, "std": 0.0},
        {"x": base + 5, "mean": 16.0, "std": 0.0},
        {"x": base + 10, "mean": 20.0, "std": 0.0},
    ]
    sample = comparison._sample_seed_band(pts, 3)
    assert [p["x"] for p in sample] == [base - 10, base + 5, base + 10]


def test_cli_and_http_aggregate_partial_metrics(isolated_storage, capsys):
    import json

    from starlette.testclient import TestClient

    import trackio
    from visml import app as visml_app
    from visml import cli, tracking

    for rid, seed in (("s1", 1), ("s2", 2)):
        with trackio.init(
            project="agg-http",
            id=rid,
            group="g",
            config={"lr": 1e-4, "seed": seed},
            settings=trackio.Settings(disable_git=True),
        ) as run:
            trackio.define_metric("loss", step_metric="gstep", summary="min")
            for step in range(4):
                trackio.log(
                    {
                        "gstep": step * 10,
                        "loss": 1.0 + seed * 0.1 - step * 0.1,
                        "undef": float(step),
                    }
                )
            run.flush()

    gid = tracking.groups("agg-http")[0]["id"]
    tracking.save_group("agg-http", "g", id=gid, replicate_key="seed")

    # Offline CLI --partial-metrics
    capsys.readouterr()
    rc = cli.main(
        [
            "--data-dir",
            isolated_storage,
            "aggregate",
            "agg-http",
            gid,
            "--keys",
            "loss,undef",
            "--axis",
            "defined",
            "--partial-metrics",
            "--offline",
        ]
    )
    assert rc == 0
    cli_out = json.loads(capsys.readouterr().out)
    assert [m["metric_key"] for m in cli_out["metrics"]] == ["loss"]
    assert [s["metric_key"] for s in cli_out["skipped_metrics"]] == ["undef"]

    # HTTP /api/vis/v1/groups/{g}/aggregate with partial_metrics=True
    client = TestClient(visml_app.create_app())
    resp = client.post(
        f"/api/vis/v1/projects/agg-http/groups/{gid}/aggregate",
        json={
            "metric_keys": ["loss", "undef"],
            "x_axis": "defined",
            "partial_metrics": True,
        },
        headers={"Host": "127.0.0.1:7861"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert [m["metric_key"] for m in body["metrics"]] == ["loss"]
    assert [s["metric_key"] for s in body["skipped_metrics"]] == ["undef"]
