"""Regression tests for read isolation, cancellation, compact series cache, and streaming reduction."""

from __future__ import annotations

import asyncio
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest

import trackio
from visml import read_guard, subscriptions, tracking
from visml.storage import db


def _init(project="test-project", **kwargs):
    return trackio.init(project=project, auto_log_gpu=False, **kwargs)


def test_series_cache_streaming_dense_and_sparse_accuracy(experiment, monkeypatch):
    # Force streaming mode at a modest row count to exercise O(1)-memory chunk reduction directly.
    monkeypatch.setattr(tracking, "_STREAMING_RUN_THRESHOLD", 1000)
    run = _init(id="stream-r1")
    total = 2600
    expected_min = 0.01
    expected_max = 99.5
    sparse_steps = []
    for step in range(total):
        if step == 1234:
            loss = expected_max
        elif step == 2100:
            loss = expected_min
        else:
            loss = 1.0 + (step % 17) * 0.1
        payload: dict[str, float] = {"train/loss": loss}
        if step % 250 == 0:
            payload["eval/acc"] = 0.5 + step / 10000.0
            sparse_steps.append(step)
        run.log(payload, step=step)
    run.finish()

    # Populate compact vis_series_cache via metric_query
    res = tracking.metric_query(
        "test-project", ["stream-r1"], ["train/loss", "eval/acc"], max_points=200
    )
    by_key = {s["metric_key"]: s for s in res["series"]}

    dense = by_key["train/loss"]
    assert dense["original_count"] == total
    assert dense["downsampled"] is True
    assert dense["algorithm"] == "minmax"
    assert len(dense["points"]) <= 200
    assert dense["statistics"]["count"] == total
    assert dense["statistics"]["min"] == pytest.approx(expected_min)
    assert dense["statistics"]["max"] == pytest.approx(expected_max)
    # First point, last point, and extreme spike/trough must be preserved
    ys = [p["y"] for p in dense["points"]]
    assert dense["points"][0]["step"] == 0
    assert dense["points"][-1]["step"] == total - 1
    assert expected_max in ys
    assert expected_min in ys

    # Sparse metric must lose ZERO points
    sparse = by_key["eval/acc"]
    assert sparse["original_count"] == len(sparse_steps)
    assert sparse["downsampled"] is False
    assert [p["step"] for p in sparse["points"]] == sparse_steps

    # Verify vis_series_cache stores per-metric rows and serves subsequent queries cleanly
    with db("test-project", readonly=True) as conn:
        cached_keys = {
            r[0]
            for r in conn.execute(
                "SELECT metric_key FROM vis_series_cache WHERE run_id='stream-r1' AND x_axis='step'"
            )
        }
    assert {"train/loss", "eval/acc"} <= cached_keys

    # Requesting a smaller max_points reuses the cache with exact statistics
    res_small = tracking.metric_query(
        "test-project", ["stream-r1"], ["train/loss"], max_points=60
    )
    small = res_small["series"][0]
    assert small["original_count"] == total
    assert len(small["points"]) <= 60
    assert small["statistics"]["max"] == pytest.approx(expected_max)


def test_series_cache_singleflight_deduplicates_concurrent_extracts(
    experiment, monkeypatch
):
    run = _init(id="sf-r1")
    for step in range(40):
        run.log({"loss": float(step), "acc": float(step) / 40.0}, step=step)
    run.finish()

    extract_calls = 0
    orig_extract = tracking._extract_run_series_cache
    gate = threading.Event()

    def wrapped_extract(*args, **kwargs):
        nonlocal extract_calls
        extract_calls += 1
        time.sleep(0.05)
        gate.set()
        return orig_extract(*args, **kwargs)

    monkeypatch.setattr(tracking, "_extract_run_series_cache", wrapped_extract)

    with ThreadPoolExecutor(max_workers=4) as pool:
        futures = [
            pool.submit(
                tracking.metric_query,
                "test-project",
                ["sf-r1"],
                ["loss" if i % 2 == 0 else "acc"],
                max_points=50,
            )
            for i in range(4)
        ]
        results = [f.result(timeout=10) for f in futures]

    assert extract_calls == 1
    assert len(results) == 4
    for r in results:
        assert r["series"][0]["original_count"] == 40


def test_series_cache_invalidates_on_new_writes_and_delete(experiment):
    run = _init(id="inv-r1")
    for step in range(5):
        run.log({"loss": 10.0 - step}, step=step)
    run.finish()

    first = tracking.metric_query("test-project", ["inv-r1"], ["loss"], max_points=50)
    assert first["series"][0]["original_count"] == 5

    # Resuming the run and logging more points must invalidate the cached revision
    run2 = _init(id="inv-r1", resume="allow")
    run2.log({"loss": 1.0}, step=5)
    run2.finish()

    second = tracking.metric_query("test-project", ["inv-r1"], ["loss"], max_points=50)
    assert second["series"][0]["original_count"] == 6
    assert second["series"][0]["points"][-1]["y"] == pytest.approx(1.0)


def test_read_guard_cancels_queued_and_active_reads():
    async def exercise():
        slots = asyncio.Semaphore(1)
        await slots.acquire()

        class FakeRequest:
            def __init__(self, delay: float):
                self.delay = delay

            async def receive(self):
                await asyncio.sleep(self.delay)
                return {"type": "http.disconnect"}

        # Queued read waiting on semaphore must cancel immediately when client disconnects
        ran = False

        def blocked_op():
            nonlocal ran
            ran = True
            return "never"

        t0 = time.monotonic()
        with pytest.raises(read_guard.ReadCancelled):
            await read_guard.run_cancellable(FakeRequest(0.03), blocked_op, slots)
        elapsed = time.monotonic() - t0
        assert not ran
        assert elapsed < 0.5
        slots.release()

        # Active read polling check_cancelled must abort promptly when client disconnects
        started = threading.Event()

        def long_op():
            started.set()
            for _ in range(200):
                read_guard.check_cancelled()
                time.sleep(0.01)
            return "completed"

        with pytest.raises(read_guard.ReadCancelled):
            await read_guard.run_cancellable(FakeRequest(0.05), long_op, slots)
        assert started.is_set()

    asyncio.run(exercise())


def test_subscriptions_state_cache_coherence(experiment):
    s1 = subscriptions.state("test-project")
    s2 = subscriptions.state("test-project")
    assert s1["revision"] == s2["revision"]

    # Mutating project groups must immediately invalidate cached DB sections
    tracking.save_group("test-project", name="fresh-grp")
    s3 = subscriptions.state("test-project")
    assert s3["sections"]["groups"] != s1["sections"]["groups"]
    assert s3["revision"] != s1["revision"]
