import subprocess
from urllib.parse import quote

import pytest

from visml import context_index, notes, tracking
from visml.address import resolve


def test_search_and_metric_backlinks_use_real_objects(experiment):
    idea = notes.create_card("test-project", "Try lower learning rate")
    notes.write_note(
        "findings.md",
        "See [loss](vis://test-project/run/r1/metric/train/loss@1..3)",
        None,
    )
    notes.write_note("unrelated.md", "An unrelated note", None)
    result = context_index.search("test-project", "learning", kinds=["idea"])
    assert result["total"] == 1
    assert resolve(result["items"][0]["address"])["data"]["path"] == idea["path"]
    assert [
        note["path"]
        for note in context_index.metric_notes("test-project", "train/loss")
    ] == ["findings.md"]
    assert (
        context_index.search("test-project", "optimizer", kinds=["config"])["total"]
        == 1
    )
    before = context_index.search("test-project", kinds=["note"])["revision"]
    notes.safe_path("unrelated.md").write_text("External edit")
    assert context_index.search("test-project", kinds=["note"])["revision"] != before
    with pytest.raises(ValueError):
        context_index.search("test-project", kinds=["unknown"])


def test_code_addresses_freeze_explicit_commit(experiment, tmp_path):
    def git(*args):
        return subprocess.check_output(
            ["git", "-C", str(tmp_path), *args], text=True
        ).strip()

    git("init", "-q")
    file = tmp_path / "metric.py"
    file.write_text("reward = sum(values)\n")
    git("add", "metric.py")
    git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-qm",
        "definition",
    )
    commit = git("rev-parse", "HEAD")
    tracking.update_project("test-project", {"repo": str(tmp_path)})
    result = context_index.search("test-project", "metric.py", kinds=["code"])
    assert result["total"] == 1
    address = result["items"][0]["address"]
    file.write_text("changed = True\n")
    code = resolve(address)["data"]
    assert code["commit"] == commit and code["text"] == "reward = sum(values)\n"
    with pytest.raises(ValueError):
        context_index.historical_code("test-project", commit, "../outside")
    with pytest.raises(ValueError):
        context_index.historical_code("test-project", "HEAD", "metric.py")


def test_note_reference_respects_project_scope(experiment):
    tracking.create_project("other")
    note = notes.write_note(
        "private.md", "---\nproject: other\n---\nOther project\n", None
    )
    with pytest.raises(FileNotFoundError):
        resolve("vis://test-project/note/" + quote(note["path"]))
