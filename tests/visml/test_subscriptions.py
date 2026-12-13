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


def test_metric_watch_tracks_active_bursts_without_polling_idle_sqlite(
    experiment, monkeypatch
):
    watch = subscriptions.MetricWatch("test-project")
    now = 10.0
    monkeypatch.setattr(subscriptions, "monotonic", lambda: now)
    first = watch.poll()
    assert first is not None and watch.interval() == 0.25
    now += 6
    assert watch.interval() == 1.0
    # Ignore layout changes even if the source file signature changes.
    tracking.update_project("test-project", {"target": 0.5})
    assert watch.poll() is None and watch.interval() == 1.0
    with subscriptions.db("test-project") as conn:
        conn.execute("""INSERT INTO metrics(run_id,run_name,timestamp,step,metrics)
            VALUES('active','active','2026-12-13',1,'{"loss":1}')""")
    assert watch.poll()["active"] > 0
    assert watch.interval() == 0.25
    # WAL housekeeping may change the signature one last time.
    assert watch.poll() is None
    monkeypatch.setattr(
        subscriptions, "db", lambda *args, **kwargs: pytest.fail("idle read")
    )
    assert watch.poll() is None
