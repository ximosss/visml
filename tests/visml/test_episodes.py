import sqlite3
from concurrent.futures import ThreadPoolExecutor

import pytest

import trackio
from visml import episodes
from visml.storage import db


@pytest.fixture
def runs():
    for run_id in ("r1", "r2"):
        run = trackio.init(
            project="episodes",
            id=run_id,
            name=run_id,
            auto_log_cpu=False,
            auto_log_gpu=False,
        )
        run.finish()
    return "episodes"


def record(project, **kwargs):
    return episodes.record_episode(project, "r1", step=10, sample_id="q1", **kwargs)


def test_schema_is_idempotent_and_transactional():
    conn = sqlite3.connect(":memory:")
    conn.execute("PRAGMA user_version=42")
    conn.execute("BEGIN")
    episodes.ensure_schema(conn)
    episodes.ensure_schema(conn)
    assert conn.in_transaction
    assert conn.execute("PRAGMA user_version").fetchone()[0] == 42
    conn.rollback()
    assert not conn.execute(
        "SELECT 1 FROM sqlite_master WHERE name='vis_episodes'"
    ).fetchone()


def test_roundtrip_messages_tools_tokens_and_numeric_streams(runs):
    messages = [
        {"turn": 0, "role": "user", "content": "计算 1+1"},
        {"turn": 1, "role": "assistant", "content": "调用工具"},
        {"turn": 2, "role": "assistant", "content": "2"},
    ]
    events = [
        {
            "turn": 1,
            "type": "tool_call",
            "call_id": "c1",
            "name": "calc",
            "content": "1+1",
        },
        {"turn": 1, "type": "tool_result", "call_id": "c1", "content": "2"},
    ]
    result = record(
        runs,
        reward=0.5,
        reward_components={"accuracy": 1, "cost": -0.5},
        messages=messages,
        tool_events=events,
        tokens=["答", "案", "2"],
        streams={
            "loss weight": [0, 0.2, 1],
            "advantage": [-1, 0, 1],
            "自定义/KL": [0, 0.1, 0.2],
        },
    )
    detail = episodes.get_episode(runs, result["id"], run_id="r1")
    assert detail == result
    assert detail["messages"] == messages
    assert detail["tool_events"] == events
    assert detail["num_turns"] == 3 and detail["num_tokens"] == 3
    assert detail["streams"]["自定义/KL"] == [0, 0.1, 0.2]
    page = episodes.list_episodes(runs, run_id="r1", step=10)
    assert page["total"] == 1
    assert "tokens" not in page["items"][0]
    assert page["items"][0]["reward_components"]["accuracy"] == 1
    with pytest.raises(FileNotFoundError):
        episodes.get_episode(runs, result["id"], run_id="r2")


def test_identity_retries_conflicts_and_single_run_ownership(runs):
    first = record(runs, reward=1)
    assert record(runs, reward=1.0) == first
    assert first["id"].startswith("ep-")
    with pytest.raises(episodes.Conflict):
        record(runs, reward=2)
    with pytest.raises(episodes.Conflict):
        record(runs, episode_id="different", reward=1)
    with pytest.raises(episodes.Conflict):
        episodes.record_episode(
            runs, "r2", step=10, sample_id="q1", episode_id=first["id"], reward=1
        )
    assert episodes.get_episode(runs, first["id"]) == first
    second = record(runs, reward=2, sample_index=1)
    assert second["id"] != first["id"]
    third = record(runs, reward=2, sampling_group="group-b")
    assert third["id"] != second["id"]


def test_concurrent_retry_is_one_record(runs):
    with ThreadPoolExecutor(4) as pool:
        results = list(pool.map(lambda _: record(runs, reward=1), range(8)))
    assert all(item == results[0] for item in results)
    assert episodes.list_episodes(runs)["total"] == 1


def test_missing_run_and_missing_detail_do_not_create_episode(runs):
    with pytest.raises(FileNotFoundError):
        episodes.record_episode(runs, "absent", step=0, sample_id="q")
    assert episodes.list_episodes(runs)["total"] == 0
    with pytest.raises(FileNotFoundError):
        episodes.get_episode(runs, "missing")


