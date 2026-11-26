"""Historical card resolution must not silently substitute current workspace code."""

import copy
import json
import subprocess

import pytest

from visml import research, tracking
from visml.storage import db

PROJECT = "test-project"
METRIC = "train/loss"


@pytest.fixture
def history(experiment, tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    repo.mkdir()

    def git(*args):
        return subprocess.run(
            ["git", "-C", str(repo), *args], check=True, capture_output=True, text=True
        ).stdout.strip()

    def commit(message):
        git("add", ".")
        git(
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@localhost",
            "commit",
            "-qm",
            message,
        )
        return git("rev-parse", "HEAD")

    git("init", "-q")
    (repo / "metric.py").write_text("def metric():\n    return 1\n")
    first = commit("initial")
    (repo / "unrelated.py").write_text("unrelated = 1\n")
    same = commit("unrelated")
    (repo / "metric.py").write_text("def metric():\n    return 2\n")
    changed = commit("metric changed")
    tracking.update_project(PROJECT, {"repo": str(repo)})
    provenance = {"commit": first, "dirty": False}
    original = tracking.run_detail

    def detail(project, rid):
        row = original(project, rid)
        row["provenance"] = dict(provenance)
        row["origins"] = [
            {"metric_key": METRIC, "file": str(repo / "metric.py"), "line": 2}
        ]
        return row

    monkeypatch.setattr(tracking, "run_detail", detail)
    payload = {
        "metric_key": METRIC,
        "commit": first,
        "sections": {
            "definition": "human proposal",
            "code": "metric.py",
            "chain": ["log"],
            "reading": "lower",
        },
        "citations": [{"file": "metric.py", "start_line": 1, "end_line": 2}],
    }
    return repo, first, same, changed, provenance, payload


def test_reuses_file_content_not_commit_and_skips_newest(history):
    repo, _, same, changed, source, payload = history
    old = research.card_propose(PROJECT, payload)
    source["commit"] = same
    assert research.card_for_run(PROJECT, METRIC, "r1")["card"]["id"] == old["id"]
    payload["commit"] = changed
    newer = research.card_propose(PROJECT, payload)
    selected = research.card_for_run(PROJECT, METRIC, "r1")
    assert selected["card"]["id"] == old["id"]
    assert selected["candidates"][0]["status"] == "changed"
    source["commit"] = changed
    assert research.card_for_run(PROJECT, METRIC, "r1")["card"]["id"] == newer["id"]
    # Neither HEAD nor uncommitted content may replace historical content.
    (repo / "metric.py").write_text("not historical\n")
    assert research.card_citation_content(PROJECT, old["id"], 0)["snippet"].endswith(
        "return 1"
    )


def test_selection_is_per_run(history, monkeypatch):
    _, _, _, changed, _, payload = history
    old = research.card_propose(PROJECT, payload)
    payload["commit"] = changed
    new = research.card_propose(PROJECT, payload)
    original = tracking.run_detail

    def detail(project, rid):
        if rid == "r2":
            row = original(project, "r1")
            row["id"] = rid
            row["provenance"]["commit"] = changed
            return row
        return original(project, rid)

    monkeypatch.setattr(tracking, "run_detail", detail)
    selected = research.card_selection(PROJECT, METRIC, ["r1", "r2"])
    assert selected["r1"]["card"]["id"] == old["id"]
    assert selected["r2"]["card"]["id"] == new["id"]


def test_corrupt_stored_citation_is_unverifiable(history):
    card = research.card_propose(PROJECT, history[-1])
    payload = card["payload"]
    payload["citations"][0]["blob_hash"] = "fake"
    with db(PROJECT) as conn:
        conn.execute(
            "UPDATE vis_metric_cards SET payload=? WHERE id=?",
            (json.dumps(payload), card["id"]),
        )
    assert research.card_for_run(PROJECT, METRIC, "r1")["status"] == "unverifiable"
    with pytest.raises(ValueError, match="hash mismatch"):
        research.card_citation_content(PROJECT, card["id"], 0)


def test_changed_files_require_real_proposal(history):
    _, _, _, changed, source, payload = history
    research.card_propose(PROJECT, payload)
    source["commit"] = changed
    result = research.card_for_run(PROJECT, METRIC, "r1")
    assert result["card"] is None
    assert "proposal" in result["reason"]
    assert len(research.cards(PROJECT)) == 1


@pytest.mark.parametrize(
    "patch,reason",
    [
        ({"commit": None}, "Unknown"),
        ({"dirty": None}, "Unknown"),
        ({"dirty": True}, "Dirty"),
        ({"mixed_source_history": True}, "Mixed"),
    ],
)
def test_uncertain_sources_are_not_fabricated(history, patch, reason):
    _, _, _, _, source, payload = history
    research.card_propose(PROJECT, payload)
    source.update(patch)
    result = research.card_for_run(PROJECT, METRIC, "r1")
    assert result["card"] is None and result["status"] == "unverifiable"
    assert reason in result["reason"]
    origins = research.run_metric_sources(PROJECT, "r1", METRIC)
    assert origins["status"] == "unverifiable"
    assert "content" not in origins["origins"][0]


@pytest.mark.parametrize("deleted", [False, True])
def test_shortened_or_deleted_cited_file_is_changed(history, deleted):
    repo, _, _, _, source, payload = history
    card = research.card_propose(PROJECT, payload)
    if deleted:
        (repo / "metric.py").unlink()
    else:
        (repo / "metric.py").write_text("shortened = True\n")
    subprocess.run(
        ["git", "-C", str(repo), "add", "-A"], check=True, capture_output=True
    )
    subprocess.run(
        [
            "git",
            "-C",
            str(repo),
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@localhost",
            "commit",
            "-qm",
            "shorten or delete",
        ],
        check=True,
        capture_output=True,
    )
    source["commit"] = subprocess.run(
        ["git", "-C", str(repo), "rev-parse", "HEAD"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    result = research.card_applicability(PROJECT, card["id"], "r1")
    assert result["status"] == "changed" and result["changed"] == ["metric.py"]


def test_missing_run_repo_and_commit(history):
    _, _, _, _, source, payload = history
    card = research.card_propose(PROJECT, payload)
    with pytest.raises(FileNotFoundError, match="Run not found"):
        research.card_for_run(PROJECT, METRIC, "absent")
    source["commit"] = "f" * 40
    assert (
        research.card_applicability(PROJECT, card["id"], "r1")["status"]
        == "unverifiable"
    )
    tracking.update_project(PROJECT, {"repo": None})
    assert research.card_for_run(PROJECT, METRIC, "r1")["status"] == "unverifiable"
    with pytest.raises(ValueError, match="repository"):
        research.card_citation_content(PROJECT, card["id"], 0)


@pytest.mark.parametrize(
    "bad",
    [
        None,
        [],
        {},
        {"sections": []},
        {"sections": {"definition": "d"}},
        {"sections": {"definition": " ", "code": "c", "chain": ["x"], "reading": "r"}},
        {
            "sections": {
                "definition": "d",
                "code": "c",
                "chain": [False],
                "reading": "r",
            }
        },
        {"metric_key": False},
        {"commit": 12},
        {"unexpected": True},
        {"citations": "metric.py"},
        {"citations": []},
        {"citations": [None]},
        {"citations": [{"file": "metric.py"}]},
        {"citations": [{"file": "../metric.py", "start_line": 1, "end_line": 2}]},
        {"citations": [{"file": "/metric.py", "start_line": 1, "end_line": 2}]},
        {"citations": [{"file": "metric.py", "start_line": True, "end_line": 2}]},
        {"citations": [{"file": "metric.py", "start_line": 1, "end_line": 999}]},
        {
            "citations": [
                {"file": "metric.py", "start_line": 1, "end_line": 2, "snippet": "fake"}
            ]
        },
    ],
)
def test_strict_proposal_validation(history, bad):
    payload = copy.deepcopy(history[-1])
    if isinstance(bad, dict) and bad:
        payload.update(bad)
    else:
        payload = bad
    with pytest.raises(ValueError):
        research.card_propose(PROJECT, payload)
    assert research.cards(PROJECT) == []


def test_context_per_run_selection_origins_and_analysis_status(history):
    _, first, _, changed, _, payload = history
    old = research.card_propose(PROJECT, payload)
    page = research.open_page(PROJECT, METRIC, ["r1"])
    snap = research.compile_context(PROJECT, page["id"], "Explain this metric")
    frozen = snap["payload"]
    assert frozen["cards"] == [old["id"]]
    assert frozen["card_selection"]["r1"]["card_id"] == old["id"]
    code = next(b["content"] for b in frozen["blocks"] if b["kind"] == "code")
    assert (
        code["runs"][0]["metric_sources"]["origins"][0]["content"]["snippet"]
        == "    return 1"
    )
    point = frozen["data"]["series"][0]["points"][0]
    analysis = research.analysis_propose(
        PROJECT,
        {
            "page_id": page["id"],
            "snapshot_id": snap["id"],
            "conclusion": "Observed",
            "evidence": [
                {
                    "run_id": "r1",
                    "metric_key": METRIC,
                    "record_id": point["record_id"],
                    "value": point["y"],
                }
            ],
            "uncertainty": ["not causal"],
            "next": ["inspect"],
        },
    )
    payload["commit"] = changed
    research.card_propose(PROJECT, payload)
    assert not research.analysis_status(PROJECT, analysis["id"])["stale"]
    # An applicable new proposal does change the run's chosen card.
    payload["commit"] = first
    research.card_propose(PROJECT, payload)
    assert research.analysis_status(PROJECT, analysis["id"])["stale"]
    assert research.snapshot(PROJECT, snap["id"])["payload"] == frozen
    # Old snapshots without a per-run receipt remain readable.
    legacy = copy.deepcopy(frozen)
    del legacy["card_selection"]
    with db(PROJECT) as conn:
        conn.execute(
            "UPDATE vis_context_snapshots SET payload=? WHERE id=?",
            (json.dumps(legacy), snap["id"]),
        )
    assert research.analysis_status(PROJECT, analysis["id"])["stale"]
