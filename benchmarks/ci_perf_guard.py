#!/usr/bin/env python3
"""Fast deterministic backend performance & memory regression guard for CI.

Runs completely offline in an isolated temp TRACKIO_DIR (~3-8s total) and fails
non-zero if core ingestion, catalog, downsampled query, range-zoom query, or
peak Python heap allocation regresses past generous hard upper bounds.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import sys
import tempfile
import time
import tracemalloc
from pathlib import Path

# Isolate TRACKIO_DIR before importing trackio/visml so ~/.vis-ml is never touched.
_TEMP_ROOT = Path(os.path.realpath(tempfile.mkdtemp(prefix="visml-ci-perf-")))
os.environ["TRACKIO_DIR"] = str(_TEMP_ROOT)
os.environ["TRACKIO_STORAGE_MODE"] = "sqlite"
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ.pop("VISML_RUN_ID", None)
os.environ.pop("VISML_PROJECT_ID", None)

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from trackio.sqlite_storage import SQLiteStorage  # noqa: E402
from visml import series_cache, tracking  # noqa: E402


def run_guard(
    *,
    runs: int = 16,
    steps: int = 1500,
    metrics: int = 12,
    json_out: Path | None = None,
) -> dict[str, object]:
    project = "ci-perf-guard"
    metric_keys = [f"m/k_{i:02d}" for i in range(metrics)]
    step_list = list(range(steps))

    # 1. Ingestion throughput
    t0 = time.perf_counter()
    for r in range(runs):
        rid = f"run-{r:02d}"
        rows = [
            {
                "_step": s,
                **{
                    mk: round(1.0 / (1.0 + s * 0.01) + 0.05 * math.sin(s + idx + r), 5)
                    for idx, mk in enumerate(metric_keys)
                },
            }
            for s in step_list
        ]
        SQLiteStorage.bulk_log(
            project,
            rid,
            rows,
            steps=step_list,
            config={"seed": r % 4, "lr": 1e-4 * (1 + (r % 3))},
            run_id=rid,
        )
    ingest_s = time.perf_counter() - t0
    total_rows = runs * steps
    ingest_rows_per_sec = total_rows / max(ingest_s, 1e-6)

    # 2. Cold catalog latency
    series_cache.flush()
    t1 = time.perf_counter()
    cat = tracking.catalog(project)
    catalog_ms = (time.perf_counter() - t1) * 1000.0
    assert len(cat) >= metrics

    # 3. Batched downsampled metric_query latency (uninstrumented) + peak Python heap
    run_ids = [f"run-{r:02d}" for r in range(runs)]
    t2 = time.perf_counter()
    res = tracking.metric_query(
        project,
        run_ids,
        metric_keys,
        x_axis="step",
        max_points=300,
    )
    query_ms = (time.perf_counter() - t2) * 1000.0
    assert len(res["series"]) == runs * metrics

    series_cache.flush()
    tracemalloc.start()
    _ = tracking.metric_query(
        project,
        run_ids,
        metric_keys,
        x_axis="step",
        max_points=300,
    )
    _, peak_bytes = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    peak_mb = peak_bytes / (1024 * 1024)

    # 4. High-res zoomed range re-query latency
    t3 = time.perf_counter()
    zoomed = tracking.metric_query(
        project,
        run_ids[:4],
        metric_keys[:4],
        x_axis="step",
        max_points=300,
        range=(600.0, 720.0),
    )
    zoom_ms = (time.perf_counter() - t3) * 1000.0
    assert len(zoomed["series"]) == 16
    assert all(not s.get("downsampled") for s in zoomed["series"])

    # Generous CI budgets (catches real 3x-10x regressions, stays green on shared runners)
    budgets = {
        "min_ingest_rows_per_sec": float(
            os.environ.get("VISML_CI_MIN_INGEST_RPS", "1500")
        ),
        "max_catalog_ms": float(os.environ.get("VISML_CI_MAX_CATALOG_MS", "4000")),
        "max_query_ms": float(os.environ.get("VISML_CI_MAX_QUERY_MS", "4000")),
        "max_zoom_ms": float(os.environ.get("VISML_CI_MAX_ZOOM_MS", "1500")),
        "max_query_peak_mb": float(os.environ.get("VISML_CI_MAX_PEAK_MB", "180")),
    }

    measurements = {
        "ingest_rows_per_sec": round(ingest_rows_per_sec, 1),
        "catalog_ms": round(catalog_ms, 2),
        "query_ms": round(query_ms, 2),
        "zoom_ms": round(zoom_ms, 2),
        "query_peak_mb": round(peak_mb, 2),
    }

    failures: list[str] = []
    if ingest_rows_per_sec < budgets["min_ingest_rows_per_sec"]:
        failures.append(
            f"ingest_rows_per_sec={measurements['ingest_rows_per_sec']} < {budgets['min_ingest_rows_per_sec']}"
        )
    if catalog_ms > budgets["max_catalog_ms"]:
        failures.append(
            f"catalog_ms={measurements['catalog_ms']} > {budgets['max_catalog_ms']}"
        )
    if query_ms > budgets["max_query_ms"]:
        failures.append(
            f"query_ms={measurements['query_ms']} > {budgets['max_query_ms']}"
        )
    if zoom_ms > budgets["max_zoom_ms"]:
        failures.append(f"zoom_ms={measurements['zoom_ms']} > {budgets['max_zoom_ms']}")
    if peak_mb > budgets["max_query_peak_mb"]:
        failures.append(
            f"query_peak_mb={measurements['query_peak_mb']} > {budgets['max_query_peak_mb']}"
        )

    report: dict[str, object] = {
        "workload": {"runs": runs, "steps": steps, "metrics": metrics},
        "measurements": measurements,
        "budgets": budgets,
        "passed": not failures,
        "failures": failures,
    }
    if json_out is not None:
        json_out.parent.mkdir(parents=True, exist_ok=True)
        json_out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runs", type=int, default=16)
    parser.add_argument("--steps", type=int, default=1500)
    parser.add_argument("--metrics", type=int, default=12)
    parser.add_argument("--json-out", type=Path, default=None)
    args = parser.parse_args()
    try:
        report = run_guard(
            runs=args.runs,
            steps=args.steps,
            metrics=args.metrics,
            json_out=args.json_out,
        )
        print(json.dumps(report, indent=2))
        return 0 if report["passed"] else 1
    finally:
        shutil.rmtree(_TEMP_ROOT, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
