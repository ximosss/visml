#!/usr/bin/env python3
"""Standalone 4-workload benchmark suite for Vis-ML (Phase 3D).

Profiles (outside default CI, zero external/cloud credentials required):
1. visual_ssl  — Large legacy non-columnar scalar DB: cold catalog, cooperative
                 cancel + checkpoint, 6-panel cold metric_query, background
                 columnar materialization, and post-materialization speedup.
2. world_model — Mixed scalar noise + sparse video/image/table rollouts +
                 concurrent preview/thumbnail singleflight + bulkhead contention.
3. rl_rollout  — Multi-run multi-turn RL episodes with token arrays & numeric
                 streams: hot/cold header vs blob compression, list_episodes,
                 get_episode, 1-run delete incremental sync, and FTS5 search.
4. live_mixed  — Concurrent live metric/episode writes + interactive workspace
                 reads + yielding background columnar materializer.

Usage:
    .venv/bin/python scripts/benchmark_workloads.py --profile all --scale quick
    .venv/bin/python scripts/benchmark_workloads.py --profile all --scale standard --json-out bench.json
"""

from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import sqlite3
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

# Isolate TRACKIO_DIR BEFORE importing trackio/visml so real user data (~/.vis-ml)
# is never touched under any circumstance.
_BENCH_ROOT = Path(os.path.realpath(tempfile.mkdtemp(prefix="visml-bench-")))
os.environ["TRACKIO_DIR"] = str(_BENCH_ROOT)
os.environ["TRACKIO_STORAGE_MODE"] = "sqlite"
os.environ.pop("VISML_RUN_ID", None)
os.environ.pop("VISML_PROJECT_ID", None)

# Ensure repo root is importable when invoked as a script.
REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from PIL import Image  # noqa: E402

import trackio  # noqa: E402
from trackio.sqlite_storage import SQLiteStorage  # noqa: E402
from visml import (  # noqa: E402
    episodes,
    facts,
    materializer,
    read_guard,
    series_cache,
    storage,
    tables,
    tracking,
)

SCALES: dict[str, dict[str, int]] = {
    "quick": {
        "ssl_runs": 6,
        "ssl_rows_per_run": 4_000,
        "wm_runs": 3,
        "wm_scalar_per_run": 6_000,
        "wm_table_per_run": 6,
        "rl_runs": 6,
        "rl_episodes_per_run": 80,
        "rl_tokens": 384,
        "mixed_write_batches": 40,
        "mixed_read_iters": 30,
    },
    "standard": {
        "ssl_runs": 16,
        "ssl_rows_per_run": 10_000,
        "wm_runs": 4,
        "wm_scalar_per_run": 12_500,
        "wm_table_per_run": 10,
        "rl_runs": 8,
        "rl_episodes_per_run": 250,
        "rl_tokens": 512,
        "mixed_write_batches": 80,
        "mixed_read_iters": 60,
    },
    "large": {
        "ssl_runs": 32,
        "ssl_rows_per_run": 25_000,
        "wm_runs": 6,
        "wm_scalar_per_run": 30_000,
        "wm_table_per_run": 16,
        "rl_runs": 12,
        "rl_episodes_per_run": 500,
        "rl_tokens": 1024,
        "mixed_write_batches": 120,
        "mixed_read_iters": 100,
    },
}


def _ms(seconds: float) -> float:
    return round(seconds * 1000.0, 2)


def _percentile(samples: list[float], pct: float) -> float:
    if not samples:
        return 0.0
    ordered = sorted(samples)
    idx = min(
        len(ordered) - 1, max(0, int(math.ceil((pct / 100.0) * len(ordered))) - 1)
    )
    return round(ordered[idx], 2)


def _use_scratch_root() -> Path:
    # Reuse the isolated _BENCH_ROOT (already bound into trackio/visml at import time)
    # and clean it between profiles so every profile starts completely cold.
    for child in list(_BENCH_ROOT.iterdir()):
        if child.is_dir():
            shutil.rmtree(child, ignore_errors=True)
        else:
            child.unlink(missing_ok=True)
    storage._MIGRATED_DBS.clear()
    facts._QUERY_MEM_CACHE.clear()
    series_cache.clear_memory()
    return _BENCH_ROOT


