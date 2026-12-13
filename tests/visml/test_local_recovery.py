"""A0–A5 local regressions: writer lifetime, reducer provenance and scoped reads."""

from __future__ import annotations

import json
import threading
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from unittest.mock import patch

import pytest

import trackio
from trackio import fragments
from trackio.sqlite_storage import SQLiteStorage
from visml import (
    committed_summary,
    metric_projection,
    read_guard,
    run_moves,
    series_cache,
    tracking,
)
from visml.storage import StaleWrite, data_root, db, rotate_db_instance


def start(project, rid="stable", resume="never"):
    return trackio.init(
        project=project,
        id=rid,
        name=rid,
        resume=resume,
        auto_log_cpu=False,
        auto_log_gpu=False,
        settings=trackio.Settings(disable_git=True),
    )


def seed(project, rid="stable"):
    run = start(project, rid)
    run.define_metric("loss", summary="mean")
    run.log({"loss": 1.0}, step=0)
    run.log({"loss": 3.0}, step=1)
    run.summary["note"] = "keep-" + rid
    run.finish()
    return run


def test_legacy_resume_migrates_each_run_independently():
    p = "legacy"
    for rid in ("a", "b", "c"):
        seed(p, rid)
    with db(p) as c:
        c.execute("DROP TABLE vis_committed_summaries")
        c.execute(
            """UPDATE vis_run_state SET summary=json_set(summary,'$.loss',42) WHERE run_id='b'"""
        )
    for rid in ("c", "a", "b"):
        run = start(p, rid, "must")
        assert run.summary["note"] == "keep-" + rid
        run.finish()
    summaries = {row["id"]: row["summary"] for row in tracking.runs(p)}
    for rid, summary in summaries.items():
        assert summary == {"note": "keep-" + rid, "loss": 42 if rid == "b" else 2}


@pytest.mark.parametrize(
    "action,expected", [("move", 5), ("update", 25 / 3), ("delete", 7)]
)
def test_resume_uses_current_facts(action, expected):
    p = "origin"
    seed(p)
    if action == "move":
        tracking.create_project("target")
        run_moves.move_run(p, "stable", "target", data_dir=data_root(), offline=True)
        p = "target"
    else:
        with db(p) as c:
            if action == "update":
                c.execute("""UPDATE metrics SET metrics='{"loss":11}' WHERE step=0""")
            else:
                c.execute("DELETE FROM metrics WHERE step=0")
        assert tracking.runs(p)[0]["summary"]["loss"] == (
            7 if action == "update" else 3
        )
    run = start(p, resume="must")
    run.log({"loss": 11.0}, step=2)
    assert run.summary["loss"] == pytest.approx(expected)
    run.finish()
    row = tracking.runs(p)[0]
    assert row["summary"]["loss"] == pytest.approx(expected)
    assert row["summary"]["note"] == "keep-stable"
    with db(p, readonly=True) as c:
        stats = json.loads(
            c.execute("SELECT stats FROM vis_committed_summaries").fetchone()[0]
        )
        assert stats["loss"]["count"] == row["row_count"]


def test_inbox_rejects_old_generation_and_preserves_good_group():
    p = "reuse"
    run = seed(p)
    prior = run._vis_writer_token
    assert SQLiteStorage.delete_run(p, "stable", run_id="stable")
    current = seed(p)

    def record(token, value):
        return fragments.metric_record(
            dict(
                project=p,
                run="stable",
                run_id="stable",
                log_id=str(value),
                metrics={"loss": value},
                step=2,
                vis_writer_token=token,
            )
        )

    fragments.FragmentWriter().write_local(
        [record(prior, 99), record(current._vis_writer_token, 11), record("", 81)]
    )
    with pytest.warns(UserWarning, match="quarantined"):
        assert fragments.import_inbox_dir() == 1
    assert fragments.import_inbox_dir() == 0
    assert tracking.runs(p)[0]["summary"]["loss"] == 5
    assert len(list((data_root() / "quarantine").rglob("*.jsonl"))) == 2
    with db(p) as c:
        rotate_db_instance(c)
    with pytest.raises(StaleWrite):
        SQLiteStorage.bulk_log(
            p,
            "stable",
            [{"loss": 88}],
            run_id="stable",
            writer_token=current._vis_writer_token,
        )
    assert tracking.runs(p)[0]["row_count"] == 3


