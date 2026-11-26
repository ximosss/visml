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


def test_reviewed_agent_maintenance_preserves_human_regions(experiment):
    card = ideas.create_card("test-project", "Human title")
    text = card["text"].replace(
        "<!-- visml:agent:end -->", "Agent observation\n<!-- visml:agent:end -->"
    )
    proposal = ideas.propose_maintenance(card["path"], text, card["hash"])
    assert proposal["status"] == "proposed" and proposal["source"] == "agent"
    assert "Agent observation" in proposal["diff"]
    assert notes.read_note(card["path"])["hash"] == card["hash"]
    with pytest.raises(ValueError, match="only"):
        ideas.propose_maintenance(
            card["path"], text.replace("Human title", "Agent title"), card["hash"]
        )
    with pytest.raises(ValueError, match="exactly one"):
        ideas.propose_maintenance(
            card["path"],
            text + "<!-- visml:agent:start --><!-- visml:agent:end -->",
            card["hash"],
        )
    notes.apply(proposal["id"])
    with pytest.raises(notes.Conflict):
        ideas.propose_maintenance(card["path"], text, card["hash"])


def test_reviewed_property_update_keeps_human_content(experiment):
    card = ideas.create_card(
        "test-project", "Human title", hypothesis="Human hypothesis"
    )
    proposal = ideas.propose_update(
        card["path"],
        {"status": "doing", "conclusion": "Agent conclusion", "groups": [group_ref()]},
        card["hash"],
    )
    assert proposal["source"] == "idea-agent" and proposal["status"] == "proposed"
    assert notes.read_note(card["path"])["hash"] == card["hash"]
    notes.apply(proposal["id"])
    applied = notes.read_note(card["path"])
    assert applied["body"] == card["body"]
    assert applied["frontmatter"]["title"] == "Human title"
    assert applied["frontmatter"]["hypothesis"] == "Human hypothesis"
    assert applied["frontmatter"]["status"] == "doing"
    for patch in (
        {"title": "Override"},
        {"hypothesis": "Override"},
        {"id": "new"},
        {"project": "other"},
    ):
        with pytest.raises(ValueError):
            ideas.propose_update(card["path"], patch, applied["hash"])
    with pytest.raises(notes.Conflict):
        ideas.propose_update(card["path"], {"status": "done"}, card["hash"])


def test_property_apply_revalidates_parent_cycles_and_deleted_refs(experiment):
    a = ideas.create_card("test-project", "A")
    b = ideas.create_card("test-project", "B")
    proposal = ideas.propose_update(
        a["path"], {"parent": b["frontmatter"]["id"]}, a["hash"]
    )
    ideas.update_card(b["path"], {"parent": a["frontmatter"]["id"]}, b["hash"])
    with pytest.raises(ValueError, match="cycle"):
        notes.apply(proposal["id"])
    assert notes.change(proposal["id"])["status"] == "proposed"
    proposal = ideas.propose_update(a["path"], {"groups": [group_ref()]}, a["hash"])
    with db("test-project") as conn:
        conn.execute("DELETE FROM vis_groups")
    with pytest.raises(FileNotFoundError):
        notes.apply(proposal["id"])
    assert notes.read_note(a["path"])["hash"] == a["hash"]


def test_forged_idea_agent_text_rejected_at_apply(experiment):
    card = ideas.create_card("test-project", "Human")
    proposal = notes.propose(
        card["path"],
        card["text"] + "Unapproved body",
        card["hash"],
        source="idea-agent",
    )
    with pytest.raises(ValueError, match="approved"):
        notes.apply(proposal["id"])
    assert notes.read_note(card["path"])["hash"] == card["hash"]


def test_proposal_list_status_and_rejection(experiment):
    card = ideas.create_card("test-project", "Review")
    text = card["text"].replace(
        "<!-- visml:agent:end -->", "Observation\n<!-- visml:agent:end -->"
    )
    proposal = ideas.propose_maintenance(card["path"], text, card["hash"])
    assert ideas.proposals("test-project", "proposed")[0]["id"] == proposal["id"]
    assert ideas.proposal_status(proposal["id"])["status"] == "proposed"
    assert ideas.reject_proposal(proposal["id"])["status"] == "rejected"
    assert ideas.proposals("test-project", "proposed") == []
    assert notes.read_note(card["path"])["hash"] == card["hash"]
    with pytest.raises(notes.Conflict):
        notes.apply(proposal["id"])
    with pytest.raises(notes.Conflict):
        ideas.reject_proposal(proposal["id"])


