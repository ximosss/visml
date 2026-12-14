"""Regression tests for Phase 1 runtime execution plane & cold-start hardening."""

from __future__ import annotations

import json
import sqlite3
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest
from starlette.routing import Route

from visml import (
    app as visml_app,
)
from visml import (
    columnar,
    facts,
    metric_projection,
    query_cache,
    read_guard,
    series_cache,
    storage,
    tables,
    tracking,
)


def _create_non_columnar_project(
    monkeypatch, tmp_path, project: str, rows: list[tuple[str, int, dict]]
) -> None:
    """Create a realistic legacy/imported non-columnar project DB."""
    monkeypatch.setattr("trackio.utils.TRACKIO_DIR", tmp_path)
    storage._MIGRATED_DBS.clear()
    facts._QUERY_MEM_CACHE.clear()
    series_cache.clear_memory()

    db_path = tmp_path / f"{project}.db"
    conn = sqlite3.connect(db_path)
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

    with storage.db(project) as wconn:
        seen_runs: set[str] = set()
        for rid, step, payload in rows:
            if rid not in seen_runs:
                seen_runs.add(rid)
                wconn.execute(
                    "INSERT INTO configs(run_id, run_name, config, timestamp) VALUES(?,?,?,?)",
                    (rid, rid, "{}", "2026-01-01T00:00:00+00:00"),
                )
            wconn.execute(
                "INSERT INTO metrics(run_id, run_name, step, timestamp, metrics) VALUES(?,?,?,?,?)",
                (
                    rid,
                    rid,
                    step,
                    f"2026-01-01T00:00:{step % 60:02d}+00:00",
                    json.dumps(payload),
                ),
            )


def test_cancel_by_default_gate_on_all_get_routes(monkeypatch, tmp_path):
    """Every GET route (except explicit fast_meta health/schema) must be cancellable."""
    monkeypatch.setattr("trackio.utils.TRACKIO_DIR", tmp_path)
    app = visml_app.create_app(lock=False)
    get_routes: dict[str, bool] = {}
    for route in app.routes:
        if not isinstance(route, Route):
            continue
        if not route.path.startswith("/api/vis/v1/"):
            continue
        methods = route.methods or set()
        if "GET" in methods:
            cancellable = bool(getattr(route, "_visml_cancellable", False))
            fast_meta = bool(getattr(route, "_visml_fast_meta", False))
            get_routes[route.path] = cancellable
            if fast_meta:
                assert route.path in (
                    "/api/vis/v1/health",
                    "/api/vis/v1/schema",
                    "/api/vis/v1/projects/{p}/indexing",
                )
            else:
                assert cancellable, f"GET route missing cancellable guard: {route.path}"

    # Verify previously-missing heavy read routes are now explicitly guarded.
    for path in (
        "/api/vis/v1/projects/{p}/layouts/{name}",
        "/api/vis/v1/projects/{p}/ideas",
        "/api/vis/v1/projects/{p}/media",
        "/api/vis/v1/projects/{p}/metrics/catalog",
    ):
        assert get_routes.get(path) is True


def test_keyed_gate_singleflight_and_cooperative_cancel():
    gate = read_guard.KeyedGate()
    leader_entered = threading.Event()
    release_leader = threading.Event()
    waited_flags: list[bool] = []

    def leader():
        with gate.acquire("k") as waited:
            waited_flags.append(waited)
            leader_entered.set()
            release_leader.wait(2.0)

    def cancelled_waiter():
        stop = threading.Event()
        token = read_guard._cancellation.set(stop)
        try:
            threading.Timer(0.08, stop.set).start()
            with pytest.raises(read_guard.ReadCancelled):
                with gate.acquire("k"):
                    pass
        finally:
            read_guard._cancellation.reset(token)

    def normal_waiter():
        with gate.acquire("k") as waited:
            waited_flags.append(waited)

    t_leader = threading.Thread(target=leader)
    t_leader.start()
    assert leader_entered.wait(1.0)

    t0 = time.monotonic()
    t_cancel = threading.Thread(target=cancelled_waiter)
    t_cancel.start()
    t_cancel.join(timeout=1.0)
    assert not t_cancel.is_alive()
    assert time.monotonic() - t0 < 0.8

    t_wait = threading.Thread(target=normal_waiter)
    t_wait.start()
    time.sleep(0.08)
    release_leader.set()
    t_leader.join(timeout=1.0)
    t_wait.join(timeout=1.0)
    assert waited_flags == [False, True]


