from concurrent.futures import ThreadPoolExecutor

import pytest

from visml import ideas, notes, tracking
from visml.storage import db


def group_ref(project="test-project"):
    group = tracking.groups(project)[0]
    return f"vis://{project}/group/{group['id']}"


def test_cross_project_cards_states_and_deduplicated_progress(experiment):
    tracking.create_project("other")
    card = ideas.create_card(
        "other",
        "Cross project",
        groups=[group_ref()],
        runs=["vis://test-project/run/r1"],
    )
    visible = ideas.cards("test-project")
    assert len(visible) == 1
    value = visible[0]
    assert value["source_project"] == "other" and value["cross_project"]
    assert value["progress"]["run_count"] == 1
    assert value["progress"]["status_counts"] == {"finished": 1}
    assert value["progress"]["fraction"] is None
    assert value["references"][0]["progress"]["fraction"] is None
    ideas.update_card(card["path"], {"target_steps": 100}, card["hash"])
    value = ideas.cards("test-project")[0]
    assert value["progress"]["fraction"] == 0.49
    assert ideas.lineage("test-project")["orphan_runs"] == []


def test_run_config_explicit_target_and_revision(experiment):
    card = ideas.create_card(
        "test-project", "Steps", runs=["vis://test-project/run/r1"]
    )
    a = ideas.snapshot("test-project")
    assert a["revision"] == ideas.snapshot("test-project")["revision"]
    with db("test-project") as conn:
        conn.execute(
            "UPDATE configs SET config=? WHERE run_id='r1'", ('{"target_steps": 98}',)
        )
    b = ideas.snapshot("test-project")
    assert b["revision"] != a["revision"]
    assert b["cards"][0]["progress"]["fraction"] == 0.5
    with db("test-project") as conn:
        conn.execute("UPDATE vis_run_state SET status='failed' WHERE run_id='r1'")
    assert ideas.snapshot("test-project")["revision"] != b["revision"]
    assert notes.read_note(card["path"])["hash"] == card["hash"]


def test_properties_cas_body_and_parent_validation(experiment):
    a = ideas.create_card("test-project", "A")
    b = ideas.create_card("test-project", "B", parent=a["frontmatter"]["id"])
    updated = ideas.update_card(
        a["path"], {"status": "doing", "conclusion": "Maybe"}, a["hash"]
    )
    assert updated["body"] == a["body"]
    with pytest.raises(notes.Conflict):
        ideas.update_card(a["path"], {"title": "Stale"}, a["hash"])
    with pytest.raises(ValueError, match="cycle"):
        ideas.update_card(
            a["path"], {"parent": b["frontmatter"]["id"]}, updated["hash"]
        )
    with pytest.raises(ValueError, match="same project"):
        ideas.create_card("test-project", "No parent", parent="absent")
    tracking.create_project("other")
    with pytest.raises(ValueError, match="same project"):
        ideas.create_card("other", "Foreign parent", parent=a["frontmatter"]["id"])
    for patch in (
        {"id": "new"},
        {"status": "nonsense"},
        {"target_steps": True},
        {"groups": "wrong"},
    ):
        with pytest.raises(ValueError):
            ideas.update_card(a["path"], patch, updated["hash"])


def test_concurrent_parent_updates_cannot_create_cycle(experiment):
    a = ideas.create_card("test-project", "A")
    b = ideas.create_card("test-project", "B")

    def update(pair):
        own, parent = pair
        try:
            ideas.update_card(
                own["path"], {"parent": parent["frontmatter"]["id"]}, own["hash"]
            )
            return "ok"
        except ValueError:
            return "rejected"

    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(update, [(a, b), (b, a)])) == ["ok", "rejected"]


@pytest.mark.parametrize(
    "value",
    [
        "vis://test-project/run/r1@final",
        "vis://test-project/run/",
        "vis://test-project//run/r1",
        "vis://test-project/run/..",
        "vis://test-project/run/a%2Fb",
        "vis://test-project/run/a%5Cb",
        "vis://test-project/run/r1?x=1",
        "vis://test-project/run/%ZZ",
        "vis://test-project/metric/loss",
        "vis://../run/r1",
        "vis://test-project/run/%72%31",
        "vis://test-project/run/r1/",
    ],
)
def test_strict_reference_validation(value, experiment):
    with pytest.raises(ValueError):
        ideas.resolve_reference(value)


def test_missing_references_explicit_and_missing_project(experiment):
    assert ideas.resolve_reference("vis://gone/run/r1")["status"] == "missing"
    with pytest.raises(FileNotFoundError):
        ideas.create_card("gone", "No project")
    with pytest.raises(ValueError):
        ideas.create_card("../bad", "No traversal")
    with pytest.raises(FileNotFoundError):
        ideas.create_card(
            "test-project", "No run", runs=["vis://test-project/run/gone"]
        )
    card = ideas.create_card("test-project", "Dangling", groups=[group_ref()])
    with db("test-project") as conn:
        conn.execute("DELETE FROM vis_groups")
    value = ideas.cards("test-project")[0]
    assert value["references"][0]["status"] == "missing"
    assert value["issues"] and value["progress"]["fraction"] is None
    assert ideas.lineage("test-project")["orphan_runs"][0]["id"] == "r1"
    repaired = ideas.update_card(card["path"], {"groups": []}, card["hash"])
    assert repaired["frontmatter"]["groups"] == []


