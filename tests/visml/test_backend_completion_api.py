import json

import pytest
from starlette.testclient import TestClient

import trackio
from trackio.sqlite_storage import SQLiteStorage
from visml import log_episode, notes, research, tracking
from visml.app import create_app
from visml.storage import db


@pytest.fixture
def client():
    with TestClient(
        create_app(token="secret", lock=False, allowed_hosts=["testserver"])
    ) as api:
        api.headers["Authorization"] = "Bearer secret"
        yield api


def test_idea_and_maintenance_http(experiment, client):
    group = tracking.groups("test-project")[0]
    response = client.post(
        "/api/vis/v1/projects/test-project/ideas",
        json={
            "title": "Test hypothesis",
            "groups": [f"vis://test-project/group/{group['id']}"],
            "target_steps": 100,
        },
    )
    assert response.status_code == 200, response.text
    card = response.json()
    board = client.get("/api/vis/v1/projects/test-project/ideas").json()
    assert board["cards"][0]["progress"]["fraction"] == 0.49
    proposal = client.post(
        "/api/vis/v1/projects/test-project/ideas/proposals",
        json={
            "path": card["path"],
            "base_hash": card["hash"],
            "patch": {"status": "doing", "conclusion": "Needs more evidence"},
        },
    )
    assert proposal.status_code == 200, proposal.text
    assert notes.read_note(card["path"])["hash"] == card["hash"]
    assert len(client.get("/api/vis/v1/projects/test-project/note-changes").json()) == 1
    applied = client.post(f"/api/vis/v1/note-changes/{proposal.json()['id']}/apply")
    assert applied.status_code == 200, applied.text
    assert notes.read_note(card["path"])["frontmatter"]["status"] == "doing"
    session = client.post(
        "/api/vis/v1/projects/test-project/maintenance",
        json={"idea_path": card["path"]},
    )
    assert session.status_code == 200, session.text
    preview = client.post(
        "/api/vis/v1/projects/test-project/maintenance/contexts/compile",
        json={
            "session_id": session.json()["id"],
            "message": "Review this experiment",
        },
    )
    assert preview.status_code == 200, preview.text
    assert preview.json()["payload"]["scope"] == "maintenance"


def test_episode_http_address_idempotency_and_deletion(experiment, client):
    prefix = "/api/vis/v1/projects/test-project"
    body = {
        "step": 49,
        "sample_id": "question-1",
        "reward": 0.7,
        "tokens": ["SELECT", " 1"],
        "streams": {"advantage": [0.2, -0.1]},
    }
    response = client.post(prefix + "/runs/r1/episodes", json=body)
    assert response.status_code == 200, response.text
    episode = response.json()
    assert client.post(prefix + "/runs/r1/episodes", json=body).json() == episode
    assert (
        client.post(
            prefix + "/runs/r1/episodes", json={**body, "reward": 0.8}
        ).status_code
        == 409
    )
    assert (
        client.post(
            prefix + "/runs/r1/episodes", json={**body, "reward": True}
        ).status_code
        == 422
    )
    query = client.post(prefix + "/episodes/query", json={"sample_id": "question-1"})
    assert query.json()["total"] == 1
    resolved = client.post(
        "/api/vis/v1/resolve",
        json={"address": f"vis://test-project/run/r1/episode/{episode['id']}"},
    )
    assert resolved.json()["data"]["streams"] == body["streams"]
    SQLiteStorage.delete_run("test-project", "first", run_id="r1")
    assert client.get(prefix + "/episodes/" + episode["id"]).status_code == 404


def test_sdk_episode_disabled_failure_and_current_run():
    disabled = trackio.init(project="off", mode="disabled")
    assert log_episode(run=disabled, step=0, sample_id="a", strict=True) is None
    run = trackio.init(
        project="sdk-episodes", id="native", auto_log_cpu=False, auto_log_gpu=False
    )
    try:
        episode = log_episode(run=run, step=0, sample_id="a", strict=True)
        assert episode["run_id"] == "native"
        before = run.write_failures
        assert (
            log_episode(run=run, step=0, sample_id="bad", reward=float("nan")) is None
        )
        assert run.write_failures == before + 1
        with pytest.raises(ValueError):
            log_episode(
                run=run, step=0, sample_id="bad", reward=float("nan"), strict=True
            )
    finally:
        run.finish()
    with pytest.raises(ValueError, match="finishing"):
        log_episode(run=run, step=1, sample_id="after", strict=True)


def test_default_context_links_only_relevant_notes_and_ideas(experiment):
    group = tracking.groups("test-project")[0]
    from visml.ideas import create_card

    create_card(
        "test-project", "Linked", groups=[f"vis://test-project/group/{group['id']}"]
    )
    notes.write_note(
        "relevant.md", "[loss](vis://test-project/metric/train/loss)", None
    )
    notes.write_note("unrelated.md", "Nothing about this metric", None)
    page = research.open_page("test-project", "train/loss", ["r1"])
    snap = research.compile_context("test-project", page["id"], "Review")
    blocks = {block["kind"]: block["content"] for block in snap["payload"]["blocks"]}
    assert [note["path"] for note in blocks["notes"]] == ["relevant.md"]
    assert blocks["ideas"][0]["frontmatter"]["title"] == "Linked"
    analysis = research.analysis_propose(
        "test-project",
        {
            "page_id": page["id"],
            "snapshot_id": snap["id"],
            "conclusion": "Observed",
            "evidence": [
                {
                    "run_id": "r1",
                    "metric_key": "train/loss",
                    "statistic": "mean",
                    "value": snap["payload"]["data"]["series"][0]["statistics"]["mean"],
                }
            ],
            "uncertainty": "Not causal",
            "next": "Repeat",
        },
    )
    with db("test-project") as conn:
        conn.execute(
            "INSERT INTO metrics(run_id,run_name,step,timestamp,metrics) VALUES(?,?,?,?,?)",
            (
                "r1",
                "first",
                50,
                "2026-11-26T00:00:00",
                json.dumps({"train/loss": 0.01}),
            ),
        )
    status = research.analysis_status("test-project", analysis["id"])
    assert status["stale"] and status["data_changes"]["r1"]["added_steps"] == 1
    assert status["data_changes"]["r1"]["added_rows"] == 1


def test_project_recent_open_does_not_change_analysis_metadata(experiment, client):
    tracking.create_project("another")
    before = tracking.project_info("test-project")
    assert client.post("/api/vis/v1/projects/test-project/open").status_code == 200
    assert tracking.projects()[0]["id"] == "test-project"
    assert tracking.project_info("test-project") == before