def _seed_legacy_non_columnar_db(
    root: Path, project: str, n_runs: int, rows_per_run: int, n_keys: int = 15
) -> list[str]:
    db_path = root / f"{project}.db"
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute(
        """CREATE TABLE metrics(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id TEXT NOT NULL,
            run_name TEXT,
            step INTEGER,
            timestamp TEXT,
            metrics TEXT,
            log_id TEXT,
            space_id TEXT
        )"""
    )
    conn.execute(
        """CREATE TABLE configs(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id TEXT NOT NULL,
            run_name TEXT,
            config TEXT,
            timestamp TEXT
        )"""
    )
    conn.commit()
    conn.close()

    rids = [f"ssl-run-{i:03d}" for i in range(n_runs)]
    keys = [f"train/m_{k:02d}" for k in range(n_keys)]
    with storage.db(project) as wconn:
        for r_idx, rid in enumerate(rids):
            wconn.execute(
                "INSERT INTO configs(run_id, run_name, config, timestamp) VALUES(?,?,?,?)",
                (
                    rid,
                    rid,
                    json.dumps({"lr": 1e-4, "seed": r_idx}),
                    "2026-01-01T00:00:00+00:00",
                ),
            )
            rows = [
                (
                    rid,
                    rid,
                    step,
                    f"2026-01-01T{(step // 3600) % 24:02d}:{(step // 60) % 60:02d}:{step % 60:02d}+00:00",
                    json.dumps(
                        {
                            k: round(math.sin((step + r_idx + k_i) * 0.01) + 1.0, 5)
                            for k_i, k in enumerate(keys)
                        }
                    ),
                )
                for step in range(rows_per_run)
            ]
            wconn.executemany(
                "INSERT INTO metrics(run_id, run_name, step, timestamp, metrics) VALUES(?,?,?,?,?)",
                rows,
            )
    return rids


def run_visual_ssl(cfg: dict[str, int]) -> dict[str, Any]:
    root = _use_scratch_root()
    try:
        proj = "bench-visual-ssl"
        n_runs = cfg["ssl_runs"]
        rows_per_run = cfg["ssl_rows_per_run"]
        total_rows = n_runs * rows_per_run
        rids = _seed_legacy_non_columnar_db(root, proj, n_runs, rows_per_run)
        db_mb = round((root / f"{proj}.db").stat().st_size / (1024 * 1024), 2)

        # 1. Cold catalog scan
        facts._QUERY_MEM_CACHE.clear()
        t0 = time.perf_counter()
        cat = tracking.catalog(proj)
        cold_catalog_ms = _ms(time.perf_counter() - t0)

        # 2. Cooperative cancel on cold catalog
        cache_dir = root / ".visml-cache"
        if cache_dir.exists():
            shutil.rmtree(cache_dir)
        facts._QUERY_MEM_CACHE.clear()
        stop = threading.Event()
        fired_at = [0.0]
        cancel_ms = 0.0
        cancelled = False

        def _fire():
            time.sleep(0.04)
            fired_at[0] = time.perf_counter()
            stop.set()

        t_fire = threading.Thread(target=_fire, daemon=True)
        t_fire.start()
        tok = read_guard._cancellation.set(stop)
        try:
            tracking.catalog(proj)
        except (read_guard.ReadCancelled, sqlite3.OperationalError):
            if stop.is_set():
                cancel_ms = _ms(max(0.0, time.perf_counter() - fired_at[0]))
                cancelled = True
            else:
                raise
        finally:
            read_guard._cancellation.reset(tok)
        t_fire.join(timeout=1.0)

        # Warm catalog again for fair query benchmark
        tracking.catalog(proj)

        # 3. Cold 6-panel metric_query (non-columnar + narrow-JSON opportunistic cache)
        series_cache.clear_memory()
        for f in (root / ".visml-cache").glob("series-*"):
            f.unlink(missing_ok=True)
        panel_keys = [f"train/m_{i:02d}" for i in range(6)]
        query_runs = rids[: min(4, len(rids))]
        panel_times: list[float] = []
        for key in panel_keys:
            ts = time.perf_counter()
            tracking.metric_query(proj, query_runs, [key], max_points=450)
            panel_times.append(_ms(time.perf_counter() - ts))

        # 4. Background columnar materialization
        t_mat0 = time.perf_counter()
        mat_rows = 0
        while True:
            step_res = materializer.materialize_project_step(
                proj, batch_rows=8192, max_runs=4, max_batches=8, report_progress=False
            )
            mat_rows += step_res["rows_materialized"]
            if step_res["pending_runs"] == 0 or step_res["batches_committed"] == 0:
                break
        mat_s = max(1e-6, time.perf_counter() - t_mat0)

        # 5. Cold series_cache 6-panel metric_query AFTER columnar materialization
        series_cache.clear_memory()
        for f in (root / ".visml-cache").glob("series-*"):
            f.unlink(missing_ok=True)
        col_panel_times: list[float] = []
        for key in panel_keys:
            ts = time.perf_counter()
            tracking.metric_query(proj, query_runs, [key], max_points=450)
            col_panel_times.append(_ms(time.perf_counter() - ts))

        return {
            "runs": n_runs,
            "total_rows": total_rows,
            "db_mb": db_mb,
            "catalog_keys": len(cat),
            "cold_catalog_ms": cold_catalog_ms,
            "catalog_cancelled": cancelled,
            "cancel_latency_ms": cancel_ms,
            "non_columnar_panel1_ms": panel_times[0],
            "non_columnar_panels_2_to_6_avg_ms": round(sum(panel_times[1:]) / 5, 2),
            "non_columnar_6panels_total_ms": round(sum(panel_times), 2),
            "materialize_rows_per_sec": round(mat_rows / mat_s, 1),
            "columnar_panel1_ms": col_panel_times[0],
            "columnar_6panels_total_ms": round(sum(col_panel_times), 2),
        }
    finally:
        pass


