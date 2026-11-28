"""Close/admission ordering regressions; no agent process is launched."""

import asyncio
from contextlib import contextmanager

import pytest
from starlette.testclient import TestClient

from visml import agents, maintenance, research, tracking
from visml.agents import AgentManager
from visml.app import create_app
from visml.notes import Conflict
from visml.storage import db

PROJECT = "test-project"


def setup_context(tmp_path, scope="metric"):
    tracking.update_project(PROJECT, {"repo": str(tmp_path)})
    if scope == "maintenance":
        page = maintenance.create_session(PROJECT)
        snap = maintenance.compile_context(PROJECT, page["id"], "Review", agent="test")
    else:
        page = research.open_page(PROJECT, "train/loss", ["r1"])
        snap = research.compile_context(PROJECT, page["id"], "Review", agent="test")
    manager = AgentManager(
        {"test": {"argv": ["unused-agent"], "allowed_roots": [str(tmp_path)]}}
    )
    return manager, page, snap


@pytest.mark.parametrize("stale", [True, False])
def test_close_cas_precedes_cancellation(experiment, tmp_path, monkeypatch, stale):
    _, page, snap = setup_context(tmp_path)
    calls = []

    async def cancel(self, project, identity):
        # A successful close must already be visible, and cancellation must be
        # free to acquire its own SQLite write lock (no transaction across await).
        assert research.get_page(project, page["id"])["status"] == "closed"
        with db(project) as conn:
            conn.execute("PRAGMA busy_timeout=100")
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                "UPDATE vis_turns SET status='cancelled' WHERE id=?", (identity,)
            )
        calls.append(identity)
        return {"id": identity, "status": "cancelled"}

    monkeypatch.setattr(AgentManager, "cancel", cancel)
    with TestClient(
        create_app(token="secret", lock=False, allowed_hosts=["testserver"])
    ) as client:
        # Insert after startup recovery; this is an already-admitted newer turn.
        newer = research.update_page(PROJECT, page["id"], page["revision"], position=1)
        with db(PROJECT) as conn:
            conn.execute(
                "INSERT INTO vis_turns VALUES('active',?,?,?,'queued','test',1,NULL)",
                (page["thread_id"], "newer-turn", snap["id"]),
            )
        events_before = research.events(PROJECT, page["thread_id"])
        response = client.patch(
            f"/api/vis/v1/projects/{PROJECT}/pages/{page['id']}",
            headers={"Authorization": "Bearer secret"},
            json={
                "expected_revision": page["revision"] if stale else newer["revision"],
                "status": "closed",
            },
        )
        assert response.status_code == (409 if stale else 200), response.text
        assert calls == ([] if stale else ["active"])
        with db(PROJECT) as conn:
            status = conn.execute(
                "SELECT status FROM vis_turns WHERE id='active'"
            ).fetchone()[0]
        assert status == ("queued" if stale else "cancelled")
        if stale:
            assert research.get_page(PROJECT, page["id"]) == newer
            assert research.events(PROJECT, page["thread_id"]) == events_before
        else:
            assert response.json()["status"] == "closed"
            assert response.json()["revision"] == newer["revision"] + 1


@pytest.mark.parametrize("scope", ["metric", "maintenance"])
@pytest.mark.parametrize("change", ["close", "status", "revision", "thread"])
def test_admission_rechecks_inside_transaction(
    experiment, tmp_path, monkeypatch, scope, change
):
    manager, page, snap = setup_context(tmp_path, scope)
    table = "vis_maintenance_sessions" if scope == "maintenance" else "vis_pages"

    @contextmanager
    def raced_db(project):
        # AgentManager has read the open page, but has not acquired its admission
        # write lock. Deterministically commit the competing update in this gap.
        if change == "close":
            if scope == "maintenance":
                maintenance.update_session(
                    project, page["id"], page["revision"], "closed"
                )
            else:
                research.update_page(
                    project, page["id"], page["revision"], status="closed"
                )
        else:
            assignment = {
                "status": "status='closed'",
                "revision": "revision=revision+1",
                "thread": "thread_id='another-thread'",
            }[change]
            with db(project) as conn:
                if change == "thread":
                    conn.execute(
                        "INSERT INTO vis_threads VALUES('another-thread','test',1)"
                    )
                conn.execute(
                    f"UPDATE {table} SET {assignment} WHERE id=?", (page["id"],)
                )
        with db(project) as conn:
            yield conn

    monkeypatch.setattr(agents, "db", raced_db)

    async def run():
        error = ValueError if change == "thread" else Conflict
        with pytest.raises(error, match="another thread|Page changed"):
            await manager.start(PROJECT, page["thread_id"], snap["id"], "raced")
        assert not manager.tasks

    asyncio.run(run())
    with db(PROJECT) as conn:
        assert conn.execute("SELECT COUNT(*) FROM vis_turns").fetchone()[0] == 0
    assert research.events(PROJECT, page["thread_id"]) == []


@pytest.mark.parametrize("scope", ["metric", "maintenance"])
def test_admission_preserves_idempotency(experiment, tmp_path, monkeypatch, scope):
    manager, page, snap = setup_context(tmp_path, scope)
    calls = []

    async def no_agent(*args):
        calls.append(args)

    monkeypatch.setattr(manager, "_run", no_agent)

    async def run():
        try:
            first = await manager.start(
                PROJECT, page["thread_id"], snap["id"], "same-key"
            )
            again = await manager.start(
                PROJECT, page["thread_id"], snap["id"], "same-key"
            )
            assert again["id"] == first["id"]
            assert again["status"] == "queued"
            # A second key still cannot admit another active turn.
            with pytest.raises(Conflict, match="already active"):
                await manager.start(PROJECT, page["thread_id"], snap["id"], "other-key")
            if scope == "maintenance":
                other = maintenance.compile_context(
                    PROJECT, page["id"], "Different", agent="test"
                )
            else:
                other = research.compile_context(
                    PROJECT, page["id"], "Different", agent="test"
                )
            with pytest.raises(Conflict, match="different context"):
                await manager.start(PROJECT, page["thread_id"], other["id"], "same-key")
            await asyncio.sleep(0)
            assert len(calls) == 1
        finally:
            await manager.close()

    asyncio.run(run())
