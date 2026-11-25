import pytest

from visml import notes


def test_frontmatter_dates_are_json_safe_without_rewriting_text():
    text = "---\ntitle: Findings\ncreated: 2026-11-24\n---\n\n# Human\n"
    note = notes.write_note("dated.md", text, None)
    assert note["frontmatter"]["created"] == "2026-11-24"
    assert note["text"] == text
    assert notes.list_notes()[0]["frontmatter"]["created"] == "2026-11-24"


def test_frontmatter_cycles_and_expansion_are_bounded():
    with pytest.raises(ValueError, match="Cyclic"):
        notes.parse("---\na: &a [*a]\n---\n")
    text = (
        '---\na: &a "' + "x" * 10000 + '"\nb: [' + ",".join(["*a"] * 300) + "]\n---\n"
    )
    with pytest.raises(ValueError, match="byte budget"):
        notes.parse(text)


def test_invalid_external_frontmatter_is_visible_not_lost():
    text = "---\na: &a [*a]\n---\n\nHuman body\n"
    (notes.root() / "bad.md").write_text(text)
    note = notes.read_note("bad.md")
    assert note["parse_error"] and note["text"] == text


def test_optional_group_metadata_never_crashes_project_listing():
    notes.write_note(
        "null-group.md", "---\nproject: elsewhere\ngroups: null\n---\nBody\n", None
    )
    notes.write_note(
        "one-group.md",
        "---\nproject: elsewhere\ngroups: vis://mine/group/team\n---\nBody\n",
        None,
    )
    notes.write_note(
        "invalid-group.md", "---\nproject: elsewhere\ngroups: 42\n---\nBody\n", None
    )
    assert [n["path"] for n in notes.list_notes("mine")] == ["one-group.md"]