def test_concurrent_apply_is_serialized(experiment):
    proposal = notes.propose("apply.md", "New content", None)

    def apply(_):
        try:
            return notes.apply(proposal["id"])["status"]
        except notes.Conflict:
            return "conflict"

    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(apply, range(2))) == ["applied", "conflict"]
    assert (
        notes.change(proposal["id"])["applied_hash"]
        == notes.read_note("apply.md")["hash"]
    )


def test_apply_recovers_file_written_before_status_commit(experiment, monkeypatch):
    original = notes.write_note("recover.md", "Human before", None)
    proposal = notes.propose(
        "recover.md", "Human after", original["hash"], source="human"
    )
    write = notes.write_note

    def interrupted(*args):
        write(*args)
        raise RuntimeError("Interrupted before status commit")

    monkeypatch.setattr(notes, "write_note", interrupted)
    with pytest.raises(RuntimeError):
        notes.apply(proposal["id"])
    assert notes.change(proposal["id"])["status"] == "proposed"
    assert notes.read_note("recover.md")["text"] == "Human after"
    monkeypatch.setattr(notes, "write_note", write)
    assert notes.apply(proposal["id"])["status"] == "applied"


def test_apply_recovery_does_not_overwrite_later_human_edit(experiment):
    original = notes.write_note("recover.md", "Human before", None)
    proposal = notes.propose(
        "recover.md", "Human after", original["hash"], source="human"
    )
    after = notes.write_note("recover.md", "Human after", original["hash"])
    notes.write_note("recover.md", "Later human edit", after["hash"])
    with pytest.raises(notes.Conflict):
        notes.apply(proposal["id"])
    assert notes.change(proposal["id"])["status"] == "proposed"
    assert notes.read_note("recover.md")["text"] == "Later human edit"


def test_apply_and_reject_are_mutually_exclusive(experiment):
    proposal = notes.propose("race.md", "New content", None)

    def action(fn):
        try:
            return fn(proposal["id"])["status"]
        except notes.Conflict:
            return "conflict"

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(action, [notes.apply, ideas.reject_proposal]))
    assert results.count("conflict") == 1
    status = notes.change(proposal["id"])["status"]
    assert status in ("applied", "rejected")
    assert notes.safe_path("race.md").exists() == (status == "applied")


def _applied_new_note(name="created.md"):
    proposal = notes.propose(
        name, "---\nproject: test-project\n---\nCreated by agent\n", None
    )
    return notes.apply(proposal["id"])


def test_new_note_revert_is_reviewed_delete_and_reversible(experiment):
    created = _applied_new_note()
    deletion = notes.revert(created["id"])
    assert deletion["operation"] == "delete"
    assert deletion["source"] == "human-revert"
    assert deletion["status"] == "proposed"
    assert deletion["before_text"] == created["after_text"]
    assert "-Created by agent" in deletion["diff"]
    assert notes.read_note("created.md")["hash"] == created["applied_hash"]
    assert ideas.proposals("test-project", "proposed")[0]["id"] == deletion["id"]
    tracking.create_project("other")
    assert ideas.proposals("other", "proposed") == []
    applied = notes.apply(deletion["id"])
    assert applied["status"] == "applied" and applied["applied_hash"] is None
    assert not notes.safe_path("created.md").exists()
    restore = notes.revert(deletion["id"])
    assert restore["operation"] == "write" and restore["base_hash"] is None
    assert "+Created by agent" in restore["diff"]
    assert not notes.safe_path("created.md").exists()
    restored = notes.apply(restore["id"])
    assert notes.read_note("created.md")["hash"] == created["applied_hash"]
    assert notes.revert(restored["id"])["operation"] == "delete"


