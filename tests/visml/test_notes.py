"""Tests for Markdown notes direct write/CAS, rename, global/project search, and safety."""

from __future__ import annotations

import pytest
from starlette.testclient import TestClient

from visml import notes
from visml.app import create_app


def test_note_cas_direct_write_and_delete():
    first = notes.write_note("notes/findings.md", "# Heading\n\nold\n", None)
    with pytest.raises(notes.Conflict):
        notes.write_note("notes/findings.md", "bad", None)
    updated = notes.write_note("notes/findings.md", "# Heading\n\nnew\n", first["hash"])
    assert notes.read_note("notes/findings.md")["hash"] == updated["hash"]
    forced = notes.write_note("notes/findings.md", "# Direct overwrite\n", force=True)
    assert notes.read_note("notes/findings.md")["text"] == "# Direct overwrite\n"
    assert forced["hash"] != updated["hash"]
    deleted = notes.delete_note("notes/findings.md")
    assert deleted["deleted"] is True
    with pytest.raises(FileNotFoundError):
        notes.read_note("notes/findings.md")


def test_note_rename_list_and_search_http():
    with TestClient(create_app(lock=False, allowed_hosts=["testserver"])) as api:
        p1 = "projects/alpha/notes/draft.md"
        p2 = "projects/alpha/notes/final.md"
        p3 = "projects/beta/notes/other.md"

        assert (
            api.put(
                f"/api/vis/v1/notes/{p1}",
                json={
                    "text": "---\ntitle: Draft\nproject: alpha\n---\n\nReward spike at step 40.\n"
                },
            ).status_code
            == 200
        )
        assert (
            api.put(
                f"/api/vis/v1/notes/{p3}",
                json={
                    "text": "---\ntitle: Other\nproject: beta\n---\n\nReward baseline stable.\n"
                },
            ).status_code
            == 200
        )

        # Rename moves file and commits to git; conflict if target exists
        renamed = api.post(
            "/api/vis/v1/notes/rename", json={"old_path": p1, "new_path": p2}
        )
        assert renamed.status_code == 200, renamed.text
        assert renamed.json()["path"] == p2
        assert api.get(f"/api/vis/v1/notes/{p1}").status_code == 404
        assert (
            api.post(
                "/api/vis/v1/notes/rename", json={"old_path": p2, "new_path": p3}
            ).status_code
            == 409
        )

        # Global vs project-scoped list & search
        all_notes = api.get("/api/vis/v1/notes").json()
        assert {item["path"] for item in all_notes} == {p2, p3}
        alpha_notes = api.get("/api/vis/v1/notes?project=alpha").json()
        assert [item["path"] for item in alpha_notes] == [p2]

        global_hits = api.get("/api/vis/v1/notes/search?q=reward").json()
        assert {hit["path"] for hit in global_hits} == {p2, p3}
        alpha_hits = api.get("/api/vis/v1/notes/search?q=reward&project=alpha").json()
        assert [hit["path"] for hit in alpha_hits] == [p2]
        assert alpha_hits[0]["matching_lines"][0]["line"] == 6


@pytest.mark.parametrize(
    "name",
    [
        "../secret.md",
        "/tmp/secret.md",
        "a/../../secret.md",
        ".git/config.md",
        "a\\b.md",
    ],
)
def test_note_path_safety(name):
    with pytest.raises(ValueError):
        notes.safe_path(name)


def test_symlink_safety(tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (notes.root() / "escape").symlink_to(outside, target_is_directory=True)
    with pytest.raises(ValueError):
        notes.write_note("escape/test.md", "# No", None)


def test_idea_markdown_status():
    card = notes.create_card("test-project", "Hypothesis", "better rewards")
    changed = notes.card_status(card["path"], "doing", card["hash"])
    assert changed["frontmatter"]["status"] == "doing"
    assert changed["frontmatter"]["id"] == card["frontmatter"]["id"]


def test_read_note_preserves_crlf_without_py313_read_text_newline(monkeypatch):
    """Reading notes must stay Python 3.11+ compatible (no Path.read_text(newline=...))."""
    from pathlib import Path

    raw_crlf = "---\ntitle: CRLF\n---\r\nLine 1\r\nLine 2\r\n"
    target = notes.safe_path("notes/crlf.md")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(raw_crlf.encode("utf-8"))

    orig_read_text = Path.read_text

    def strict_py311_read_text(self, encoding=None, errors=None):
        return orig_read_text(self, encoding=encoding, errors=errors)

    monkeypatch.setattr(Path, "read_text", strict_py311_read_text)
    loaded = notes.read_note("notes/crlf.md")
    assert loaded["text"] == raw_crlf
