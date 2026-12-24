"""Unit and concurrency tests for vectorized columnar metric_query hotpaths."""

from __future__ import annotations

import math
import threading
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import pytest

from visml import (
    columnar,
    metric_projection,
    query_cache,
    read_guard,
    storage,
    tracking,
)


def _scalar_ema(vals: list[float], smooth: float) -> list[float]:
    out: list[float] = []
    last = 0.0
    for idx, v in enumerate(vals, start=1):
        last = last * smooth + (1.0 - smooth) * v
        out.append(last / (1.0 - smooth**idx))
    return out


@pytest.mark.parametrize("n", [0, 1, 2, 63, 64, 65, 128, 300])
@pytest.mark.parametrize("smooth", [0.0, 0.6, 0.95, 0.999])
def test_numpy_ema_matches_scalar_reference(n: int, smooth: float) -> None:
    rng = np.random.default_rng(1234 + n)
    vals = rng.normal(loc=2.5, scale=0.8, size=n).astype(np.float64)
    got = metric_projection.numpy_ema(vals, smooth)
    if smooth == 0.0:
        assert np.array_equal(got, vals)
        return
    ref = _scalar_ema(vals.tolist(), smooth)
    assert len(got) == n
    for g, r in zip(got.tolist(), ref, strict=True):
        assert math.isclose(g, r, rel_tol=1e-12, abs_tol=1e-12)


@pytest.mark.parametrize("budget", [2, 3, 4, 5, 16, 64])
def test_numpy_minmax_indices_matches_tuple_sampler(budget: int) -> None:
    rng = np.random.default_rng(99)
    vals = rng.normal(0.0, 1.0, size=250).astype(np.float64)
    tuples = [(i, float(vals[i]), i, i + 1, "", None, None) for i in range(len(vals))]
    ref = metric_projection.minmax_sample_tuples(tuples, budget)
    picks = metric_projection.numpy_minmax_indices(vals, budget)
    got = [tuples[i] for i in picks]
    assert got == ref


def _seed_shared_producer_run(
    tmp_path,
    monkeypatch,
    *,
    project: str = "hotpath-shared",
    run_id: str = "ddp-run",
    n_rows: int = 120,
    unchunked_tail: int = 0,
    tail_nonfinite: bool = False,
) -> None:
    monkeypatch.setenv("TRACKIO_DIR", str(tmp_path))
    import trackio

    run = trackio.init(
        project=project,
        id=run_id,
        name=run_id,
        settings=trackio.Settings(disable_git=True),
    )
    run.define_metric("*", step_metric="global_step")
    for i in range(1, n_rows + 1):
        run.log(
            {
                "global_step": i * 2,
                "train/loss": round(2.0 / (1.0 + i * 0.05), 6),
                "train/int_counter": i,
            }
        )
    run.finish()

    # Attach producer rows for every logged row to simulate a multi-rank shared run,
    # and optionally insert unchunked tail rows directly above the columnar watermark.
    with storage.db(project, readonly=False) as conn:
        rows = conn.execute(
            "SELECT id, log_id, step, timestamp FROM metrics WHERE run_id=? ORDER BY id",
            (run_id,),
        ).fetchall()
        for prod in ("rank-0", "rank-1", "rank-2", "rank-tail"):
            conn.execute(
                "INSERT OR IGNORE INTO vis_run_producers("
                "id, run_id, label, pid, identity, is_primary, is_finisher, "
                "status, started_at, last_seen, config, provenance"
                ") VALUES(?, ?, ?, 1, ?, 0, 0, 'finished', 1.0, 1.0, '{}', '{}')",
                (prod, run_id, prod, prod),
            )
        for idx, (_mid, log_id, _step, _ts) in enumerate(rows):
            prod = f"rank-{idx % 3}"
            if log_id:
                conn.execute(
                    "INSERT OR REPLACE INTO vis_metric_producers(log_id, run_id, producer_id) VALUES(?, ?, ?)",
                    (log_id, run_id, prod),
                )
        # Ensure columnar chunks exist for the initial n_rows.
        wm = columnar.read_chunk_watermark(conn, run_id, mut_seq=0)
        assert wm > 0

        if unchunked_tail > 0:
            last_step = int(rows[-1][2])
            for t in range(1, unchunked_tail + 1):
                step = last_step + t
                log_id = f"tail-{run_id}-{t}"
                loss_val: float | str = (
                    "NaN"
                    if (tail_nonfinite and t == unchunked_tail)
                    else 0.1 + 0.01 * t
                )
                payload = storage.dumps(
                    {
                        "global_step": step * 2,
                        "train/loss": loss_val,
                        "train/int_counter": n_rows + t,
                    }
                )
                conn.execute(
                    "INSERT INTO metrics(run_id, run_name, step, timestamp, metrics, log_id) "
                    "VALUES(?, ?, ?, '2026-01-01T00:00:00+00:00', ?, ?)",
                    (run_id, run_id, step, payload, log_id),
                )
                conn.execute(
                    "INSERT OR REPLACE INTO vis_metric_producers(log_id, run_id, producer_id) "
                    "VALUES(?, ?, 'rank-tail')",
                    (log_id, run_id),
                )
            conn.execute(
                "UPDATE vis_data_revisions SET revision = revision + 1 WHERE run_id=?",
                (run_id,),
            )