def test_delete_cas_checks_at_proposal_and_application(experiment):
    created = _applied_new_note()
    current = notes.write_note("created.md", "Human edit", created["applied_hash"])
    with pytest.raises(notes.Conflict):
        notes.revert(created["id"])
    notes.write_note("created.md", created["after_text"], current["hash"])
    deletion = notes.revert(created["id"])
    notes.write_note("created.md", "Later human edit", created["applied_hash"])
    with pytest.raises(notes.Conflict):
        notes.apply(deletion["id"])
    assert notes.read_note("created.md")["text"] == "Later human edit"
    assert notes.change(deletion["id"])["status"] == "proposed"
    assert ideas.reject_proposal(deletion["id"])["status"] == "rejected"


def test_missing_without_receipt_is_not_successful_delete(experiment):
    created = _applied_new_note()
    deletion = notes.revert(created["id"])
    notes.safe_path("created.md").unlink()
    with pytest.raises(notes.Conflict, match="without a deletion receipt"):
        notes.apply(deletion["id"])
    assert notes.change(deletion["id"])["status"] == "proposed"


def test_delete_recovers_after_rename_before_status_commit(experiment, monkeypatch):
    created = _applied_new_note()
    deletion = notes.revert(created["id"])
    rename = notes.os.rename

    def interrupted(*args, **kwargs):
        rename(*args, **kwargs)
        raise RuntimeError("Interrupted immediately after rename")

    monkeypatch.setattr(notes.os, "rename", interrupted)
    with pytest.raises(RuntimeError):
        notes.apply(deletion["id"])
    monkeypatch.setattr(notes.os, "rename", rename)
    assert notes.change(deletion["id"])["status"] == "proposed"
    assert not notes.safe_path("created.md").exists()
    with pytest.raises(notes.Conflict, match="already have happened"):
        ideas.reject_proposal(deletion["id"])
    assert notes.apply(deletion["id"])["status"] == "applied"
    with pytest.raises(notes.Conflict):
        notes.apply(deletion["id"])


def test_delete_detects_rename_race_and_restores_changed_file(experiment, monkeypatch):
    created = _applied_new_note()
    deletion = notes.revert(created["id"])
    rename = notes.os.rename

    def racing(source, destination, **kwargs):
        notes.safe_path("created.md").write_text("Changed immediately before rename")
        rename(source, destination, **kwargs)

    monkeypatch.setattr(notes.os, "rename", racing)
    with pytest.raises(notes.Conflict, match="during deletion"):
        notes.apply(deletion["id"])
    assert notes.read_note("created.md")["text"] == "Changed immediately before rename"
    assert notes.change(deletion["id"])["status"] == "proposed"
    assert not (notes.root() / ".vis-deleted" / deletion["id"]).exists()


def test_delete_refuses_tampered_recovery_receipt(experiment, monkeypatch):
    created = _applied_new_note()
    deletion = notes.revert(created["id"])
    delete = notes._delete_note

    def interrupted(value):
        delete(value)
        raise RuntimeError("Interrupted before DB commit")

    monkeypatch.setattr(notes, "_delete_note", interrupted)
    with pytest.raises(RuntimeError):
        notes.apply(deletion["id"])
    monkeypatch.setattr(notes, "_delete_note", delete)
    receipt = notes.root() / ".vis-deleted" / deletion["id"]
    receipt.write_text("Unexpected archived content")
    with pytest.raises(notes.Conflict, match="receipt differs"):
        notes.apply(deletion["id"])
    assert receipt.read_text() == "Unexpected archived content"
    assert notes.change(deletion["id"])["status"] == "proposed"


def test_delete_retry_preserves_recreated_file(experiment, monkeypatch):
    created = _applied_new_note()
    deletion = notes.revert(created["id"])
    delete = notes._delete_note

    def interrupted(value):
        delete(value)
        raise RuntimeError("Interrupted before DB commit")

    monkeypatch.setattr(notes, "_delete_note", interrupted)
    with pytest.raises(RuntimeError):
        notes.apply(deletion["id"])
    monkeypatch.setattr(notes, "_delete_note", delete)
    notes.write_note("created.md", "Replacement by human", None)
    with pytest.raises(notes.Conflict, match="recreated"):
        notes.apply(deletion["id"])
    assert notes.read_note("created.md")["text"] == "Replacement by human"


