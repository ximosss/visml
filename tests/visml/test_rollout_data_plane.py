"""Regression tests for Phase 2 rollout, RL trace, comparison, and import data plane."""

from __future__ import annotations

import json
import sqlite3

import trackio
from visml import (
    columnar,
    comparison,
    episodes,
    facts,
    imports,
    projections,
    rollout_index,
    run_moves,
    storage,
    tables,
    trace_index,
    tracking,
)


def test_sparse_table_pointers_skip_scalar_rows_and_support_move_run(isolated_storage):
    """vis_table_record_ids indexes only _type rows, handles UPDATE/DELETE, and allows move_run."""
    storage._MIGRATED_DBS.clear()
    facts._QUERY_MEM_CACHE.clear()

    tracking.create_project("p-wm")
    tracking.create_project("p-dst")

    run = trackio.init(project="p-wm", name="wm-run-1", id="wm-run-1")
    for step in range(40):
        run.log({"train/loss": 1.0 / (step + 1), "train/lr": 1e-4}, step=step)
    run.log(
        {
            "rollout/samples": trackio.Table(
                columns=["prompt", "score"],
                data=[["scene_1", 0.9], ["scene_2", 0.8]],
            )
        },
        step=40,
    )
    for step in range(41, 60):
        run.log({"train/loss": 1.0 / (step + 1)}, step=step)
    run.finish()

    with storage.db("p-wm", readonly=True) as conn:
        assert facts.read_table_pointer_watermark(conn) == 0
        ptrs = conn.execute(
            "SELECT run_id, metric_id FROM vis_table_record_ids"
        ).fetchall()
        assert len(ptrs) == 1
        assert ptrs[0]["run_id"] == "wm-run-1"
        ptr_id = ptrs[0]["metric_id"]

        # Verify query plan uses the sparse pointer primary key, not a metrics scan.
        plan = conn.execute(
            "EXPLAIN QUERY PLAN "
            "SELECT m.id, m.step, m.timestamp, m.metrics "
            "FROM vis_table_record_ids AS p JOIN metrics AS m ON m.id = p.metric_id "
            "WHERE p.run_id=? AND p.metric_id>? ORDER BY p.metric_id",
            ("wm-run-1", 0),
        ).fetchall()
        plan_text = " ".join(str(r[3]) for r in plan)
        assert "SEARCH p USING PRIMARY KEY (run_id=? AND metric_id>?)" in plan_text
        assert "SEARCH m USING INTEGER PRIMARY KEY (rowid=?)" in plan_text

    res = tables.query_tables("p-wm", run_ids=["wm-run-1"], keys=["rollout/samples"])
    assert res["total"] == 2

    # UPDATE removing _type removes the pointer; UPDATE adding _type restores it.
    with storage.db("p-wm") as conn:
        orig_json = conn.execute(
            "SELECT metrics FROM metrics WHERE id=?", (ptr_id,)
        ).fetchone()[0]
        conn.execute(
            "UPDATE metrics SET metrics=? WHERE id=?",
            (json.dumps({"train/loss": 0.5}), ptr_id),
        )
        assert (
            conn.execute(
                "SELECT COUNT(*) FROM vis_table_record_ids WHERE run_id='wm-run-1'"
            ).fetchone()[0]
            == 0
        )
        conn.execute("UPDATE metrics SET metrics=? WHERE id=?", (orig_json, ptr_id))
        assert (
            conn.execute(
                "SELECT COUNT(*) FROM vis_table_record_ids WHERE run_id='wm-run-1'"
            ).fetchone()[0]
            == 1
        )

    # Also record an episode so vis_trace_run_clocks has a row for wm-run-1, then move_run.
    episodes.record_episode(
        "p-wm",
        "wm-run-1",
        step=40,
        sample_id="scene_1",
        reward=0.9,
        messages=[{"turn": 0, "role": "assistant", "content": "predicted rollout"}],
    )
    moved = run_moves.move_run("p-wm", "wm-run-1", "p-dst", offline=True)
    assert moved["run_id"] == "wm-run-1"
    assert moved["target_project"] == "p-dst"
    res_dst = tables.query_tables(
        "p-dst", run_ids=["wm-run-1"], keys=["rollout/samples"]
    )
    assert res_dst["total"] == 2