def run_world_model(cfg: dict[str, int]) -> dict[str, Any]:
    root = _use_scratch_root()
    try:
        proj = "bench-world-model"
        n_runs = cfg["wm_runs"]
        scalar_per_run = cfg["wm_scalar_per_run"]
        table_per_run = cfg["wm_table_per_run"]
        media_dir = root / "media" / proj
        media_dir.mkdir(parents=True, exist_ok=True)

        img_paths: list[str] = []
        for i in range(4):
            rel = f"{proj}/frame_{i}.png"
            full = root / "media" / rel
            img = Image.new("RGB", (640, 360), color=(40 * i, 120, 200))
            img.save(full, format="PNG")
            img_paths.append(rel)

        for r_idx in range(n_runs):
            rid = f"wm-run-{r_idx:02d}"
            run = trackio.init(
                project=proj, id=rid, name=rid, auto_log_cpu=False, auto_log_gpu=False
            )
            run.log({"loss": 1.0})
            run.finish()
            with storage.db(proj) as wconn:
                scalar_rows = [
                    (
                        rid,
                        rid,
                        s,
                        "2026-01-01T00:00:00+00:00",
                        json.dumps(
                            {"wm/loss": 1.0 / (s + 1), "wm/psnr": 25.0 + (s % 10)}
                        ),
                    )
                    for s in range(1, scalar_per_run + 1)
                ]
                wconn.executemany(
                    "INSERT INTO metrics(run_id, run_name, step, timestamp, metrics) VALUES(?,?,?,?,?)",
                    scalar_rows,
                )
                tbl_rows = [
                    (
                        rid,
                        rid,
                        (t + 1) * 500,
                        "2026-01-01T00:10:00+00:00",
                        json.dumps(
                            {
                                "rollout/frames": {
                                    "_type": "trackio.table",
                                    "_value": [
                                        {
                                            "frame_idx": t,
                                            "psnr": 28.5 + t * 0.1,
                                            "pred": {
                                                "_type": "trackio.image",
                                                "file_path": img_paths[
                                                    t % len(img_paths)
                                                ],
                                            },
                                        }
                                    ],
                                }
                            }
                        ),
                    )
                    for t in range(table_per_run)
                ]
                wconn.executemany(
                    "INSERT INTO metrics(run_id, run_name, step, timestamp, metrics) VALUES(?,?,?,?,?)",
                    tbl_rows,
                )

        # 1. Cold table_catalog with sparse vis_table_record_ids pointers
        t0 = time.perf_counter()
        tcat = tables.table_catalog(proj)
        cold_table_catalog_ms = _ms(time.perf_counter() - t0)

        # 2. Query rollout table rows
        t1 = time.perf_counter()
        tquery = tables.query_tables(proj, keys=["rollout/frames"], limit=50)
        query_tables_ms = _ms(time.perf_counter() - t1)

        # 3. 16-way concurrent thumbnail previews (singleflight + bulkhead)
        t2 = time.perf_counter()
        with ThreadPoolExecutor(max_workers=16) as pool:
            futs = [
                pool.submit(
                    tables.read_media_preview,
                    proj,
                    img_paths[i % len(img_paths)],
                    max_width=320,
                )
                for i in range(16)
            ]
            previews = [f.result() for f in futs]
        concurrent_previews_ms = _ms(time.perf_counter() - t2)

        return {
            "scalar_rows": n_runs * scalar_per_run,
            "table_rows": n_runs * table_per_run,
            "table_catalog_entries": len(tcat),
            "cold_table_catalog_ms": cold_table_catalog_ms,
            "query_tables_rows": len(tquery.get("items", [])),
            "query_tables_ms": query_tables_ms,
            "concurrent_16_previews_ok": sum(1 for p in previews if p is not None),
            "concurrent_16_previews_ms": concurrent_previews_ms,
        }
    finally:
        pass


