"""Real temporary project SQLite and Markdown; no network or agent credentials."""

import importlib
import sqlite3
from concurrent.futures import ThreadPoolExecutor

import pytest

from visml import annotations as a
from visml import notes, research
from visml.storage import db

PROJECT = "test-project"
BASE = f"vis://{PROJECT}/run/r1/metric/train/loss"


@pytest.fixture
def page(experiment):
    return research.open_page(PROJECT, "train/loss", ["r1"])


def test_comment_crud_cas_restart_and_frozen_projection(page):
    comment = a.create_comment(PROJECT, page["id"], BASE + "@0..2", "Check the spike")
    assert comment["revision"] == 1
    frozen = a.comments_projection(PROJECT, page["id"])
    assert frozen == [comment]
    # Connections close after every call; reload simulates a fresh service module.
    importlib.reload(a)
    assert a.get_comment(PROJECT, comment["id"]) == comment
    changed = a.update_comment(PROJECT, comment["id"], 1, "Reviewed")
    assert changed["revision"] == 2
    assert frozen[0]["body"] == "Check the spike"
    with pytest.raises(notes.Conflict):
        a.update_comment(PROJECT, comment["id"], 1, "stale")
    with pytest.raises(notes.Conflict):
        a.delete_comment(PROJECT, comment["id"], 1)
    assert a.delete_comment(PROJECT, comment["id"], 2) == changed
    assert a.list_comments(PROJECT, page["id"]) == []
    with pytest.raises(FileNotFoundError):
        a.get_comment(PROJECT, comment["id"])


def test_comment_ownership_and_limits(page):
    targets = [
        BASE.replace(PROJECT, "other") + "@1",
        BASE.replace("r1/", "r2/") + "@1",
        BASE.replace("train/loss", "eval/avg%401") + "@1",
        BASE + "@final",
        BASE,
        f"vis://{PROJECT}/metric/train/loss@1",
    ]
    for target in targets:
        with pytest.raises(ValueError):
            a.create_comment(PROJECT, page["id"], target, "comment")
    with pytest.raises(FileNotFoundError):
        a.create_comment(PROJECT, "missing", BASE + "@1", "comment")
    with pytest.raises(FileNotFoundError):
        a.create_comment(PROJECT, page["id"], BASE + "@999", "comment")
    for body in ("", "  ", "x" * (a.MAX_BODY + 1)):
        with pytest.raises(ValueError):
            a.create_comment(PROJECT, page["id"], BASE + "@1", body)
    first = a.create_comment(PROJECT, page["id"], BASE + "@1", "first")
    second = a.create_comment(PROJECT, page["id"], BASE + "@2", "second")
    assert a.list_comments(PROJECT, page["id"], limit=1) == [first]
    assert a.list_comments(PROJECT, page["id"], limit=1, offset=1) == [second]
    for limit in (0, 201, True):
        with pytest.raises(ValueError):
            a.list_comments(PROJECT, page["id"], limit=limit)
    with pytest.raises(ValueError):
        a.list_comments(PROJECT, page["id"], offset=-1)
    with db(PROJECT) as conn:
        conn.execute("UPDATE vis_pages SET status='deleted' WHERE id=?", (page["id"],))
    with pytest.raises(FileNotFoundError):
        a.create_comment(PROJECT, page["id"], BASE + "@1", "comment")


def test_concurrent_cas_has_one_winner(page):
    comment = a.create_comment(PROJECT, page["id"], BASE + "@1", "original")

    def update(body):
        try:
            return a.update_comment(PROJECT, comment["id"], 1, body)
        except notes.Conflict:
            return None

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(update, ["one", "two"]))
    assert sum(result is not None for result in results) == 1
    assert a.get_comment(PROJECT, comment["id"])["revision"] == 2


def test_schema_preserves_caller_transaction():
    conn = sqlite3.connect(":memory:")
    conn.execute("BEGIN")
    a.ensure_schema(conn)
    a.ensure_schema(conn)
    assert conn.in_transaction
    conn.rollback()
    assert not conn.execute(
        "SELECT 1 FROM sqlite_master WHERE name='vis_comments'"
    ).fetchone()
    conn.close()


def test_point_dynamic_range_and_revision(experiment):
    for selector, expected in (
        ("0", 1),
        ("1", 0.5),
        ("final", 0.02),
        ("min", 0.02),
        ("max", 1),
    ):
        result = a.verify_reference(PROJECT, BASE + "@" + selector, expected)
        assert result["status"] == "verified"
        assert result["actual"] == expected
        with db(PROJECT) as conn:
            revision = conn.execute(
                "SELECT revision FROM vis_data_revisions WHERE run_id='r1'"
            ).fetchone()[0]
        assert result["revision"] == {"r1": revision}
    mismatch = a.verify_reference(PROJECT, BASE + "@1", 42)
    assert mismatch["status"] == "mismatch"
    assert mismatch["actual"] == 0.5
    assert mismatch["reason"]
    no_stat = a.verify_reference(PROJECT, BASE + "@0..1", 0.75)
    assert no_stat["status"] == "unverifiable"
    assert "never assume mean" in no_stat["reason"]
    for stat, expected in (
        ("mean", 0.75),
        ("sum", 1.5),
        ("count", 2),
        ("min", 0.5),
        ("max", 1),
    ):
        assert (
            a.verify_reference(PROJECT, BASE + "@0..1", expected, stat)["status"]
            == "verified"
        )


