"""Offline SDK/SQLite tests: no remote provider and no mocked metric authority."""

import json
from typing import cast

import pytest

import trackio
from visml import maintenance, notes, research
from visml import note_evidence as ne
from visml.storage import db, emit

PROJECT = "note-evidence"


@pytest.fixture
def frozen(monkeypatch):
    # Neutralize caller credentials/routing; exercise the real local SDK backend.
    import os

    for key in list(os.environ):
        if key.startswith(("VISML_", "HF_", "WANDB_", "TRACKIO_")) and key not in (
            "TRACKIO_DIR",
            "TRACKIO_STORAGE_MODE",
        ):
            monkeypatch.delenv(key, raising=False)
    run = trackio.init(project=PROJECT, id="a", auto_log_cpu=False, auto_log_gpu=False)
    for step, value in enumerate([0.72, 0.75, 0.75, 0.8, 0.70]):
        run.log({"score": value}, step=step)
    run.finish()
    page = research.open_page(PROJECT, "score", ["a"])
    snap = research.compile_context(PROJECT, page["id"], "compare")
    return page, snap


def point_binding(snap, step, **position):
    point = next(
        p for p in snap["payload"]["data"]["series"][0]["points"] if p["step"] == step
    )
    return {
        **position,
        "run_id": "a",
        "metric_key": "score",
        "statistic": "point",
        "record_id": point["record_id"],
    }


def turn(page, snap, text, status="completed", identity="t1"):
    with db(PROJECT) as conn:
        conn.execute(
            "INSERT INTO vis_turns VALUES(?,?,?,?,?,?,?,?)",
            (identity, page["thread_id"], identity, snap["id"], status, "fake", 1, 2),
        )
        # Tool and thought numbers must not enter the saved answer.
        emit(
            conn,
            page["thread_id"],
            "acp.agent_thought_chunk",
            {"content": {"type": "text", "text": "999"}},
            identity,
        )
        for part in [text[:5], text[5:]]:
            emit(
                conn,
                page["thread_id"],
                "acp.agent_message_chunk",
                {"content": {"type": "text", "text": part}},
                identity,
            )
    return identity


def test_unique_exact_percent_scientific_and_receipts(frozen):
    _, snap = frozen
    result = ne.cite_text(PROJECT, snap["id"], "score 0.72, 72%, 7.2e-1")
    assert result["complete"]
    assert len(result["report"]["tokens"]) == 3
    for token in result["report"]["tokens"]:
        receipt = token["receipt"]
        assert receipt["statistic"] == "point"
        assert receipt["record_id"]
        assert receipt["receipt_address"] == "main"
        assert receipt["query"]["x_axis"] == "step"
        assert f"vis://{PROJECT}/context/{snap['id']}" in result["text"]


def test_no_semantic_guess_repetition_and_bindings(frozen):
    _, snap = frozen
    result = ne.cite_text(PROJECT, snap["id"], "0.72 volunteers; score 0.75 and 0.75")
    assert [t["status"] for t in result["report"]["tokens"]] == [
        "unverifiable",
        "ambiguous",
        "ambiguous",
    ]
    text = "score 0.75 then 75%"
    bindings = [
        point_binding(snap, 1, ordinal=0),
        point_binding(snap, 2, span=[16, 19]),
    ]
    result = ne.cite_text(PROJECT, snap["id"], text, bindings=bindings)
    assert result["complete"]
    assert (
        result["report"]["tokens"][0]["receipt"]["record_id"]
        != result["report"]["tokens"][1]["receipt"]["record_id"]
    )


def test_binding_validation_and_no_rounding(frozen):
    _, snap = frozen
    for binding in [
        {"ordinal": True, "run_id": "a"},
        {"span": [0, 1], "run_id": "a"},
        {"ordinal": 0, "snapshot_id": "other", "run_id": "a"},
        {"ordinal": 0, "bogus": 1},
        {"ordinal": 0},
    ]:
        with pytest.raises(ValueError):
            ne.cite_text(
                PROJECT, snap["id"], "score 0.72", bindings=[cast(ne.Binding, binding)]
            )
    result = ne.cite_text(
        PROJECT,
        snap["id"],
        "score 0.72000001",
        bindings=[point_binding(snap, 0, ordinal=0)],
    )
    assert not result["complete"]
    result = ne.cite_text(
        PROJECT,
        snap["id"],
        "score 0.75",
        bindings=[{"ordinal": 0, "run_id": "missing"}],
    )
    assert not result["complete"]