def test_sparse_table_pointers_handle_pre_upgrade_legacy_rows(monkeypatch, tmp_path):
    """Pre-existing DBs upgraded to vis_table_record_ids read both historical & new tables."""
    monkeypatch.setattr("trackio.utils.TRACKIO_DIR", tmp_path)
    storage._MIGRATED_DBS.clear()
    facts._QUERY_MEM_CACHE.clear()

    # Build a legacy DB with a table row BEFORE vis_table_record_ids exists.
    db_path = tmp_path / "p-legacy-tbl.db"
    conn = sqlite3.connect(db_path)
    conn.execute(
        """CREATE TABLE metrics(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id TEXT NOT NULL, run_name TEXT, step INTEGER,
            timestamp TEXT, metrics TEXT, log_id TEXT, space_id TEXT
        )"""
    )
    conn.execute(
        """CREATE TABLE configs(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            run_id TEXT NOT NULL, run_name TEXT, config TEXT, timestamp TEXT
        )"""
    )
    conn.execute(
        "INSERT INTO configs(run_id, run_name, config, timestamp) VALUES('r1','r1','{}','2026-01-01T00:00:00+00:00')"
    )
    old_tbl = {
        "eval/tbl": {
            "_type": "trackio.table",
            "_value": [{"col": "historical_row"}],
        }
    }
    conn.execute(
        "INSERT INTO metrics(run_id, run_name, step, timestamp, metrics) VALUES('r1','r1',0,'2026-01-01T00:00:00+00:00',?)",
        (json.dumps(old_tbl),),
    )
    conn.commit()
    conn.close()

    # Opening via storage.db installs vis_table_record_ids with covered_after_id == 1.
    with storage.db("p-legacy-tbl") as wconn:
        assert facts.read_table_pointer_watermark(wconn) == 1
        new_tbl = {
            "eval/tbl": {
                "_type": "trackio.table",
                "_value": [{"col": "post_upgrade_row"}],
            }
        }
        wconn.execute(
            "INSERT INTO metrics(run_id, run_name, step, timestamp, metrics) VALUES('r1','r1',1,'2026-01-01T00:00:01+00:00',?)",
            (json.dumps(new_tbl),),
        )

    res = tables.query_tables("p-legacy-tbl", run_ids=["r1"], keys=["eval/tbl"])
    cols = {item["cells"]["col"] for item in res["items"]}
    assert cols == {"historical_row", "post_upgrade_row"}


def test_trace_index_per_run_sync_and_fts5_trigram_search(isolated_storage):
    """Deleting/updating 1 RL run preserves untouched runs' sidecar seq & updates FTS5 cleanly."""
    storage._MIGRATED_DBS.clear()
    facts._QUERY_MEM_CACHE.clear()
    tracking.create_project("p-rl")

    for rid in ("r-keep-1", "r-keep-2", "r-edit"):
        with storage.db("p-rl") as conn:
            conn.execute(
                "INSERT INTO configs(run_id, run_name, config, created_at) VALUES(?,?,?,?)",
                (rid, rid, "{}", "2026-01-01T00:00:00+00:00"),
            )

    episodes.record_episode(
        "p-rl",
        "r-keep-1",
        step=1,
        sample_id="q1",
        reward=1.0,
        messages=[
            {"turn": 0, "role": "user", "content": 'query "users" table'},
            {"turn": 1, "role": "assistant", "content": "世界模型 rollout 成功 xz"},
        ],
    )
    episodes.record_episode(
        "p-rl",
        "r-keep-2",
        step=2,
        sample_id="q2",
        reward=0.5,
        messages=[{"turn": 0, "role": "assistant", "content": "token_stream_alpha_99"}],
    )
    ep_edit = episodes.record_episode(
        "p-rl",
        "r-edit",
        step=3,
        sample_id="q3",
        reward=0.2,
        messages=[
            {"turn": 0, "role": "assistant", "content": "obsolete_failure_marker"}
        ],
    )

    # Search using FTS5 trigram (>=3 chars: CJK, quoted punctuation, substring) and <3 chars fallback.
    hit_cjk = episodes.list_episodes("p-rl", search="世界模型", search_content=True)
    assert [i["run_id"] for i in hit_cjk["items"]] == ["r-keep-1"]

    hit_punct = episodes.list_episodes("p-rl", search="users", search_content=True)
    assert [i["run_id"] for i in hit_punct["items"]] == ["r-keep-1"]

    hit_short = episodes.list_episodes("p-rl", search="xz", search_content=True)
    assert [i["run_id"] for i in hit_short["items"]] == ["r-keep-1"]

    # Capture original sidecar seq for untouched runs.
    with rollout_index.snapshot(
        "p-rl", "traces", storage.db, trace_index.populate
    ) as sc:
        orig_seqs = dict(
            sc.execute(
                "SELECT run_id, seq FROM vis_episodes WHERE run_id IN ('r-keep-1','r-keep-2')"
            ).fetchall()
        )
        assert (
            sc.execute(
                "SELECT 1 FROM sqlite_master WHERE name='conversation_text_fts'"
            ).fetchone()
            is not None
        )

    # Delete r-edit's episode and insert a replacement episode in r-edit.
    with storage.db("p-rl") as conn:
        conn.execute("DELETE FROM vis_episodes WHERE id=?", (ep_edit["id"],))
    episodes.record_episode(
        "p-rl",
        "r-edit",
        step=4,
        sample_id="q3-fixed",
        reward=0.95,
        messages=[
            {"turn": 0, "role": "assistant", "content": "fresh_recovered_rollout"}
        ],
    )

    # Verify untouched runs kept exact same seq (were NOT wiped/rebuilt!)
    with rollout_index.snapshot(
        "p-rl", "traces", storage.db, trace_index.populate_search
    ) as sc:
        new_seqs = dict(
            sc.execute(
                "SELECT run_id, seq FROM vis_episodes WHERE run_id IN ('r-keep-1','r-keep-2')"
            ).fetchall()
        )
        assert new_seqs == orig_seqs

    # FTS5 search reflects deleted old text and indexed new text.
    assert (
        episodes.list_episodes(
            "p-rl", search="obsolete_failure_marker", search_content=True
        )["total"]
        == 0
    )
    hit_new = episodes.list_episodes(
        "p-rl", search="fresh_recovered", search_content=True
    )
    assert [i["run_id"] for i in hit_new["items"]] == ["r-edit"]
    # Untouched run still searchable via FTS5.
    hit_keep2 = episodes.list_episodes(
        "p-rl", search="stream_alpha", search_content=True
    )
    assert [i["run_id"] for i in hit_keep2["items"]] == ["r-keep-2"]


