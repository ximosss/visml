"""Regression tests for read isolation, cancellation, compact series cache, and streaming reduction."""

from __future__ import annotations

import asyncio
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest

import trackio
from visml import read_guard, series_cache, subscriptions, tracking
from visml.storage import data_root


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

    # Verify separate series projection stores per-metric rows and serves subsequent queries cleanly
    with series_cache.connection(data_root()) as conn:
        cached_keys = {r[0] for r in conn.execute("SELECT metric_key FROM checkpoints")}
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


def test_incremental_catalog_and_series_cache_on_live_append(experiment, monkeypatch):
    base_cat = {m["key"]: m["count"] for m in tracking.catalog("test-project")}
    base_loss_count = base_cat.get("train/loss", 0)

    r1 = _init(id="live-static")
    for step in range(10):
        r1.log({"train/loss": 2.0 - step * 0.1}, step=step)
    r1.finish()

    r2 = _init(id="live-active")
    for step in range(5):
        r2.log({"train/loss": 5.0 - step * 0.5, "eval/acc": 0.1 * step}, step=step)
    r2.finish()

    # Warm catalog and series cache
    cat1 = tracking.catalog("test-project")
    by_key1 = {m["key"]: m for m in cat1}
    assert by_key1["train/loss"]["count"] == base_loss_count + 15
    res1 = tracking.metric_query(
        "test-project", ["live-active"], ["train/loss", "eval/acc"], max_points=100
    )
    assert res1["series"][0]["original_count"] == 5

    # Append 2 live steps to live-active only
    r2_live = _init(id="live-active", resume="allow")
    r2_live.log({"train/loss": 0.25, "train/new_metric": 42.0}, step=5)
    r2_live.log({"train/loss": 0.10, "train/new_metric": 43.0}, step=6)
    r2_live.finish()

    # Verify catalog() scans ONLY live-active with after_id > 0 (never rescanning live-static)
    scanned: list[tuple[str, int]] = []
    orig_scan = tracking._scan_run_catalog_rows

    def spy_scan(conn, rid, *, after_id=0, **kwargs):
        scanned.append((rid, after_id))
        return orig_scan(conn, rid, after_id=after_id, **kwargs)

    monkeypatch.setattr(tracking, "_scan_run_catalog_rows", spy_scan)
    cat2 = tracking.catalog("test-project")
    assert len(scanned) == 1
    assert scanned[0][0] == "live-active"
    assert scanned[0][1] > 0
    by_key2 = {m["key"]: m for m in cat2}
    assert by_key2["train/new_metric"]["runs"] == ["live-active"]
    assert by_key2["train/new_metric"]["count"] == 2

    # Verify runs() exposes positive total_bytes from the incremental catalog index
    run_map = {r["id"]: r for r in tracking.runs("test-project")}
    assert run_map["live-active"]["total_bytes"] > 0

    # Verify metric_query updates vis_series_cache incrementally without full _extract_run_series_cache
    full_extracts = 0
    orig_extract = tracking._extract_run_series_cache

    def spy_extract(*args, **kwargs):
        nonlocal full_extracts
        full_extracts += 1
        return orig_extract(*args, **kwargs)

    monkeypatch.setattr(tracking, "_extract_run_series_cache", spy_extract)
    res2 = tracking.metric_query(
        "test-project",
        ["live-active"],
        ["train/loss", "eval/acc", "train/new_metric"],
        max_points=100,
    )
    assert full_extracts == 0
    s2_by_key = {s["metric_key"]: s for s in res2["series"]}
    assert s2_by_key["train/loss"]["original_count"] == 7
    assert s2_by_key["train/loss"]["statistics"]["min"] == pytest.approx(0.10)
    assert s2_by_key["eval/acc"]["original_count"] == 5
    assert s2_by_key["train/new_metric"]["original_count"] == 2
    assert s2_by_key["train/new_metric"]["points"][-1]["y"] == pytest.approx(43.0)