def test_filter_sort_page_and_compare_across_runs_steps(runs):
    for run_id, step, reward, status in [
        ("r1", 1, 0, "normal"),
        ("r1", 2, 1, "normal"),
        ("r2", 1, -1, "error"),
        ("r2", 3, None, "timeout"),
    ]:
        episodes.record_episode(
            runs, run_id, step=step, sample_id="q1", reward=reward, status=status
        )
    episodes.record_episode(runs, "r1", step=1, sample_id="other", reward=100)
    page = episodes.compare_episodes(runs, "q1", limit=2)
    rest = episodes.compare_episodes(runs, "q1", limit=2, offset=2)
    assert page["total"] == rest["total"] == 4
    assert [x["step"] for x in page["items"] + rest["items"]] == [1, 1, 2, 3]
    assert len({x["id"] for x in page["items"] + rest["items"]}) == 4
    assert (
        episodes.compare_episodes(runs, "q1", run_ids=["r2"], step_min=2)["total"] == 1
    )
    ranked = episodes.list_episodes(
        runs, sample_id="q1", sort_by="reward", descending=True
    )
    assert [x["reward"] for x in ranked["items"]] == [1, 0, -1, None]
    ascending = episodes.list_episodes(runs, sample_id="q1", sort_by="reward")
    assert [x["reward"] for x in ascending["items"]] == [-1, 0, 1, None]
    assert episodes.list_episodes(runs, reward_min=0, reward_max=1)["total"] == 2
    assert episodes.list_episodes(runs, status="error")["total"] == 1
    assert (
        episodes.list_episodes(runs, run_id="r1", step=2, split="train")["total"] == 1
    )


@pytest.mark.parametrize(
    "kwargs",
    [
        {"reward": True},
        {"reward": "1"},
        {"reward": float("nan")},
        {"reward": float("inf")},
        {"reward": 10**1000},
        {"reward_components": {"accuracy": "success"}},
        {"reward_components": {"accuracy": False}},
        {"status": "success"},
        {"status": "completed"},
        {"tokens": [1]},
        {"tokens": ["x"], "streams": {"kl": []}},
        {"tokens": ["x"], "streams": {"kl": [float("inf")]}},
        {"tokens": ["x"], "streams": {"kl": [True]}},
        {"tokens": ["x"], "streams": {"kl": ["0"]}},
        {"streams": {"kl": []}},
        {"tokens": ["x"], "num_tokens": 2},
        {"num_tokens": True},
        {"num_turns": -1},
        {"sample_index": -1},
        {
            "messages": [
                {"turn": 0, "role": "assistant", "content": "success", "success": True}
            ]
        },
        {
            "messages": [{"turn": 0, "role": "assistant", "content": "x"}],
            "num_turns": 2,
        },
        {
            "tool_events": [
                {"turn": 0, "type": "tool_result", "call_id": "missing", "content": "x"}
            ]
        },
    ],
)
def test_invalid_records_rejected_atomically(runs, kwargs):
    with pytest.raises(ValueError):
        record(runs, **kwargs)
    assert episodes.list_episodes(runs)["total"] == 0


def test_limits(runs, monkeypatch):
    monkeypatch.setattr(episodes, "MAX_TOKENS", 2)
    monkeypatch.setattr(episodes, "MAX_STREAMS", 1)
    monkeypatch.setattr(episodes, "MAX_EVENTS", 1)
    for kwargs in [
        {"tokens": ["a"] * 3},
        {"tokens": ["a"], "streams": {"a": [1], "b": [2]}},
        {"messages": [{"turn": i, "role": "user", "content": "hi"} for i in range(2)]},
        {"tokens": ["x" * episodes.MAX_BYTES]},
    ]:
        with pytest.raises(ValueError):
            record(runs, **kwargs)
    assert episodes.list_episodes(runs)["total"] == 0


@pytest.mark.parametrize(
    "filters",
    [
        {"sort_by": "reward; DROP TABLE vis_episodes"},
        {"descending": "yes"},
        {"limit": 0},
        {"limit": 501},
        {"limit": True},
        {"offset": -1},
        {"reward_min": "0"},
        {"reward_min": float("nan")},
        {"step_min": 2, "step_max": 1},
        {"reward_min": 2, "reward_max": 1},
        {"run_ids": []},
        {"run_ids": "r1"},
        {"status": "success"},
    ],
)
def test_query_validation(runs, filters):
    with pytest.raises(ValueError):
        episodes.list_episodes(runs, **filters)


