import pytest
from starlette.testclient import TestClient

import trackio
from trackio.sqlite_storage import SQLiteStorage
from visml import log_episode, notes, tracking
from visml.app import create_app


@pytest.fixture
def client():
    with TestClient(
        create_app(token="secret", lock=False, allowed_hosts=["testserver"])
    ) as api:
        api.headers["Authorization"] = "Bearer secret"
        yield api


def test_idea_direct_update_http(experiment, client):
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
    patched = client.patch(
        "/api/vis/v1/ideas/properties",
        json={
            "path": card["path"],
            "patch": {"status": "doing", "conclusion": "Needs more evidence"},
        },
    )
    assert patched.status_code == 200, patched.text
    assert notes.read_note(card["path"])["frontmatter"]["status"] == "doing"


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


def test_project_recent_open_does_not_change_analysis_metadata(experiment, client):
    tracking.create_project("another")
    before = tracking.project_info("test-project")
    assert client.post("/api/vis/v1/projects/test-project/open").status_code == 200
    assert tracking.projects()[0]["id"] == "test-project"
    assert tracking.project_info("test-project") == before