def test_exclusions_existing_links_and_arithmetic(frozen):
    _, snap = frozen
    result = ne.cite_text(
        PROJECT,
        snap["id"],
        "`score 0.72`\n```\nscore 0.75\n```\n2025-01-02 v1.2.3 https://x/0.72\n1. score [0.72](https://wrong/123)",
    )
    assert result["complete"]
    assert len(result["report"]["tokens"]) == 1
    assert "https://wrong" not in result["text"]
    assert {e["reason"] for e in result["report"]["excluded"]} >= {
        "code",
        "date",
        "list_marker",
        "url",
    }
    result = ne.cite_text(PROJECT, snap["id"], "score 0.75-0.72=0.03")
    assert not result["complete"]
    assert all(
        t["reason"] == "derived_arithmetic_not_supported"
        for t in result["report"]["tokens"]
    )


def test_persisted_answer_pending_proposal_and_history(frozen):
    page, snap = frozen
    identity = turn(page, snap, "score 0.72")
    # Current data is no longer the frozen source.
    with db(PROJECT) as conn:
        conn.execute("UPDATE metrics SET metrics=?", (json.dumps({"score": 99}),))
    result = ne.save_answer_note(PROJECT, page["thread_id"], identity, "answer.md")
    assert result["saved"] and result["complete"]
    assert '"value": 99' not in result["text"]
    assert '"value": 0.72' in result["text"]
    assert not notes.safe_path("answer.md").exists()
    assert result["proposal"]


def test_incomplete_preview_opt_in_warning_and_partial(frozen):
    page, snap = frozen
    identity = turn(page, snap, "score 0.75, unknown 123")
    kwargs = dict(
        project=PROJECT,
        thread_id=page["thread_id"],
        turn_id=identity,
        path="warning.md",
    )
    assert not ne.save_answer_note(**kwargs)["saved"]
    assert not ne.save_answer_note(**kwargs, require_complete=False)["saved"]
    assert not ne.save_answer_note(
        **kwargs, preview=True, require_complete=False, allow_unverified=True
    )["saved"]
    result = ne.save_answer_note(
        **kwargs, require_complete=False, allow_unverified=True
    )
    assert result["saved"] and result["text"].startswith("> **WARNING")
    with db(PROJECT) as conn:
        conn.execute("UPDATE vis_turns SET status='cancelled' WHERE id=?", (identity,))
    with pytest.raises(ValueError, match="Partial"):
        ne.save_answer_note(**kwargs)
    result = ne.save_answer_note(
        **kwargs, allow_partial=True, allow_unverified=True, require_complete=False
    )
    assert result["partial"] == "cancelled" and "PARTIAL AGENT ANSWER" in result["text"]


def test_scope_missing_snapshot_empty_and_limits(frozen):
    page, snap = frozen
    identity = turn(page, snap, "score 0.72")
    with pytest.raises(ValueError, match="Turn not found"):
        ne.save_answer_note(PROJECT, "other", identity, "a.md")
    with pytest.raises(ValueError):
        ne.cite_text(PROJECT, snap["id"], "x" * (ne.MAX_TEXT + 1))
    with pytest.raises(ValueError, match="tokens"):
        ne.cite_text(PROJECT, snap["id"], "1 " * (ne.MAX_TOKENS + 1))
    with db(PROJECT) as conn:
        conn.execute(
            "UPDATE vis_turns SET snapshot_id='missing' WHERE id=?", (identity,)
        )
    with pytest.raises(FileNotFoundError):
        ne.save_answer_note(PROJECT, page["thread_id"], identity, "a.md")
    with db(PROJECT) as conn:
        conn.execute(
            "UPDATE vis_turns SET snapshot_id=?, status='running' WHERE id=?",
            (snap["id"], identity),
        )
    with pytest.raises(ValueError, match="active"):
        ne.save_answer_note(PROJECT, page["thread_id"], identity, "a.md")