def test_fact_commit_does_not_call_reducer_and_is_idempotent():
    p = "independent"
    seed(p)
    with patch.object(
        committed_summary, "_fold_payload", side_effect=AssertionError("unavailable")
    ):
        for expected in (1, 0):
            receipt = SQLiteStorage.bulk_log(
                p,
                "stable",
                [{"loss": 11}],
                run_id="stable",
                steps=[2],
                log_ids=["third"],
            )
            assert receipt["inserted_count"] == expected
    assert tracking.runs(p)[0]["summary"]["loss"] == 5


def test_insert_cost_is_bounded_by_batch():
    p = "append"
    seed(p)
    with db(p) as c:
        c.executemany(
            """INSERT INTO metrics(run_id,run_name,timestamp,step,metrics)
           VALUES('stable','stable','2026-01-01',?,'{"loss":1}')""",
            ((i,) for i in range(10000)),
        )
        # Interrupt if a single insert scans even one historical index prefix.
        c.set_progress_handler(lambda: 1, 10000)
        try:
            result = SQLiteStorage._insert_metric_rows(
                c,
                project=p,
                run="stable",
                run_id="stable",
                steps=[10001],
                metrics_list=[{"loss": 2}],
                timestamps=["2026-01-02"],
            )
            assert result["inserted_count"] == 1
        finally:
            c.set_progress_handler(None, 0)


def test_scoped_prefixes_do_not_publish_an_unrequested_key(monkeypatch):
    p = "scope"
    monkeypatch.setattr(metric_projection, "_SCOPED_MIN_ROWS", 1)
    seed(p)

    def read(key):
        return tracking.metric_query(p, ["stable"], [key], max_points=250)["series"][0]

    assert read("loss")["original_count"] == 2
    SQLiteStorage.bulk_log(p, "stable", [{"loss": 11, "other": 9}], steps=[2])
    assert read("other")["statistics"]["mean"] == 9
    with series_cache.connection(data_root()) as c:
        assert {r[0] for r in c.execute("SELECT metric_key FROM checkpoints")} == {
            "loss",
            "other",
        }
    with patch.object(
        tracking, "_extract_run_series_cache", side_effect=AssertionError("rescan")
    ):
        assert read("loss")["statistics"]["mean"] == 5


def test_display_does_not_wait_for_optional_publication(monkeypatch):
    p = "display"
    seed(p)
    started = threading.Event()
    release = threading.Event()
    publish = series_cache.persist

    def blocked(*args, **kwargs):
        started.set()
        assert release.wait(5)
        return publish(*args, **kwargs)

    monkeypatch.setattr(series_cache, "persist", blocked)
    token = read_guard._cancellation.set(threading.Event())
    try:
        result = tracking.metric_query(p, ["stable"], ["loss"], max_points=250)
        assert started.wait(2)
        assert result["series"][0]["statistics"]["mean"] == 2
        with db(p) as c:
            rotate_db_instance(c)
    finally:
        read_guard._cancellation.reset(token)
        release.set()
        series_cache.flush(timeout=5)
    with db(p, readonly=True) as c:
        assert not c.execute(
            "SELECT 1 FROM sqlite_master WHERE name='vis_series_proj_v2_runs'"
        ).fetchone()


