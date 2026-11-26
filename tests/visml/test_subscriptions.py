from starlette.testclient import TestClient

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


def test_websocket_reports_external_changes(experiment):
    with TestClient(
        create_app(token="secret", lock=False, allowed_hosts=["testserver"])
    ) as client:
        with client.websocket_connect("/api/vis/v1/events") as ws:
            ws.send_json({"token": "secret", "project": "test-project"})
            assert ws.receive_json()["type"] == "metrics.changed"
            first = ws.receive_json()
            assert first["type"] == "workspace.changed"
            notes.write_note("external.md", "Real note", None)
            second = ws.receive_json()
            assert second["type"] == "workspace.changed"
            assert second["revision"] != first["revision"]