def test_run_scoped_cleanup_uses_one_independent_table(runs):
    first = record(runs)
    second = episodes.record_episode(runs, "r2", step=0, sample_id="q1")
    with db(runs) as conn:
        conn.execute("DELETE FROM vis_episodes WHERE run_id=?", ("r1",))
    with pytest.raises(FileNotFoundError):
        episodes.get_episode(runs, first["id"])
    assert episodes.get_episode(runs, second["id"]) == second


def test_unscored_summary_and_sft_stream(runs):
    summary = record(runs, num_tokens=12, num_turns=3)
    assert summary["reward"] is None
    assert summary["status"] == "normal"
    sft = record(runs, sample_index=1, tokens=["a"], streams={"loss_weight": [0.1]})
    assert sft["reward"] is None
    assert episodes.list_episodes(runs, reward_min=0)["total"] == 0
    with db(runs) as conn:
        assert conn.execute("SELECT COUNT(*) FROM vis_episodes").fetchone()[0] == 2


def test_list_episodes_accepts_large_run_id_batches(runs):
    record(runs)
    many_ids = ["r1"] + [f"extra-{i}" for i in range(600)]
    res = episodes.list_episodes(runs, run_ids=many_ids)
    assert res["total"] == 1
    with pytest.raises(ValueError):
        episodes.list_episodes(runs, run_ids=[f"r-{i}" for i in range(2001)])


def test_run_rowid_cursor_indexes_and_legacy_trigger_upgrade(runs):
    import json as pyjson

    from visml.projections import ensure_rollout_trackers
    from visml.storage import project_path

    record(runs, sample_index=0)
    with db(runs, readonly=True) as conn:
        for table, idx_name in (
            ("vis_episodes", "idx_vis_episodes_run_id_cursor"),
            ("traces", "idx_traces_run_id_cursor"),
        ):
            if not conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)
            ).fetchone():
                continue
            plan_rows = conn.execute(
                f"EXPLAIN QUERY PLAN SELECT 1 FROM {table} WHERE run_id='r1' AND rowid>10"
            ).fetchall()
            plan_text = " ".join(str(r[-1]) for r in plan_rows)
            assert idx_name in plan_text
            assert "run_id=? AND rowid>?" in plan_text
            trig_sql = conn.execute(
                "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?",
                (f"vis_watch_run_{table}_insert",),
            ).fetchone()[0]
            assert "excluded.epoch" in trig_sql

    # Simulate an older DB whose trigger lacked excluded.epoch and lacked the cursor index.
    raw_conn = sqlite3.connect(project_path(runs))
    try:
        raw_conn.execute("DROP INDEX IF EXISTS idx_vis_episodes_run_id_cursor")
        raw_conn.execute("DROP TRIGGER IF EXISTS vis_watch_run_vis_episodes_insert")
        raw_conn.execute(
            """CREATE TRIGGER vis_watch_run_vis_episodes_insert
               AFTER INSERT ON vis_episodes BEGIN
               INSERT INTO vis_trace_run_clocks(run_id, revision, epoch)
               VALUES(NEW.run_id, 1, (EXISTS(SELECT 1 FROM vis_episodes WHERE run_id=NEW.run_id AND rowid>NEW.rowid)))
               ON CONFLICT(run_id) DO UPDATE SET
                   revision = revision + 1,
                   epoch = epoch + (EXISTS(SELECT 1 FROM vis_episodes WHERE run_id=NEW.run_id AND rowid>NEW.rowid));
               END"""
        )
        ensure_rollout_trackers(raw_conn)
        raw_conn.commit()
        upgraded_sql = raw_conn.execute(
            "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='vis_watch_run_vis_episodes_insert'"
        ).fetchone()[0]
        assert "excluded.epoch" in upgraded_sql
        has_idx = raw_conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_vis_episodes_run_id_cursor'"
        ).fetchone()
        assert has_idx is not None
    finally:
        raw_conn.close()
    assert isinstance(pyjson.dumps({"ok": True}), str)