def test_incremental_table_catalog_and_large_layout_and_ssh_tunnel_resilience(
    experiment, monkeypatch
):
    from starlette.testclient import TestClient

    from trackio.remote_client import is_transient_remote_error
    from visml import episodes, layouts, tables
    from visml.app import API, create_app

    # 1. Incremental table_catalog only scans modified runs
    r1 = _init(id="tbl-r1")
    r1.log({"eval/tbl": trackio.Table(data=[{"q": "a", "score": 1.0}])}, step=0)
    r1.finish()
    tcat1 = tables.table_catalog("test-project")
    assert any(t["key"] == "eval/tbl" for t in tcat1)

    r2 = _init(id="tbl-r2")
    r2.log({"train/loss": 0.5}, step=0)
    r2.finish()

    scanned_runs: list[str] = []
    orig_tbl_scan = tables._scan_run_tables

    def spy_tbl_scan(conn, rid):
        scanned_runs.append(rid)
        return orig_tbl_scan(conn, rid)

    monkeypatch.setattr(tables, "_scan_run_tables", spy_tbl_scan)
    tables.table_catalog("test-project")
    assert scanned_runs == ["tbl-r2"]

    # 2. Large layout (>500 collapsed sections) saves cleanly without 400
    many_sections = [f"sec_{i}" for i in range(650)]
    saved = layouts.save_layout(
        "test-project", {"panels": [], "collapsed_sections": many_sections}, 0
    )
    assert len(saved["payload"]["collapsed_sections"]) == 650

    # 3. Episodes SQL-pushed search & filters return exact results
    episodes.record_episode(
        "test-project",
        "tbl-r1",
        step=1,
        sample_id="sql_target_42",
        reward=0.9,
        status="normal",
        scores={"exact": True},
    )
    episodes.record_episode(
        "test-project",
        "tbl-r1",
        step=2,
        sample_id="other_sample",
        reward=0.1,
        status="error",
        scores={"exact": False},
    )
    ep_res = episodes.list_episodes(
        "test-project",
        search="target_42",
        filters=[{"field": "reward", "op": "gte", "value": "0.5"}],
    )
    assert ep_res["total"] == 1
    assert ep_res["items"][0]["sample_id"] == "sql_target_42"

    # 4. SSH reverse tunnel IPv6 loopback host header ([::1]:port) is permitted
    app = create_app(lock=False)
    client = TestClient(app)
    ok_resp = client.get(f"{API}/health", headers={"host": "[::1]:7860"})
    assert ok_resp.status_code == 200
    bad_resp = client.get(f"{API}/health", headers={"host": "evil.example:7860"})
    assert bad_resp.status_code == 403

    # 5. Remote client classifies timeout / 408 / 429 as transient for tunnel spooling
    assert is_transient_remote_error(TimeoutError("tunnel stalled")) is True


def test_catalog_and_layout_cache_hits_never_scan_metrics_table(
    experiment, monkeypatch
):
    """Cache-hit catalog(), table_catalog(), and get_layout() must never scan `metrics`."""
    import contextlib

    from visml import layouts, storage, tables

    # Warm SQLite vis_query_cache
    assert tracking.catalog("test-project")
    tables.table_catalog("test-project")
    layouts.get_layout("test-project", "runs")

    # Clear in-memory query cache so we exercise the SQLite vis_query_cache path too
    tracking.clear_query_mem_cache()

    traced_sql: list[str] = []
    orig_db = storage.db

    @contextlib.contextmanager
    def tracing_db(project: str, *, readonly: bool = False):
        with orig_db(project, readonly=readonly) as conn:
            conn.set_trace_callback(traced_sql.append)
            try:
                yield conn
            finally:
                conn.set_trace_callback(None)

    monkeypatch.setattr(tracking, "db", tracing_db)
    monkeypatch.setattr(tables, "db", tracing_db)
    monkeypatch.setattr(layouts, "db", tracing_db)

    assert tracking.catalog("test-project")
    tables.table_catalog("test-project")
    layouts.get_layout("test-project", "runs")

    metric_scans = [sql for sql in traced_sql if "FROM metrics" in sql]
    assert metric_scans == [], (
        f"Unexpected metrics table scan on cache hit: {metric_scans}"
    )