def test_analysis_all_fields_and_untrusted_evidence(frozen):
    page, snap = frozen
    point = snap["payload"]["data"]["series"][0]["points"][0]
    analysis = research.analysis_propose(
        PROJECT,
        {
            "page_id": page["id"],
            "snapshot_id": snap["id"],
            "conclusion": "score 0.72",
            "uncertainty": "score 0.75",
            "next": "score 9.9",
            "evidence": [
                {
                    "run_id": "a",
                    "metric_key": "score",
                    "record_id": point["record_id"],
                    "value": point["y"],
                }
            ],
        },
    )
    result = ne.save_analysis_note(PROJECT, analysis["id"], "analysis.md")
    assert not result["saved"]
    assert [t["status"] for t in result["report"]["tokens"]] == [
        "verified",
        "verified",
        "ambiguous",
        "unverifiable",
    ]
    with pytest.raises(ValueError, match="not verified"):
        ne.cite_text(
            PROJECT,
            snap["id"],
            "score 0.72",
            evidence=[{"run_id": "a", "metric_key": "score", "value": 123}],
        )


def test_statistic_binding_and_query_range(frozen):
    page, _ = frozen
    research.update_page(
        PROJECT, page["id"], page["revision"], view={"selection": [0, 2]}
    )
    snap = research.compile_context(PROJECT, page["id"], "selected mean")
    stat = snap["payload"]["data"]["series"][0]["statistics"]["mean"]
    result = ne.cite_text(
        PROJECT,
        snap["id"],
        str(stat),
        bindings=[
            {
                "ordinal": 0,
                "run_id": "a",
                "metric_key": "score",
                "statistic": "mean",
                "receipt_address": "main",
            }
        ],
    )
    assert result["complete"]
    receipt = result["report"]["tokens"][0]["receipt"]
    assert receipt["statistic"] == "mean" and receipt["query"]["range"] == [0, 2]
    # No mean is misrepresented as a point selector or a difference address.
    assert receipt["address"].endswith("@0..2")
    assert "\"statistic='mean'\"" in result["text"]


def test_reference_receipt_disambiguation(frozen):
    page, _ = frozen
    address = f"vis://{PROJECT}/run/a/metric/score@0..1"
    snap = research.compile_context(
        PROJECT, page["id"], "references", references=[address]
    )
    result = ne.cite_text(PROJECT, snap["id"], "score 0.72")
    assert not result["complete"]
    binding = point_binding(snap, 0, ordinal=0)
    binding["receipt_address"] = address
    result = ne.cite_text(PROJECT, snap["id"], "score 0.72", bindings=[binding])
    assert result["complete"]
    receipt = result["report"]["tokens"][0]["receipt"]
    assert receipt["receipt_address"] == address
    assert receipt["query"]["range"] == [0, 1]


def test_other_snapshot_owner_empty_truncated_and_other_turn(frozen):
    page, snap = frozen
    identity = turn(page, snap, "score 0.72")
    turn(page, snap, "score 0.75", identity="t2")
    result = ne.save_answer_note(
        PROJECT, page["thread_id"], identity, "only-this-turn.md", preview=True
    )
    assert result["complete"] and len(result["report"]["tokens"]) == 1
    with db(PROJECT) as conn:
        conn.execute("UPDATE vis_pages SET thread_id='wrong' WHERE id=?", (page["id"],))
    with pytest.raises(ValueError, match="Snapshot"):
        ne.save_answer_note(PROJECT, page["thread_id"], identity, "wrong.md")
    with db(PROJECT) as conn:
        conn.execute(
            "UPDATE vis_pages SET thread_id=? WHERE id=?",
            (page["thread_id"], page["id"]),
        )
        conn.execute("DELETE FROM vis_thread_events WHERE turn_id=?", (identity,))
    with pytest.raises(ValueError, match="No persisted"):
        ne.save_answer_note(PROJECT, page["thread_id"], identity, "empty.md")
    with db(PROJECT) as conn:
        emit(
            conn,
            page["thread_id"],
            "acp.agent_message_chunk",
            {"truncated": True},
            identity,
        )
    with pytest.raises(ValueError, match="Truncated"):
        ne.save_answer_note(PROJECT, page["thread_id"], identity, "truncated.md")


