import fcntl
import json

import pytest

from visml import diagnostics
from visml.storage import data_root


def test_diagnostics_reads_counts_without_user_payload_or_credentials(experiment):
    root = data_root()
    (root / "service.token").write_text("DO_NOT_RETURN_THIS")
    inbox = root / "inbox" / "writer"
    inbox.mkdir(parents=True)
    (inbox / "one.jsonl").write_text("DO_NOT_RETURN_THIS_EITHER\n")
    result = diagnostics.report(check_storage=True)
    project = next(row for row in result["databases"] if row["id"] == "test-project")
    assert project["integrity"] == "ok"
    assert project["runs_by_status"] == {"finished": 1}
    assert result["inbox"]["files"] == 1
    assert "DO_NOT_RETURN" not in json.dumps(result)
    assert "config" not in project and "provenance" not in project
    assert result["healthy"]


def test_missing_root_is_not_created(tmp_path, monkeypatch):
    root = tmp_path / "absent"
    monkeypatch.setattr(diagnostics, "data_root", lambda: root)
    result = diagnostics.report()
    assert not result["exists"] and not root.exists()
    assert result["databases"] == [] and result["disk"]["free_bytes"] > 0


def test_corruption_and_symlinks_report_without_following(tmp_path, monkeypatch):
    monkeypatch.setattr(diagnostics, "data_root", lambda: tmp_path)
    corrupt = tmp_path / "broken.db"
    corrupt.write_bytes(b"not a SQLite database")
    secret = tmp_path / "secret.txt"
    secret.write_text("PRIVATE")
    (tmp_path / "escape.db").symlink_to(secret)
    result = diagnostics.report(check_storage=True)
    by_id = {row["id"]: row for row in result["databases"]}
    assert by_id["broken"]["status"] == "error"
    assert by_id["escape"]["status"] == "unsafe"
    assert not result["healthy"] and "PRIVATE" not in json.dumps(result)


def test_bounded_inbox_and_service_lock(tmp_path, monkeypatch):
    monkeypatch.setattr(diagnostics, "data_root", lambda: tmp_path)
    inbox = tmp_path / "inbox"
    inbox.mkdir()
    for i in range(3):
        (inbox / f"{i}.jsonl").write_text("{}\n")
    (inbox / "alias.jsonl").symlink_to(inbox / "0.jsonl")
    with (tmp_path / "service.lock").open("w") as handle:
        handle.write("node-01:4242\n")
        handle.flush()
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        result = diagnostics.report(max_inbox_files=1)
        assert result["service"] == "running"
        assert result["service_owner"] == "node-01:4242"
        assert result["inbox"]["files"] == 1 and result["inbox"]["truncated"]
    assert diagnostics.report()["service"] == "not_running"
    with pytest.raises(ValueError):
        diagnostics.report(max_inbox_files=0)


def test_network_fs_disables_sqlite_mmap_and_surfaces_diagnostic_warning(
    experiment, monkeypatch
):
    from visml import storage

    monkeypatch.setattr(
        storage,
        "detect_filesystem",
        lambda path=None: {
            "fstype": "nfs4",
            "is_network_fs": True,
            "mount_point": "/mnt/shared",
        },
    )
    monkeypatch.setattr(diagnostics, "detect_filesystem", storage.detect_filesystem)
    storage._FS_WARNED_DEVS.clear()

    with pytest.warns(RuntimeWarning, match="network filesystem"):
        with storage.db("test-project", readonly=True) as conn:
            assert conn.execute("PRAGMA mmap_size").fetchone()[0] == 0

    rep = diagnostics.report()
    assert rep["filesystem"]["is_network_fs"] is True
    assert rep["filesystem"]["fstype"] == "nfs4"
    assert any("network filesystem" in w for w in rep["warnings"])


def test_vis_serve_hosts_static_spa_and_blocks_traversal(
    experiment, tmp_path, monkeypatch
):
    from starlette.testclient import TestClient

    from visml.app import create_app

    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text(
        "<!doctype html><html><body>Vis-ML SPA</body></html>", encoding="utf-8"
    )
    (dist / "assets" / "app-abc123.js").write_text(
        "console.log('ok');", encoding="utf-8"
    )
    secret = tmp_path / "secret.txt"
    secret.write_text("TOP_SECRET", encoding="utf-8")
    (dist / "assets" / "leak.js").symlink_to(secret)

    monkeypatch.setenv("VISML_WEB_DIST", str(dist))
    with TestClient(create_app(lock=False), base_url="http://localhost") as client:
        root_resp = client.get("/")
        assert root_resp.status_code == 200
        assert "Vis-ML SPA" in root_resp.text
        assert root_resp.headers["cache-control"] == "no-cache"
        assert root_resp.headers["x-content-type-options"] == "nosniff"

        asset_resp = client.get("/assets/app-abc123.js")
        assert asset_resp.status_code == 200
        assert "immutable" in asset_resp.headers["cache-control"]
        assert "javascript" in asset_resp.headers["content-type"]

        # Symlinks and path traversal are rejected; unknown API routes remain 404.
        assert client.get("/assets/leak.js").status_code == 404
        assert client.get("/assets/../secret.txt").status_code == 404
        assert client.get("/api/vis/v1/does-not-exist").status_code == 404
        assert client.get("/version").status_code == 200
