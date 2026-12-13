"""Opt-in memory regression benchmarks powered by pytest-memray.

Run via ``make benchmark-memory``. Data seeding lives inside fixtures so
``@pytest.mark.limit_memory`` bounds only the query/indexing execution phase.
"""

from __future__ import annotations

import pytest

import trackio
from trackio.sqlite_storage import SQLiteStorage
from visml import episodes, series_cache, tables, tracking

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


def _start(project: str, run_id: str = "run"):
    return trackio.init(
        project=project,
        id=run_id,
        name=run_id,
        auto_log_cpu=False,
        auto_log_gpu=False,
        settings=trackio.Settings(disable_git=True),
    )


@pytest.fixture
def seeded_50k_history():
    project = "mem-history-50k"
    rows = [
        {"loss": float(i % 101), **({"score": float(i)} if i % 250 == 0 else {})}
        for i in range(50_000)
    ]
    SQLiteStorage.bulk_log(
        project, "run", rows, steps=list(range(50_000)), run_id="run"
    )
    series_cache.clear_memory()
    return project


@pytest.mark.limit_memory("8 MB")
def test_streaming_50k_steps_memory_bound(seeded_50k_history):
    """Cold 50k-step streaming query must stay well under full-history materialization."""
    res = tracking.metric_query(
        seeded_50k_history, ["run"], ["loss", "score"], max_points=256
    )
    dense, sparse = res["series"]
    assert dense["original_count"] == 50_000
    assert dense["downsampled"] and len(dense["points"]) <= 256
    assert sparse["original_count"] == 200
    series_cache.flush()


@pytest.fixture
def seeded_wide_scoped_metrics():
    project = "mem-wide-scoped"
    # >= 10,000 rows triggers scoped per-key extraction (_SCOPED_MIN_ROWS).
    steps = list(range(10_500))
    rows = [
        {f"m{k:03d}": float((step + k) % 97) / 10.0 for k in range(100)}
        for step in steps
    ]
    SQLiteStorage.bulk_log(project, "run", rows, steps=steps, run_id="run")
    series_cache.clear_memory()
    return project


@pytest.mark.limit_memory("16 MB")
def test_wide_scoped_cold_query_memory_bound(seeded_wide_scoped_metrics):
    """Scoped cold query of 4 keys out of 100 keys x 10.5k steps (~1M scalars) stays bounded."""
    keys = ["m000", "m025", "m050", "m099"]
    res = tracking.metric_query(
        seeded_wide_scoped_metrics, ["run"], keys, max_points=256
    )
    assert len(res["series"]) == 4
    assert all(s["original_count"] == 10_500 for s in res["series"])
    series_cache.flush()


@pytest.fixture
def seeded_large_text_rollouts():
    project = "mem-rollouts-large"
    with _start(project) as run:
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
    # Build vis_table_rows index during fixture setup so the test bounds query memory.
    warm = tables.query_tables(project, keys=["rollouts"], limit=1, offset=0)
    assert warm["total"] == 2_000
    return project


@pytest.mark.limit_memory("4 MB")
def test_large_text_rollouts_sql_page_memory_bound(seeded_large_text_rollouts):
    """SQL fast-path page over 2,000 ~4 KB rollout rows must not materialize the full table."""
    page = tables.query_tables(
        seeded_large_text_rollouts,
        keys=["rollouts"],
        search="cohort retention",
        sort_by="step",
        descending=True,
        limit=50,
        offset=100,
    )
    assert page["total"] == 2_000
    assert len(page["items"]) == 50


@pytest.fixture
def seeded_2k_episodes():
    project = "mem-episodes-2k"
    with _start(project, "ep-run") as run:
        run.log({"loss": 0.5}, step=0)
    for idx in range(2_000):
        episodes.record_episode(
            project,
            "ep-run",
            step=idx // 20,
            sample_id=f"task-{idx:04d}-{'sql' if idx % 2 == 0 else 'code'}",
            reward=round((idx % 100) / 100.0, 2),
            status="normal" if idx % 10 != 0 else "error",
            messages=[
                {"turn": 0, "role": "user", "content": LARGE_PROMPT},
                {"turn": 1, "role": "assistant", "content": LARGE_SQL},
            ],
        )
    return project


@pytest.mark.limit_memory("4 MB")
def test_episodes_2k_sql_page_memory_bound(seeded_2k_episodes):
    """Readonly SQL-pushed episode listing must avoid loading full conversation payloads."""
    page = episodes.list_episodes(
        seeded_2k_episodes,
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
    assert page["total"] == 400
    assert len(page["items"]) == 50


@pytest.fixture
def seeded_50_run_catalog_append():
    project = "mem-catalog-50"
    steps = list(range(500))
    for r_idx in range(50):
        rid = f"run-{r_idx:03d}"
        rows = [
            {
                "loss": float((step + r_idx) % 50) / 10.0,
                **{f"m{k}": float(step + k) for k in range(1, 10)},
            }
            for step in steps
        ]
        SQLiteStorage.bulk_log(project, rid, rows, steps=steps, run_id=rid)
    assert len(tracking.catalog(project)) == 10
    # Append 5 live steps to a single run; test body checks incremental catalog peak memory.
    SQLiteStorage.bulk_log(
        project,
        "run-000",
        [{"loss": 0.1, **{f"m{k}": 1.0 for k in range(1, 10)}} for _ in range(5)],
        steps=list(range(500, 505)),
        run_id="run-000",
    )
    return project


@pytest.mark.limit_memory("4 MB")
def test_catalog_50_runs_incremental_memory_bound(seeded_50_run_catalog_append):
    """Incremental catalog refresh on 1 active run out of 50 must stay tightly memory-bounded."""
    cat = tracking.catalog(seeded_50_run_catalog_append)
    assert len(cat) == 10
    loss_entry = next(m for m in cat if m["key"] == "loss")
    assert loss_entry["count"] == 50 * 500 + 5
