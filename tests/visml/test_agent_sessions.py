"""Offline session continuity and exact-preview safety regressions."""

import asyncio
import json
import sys
from pathlib import Path

import pytest

from visml import research, tracking
from visml.agent_profiles import public_profiles, validate_profiles
from visml.agents import AgentManager, ensure_schema
from visml.notes import Conflict
from visml.storage import db


def profile(tmp_path, *flags):
    return {
        "argv": [sys.executable, str(Path(__file__).with_name("fake_acp.py")), *flags],
        "allowed_roots": [str(tmp_path)],
    }


async def run(manager, page, agent, key):
    snap = research.compile_context("test-project", page["id"], key, agent=agent)
    turn = await manager.start("test-project", page["thread_id"], snap["id"], key)
    await asyncio.wait_for(manager.tasks[turn["id"]], 15)
    events = research.events("test-project", page["thread_id"])
    current = [event for event in events if event["turn_id"] == turn["id"]]
    assert current[-1]["type"] == "turn.completed", current
    hashes = [
        event["payload"]["content"]["text"]
        for event in current
        if event["type"] == "acp.agent_message_chunk"
    ]
    started = next(
        event["payload"] for event in current if event["type"] == "session.started"
    )
    assert hashes == [started["prompt_hash"]]
    frozen_hashes = [snap["payload"]["prompt_hash"]]
    if snap["payload"]["render_version"] == 3:
        frozen_hashes.append(
            snap["payload"]["continuation_plan"]["fallback"]["prompt_hash"]
        )
    assert started["prompt_hash"] in frozen_hashes
    return snap, current


def test_switch_restore_exact_preview_and_native_failure(experiment, tmp_path):
    async def test():
        tracking.update_project("test-project", {"repo": str(tmp_path)})
        page = research.open_page("test-project", "train/loss", ["r1"])
        manager = AgentManager(
            {
                name: profile(tmp_path, "--load", "--prompt-hash")
                for name in ("one", "two")
            }
        )
        first, _ = await run(manager, page, "one", "first-message")
        second, _ = await run(manager, page, "two", "second-message")
        assert "first-message" in second["payload"]["prompt"]
        assert first["payload"]["prompt_hash"] in second["payload"]["prompt"]
        closed = research.update_page(
            "test-project", page["id"], page["revision"], status="closed"
        )
        research.update_page(
            "test-project", page["id"], closed["revision"], status="open"
        )
        await manager.close()
        # Provenance survives manager/process restart; restored page uses same thread.
        manager = AgentManager({"two": profile(tmp_path, "--load", "--prompt-hash")})
        third, events = await run(manager, page, "two", "third-message")
        assert third["payload"]["render_version"] == 3
        continuation = next(
            e["payload"] for e in events if e["type"] == "session.continuation"
        )
        assert continuation["provenance_matches"]
        assert continuation["native_advertised"]
        assert continuation["native_attempted"]
        assert continuation["reason"] == "native_load_failed"
        assert continuation["strategy"] == "fallback"
        assert (
            continuation["prompt_hash"]
            == third["payload"]["continuation_plan"]["fallback"]["prompt_hash"]
        )
        assert any(event["type"] == "session.load_failed" for event in events)
        assert "OLD REPLAY" not in json.dumps(events)
        assert continuation["history_kind"] == "frozen_transcript_excerpt_not_summary"
        assert manager.public_profiles()[0]["capabilities"]["load_session"]
        changed = profile(tmp_path, "--load", "--prompt-hash")
        changed["env"] = {"EXPLICIT_PROFILE_SOURCE": "changed"}
        await manager.close()
        manager = AgentManager({"two": changed})
        with pytest.raises(Conflict, match="configuration changed"):
            await run(manager, page, "two", "changed-source")
        with db("test-project") as conn:
            ensure_schema(conn)
            assert (
                conn.execute("SELECT count(*) FROM vis_agent_sessions").fetchone()[0]
                == 1
            )
        await manager.close()

    asyncio.run(test())


