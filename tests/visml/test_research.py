import json
import subprocess
from concurrent.futures import ThreadPoolExecutor

import pytest

from visml import notes, research, tracking
from visml.storage import db, emit


def test_page_dedup_history_cas(experiment):
    p = research.open_page("test-project", "train/loss", ["r1"])
    again = research.open_page("test-project", "train/loss", ["r1", "r1"])
    assert p["id"] == again["id"]
    closed = research.update_page(
        "test-project", p["id"], p["revision"], status="closed"
    )
    assert closed["status"] == "closed"
    with pytest.raises(notes.Conflict):
        research.open_page("test-project", "train/loss", ["r1"])
    restored = research.open_page(
        "test-project", "train/loss", ["r1"], choice="restore"
    )
    assert restored["id"] == p["id"] and restored["thread_id"] == p["thread_id"]
    with pytest.raises(notes.Conflict):
        research.update_page("test-project", p["id"], p["revision"], view={})


def test_page_concurrent_dedup(experiment):
    with ThreadPoolExecutor(4) as pool:
        pages = list(
            pool.map(
                lambda _: research.open_page("test-project", "train/loss", ["r1"]),
                range(4),
            )
        )
    assert len({p["id"] for p in pages}) == 1


def test_snapshot_frozen_and_evidence(experiment):
    p = research.open_page(
        "test-project", "train/loss", ["r1"], view={"selection": [10, 20]}
    )
    snap = research.compile_context("test-project", p["id"], "Judge this region")
    frozen = research.snapshot("test-project", snap["id"])
    assert frozen["hash"] == snap["hash"]
    point = snap["payload"]["data"]["series"][0]["points"][0]
    payload = {
        "page_id": p["id"],
        "snapshot_id": snap["id"],
        "conclusion": "Loss decreased",
        "evidence": [
            {
                "run_id": "r1",
                "metric_key": "train/loss",
                "step": point["step"],
                "value": point["y"],
            }
        ],
        "uncertainty": ["one seed"],
        "next": ["repeat"],
    }
    analysis = research.analysis_propose("test-project", payload)
    assert not research.analysis_status("test-project", analysis["id"])["stale"]
    with db("test-project") as conn:
        conn.execute(
            "UPDATE metrics SET metrics=? WHERE step=10",
            (json.dumps({"train/loss": 9}),),
        )
    assert research.analysis_status("test-project", analysis["id"])["stale"]
    assert (
        research.snapshot("test-project", snap["id"])["payload"]["data"]
        == snap["payload"]["data"]
    )
    payload["evidence"][0]["value"] = 99
    with pytest.raises(ValueError, match="mismatch"):
        research.analysis_propose("test-project", payload)


def test_invalid_reference_not_silently_dropped(experiment):
    p = research.open_page("test-project", "train/loss", ["r1"])
    with pytest.raises(FileNotFoundError):
        research.compile_context(
            "test-project", p["id"], "hi", references=["vis://test-project/run/missing"]
        )


def test_context_budget_and_no_diff_leak(experiment):
    tracking.update_project("test-project", {"brief": "x" * 100000})
    p = research.open_page("test-project", "train/loss", ["r1"])
    snap = research.compile_context("test-project", p["id"], "hello")
    assert snap["payload"]["budget"]["actual_bytes"] <= 48000
    assert any(b.get("truncated") for b in snap["payload"]["blocks"])
    code = next(b for b in snap["payload"]["blocks"] if b["kind"] == "code")
    assert "diff" not in code["content"]["runs"][0]


def test_event_seq_concurrent(experiment):
    p = research.open_page("test-project", "train/loss", ["r1"])

    def write(i):
        with db("test-project") as conn:
            emit(conn, p["thread_id"], "test", {"i": i})

    with ThreadPoolExecutor(8) as pool:
        list(pool.map(write, range(30)))
    events = research.events("test-project", p["thread_id"])
    assert [e["seq"] for e in events] == list(range(1, 31))


def test_metric_card_code_validation(experiment, tmp_path):
    repo = tmp_path / "repo"
    repo.mkdir()
    (repo / "reward.py").write_text("def reward():\n    return 1\n")

    def git(*args):
        return subprocess.run(
            ["git", "-C", str(repo), *args], capture_output=True, text=True, check=True
        ).stdout.strip()

    git("init", "-q")
    git("add", "reward.py")
    git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@localhost",
        "commit",
        "-qm",
        "initial",
    )
    commit = git("rev-parse", "HEAD")
    tracking.update_project("test-project", {"repo": str(repo)})
    payload = {
        "metric_key": "train/loss",
        "commit": commit,
        "sections": {"definition": "d", "code": "c", "chain": ["log"], "reading": "r"},
        "citations": [{"file": "reward.py", "start_line": 1, "end_line": 2}],
    }
    card = research.card_propose("test-project", payload)
    assert card["payload"]["citations"][0]["snippet"].endswith("return 1")
    payload["citations"][0]["end_line"] = 99
    with pytest.raises(ValueError, match="lines"):
        research.card_propose("test-project", payload)
    payload["citations"][0]["file"] = "../secrets"
    with pytest.raises(ValueError):
        research.card_propose("test-project", payload)


def test_note_cas_proposals_undo():
    text = (
        "# Human heading\n\n<!-- visml:agent:start -->\nold\n<!-- visml:agent:end -->\n"
    )
    first = notes.write_note("notes/research.md", text, None)
    with pytest.raises(notes.Conflict):
        notes.write_note("notes/research.md", "bad", None)
    proposal = notes.propose(
        "notes/research.md", text.replace("old", "new"), first["hash"]
    )
    assert "-old" in proposal["diff"] and "+new" in proposal["diff"]
    assert notes.read_note("notes/research.md")["text"] == text
    applied = notes.apply(proposal["id"])
    assert applied["status"] == "applied"
    assert notes.read_note("notes/research.md")["text"] == text.replace("old", "new")
    undo = notes.revert(proposal["id"])
    notes.apply(undo["id"])
    assert notes.read_note("notes/research.md")["text"] == text


def test_agent_cannot_overwrite_human_or_stale_file():
    current = notes.write_note("n.md", "# Human\n", None)
    with pytest.raises(ValueError, match="Agent"):
        notes.propose("n.md", "# Agent replaced human\n", current["hash"])
    p = notes.propose("new.md", "# New\n", None)
    notes.write_note("new.md", "# Someone else\n", None)
    with pytest.raises(notes.Conflict):
        notes.apply(p["id"])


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
