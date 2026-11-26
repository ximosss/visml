"""Bounded offline lifecycle stress, not a long-running cloud/OS failure audit."""

import asyncio
import sys
from pathlib import Path

from visml import maintenance, research, tracking
from visml.agents import AgentManager
from visml.storage import db


def _profiles(root, *flags):
    return {
        "test": {
            "argv": [
                sys.executable,
                str(Path(__file__).with_name("fake_acp.py")),
                *flags,
            ],
            "allowed_roots": [str(root)],
        }
    }


def test_repeated_turns_preserve_exact_preview_and_release_processes(
    experiment, tmp_path
):
    async def run():
        tracking.update_project("test-project", {"repo": str(tmp_path)})
        session = maintenance.create_session("test-project")
        manager = AgentManager(
            _profiles(tmp_path, "--prompt-hash"), max_active=2, turn_timeout=10
        )
        try:
            for i in range(12):
                snap = maintenance.compile_context(
                    "test-project", session["id"], f"Round {i}", agent="test"
                )
                turn = await manager.start(
                    "test-project", session["thread_id"], snap["id"], f"round-{i}"
                )
                task = manager.tasks.get(turn["id"])
                if task:
                    await asyncio.wait_for(task, 15)
                events = [
                    event
                    for event in research.events(
                        "test-project", session["thread_id"], limit=1000
                    )
                    if event["turn_id"] == turn["id"]
                ]
                text = "".join(
                    event["payload"].get("content", {}).get("text", "")
                    for event in events
                    if event["type"] == "acp.agent_message_chunk"
                )
                assert text == snap["payload"]["prompt_hash"]
                assert events[-1]["type"] == "turn.completed"
                assert (
                    not manager.connections
                    and not manager.api_tokens
                    and not manager.waiters
                )
            events = research.events("test-project", session["thread_id"], limit=1000)
            assert [event["seq"] for event in events] == list(range(1, len(events) + 1))
        finally:
            await manager.close()
        assert not manager.tasks

    asyncio.run(run())


def test_shutdown_cancels_queued_and_active_turns_then_restart_is_clean(
    experiment, tmp_path
):
    async def run():
        tracking.update_project("test-project", {"repo": str(tmp_path)})
        manager = AgentManager(
            _profiles(tmp_path, "--slow"), max_active=1, turn_timeout=20
        )
        turns = []
        for i in range(8):
            session = maintenance.create_session("test-project", title=f"Stress {i}")
            snap = maintenance.compile_context(
                "test-project", session["id"], "Wait", agent="test"
            )
            turns.append(
                await manager.start(
                    "test-project", session["thread_id"], snap["id"], f"request-{i}"
                )
            )
        for _ in range(100):
            if manager.connections:
                break
            await asyncio.sleep(0.01)
        assert len(manager.connections) == 1
        await asyncio.wait_for(manager.close(), 15)
        assert (
            not manager.tasks
            and not manager.connections
            and not manager.waiters
            and not manager.api_tokens
        )
        with db("test-project") as conn:
            statuses = dict(conn.execute("SELECT id,status FROM vis_turns"))
        assert all(statuses[turn["id"]] == "cancelled" for turn in turns)
        recovered = AgentManager()
        await recovered.recover()
        await recovered.close()
        for turn in turns:
            events = research.events("test-project", turn["thread_id"], limit=1000)
            assert events[-1]["type"] == "turn.cancelled"

    asyncio.run(run())
