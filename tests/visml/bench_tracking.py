"""Opt-in offline workloads for make benchmark. See docs/development/BENCHMARKS.md."""

from concurrent.futures import ThreadPoolExecutor
from itertools import count
from math import ceil

import pytest
from starlette.testclient import TestClient

import trackio
from trackio.sqlite_storage import SQLiteStorage
from visml import series_cache, tables, tracking
from visml.app import API, create_app

HISTORY = 50_000
STRIDE = 250
BUDGET = 256


def measure(
    benchmark, operation, check, *, rounds, setup=None, units=1, unit="queries"
):
    """Time one operation per sample. Validate every result outside the timed region."""
    result = None

    def timed():
        nonlocal result
        result = operation()

    def verify():
        nonlocal result
        check(result)
        result = None

    benchmark.pedantic(timed, setup=setup, teardown=verify, rounds=rounds)
    stats = benchmark.stats
    assert stats and stats["rounds"] == rounds, (
        "Benchmark timing disabled or incomplete"
    )
    benchmark.extra_info.update(
        unit=unit, units_per_round=units, throughput=units * stats["ops"]
    )
    if rounds >= 100:
        benchmark.extra_info["p95_ms"] = (
            sorted(stats["data"])[ceil(0.95 * rounds) - 1] * 1000
        )


def start(project):
    return trackio.init(
        project=project,
        id="run",
        name="run",
        auto_log_cpu=False,
        auto_log_gpu=False,
        settings=trackio.Settings(disable_git=True),
    )


@pytest.mark.parametrize("profile", ["empty", "scalars", "tables"])
def test_sdk(benchmark, profile):
    # Single-writer adaptations of wandb/tools/bench v1 profiles.
    projects = count()
    if profile == "scalars":
        payloads = [
            {f"m{i}": float(step + i) for i in range(100)} for step in range(100)
        ]
    elif profile == "tables":
        payloads = [
            {
                f"t{i}": trackio.Table(columns=["score"], data=[[step + i]])
                for i in range(20)
            }
            for step in range(10)
        ]
    else:
        payloads = []

    def write():
        project = f"sdk-{next(projects)}"
        with start(project) as run:
            for step, payload in enumerate(payloads):
                run.log(payload, step=step)
        return project

    def verify(project):
        detail = tracking.run_detail(project, "run")
        assert detail["row_count"] == len(payloads)
        if profile == "scalars":
            assert {
                m["key"]: m["count"]
                for m in tracking.catalog(project)
                if m["key"].startswith("m")
            } == {f"m{i}": 100 for i in range(100)}
        elif profile == "tables":
            assert tables.query_tables(project, limit=1)["total"] == 200

    units, unit = {
        "empty": (1, "runs"),
        "scalars": (10000, "scalars"),
        "tables": (200, "tables"),
    }[profile]
    measure(benchmark, write, verify, rounds=10, units=units, unit=unit)


def append(project, first, end, run_id="run"):
    rows = [
        {"loss": i % 101, **({"score": i} if i % STRIDE == 0 else {})}
        for i in range(first, end)
    ]
    receipt = SQLiteStorage.bulk_log(
        project, run_id, rows, steps=list(range(first, end)), run_id=run_id
    )
    assert receipt["inserted_count"] == end - first


def query(project):
    return tracking.metric_query(
        project, ["run"], ["loss", "score"], max_points=BUDGET
    )["series"]


def check_series(series, size):
    dense, sparse = series
    assert (dense["metric_key"], sparse["metric_key"]) == ("loss", "score")
    assert dense["original_count"] == dense["statistics"]["count"] == size
    assert dense["statistics"]["min"] == 0 and dense["statistics"]["max"] == 100
    points = dense["points"]
    assert dense["downsampled"] and len(points) <= BUDGET
    assert {0, 100} <= {p["y"] for p in points}
    assert points[0]["step"] == 0 and points[-1]["step"] == size - 1
    assert all(p["y"] == p["step"] % 101 for p in points)
    assert [(p["step"], p["y"]) for p in sparse["points"]] == [
        (i, i) for i in range(0, size, STRIDE)
    ]


@pytest.mark.parametrize("mode", ["cold", "warm", "append", "four-readers"])
def test_metrics(benchmark, mode):
    projects = count()
    project = "history"
    size = HISTORY

    def setup():
        nonlocal project, size
        if mode == "cold":
            project = f"new-{next(projects)}"
            append(project, 0, HISTORY)
        elif mode == "append":
            append(project, size, size + 10)
            size += 10

    if mode != "cold":
        append(project, 0, HISTORY)
        check_series(query(project), HISTORY)
        series_cache.flush()

    def verify(results):
        assert len(results) == readers
        for series in results:
            check_series(series, size)
        series_cache.flush()

    readers = 4 if mode == "four-readers" else 1
    benchmark.extra_info.update(history=HISTORY, readers=readers, max_points=BUDGET)
    with ThreadPoolExecutor(max_workers=readers) as pool:

        def read():
            if readers == 1:
                return [query(project)]
            return list(pool.map(query, [project] * readers))

        measure(
            benchmark,
            read,
            verify,
            rounds=5 if mode == "cold" else 100,
            setup=setup,
            units=readers,
        )


def test_rollout_page(benchmark):
    with start("rollouts") as run:
        for step in range(100):
            rows = [[step * 100 + i] for i in range(100)]
            run.log({"samples": trackio.Table(columns=["score"], data=rows)}, step=step)

    def read():
        return tables.query_tables(
            "rollouts",
            keys=["samples"],
            limit=50,
            offset=100,
            filters=[{"field": "score", "op": "gte", "value": "5000"}],
            sort_by="score",
            descending=True,
        )

    def verify(page):
        assert page["total"] == 5000
        assert [item["cells"]["score"] for item in page["items"]] == list(
            range(9899, 9849, -1)
        )

    verify(read())
    measure(benchmark, read, verify, rounds=100)


def test_metrics_api(benchmark):
    run_ids = [f"run-{i}" for i in range(8)]
    for rid in run_ids:
        append("compare", 0, 5000, rid)
    body = {"run_ids": run_ids, "metric_keys": ["loss", "score"], "max_points": BUDGET}
    with TestClient(create_app(lock=False, allowed_hosts=["testserver"])) as client:

        def read():
            return client.post(f"{API}/projects/compare/metrics/query", json=body)

        def verify(response):
            assert response.status_code == 200
            series = response.json()["series"]
            assert len(series) == 2 * len(run_ids)
            for rid in run_ids:
                check_series([item for item in series if item["run_id"] == rid], 5000)

        verify(read())
        series_cache.flush()
        measure(benchmark, read, verify, rounds=100, unit="requests")