def test_readonly_fail_closed_and_explicit_mode(experiment, tmp_path):
    async def test():
        tracking.update_project("test-project", {"repo": str(tmp_path)})
        page = research.open_page("test-project", "train/loss", ["r1"])
        config = profile(tmp_path, "--plan", "--prompt-hash")
        manager = AgentManager({"test": config})
        snap = research.compile_context(
            "test-project", page["id"], "analyze", agent="test"
        )
        turn = await manager.start(
            "test-project", page["thread_id"], snap["id"], "fail"
        )
        await manager.tasks[turn["id"]]
        events = research.events("test-project", page["thread_id"])
        assert events[-1]["type"] == "turn.failed"
        assert not any(e["type"] == "acp.agent_message_chunk" for e in events)
        config["readonly_mode"] = (
            "plan"  # Only an administrator may assert this contract.
        )
        manager = AgentManager({"test": config})
        await run(manager, page, "test", "explicit-readonly-mode")
        await manager.close()

    asyncio.run(test())


def test_usage_is_raw_and_lifecycle_replay_not_transcript(experiment, tmp_path):
    async def test():
        tracking.update_project("test-project", {"repo": str(tmp_path)})
        page = research.open_page("test-project", "train/loss", ["r1"])
        manager = AgentManager(
            {
                "test": profile(
                    tmp_path, "--prompt-hash", "--usage", "--lifecycle-replay"
                )
            }
        )
        _, events = await run(manager, page, "test", "usage")
        usage = [e["payload"] for e in events if e["type"] == "acp.usage_update"]
        assert usage == [
            {
                "sessionUpdate": "usage_update",
                "used": 42,
                "size": 1000,
                "cost": {"amount": 0.125, "currency": "USD"},
            }
        ]
        assert "OLD REPLAY" not in json.dumps(events)
        await manager.close()

    asyncio.run(test())


def test_native_load_after_close_and_restart_is_exact_and_no_replay(
    experiment, tmp_path
):
    async def test():
        tracking.update_project("test-project", {"repo": str(tmp_path)})
        page = research.open_page("test-project", "train/loss", ["r1"])
        record = tmp_path / "wire.jsonl"
        config = profile(
            tmp_path, "--load-success", "--prompt-hash", "--record-file", str(record)
        )
        manager = AgentManager({"test": config})
        try:
            first, _ = await run(manager, page, "test", "first-unique-message")
            closed = research.update_page(
                "test-project", page["id"], page["revision"], status="closed"
            )
            research.update_page(
                "test-project", page["id"], closed["revision"], status="open"
            )
        finally:
            await manager.close()
        manager = AgentManager({"test": config})
        try:
            await manager.recover()
            second, events = await run(manager, page, "test", "second-unique-message")
            payload = second["payload"]
            assert payload["render_version"] == 3
            plan = payload["continuation_plan"]
            assert "first-unique-message" not in plan["native"]["prompt"]
            assert "first-unique-message" in plan["fallback"]["prompt"]
            assert first["payload"]["prompt_hash"] not in plan["native"]["prompt"]
            assert "OLD REPLAY" not in json.dumps(events)
            continuation = next(
                e["payload"] for e in events if e["type"] == "session.continuation"
            )
            assert continuation["strategy"] == "native_session"
            assert continuation["native_attempted"]
            assert continuation["prompt_hash"] == plan["native"]["prompt_hash"]
            user = next(e["payload"] for e in events if e["type"] == "user.message")
            assert user["prompt_hashes"] == {
                key: plan[key]["prompt_hash"] for key in ("native", "fallback")
            }
            wire = [json.loads(line) for line in record.read_text().splitlines()]
            loads = [m for m in wire if m["method"] == "session/load"]
            assert len(loads) == 1
            assert loads[0]["params"] == {
                "sessionId": plan["candidate"]["session_id"],
                "cwd": str(tmp_path.resolve()),
                "mcpServers": [],
            }
            assert sum(m["method"] == "session/new" for m in wire) == 1
            prompts = [
                m["params"]["prompt"][0]["text"]
                for m in wire
                if m["method"] == "session/prompt"
            ]
            assert prompts == [first["payload"]["prompt"], plan["native"]["prompt"]]
        finally:
            await manager.close()

    asyncio.run(test())


