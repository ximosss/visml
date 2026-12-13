"""Opt-in offline workloads for make benchmark (tracking-v3).

See docs/development/BENCHMARKS.md for methodology, scope, and provenance.
"""

from __future__ import annotations

import gc
import os
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from itertools import count
from math import ceil
from pathlib import Path

import pytest
from starlette.testclient import TestClient

import trackio
from trackio.sqlite_storage import SQLiteStorage
from visml import comparison, episodes, series_cache, subscriptions, tables, tracking
from visml.app import API, create_app

HISTORY = 50_000
STRIDE = 250
BUDGET = 256
MULTI_RUNS = 50
MULTI_STEPS = 500
MULTI_METRICS = 10
WIDE_STEPS = 5_000
WIDE_METRICS = 200
LARGE_PROMPT = (
    "You are an expert SQL assistant. Given the following database schema with "
    "orders, customers, line_items, and shipping_events tables, synthesize a valid "
    "SQLite query that computes rolling 30-day cohort retention. "
) * 8
LARGE_REASONING = (
    "Step 1: inspect foreign keys between orders.customer_id and customers.id. "
    "Step 2: filter completed orders and compute first_order_date via window MIN. "
    "Step 3: aggregate retention buckets and verify null handling. "
) * 10
LARGE_SQL = (
    "SELECT c.region, COUNT(DISTINCT o.customer_id) AS active_users "
    "FROM orders o JOIN customers c ON o.customer_id = c.id "
    "WHERE o.status = 'completed' GROUP BY c.region ORDER BY active_users DESC;"
)


def measure(
    benchmark,
    operation,
    check,
    *,
    rounds,
    warmup_rounds=0,
    setup=None,
    units=1,
    unit="queries",
):
    """Time one operation per sample. Validate results and run GC outside timed region."""
    result = None

    def timed():
        nonlocal result
        result = operation()

    def verify():
        nonlocal result
        check(result)
        result = None
        # Collect garbage created by check()/setup() so it does not stall the next timed round.
        gc.collect()

    benchmark.pedantic(
        timed,
        setup=setup,
        teardown=verify,
        rounds=rounds,
        warmup_rounds=warmup_rounds,
    )
    stats = benchmark.stats
    assert stats and stats["rounds"] == rounds, (
        "Benchmark timing disabled or incomplete"
    )
    median_s = stats["median"]
    benchmark.extra_info.update(
        unit=unit,
        units_per_round=units,
        throughput=units * stats["ops"],
        throughput_median=(units / median_s) if median_s > 0 else 0.0,
        median_ms=median_s * 1000,
        iqr_ms=stats["iqr"] * 1000,
    )
    if rounds >= 50:
        ordered = sorted(stats["data"])
        benchmark.extra_info["p95_ms"] = ordered[ceil(0.95 * rounds) - 1] * 1000
    if rounds >= 100:
        ordered = sorted(stats["data"])
        benchmark.extra_info["p99_ms"] = ordered[ceil(0.99 * rounds) - 1] * 1000


def start(project, run_id="run", **kwargs):
    return trackio.init(
        project=project,
        id=run_id,
        name=run_id,
        auto_log_cpu=False,
        auto_log_gpu=False,
        settings=trackio.Settings(disable_git=True),
        **kwargs,
    )


# ---------------------------------------------------------------------------
# Category A: SDK Write Path (W&B load profiles + hot-loop + multiprocess)
# ---------------------------------------------------------------------------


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
        project = f"sdk-{profile}-{next(projects)}"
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
        "scalars": (10_000, "scalars"),
        "tables": (200, "tables"),
    }[profile]
    measure(
        benchmark, write, verify, rounds=10, warmup_rounds=1, units=units, unit=unit
    )


