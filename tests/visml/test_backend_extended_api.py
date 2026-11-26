import hashlib
import json

import pytest
from starlette.testclient import TestClient

import trackio
from visml import notes, research, resources
from visml.app import create_app


@pytest.fixture
def api():
    with TestClient(
        create_app(token="secret", lock=False, allowed_hosts=["testserver"])
    ) as client:
        client.headers["Authorization"] = "Bearer secret"
        yield client


def test_layout_comparison_and_public_agent_profiles(experiment, api):
    prefix = "/api/vis/v1/projects/test-project"
    assert api.get("/api/vis/v1/agents").json() == []
    layout = {
        "panels": [
            {"id": "multi", "metric_keys": ["train/loss", "eval/avg@1"], "pinned": True}
        ]
    }
    response = api.put(
        prefix + "/layouts/runs", json={"payload": layout, "expected_revision": 0}
    )
    assert response.status_code == 200, response.text
    assert api.get(prefix + "/layouts/runs").json()["payload"] == layout
    assert (
        api.put(
            prefix + "/layouts/runs", json={"payload": layout, "expected_revision": 0}
        ).status_code
        == 409
    )
    other = trackio.init(
        project="test-project",
        id="r2",
        config={"seed": 2},
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    other.log({"train/loss": 0.5}, step=0)
    other.finish()
    response = api.post(
        prefix + "/runs/compare",
        json={"left_run_id": "r1", "right_run_id": "r2", "metric_keys": ["train/loss"]},
    )
    assert response.status_code == 200, response.text
    assert response.json()["metrics"][0]["left"]["n"] == 50
    assert api.get("/api/vis/v1/diagnostics?check_storage=1").json()["healthy"]


def test_comment_crud_frozen_context_and_note_verification(experiment, api):
    prefix = "/api/vis/v1/projects/test-project"
    page = research.open_page("test-project", "train/loss", ["r1"])
    response = api.post(
        prefix + f"/pages/{page['id']}/comments",
        json={
            "target": "vis://test-project/run/r1/metric/train/loss@4..7",
            "body": "Check this interval",
        },
    )
    assert response.status_code == 200, response.text
    comment = response.json()
    snap = research.compile_context("test-project", page["id"], "Review this comment")
    block = next(
        block for block in snap["payload"]["blocks"] if block["kind"] == "comments"
    )
    assert block["content"][0]["body"] == "Check this interval"
    assert (
        api.patch(
            prefix + f"/comments/{comment['id']}",
            json={"expected_revision": 1, "body": "Updated"},
        ).status_code
        == 200
    )
    assert (
        api.patch(
            prefix + f"/comments/{comment['id']}",
            json={"expected_revision": 1, "body": "Stale"},
        ).status_code
        == 409
    )
    response = api.request(
        "DELETE", prefix + f"/comments/{comment['id']}", json={"expected_revision": 2}
    )
    assert response.status_code == 200
    assert (
        research.snapshot("test-project", snap["id"])["payload"]["blocks"]
        == snap["payload"]["blocks"]
    )
    notes.write_note(
        "numbers.md",
        "[0.2](vis://test-project/run/r1/metric/train/loss@4) and [9](vis://test-project/run/r1/metric/train/loss@4)",
        None,
    )
    response = api.post(prefix + "/notes/verify", json={"path": "numbers.md"})
    assert response.status_code == 200, response.text
    assert [item["status"] for item in response.json()["results"]] == [
        "verified",
        "mismatch",
    ]


def test_migrated_resources_are_addressed_by_ids_not_paths(experiment, api, tmp_path):
    content = b"Imported stdout\n"
    (tmp_path / "stdout.txt").write_bytes(content)
    manifest = {
        "format": resources.FORMAT,
        "id": "assets",
        "run_id": "r1",
        "source": {"uri": "wandb://u/p/r", "method": "manual-local"},
        "resources": [
            {
                "id": "stdout",
                "type": "console.stdout",
                "path": "stdout.txt",
                "size": len(content),
                "sha256": hashlib.sha256(content).hexdigest(),
                "step": None,
                "key": None,
            }
        ],
    }
    file = tmp_path / "manifest.json"
    file.write_text(json.dumps(manifest))
    resources.import_resources("test-project", "r1", file)
    prefix = "/api/vis/v1/projects/test-project/runs/r1/resources"
    response = api.get(prefix)
    assert response.status_code == 200 and len(response.json()) == 1
    response = api.get(prefix + "/stdout")
    assert response.status_code == 200 and response.content == content
    assert response.headers["x-content-type-options"] == "nosniff"
    assert api.post(prefix, json={"path": "/etc/passwd"}).status_code == 405