def test_streaming_episode_iter_and_jsonl_import(runs, tmp_path):
    import json as pyjson

    from visml import cli

    # Stream > MAX_BATCH_EPISODES (256) via record_episodes_iter
    gen = (
        {"step": i, "sample_id": f"s-{i}", "reward": float(i % 5)} for i in range(300)
    )
    stats = episodes.record_episodes_iter(runs, "r1", gen, batch_size=128)
    assert stats == {"processed": 300, "batches": 3}
    assert episodes.list_episodes(runs, run_id="r1")["total"] == 300

    # Stream multi-run JSONL via CLI `vis episode import` (and verify idempotent re-run)
    jsonl_path = tmp_path / "bulk-episodes.jsonl"
    lines = []
    for i in range(60):
        rid = "r1" if i % 2 == 0 else "r2"
        lines.append(
            pyjson.dumps(
                {
                    "id": f"bulk-{rid}-{i}",
                    "run_id": rid,
                    "step": 1000 + i,
                    "split": "eval",
                    "sample_id": f"eval-{i}",
                    "reward": 1.0,
                    "messages": [{"turn": 0, "role": "user", "content": f"q {i}"}],
                }
            )
        )
    jsonl_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    out = cli.execute(
        cli.parser().parse_args(
            ["episode", "import", runs, "--file", str(jsonl_path), "--batch-size", "25"]
        )
    )
    assert out == {"processed": 60, "runs": 2, "batches": 4}
    # Idempotent retry
    out_retry = episodes.import_episodes_jsonl(runs, jsonl_path, batch_size=25)
    assert out_retry == {"processed": 60, "runs": 2, "batches": 4}
    assert episodes.list_episodes(runs)["total"] == 360

    # Mismatched --run vs line run_id is rejected cleanly
    with pytest.raises(ValueError, match="does not match --run"):
        episodes.import_episodes_jsonl(runs, jsonl_path, run_id="r1")