def test_shared_producer_run_uses_columnar_and_preserves_producers(
    tmp_path, monkeypatch
) -> None:
    _seed_shared_producer_run(tmp_path, monkeypatch, n_rows=120, unchunked_tail=5)

    # 1. Non-standard smoothed path (producer_ids=None) uses columnar chunks + lookup_producers
    col_calls = 0
    orig_read_chunks = columnar.read_chunks_raw

    def spy_read_chunks(*args, **kwargs):
        nonlocal col_calls
        col_calls += 1
        return orig_read_chunks(*args, **kwargs)

    monkeypatch.setattr(columnar, "read_chunks_raw", spy_read_chunks)
    res_smooth = tracking.metric_query(
        "hotpath-shared",
        ["ddp-run"],
        ["train/loss", "train/int_counter"],
        x_axis="defined",
        max_points=32,
        smooth=0.6,
    )
    assert col_calls >= 1
    loss_s = res_smooth["series"][0]
    assert loss_s["original_count"] == 125
    assert loss_s["statistics"]["count"] == 125
    assert len(loss_s["points"]) <= 32
    assert all(pt["timestamp"] for pt in loss_s["points"])
    assert all(pt.get("producer_id", "").startswith("rank-") for pt in loss_s["points"])
    assert loss_s["points"][-1]["producer_id"] == "rank-tail"
    assert isinstance(loss_s["points"][0]["x"], int)

    # 2. Explicit producer_ids filter still restricts strictly to rank-1
    res_filtered = tracking.metric_query(
        "hotpath-shared",
        ["ddp-run"],
        ["train/loss"],
        x_axis="defined",
        max_points=64,
        smooth=0.6,
        producer_ids=["rank-1"],
    )
    filt_s = res_filtered["series"][0]
    assert filt_s["original_count"] == 40
    assert all(pt.get("producer_id") == "rank-1" for pt in filt_s["points"])

    # 3. Standard series_cache path (smooth=0.0) preserves producers end-to-end,
    # and scoped extraction (used for >=10k-row shared runs) uses columnar + lookup_producers
    prev_col_calls = col_calls
    with storage.db("hotpath-shared", readonly=True) as conn:
        ext = metric_projection.extract_run_series_cache(
            conn,
            "ddp-run",
            x_axis="defined",
            run_defs={"*": {"step_metric": "global_step"}},
            requested=frozenset(["train/loss"]),
            include_producers=True,
        )
    assert col_calls > prev_col_calls
    assert ext["train/loss"][0] == 125
    assert ext["train/loss"][5][-1][6] == "rank-tail"
    assert all(
        len(pt) == 7 and pt[6].startswith("rank-") for pt in ext["train/loss"][5]
    )

    res_std = tracking.metric_query(
        "hotpath-shared",
        ["ddp-run"],
        ["train/loss"],
        x_axis="defined",
        max_points=32,
        smooth=0.0,
    )
    std_s = res_std["series"][0]
    assert std_s["original_count"] == 125
    assert all(pt.get("producer_id", "").startswith("rank-") for pt in std_s["points"])
    assert std_s["points"][-1]["producer_id"] == "rank-tail"


def test_columnar_with_nonfinite_tail_falls_back_cleanly(tmp_path, monkeypatch) -> None:
    _seed_shared_producer_run(
        tmp_path,
        monkeypatch,
        project="hotpath-nan-tail",
        n_rows=80,
        unchunked_tail=3,
        tail_nonfinite=True,
    )
    res = tracking.metric_query(
        "hotpath-nan-tail",
        ["ddp-run"],
        ["train/loss"],
        x_axis="step",
        max_points=64,
        smooth=0.5,
    )
    s = res["series"][0]
    assert s["original_count"] == 83
    assert s["statistics"]["count"] == 82
    assert s["points"][-1]["nonfinite"] == "NaN"
    assert s["points"][-1]["y"] is None
    assert s["points"][-1]["producer_id"] == "rank-tail"


