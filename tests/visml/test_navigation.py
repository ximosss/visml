"""Tests for canonical vis:// address parsing/resolution and project context search."""

from __future__ import annotations

import pytest

import trackio
from visml import address, context_index, episodes, ideas, notes, tracking


def test_parse_and_resolve_all_supported_address_kinds(experiment):
    run = trackio.init(
        project="test-project",
        id="r_nav",
        config={"lr": 3e-4},
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    run.log(
        {
            "eval/avg@1": 0.75,
            "eval/table": trackio.Table(columns=["q", "score"], data=[["q1", 1.0]]),
        },
        step=2,
    )
    run.finish()

    group = tracking.groups("test-project")[0]
    ep = episodes.record_episode(
        "test-project", "r1", step=4, sample_id="question-42", reward=0.7
    )
    note = notes.write_note(
        "projects/test-project/notes/nav.md",
        "---\ntitle: Nav Note\n---\n\nloss note\n",
        force=True,
    )
    card = ideas.create_card("test-project", title="Nav Idea", hypothesis="Check nav")

    # Canonical encoding preserves '/' and percent-encodes '@' in metric names
    addr = address.metric_address("test-project", "eval/avg@1", run_id="r_nav")
    assert addr == "vis://test-project/run/r_nav/metric/eval/avg%401"

    assert address.resolve("vis://test-project/run/r_nav")["kind"] == "run"
    assert address.resolve(f"vis://test-project/group/{group['id']}")["kind"] == "group"
    assert address.resolve(addr)["kind"] == "run_metric"
    assert address.resolve("vis://test-project/run/r_nav/config/lr")[
        "data"
    ] == pytest.approx(3e-4)
    assert address.resolve("vis://test-project/table/eval/table")["kind"] == "table"
    assert address.resolve(f"vis://test-project/note/{note['path']}")["kind"] == "note"
    assert address.resolve(f"vis://test-project/idea/{card['path']}")["kind"] == "idea"

    ep_resolved = address.resolve(f"vis://test-project/run/r1/episode/{ep['id']}")
    assert ep_resolved["kind"] == "episode" and ep_resolved["data"]["id"] == ep["id"]

    # Context search finds episodes, tables, notes, ideas, and metrics
    found_ep = context_index.search("test-project", "question-42", kinds=["episode"])
    assert found_ep["items"][0]["address"].endswith(ep["id"])
    found_tbl = context_index.search("test-project", "eval/table", kinds=["table"])
    assert any(item["address"].endswith("eval/table") for item in found_tbl["items"])
    found_note = context_index.search("test-project", "Nav Note", kinds=["note"])
    assert found_note["items"]
    found_idea = context_index.search("test-project", "Nav Idea", kinds=["idea"])
    assert found_idea["items"]


@pytest.mark.parametrize(
    "bad",
    [
        "https://example.com/run/r1",
        "vis://test-project/run/r1?query=1",
        "vis://test-project/run/r1/metric/loss@10..5",
        "vis://test-project/run/r1/metric/loss@bogus",
        "vis://test-project/unknown/foo",
        "vis://test-project/run/r1/metric/bad%zz",
    ],
)
def test_parse_rejects_invalid_addresses(bad):
    with pytest.raises(ValueError):
        address.parse(bad)