def test_sdk_log_loop(benchmark):
    """Training-loop blocking overhead of 1,000 run.log() calls (init/finish outside timer)."""
    projects = count()
    steps = 1_000
    width = 20
    payloads = [
        {f"m{i}": float(step + i) for i in range(width)} for step in range(steps)
    ]
    active_run = None
    active_project = ""

    def setup():
        nonlocal active_run, active_project
        active_project = f"sdk-loop-{next(projects)}"
        active_run = start(active_project)

    def log_loop():
        assert active_run is not None
        for step, payload in enumerate(payloads):
            active_run.log(payload, step=step)
        return active_project

    def verify(project):
        nonlocal active_run
        assert active_run is not None
        active_run.finish()
        active_run = None
        assert tracking.run_detail(project, "run")["row_count"] == steps

    measure(
        benchmark,
        log_loop,
        verify,
        rounds=20,
        warmup_rounds=1,
        setup=setup,
        units=steps * width,
        unit="scalars",
    )


def test_sdk_multiprocess(benchmark):
    """4 concurrent OS processes logging 250 steps x 10 scalars each to one SQLite project."""
    projects = count()
    workers = 4
    steps = 250
    width = 10
    worker_code = (
        "import sys, trackio\n"
        "project, rid, steps, width = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])\n"
        "with trackio.init(project=project, id=rid, name=rid, auto_log_cpu=False, "
        "auto_log_gpu=False, settings=trackio.Settings(disable_git=True)) as run:\n"
        "    for step in range(steps):\n"
        "        run.log({f'm{i}': float(step + i) for i in range(width)}, step=step)\n"
    )

    def write_parallel():
        project = f"sdk-mp-{next(projects)}"
        procs = [
            subprocess.Popen(
                [
                    sys.executable,
                    "-c",
                    worker_code,
                    project,
                    f"w{idx}",
                    str(steps),
                    str(width),
                ],
                env=dict(os.environ),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            for idx in range(workers)
        ]
        for proc in procs:
            _out, err = proc.communicate(timeout=60)
            assert proc.returncode == 0, err.decode()
        return project

    def verify(project):
        rows = tracking.runs(project)
        assert len(rows) == workers
        assert all(r["row_count"] == steps for r in rows)

    benchmark.extra_info.update(workers=workers, steps_per_worker=steps, width=width)
    measure(
        benchmark,
        write_parallel,
        verify,
        rounds=5,
        warmup_rounds=0,
        units=workers * steps * width,
        unit="scalars",
    )


def test_sdk_shared_multiprocess(benchmark):
    """Settings(mode='shared'): 1 primary + 3 worker OS processes writing the SAME run ID."""
    projects = count()
    workers = 4
    steps = 150
    width = 10
    primary_code = (
        "import sys, time\n"
        "from pathlib import Path\n"
        "import trackio\n"
        "project, steps, width, ready, done = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), Path(sys.argv[4]), Path(sys.argv[5])\n"
        "with trackio.init(project=project, id='shared-job', name='shared-job', "
        "settings=trackio.Settings(mode='shared', x_primary=True, x_update_finish_state=True, "
        "x_label='primary', disable_git=True, x_disable_stats=True)) as run:\n"
        "    ready.touch()\n"
        "    for step in range(steps):\n"
        "        run.log({f'p{i}': float(step + i) for i in range(width)})\n"
        "    deadline = time.monotonic() + 45\n"
        "    while not done.exists():\n"
        "        if time.monotonic() > deadline:\n"
        "            raise TimeoutError('workers did not finish')\n"
        "        time.sleep(0.01)\n"
    )
    worker_code = (
        "import sys\n"
        "import trackio\n"
        "project, label, steps, width = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])\n"
        "with trackio.init(project=project, id='shared-job', resume='allow', "
        "settings=trackio.Settings(mode='shared', x_primary=False, x_update_finish_state=False, "
        "x_label=label, init_timeout=30, disable_git=True, x_disable_stats=True)) as run:\n"
        "    for step in range(steps):\n"
        "        run.log({f'{label}_m{i}': float(step + i) for i in range(width)})\n"
    )

    def write_shared():
        project = f"sdk-shared-mp-{next(projects)}"
        with tempfile.TemporaryDirectory(
            dir=str(Path(tempfile.gettempdir()).resolve())
        ) as sync_dir:
            ready = Path(sync_dir) / "ready"
            done = Path(sync_dir) / "done"
            primary = subprocess.Popen(
                [
                    sys.executable,
                    "-c",
                    primary_code,
                    project,
                    str(steps),
                    str(width),
                    str(ready),
                    str(done),
                ],
                env=dict(os.environ),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            deadline = time.monotonic() + 30
            while not ready.exists():
                if primary.poll() is not None:
                    raise AssertionError(primary.communicate()[1].decode())
                if time.monotonic() > deadline:
                    primary.kill()
                    raise TimeoutError("shared primary failed to register")
                time.sleep(0.01)
            children = [
                subprocess.Popen(
                    [
                        sys.executable,
                        "-c",
                        worker_code,
                        project,
                        f"w{idx}",
                        str(steps),
                        str(width),
                    ],
                    env=dict(os.environ),
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                )
                for idx in range(1, workers)
            ]
            for child in children:
                _out, err = child.communicate(timeout=60)
                assert child.returncode == 0, err.decode()
            done.touch()
            _out, err = primary.communicate(timeout=60)
            assert primary.returncode == 0, err.decode()
        return project

    def verify(project):
        detail = tracking.run_detail(project, "shared-job")
        assert detail["status"] == "finished"
        assert detail["row_count"] == workers * steps
        assert detail["shared"]["active_count"] == 0

    benchmark.extra_info.update(workers=workers, steps_per_worker=steps, width=width)
    measure(
        benchmark,
        write_shared,
        verify,
        rounds=5,
        warmup_rounds=0,
        units=workers * steps * width,
        unit="scalars",
    )


# ---------------------------------------------------------------------------
# Category B: Metric Series Query & Cache Hierarchy (50,000-step history)
# ---------------------------------------------------------------------------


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


@pytest.mark.parametrize(
    "mode", ["cold", "disk-warm", "warm", "append", "four-readers"]
)
def test_metrics(benchmark, mode):
    projects = count()
    project = f"history-{mode}"
    size = HISTORY

    def setup():
        nonlocal project, size
        if mode == "cold":
            project = f"new-{next(projects)}"
            append(project, 0, HISTORY)
        elif mode == "disk-warm":
            series_cache.clear_memory()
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
    rounds = {"cold": 5, "disk-warm": 50}.get(mode, 100)
    warmup = 0 if mode == "cold" else 1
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
            rounds=rounds,
            warmup_rounds=warmup,
            setup=setup,
            units=readers,
        )


def test_metrics_live_rw(benchmark):
    """Read latency of metric_query while a background writer appends batches under WAL."""
    project = "history-live-rw"
    append(project, 0, HISTORY)
    check_series(query(project), HISTORY)
    series_cache.flush()

    stop = threading.Event()
    writer_errors: list[Exception] = []
    written = [HISTORY]

    def writer():
        try:
            while not stop.is_set():
                cur = written[0]
                append(project, cur, cur + 5)
                written[0] = cur + 5
                time.sleep(0.005)
        except Exception as exc:
            writer_errors.append(exc)

    thread = threading.Thread(target=writer, daemon=True)
    thread.start()
    try:

        def read():
            return query(project)

        def verify(series):
            assert not writer_errors, writer_errors
            dense, sparse = series
            assert (dense["metric_key"], sparse["metric_key"]) == ("loss", "score")
            assert dense["original_count"] >= HISTORY
            assert dense["statistics"]["min"] == 0
            assert dense["statistics"]["max"] == 100
            assert dense["downsampled"] and len(dense["points"]) <= BUDGET
            assert all(p["y"] == p["step"] % 101 for p in dense["points"])
            assert all(p["y"] == p["step"] for p in sparse["points"])

        measure(benchmark, read, verify, rounds=50, warmup_rounds=1)
    finally:
        stop.set()
        thread.join(timeout=5)
        series_cache.flush()
    assert not writer_errors


def seed_wide_project(project: str) -> None:
    with start(project, "wide") as run:
        run.define_metric("*", step_metric="global_step")
    steps = list(range(WIDE_STEPS))
    rows = [
        {
            "global_step": step * 16,
            **{f"m{k:03d}": float((step + k) % 97) / 10.0 for k in range(WIDE_METRICS)},
        }
        for step in steps
    ]
    SQLiteStorage.bulk_log(project, "wide", rows, steps=steps, run_id="wide")


@pytest.mark.parametrize("mode", ["cold", "smooth-range", "defined-axis"])
def test_metrics_wide(benchmark, mode):
    """Wide RL run (200 keys x 5k steps = 1M scalars): cold, non-cached smooth+range, and defined x-axis."""
    projects = count()
    offsets = count()
    project = f"wide-{mode}"
    keys = ["m000", "m050", "m100", "m199"]
    cur_lo = 1500
    cur_hi = 3500

    def setup():
        nonlocal project, cur_lo, cur_hi
        if mode == "cold":
            project = f"wide-cold-{next(projects)}"
            seed_wide_project(project)
        elif mode == "smooth-range":
            # Shift zoom window each round so _QUERY_MEM_CACHE never masks scan+EMA cost.
            shift = next(offsets) * 10
            cur_lo = 1000 + shift
            cur_hi = 3000 + shift

    if mode != "cold":
        seed_wide_project(project)

    def read():
        if mode == "smooth-range":
            return tracking.metric_query(
                project,
                ["wide"],
                keys,
                smooth=0.9,
                range=[cur_lo, cur_hi],
                max_points=BUDGET,
            )["series"]
        if mode == "defined-axis":
            return tracking.metric_query(
                project,
                ["wide"],
                keys,
                x_axis="defined",
                max_points=BUDGET,
            )["series"]
        return tracking.metric_query(project, ["wide"], keys, max_points=BUDGET)[
            "series"
        ]

    def verify(series):
        assert len(series) == len(keys)
        if mode == "smooth-range":
            assert all(s["original_count"] == (cur_hi - cur_lo + 1) for s in series)
            assert all(
                cur_lo <= s["points"][0]["step"] <= s["points"][-1]["step"] <= cur_hi
                for s in series
            )
        elif mode == "defined-axis":
            assert all(s["original_count"] == WIDE_STEPS for s in series)
            assert all(s["points"][-1]["x"] == (WIDE_STEPS - 1) * 16 for s in series)
        else:
            assert all(s["original_count"] == WIDE_STEPS for s in series)
        series_cache.flush()

    if mode == "defined-axis":
        verify(read())
    rounds = 5 if mode == "cold" else 15 if mode == "smooth-range" else 20
    warmup = 0 if mode == "cold" else 1
    benchmark.extra_info.update(
        wide_steps=WIDE_STEPS, wide_metrics=WIDE_METRICS, queried_keys=len(keys)
    )
    measure(benchmark, read, verify, rounds=rounds, warmup_rounds=warmup, setup=setup)


# ---------------------------------------------------------------------------
# Category C: Project Catalog, Runs Query & Live Subscriptions (50 runs)
# ---------------------------------------------------------------------------


def seed_multi_run_project(project: str) -> None:
    steps = list(range(MULTI_STEPS))
    for r_idx in range(MULTI_RUNS):
        rid = f"run-{r_idx:03d}"
        rows = [
            {
                "loss": float((step + r_idx) % 50) / 10.0,
                **{f"m{k}": float(step + k) for k in range(1, MULTI_METRICS)},
            }
            for step in steps
        ]
        SQLiteStorage.bulk_log(
            project,
            rid,
            rows,
            steps=steps,
            config={"seed": r_idx, "lr": 1e-4 * (r_idx + 1)},
            run_id=rid,
        )


@pytest.mark.parametrize("mode", ["cold", "warm", "append"])
def test_catalog(benchmark, mode):
    projects = count()
    project = f"cat-{mode}"
    next_step = MULTI_STEPS

    def setup():
        nonlocal project, next_step
        if mode == "cold":
            project = f"cat-cold-{next(projects)}"
            seed_multi_run_project(project)
        elif mode == "append":
            rows = [
                {
                    "loss": 0.1,
                    **{f"m{k}": float(next_step + k) for k in range(1, MULTI_METRICS)},
                }
                for _ in range(5)
            ]
            SQLiteStorage.bulk_log(
                project,
                "run-000",
                rows,
                steps=list(range(next_step, next_step + 5)),
                run_id="run-000",
            )
            next_step += 5

    if mode != "cold":
        seed_multi_run_project(project)
        assert len(tracking.catalog(project)) == MULTI_METRICS

    def read():
        return tracking.catalog(project)

    def verify(cat):
        assert len(cat) == MULTI_METRICS
        loss_entry = next(m for m in cat if m["key"] == "loss")
        expected_count = (MULTI_RUNS - 1) * MULTI_STEPS + next_step
        assert loss_entry["count"] == expected_count

    rounds = {"cold": 5, "warm": 100, "append": 50}[mode]
    warmup = 0 if mode == "cold" else 1
    benchmark.extra_info.update(
        runs=MULTI_RUNS, steps_per_run=MULTI_STEPS, metrics=MULTI_METRICS
    )
    measure(benchmark, read, verify, rounds=rounds, warmup_rounds=warmup, setup=setup)


@pytest.mark.parametrize("mode", ["warm", "append"])
def test_runs_query(benchmark, mode):
    project = f"runs-q-{mode}"
    seed_multi_run_project(project)
    next_step = MULTI_STEPS

    def setup():
        nonlocal next_step
        if mode == "append":
            rows = [{"loss": 0.05} for _ in range(5)]
            SQLiteStorage.bulk_log(
                project,
                "run-000",
                rows,
                steps=list(range(next_step, next_step + 5)),
                run_id="run-000",
            )
            next_step += 5

    def read():
        return tracking.query_runs(
            project,
            filters=[{"field": "config.seed", "op": "gte", "value": 25}],
            sort_by="summary.loss",
            descending=False,
            limit=20,
            offset=0,
        )

    def verify(page):
        assert page["total"] == MULTI_RUNS - 25
        assert len(page["items"]) == 20

    verify(read())
    rounds = 100 if mode == "warm" else 50
    measure(benchmark, read, verify, rounds=rounds, warmup_rounds=1, setup=setup)


@pytest.mark.parametrize("mode", ["warm", "append"])
def test_subscriptions_state(benchmark, mode):
    project = f"sub-state-{mode}"
    seed_multi_run_project(project)
    next_step = MULTI_STEPS
    last_rev = subscriptions.state(project)["revision"]

    def setup():
        nonlocal next_step
        if mode == "append":
            SQLiteStorage.bulk_log(
                project,
                "run-000",
                [{"loss": 0.25}],
                steps=[next_step],
                run_id="run-000",
            )
            next_step += 1

    def read():
        return subscriptions.state(project)

    def verify(state):
        nonlocal last_rev
        assert state["project"] == project
        assert "runs" in state["sections"]
        if mode == "append":
            assert state["revision"] != last_rev
            last_rev = state["revision"]

    rounds = 100 if mode == "warm" else 50
    measure(benchmark, read, verify, rounds=rounds, warmup_rounds=1, setup=setup)


# ---------------------------------------------------------------------------
# Category D: Rollouts — Tables (10,000 rows) & Episodes (2,000 episodes)
# ---------------------------------------------------------------------------


def seed_rollout_table_project(project: str) -> None:
    with start(project) as run:
        for step in range(100):
            rows = [[f"q{step * 100 + i}", step * 100 + i] for i in range(100)]
            run.log(
                {"samples": trackio.Table(columns=["prompt", "score"], data=rows)},
                step=step,
            )


@pytest.mark.parametrize("mode", ["cold", "sql-page", "cell-filter-sort"])
def test_rollout_table(benchmark, mode):
    projects = count()
    project = f"rollouts-{mode}"

    def setup():
        nonlocal project
        if mode == "cold":
            project = f"rollouts-cold-{next(projects)}"
            seed_rollout_table_project(project)

    if mode != "cold":
        seed_rollout_table_project(project)

    def read():
        if mode == "cell-filter-sort":
            return tables.query_tables(
                project,
                keys=["samples"],
                limit=50,
                offset=100,
                filters=[{"field": "score", "op": "gte", "value": "5000"}],
                sort_by="score",
                descending=True,
            )
        return tables.query_tables(
            project,
            keys=["samples"],
            search="q5",
            sort_by="step",
            descending=True,
            limit=50,
            offset=100,
        )

    def verify(page):
        if mode == "cell-filter-sort":
            assert page["total"] == 5000
            assert [item["cells"]["score"] for item in page["items"]] == list(
                range(9899, 9849, -1)
            )
        else:
            # Matches q5, q50..q59, q500..q599, q5000..q5999 = 1111 rows
            assert page["total"] == 1111
            assert len(page["items"]) == 50

    if mode != "cold":
        verify(read())
    rounds = {"cold": 5, "sql-page": 100, "cell-filter-sort": 50}[mode]
    warmup = 0 if mode == "cold" else 1
    measure(benchmark, read, verify, rounds=rounds, warmup_rounds=warmup, setup=setup)


def test_episodes_page(benchmark):
    """Readonly episodes.list_episodes() over 2,000 episodes with SQL filter, search, and sort."""
    project = "episodes-bench"
    with start(project, "ep-run") as run:
        run.log({"loss": 0.5}, step=0)
    total_episodes = 2_000
    for idx in range(total_episodes):
        episodes.record_episode(
            project,
            "ep-run",
            step=idx // 20,
            sample_id=f"task-{idx:04d}-{'sql' if idx % 2 == 0 else 'code'}",
            reward=round((idx % 100) / 100.0, 2),
            status="normal" if idx % 10 != 0 else "error",
        )

    def read():
        return episodes.list_episodes(
            project,
            search="sql",
            filters=[
                {"field": "status", "op": "eq", "value": "normal"},
                {"field": "reward", "op": "gte", "value": "0.5"},
            ],
            sort_by="reward",
            descending=True,
            limit=50,
            offset=100,
        )

    def verify(page):
        # Even indices: 1000 rows; idx%100 >= 50 -> 500 rows; idx%10 != 0 removes 100 rows -> 400 rows.
        assert page["total"] == 400
        assert len(page["items"]) == 50
        rewards = [item["reward"] for item in page["items"]]
        assert rewards == sorted(rewards, reverse=True)

    verify(read())
    measure(benchmark, read, verify, rounds=100, warmup_rounds=1)


def seed_large_text_rollout_project(project: str) -> None:
    with start(project) as run:
        for step in range(40):
            rows = [
                [
                    f"sample-{step * 50 + i:04d}",
                    f"{LARGE_PROMPT} [step={step} idx={i}]",
                    f"{LARGE_REASONING} [variant={i % 7}]",
                    LARGE_SQL,
                    round(((step * 50 + i) % 100) / 100.0, 2),
                ]
                for i in range(50)
            ]
            run.log(
                {
                    "rollouts": trackio.Table(
                        columns=["sample_id", "prompt", "reasoning", "sql", "score"],
                        data=rows,
                    )
                },
                step=step,
            )


@pytest.mark.parametrize("mode", ["cold", "sql-search", "cell-filter-sort"])
def test_rollout_large_text(benchmark, mode):
    """Realistic LLM rollout table (2,000 rows x ~4 KB prompt/CoT/SQL = ~8 MB)."""
    projects = count()
    project = f"rollouts-large-{mode}"

    def setup():
        nonlocal project
        if mode == "cold":
            project = f"rollouts-large-cold-{next(projects)}"
            seed_large_text_rollout_project(project)

    if mode != "cold":
        seed_large_text_rollout_project(project)

    def read():
        if mode == "cell-filter-sort":
            return tables.query_tables(
                project,
                keys=["rollouts"],
                filters=[{"field": "score", "op": "gte", "value": "0.5"}],
                sort_by="score",
                descending=True,
                limit=50,
                offset=100,
            )
        return tables.query_tables(
            project,
            keys=["rollouts"],
            search="cohort retention",
            sort_by="step",
            descending=True,
            limit=50,
            offset=100,
        )

    def verify(page):
        if mode == "cell-filter-sort":
            assert page["total"] == 1000
            scores = [item["cells"]["score"] for item in page["items"]]
            assert len(scores) == 50 and scores == sorted(scores, reverse=True)
        else:
            assert page["total"] == 2000
            assert len(page["items"]) == 50

    if mode != "cold":
        verify(read())
    rounds = {"cold": 5, "sql-search": 50, "cell-filter-sort": 20}[mode]
    warmup = 0 if mode == "cold" else 1
    measure(benchmark, read, verify, rounds=rounds, warmup_rounds=warmup, setup=setup)


def test_comparison_group(benchmark):
    """Exact un-downsampled replicate group aggregation (8 seeds x 5,000 steps)."""
    project = "compare-replicates"
    steps = list(range(5_000))
    run_ids = []
    for seed in range(8):
        rid = f"seed-{seed}"
        run_ids.append(rid)
        with start(project, rid, config={"lr": 1e-4, "seed": seed}) as run:
            run.define_metric("loss", summary="min")
            run.define_metric("reward", summary="max")
        rows = [
            {
                "loss": 1.0 / (step + 1) + seed * 0.01,
                "reward": float(step % 100) / 100.0 + seed * 0.005,
            }
            for step in steps
        ]
        SQLiteStorage.bulk_log(project, rid, rows, steps=steps, run_id=rid)
    group = tracking.save_group(
        project,
        "seeds-8",
        replicate_key="seed",
        objective_metric="reward",
        goal="max",
    )
    for rid in run_ids:
        tracking.group_member(project, group["id"], rid)

    def aggregate():
        return comparison.aggregate_group(
            project, group["id"], metric_keys=["loss", "reward"], max_points=500
        )

    def verify(result):
        assert len(result["runs"]) == 8
        assert len(result["metrics"]) == 2
        assert all(m["common_x_count"] == 5_000 for m in result["metrics"])

    verify(aggregate())
    measure(benchmark, aggregate, verify, rounds=20, warmup_rounds=1)


# ---------------------------------------------------------------------------
# Category E: HTTP API End-to-End (Starlette in-process)
# ---------------------------------------------------------------------------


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
        measure(benchmark, read, verify, rounds=100, warmup_rounds=1, unit="requests")


def test_workspace_boot_api(benchmark):
    """Simulated Workspace initial page load: concurrent overview/runs/catalog/layout/groups + 4 metric queries."""
    project = "workspace-boot"
    run_ids = [f"run-{i:02d}" for i in range(24)]
    steps = list(range(1_000))
    for idx, rid in enumerate(run_ids):
        rows = [
            {
                "loss": float((step + idx) % 97) / 10.0,
                "reward": float((step * 3 + idx) % 101) / 100.0,
                "grad_norm": float((step + 2 * idx) % 53) / 10.0,
                "kl": float((step + idx) % 29) / 1000.0,
            }
            for step in steps
        ]
        SQLiteStorage.bulk_log(
            project, rid, rows, steps=steps, config={"seed": idx}, run_id=rid
        )
    metric_batches = [
        {
            "run_ids": run_ids[:12],
            "metric_keys": ["loss", "reward"],
            "max_points": BUDGET,
        },
        {
            "run_ids": run_ids[12:],
            "metric_keys": ["loss", "reward"],
            "max_points": BUDGET,
        },
        {
            "run_ids": run_ids[:12],
            "metric_keys": ["grad_norm", "kl"],
            "max_points": BUDGET,
        },
        {
            "run_ids": run_ids[12:],
            "metric_keys": ["grad_norm", "kl"],
            "max_points": BUDGET,
        },
    ]
    with TestClient(create_app(lock=False, allowed_hosts=["testserver"])) as client:
        with ThreadPoolExecutor(max_workers=6) as pool:

            def boot():
                futs = [
                    pool.submit(client.get, f"{API}/projects/{project}/overview"),
                    pool.submit(
                        client.post,
                        f"{API}/projects/{project}/runs/query",
                        json={"limit": 50, "offset": 0},
                    ),
                    pool.submit(
                        client.get, f"{API}/projects/{project}/metrics/catalog"
                    ),
                    pool.submit(client.get, f"{API}/projects/{project}/layouts/runs"),
                    pool.submit(client.get, f"{API}/projects/{project}/groups"),
                    *[
                        pool.submit(
                            client.post,
                            f"{API}/projects/{project}/metrics/query",
                            json=body,
                        )
                        for body in metric_batches
                    ],
                ]
                return [f.result() for f in futs]

            def verify(responses):
                assert len(responses) == 9
                assert all(r.status_code == 200 for r in responses)
                assert responses[1].json()["total"] == len(run_ids)
                assert (
                    sum(len(r.json()["series"]) for r in responses[5:])
                    == len(run_ids) * 4
                )
                series_cache.flush()

            verify(boot())
            measure(
                benchmark,
                boot,
                verify,
                rounds=30,
                warmup_rounds=1,
                units=9,
                unit="requests",
            )