def test_sidecar_transaction_never_blocks_fact_commit(monkeypatch):
    p = "sidecar"
    seed(p)
    entered = threading.Event()
    release = threading.Event()
    connection = series_cache.connection

    @contextmanager
    def paused(*args, **kwargs):
        with connection(*args, **kwargs) as cache:
            yield cache
            if kwargs.get("write"):
                assert cache.in_transaction
                entered.set()
                assert release.wait(8)

    monkeypatch.setattr(series_cache, "connection", paused)

    def query():
        return tracking.metric_query(p, ["stable"], ["loss"], max_points=250)["series"][
            0
        ]

    with ThreadPoolExecutor(2) as pool:
        old = pool.submit(query)
        try:
            assert entered.wait(4)
            receipt = pool.submit(
                SQLiteStorage.bulk_log, p, "stable", [{"loss": 11}], steps=[2]
            ).result(timeout=4)
            assert receipt["inserted_count"] == 1
            # The prior prefix is immediately usable before its disk commit.
            with patch.object(
                tracking,
                "_extract_run_series_cache",
                side_effect=AssertionError("rescan"),
            ):
                assert query()["statistics"]["mean"] == 5
        finally:
            release.set()
        assert old.result()["statistics"]["mean"] == 2
    assert query()["statistics"]["count"] == 3


def test_overlapping_pages_share_per_key_prefixes(monkeypatch):
    p = "overlap"
    monkeypatch.setattr(metric_projection, "_SCOPED_MIN_ROWS", 1)
    seed(p)

    def query(*keys):
        res = tracking.metric_query(p, ["stable"], list(keys), max_points=250)
        return {s["metric_key"]: s["statistics"]["count"] for s in res["series"]}

    assert query("loss", "b") == {"loss": 2, "b": 0}
    SQLiteStorage.bulk_log(p, "stable", [{"loss": 5, "b": 8, "c": 1}], steps=[2])
    with patch.object(
        tracking, "_extract_run_series_cache", wraps=tracking._extract_run_series_cache
    ) as spy:
        assert query("b", "c") == {"b": 1, "c": 1}
        assert spy.call_count == 1 and spy.call_args.kwargs["requested"] == {"c"}
    SQLiteStorage.bulk_log(p, "stable", [{"loss": 7, "b": 10, "c": 3}], steps=[3])
    with patch.object(
        tracking, "_extract_run_series_cache", side_effect=AssertionError("rescan")
    ):
        with patch.object(
            metric_projection,
            "extract_run_series_cache",
            wraps=metric_projection.extract_run_series_cache,
        ) as tail:
            assert query("loss", "b", "c") == {"loss": 4, "b": 2, "c": 2}
            assert tail.call_count == 1
    with db(p) as source:
        source.execute("""UPDATE metrics SET metrics='{"c":0}' WHERE step=0""")
    assert query("loss", "c") == {"loss": 3, "c": 3}


def test_restart_disk_prefix_corruption_and_rotation(monkeypatch):
    p = "restart"
    seed(p)

    def query():
        return tracking.metric_query(p, ["stable"], ["loss"], max_points=250)["series"][
            0
        ]["statistics"]

    with db(p, readonly=True) as source:
        before = source.execute("PRAGMA data_version").fetchone()[0]
        assert query()["mean"] == 2
        assert before == source.execute("PRAGMA data_version").fetchone()[0]
    # Force every lookup through the disk store.
    monkeypatch.setattr(series_cache, "_memory", OrderedDict())
    monkeypatch.setattr(series_cache, "_memory_size", 0)
    monkeypatch.setattr(series_cache, "_MAX_MEMORY", 0)
    SQLiteStorage.bulk_log(p, "stable", [{"loss": 11}], steps=[2])
    with patch.object(
        tracking, "_extract_run_series_cache", side_effect=AssertionError("rescan")
    ):
        assert query()["mean"] == 5
    with series_cache.connection(data_root(), write=True) as cache:
        cache.execute("UPDATE checkpoints SET payload=X'1234' WHERE metric_key='loss'")
    with patch.object(
        tracking, "_extract_run_series_cache", wraps=tracking._extract_run_series_cache
    ) as spy:
        assert query()["count"] == 3 and spy.call_count == 1
        with db(p) as source:
            rotate_db_instance(source)
        assert query()["count"] == 3 and spy.call_count == 2


