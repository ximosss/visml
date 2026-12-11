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