def test_numeric_size_and_excluded_binding(frozen):
    _, snap = frozen
    result = ne.cite_text(PROJECT, snap["id"], "score 1e999999999999999999999%")
    assert not result["complete"]
    with pytest.raises(ValueError, match="span"):
        ne.cite_text(
            PROJECT, snap["id"], "`0.72`", bindings=[{"span": [1, 5], "run_id": "a"}]
        )
    binding = point_binding(snap, 0, ordinal=0)
    with pytest.raises(ValueError, match="Duplicate"):
        ne.cite_text(PROJECT, snap["id"], "0.72", bindings=[binding, binding])


def test_maintenance_no_metric_receipts_blocks_or_warns(frozen):
    session = maintenance.create_session(PROJECT)
    snap = maintenance.compile_context(PROJECT, session["id"], "Summarize progress")
    assert "data" not in snap["payload"]
    identity = turn(session, snap, "8 points; score 0.72")
    result = ne.save_answer_note(
        PROJECT, session["thread_id"], identity, "maintenance.md"
    )
    assert not result["complete"] and not result["saved"] and result["proposal"] is None
    assert result["report"]["frozen_candidate_count"] == 0
    assert {t["status"] for t in result["report"]["tokens"]} == {"unverifiable"}
    assert {t["reason"] for t in result["report"]["tokens"]} == {
        "no_frozen_metric_receipts"
    }
    result = ne.save_answer_note(
        PROJECT,
        session["thread_id"],
        identity,
        "maintenance.md",
        require_complete=False,
        allow_unverified=True,
    )
    assert result["saved"] and result["proposal"]
    assert result["text"].startswith("> **WARNING / 警告** UNVERIFIED NUMBERS")
    assert not notes.safe_path("maintenance.md").exists()


def test_maintenance_references_are_frozen_metric_authority(frozen):
    session = maintenance.create_session(PROJECT)
    address = f"vis://{PROJECT}/run/a/metric/score@0..2"
    snap = maintenance.compile_context(
        PROJECT, session["id"], "Compare results", references=[address]
    )
    assert "data" not in snap["payload"]
    identity = turn(session, snap, "score 0.72; 3 points")
    bindings: list[ne.Binding] = [
        {
            "ordinal": 0,
            "run_id": "a",
            "metric_key": "score",
            "statistic": "point",
            "receipt_address": address,
        },
        {
            "ordinal": 1,
            "run_id": "a",
            "metric_key": "score",
            "statistic": "count",
            "receipt_address": address,
        },
    ]
    with db(PROJECT) as conn:
        conn.execute("UPDATE metrics SET metrics=?", (json.dumps({"score": 99}),))
    result = ne.save_answer_note(
        PROJECT,
        session["thread_id"],
        identity,
        "maintenance-metrics.md",
        bindings=bindings,
    )
    assert result["saved"] and result["complete"]
    assert [t["receipt"]["value"] for t in result["report"]["tokens"]] == [0.72, 3]
    count = result["report"]["tokens"][1]["receipt"]
    assert count["address"].endswith("@0..2")
    assert count["query"]["range"] == [0, 2]
    assert "\"statistic='count'\"" in result["text"]
    assert count["context_address"] in result["text"]
    assert "CURRENT data" in result["text"]