def test_catalog_and_chart_cost_avoid_history_and_project_scans(monkeypatch):
    p = "narrow"
    seed(p)
    tracking.catalog(p)
    SQLiteStorage.bulk_log(p, "stable", [{"loss": 11}], steps=[2])
    statements = []

    @contextmanager
    def observe(*args, **kwargs):
        with db(*args, **kwargs) as conn:
            conn.set_trace_callback(
                lambda sql: statements.append(" ".join(sql.lower().split()))
            )
            yield conn

    monkeypatch.setattr(tracking, "db", observe)
    assert (
        next(item for item in tracking.catalog(p) if item["key"] == "loss")["count"]
        == 3
    )
    assert not any("count(*)" in sql and "from metrics " in sql for sql in statements)
    statements.clear()
    query = tracking.metric_query(p, ["stable"], ["loss", "unknown"], max_points=250)
    assert [s["statistics"]["count"] for s in query["series"]] == [3, 0]
    assert all(
        "where run_id" in sql for sql in statements if "from vis_data_revisions" in sql
    )
    assert not any("from vis_query_cache" in sql for sql in statements)


def test_incomplete_tracker_forces_authoritative_read(monkeypatch):
    p = "no-tracker"
    seed(p)
    tracking.catalog(p)

    def query():
        return tracking.metric_query(p, ["stable"], ["loss"], max_points=250)["series"][
            0
        ]

    assert query()["statistics"]["mean"] == 2
    with db(p) as c:
        c.execute("DROP TRIGGER vis_metrics_mut_update")
        c.execute("""UPDATE metrics SET metrics='{"loss":7}' WHERE step=0""")
    monkeypatch.setattr(
        series_cache, "read", lambda *args: pytest.fail("untrusted cache")
    )
    monkeypatch.setattr(
        series_cache, "persist", lambda *args: pytest.fail("untrusted publish")
    )
    assert query()["statistics"]["mean"] == 5


def test_legacy_v7_db_upgrades_runtime_schema_on_first_open():
    from visml import storage

    p = "legacy-v7"
    seed(p)
    # Simulate an existing v7 DB created prior to backfill trigger / cursor index / instance tables.
    with db(p) as c:
        c.execute("DROP TRIGGER IF EXISTS vis_metrics_mut_backfill")
        c.execute("DROP INDEX IF EXISTS idx_metrics_run_id_cursor")
        c.execute("DROP TABLE IF EXISTS vis_db_instance")
        c.execute("DROP TABLE IF EXISTS vis_run_instances")
    with storage._MIGRATED_LOCK:
        storage._MIGRATED_DBS.clear()

    # First read-only metric_query must upgrade runtime schema and populate series-v3 cache.
    first = tracking.metric_query(p, ["stable"], ["loss"], max_points=250)
    assert first["series"][0]["statistics"]["mean"] == 2
    with db(p, readonly=True) as c:
        names = {r[0] for r in c.execute("SELECT name FROM sqlite_master")}
    assert {
        "vis_db_instance",
        "vis_run_instances",
        "vis_metrics_mut_backfill",
        "idx_metrics_run_id_cursor",
    } <= names
    with patch.object(
        tracking, "_extract_run_series_cache", side_effect=AssertionError("rescan")
    ):
        second = tracking.metric_query(p, ["stable"], ["loss"], max_points=250)
    assert second["series"][0]["statistics"]["mean"] == 2


