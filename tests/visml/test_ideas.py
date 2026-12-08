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