def test_bulkhead_limits_concurrency_and_cancels_waiters():
    bh = read_guard.Bulkhead(2)
    entered = threading.Barrier(2)
    release = threading.Event()

    def hold():
        with bh.acquire():
            entered.wait(timeout=1.0)
            release.wait(timeout=2.0)

    threads = [threading.Thread(target=hold) for _ in range(2)]
    for t in threads:
        t.start()
    time.sleep(0.08)

    stop = threading.Event()
    token = read_guard._cancellation.set(stop)
    try:
        threading.Timer(0.08, stop.set).start()
        t0 = time.monotonic()
        with pytest.raises(read_guard.ReadCancelled):
            with bh.acquire():
                pass
        assert time.monotonic() - t0 < 0.8
    finally:
        read_guard._cancellation.reset(token)
        release.set()
        for t in threads:
            t.join(timeout=1.0)


def test_run_cancellable_subprocess_kills_promptly():
    stop = threading.Event()
    token = read_guard._cancellation.set(stop)
    try:
        threading.Timer(0.08, stop.set).start()
        t0 = time.monotonic()
        with pytest.raises(read_guard.ReadCancelled):
            read_guard.run_cancellable_subprocess(
                [sys.executable, "-c", "import time; time.sleep(10)"],
                timeout=5.0,
                poll_interval=0.02,
            )
        assert time.monotonic() - t0 < 1.0
    finally:
        read_guard._cancellation.reset(token)


def test_catalog_chunked_checkpoint_resumes_and_coalesces_singleflight(
    monkeypatch, tmp_path
):
    rows: list[tuple[str, int, dict]] = []
    # 4 contiguous runs (r0..r3)
    for i in range(4):
        for s in range(10):
            rows.append((f"r{i}", s, {"loss": float(s) + i, f"m_{i}": float(s)}))
    # 2 interleaved runs (ia, ib)
    for s in range(10):
        rows.append(("ia", s, {"loss": float(s), "inter_a": 1.0}))
        rows.append(("ib", s, {"loss": float(s), "inter_b": 2.0}))
    _create_non_columnar_project(monkeypatch, tmp_path, "p-cat", rows)

    # Force checkpointing after every 10 rows and abort after 2 runs are scanned.
    monkeypatch.setattr(tracking, "_CATALOG_CHECKPOINT_ROWS", 10)
    monkeypatch.setattr(tracking, "_CATALOG_CHECKPOINT_INTERVAL_S", 0.0)
    orig_scan = tracking._scan_run_catalog_rows
    scanned_rids: list[str] = []

    def abort_after_two(conn, rid, **kw):
        if len(scanned_rids) >= 2:
            raise read_guard.ReadCancelled
        scanned_rids.append(rid)
        return orig_scan(conn, rid, **kw)

    monkeypatch.setattr(tracking, "_scan_run_catalog_rows", abort_after_two)
    with pytest.raises(read_guard.ReadCancelled):
        tracking.catalog("p-cat")
    assert len(scanned_rids) == 2

    # Partial progress must be persisted in run_catalog_meta without final blob.
    qpath = query_cache.cache_path(tmp_path, "p-cat")
    assert qpath.is_file()
    qconn = sqlite3.connect(qpath)
    meta_rids = {
        r[0] for r in qconn.execute("SELECT run_id FROM run_catalog_meta").fetchall()
    }
    blob_count = qconn.execute(
        "SELECT COUNT(*) FROM query_blobs WHERE kind='catalog'"
    ).fetchone()[0]
    qconn.close()
    assert meta_rids == set(scanned_rids)
    assert blob_count == 0

    # Resume: already-checkpointed runs must NOT be re-scanned!
    resumed_rids: list[str] = []

    def track_resumed(conn, rid, **kw):
        resumed_rids.append(rid)
        return orig_scan(conn, rid, **kw)

    monkeypatch.setattr(tracking, "_scan_run_catalog_rows", track_resumed)
    res = tracking.catalog("p-cat")
    assert set(resumed_rids).isdisjoint(meta_rids)
    keys = {e["key"]: e for e in res}
    assert set(keys) == {
        "loss",
        "m_0",
        "m_1",
        "m_2",
        "m_3",
        "inter_a",
        "inter_b",
    }
    assert keys["loss"]["count"] == 60
    assert keys["inter_a"]["count"] == 10
    assert keys["inter_b"]["count"] == 10

    # Now wipe sidecar + memory cache and hammer with 4 concurrent threads:
    # singleflight must execute per-run scan at most ONCE per run.
    qpath.unlink()
    facts._QUERY_MEM_CACHE.clear()
    concurrent_scans: list[str] = []
    scan_lock = threading.Lock()

    def slow_scan(conn, rid, **kw):
        time.sleep(0.03)
        with scan_lock:
            concurrent_scans.append(rid)
        return orig_scan(conn, rid, **kw)

    monkeypatch.setattr(tracking, "_scan_run_catalog_rows", slow_scan)
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(lambda _: tracking.catalog("p-cat"), range(4)))
    for r in results:
        assert r == res
    # Each contiguous run scanned exactly once across all 4 concurrent callers.
    assert len(concurrent_scans) == len(set(concurrent_scans))