def test_series_cache_isolates_corrupt_key_and_evicts_by_recency(monkeypatch):
    root = data_root()
    scope = "test-scope-isolation"
    payload_a = b"[1,1,1.0,1.0,1.0,[]]"
    payload_b = b"[2,2,2.0,2.0,4.0,[]]"

    times = iter([100.0, 200.0, 300.0])
    monkeypatch.setattr(series_cache.time, "time", lambda: next(times))
    # Insert hot (lowest rowid) first, then cold, then refresh hot so hot has newer touched_at.
    series_cache.persist(
        root, scope, {"hot": series_cache.Checkpoint(1, 1, payload_a)}, 100
    )
    series_cache.persist(
        root, scope, {"cold": series_cache.Checkpoint(1, 1, payload_b)}, 100
    )
    series_cache.persist(
        root, scope, {"hot": series_cache.Checkpoint(2, 2, payload_a)}, 100
    )

    # Corrupt 'cold' on disk and force disk read; 'hot' must still load cleanly.
    monkeypatch.setattr(series_cache, "_memory", OrderedDict())
    monkeypatch.setattr(series_cache, "_memory_size", 0)
    with series_cache.connection(root, write=True) as cache:
        cache.execute(
            "UPDATE checkpoints SET payload=X'deadbeef' WHERE metric_key='cold'"
        )
    loaded = series_cache.read(root, scope, {"cold", "hot"}, revision=2)
    assert "hot" in loaded and loaded["hot"].revision == 2
    assert "cold" not in loaded

    # Verify ordering puts cold (touched_at=200) ahead of refreshed hot (touched_at=300) for eviction.
    with series_cache.connection(root) as cache:
        evict_order = [
            r[0]
            for r in cache.execute(
                "SELECT metric_key FROM checkpoints WHERE scope=? ORDER BY touched_at ASC, rowid ASC",
                (scope,),
            )
        ]
    assert evict_order == ["cold", "hot"]


def test_short_run_cold_scan_advances_empty_cursor_keys(monkeypatch):
    p = "short-empty"
    seed(p)
    # Query 'loss' + absent 'ghost' so both are cached at rev 1.
    res1 = tracking.metric_query(p, ["stable"], ["loss", "ghost"], max_points=250)
    assert [s["statistics"]["count"] for s in res1["series"]] == [2, 0]

    # Append 1 row, evict manifest & 'loss' from memory/disk so 'loss' is cold while 'ghost' stays at rev 1.
    SQLiteStorage.bulk_log(p, "stable", [{"loss": 11}], steps=[2])
    with series_cache._lock:
        for token in [k for k in list(series_cache._memory) if k[1] != "ghost"]:
            series_cache._memory_size -= len(series_cache._memory.pop(token).payload)
    with series_cache.connection(data_root(), write=True) as cache:
        cache.execute("DELETE FROM checkpoints WHERE metric_key != 'ghost'")

    res2 = tracking.metric_query(p, ["stable"], ["loss", "ghost"], max_points=250)
    assert [s["statistics"]["count"] for s in res2["series"]] == [3, 0]

    # Next query at same revision must be a pure cache hit with zero tail/full scans.
    with patch.object(
        metric_projection,
        "extract_run_series_cache",
        side_effect=AssertionError("unexpected tail scan"),
    ):
        with patch.object(
            tracking,
            "_extract_run_series_cache",
            side_effect=AssertionError("unexpected full scan"),
        ):
            res3 = tracking.metric_query(
                p, ["stable"], ["loss", "ghost"], max_points=250
            )
    assert [s["statistics"]["count"] for s in res3["series"]] == [3, 0]