def test_maintenance_owner_never_falls_back_to_colliding_page(frozen):
    page, _ = frozen
    session = maintenance.create_session(PROJECT)
    snap = maintenance.compile_context(PROJECT, session["id"], "Summarize")
    # Turn's thread has a page with the same ID, but not the maintenance owner.
    identity = turn(page, snap, "score 0.72")
    with db(PROJECT) as conn:
        conn.execute(
            "UPDATE vis_pages SET id=? WHERE id=?", (session["id"], page["id"])
        )
    with pytest.raises(ValueError, match="Snapshot"):
        ne.save_answer_note(PROJECT, page["thread_id"], identity, "wrong-owner.md")
    with db(PROJECT) as conn:
        conn.execute(
            "DELETE FROM vis_maintenance_sessions WHERE id=?", (session["id"],)
        )
    with pytest.raises(ValueError, match="Snapshot"):
        ne.save_answer_note(PROJECT, page["thread_id"], identity, "missing-owner.md")


def test_exact_count_not_number_of_sampled_points(frozen):
    run = trackio.init(
        project=PROJECT, id="many", auto_log_cpu=False, auto_log_gpu=False
    )
    for step in range(210):
        run.log({"score": step / 1000}, step=step)
    run.finish()
    page = research.open_page(PROJECT, "score", ["many"])
    snap = research.compile_context(PROJECT, page["id"], "How many observations?")
    series = snap["payload"]["data"]["series"][0]
    assert len(series["points"]) < series["statistics"]["count"] == 210
    result = ne.cite_text(
        PROJECT,
        snap["id"],
        "210 points",
        bindings=[
            {
                "ordinal": 0,
                "metric_key": "score",
                "run_id": "many",
                "statistic": "count",
            }
        ],
    )
    assert (
        result["complete"] and result["report"]["tokens"][0]["receipt"]["value"] == 210
    )
    result = ne.cite_text(
        PROJECT,
        snap["id"],
        "8 points",
        bindings=[
            {
                "ordinal": 0,
                "metric_key": "score",
                "run_id": "many",
                "statistic": "count",
            }
        ],
    )
    assert not result["complete"]


def test_non_step_statistics_do_not_encode_step_range(frozen):
    page, _ = frozen
    # Wall-time range is frozen as a query, never formatted as a step selector.
    updated = research.update_page(
        PROJECT,
        page["id"],
        page["revision"],
        view={"x_axis": "timestamp", "selection": [0, 99999999999999]},
    )
    snap = research.compile_context(PROJECT, updated["id"], "wall time")
    result = ne.cite_text(
        PROJECT,
        snap["id"],
        "5 points",
        bindings=[
            {"ordinal": 0, "metric_key": "score", "run_id": "a", "statistic": "count"}
        ],
    )
    assert result["complete"]
    receipt = result["report"]["tokens"][0]["receipt"]
    assert "@" not in receipt["address"] and receipt["query"]["x_axis"] == "timestamp"
    assert receipt["query"]["range"] == [0, 99999999999999]


def test_fractional_step_statistics_and_binding_contract(frozen):
    page, _ = frozen
    research.update_page(
        PROJECT, page["id"], page["revision"], view={"selection": [0.5, 2.5]}
    )
    snap = research.compile_context(PROJECT, page["id"], "fractional bounds")
    result = ne.cite_text(
        PROJECT,
        snap["id"],
        "2 points",
        bindings=[
            {"ordinal": 0, "run_id": "a", "metric_key": "score", "statistic": "count"}
        ],
    )
    assert result["complete"]
    receipt = result["report"]["tokens"][0]["receipt"]
    assert "@" not in receipt["address"] and receipt["query"]["range"] == [0.5, 2.5]
    for binding in [
        {"ordinal": 0, "run_id": []},
        {"ordinal": 0, "statistic": "sum"},
        {"ordinal": 0, "record_id": True},
    ]:
        with pytest.raises(ValueError):
            ne.cite_text(
                PROJECT, snap["id"], "2 points", bindings=[cast(ne.Binding, binding)]
            )
    with pytest.raises(ValueError, match="bounded list"):
        ne.cite_text(
            PROJECT,
            snap["id"],
            "2 points",
            bindings=cast(list[ne.Binding], {0: {"statistic": "count"}}),
        )
