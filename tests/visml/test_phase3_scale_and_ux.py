"""Phase 3 regression tests: hot/cold episodes split, background columnar materializer, and indexing UX."""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path

from starlette.testclient import TestClient

import trackio
from trackio.sqlite_storage import SQLiteStorage
from visml import (
    columnar,
    episodes,
    facts,
    indexing,
    materializer,
    read_guard,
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
    facts._QUERY_MEM_CACHE.clear()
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

    facts._QUERY_MEM_CACHE.clear()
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
    facts._QUERY_MEM_CACHE.clear()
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
        with client.websocket_connect(f"ws://localhost{API}/events") as ws:
            ws.send_json({"project": proj})

            def _drive_progress():
                time.sleep(0.15)
                indexing.update(
                    proj,
                    "catalog",
                    runs_done=1,
                    runs_total=4,
                    rows_scanned=5000,
                    rows_total=20000,
                )
                time.sleep(0.45)
                indexing.finish(proj, "catalog")

            driver = threading.Thread(target=_drive_progress, daemon=True)
            driver.start()
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                msg = ws.receive_json()
                if msg.get("type") == "indexing.progress":
                    seen_events.append(msg)
                    if msg.get("active") is False:
                        break
            driver.join(timeout=2.0)

        assert any(
            e.get("active") is True
            and e.get("phase") == "catalog"
            and e.get("runs_done") == 1
            and e.get("runs_total") == 4
            for e in seen_events
        ), seen_events
        assert seen_events[-1].get("active") is False
