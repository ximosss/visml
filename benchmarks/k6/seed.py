"""Seed an isolated Vis-ML data directory for Grafana k6 HTTP/WS load benchmarks."""

from __future__ import annotations

import argparse
import json
import os
import signal
import sys
import time
from pathlib import Path

LARGE_PROMPT = (
    "You are an expert SQL assistant. Given orders, customers, line_items, and "
    "shipping_events tables, synthesize a SQLite query computing 30-day cohort retention. "
) * 8
LARGE_REASONING = (
    "Step 1: inspect foreign keys. Step 2: filter completed orders and compute "
    "first_order_date via window MIN. Step 3: aggregate retention buckets cleanly. "
) * 10
LARGE_SQL = (
    "SELECT c.region, COUNT(DISTINCT o.customer_id) AS active_users "
    "FROM orders o JOIN customers c ON o.customer_id = c.id "
    "WHERE o.status = 'completed' GROUP BY c.region ORDER BY active_users DESC;"
)


def _assert_isolated_dir(data_dir: Path) -> Path:
    resolved = data_dir.expanduser().resolve()
    default_real = (Path.home() / ".vis-ml").resolve()
    if resolved == default_real:
        raise ValueError(
            "Refusing to seed the default real-data directory (~/.vis-ml); "
            "pass an isolated temporary --data-dir instead."
        )
    resolved.mkdir(parents=True, exist_ok=True)
    return resolved