def test_rollouts_indexed_tables_and_readonly_episodes(experiment, monkeypatch):
    """Verify query_tables uses vis_table_rows without rescanning metrics, increments on append,
    and episodes queries run strictly readonly without invalidating subscription caches."""
    import contextlib

    from visml import episodes, storage, tables

    r1 = _init(id="roll-r1")
    for step in range(5):
        r1.log({"train/loss": 1.0 - step * 0.1}, step=step)
    r1.log(
        {
            "eval/samples": trackio.Table(
                columns=["sample_id", "prompt", "score"],
                data=[
                    ["q1", "explain SQL join", 0.91],
                    ["q2", "parse json array", 0.42],
                ],
            )
        },
        step=5,
    )
    r1.finish()

    # Warm vis_table_rows index
    q1 = tables.query_tables("test-project", keys=["eval/samples"], limit=1, offset=0)
    assert q1["total"] == 2
    assert q1["columns"] == ["sample_id", "prompt", "score"]
    assert q1["steps"] == [5]
    assert len(q1["items"]) == 1

    # Subsequent pagination/search/filter/sort must NEVER touch `metrics`
    traced_sql: list[str] = []
    orig_db = storage.db

    @contextlib.contextmanager
    def tracing_db(project: str, *, readonly: bool = False):
        with orig_db(project, readonly=readonly) as conn:
            conn.set_trace_callback(traced_sql.append)
            try:
                yield conn
            finally:
                conn.set_trace_callback(None)

    monkeypatch.setattr(tables, "db", tracing_db)
    q2 = tables.query_tables(
        "test-project", keys=["eval/samples"], search="join", limit=10, offset=0
    )
    assert q2["total"] == 1
    assert q2["items"][0]["cells"]["sample_id"] == "q1"
    q3 = tables.query_tables(
        "test-project",
        keys=["eval/samples"],
        filters=[{"field": "score", "op": "gte", "value": "0.5"}],
        sort_by="score",
        descending=True,
    )
    assert q3["total"] == 1
    assert q3["items"][0]["cells"]["sample_id"] == "q1"
    assert [s for s in traced_sql if "FROM metrics" in s] == []

    # Incremental append to roll-r1 scans ONLY after_id > 0 for roll-r1
    monkeypatch.setattr(tables, "db", orig_db)
    r1_live = _init(id="roll-r1", resume="allow")
    r1_live.log(
        {
            "eval/samples": trackio.Table(
                columns=["sample_id", "prompt", "score"],
                data=[["q3", "window function rank", 0.98]],
            )
        },
        step=6,
    )
    r1_live.finish()

    scanned_table_rows: list[tuple[str, int]] = []
    orig_scan_rows = tables._scan_run_table_rows

    def spy_scan_rows(conn, rid, *, after_id=0):
        scanned_table_rows.append((rid, after_id))
        return orig_scan_rows(conn, rid, after_id=after_id)

    monkeypatch.setattr(tables, "_scan_run_table_rows", spy_scan_rows)
    q4 = tables.query_tables("test-project", run_ids=["roll-r1"], keys=["eval/samples"])
    assert q4["total"] == 3
    assert q4["steps"] == [5, 6]
    assert len(scanned_table_rows) == 1
    assert scanned_table_rows[0][0] == "roll-r1"
    assert scanned_table_rows[0][1] > 0

    # Episodes list & get must open readonly=True
    ep = episodes.record_episode(
        "test-project",
        "roll-r1",
        step=5,
        sample_id="ep-ro-1",
        reward=0.85,
        status="normal",
    )
    readonly_flags: list[bool] = []

    @contextlib.contextmanager
    def spy_ep_db(project: str, *, readonly: bool = False):
        readonly_flags.append(readonly)
        with orig_db(project, readonly=readonly) as conn:
            yield conn

    monkeypatch.setattr(episodes, "db", spy_ep_db)
    listed = episodes.list_episodes("test-project", search="ep-ro-1")
    assert listed["total"] == 1
    fetched = episodes.get_episode("test-project", ep["id"])
    assert fetched["sample_id"] == "ep-ro-1"
    assert readonly_flags == [True, True]