def test_import_episodes_jsonl_enforces_global_buffer_budget(tmp_path, monkeypatch):
    import json as pyjson
    import tracemalloc

    project = "jsonl-budget"
    run_ids = [f"run-{i:02d}" for i in range(40)]
    for rid in run_ids:
        run = trackio.init(
            project=project,
            id=rid,
            name=rid,
            auto_log_cpu=False,
            auto_log_gpu=False,
        )
        run.finish()

    # 1. Fixed total records (40) x ~64 KB each, batch_size=1 across 1, 10, 40 interleaved runs:
    #    each record flushes immediately instead of holding one pending record per run until EOF.
    payload_text = "x" * 64_000
    peaks: dict[int, int] = {}
    for n_runs in (1, 10, 40):
        path = tmp_path / f"interleaved-{n_runs}.jsonl"
        lines = [
            pyjson.dumps(
                {
                    "id": f"b1-{n_runs}-{i}",
                    "run_id": run_ids[i % n_runs],
                    "step": i,
                    "sample_id": f"s-{n_runs}-{i}",
                    "messages": [{"turn": 0, "role": "user", "content": payload_text}],
                }
            )
            for i in range(40)
        ]
        path.write_text("\n".join(lines) + "\n", encoding="utf-8")

        # Warm SQLite/schema on first pass then measure peak Python allocations.
        tracemalloc.start()
        tracemalloc.reset_peak()
        stats = episodes.import_episodes_jsonl(project, path, batch_size=1)
        _, peak = tracemalloc.get_traced_memory()
        tracemalloc.stop()
        peaks[n_runs] = peak
        assert stats == {"processed": 40, "runs": n_runs, "batches": 40}
        # Idempotent retry produces identical stats and does not duplicate records.
        retry = episodes.import_episodes_jsonl(project, path, batch_size=1)
        assert retry == stats

    # Peak allocation for 40 interleaved runs must stay close to 1 run (not grow linearly ~40x).
    assert peaks[40] < peaks[1] * 2.5 + 512_000

    # 2. Multi-run large batch_size under strict global byte & episode budgets:
    #    verify cross-run eviction bounds both buffered episodes and buffered bytes while
    #    preserving per-run ordering and exact final stats.
    observed_commits: list[tuple[str, list[int], int]] = []
    real_commit = episodes.commit_episodes

    def spy_commit(proj, rid, prepared, *, writer_token):
        steps = [entry[0]["step"] for entry in prepared]
        total_b = sum(len(entry[1].encode()) for entry in prepared)
        observed_commits.append((rid, steps, total_b))
        return real_commit(proj, rid, prepared, writer_token=writer_token)

    monkeypatch.setattr(episodes, "commit_episodes", spy_commit)

    multi_path = tmp_path / "global-budget.jsonl"
    multi_lines = []
    for i in range(30):
        rid = run_ids[i % 10]
        multi_lines.append(
            pyjson.dumps(
                {
                    "id": f"mb-{i}",
                    "run_id": rid,
                    "step": 2000 + i,
                    "sample_id": f"ms-{i}",
                    "messages": [{"turn": 0, "role": "user", "content": "y" * 20_000}],
                }
            )
        )
    multi_path.write_text("\n".join(multi_lines) + "\n", encoding="utf-8")

    # Byte budget ~65 KB with 20 KB records forces cross-run flushes well before batch_size=50.
    stats_bytes = episodes.import_episodes_jsonl(
        project,
        multi_path,
        batch_size=50,
        max_buffered_episodes=50,
        max_buffered_bytes=65_000,
    )
    assert stats_bytes["processed"] == 30
    assert stats_bytes["runs"] == 10
    assert stats_bytes["batches"] == len(observed_commits)
    assert stats_bytes["batches"] >= 10
    assert all(batch_bytes <= 65_000 for _, _, batch_bytes in observed_commits)

    # Per-run arrival order is strictly preserved across flushes.
    per_run_steps: dict[str, list[int]] = {}
    for rid, steps, _ in observed_commits:
        per_run_steps.setdefault(rid, []).extend(steps)
    for rid, steps in per_run_steps.items():
        assert steps == sorted(steps)

    # Episode-count budget forces eviction even when byte size is tiny.
    observed_commits.clear()
    tiny_path = tmp_path / "count-budget.jsonl"
    tiny_lines = [
        pyjson.dumps(
            {
                "id": f"cb-{i}",
                "run_id": run_ids[i % 12],
                "step": 3000 + i,
                "sample_id": f"cs-{i}",
            }
        )
        for i in range(24)
    ]
    tiny_path.write_text("\n".join(tiny_lines) + "\n", encoding="utf-8")
    stats_count = episodes.import_episodes_jsonl(
        project,
        tiny_path,
        batch_size=50,
        max_buffered_episodes=5,
        max_buffered_bytes=10_000_000,
    )
    assert stats_count["processed"] == 24
    assert stats_count["runs"] == 12
    assert stats_count["batches"] == len(observed_commits)
    assert stats_count["batches"] >= 12
    assert all(len(steps) <= 5 for _, steps, _ in observed_commits)

    # Single-run fixed --run path (including empty file and invalid budgets / bad JSONL).
    empty_path = tmp_path / "empty.jsonl"
    empty_path.write_text("\n   \n", encoding="utf-8")
    assert episodes.import_episodes_jsonl(project, empty_path, run_id="run-00") == {
        "processed": 0,
        "runs": 0,
        "batches": 0,
    }
    single_path = tmp_path / "single.jsonl"
    single_path.write_text(
        pyjson.dumps({"id": "sr-1", "step": 1, "sample_id": "s1"}) + "\n",
        encoding="utf-8",
    )
    assert episodes.import_episodes_jsonl(project, single_path, run_id="run-00") == {
        "processed": 1,
        "runs": 1,
        "batches": 1,
    }
    with pytest.raises(ValueError, match="max_buffered_episodes"):
        episodes.import_episodes_jsonl(project, single_path, max_buffered_episodes=0)
    with pytest.raises(ValueError, match="max_buffered_bytes"):
        episodes.import_episodes_jsonl(project, single_path, max_buffered_bytes=0)
    bad_path = tmp_path / "bad.jsonl"
    bad_path.write_text('{"step": 1, "sample_id": "s1"}\n', encoding="utf-8")
    with pytest.raises(ValueError, match="requires run_id"):
        episodes.import_episodes_jsonl(project, bad_path)


@pytest.mark.parametrize("prefix", ["scores", "reward_components"])
def test_nested_filter_preserves_literal_key_whitespace(runs, prefix):
    for i in (1, 2):
        episodes.record_episode(
            runs,
            "r1",
            step=i,
            sample_id=f"row-{i}",
            **{prefix: {"metric": 3 - i, "metric ": i}},
        )
    for suffix, expected in [("metric", 2), ("metric ", 1)]:
        page = episodes.list_episodes(
            runs,
            filters=[{"field": f"{prefix}.{suffix}", "op": "eq", "value": "1"}],
        )
        assert [row["step"] for row in page["items"]] == [expected]
    with pytest.raises(ValueError, match="Invalid filter field"):
        episodes.list_episodes(
            runs,
            filters=[{"field": f"{prefix}.", "op": "eq", "value": "1"}],
        )
    with pytest.raises(ValueError, match="Invalid episode sort key"):
        episodes.list_episodes(runs, sort_by=f"{prefix}.")
