import asyncio
import json
import sys
from pathlib import Path

import pytest

from visml import research, tracking
from visml.storage import db, emit


def test_actual_acp_prompt_is_exact_preview(experiment, tmp_path):
    from visml.agents import AgentManager

    async def run():
        tracking.update_project("test-project", {"repo": str(tmp_path)})
        page = research.open_page("test-project", "train/loss", ["r1"])
        snap = research.compile_context(
            "test-project", page["id"], "frozen input", agent="test"
        )
        # More data/history after preview must not silently alter the actual submitted text.
        with db("test-project") as conn:
            conn.execute(
                "UPDATE metrics SET metrics=? WHERE run_id=? AND step=0",
                (json.dumps({"train/loss": 99}), "r1"),
            )
            emit(
                conn,
                page["thread_id"],
                "user.message",
                {"text": "arrived after preview", "snapshot_id": snap["id"]},
            )
        manager = AgentManager(
            {
                "test": {
                    "argv": [
                        sys.executable,
                        str(Path(__file__).with_name("fake_acp.py")),
                        "--prompt-hash",
                    ],
                    "allowed_roots": [str(tmp_path)],
                }
            }
        )
        turn = await manager.start(
            "test-project", page["thread_id"], snap["id"], "hash-check"
        )
        await manager.tasks[turn["id"]]
        actual = "".join(
            e["payload"]["content"]["text"]
            for e in research.events("test-project", page["thread_id"])
            if e["turn_id"] == turn["id"] and e["type"] == "acp.agent_message_chunk"
        )
        assert actual == snap["payload"]["prompt_hash"]

    asyncio.run(run())


def test_explicit_metric_receipt_and_stale_detection(experiment):
    page = research.open_page("test-project", "train/loss", ["r1"])
    address = "vis://test-project/run/r1/metric/eval/avg%401@10..20"
    snap = research.compile_context(
        "test-project", page["id"], "compare", references=[address]
    )
    referenced = snap["payload"]["references"][0]["data"]["series"][0]
    value = referenced["statistics"]["mean"]
    analysis = research.analysis_propose(
        "test-project",
        {
            "page_id": page["id"],
            "snapshot_id": snap["id"],
            "conclusion": "checked",
            "evidence": [
                {
                    "run_id": "r1",
                    "metric_key": "eval/avg@1",
                    "statistic": "mean",
                    "value": value,
                    "receipt_address": address,
                }
            ],
            "uncertainty": ["one seed"],
            "next": ["repeat"],
        },
    )
    assert analysis["payload"]["evidence"][0]["query"]["range"] == [10, 20]
    assert analysis["payload"]["marks"][0]["range"] == [10, 20]
    assert not research.analysis_status("test-project", analysis["id"])["stale"]
    with db("test-project") as conn:
        conn.execute(
            "UPDATE metrics SET metrics=? WHERE step=10",
            (json.dumps({"eval/avg@1": 0.99}),),
        )
    assert research.analysis_status("test-project", analysis["id"])["stale"]


@pytest.mark.parametrize(
    "view",
    [
        {"x_axis": "unknown"},
        {"selection": [20, 10]},
        {"selection": [1]},
        {"smooth": 1.0},
    ],
)
def test_invalid_view_rejected(experiment, view):
    with pytest.raises(ValueError):
        research.open_page("test-project", "train/loss", ["r1"], view=view)


def test_config_filename_dotted_keys():
    row = {
        "config": {"prime_rl": {"orchestrator.json": {"model": {"name": "Qwen3"}}}},
        "summary": {},
    }
    assert (
        tracking.field(row, "config.prime_rl.orchestrator.json.model.name") == "Qwen3"
    )
