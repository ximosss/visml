import pytest

from visml import notes


def test_note_cas_direct_write_and_delete():
    first = notes.write_note("notes/research.md", "# Heading\n\nold\n", None)
    with pytest.raises(notes.Conflict):
        notes.write_note("notes/research.md", "bad", None)
    updated = notes.write_note("notes/research.md", "# Heading\n\nnew\n", first["hash"])
    assert notes.read_note("notes/research.md")["hash"] == updated["hash"]
    forced = notes.write_note("notes/research.md", "# Direct overwrite\n", force=True)
    assert notes.read_note("notes/research.md")["text"] == "# Direct overwrite\n"
    assert forced["hash"] != updated["hash"]
    deleted = notes.delete_note("notes/research.md")
    assert deleted["deleted"] is True
    with pytest.raises(FileNotFoundError):
        notes.read_note("notes/research.md")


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