@pytest.mark.parametrize(
    "flag", ["--load-no-modes", "--load-plan-only", "--load-mode-failure"]
)
def test_native_readonly_failure_uses_only_frozen_safe_fallback(
    experiment, tmp_path, flag
):
    async def test():
        tracking.update_project("test-project", {"repo": str(tmp_path)})
        page = research.open_page("test-project", "train/loss", ["r1"])
        record = tmp_path / "wire.jsonl"
        manager = AgentManager(
            {
                "test": profile(
                    tmp_path,
                    "--load-success",
                    "--prompt-hash",
                    flag,
                    "--record-file",
                    str(record),
                )
            }
        )
        try:
            await run(manager, page, "test", "first")
            snap, events = await run(manager, page, "test", "second")
            assert snap["payload"]["render_version"] == 3
            assert any(e["type"] == "session.load_failed" for e in events)
            assert "OLD REPLAY" not in json.dumps(events)
            continuation = next(
                e["payload"] for e in events if e["type"] == "session.continuation"
            )
            assert continuation["strategy"] == "fallback"
            assert (
                continuation["prompt_hash"]
                == snap["payload"]["continuation_plan"]["fallback"]["prompt_hash"]
            )
            methods = [
                json.loads(line)["method"] for line in record.read_text().splitlines()
            ]
            # No prompt to the unsafe loaded session before creating/confirming a new one.
            assert (
                methods[-5:]
                == [
                    "initialize",
                    "session/load",
                    "session/new",
                    "session/set_mode",
                    "session/prompt",
                ]
                if flag != "--load-mode-failure"
                else methods[-6:]
                == [
                    "initialize",
                    "session/load",
                    "session/set_mode",
                    "session/new",
                    "session/set_mode",
                    "session/prompt",
                ]
            )
        finally:
            await manager.close()

    asyncio.run(test())


def test_v3_advertisement_removed_uses_frozen_fallback(experiment, tmp_path):
    async def test():
        tracking.update_project("test-project", {"repo": str(tmp_path)})
        page = research.open_page("test-project", "train/loss", ["r1"])
        manager = AgentManager({"test": profile(tmp_path, "--prompt-hash")})
        try:
            await run(manager, page, "test", "first")
            # An adapter can stop advertising load without changing its admin profile.
            with db("test-project") as conn:
                conn.execute("UPDATE vis_agent_sessions SET load_supported=1")
            snap, events = await run(manager, page, "test", "second")
            assert snap["payload"]["render_version"] == 3
            continuation = next(
                e["payload"] for e in events if e["type"] == "session.continuation"
            )
            assert continuation["strategy"] == "fallback"
            assert not continuation["native_attempted"]
            assert continuation["reason"] == "native_not_advertised"
            assert (
                continuation["prompt_hash"]
                == snap["payload"]["continuation_plan"]["fallback"]["prompt_hash"]
            )
        finally:
            await manager.close()

    asyncio.run(test())


def test_stale_v3_receipt_is_rejected_before_start(experiment, tmp_path):
    async def test():
        tracking.update_project("test-project", {"repo": str(tmp_path)})
        page = research.open_page("test-project", "train/loss", ["r1"])
        manager = AgentManager(
            {"test": profile(tmp_path, "--load-success", "--prompt-hash")}
        )
        try:
            await run(manager, page, "test", "first")
            stale = research.compile_context(
                "test-project", page["id"], "stale", agent="test"
            )
            await run(manager, page, "test", "second")
            with pytest.raises(Conflict, match="receipt changed"):
                await manager.start(
                    "test-project", page["thread_id"], stale["id"], "stale"
                )
        finally:
            await manager.close()

    asyncio.run(test())


@pytest.mark.parametrize("branch", ["native", "fallback"])
def test_v3_validates_both_frozen_hashes_before_start(
    experiment, tmp_path, monkeypatch, branch
):
    async def test():
        tracking.update_project("test-project", {"repo": str(tmp_path)})
        page = research.open_page("test-project", "train/loss", ["r1"])
        manager = AgentManager(
            {"test": profile(tmp_path, "--load-success", "--prompt-hash")}
        )
        try:
            await run(manager, page, "test", "first")
            snap = research.compile_context(
                "test-project", page["id"], "second", agent="test"
            )
            assert snap["payload"]["render_version"] == 3
            damaged = json.loads(json.dumps(snap))
            damaged["payload"]["continuation_plan"][branch]["prompt"] += (
                "unpreviewed text"
            )
            monkeypatch.setattr(research, "snapshot", lambda *args: damaged)
            with pytest.raises(Conflict, match="hash mismatch"):
                await manager.start(
                    "test-project", page["thread_id"], snap["id"], "second"
                )
            with db("test-project") as conn:
                assert conn.execute("SELECT count(*) FROM vis_turns").fetchone()[0] == 1
        finally:
            await manager.close()

    asyncio.run(test())