def test_non_columnar_narrow_large_run_caches_sibling_keys_in_one_pass(
    monkeypatch, tmp_path
):
    """Non-columnar large narrow run caches all sibling keys in 1 pass, not N."""
    rows = [
        ("big", s, {f"k{i}": float(s * 10 + i) for i in range(6)}) for s in range(80)
    ]
    _create_non_columnar_project(monkeypatch, tmp_path, "p-narrow", rows)

    # Lower scoped threshold so 80 rows takes the large-run path in offline test.
    monkeypatch.setattr(metric_projection, "_SCOPED_MIN_ROWS", 50)
    monkeypatch.setattr(metric_projection, "STREAMING_RUN_THRESHOLD", 50)
    monkeypatch.setattr(metric_projection, "_JSON_OPPORTUNISTIC_MAX_KEYS", 16)

    # Ensure no columnar metadata exists for this legacy run.
    with storage.db("p-narrow", readonly=True) as conn:
        assert columnar.read_run_columnar_info(conn, "big", mut_seq=0) is None

    # First query requests ONLY k0.
    r0 = tracking.metric_query("p-narrow", ["big"], ["k0"], max_points=256)
    assert r0["series"][0]["original_count"] == 80
    series_cache.flush()

    # Subsequent queries for k1..k5 must hit series-v4 / memory with ZERO rescans!
    def fail_if_rescanned(*args, **kwargs):
        raise AssertionError(
            "Non-columnar sibling key triggered unexpected full run rescan"
        )

    monkeypatch.setattr(
        metric_projection, "extract_run_series_cache", fail_if_rescanned
    )
    monkeypatch.setattr(tracking, "_get_or_build_run_series", _proxy_get_or_build())
    for idx in range(1, 6):
        ri = tracking.metric_query("p-narrow", ["big"], [f"k{idx}"], max_points=256)
        assert ri["series"][0]["original_count"] == 80
        assert ri["series"][0]["points"][0]["y"] == float(idx)


def _proxy_get_or_build():
    def _call(*args, **kwargs):
        return metric_projection.get_or_build_run_series(
            *args, extract_fn=metric_projection.extract_run_series_cache, **kwargs
        )

    return _call


def test_non_columnar_wide_run_respects_opportunistic_key_budget(monkeypatch, tmp_path):
    """Wide non-columnar runs cap opportunistic sibling caching to extra_key_budget."""
    rows = [("wide", s, {f"k{i}": float(s + i) for i in range(12)}) for s in range(60)]
    _create_non_columnar_project(monkeypatch, tmp_path, "p-wide", rows)
    with storage.db("p-wide", readonly=True) as conn:
        extracted = metric_projection.extract_run_series_cache(
            conn,
            "wide",
            x_axis="step",
            run_defs={},
            bounds={"n": 60, "min_id": 1, "max_id": 60},
            requested=frozenset({"k0"}),
            extra_key_budget=3,
        )
    assert "k0" in extracted
    assert len(extracted) == 4  # 1 requested + 3 opportunistic budget


def test_media_preview_thumbnail_coalesces_concurrent_requests(monkeypatch, tmp_path):
    from PIL import Image

    _create_non_columnar_project(monkeypatch, tmp_path, "p-media", [])
    media_dir = tmp_path / "media" / "p-media"
    media_dir.mkdir(parents=True)
    img_path = media_dir / "frame.png"
    Image.new("RGB", (800, 600), color=(40, 120, 200)).save(img_path, format="PNG")

    calls = 0
    calls_lock = threading.Lock()
    orig_open = Image.open

    def counted_open(*args, **kwargs):
        nonlocal calls
        with calls_lock:
            calls += 1
        time.sleep(0.05)
        return orig_open(*args, **kwargs)

    monkeypatch.setattr(Image, "open", counted_open)
    with ThreadPoolExecutor(max_workers=4) as pool:
        outs = list(
            pool.map(
                lambda _: tables.read_media_preview(
                    "p-media", "p-media/frame.png", max_width=200
                ),
                range(4),
            )
        )
    assert all(out is not None and out[1] == "image/webp" for out in outs)
    assert calls == 1