def test_external_edits_search_tree_broken_frontmatter_and_graph(experiment):
    a = ideas.create_card("test-project", "A")
    first = ideas.snapshot("test-project")["revision"]
    path = notes.safe_path(a["path"])
    path.write_text(a["text"] + "External 中文 Needle\n")
    assert ideas.snapshot("test-project")["revision"] != first
    found = ideas.search("test-project", "needle")
    assert found[0]["path"] == a["path"]
    assert found[0]["matching_lines"]
    assert any(e["kind"] == "directory" for e in ideas.file_tree("test-project"))
    path.write_text(path.read_text().replace("parent: null", "parent: gone"))
    assert ideas.lineage("test-project")["edges"][0]["status"] == "missing"
    assert ideas.cards("test-project")[0]["issues"]
    broken = notes.root() / "broken.md"
    broken.write_text("---\nproject: [\n---\nBroken Needle")
    assert any(n["parse_error"] for n in ideas.search("test-project", "needle"))
    outside = notes.root().parent / "outside.md"
    outside.write_text("secret needle")
    (notes.root() / "escape.md").symlink_to(outside)
    assert not any(e["path"] == "escape.md" for e in ideas.file_tree("test-project"))


def test_direct_open_idea_update_without_agent_markers(experiment):
    card = ideas.create_card(
        "test-project", "Human title", hypothesis="Human hypothesis"
    )
    assert "visml:agent:start" not in card["text"]
    updated = ideas.update_card(
        card["path"],
        {"status": "doing", "conclusion": "Updated directly", "groups": [group_ref()]},
        force=True,
    )
    assert updated["frontmatter"]["status"] == "doing"
    assert updated["frontmatter"]["conclusion"] == "Updated directly"
    assert updated["frontmatter"]["title"] == "Human title"
    with pytest.raises(notes.Conflict):
        ideas.update_card(card["path"], {"status": "done"}, card["hash"])


def test_external_cycle_is_reported_not_recursed(experiment):
    a = ideas.create_card("test-project", "A")
    b = ideas.create_card("test-project", "B", parent=a["frontmatter"]["id"])
    notes.safe_path(a["path"]).write_text(
        a["text"].replace("parent: null", f"parent: {b['frontmatter']['id']}")
    )
    assert all(
        any("cycle" in issue for issue in card["issues"])
        for card in ideas.cards("test-project")
    )


def test_agent_written_related_cards_and_notes(experiment):
    tracking.create_project("other")
    a = ideas.create_card("test-project", "Primary idea")
    b = ideas.create_card("test-project", "Follow-up idea")
    foreign = ideas.create_card("other", "Cross-project hypothesis")
    local_note = notes.write_note(
        "projects/test-project/notes/analysis.md",
        "---\nproject: test-project\n---\n\n# Reward Analysis\nDetails here.\n",
        None,
    )
    foreign_note = notes.write_note(
        "projects/other/notes/shared-tricks.md",
        "---\ntitle: Shared Tricks\nproject: other\n---\n\nUseful prompt tips.\n",
        None,
    )

    # Self-link and missing links are rejected on write
    with pytest.raises(ValueError, match="itself"):
        ideas.update_card(
            a["path"], {"related_cards": [a["frontmatter"]["id"]]}, force=True
        )
    with pytest.raises(FileNotFoundError):
        ideas.update_card(
            a["path"],
            {"related_notes": ["projects/test-project/notes/nope.md"]},
            force=True,
        )

    # Agent writes related_cards (by ID & cross-project path) and related_notes
    ideas.update_card(
        a["path"],
        {
            "runs": ["vis://test-project/run/r1"],
            "related_cards": [b["frontmatter"]["id"], foreign["path"]],
            "related_notes": [
                local_note["path"],
                f"vis://other/note/{foreign_note['path']}",
            ],
        },
        force=True,
    )

    cards_by_id = {c["id"]: c for c in ideas.cards("test-project")}
    primary = cards_by_id[a["frontmatter"]["id"]]
    assert [c["title"] for c in primary["related_cards"]] == [
        "Follow-up idea",
        "Cross-project hypothesis",
    ]
    assert primary["related_cards"][0]["cross_project"] is False
    assert primary["related_cards"][1]["cross_project"] is True
    assert [n["title"] for n in primary["related_notes"]] == [
        "Reward Analysis",
        "Shared Tricks",
    ]
    assert primary["related_notes"][0]["cross_project"] is False
    assert primary["related_notes"][1]["cross_project"] is True

    # Externally deleting a linked note surfaces a missing status without breaking reads
    notes.delete_note(local_note["path"])
    refreshed = {c["id"]: c for c in ideas.cards("test-project")}[
        a["frontmatter"]["id"]
    ]
    assert refreshed["related_notes"][0]["status"] == "missing"
    assert any("Missing related note" in issue for issue in refreshed["issues"])


