"""Regression tests for hot/cold episodes split, background columnar materializer, and indexing UX."""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from unittest.mock import patch

from starlette.testclient import TestClient

import trackio
from trackio.sqlite_storage import SQLiteStorage
from visml import (
    columnar,
    episodes,
    facts,
    indexing,
    materializer,
    query_cache,
    read_guard,
    rollout_index,
    run_moves,
    series_cache,
    storage,
    tracking,
)
from visml.app import API, create_app


def _seed_legacy_non_columnar_project(
    root: Path, project: str, runs_spec: dict[str, int]
) -> None:
    """Create a realistic legacy non-columnar DB (raw SQLite rows, no columnar chunks)."""
    storage._MIGRATED_DBS.clear()
    facts.clear_query_mem_cache()
    series_cache.clear_memory()
    db_path = root / f"{project}.db"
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
        for rid, n_rows in runs_spec.items():
            wconn.execute(
                "INSERT INTO configs(run_id, run_name, config, timestamp) VALUES(?,?,?,?)",
                (rid, rid, "{}", "2026-01-01T00:00:00+00:00"),
            )
            batch = [
                (
                    rid,
                    rid,
                    step,
                    f"2026-01-01T00:{(step // 60) % 60:02d}:{step % 60:02d}+00:00",
                    json.dumps(
                        {
                            "train/loss": round(2.0 / (step + 1), 6),
                            "train/acc": round(min(1.0, step / max(1, n_rows)), 6),
                            "lr": 1e-4,
                        }
                    ),
                )
                for step in range(n_rows)
            ]
            wconn.executemany(
                "INSERT INTO metrics(run_id, run_name, step, timestamp, metrics) "
                "VALUES(?,?,?,?,?)",
                batch,
            )