def seed_project(
    data_dir: Path,
    *,
    project: str = "bench-k6",
    runs: int = 24,
    steps: int = 1_000,
    metrics: int = 20,
    rollout_rows: int = 1_000,
    episode_rows: int = 400,
) -> dict[str, object]:
    """Populate a realistic multi-run RL project for k6 HTTP+WS load testing."""
    root = _assert_isolated_dir(data_dir)
    os.environ["TRACKIO_DIR"] = str(root)
    os.environ["TRACKIO_STORAGE_MODE"] = "sqlite"
    os.environ["HF_HUB_OFFLINE"] = "1"

    import trackio
    from trackio.sqlite_storage import SQLiteStorage
    from visml import episodes, layouts, series_cache, tables, tracking

    run_ids = [f"run-{idx:03d}" for idx in range(runs)]
    step_list = list(range(steps))
    extra_keys = [f"m{k:02d}" for k in range(4, max(4, metrics))]

    for idx, rid in enumerate(run_ids):
        rows = [
            {
                "loss": float((s + idx) % 97) / 10.0,
                "reward": float((s * 3 + idx) % 101) / 100.0,
                "grad_norm": float((s + 2 * idx) % 53) / 10.0,
                "kl": float((s + idx) % 29) / 1000.0,
                **{
                    k: float((s + idx + j) % 73) / 10.0
                    for j, k in enumerate(extra_keys)
                },
            }
            for s in step_list
        ]
        SQLiteStorage.bulk_log(
            project,
            rid,
            rows,
            steps=step_list,
            config={"seed": idx, "lr": 1e-4 * (1 + (idx % 4))},
            run_id=rid,
        )

    group = tracking.save_group(
        project,
        "replicates",
        replicate_key="seed",
        objective_metric="reward",
        goal="max",
    )
    for rid in run_ids[: min(8, runs)]:
        tracking.group_member(project, group["id"], rid)

    # Seed realistic ~4 KB/row LLM rollout table on run-000.
    per_step = 50
    num_table_steps = max(1, rollout_rows // per_step)
    with trackio.init(
        project=project,
        id=run_ids[0],
        name=run_ids[0],
        resume="allow",
        auto_log_cpu=False,
        auto_log_gpu=False,
        settings=trackio.Settings(disable_git=True),
    ) as run:
        for tstep in range(num_table_steps):
            base = tstep * per_step
            table_rows = [
                [
                    f"sample-{base + i:04d}",
                    f"{LARGE_PROMPT} [step={tstep} idx={i}]",
                    f"{LARGE_REASONING} [variant={i % 7}]",
                    LARGE_SQL,
                    round(((base + i) % 100) / 100.0, 2),
                ]
                for i in range(per_step)
            ]
            run.log(
                {
                    "rollouts": trackio.Table(
                        columns=["sample_id", "prompt", "reasoning", "sql", "score"],
                        data=table_rows,
                    )
                },
                step=steps + tstep,
            )

    for idx in range(episode_rows):
        episodes.record_episode(
            project,
            run_ids[idx % min(4, runs)],
            step=idx // 10,
            sample_id=f"task-{idx:04d}-{'sql' if idx % 2 == 0 else 'code'}",
            reward=round((idx % 100) / 100.0, 2),
            status="normal" if idx % 10 != 0 else "error",
            messages=[
                {"turn": 0, "role": "user", "content": LARGE_PROMPT},
                {"turn": 1, "role": "assistant", "content": LARGE_SQL},
            ],
        )

    layouts.save_layout(
        project,
        {
            "panels": [
                {"id": "p-loss", "metric_keys": ["loss"]},
                {"id": "p-reward", "metric_keys": ["reward"]},
            ],
            "collapsed_sections": [],
        },
        0,
    )

    # Warm initial indexes so k6 measures steady-state concurrency, not cold startup.
    tracking.catalog(project)
    tables.query_tables(project, keys=["rollouts"], limit=1, offset=0)
    series_cache.flush()

    return {
        "project": project,
        "data_dir": str(root),
        "run_ids": run_ids,
        "group_id": group["id"],
        "metric_keys": ["loss", "reward", "grad_norm", "kl", *extra_keys],
        "table_key": "rollouts",
        "next_step": steps + num_table_steps,
    }


def run_live_writer(
    data_dir: Path,
    *,
    project: str,
    run_id: str,
    start_step: int,
    interval_s: float = 0.5,
    batch_steps: int = 5,
) -> None:
    """Continuously append live scalar batches under SQLite WAL until stopped."""
    root = _assert_isolated_dir(data_dir)
    os.environ["TRACKIO_DIR"] = str(root)
    os.environ["TRACKIO_STORAGE_MODE"] = "sqlite"
    os.environ["HF_HUB_OFFLINE"] = "1"

    from trackio.sqlite_storage import SQLiteStorage

    stopping = False

    def _stop(_signum, _frame):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)

    cur = start_step
    while not stopping:
        steps = list(range(cur, cur + batch_steps))
        rows = [
            {
                "loss": float(s % 97) / 10.0,
                "reward": float((s * 3) % 101) / 100.0,
                "grad_norm": float(s % 53) / 10.0,
                "kl": float(s % 29) / 1000.0,
            }
            for s in steps
        ]
        SQLiteStorage.bulk_log(project, run_id, rows, steps=steps, run_id=run_id)
        cur += batch_steps
        time.sleep(interval_s)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", required=True, type=Path)
    parser.add_argument("--project", default="bench-k6")
    parser.add_argument("--runs", type=int, default=24)
    parser.add_argument("--steps", type=int, default=1_000)
    parser.add_argument("--metrics", type=int, default=20)
    parser.add_argument("--rollout-rows", type=int, default=1_000)
    parser.add_argument("--episodes", type=int, default=400)
    parser.add_argument("--manifest", type=Path, default=None)
    parser.add_argument("--live-writer", action="store_true")
    parser.add_argument("--start-step", type=int, default=1_050)
    parser.add_argument("--interval", type=float, default=0.5)
    args = parser.parse_args(argv)

    if args.live_writer:
        run_live_writer(
            args.data_dir,
            project=args.project,
            run_id="run-000",
            start_step=args.start_step,
            interval_s=args.interval,
        )
        return 0

    manifest = seed_project(
        args.data_dir,
        project=args.project,
        runs=args.runs,
        steps=args.steps,
        metrics=args.metrics,
        rollout_rows=args.rollout_rows,
        episode_rows=args.episodes,
    )
    payload = json.dumps(manifest, indent=2)
    if args.manifest is not None:
        args.manifest.write_text(payload + "\n", encoding="utf-8")
    else:
        print(payload)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
