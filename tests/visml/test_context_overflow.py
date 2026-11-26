import time

import pytest

from visml import maintenance, notes, research, tracking
from visml.address import resolve
from visml.storage import db, digest, dumps, uid


def test_every_trimmed_block_has_a_frozen_retrievable_address(experiment):
    identity = uid("context")
    originals = [
        {"kind": kind, "content": "x" * 20000}
        for kind in ("card", "notes", "ideas", "code")
    ]
    trimmed, overflow, total = research.budget_blocks(
        "test-project", identity, originals
    )
    assert total < 48000
    with db("test-project") as conn:
        payload = {"blocks": trimmed, "overflow_blocks": overflow}
        conn.execute(
            "INSERT INTO vis_context_snapshots VALUES(?,?,?,?,?)",
            (identity, "test-page", digest(payload), dumps(payload), time.time()),
        )
    for expected, block in zip(originals, trimmed):
        assert block["truncated"] and block["address"]
        assert resolve(block["address"])["data"] == expected
    with pytest.raises(FileNotFoundError):
        research.context_block("test-project", identity, 10)


def test_compile_overflow_brief_and_references_preserves_frozen_source(experiment):
    tracking.update_project("test-project", {"brief": "original" * 4000})
    notes.write_note("large.md", "Historical note\n" * 2000, None)
    page = research.open_page("test-project", "train/loss", ["r1"])
    snap = research.compile_context(
        "test-project",
        page["id"],
        "Review",
        references=["vis://test-project/note/large.md"],
    )
    by_kind = {block["kind"]: block for block in snap["payload"]["blocks"]}
    assert by_kind["brief"]["truncated"] and by_kind["references"]["truncated"]
    tracking.update_project("test-project", {"brief": "new"})
    original = resolve(by_kind["brief"]["address"])["data"]
    assert original["content"]["brief"] == "original" * 4000
    ref = resolve(by_kind["references"]["address"])["data"]["content"][0]
    assert ref["data"]["body"] == "Historical note\n" * 2000
    assert snap["payload"]["budget"]["actual_bytes"] <= 48000


def test_maintenance_overflow_is_retrievable_too(experiment):
    tracking.update_project("test-project", {"brief": "frozen" * 4000})
    session = maintenance.create_session("test-project")
    snap = maintenance.compile_context("test-project", session["id"], "Summarize")
    brief = next(
        block for block in snap["payload"]["blocks"] if block["kind"] == "brief"
    )
    assert brief["truncated"]
    assert resolve(brief["address"])["data"]["content"]["brief"] == "frozen" * 4000
