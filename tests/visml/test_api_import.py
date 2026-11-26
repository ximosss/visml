import pytest
from starlette.testclient import TestClient

from visml import tracking
from visml.app import create_app
from visml.imports import import_export, verify_import


@pytest.fixture
def api():
    with TestClient(
        create_app(token="secret", lock=False, allowed_hosts=["testserver"])
    ) as client:
        client.headers["Authorization"] = "Bearer secret"
        yield client


def test_api_contract_security_and_query(experiment, api):
    assert api.get("/api/vis/v1/health").status_code == 200
    response = api.post(
        "/api/vis/v1/projects/test-project/metrics/query",
        json={"run_ids": ["r1"], "metric_keys": ["train/loss"], "max_points": 10},
    )
    assert response.status_code == 200, response.text
    assert response.json()["series"][0]["original_count"] == 50
    assert (
        api.post(
            "/api/vis/v1/projects/test-project/metrics/query",
            json={"run_ids": ["r1"], "metric_keys": ["train/loss"], "unknown": 1},
        ).status_code
        == 422
    )
    assert api.post("/api/vis/v1/projects", json={"id": "../escape"}).status_code == 400
    assert api.get("/api/vis/v1/projects/missing").status_code == 404
    assert (
        api.get(
            "/api/vis/v1/health", headers={"Origin": "https://malicious.example"}
        ).status_code
        == 403
    )
    assert (
        api.get("/api/vis/v1/health", headers={"Host": "attacker.example"}).status_code
        == 403
    )
    api.headers.pop("Authorization")
    assert api.post("/api/vis/v1/projects", json={"id": "forbidden"}).status_code == 403


def test_run_artifacts_endpoint_uses_stable_run_id(experiment, api):
    response = api.get("/api/vis/v1/projects/test-project/runs/r1/artifacts")
    assert response.status_code == 200, response.text
    assert response.json() == {"input": [], "output": []}


def test_page_and_context_rest(experiment, api):
    page = api.post(
        "/api/vis/v1/projects/test-project/pages/open",
        json={"metric_key": "train/loss", "run_ids": ["r1"]},
    ).json()
    response = api.post(
        "/api/vis/v1/projects/test-project/contexts/compile",
        json={"page_id": page["id"], "message": "trend"},
    )
    assert response.status_code == 200, response.text
    snap = response.json()
    response = api.post(
        f"/api/vis/v1/projects/test-project/threads/{page['thread_id']}/turns",
        json={"snapshot_id": snap["id"], "request_key": "one"},
    )
    assert (
        response.status_code == 400
    )  # no agent profile: fail explicitly, never simulate an answer.


def test_ws_initial_metrics(experiment, api):
    with api.websocket_connect("/api/vis/v1/events") as ws:
        ws.send_json({"token": "secret", "project": "test-project"})
        event = ws.receive_json()
        assert event["type"] == "metrics.changed" and event["revisions"]["r1"] == 50


def fixture_export():
    return {
        "format": "visml.wandb-export.v1",
        "source": {
            "base_url": "http://localhost:45873",
            "path": "user/bird/original",
            "method": "scan_history",
        },
        "run": {
            "id": "original",
            "name": "bird training",
            "state": "failed",
            "config": {"optimizer": {"lr": 1e-5}},
            "summary": {"reward": 0.7},
            "tags": ["rl"],
            "group": "g",
        },
        "history": [
            {"_step": 0, "_timestamp": 100, "reward": 0.3},
            {"_step": 2, "_timestamp": 102, "reward": 0.7, "eval/avg@1": 0.6},
        ],
    }


def test_import_exact_idempotent_and_update():
    source = fixture_export()
    preview = import_export("bird", source, dry_run=True)
    assert preview["rows"] == 2
    result = import_export("bird", source)
    assert result["rows"] == 2 and not result["skipped"]
    assert verify_import("bird", source)["ok"]
    assert import_export("bird", source)["skipped"]
    assert tracking.run_detail("bird", "original")["row_count"] == 2
    source["history"][0]["reward"] = 0.4
    assert not import_export("bird", source)["skipped"]
    assert verify_import("bird", source)["ok"]
    assert tracking.run_detail("bird", "original")["status"] == "failed"


def test_import_collision_not_overwritten(experiment):
    source = fixture_export()
    source["run"]["id"] = "r1"
    with pytest.raises(ValueError, match="collides"):
        import_export("test-project", source)
    assert tracking.run_detail("test-project", "r1")["row_count"] == 50