def run_rl_rollout(cfg: dict[str, int]) -> dict[str, Any]:
    _use_scratch_root()
    try:
        proj = "bench-rl-rollout"
        n_runs = cfg["rl_runs"]
        eps_per_run = cfg["rl_episodes_per_run"]
        n_tokens = cfg["rl_tokens"]
        rids = [f"rl-run-{i:02d}" for i in range(n_runs)]

        tokens = [f"t{i % 64}" for i in range(n_tokens)]
        streams = {
            "logp": [-0.4 - (i % 13) * 0.01 for i in range(n_tokens)],
            "ref_logp": [-0.42 - (i % 11) * 0.01 for i in range(n_tokens)],
            "kl": [(i % 7) * 0.001 for i in range(n_tokens)],
            "adv": [0.2 if i % 2 == 0 else -0.2 for i in range(n_tokens)],
        }

        sample_ep_id = ""
        for r_idx, rid in enumerate(rids):
            run = trackio.init(
                project=proj, id=rid, name=rid, auto_log_cpu=False, auto_log_gpu=False
            )
            run.log({"reward/mean": 0.5 + 0.05 * r_idx})
            run.finish()
            batch = []
            for e in range(eps_per_run):
                marker = (
                    "rare-needle-verifier-hit 策略收敛验证"
                    if (r_idx == 1 and e == eps_per_run // 2)
                    else f"routine step {e} chain-of-thought reasoning trace"
                )
                batch.append(
                    dict(
                        step=e,
                        sample_id=f"prompt-{e:04d}",
                        sampling_group="grpo-g0",
                        sample_index=r_idx,
                        reward=round((e % 10) * 0.1, 2),
                        scores={"exact": e % 2 == 0, "verdict": e % 5},
                        messages=[
                            {
                                "turn": 0,
                                "role": "user",
                                "content": f"Solve math problem #{e}",
                            },
                            {
                                "turn": 1,
                                "role": "assistant",
                                "content": marker + " " + ("step " * 40),
                            },
                        ],
                        tokens=tokens,
                        streams=streams,
                    )
                )
                if len(batch) >= 64:
                    saved = episodes.record_episodes(proj, rid, batch)
                    if not sample_ep_id:
                        sample_ep_id = saved[0]["id"]
                    batch.clear()
            if batch:
                saved = episodes.record_episodes(proj, rid, batch)
                if not sample_ep_id:
                    sample_ep_id = saved[0]["id"]

        with storage.db(proj, readonly=True) as conn:
            avg_header_bytes = round(
                float(
                    conn.execute(
                        "SELECT AVG(length(payload)) FROM vis_episodes"
                    ).fetchone()[0]
                    or 0.0
                ),
                1,
            )
            avg_blob_bytes = round(
                float(
                    conn.execute(
                        "SELECT AVG(length(payload)) FROM vis_episode_payloads"
                    ).fetchone()[0]
                    or 0.0
                ),
                1,
            )

        # 1. Cold header list (builds sidecar vis_episodes without touching cold blobs)
        t0 = time.perf_counter()
        listed = episodes.list_episodes(proj, limit=50)
        cold_list_ms = _ms(time.perf_counter() - t0)

        # 2. Warm header list
        t1 = time.perf_counter()
        episodes.list_episodes(proj, limit=50, sort_by="reward", descending=True)
        warm_list_ms = _ms(time.perf_counter() - t1)

        # 3. Single episode detail load (decompress + stream unpack)
        t2 = time.perf_counter()
        detail = episodes.get_episode(proj, sample_ep_id)
        get_detail_ms = _ms(time.perf_counter() - t2)

        # 4. Cold FTS5 build + search, then warm FTS5 search (ASCII + CJK)
        t3 = time.perf_counter()
        fts_ascii = episodes.list_episodes(
            proj, search="rare-needle-verifier-hit", search_content=True
        )
        cold_fts_ms = _ms(time.perf_counter() - t3)

        t4 = time.perf_counter()
        fts_cjk = episodes.list_episodes(
            proj, search="策略收敛验证", search_content=True
        )
        warm_fts_cjk_ms = _ms(time.perf_counter() - t4)

        # 5. Delete 1 run and measure incremental sidecar resync
        SQLiteStorage.delete_run(proj, rids[-1], run_id=rids[-1])
        t5 = time.perf_counter()
        after_del = episodes.list_episodes(
            proj, search="策略收敛验证", search_content=True
        )
        delete_1_run_resync_ms = _ms(time.perf_counter() - t5)

        return {
            "total_episodes": n_runs * eps_per_run,
            "tokens_per_episode": n_tokens,
            "avg_hot_header_bytes": avg_header_bytes,
            "avg_cold_blob_bytes": avg_blob_bytes,
            "cold_list_ms": cold_list_ms,
            "warm_list_ms": warm_list_ms,
            "get_detail_ms": get_detail_ms,
            "detail_tokens_verified": len(detail["tokens"]),
            "cold_fts_build_and_search_ms": cold_fts_ms,
            "warm_fts_cjk_search_ms": warm_fts_cjk_ms,
            "fts_ascii_hits": fts_ascii["total"],
            "fts_cjk_hits": fts_cjk["total"],
            "delete_1_run_resync_ms": delete_1_run_resync_ms,
            "post_delete_hits": after_del["total"],
            "list_total_before_delete": listed["total"],
        }
    finally:
        pass


def run_live_mixed(cfg: dict[str, int]) -> dict[str, Any]:
    _use_scratch_root()
    try:
        proj = "bench-live-mixed"
        # Initialize with real Trackio schema, then insert 2 legacy non-columnar runs
        # via raw SQL so the background materializer has real legacy work to convert.
        SQLiteStorage.init_db(proj)
        keys = [f"train/m_{k:02d}" for k in range(8)]
        with storage.db(proj) as wconn:
            for r_idx in range(2):
                rid = f"ssl-run-{r_idx:03d}"
                wconn.execute(
                    "INSERT INTO configs(run_id, run_name, config, created_at) VALUES(?,?,?,?)",
                    (rid, rid, "{}", "2026-01-01T00:00:00+00:00"),
                )
                wconn.executemany(
                    "INSERT INTO metrics(run_id, run_name, step, timestamp, metrics) VALUES(?,?,?,?,?)",
                    [
                        (
                            rid,
                            rid,
                            s,
                            "2026-01-01T00:00:00+00:00",
                            json.dumps({k: round(1.0 / (s + 1), 5) for k in keys}),
                        )
                        for s in range(3000)
                    ],
                )

        live_rid = "live-trainer"
        run = trackio.init(
            project=proj,
            id=live_rid,
            name=live_rid,
            auto_log_cpu=False,
            auto_log_gpu=False,
        )
        run.log({"train/m_00": 1.0, "train/m_01": 0.1})

        stop = threading.Event()
        errors: list[str] = []
        read_latencies: list[float] = []
        mat_yields = 0
        mat_batches = 0
        writes_done = 0

        def _writer():
            nonlocal writes_done
            try:
                for step in range(1, cfg["mixed_write_batches"] + 1):
                    if stop.is_set():
                        break
                    run.log(
                        {
                            "train/m_00": round(1.0 / (step + 1), 5),
                            "train/m_01": round(min(1.0, step * 0.01), 5),
                        },
                        step=step,
                    )
                    if step % 5 == 0:
                        episodes.record_episode(
                            proj,
                            live_rid,
                            step=step,
                            sample_id=f"live-{step}",
                            reward=0.5,
                            messages=[
                                {
                                    "turn": 0,
                                    "role": "assistant",
                                    "content": f"live trace {step}",
                                }
                            ],
                        )
                    writes_done += 1
                    time.sleep(0.005)
            except Exception as exc:
                errors.append(f"writer: {type(exc).__name__}: {exc}")

        def _materializer_loop():
            nonlocal mat_yields, mat_batches
            try:
                while not stop.is_set():
                    res = materializer.materialize_project_step(
                        proj,
                        batch_rows=1000,
                        max_runs=1,
                        max_batches=1,
                        should_yield=read_guard.has_active_foreground_reads,
                        busy_timeout_ms=150,
                        report_progress=False,
                    )
                    if res["yielded"]:
                        mat_yields += 1
                    mat_batches += int(res["batches_committed"])
                    if res["pending_runs"] == 0:
                        break
                    time.sleep(0.005)
            except Exception as exc:
                errors.append(f"materializer: {type(exc).__name__}: {exc}")

        w_thread = threading.Thread(target=_writer, daemon=True)
        m_thread = threading.Thread(target=_materializer_loop, daemon=True)
        w_thread.start()
        m_thread.start()

        try:
            for i in range(cfg["mixed_read_iters"]):
                t0 = time.perf_counter()
                with read_guard.track_foreground_read():
                    tracking.metric_query(
                        proj, [live_rid, "ssl-run-000"], ["train/m_00"], max_points=300
                    )
                    if i % 3 == 0:
                        episodes.list_episodes(proj, limit=20)
                read_latencies.append(_ms(time.perf_counter() - t0))
                time.sleep(0.003)
        except Exception as exc:
            errors.append(f"reader: {type(exc).__name__}: {exc}")
        finally:
            stop.set()
            w_thread.join(timeout=5.0)
            m_thread.join(timeout=5.0)
            run.finish()

        return {
            "writes_completed": writes_done,
            "reads_completed": len(read_latencies),
            "read_p50_ms": _percentile(read_latencies, 50),
            "read_p95_ms": _percentile(read_latencies, 95),
            "materializer_batches_committed": mat_batches,
            "materializer_yields_to_foreground": mat_yields,
            "lock_or_runtime_errors": len(errors),
            "errors": errors,
        }
    finally:
        pass


def main() -> int:
    parser = argparse.ArgumentParser(description="Vis-ML 4-Workload Benchmark Suite")
    parser.add_argument(
        "--profile",
        choices=("all", "visual_ssl", "world_model", "rl_rollout", "live_mixed"),
        default="all",
    )
    parser.add_argument(
        "--scale",
        choices=tuple(SCALES),
        default="quick",
    )
    parser.add_argument("--json-out", type=Path, default=None)
    args = parser.parse_args()

    cfg = SCALES[args.scale]
    runners = {
        "visual_ssl": run_visual_ssl,
        "world_model": run_world_model,
        "rl_rollout": run_rl_rollout,
        "live_mixed": run_live_mixed,
    }
    selected = list(runners) if args.profile == "all" else [args.profile]
    results: dict[str, Any] = {"scale": args.scale, "profiles": {}}
    try:
        for name in selected:
            t0 = time.perf_counter()
            metrics = runners[name](cfg)
            metrics["profile_wall_ms"] = _ms(time.perf_counter() - t0)
            results["profiles"][name] = metrics
            print(f"\n=== Profile: {name} ({args.scale}) ===")
            for k, v in metrics.items():
                print(f"  {k}: {v}")
    finally:
        shutil.rmtree(_BENCH_ROOT, ignore_errors=True)

    if args.json_out is not None:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(json.dumps(results, indent=2), encoding="utf-8")
        print(f"\nWrote JSON report to {args.json_out}")

    # Fail exit code if live_mixed observed any lock/runtime errors.
    mixed = results["profiles"].get("live_mixed")
    if mixed and mixed.get("lock_or_runtime_errors", 0) > 0:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