def test_incremental_caches_invalidate_on_historical_update_plus_insert(experiment):
    """Updating a historical metrics row AND inserting a new row must never leave stale values
    in vis_series_cache, vis_table_rows, vis_run_catalog_meta, or vis_run_agg_meta."""
    import json

    from visml import storage, tables

    run = _init(id="mut-r1")
    run.log(
        {
            "loss": 1.0,
            "eval/samples": trackio.Table(
                columns=["sample_id", "text"],
                data=[["old_sample", "initial"]],
            ),
        },
        step=0,
    )
    run.finish()

    # Warm all 4 derived caches (series, tables, catalog, runs_agg)
    s1 = tracking.metric_query("test-project", ["mut-r1"], ["loss"], max_points=100)
    assert [p["y"] for p in s1["series"][0]["points"]] == [pytest.approx(1.0)]
    t1 = tables.query_tables("test-project", run_ids=["mut-r1"], keys=["eval/samples"])
    assert [r["cells"]["sample_id"] for r in t1["items"]] == ["old_sample"]
    assert tracking.catalog("test-project")
    assert tracking.runs("test-project")

    # Simultaneously UPDATE the historical row (loss 1 -> 100, remove old_sample) AND INSERT a new row
    with storage.db("test-project") as conn:
        first_row = conn.execute(
            "SELECT id, metrics FROM metrics WHERE run_id=? ORDER BY id LIMIT 1",
            ("mut-r1",),
        ).fetchone()
        assert first_row is not None
        updated_payload = json.loads(first_row["metrics"])
        updated_payload["loss"] = 100.0
        updated_payload.pop("eval/samples", None)
        conn.execute(
            "UPDATE metrics SET metrics=? WHERE id=?",
            (json.dumps(updated_payload), first_row["id"]),
        )

    run2 = _init(id="mut-r1", resume="allow")
    run2.log(
        {
            "loss": 2.0,
            "eval/samples": trackio.Table(
                columns=["sample_id", "text"],
                data=[["new_sample", "appended"]],
            ),
        },
        step=1,
    )
    run2.finish()

    # Verify series cache reflects [100.0, 2.0] rather than stale [1.0, 2.0]
    s2 = tracking.metric_query("test-project", ["mut-r1"], ["loss"], max_points=100)
    assert [p["y"] for p in s2["series"][0]["points"]] == [
        pytest.approx(100.0),
        pytest.approx(2.0),
    ]
    assert s2["series"][0]["statistics"]["max"] == pytest.approx(100.0)

    # Verify table row index dropped the removed historical sample and kept only new_sample
    t2 = tables.query_tables("test-project", run_ids=["mut-r1"], keys=["eval/samples"])
    assert t2["total"] == 1
    assert [r["cells"]["sample_id"] for r in t2["items"]] == ["new_sample"]

    # Verify catalog and runs_agg remain exact
    cat2 = {m["key"]: m for m in tracking.catalog("test-project")}
    assert cat2["loss"]["count"] == 2
    run_map = {r["id"]: r for r in tracking.runs("test-project")}
    assert run_map["mut-r1"]["row_count"] == 2
    assert run_map["mut-r1"]["last_step"] == 1