def test_comparison_columnar_parity_and_import_columnar(isolated_storage, monkeypatch):
    """comparison.compare_runs uses columnar chunks with exact parity, and imports write columnar."""
    storage._MIGRATED_DBS.clear()
    facts._QUERY_MEM_CACHE.clear()
    tracking.create_project("p-cmp")

    # 1. SDK-logged runs with step, _timestamp, defined axis, and invalid/NaN values.
    for rid, bias in (("r-a", 1.0), ("r-b", 2.0)):
        run = trackio.init(project="p-cmp", name=rid, id=rid)
        for s in range(30):
            val = float("nan") if s == 5 else (bias + s * 0.5)
            run.log(
                {
                    "loss": val,
                    "custom_x": s * 10,
                    "_timestamp": 1700000000.0 + s * 100.0,
                },
                step=s,
            )
        run.finish()

    with storage.db("p-cmp", readonly=True) as conn:
        assert columnar.read_chunk_watermark(conn, "r-a", mut_seq=0) > 0
        assert columnar.read_chunk_watermark(conn, "r-b", mut_seq=0) > 0

    for axis in ("step", "timestamp"):
        col_res = comparison.compare_runs(
            "p-cmp", "r-a", "r-b", metric_keys=["loss"], x_axis=axis
        )
        # Compare against forced JSON fallback.
        orig_fn = comparison._points_from_columnar
        monkeypatch.setattr(comparison, "_points_from_columnar", lambda *a, **kw: None)
        try:
            json_res = comparison.compare_runs(
                "p-cmp", "r-a", "r-b", metric_keys=["loss"], x_axis=axis
            )
        finally:
            monkeypatch.setattr(comparison, "_points_from_columnar", orig_fn)
        assert col_res == json_res
        loss_entry = next(m for m in col_res["metrics"] if m["metric_key"] == "loss")
        assert loss_entry["left"]["invalid_or_missing_axis"] == 1
        assert loss_entry["left"]["raw_observations"] == 30

    # 2. W&B import path also populates columnar chunks automatically.
    payload = {
        "format": "visml.wandb-export.v1",
        "source": {
            "base_url": "https://wandb.example.local",
            "path": "entity/p-cmp/imp-1",
        },
        "run": {
            "id": "imp-1",
            "name": "imp-1",
            "state": "finished",
            "config": {"lr": 1e-3},
            "summary": {"loss": 0.1},
            "tags": [],
        },
        "history": [
            {"_step": s, "_timestamp": 1700000000.0 + s, "loss": 1.0 / (s + 1)}
            for s in range(25)
        ],
    }
    rep = imports.import_export("p-cmp", payload)
    assert rep["skipped"] is False
    with storage.db("p-cmp", readonly=True) as conn:
        assert columnar.read_chunk_watermark(conn, "imp-1", mut_seq=0) > 0
        assert (
            projections.FACT_RUN_TABLES
            and "vis_table_record_ids" in projections.FACT_RUN_TABLES
        )
        assert "vis_trace_run_clocks" in projections.FACT_RUN_TABLES