def test_metric_query_singleflight_coalesces_concurrent_misses(
    tmp_path, monkeypatch
) -> None:
    _seed_shared_producer_run(tmp_path, monkeypatch, project="hotpath-sf", n_rows=100)
    monkeypatch.setattr(query_cache, "read_blob", lambda *a, **k: None)
    monkeypatch.setattr(query_cache, "write_blob", lambda *a, **k: None)

    entered = threading.Event()
    release = threading.Event()
    compute_calls = 0
    orig_read_chunks = columnar.read_chunks_raw

    def slow_read_chunks(*args, **kwargs):
        nonlocal compute_calls
        compute_calls += 1
        entered.set()
        release.wait(timeout=5.0)
        return orig_read_chunks(*args, **kwargs)

    monkeypatch.setattr(columnar, "read_chunks_raw", slow_read_chunks)

    def run_one():
        return tracking.metric_query(
            "hotpath-sf",
            ["ddp-run"],
            ["train/loss"],
            x_axis="step",
            max_points=32,
            smooth=0.6,
        )

    with ThreadPoolExecutor(max_workers=6) as pool:
        futs = [pool.submit(run_one)]
        assert entered.wait(timeout=5.0)
        for _ in range(5):
            futs.append(pool.submit(run_one))
        # Give follower threads a moment to park on the singleflight event.
        threading.Event().wait(0.08)
        release.set()
        results = [f.result(timeout=5.0) for f in futs]

    assert compute_calls == 1
    assert len(results) == 6
    # Verify returned payloads are isolated copies (mutating one does not affect others).
    results[0]["series"][0]["points"].clear()
    assert len(results[1]["series"][0]["points"]) > 0


def test_metric_query_singleflight_recovers_when_leader_cancels(
    tmp_path, monkeypatch
) -> None:
    _seed_shared_producer_run(
        tmp_path, monkeypatch, project="hotpath-sf-cancel", n_rows=60
    )
    monkeypatch.setattr(query_cache, "read_blob", lambda *a, **k: None)
    monkeypatch.setattr(query_cache, "write_blob", lambda *a, **k: None)

    entered = threading.Event()
    proceed = threading.Event()
    call_no = 0
    orig_read_chunks = columnar.read_chunks_raw

    def cancel_first(*args, **kwargs):
        nonlocal call_no
        call_no += 1
        if call_no == 1:
            entered.set()
            proceed.wait(timeout=5.0)
            raise read_guard.ReadCancelled("leader disconnected")
        return orig_read_chunks(*args, **kwargs)

    monkeypatch.setattr(columnar, "read_chunks_raw", cancel_first)

    def run_one():
        return tracking.metric_query(
            "hotpath-sf-cancel",
            ["ddp-run"],
            ["train/loss"],
            x_axis="step",
            max_points=32,
            smooth=0.6,
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        leader = pool.submit(run_one)
        assert entered.wait(timeout=5.0)
        follower = pool.submit(run_one)
        threading.Event().wait(0.08)
        proceed.set()
        with pytest.raises(read_guard.ReadCancelled):
            leader.result(timeout=5.0)
        follower_res = follower.result(timeout=5.0)

    assert call_no == 2
    assert follower_res["series"][0]["original_count"] == 60


def test_metric_query_singleflight_cleans_up_on_db_exit_error(
    tmp_path, monkeypatch
) -> None:
    _seed_shared_producer_run(
        tmp_path, monkeypatch, project="hotpath-sf-dbexit", n_rows=60
    )
    monkeypatch.setattr(query_cache, "read_blob", lambda *a, **k: None)
    monkeypatch.setattr(query_cache, "write_blob", lambda *a, **k: None)

    from contextlib import contextmanager

    orig_db = tracking.db
    calls = 0

    @contextmanager
    def failing_exit_db(*args, **kwargs):
        nonlocal calls
        calls += 1
        with orig_db(*args, **kwargs) as conn:
            yield conn
        if calls == 1:
            raise RuntimeError("simulated db.__exit__ failure")

    monkeypatch.setattr(tracking, "db", failing_exit_db)

    with pytest.raises(RuntimeError, match="simulated db.__exit__ failure"):
        tracking.metric_query(
            "hotpath-sf-dbexit",
            ["ddp-run"],
            ["train/loss"],
            x_axis="step",
            max_points=32,
            smooth=0.6,
        )

    assert not tracking._METRIC_QUERY_INFLIGHT
    # Subsequent query succeeds immediately without hanging on stale inflight state.
    res = tracking.metric_query(
        "hotpath-sf-dbexit",
        ["ddp-run"],
        ["train/loss"],
        x_axis="step",
        max_points=32,
        smooth=0.6,
    )
    assert res["series"][0]["original_count"] == 60
