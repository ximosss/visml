import pytest
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from visml import notes, subscriptions, tracking
from visml.app import create_app


def test_metadata_and_external_note_edits_invalidate(experiment):
    first = subscriptions.state("test-project")
    assert subscriptions.state("test-project") == first
    tracking.update_project("test-project", {"target": 0.9})
    second = subscriptions.state("test-project")
    assert second["revision"] != first["revision"]
    assert second["sections"]["runs"] == first["sections"]["runs"]
    note = notes.write_note("progress.md", "# Progress\n", None)
    third = subscriptions.state("test-project")
    assert third["sections"]["notes"] != second["sections"]["notes"]
    notes.safe_path(note["path"]).write_text("# Externally updated\n")
    fourth = subscriptions.state("test-project")
    assert fourth["sections"]["notes"] != third["sections"]["notes"]


def test_websocket_reports_external_changes_and_enforces_local_boundary(experiment):
    with TestClient(create_app(lock=False, allowed_hosts=["testserver"])) as client:
        with client.websocket_connect("/api/vis/v1/events") as ws:
            ws.send_json({"project": "test-project"})
            assert ws.receive_json()["type"] == "metrics.changed"
            first = ws.receive_json()
            assert first["type"] == "workspace.changed"
            notes.write_note("external.md", "Real note", None)
            second = ws.receive_json()
            assert second["type"] == "workspace.changed"
            assert second["revision"] != first["revision"]

        # Unknown project closes cleanly with 4400
        with client.websocket_connect("/api/vis/v1/events") as ws:
            ws.send_json({"project": "missing-project"})
            with pytest.raises(WebSocketDisconnect) as exc_info:
                ws.receive_json()
            assert exc_info.value.code == 4400

        # Untrusted cross-origin WebSocket upgrade is rejected with 4403
        with pytest.raises(WebSocketDisconnect) as exc_info:
            with client.websocket_connect(
                "/api/vis/v1/events", headers={"Origin": "https://evil.example"}
            ):
                pass
        assert exc_info.value.code == 4403