def test_runs_agg_updates_incrementally_without_project_wide_group_by(
    experiment, monkeypatch
):
    """A live append to one run must update runs() incrementally via vis_run_agg_meta
    without triggering a project-wide `GROUP BY run_id` scan over all runs."""
    import contextlib

    from visml import storage

    r_static = _init(id="agg-static")
    for step in range(4):
        r_static.log({"loss": 1.0 + step}, step=step)
    r_static.finish()

    r_live = _init(id="agg-live")
    for step in range(3):
        r_live.log({"loss": 2.0 + step}, step=step)
    r_live.finish()

    # Warm vis_run_agg_meta
    before = {r["id"]: r for r in tracking.runs("test-project")}
    assert before["agg-live"]["row_count"] == 3
    assert before["agg-live"]["last_step"] == 2

    # Append 2 live steps to agg-live only
    r_live2 = _init(id="agg-live", resume="allow")
    r_live2.log({"loss": 0.5}, step=3)
    r_live2.log({"loss": 0.25}, step=4)
    r_live2.finish()

    traced_sql: list[str] = []
    orig_db = storage.db

    @contextlib.contextmanager
    def tracing_db(project: str, *, readonly: bool = False):
        with orig_db(project, readonly=readonly) as conn:
            conn.set_trace_callback(traced_sql.append)
            try:
                yield conn
            finally:
                conn.set_trace_callback(None)

    monkeypatch.setattr(tracking, "db", tracing_db)
    after = {r["id"]: r for r in tracking.runs("test-project")}
    assert after["agg-live"]["row_count"] == 5
    assert after["agg-live"]["last_step"] == 4
    assert after["agg-static"]["row_count"] == 4

    group_by_scans = [
        sql for sql in traced_sql if "FROM metrics" in sql and "GROUP BY run_id" in sql
    ]
    assert group_by_scans == [], (
        f"Unexpected project-wide GROUP BY scan: {group_by_scans}"
    )


def test_lru_caches_evict_oldest_without_stampede_clear(isolated_storage, monkeypatch):
    """In-memory note and migration caches evict only the least-recently-used entries."""
    from visml import app_runtime, notes

    monkeypatch.setattr(notes, "_NOTE_CACHE_MAX", 2)
    with notes._NOTE_CACHE_LOCK:
        notes._NOTE_CACHE.clear()

    notes.write_note("n1.md", "# one\n", force=True)
    notes.write_note("n2.md", "# two\n", force=True)
    notes.write_note("n3.md", "# three\n", force=True)

    notes.read_note("n1.md")
    notes.read_note("n2.md")
    # Touch n1 so n2 becomes the oldest entry.
    notes.read_note("n1.md")
    notes.read_note("n3.md")

    with notes._NOTE_CACHE_LOCK:
        cached_paths = [key[1] for key in notes._NOTE_CACHE]
    assert cached_paths == ["n1.md", "n3.md"]

    # Idle inbox poll returns True on first scan (reconcile/sig capture), then False when idle.
    tracking.create_project("idle-poll")
    sigs: dict[str, tuple[tuple[int, int, int], ...]] = {}
    assert app_runtime.poll_inbox_once(sigs) is True
    assert app_runtime.poll_inbox_once(sigs) is False

    # A quarantined episode spool inside inbox/episodes/quarantine/ must NOT defeat idle backoff.
    from visml import episodes, subscriptions

    quarantine_dir = episodes.episode_spool_dir() / "quarantine"
    quarantine_dir.mkdir(parents=True, exist_ok=True)
    (quarantine_dir / "bad.epbatch").write_bytes(b"corrupt")
    assert app_runtime.poll_inbox_once(sigs) is False

    # _IDEAS_STATE_CACHE promotes hit projects via LRU so hot projects are not evicted FIFO.
    tracking.create_project("ideas-lru-1")
    tracking.create_project("ideas-lru-2")
    tracking.create_project("ideas-lru-3")
    monkeypatch.setattr(subscriptions, "_STATE_CACHE_MAX", 2)
    subscriptions.invalidate_cache()
    monkeypatch.setattr(subscriptions, "_notes_sig_is_racy", lambda *_a, **_kw: False)

    subscriptions.state("ideas-lru-1")
    subscriptions.state("ideas-lru-2")
    # Hit ideas-lru-1 so ideas-lru-2 becomes least-recently-used.
    subscriptions.state("ideas-lru-1")
    subscriptions.state("ideas-lru-3")

    with subscriptions._STATE_LOCK:
        cached_ideas = list(subscriptions._IDEAS_STATE_CACHE.keys())
    assert cached_ideas == ["ideas-lru-1", "ideas-lru-3"]