def test_nonmonotonic_step_advances_sdk_summary_checkpoint():
    p = "nonmono-summary"
    run = trackio.init(project=p, name="r1")
    try:
        run.log({"loss": 10.0}, step=10)
        run.flush()
        with db(p, readonly=True) as c:
            row1 = c.execute(
                "SELECT last_rowid FROM vis_committed_summaries WHERE run_id=?",
                (run.id,),
            ).fetchone()
        assert row1 is not None and row1[0] > 0

        # Log a lower step (step <= last_persisted_step); checkpoint must still advance.
        run.log({"loss": 5.0}, step=5)
        run.flush()
        with db(p, readonly=True) as c:
            row2 = c.execute(
                "SELECT last_rowid FROM vis_committed_summaries WHERE run_id=?",
                (run.id,),
            ).fetchone()
            max_id = c.execute(
                "SELECT MAX(id) FROM metrics WHERE run_id=?", (run.id,)
            ).fetchone()[0]
        assert row2 is not None and row2[0] == max_id
    finally:
        run.finish()
    detail = tracking.run_detail(p, run.id)
    assert detail["summary"]["loss"] == 5.0


def test_runs_read_advances_uncheckpointed_tail_and_preserves_manual_summary():
    p = "tail-checkpoint"
    run = trackio.init(project=p, name="finished-run")
    run.log({"loss": 10.0}, step=0)
    run.summary["note"] = "keep-manual"
    run.finish()

    # Simulate an offline inbox replay appending rows after run.finish() without SDK persist_state.
    SQLiteStorage.bulk_log(
        p,
        "finished-run",
        [{"loss": 4.0}, {"loss": 2.0}],
        steps=[1, 2],
        run_id=run.id,
        writer_token=run._vis_writer_token,
    )

    first = tracking.runs(p)
    item1 = next(r for r in first if r["id"] == run.id)
    assert item1["summary"]["loss"] == 2.0
    assert item1["summary"]["note"] == "keep-manual"

    # First read must have CAS-advanced vis_committed_summaries.last_rowid so repeat reads fold 0 rows.
    with patch.object(
        committed_summary,
        "_fold_payload",
        side_effect=AssertionError("unexpected repeated tail rescan"),
    ):
        second = tracking.runs(p)
    item2 = next(r for r in second if r["id"] == run.id)
    assert item2["summary"]["loss"] == 2.0
    assert item2["summary"]["note"] == "keep-manual"


def test_legacy_committed_summary_without_mutation_seq_upgrades_and_checkpoints():
    from visml import storage

    p = "legacy-summary-col"
    run = trackio.init(project=p, name="legacy")
    run.log({"loss": 3.0}, step=0)
    run.log({"loss": 1.5}, step=1)
    run.finish()

    # Simulate a pre-patch 185ef9e table lacking the mutation_seq column.
    with db(p) as c:
        row = c.execute(
            "SELECT run_id,last_rowid,defs_hash,auto_summary,stats,manual_summary,deleted_keys "
            "FROM vis_committed_summaries WHERE run_id=?",
            (run.id,),
        ).fetchone()
        c.execute("DROP TABLE vis_committed_summaries")
        c.execute(
            """CREATE TABLE vis_committed_summaries(
                run_id TEXT PRIMARY KEY,
                last_rowid INTEGER NOT NULL DEFAULT 0,
                defs_hash TEXT NOT NULL DEFAULT '',
                auto_summary TEXT NOT NULL DEFAULT '{}',
                stats TEXT NOT NULL DEFAULT '{}',
                manual_summary TEXT NOT NULL DEFAULT '{}',
                deleted_keys TEXT NOT NULL DEFAULT '[]'
            )"""
        )
        c.execute(
            "INSERT INTO vis_committed_summaries VALUES(?,?,?,?,?,?,?)", tuple(row)
        )
    with storage._MIGRATED_LOCK:
        storage._MIGRATED_DBS.clear()

    first = tracking.runs(p)
    assert next(r for r in first if r["id"] == run.id)["summary"]["loss"] == 1.5
    with patch.object(
        committed_summary,
        "_fold_payload",
        side_effect=AssertionError("unexpected repeated full rescan"),
    ):
        second = tracking.runs(p)
    assert next(r for r in second if r["id"] == run.id)["summary"]["loss"] == 1.5