def test_episodes_hot_cold_header_blob_split_search_delete_and_move(
    isolated_storage,
):
    """3A: Hot headers stay tiny in vis_episodes; cold blobs compress in vis_episode_payloads."""
    root = Path(isolated_storage)
    src_proj = "ep-hotcold-src"
    dst_proj = "ep-hotcold-dst"

    run = trackio.init(
        project=src_proj,
        id="r-ep",
        name="r-ep",
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    run.log({"loss": 0.5})
    run.finish()

    # Initialize target project DB cleanly for move_run.
    dst_run = trackio.init(
        project=dst_proj,
        id="r-other",
        name="r-other",
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    dst_run.log({"loss": 1.0})
    dst_run.finish()

    # Seed a managed media file referenced inside an episode message.
    media_rel = "media/ep-hotcold-src/r-ep/frame.png"
    media_file = root / media_rel
    media_file.parent.mkdir(parents=True, exist_ok=True)
    media_file.write_bytes(b"\x89PNG\r\n\x1a\nfake-png-payload")

    n_tokens = 1024
    tokens = [f"tok{i % 31}" for i in range(n_tokens)]
    streams = {"logp": [-0.25 - (i % 9) * 0.01 for i in range(n_tokens)]}
    saved = episodes.record_episode(
        src_proj,
        "r-ep",
        step=5,
        sample_id="math-world-1",
        reward=0.9,
        scores={"pass": True, "score": 9.5},
        messages=[
            {
                "turn": 0,
                "role": "user",
                "content": "Explain quantum-leap trajectory planning 视觉模型轨迹",
            },
            {
                "turn": 1,
                "role": "assistant",
                "content": [
                    {"type": "text", "text": "Here is the predicted rollout frame:"},
                    {
                        "type": "media",
                        "kind": "image",
                        "path": "ep-hotcold-src/r-ep/frame.png",
                    },
                ],
            },
        ],
        tokens=tokens,
        streams=streams,
    )

    # Verify hot table payload is tiny header JSON and cold blob is compressed.
    with storage.db(src_proj, readonly=True) as conn:
        hdr_len = conn.execute(
            "SELECT length(payload) FROM vis_episodes WHERE id=?", (saved["id"],)
        ).fetchone()[0]
        blob_row = conn.execute(
            "SELECT payload FROM vis_episode_payloads WHERE episode_id=?",
            (saved["id"],),
        ).fetchone()
    assert hdr_len < 128
    assert blob_row is not None
    assert bytes(blob_row[0]).startswith(b"Z1")

    # Detail roundtrip, header listing, and FTS5 conversation search all work transparently.
    detail = episodes.get_episode(src_proj, saved["id"])
    assert detail["scores"] == {"pass": True, "score": 9.5}
    assert detail["streams"]["logp"][:4] == streams["logp"][:4]
    assert len(detail["tokens"]) == n_tokens

    listed = episodes.list_episodes(
        src_proj, search="视觉模型轨迹", search_content=True
    )
    assert listed["total"] == 1
    assert listed["items"][0]["id"] == saved["id"]
    assert listed["items"][0]["scores"] == {"pass": True, "score": 9.5}

    # Record a second episode and delete it directly via SQL -> trigger cleans cold blob.
    ep2 = episodes.record_episode(
        src_proj,
        "r-ep",
        step=6,
        sample_id="to-delete",
        reward=0.1,
        messages=[{"turn": 0, "role": "user", "content": "ephemeral prompt " * 50}],
    )
    with storage.db(src_proj) as conn:
        conn.execute("DELETE FROM vis_episodes WHERE id=?", (ep2["id"],))
        orphan = conn.execute(
            "SELECT 1 FROM vis_episode_payloads WHERE episode_id=?", (ep2["id"],)
        ).fetchone()
    assert orphan is None

    # Moving the run moves both vis_episodes and vis_episode_payloads cleanly.
    report = run_moves.move_run(src_proj, "r-ep", dst_proj, offline=True)
    assert report["run_id"] == "r-ep"
    moved_detail = episodes.get_episode(dst_proj, saved["id"])
    assert moved_detail["scores"] == {"pass": True, "score": 9.5}
    assert moved_detail["streams"]["logp"][:4] == streams["logp"][:4]
    with storage.db(src_proj, readonly=True) as conn:
        assert (
            conn.execute(
                "SELECT COUNT(*) FROM vis_episode_payloads WHERE run_id='r-ep'"
            ).fetchone()[0]
            == 0
        )


def test_background_columnar_materializer_resumable_yield_and_parity(isolated_storage):
    """3B: Legacy runs materialize incrementally, yield to foreground reads, and preserve exact truth."""
    root = Path(isolated_storage)
    proj = "legacy-mat-proj"
    _seed_legacy_non_columnar_project(root, proj, {"r1": 3500, "r2": 2500})

    # Snapshot authoritative non-columnar answers before materialization.
    before_cat = tracking.catalog(proj)
    before_q = tracking.metric_query(
        proj, ["r1", "r2"], ["train/loss", "train/acc"], max_points=200
    )

    st0 = materializer.project_columnar_status(proj)
    assert st0["total_runs"] == 2
    assert st0["columnar_runs"] == 0
    assert st0["pending_runs"] == 2

    # Foreground interactive read forces immediate yield.
    with read_guard.track_foreground_read():
        yielded = materializer.materialize_project_step(
            proj,
            batch_rows=1000,
            max_batches=2,
            should_yield=read_guard.has_active_foreground_reads,
        )
    assert yielded["yielded"] is True
    assert yielded["batches_committed"] == 0

    # Partial materialization (1 batch of 1000 rows on r1) stays 100% consistent for all readers!
    step1 = materializer.materialize_project_step(proj, batch_rows=1000, max_batches=1)
    assert step1["batches_committed"] == 1
    assert step1["rows_materialized"] == 1000
    assert step1["runs_completed"] == 0

    facts.clear_query_mem_cache()
    series_cache.clear_memory()
    mid_cat = tracking.catalog(proj)
    mid_q = tracking.metric_query(
        proj, ["r1", "r2"], ["train/loss", "train/acc"], max_points=200
    )
    assert mid_cat == before_cat
    for s_before, s_mid in zip(before_q["series"], mid_q["series"], strict=True):
        assert s_before["original_count"] == s_mid["original_count"]
        assert s_before["statistics"] == s_mid["statistics"]
        assert [p["y"] for p in s_before["points"]] == [p["y"] for p in s_mid["points"]]

    # Finish materializing both runs.
    for _ in range(10):
        res = materializer.materialize_project_step(
            proj, batch_rows=1500, max_runs=2, max_batches=4
        )
        if res["pending_runs"] == 0:
            break
    st_done = materializer.project_columnar_status(proj)
    assert st_done["columnar_runs"] == 2
    assert st_done["pending_runs"] == 0

    # Verify post-materialization catalog & metric_query match bit-for-bit via columnar fast path.
    facts.clear_query_mem_cache()
    series_cache.clear_memory()
    after_cat = tracking.catalog(proj)
    after_q = tracking.metric_query(
        proj, ["r1", "r2"], ["train/loss", "train/acc"], max_points=200
    )
    assert after_cat == before_cat
    for s_before, s_after in zip(before_q["series"], after_q["series"], strict=True):
        assert s_before["original_count"] == s_after["original_count"]
        assert s_before["statistics"] == s_after["statistics"]
        assert [p["y"] for p in s_before["points"]] == [
            p["y"] for p in s_after["points"]
        ]

    # Historical UPDATE increments mutation_seq -> stale commit_materialized_batch is refused cleanly.
    with storage.db(proj) as wconn:
        wconn.execute(
            "UPDATE metrics SET metrics='{\"train/loss\":99.0}' WHERE run_id='r1' AND step=0"
        )
        assert (
            columnar.commit_materialized_batch(
                wconn.cursor(),
                "r1",
                expected_prev_last_id=0,
                expected_mut_seq=0,
                reset_existing=True,
                batch_first_id=1,
                batch_last_id=10,
                batch_rows=10,
                batch_bytes=100,
                key_stats={"train/loss": [10, 1, 0]},
                chunk_rows=[],
                chunk_slices=0,
            )
            is False
        )
    # Deleting run cleans all columnar projections.
    assert SQLiteStorage.delete_run(proj, "r1", run_id="r1") is True
    assert materializer.project_columnar_status(proj)["total_runs"] == 1


def test_progressive_indexing_rest_and_websocket_events(isolated_storage):
    """3C: REST /indexing, /columnar/*, and WS indexing.progress stream live progress."""
    root = Path(isolated_storage)
    proj = "idx-ux-proj"
    _seed_legacy_non_columnar_project(root, proj, {"r1": 200})
    indexing.reset()

    with TestClient(
        create_app(lock=False, materialize_legacy=False), base_url="http://localhost"
    ) as client:
        idle = client.get(f"{API}/projects/{proj}/indexing")
        assert idle.status_code == 200
        assert idle.json()["active"] is False
        assert idle.json()["phase"] == "idle"

        col_status = client.get(f"{API}/projects/{proj}/columnar/status")
        assert col_status.status_code == 200
        assert col_status.json()["pending_runs"] == 1

        # Trigger on-demand materialization via REST.
        mat = client.post(f"{API}/projects/{proj}/columnar/materialize")
        assert mat.status_code == 200
        assert mat.json()["runs_completed"] == 1
        assert (
            client.get(f"{API}/projects/{proj}/columnar/status").json()["pending_runs"]
            == 0
        )

        # Verify WebSocket broadcasts indexing.progress on update -> finish.
        seen_events: list[dict] = []
        active_received = threading.Event()
        with client.websocket_connect(f"ws://localhost{API}/events") as ws:
            ws.send_json({"project": proj})

            def _drive_progress():
                # Publish active progress and wait until the client receives it
                # before finishing (avoids racing the 0.5s idle poll under load).
                indexing.update(
                    proj,
                    "catalog",
                    runs_done=1,
                    runs_total=4,
                    rows_scanned=5000,
                    rows_total=20000,
                )
                active_received.wait(timeout=5.0)
                indexing.finish(proj, "catalog")

            driver = threading.Thread(target=_drive_progress, daemon=True)
            driver.start()
            try:
                deadline = time.monotonic() + 8.0
                while time.monotonic() < deadline:
                    msg = ws.receive_json()
                    if msg.get("type") == "indexing.progress":
                        seen_events.append(msg)
                        if msg.get("active") is True:
                            active_received.set()
                        elif msg.get("active") is False:
                            break
            finally:
                active_received.set()
                driver.join(timeout=2.0)

        assert any(
            e.get("active") is True
            and e.get("phase") == "catalog"
            and e.get("runs_done") == 1
            and e.get("runs_total") == 4
            for e in seen_events
        ), seen_events
        assert seen_events[-1].get("active") is False


def test_review_2087c00_regressions_reuse_order_cursor_mixed_and_tail_append(
    isolated_storage,
):
    """Permanent regressions for all 5 review-2087c00 findings plus subset k-way merge."""
    root = Path(isolated_storage)

    # 1. Deleting and recreating the same run_id must invalidate sidecar episodes & FTS5.
    p_reuse = "rev-reuse"

    def _seed_reuse(label: str) -> None:
        r = trackio.init(
            project=p_reuse, id="rr", name="rr", auto_log_gpu=False, auto_log_cpu=False
        )
        r.log({"loss": 0.5})
        r.finish()
        ep = episodes.record_episode(
            p_reuse,
            "rr",
            step=1,
            sample_id=label,
            reward=1.0,
            messages=[{"turn": 0, "role": "user", "content": "content" + label}],
        )
        assert episodes.get_episode(p_reuse, ep["id"])["sample_id"] == label

    _seed_reuse("old")
    assert [
        x["sample_id"] for x in episodes.list_episodes(p_reuse, live=True)["items"]
    ] == ["old"]
    assert (
        episodes.list_episodes(p_reuse, search="contentold", search_content=True)[
            "total"
        ]
        == 1
    )
    assert SQLiteStorage.delete_run(p_reuse, "rr", run_id="rr") is True
    _seed_reuse("new")
    assert [
        x["sample_id"] for x in episodes.list_episodes(p_reuse, live=True)["items"]
    ] == ["new"]
    assert (
        episodes.list_episodes(p_reuse, search="contentold", search_content=True)[
            "total"
        ]
        == 0
    )
    assert (
        episodes.list_episodes(p_reuse, search="contentnew", search_content=True)[
            "total"
        ]
        == 1
    )

    # 2. Live arrival ordering across multiple runs (both full build and dirty-subset k-way merge).
    p_order = "rev-order"
    tracking.create_project(p_order)
    with storage.db(p_order) as c:
        for r in ("zzz", "aaa", "keep"):
            c.execute(
                "INSERT INTO configs(run_id,run_name,config,created_at) "
                "VALUES(?,?,'{}','2026-01-01T00:00:00+00:00')",
                (r, r),
            )
    episodes.record_episode(p_order, "keep", step=1, sample_id="k0", reward=1.0)
    assert [
        x["sample_id"] for x in episodes.list_episodes(p_order, live=True)["items"]
    ] == ["k0"]
    # Dirty subset (zzz + aaa while keep is untouched) exercises k-way heap merge.
    for i, r in enumerate(["zzz", "aaa", "zzz", "aaa"]):
        episodes.record_episode(p_order, r, step=1, sample_id=str(i), reward=1.0)
    assert [
        x["sample_id"] for x in episodes.list_episodes(p_order, live=True)["items"]
    ] == ["3", "2", "1", "0", "k0"]

    # 3. Columnar raw=True with after cursor preserves full-series statistics (bypassing query_cache).
    p_stats = "rev-stats"
    tracking.create_project(p_stats)
    with storage.db(p_stats) as c:
        c.executemany(
            "INSERT INTO metrics(run_id,run_name,step,timestamp,metrics) "
            "VALUES('r','r',?,'2026-01-01T00:00:00+00:00',?)",
            [(i, '{"loss":%d}' % i) for i in range(1, 5001)],
        )
    with patch.object(query_cache, "read_blob", return_value=None):
        before = tracking.metric_query(
            p_stats, ["r"], ["loss"], raw=True, after=2500, max_points=100
        )["series"][0]
    assert materializer.materialize_project_step(p_stats)["rows_materialized"] == 5000
    with patch.object(query_cache, "read_blob", return_value=None):
        after = tracking.metric_query(
            p_stats, ["r"], ["loss"], raw=True, after=2500, max_points=100
        )["series"][0]
    assert after["points"] == before["points"]
    assert after["statistics"] == before["statistics"]
    assert after["statistics"]["count"] == 5000
    assert after["statistics"]["min"] == 1.0

    # 3b. Cancelled mid-checkpoint trace_index sync resumes without reordering prior step rows.
    p_cancel = "rev-cancel-order"
    tracking.create_project(p_cancel)
    with storage.db(p_cancel) as c:
        for r in ("a", "b"):
            c.execute(
                "INSERT INTO configs(run_id,run_name,config,created_at) "
                "VALUES(?,?,'{}','2026-01-01T00:00:00+00:00')",
                (r, r),
            )
    for i, r in enumerate(("a", "b")):
        episodes.record_episode(p_cancel, r, step=1, sample_id=str(i), reward=1.0)
    before_step1 = [
        x["sample_id"]
        for x in episodes.list_episodes(p_cancel, live=True, step=1)["items"]
    ]
    assert before_step1 == ["1", "0"]
    for i in range(0, 1100, 50):
        episodes.record_episodes(
            p_cancel,
            "a",
            [
                {"step": 2, "sample_id": f"s{j}", "reward": 1.0}
                for j in range(i, i + 50)
            ],
        )
    orig_ckpt = rollout_index.checkpoint

    def _cancel_after_ckpt(conn):
        orig_ckpt(conn)
        raise read_guard.ReadCancelled()

    with patch.object(rollout_index, "checkpoint", side_effect=_cancel_after_ckpt):
        try:
            episodes.list_episodes(p_cancel, live=True, step=1)
        except read_guard.ReadCancelled:
            pass
        else:
            raise AssertionError("Expected ReadCancelled during checkpoint")
    assert episodes.list_episodes(p_cancel, live=True)["total"] == 1102
    assert [
        x["sample_id"]
        for x in episodes.list_episodes(p_cancel, live=True, step=1)["items"]
    ] == before_step1

    # 4. Pre-trigger legacy runs are still discovered alongside newer runs (both materializer and catalog).
    p_mixed = "rev-mixed"
    with sqlite3.connect(root / f"{p_mixed}.db") as c:
        c.executescript("""
            CREATE TABLE metrics(id INTEGER PRIMARY KEY AUTOINCREMENT,run_id TEXT NOT NULL,run_name TEXT,step INTEGER,timestamp TEXT,metrics TEXT,log_id TEXT,space_id TEXT);
            CREATE TABLE configs(id INTEGER PRIMARY KEY,run_id TEXT NOT NULL,run_name TEXT,config TEXT,created_at TEXT);
            INSERT INTO configs(run_id,run_name,config,created_at) VALUES('old','old','{}','2026-01-01T00:00:00+00:00'),('new','new','{}','2026-01-01T00:00:00+00:00');
            INSERT INTO metrics(run_id,run_name,step,timestamp,metrics) VALUES('old','old',1,'2026-01-01T00:00:00+00:00','{"oldloss":2}');
        """)
    with storage.db(p_mixed) as c:
        c.execute(
            "INSERT INTO metrics(run_id,run_name,step,timestamp,metrics) "
            "VALUES('new','new',2,'2026-01-01T00:00:00+00:00','{\"newloss\":4}')"
        )
    materializer.materialize_project_step(p_mixed, max_runs=4)
    st = materializer.project_columnar_status(p_mixed)
    assert (st["total_runs"], st["columnar_runs"]) == (2, 2)
    assert {m["key"] for m in tracking.catalog(p_mixed)} == {"oldloss", "newloss"}

    # 5. Single wide-row append materializes only the 1-row tail without rebuilding or double-counting keys.
    p_tail = "rev-tail"
    tracking.create_project(p_tail)

    def _insert(step: int, metrics_list: list[dict]) -> None:
        with storage.db(p_tail) as c:
            c.execute("BEGIN IMMEDIATE")
            SQLiteStorage._insert_metric_rows(
                c,
                project=p_tail,
                run="r",
                run_id="r",
                metrics_list=metrics_list,
                steps=list(range(step, step + len(metrics_list))),
            )

    _insert(0, [{"loss": 1.0}] * 16384)
    work = []
    for i in range(3):
        _insert(16384 + i, [{f"key{j}": j for j in range(65)}])
        work.append(
            materializer.materialize_project_step(p_tail, max_batches=4)[
                "rows_materialized"
            ]
        )
    assert work == [1, 1, 1]
    facts.clear_query_mem_cache()
    cat_by_key = {m["key"]: m for m in tracking.catalog(p_tail)}
    assert cat_by_key["loss"]["count"] == 16384
    assert cat_by_key["key0"]["count"] == 3


def test_append_batch_coalesces_small_flushes_after_256_batches(isolated_storage):
    """Small (<16-row) flushes past chunk_batches=256 coalesce every 256 rows instead of stalling."""
    proj = "live-tail-coalesce"
    tracking.create_project(proj)

    def _insert(step_start: int, n: int) -> None:
        with storage.db(proj) as c:
            c.execute("BEGIN IMMEDIATE")
            SQLiteStorage._insert_metric_rows(
                c,
                project=proj,
                run="r-live",
                run_id="r-live",
                metrics_list=[
                    {"train/loss": round(1.0 / (s + 1), 6), "global_step": s}
                    for s in range(step_start, step_start + n)
                ],
                steps=list(range(step_start, step_start + n)),
            )

    # Drive 256 small 12-row flushes (reaches the chunk_batches == 256 boundary)
    step = 0
    for _ in range(256):
        _insert(step, 12)
        step += 12

    with storage.db(proj, readonly=True) as conn:
        meta_256 = tuple(
            conn.execute(
                "SELECT last_metric_id, chunk_last_id, chunk_batches, row_count "
                "FROM vis_run_columnar_meta WHERE run_id='r-live'"
            ).fetchone()
        )
    assert meta_256 == (3072, 3072, 256, 3072)

    # Flush 10 more 12-row batches (120 rows < 256): deferred cleanly, no 12-row fragments
    for _ in range(10):
        _insert(step, 12)
        step += 12
    with storage.db(proj, readonly=True) as conn:
        meta_mid = tuple(
            conn.execute(
                "SELECT last_metric_id, chunk_last_id, chunk_batches, row_count "
                "FROM vis_run_columnar_meta WHERE run_id='r-live'"
            ).fetchone()
        )
    assert meta_mid == (3192, 3072, 256, 3192)

    # Flush 12 more 12-row batches (144 more -> 264 pending >= 256): triggers 1 coalesced chunk!
    for _ in range(12):
        _insert(step, 12)
        step += 12
    with storage.db(proj, readonly=True) as conn:
        meta_coalesced = conn.execute(
            "SELECT last_metric_id, chunk_last_id, chunk_batches, row_count "
            "FROM vis_run_columnar_meta WHERE run_id='r-live'"
        ).fetchone()
        last_chunk = conn.execute(
            "SELECT first_id, last_id, point_count FROM vis_metric_chunks "
            "WHERE run_id='r-live' AND metric_key='train/loss' ORDER BY first_id DESC LIMIT 1"
        ).fetchone()
    assert meta_coalesced[0] == 3336
    assert meta_coalesced[3] == 3336
    # Tail was coalesced at 264 rows (chunk #257) so remaining unchunked tail stays < 256
    assert meta_coalesced[0] - meta_coalesced[1] < 256
    assert meta_coalesced[2] == 257
    assert last_chunk is not None and last_chunk[2] >= 256

    # Next 30 small flushes (360 rows) coalesce again cleanly without BackgroundMaterializer
    for _ in range(30):
        _insert(step, 12)
        step += 12
    with storage.db(proj, readonly=True) as conn:
        meta_end = conn.execute(
            "SELECT last_metric_id, chunk_last_id, chunk_batches, row_count "
            "FROM vis_run_columnar_meta WHERE run_id='r-live'"
        ).fetchone()
    assert meta_end[0] == step
    assert meta_end[3] == step
    assert meta_end[0] - meta_end[1] < 256
    assert meta_end[2] == 258

    # Verify metric_query (both smooth=0 and smooth=0.6) matches exact count & statistics
    for sm in (0.0, 0.6):
        res = tracking.metric_query(
            proj,
            ["r-live"],
            ["train/loss"],
            x_axis="defined",
            max_points=128,
            smooth=sm,
        )
        s = res["series"][0]
        assert s["original_count"] == step
        assert s["statistics"]["count"] == step
        assert len(s["points"]) > 0


def test_append_batch_mixed_small_then_large_batches_drains_pending_tail(
    isolated_storage,
):
    """Large (>CHUNK_MAX_ROWS) batches after a deferred small flush drain pending tail to 0."""
    proj = "mixed-batch-drain"
    run = "r-mixed"
    tracking.create_project(proj)
    step = 0

    def _insert(n: int) -> None:
        nonlocal step
        SQLiteStorage.bulk_log(
            proj,
            run,
            [{"loss": s * 0.5} for s in range(step, step + n)],
            steps=list(range(step, step + n)),
            run_id=run,
        )
        step += n

    # 256 1-row flushes hit chunk_batches == 256; 257th 1-row flush defers cleanly.
    for _ in range(256):
        _insert(1)
    _insert(1)
    with storage.db(proj, readonly=True) as conn:
        last_id, chunk_last_id, batches = conn.execute(
            "SELECT last_metric_id, chunk_last_id, chunk_batches "
            "FROM vis_run_columnar_meta WHERE run_id=?",
            (run,),
        ).fetchone()
    assert (last_id, chunk_last_id, batches) == (257, 256, 256)

    # Subsequent >2048-row batches must coalesce the deferred row + entire batch cleanly.
    for _ in range(3):
        _insert(4096)
        with storage.db(proj, readonly=True) as conn:
            last_id, chunk_last_id = conn.execute(
                "SELECT last_metric_id, chunk_last_id "
                "FROM vis_run_columnar_meta WHERE run_id=?",
                (run,),
            ).fetchone()
            pending = conn.execute(
                "SELECT COUNT(*) FROM metrics WHERE run_id=? AND id>?",
                (run, chunk_last_id),
            ).fetchone()[0]
        assert last_id == step
        assert chunk_last_id == step
        assert pending == 0

    for sm in (0.0, 0.6):
        series = tracking.metric_query(
            proj, [run], ["loss"], max_points=100, smooth=sm
        )["series"][0]
        assert series["statistics"]["count"] == step
        assert series["original_count"] == step
        assert abs(series["statistics"]["mean"] - (step - 1) / 4.0) < 1e-6


def test_metric_query_deduplicates_keys_and_runs_without_corrupting_points(
    isolated_storage,
):
    """Duplicate metric_keys or run_ids must never duplicate points, stats, or EMA."""
    proj = "dup-query-dedup"
    tracking.create_project(proj)
    # 65 keys with 9 single-row flushes: first 8 chunked, 9th stays in unchunked tail.
    for s in range(9):
        SQLiteStorage.bulk_log(
            proj,
            "r",
            [{"loss": s, **{f"k{i}": i for i in range(64)}}],
            steps=[s],
            run_id="r",
        )

    with TestClient(
        create_app(lock=False, allowed_hosts=["testserver"], materialize_legacy=False)
    ) as client:
        base_default = client.post(
            f"{API}/projects/{proj}/metrics/query",
            json={"run_ids": ["r"], "metric_keys": ["loss"]},
        ).json()["series"]
        base_smooth = client.post(
            f"{API}/projects/{proj}/metrics/query",
            json={"run_ids": ["r"], "metric_keys": ["loss"], "smooth": 0.6},
        ).json()["series"]

        for payload in (
            {"run_ids": ["r"], "metric_keys": ["loss", "loss"]},
            {"run_ids": ["r", "r"], "metric_keys": ["loss"]},
            {"run_ids": ["r", "r"], "metric_keys": ["loss", "loss"]},
            {"run_ids": ["r"], "metric_keys": ["loss", "loss"], "raw": True},
            {"run_ids": ["r", "r"], "metric_keys": ["loss"], "raw": True},
            {"run_ids": ["r"], "metric_keys": ["loss", "loss"], "max_points": 512},
            {"run_ids": ["r", "r"], "metric_keys": ["loss"], "max_points": 512},
        ):
            resp = client.post(f"{API}/projects/{proj}/metrics/query", json=payload)
            assert resp.status_code == 200, resp.text
            series = resp.json()["series"]
            assert len(series) == 1
            assert series[0]["statistics"] == base_default[0]["statistics"]
            assert series[0]["original_count"] == 9
            assert [p["record_id"] for p in series[0]["points"]] == list(range(1, 10))

        dup_smooth = client.post(
            f"{API}/projects/{proj}/metrics/query",
            json={
                "run_ids": ["r", "r"],
                "metric_keys": ["loss", "loss"],
                "smooth": 0.6,
            },
        ).json()["series"]
        assert len(dup_smooth) == 1
        assert dup_smooth[0]["statistics"] == base_smooth[0]["statistics"]
        assert [p["y"] for p in dup_smooth[0]["points"]] == [
            p["y"] for p in base_smooth[0]["points"]
        ]

    # Non-columnar run must also stay exact when keys/runs repeat.
    proj_nc = "dup-query-noncol"
    tracking.create_project(proj_nc)
    SQLiteStorage.bulk_log(
        proj_nc,
        "r",
        [{"loss": float(s)} for s in range(10)],
        steps=list(range(10)),
        run_id="r",
    )
    with storage.db(proj_nc) as conn:
        conn.execute("DELETE FROM vis_metric_chunks")
        conn.execute("DELETE FROM vis_run_columnar_meta")
    nc_single = tracking.metric_query(proj_nc, ["r"], ["loss"], max_points=1000)[
        "series"
    ]
    nc_dup = tracking.metric_query(
        proj_nc, ["r", "r"], ["loss", "loss"], max_points=1000
    )["series"]
    assert len(nc_dup) == 1
    assert nc_dup[0]["original_count"] == 10
    assert nc_dup[0]["statistics"] == nc_single[0]["statistics"]


def test_background_materializer_defers_small_active_tail_until_coalesce_or_finish(
    isolated_storage,
):
    """BackgroundMaterializer must not slice <256-row tails on running runs into 1-point chunks."""
    proj = "active-tail-defer"
    run = trackio.init(
        project=proj,
        id="r-active",
        name="r-active",
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    try:
        # Reach chunk_batches == 256 via small 1-row flushes.
        for step in range(256):
            with storage.db(proj) as c:
                c.execute("BEGIN IMMEDIATE")
                SQLiteStorage._insert_metric_rows(
                    c,
                    project=proj,
                    run="r-active",
                    run_id="r-active",
                    metrics_list=[{"train/loss": round(1.0 / (step + 1), 6)}],
                    steps=[step],
                )

        # Append 10 more 1-row flushes while run is still active (`running`).
        for step in range(256, 266):
            with storage.db(proj) as c:
                c.execute("BEGIN IMMEDIATE")
                SQLiteStorage._insert_metric_rows(
                    c,
                    project=proj,
                    run="r-active",
                    run_id="r-active",
                    metrics_list=[{"train/loss": round(1.0 / (step + 1), 6)}],
                    steps=[step],
                )

        # Background materializer mode defers the small active tail (< 256 rows).
        deferred = materializer.materialize_project_step(
            proj,
            min_active_tail_rows=columnar.COALESCE_TAIL_ROWS,
        )
        assert deferred["batches_committed"] == 0
        assert deferred["rows_materialized"] == 0
        assert deferred["pending_runs"] == 0
        assert deferred["deferred_runs"] == 1

        # Metric queries seamlessly merge chunks + unchunked tail.
        series = tracking.metric_query(
            proj, ["r-active"], ["train/loss"], max_points=512
        )["series"][0]
        assert series["original_count"] == 266
        assert series["statistics"]["count"] == 266

        # Explicit materialization (min_active_tail_rows=0) still works if requested,
        # while finishing the run lets background mode flush the final tail cleanly in 1 chunk.
    finally:
        run.finish()

    flushed = materializer.materialize_project_step(
        proj,
        min_active_tail_rows=columnar.COALESCE_TAIL_ROWS,
    )
    assert flushed["batches_committed"] == 1
    assert flushed["rows_materialized"] == 10
    assert flushed["deferred_runs"] == 0
    assert flushed["pending_runs"] == 0

    with storage.db(proj, readonly=True) as conn:
        last_chunk = conn.execute(
            "SELECT point_count FROM vis_metric_chunks "
            "WHERE run_id='r-active' AND metric_key='train/loss' "
            "ORDER BY first_id DESC LIMIT 1"
        ).fetchone()
    assert last_chunk is not None and last_chunk[0] == 10


def test_system_metrics_zlib_compression_roundtrip_and_backward_compat(
    isolated_storage,
):
    """Large system_metrics payloads compress transparently while staying compatible with raw JSON."""
    from visml import media_refs

    proj = "sys-metrics-zlib"
    run = trackio.init(
        project=proj,
        id="r-sys",
        name="r-sys",
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    run.log({"loss": 0.5})
    run.finish()

    wide_cpu = {f"cpu/{i}/utilization": round((i * 7.3) % 100.0, 1) for i in range(64)}
    wide_cpu["memory/used"] = 32.5
    wide_cpu["gpu/0/utilization"] = 99
    SQLiteStorage.bulk_log_system(
        proj,
        "r-sys",
        [wide_cpu],
        timestamps=["2026-12-31T00:00:01+00:00"],
        space_id="owner/space",
        run_id="r-sys",
    )

    # Also insert a legacy uncompressed JSON row directly to verify mixed-format compatibility.
    legacy_payload = {"gpu/0/temp": 72, "gpu/0/utilization": 50}
    with storage.db(proj) as conn:
        conn.execute(
            "INSERT INTO system_metrics(run_id, timestamp, run_name, metrics) "
            "VALUES('r-sys', '2026-12-31T00:00:02+00:00', 'r-sys', ?)",
            (json.dumps(legacy_payload),),
        )
        raw_rows = conn.execute(
            "SELECT metrics FROM system_metrics WHERE run_id='r-sys' ORDER BY id"
        ).fetchall()

    compressed_blob = bytes(raw_rows[0][0])
    assert compressed_blob.startswith(b"Z1")
    raw_json_len = len(json.dumps(wide_cpu).encode("utf-8"))
    assert len(compressed_blob) < raw_json_len / 2

    # All Trackio & Vis-ML read paths decode both compressed and legacy rows seamlessly.
    sys_logs = SQLiteStorage.get_system_logs(proj, run_id="r-sys")
    assert len(sys_logs) == 2
    assert sys_logs[0]["cpu/0/utilization"] == wide_cpu["cpu/0/utilization"]
    assert sys_logs[0]["gpu/0/utilization"] == 99
    assert sys_logs[1]["gpu/0/temp"] == 72

    metric_names = SQLiteStorage.get_all_system_metrics_for_run(proj, run_id="r-sys")
    assert "cpu/63/utilization" in metric_names
    assert "gpu/0/temp" in metric_names

    pending = SQLiteStorage.get_pending_system_logs(proj, space_id="owner/space")
    assert pending is not None and len(pending["logs"]) == 1
    assert pending["logs"][0]["metrics"]["memory/used"] == 32.5

    vis_logs = tracking.logs(proj, "r-sys")["items"]
    assert len(vis_logs) == 2
    assert vis_logs[0]["data"]["cpu/10/utilization"] == wide_cpu["cpu/10/utilization"]
    assert vis_logs[1]["data"]["gpu/0/temp"] == 72

    # media_refs decodes Z1 blobs without failing on non-UTF-8 compressed bytes.
    assert (
        list(media_refs.media_paths("system_metrics", "metrics", compressed_blob)) == []
    )


def test_storage_digest_preserves_legacy_float_serialization_and_nan_rejection():
    """Persisted storage.digest() stays bit-identical to stdlib json.dumps for ML floats like 1e-5."""
    import hashlib

    import pytest

    payload = {"lr": 1e-5, "backbone_lr": 3e-6, "name": "cm-ssl"}
    expected = hashlib.sha256(
        json.dumps(
            payload,
            ensure_ascii=False,
            allow_nan=False,
            sort_keys=True,
            separators=(",", ":"),
        ).encode()
    ).hexdigest()
    assert storage.digest(payload) == expected
    with pytest.raises(ValueError):
        storage.digest({"bad": float("nan")})
    # fast_digest is deterministic for transient revision tokens.
    assert storage.fast_digest(payload) == storage.fast_digest(dict(payload))