def test_legacy_v2_never_loads_or_adds_unpreviewed_history(experiment, tmp_path):
    async def test():
        tracking.update_project("test-project", {"repo": str(tmp_path)})
        page = research.open_page("test-project", "train/loss", ["r1"])
        record = tmp_path / "wire.jsonl"
        manager = AgentManager(
            {
                "test": profile(
                    tmp_path,
                    "--load-success",
                    "--prompt-hash",
                    "--record-file",
                    str(record),
                )
            }
        )
        try:
            legacy = research.compile_context(
                "test-project", page["id"], "frozen-before-first-turn", agent="test"
            )
            await run(manager, page, "test", "first")
            turn = await manager.start(
                "test-project", page["thread_id"], legacy["id"], "legacy"
            )
            await asyncio.wait_for(manager.tasks[turn["id"]], 15)
            wire = [json.loads(line) for line in record.read_text().splitlines()]
            assert not any(m["method"] == "session/load" for m in wire)
            assert sum(m["method"] == "session/new" for m in wire) == 2
            assert [
                m["params"]["prompt"][0]["text"]
                for m in wire
                if m["method"] == "session/prompt"
            ][-1] == legacy["payload"]["prompt"]
        finally:
            await manager.close()

    asyncio.run(test())


def test_strict_profiles_and_secret_free_public_view(tmp_path):
    config = profile(tmp_path)
    config["env"] = {"OPENAI_API_KEY": "secret-value"}
    manager = AgentManager({"test": config})
    config["argv"].append("mutated")
    assert "mutated" not in manager.profiles["test"]["argv"]
    public = manager.public_profiles()
    assert public[0]["available"]
    assert "secret-value" not in json.dumps(public)
    assert "argv" not in json.dumps(public)
    for invalid in (
        {"unknown": True},
        {"enabled": "yes"},
        {"env": {"VISML_TOKEN": "x"}},
        {"argv": "shell command"},
        {"allowed_roots": []},
        {"readonly_mode": ""},
    ):
        with pytest.raises(ValueError):
            validate_profiles({"test": {**profile(tmp_path), **invalid}})
    disabled = public_profiles({"test": {**profile(tmp_path), "enabled": False}})
    assert not disabled[0]["available"]


def test_concurrency_and_close_reap_all_turns(experiment, tmp_path):
    async def test():
        tracking.update_project("test-project", {"repo": str(tmp_path)})
        manager = AgentManager({"test": profile(tmp_path, "--slow")}, max_active=1)
        try:
            for metric in ("train/loss", "eval/avg@1"):
                page = research.open_page("test-project", metric, ["r1"])
                snap = research.compile_context(
                    "test-project", page["id"], "wait", agent="test"
                )
                await manager.start(
                    "test-project", page["thread_id"], snap["id"], "wait"
                )
            for _ in range(100):
                if manager.connections:
                    break
                await asyncio.sleep(0.02)
            assert len(manager.connections) == 1
            with db("test-project") as conn:
                assert (
                    conn.execute(
                        "SELECT count(*) FROM vis_turns WHERE status='queued'"
                    ).fetchone()[0]
                    == 1
                )
        finally:
            await asyncio.wait_for(manager.close(), 15)
        assert not manager.connections
        assert not manager.api_tokens
        assert not manager.waiters
        with db("test-project") as conn:
            assert [row[0] for row in conn.execute("SELECT status FROM vis_turns")] == [
                "cancelled",
                "cancelled",
            ]

    asyncio.run(test())


def test_immediate_close_finalizes_queued_turn(experiment, tmp_path):
    async def test():
        tracking.update_project("test-project", {"repo": str(tmp_path)})
        manager = AgentManager({"test": profile(tmp_path, "--slow")})
        page = research.open_page("test-project", "train/loss", ["r1"])
        snap = research.compile_context(
            "test-project", page["id"], "wait", agent="test"
        )
        turn = await manager.start(
            "test-project", page["thread_id"], snap["id"], "wait"
        )
        await manager.close()
        with db("test-project") as conn:
            assert (
                conn.execute(
                    "SELECT status FROM vis_turns WHERE id=?", (turn["id"],)
                ).fetchone()[0]
                == "cancelled"
            )

    asyncio.run(test())
