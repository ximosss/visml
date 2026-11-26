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
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        result = diagnostics.report(max_inbox_files=1)
        assert result["service"] == "running"
        assert result["inbox"]["files"] == 1 and result["inbox"]["truncated"]
    assert diagnostics.report()["service"] == "not_running"
    with pytest.raises(ValueError):
        diagnostics.report(max_inbox_files=0)
