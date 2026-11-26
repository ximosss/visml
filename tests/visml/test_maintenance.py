import asyncio
import hashlib
import sys
from pathlib import Path

import pytest

from visml import maintenance, notes, research, tracking
from visml.agents import AgentManager


def test_project_session_freezes_input_and_persists(experiment, tmp_path):
    tracking.update_project("test-project", {"repo": str(tmp_path)})
    session = maintenance.create_session("test-project", title="Summarize experiments")
    snap = maintenance.compile_context("test-project", session["id"], "Review progress")
    payload = snap["payload"]
    assert payload["scope"] == "maintenance"
    assert (
        hashlib.sha256(payload["prompt"].encode()).hexdigest() == payload["prompt_hash"]
    )
    assert any(block["kind"] == "runs" for block in payload["blocks"])
    tracking.update_project("test-project", {"target": 0.9})
    assert research.snapshot("test-project", snap["id"])["payload"] == payload
    assert maintenance.sessions("test-project")[0]["id"] == session["id"]


def test_idea_scope_is_real_note_and_status_is_cas(experiment):
    idea = notes.create_card("test-project", "Hypothesis")
    session = maintenance.create_session("test-project", idea_path=idea["path"])
    snap = maintenance.compile_context(
        "test-project", session["id"], "Summarize this idea"
    )
    block = next(
        block for block in snap["payload"]["blocks"] if block["kind"] == "idea"
    )
    assert block["content"]["hash"] == idea["hash"]
    maintenance.update_session("test-project", session["id"], 1, "closed")
    with pytest.raises(notes.Conflict):
        maintenance.update_session("test-project", session["id"], 1, "open")
    with pytest.raises(notes.Conflict, match="closed"):
        maintenance.compile_context("test-project", session["id"], "not allowed")
    tracking.create_project("another")
    with pytest.raises(ValueError, match="belong"):
        maintenance.create_session("another", idea_path=idea["path"])


def test_workspace_real_stdio_turn_and_no_apply_grant(experiment, tmp_path):
    async def run():
        tracking.update_project("test-project", {"repo": str(tmp_path)})
        session = maintenance.create_session("test-project")
        snap = maintenance.compile_context(
            "test-project", session["id"], "Summarize", agent="test"
        )
        manager = AgentManager(
            {
                "test": {
                    "argv": [
                        sys.executable,
                        str(Path(__file__).with_name("fake_acp.py")),
                    ],
                    "allowed_roots": [str(tmp_path)],
                }
            },
            turn_timeout=10,
        )
        try:
            assert not manager.tasks
            turn = await manager.start(
                "test-project", session["thread_id"], snap["id"], "first"
            )
            task = manager.tasks.get(turn["id"])
            if task:
                await asyncio.wait_for(task, 15)
            events = research.events("test-project", session["thread_id"])
            assert events[-1]["type"] == "turn.completed"
            assert any(e["type"] == "acp.agent_message_chunk" for e in events)
            maintenance.update_session("test-project", session["id"], 1, "closed")
            with pytest.raises(notes.Conflict):
                await manager.start(
                    "test-project", session["thread_id"], snap["id"], "second"
                )
        finally:
            await manager.close()

    asyncio.run(run())


def test_workspace_changes_are_frozen_and_reported(experiment):
    from visml.storage import db, emit

    session = maintenance.create_session("test-project")
    first = maintenance.compile_context("test-project", session["id"], "Review")
    with db("test-project") as conn:
        emit(
            conn,
            session["thread_id"],
            "user.message",
            {
                "text": "Review",
                "snapshot_id": first["id"],
            },
        )
    tracking.update_project("test-project", {"target": 0.9})
    second = maintenance.compile_context("test-project", session["id"], "Again")
    assert "brief" in second["payload"]["changes"]
    assert any(block["kind"] == "changes" for block in second["payload"]["blocks"])
    assert research.snapshot("test-project", first["id"])["payload"]["changes"] == {}


def test_missing_reference_is_not_silently_omitted(experiment):
    session = maintenance.create_session("test-project")
    with pytest.raises(FileNotFoundError):
        maintenance.compile_context(
            "test-project",
            session["id"],
            "Review",
            references=["vis://test-project/note/missing.md"],
        )
    with pytest.raises(FileNotFoundError):
        maintenance.create_session("missing")
    with pytest.raises(ValueError):
        maintenance.create_session("test-project", title=" ")