@pytest.mark.parametrize("component", ["file", "parent", "archive"])
def test_delete_refuses_symlink_components(experiment, component):
    created = _applied_new_note("sub/created.md")
    deletion = notes.revert(created["id"])
    base = notes.root()
    if component == "file":
        target = base / "target.md"
        target.write_text(created["after_text"])
        (base / "sub/created.md").unlink()
        (base / "sub/created.md").symlink_to(target)
    elif component == "parent":
        (base / "sub").rename(base / "saved")
        (base / "sub").symlink_to(base / "saved", target_is_directory=True)
        target = base / "saved/created.md"
    else:
        target = base / "sub/created.md"
        (base / "other-archive").mkdir()
        (base / ".vis-deleted").symlink_to(
            base / "other-archive", target_is_directory=True
        )
    with pytest.raises((ValueError, OSError)):
        notes.apply(deletion["id"])
    assert target.read_text() == created["after_text"]
    assert notes.change(deletion["id"])["status"] == "proposed"


def test_restore_preserves_external_edit_and_refuses_symlink(experiment):
    created = _applied_new_note()
    deletion = notes.apply(notes.revert(created["id"])["id"])
    restore = notes.revert(deletion["id"])
    replacement = notes.write_note("created.md", "Human replacement", None)
    with pytest.raises(notes.Conflict):
        notes.apply(restore["id"])
    assert notes.read_note("created.md")["hash"] == replacement["hash"]
    notes.safe_path("created.md").unlink()
    target = notes.root() / "target.md"
    target.write_text(created["after_text"])
    (notes.root() / "created.md").symlink_to(target)
    with pytest.raises(ValueError, match="Symlink"):
        notes.apply(restore["id"])
    assert target.read_text() == created["after_text"]


def test_concurrent_delete_apply_only_one_succeeds(experiment):
    created = _applied_new_note()
    deletion = notes.revert(created["id"])

    def apply(_):
        try:
            return notes.apply(deletion["id"])["status"]
        except notes.Conflict:
            return "conflict"

    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(apply, range(2))) == ["applied", "conflict"]
    assert not notes.safe_path("created.md").exists()


def test_operation_migration_preserves_legacy_records(experiment):
    from visml.storage import uid

    identity = uid("change")
    with db(notes.workspace()) as conn:
        conn.execute("DROP TABLE vis_note_changes")
        conn.execute(
            "CREATE TABLE vis_note_changes(id TEXT PRIMARY KEY,path TEXT NOT NULL,base_hash TEXT,before_text TEXT,after_text TEXT NOT NULL,status TEXT NOT NULL,source TEXT NOT NULL,created_at REAL NOT NULL,applied_hash TEXT)"
        )
        conn.execute(
            "INSERT INTO vis_note_changes VALUES(?, 'legacy.md', NULL, NULL, 'Legacy', 'proposed', 'agent', 0, NULL)",
            (identity,),
        )
    assert notes.change(identity)["operation"] == "write"
    assert notes.apply(identity)["status"] == "applied"
    assert notes.propose("new.md", "New", None)["operation"] == "write"


def test_revert_never_deletes_unreviewed_legacy_apply_result(experiment):
    created = _applied_new_note()
    replacement = notes.write_note(
        "created.md", "Later human content", created["applied_hash"]
    )
    # Old apply code could record an external edit observed by its final read.
    with db(notes.workspace()) as conn:
        conn.execute(
            "UPDATE vis_note_changes SET applied_hash=? WHERE id=?",
            (replacement["hash"], created["id"]),
        )
    with pytest.raises(notes.Conflict, match="reviewed creation"):
        notes.revert(created["id"])
    assert notes.read_note("created.md")["text"] == "Later human content"


def test_agent_cannot_apply_forged_delete(experiment):
    created = _applied_new_note()
    deletion = notes.revert(created["id"])
    with db(notes.workspace()) as conn:
        conn.execute(
            "UPDATE vis_note_changes SET source='agent' WHERE id=?", (deletion["id"],)
        )
    with pytest.raises(ValueError, match="human deletion"):
        notes.apply(deletion["id"])
    assert notes.read_note("created.md")["hash"] == created["applied_hash"]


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
