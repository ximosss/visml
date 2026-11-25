import asyncio
import sys
from pathlib import Path

import pytest

from visml import research, tracking
from visml.agents import AgentManager
from visml.notes import Conflict
from visml.storage import db


def scenario(experiment, tmp_path, *flags, permission_timeout=0.1):
    tracking.update_project("test-project", {"repo": str(tmp_path)})
    page = research.open_page("test-project", "train/loss", ["r1"])
    snap = research.compile_context("test-project", page["id"], "Analyze", agent="test")
    profiles = {
        "test": {
            "argv": [
                sys.executable,
                str(Path(__file__).with_name("fake_acp.py")),
                *flags,
            ],
            "allowed_roots": [str(tmp_path)],
        }
    }
    return (
        AgentManager(profiles, permission_timeout=permission_timeout, turn_timeout=10),
        page,
        snap,
    )


async def wait_done(manager, identity):
    task = manager.tasks.get(identity)
    if task:
        await asyncio.wait_for(task, 15)


def test_real_stdio_event_persistence(experiment, tmp_path):
    async def test():
        manager, page, snap = scenario(experiment, tmp_path)
        assert not manager.tasks
        turn = await manager.start(
            "test-project", page["thread_id"], snap["id"], "request1"
        )
        await wait_done(manager, turn["id"])
        events = research.events("test-project", page["thread_id"])
        assert any(
            e["type"] == "acp.agent_message_chunk"
            and e["payload"]["content"]["text"] == "Evidence received."
            for e in events
        ), events
        assert events[-1]["type"] == "turn.completed"
        again = await manager.start(
            "test-project", page["thread_id"], snap["id"], "request1"
        )
        assert again["id"] == turn["id"]
        await manager.close()

    asyncio.run(test())


def test_permission_timeout_denies(experiment, tmp_path):
    async def test():
        manager, page, snap = scenario(experiment, tmp_path, "--permission")
        turn = await manager.start(
            "test-project", page["thread_id"], snap["id"], "permission"
        )
        await wait_done(manager, turn["id"])
        events = research.events("test-project", page["thread_id"])
        resolved = [e for e in events if e["type"] == "permission.resolved"]
        assert resolved and not resolved[0]["payload"]["allowed"], events
        await manager.close()

    asyncio.run(test())


def test_cancellation_keeps_events(experiment, tmp_path):
    async def test():
        manager, page, snap = scenario(experiment, tmp_path, "--slow")
        turn = await manager.start(
            "test-project", page["thread_id"], snap["id"], "cancel"
        )
        for _ in range(100):
            if manager.connections:
                break
            await asyncio.sleep(0.02)
        await manager.cancel("test-project", turn["id"])
        assert (
            research.events("test-project", page["thread_id"])[-1]["type"]
            == "turn.cancelled"
        )
        assert not manager.connections

    asyncio.run(test())


def test_restart_marks_interrupted(experiment, tmp_path):
    async def test():
        manager, page, snap = scenario(experiment, tmp_path)
        with db("test-project") as conn:
            conn.execute(
                "INSERT INTO vis_turns VALUES('abandoned',?,?,?,'running','test',1,NULL)",
                (page["thread_id"], "abandoned", snap["id"]),
            )
        await manager.recover()
        assert (
            research.events("test-project", page["thread_id"])[-1]["type"]
            == "turn.interrupted"
        )

    asyncio.run(test())


def test_changed_page_cannot_reuse_preview(experiment, tmp_path):
    async def test():
        manager, page, snap = scenario(experiment, tmp_path)
        research.update_page(
            "test-project", page["id"], page["revision"], view={"selection": [3, 8]}
        )
        with pytest.raises(Conflict):
            await manager.start("test-project", page["thread_id"], snap["id"], "stale")

    asyncio.run(test())