def test_global_notes_search_across_projects(experiment):
    tracking.create_project("other")
    notes.write_note(
        "projects/test-project/notes/local.md",
        "---\nproject: test-project\n---\n\nGRPO kl_coef experiment\n",
        None,
    )
    notes.write_note(
        "projects/other/notes/remote.md",
        "---\nproject: other\n---\n\nAnother kl_coef observation\n",
        None,
    )
    all_hits = notes.search_notes("kl_coef")
    assert {h["path"] for h in all_hits} == {
        "projects/test-project/notes/local.md",
        "projects/other/notes/remote.md",
    }
    assert all_hits[0]["matching_lines"][0]["line"] > 0
    assert "kl_coef" in all_hits[0]["matching_lines"][0]["text"]

    scoped_hits = notes.search_notes("kl_coef", project="test-project")
    assert [h["path"] for h in scoped_hits] == ["projects/test-project/notes/local.md"]


def test_rename_note_atomic_and_conflict_safe(experiment):
    src = "projects/test-project/notes/draft.md"
    dst = "projects/test-project/notes/final.md"
    other = "projects/test-project/notes/existing.md"
    notes.write_note(src, "# Draft\nBody text\n", None)
    notes.write_note(other, "# Existing\n", None)

    with pytest.raises(notes.Conflict):
        notes.rename_note(src, other)
    with pytest.raises(FileNotFoundError):
        notes.rename_note("projects/test-project/notes/missing.md", dst)

    renamed = notes.rename_note(src, dst)
    assert renamed["path"] == dst
    assert "# Draft" in renamed["text"]
    assert not notes.safe_path(src).exists()
    assert notes.read_note(dst)["text"] == "# Draft\nBody text\n"


def test_moved_run_redirects_resolve_in_idea_cards_and_deduplicate(experiment):
    from visml import address, run_moves

    tracking.create_project("dest")
    tracking.create_project("final-dest")
    card = ideas.create_card(
        "test-project",
        "Moved run evidence",
        hypothesis="Track r1 across project moves",
        runs=["vis://test-project/run/r1"],
    )

    run_moves.move_run("test-project", "r1", "dest", offline=True)
    run_moves.move_run("dest", "r1", "final-dest", offline=True)

    resolved_addr = address.resolve("vis://test-project/run/r1")
    assert resolved_addr["project"] == "final-dest"
    assert resolved_addr["id"] == "r1"
    assert len(resolved_addr["redirects"]) == 2

    ref = ideas.resolve_reference("vis://test-project/run/r1")
    assert ref["status"] == "resolved"
    assert ref["project"] == "final-dest"
    assert ref["id"] == "r1"
    assert ref["address"] == "vis://final-dest/run/r1"
    assert ref["requested_address"] == "vis://test-project/run/r1"
    assert len(ref["redirects"]) == 2

    snap = ideas.snapshot("test-project")
    loaded = snap["cards"][0]
    assert loaded["issues"] == []
    assert loaded["progress"]["run_count"] == 1
    assert loaded["runs"][0]["id"] == "r1"
    assert loaded["runs"][0]["address"] == "vis://final-dest/run/r1"
    assert "final-dest" in ideas.referenced_projects("test-project")

    # Cross-project visibility in final-dest and deduplication if both old & new URIs are listed
    ideas.update_card(
        card["path"],
        {"runs": ["vis://test-project/run/r1", "vis://final-dest/run/r1"]},
        card["hash"],
    )
    dest_cards = ideas.cards("final-dest")
    assert len(dest_cards) == 1
    assert dest_cards[0]["progress"]["run_count"] == 1
    assert len(dest_cards[0]["runs"]) == 1


def test_combined_card_edit_checks_hash_once_and_preserves_external_edits(experiment):
    card = ideas.create_card("test-project", "Combined")
    edited = ideas.update_card(
        card["path"], {"hypothesis": "A"}, card["hash"], body="Evidence\n"
    )
    assert edited["body"] == "Evidence\n"
    assert edited["frontmatter"]["hypothesis"] == "A"
    with pytest.raises(notes.Conflict):
        ideas.update_card(card["path"], {"hypothesis": "B"}, card["hash"], body="Stale")
    assert notes.read_note(card["path"])["hash"] == edited["hash"]


def test_draft_scope_is_stable_and_not_a_path(experiment):
    card = ideas.create_card("test-project", "Card")
    first = ideas.cards("test-project")[0]["draft_scope"]
    ideas.update_card(card["path"], {"title": "New title"}, card["hash"])
    assert first and first == ideas.cards("test-project")[0]["draft_scope"]
    assert str(notes.root()) not in first


def test_write_ack_is_the_committed_revision(monkeypatch):
    from contextlib import contextmanager

    lock = notes.write_lock

    @contextmanager
    def concurrent_writer():
        with lock():
            yield
        notes.safe_path("notes/ack.md").write_text("next writer")

    monkeypatch.setattr(notes, "write_lock", concurrent_writer)
    result = notes.write_note("notes/ack.md", "mine")
    assert result["text"] == "mine"
    assert notes.read_note("notes/ack.md")["text"] == "next writer"