def test_dead_ambiguous_and_nonnumeric(experiment):
    for address in (
        BASE + "@999",
        BASE.replace("r1/", "missing/") + "@0",
        BASE.replace(PROJECT, "missing") + "@0",
        "not an address",
        f"vis://{PROJECT}/metric/train/loss@0",
    ):
        result = a.verify_reference(PROJECT, address, 1)
        assert result["status"] == "unverifiable"
        assert result["actual"] is None
        assert result["reason"]
    with db(PROJECT) as conn:
        conn.execute(
            "INSERT INTO metrics(run_id,run_name,step,timestamp,metrics,log_id) "
            "SELECT run_id,run_name,step,timestamp,metrics,'duplicate-log' FROM metrics WHERE run_id='r1' AND step=49 LIMIT 1"
        )
    for selector in ("49", "final"):
        result = a.verify_reference(PROJECT, BASE + "@" + selector, 0.02)
        assert result["status"] == "unverifiable"
        assert "Ambiguous" in result["reason"]
    # Range convention is explicitly observation-weighted, including duplicate steps.
    assert (
        a.verify_reference(PROJECT, BASE + "@49..49", 2, "count")["status"]
        == "verified"
    )
    with db(PROJECT) as conn:
        conn.execute(
            "UPDATE metrics SET metrics=? WHERE run_id='r1' AND step=0",
            ('{"train/loss":"NaN"}',),
        )
    assert a.verify_reference(PROJECT, BASE + "@0", 1)["status"] == "unverifiable"


def test_verification_budgets(experiment, monkeypatch):
    monkeypatch.setattr(a, "MAX_RECORDS", 2)
    result = a.verify_reference(PROJECT, BASE + "@max", 1)
    assert result["status"] == "unverifiable"
    assert "limit" in result["reason"]
    # Narrow point is still readable, and no sampled result is used as evidence.
    assert a.verify_reference(PROJECT, BASE + "@1", 0.5)["status"] == "verified"
    for expected in (True, "1%", "loss=1", float("nan")):
        assert (
            a.verify_reference(PROJECT, BASE + "@1", expected)["status"]
            == "unverifiable"
        )


def test_markdown_note_explicit_links_only(experiment):
    text = f"""---
project: {PROJECT}
---
Free prose 9999 is not a claim. [loss 123]({BASE}@0) is not numeric.
[1]({BASE}@0) [99]({BASE}@1)
[0.75]({BASE}@0..1 "statistic='mean'")
[0.75]({BASE}@0..1)
`[999]({BASE}@0)`
```md
[999]({BASE}@0)
```
![999]({BASE}@0)
[1](https://example.invalid/no-network)
"""
    path = notes.safe_path("claim.md")
    path.write_text(text)
    result = a.verify_note(PROJECT, "claim.md")
    assert result["note_hash"] == notes.sha(text)
    assert [r["status"] for r in result["results"]] == [
        "verified",
        "mismatch",
        "verified",
        "unverifiable",
    ]
    assert path.read_text() == text
    # More code/comment/literal forms must not become numerical assertions.
    literals = (
        f"    [999]({BASE}@0)\n"
        f"<!-- [999]({BASE}@0) -->\n"
        f"\\[999]({BASE}@0)\n"
        f"~~~md\n[999]({BASE}@0)\n"  # Unclosed fence is still code.
    )
    path.write_text(text + literals)
    assert len(a.verify_note(PROJECT, "claim.md")["results"]) == 4
    path.write_text(text)
    structured = a.verify_note(
        PROJECT,
        "claim.md",
        [{"address": BASE + "@0..1", "expected": 0.75, "statistic": "mean"}],
    )
    assert structured["results"][0]["status"] == "verified"
    with pytest.raises(ValueError):
        a.verify_note(PROJECT, "claim.md", [{}] * (a.MAX_REQUESTS + 1))
    with pytest.raises(ValueError):
        a.verify_note(PROJECT, "claim.md", [{}])
    path.write_text("\n".join([f"[1]({BASE}@0)"] * (a.MAX_REQUESTS + 1)))
    with pytest.raises(ValueError):
        a.verify_note(PROJECT, "claim.md")
    path.write_text("---\nproject: another\n---\n[1](" + BASE + "@0)")
    with pytest.raises(FileNotFoundError):
        a.verify_note(PROJECT, "claim.md")
    with pytest.raises(ValueError):
        a.verify_note(PROJECT, "../escape.md")
