import subprocess

import pytest

from visml import context_index, episodes, metric_chain, research, tracking, transcripts
from visml.address import resolve
from visml.storage import db, emit


def test_search_and_freeze_episode_and_extractive_conversation_summary(experiment):
    episode = episodes.record_episode(
        "test-project", "r1", step=4, sample_id="question-42", reward=0.7
    )
    found = context_index.search("test-project", "question-42", kinds=["episode"])
    assert found["items"][0]["address"].endswith(episode["id"])
    page = research.open_page("test-project", "train/loss", ["r1"])
    with db("test-project") as conn:
        emit(
            conn,
            page["thread_id"],
            "user.message",
            {"text": "Why did loss drop?"},
            "old-turn",
        )
        for text in ("The observed loss fell.\n\n", "This does not prove causality."):
            emit(
                conn,
                page["thread_id"],
                "acp.agent_message_chunk",
                {"content": {"type": "text", "text": text}},
                "old-turn",
            )
    result = transcripts.summary("test-project", page["thread_id"])
    assert result["summary_kind"] == "deterministic_extractive_not_model_generated"
    assert "does not prove" in result["answer_excerpts"][0]["text"]
    thread_address = f"vis://test-project/thread/{page['thread_id']}"
    assert resolve(thread_address)["data"] == result
    assert context_index.search("test-project", "train/loss", kinds=["thread"])["items"]
    snap = research.compile_context(
        "test-project",
        page["id"],
        "Use past discussion",
        references=[thread_address, found["items"][0]["address"]],
    )
    assert [ref["kind"] for ref in snap["payload"]["references"]] == [
        "thread",
        "episode",
    ]
    with pytest.raises(FileNotFoundError):
        transcripts.summary("test-project", "missing")


def test_structured_chain_reaches_historical_code_metric_and_episode(
    experiment, tmp_path
):
    def git(*args):
        return subprocess.check_output(
            ["git", "-C", str(tmp_path), *args], text=True
        ).strip()

    git("init", "-q")
    (tmp_path / "loss.py").write_text("loss = sum(values)\n")
    git("add", "loss.py")
    git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@localhost",
        "commit",
        "-qm",
        "metric",
    )
    tracking.update_project("test-project", {"repo": str(tmp_path)})
    graph = {
        "nodes": [
            {"id": "code", "label": "Definition", "kind": "code", "citation_index": 0},
            {
                "id": "metric",
                "label": "Loss",
                "kind": "metric",
                "metric_key": "train/loss",
            },
            {"id": "episode", "label": "Rollout", "kind": "episodes"},
        ],
        "edges": [
            {"from": "code", "to": "metric"},
            {"from": "metric", "to": "episode"},
        ],
    }
    card = research.card_propose(
        "test-project",
        {
            "metric_key": "train/loss",
            "commit": git("rev-parse", "HEAD"),
            "sections": {
                "definition": "Loss",
                "code": "loss.py",
                "chain": "definition to observation",
                "reading": "Lower is not causality",
            },
            "citations": [{"file": "loss.py", "start_line": 1, "end_line": 1}],
            "chain": graph,
        },
    )
    episode = episodes.record_episode("test-project", "r1", step=4, sample_id="q")
    result = metric_chain.resolve_chain("test-project", card["id"], "r1", step=4)
    assert all(node["status"] == "resolved" for node in result["nodes"])
    assert result["nodes"][1]["data"]["series"][0]["points"][0]["y"] == 0.2
    leaf = result["nodes"][2]["data"]["items"][0]
    assert resolve(leaf["address"])["data"]["id"] == episode["id"]
    graph["edges"].append({"from": "episode", "to": "code"})
    with pytest.raises(ValueError, match="acyclic"):
        metric_chain.validate(graph, 1)
