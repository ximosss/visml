from __future__ import annotations

import os
from pathlib import Path

import numpy as np
import pytest
from PIL import Image as PILImage
from starlette.testclient import TestClient

import trackio
from visml import episodes, tables
from visml.app import create_app


@pytest.fixture
def multimodal_project(tmp_path):
    img_path = tmp_path / "sample.png"
    PILImage.new("RGB", (8, 8), color=(30, 120, 210)).save(img_path)

    gif_path = tmp_path / "clip.gif"
    f1 = PILImage.new("RGB", (8, 8), color=(255, 0, 0))
    f2 = PILImage.new("RGB", (8, 8), color=(0, 255, 0))
    f1.save(gif_path, save_all=True, append_images=[f2], duration=100, loop=0)

    sr = 8000
    tone = (0.2 * 32767 * np.sin(np.linspace(0, 1, 800))).astype(np.int16)

    for run_id, score_offset in (("r1", 0.0), ("r2", 0.15)):
        run = trackio.init(
            project="mm-proj",
            id=run_id,
            name=f"vision-{run_id}",
            auto_log_cpu=False,
            auto_log_gpu=False,
        )
        for step in (10, 20):
            tbl = trackio.Table(
                columns=["sample_id", "prompt", "output", "clip_score", "audio"],
                data=[
                    [
                        "s1",
                        "fox in snow",
                        trackio.Image(img_path, caption=f"{run_id}-s1-{step}"),
                        0.3 + score_offset + step / 1000.0,
                        trackio.Audio(
                            tone, sample_rate=sr, format="wav", caption="voice-s1"
                        ),
                    ],
                    [
                        "s2",
                        "animated loop",
                        trackio.Video(gif_path, caption=f"{run_id}-s2-{step}"),
                        0.4 + score_offset + step / 1000.0,
                        None,
                    ],
                ],
            )
            summary_tbl = trackio.Table(
                columns=["category", "f1", "count"],
                data=[
                    ["landscape", 0.82 + score_offset, 120],
                    ["portrait", 0.78 + score_offset, 80],
                ],
            )
            run.log(
                {
                    "eval/samples": tbl,
                    "eval/category_summary": summary_tbl,
                    "train/preview": trackio.Image(img_path, caption=f"preview-{step}"),
                    "train/loss": 1.0 - step / 100.0,
                },
                step=step,
            )
        run.finish()
    return "mm-proj"


def test_table_catalog_query_and_media_serving(multimodal_project):
    cat = tables.table_catalog(multimodal_project)
    keys = [entry["key"] for entry in cat]
    assert keys == ["eval/category_summary", "eval/samples", "train/preview"]

    summary_entry = cat[0]
    assert summary_entry["kind"] == "table"
    assert summary_entry["category"] == "summary"
    assert summary_entry["media_kinds"] == []

    eval_entry = cat[1]
    assert eval_entry["kind"] == "table"
    assert eval_entry["category"] == "sample"
    assert eval_entry["runs"] == ["r1", "r2"]
    assert eval_entry["count"] == 8
    assert set(eval_entry["media_kinds"]) == {"image", "audio"}
    assert eval_entry["steps_by_run"] == {"r1": [10, 20], "r2": [10, 20]}

    preview_entry = cat[2]
    assert preview_entry["kind"] == "media"
    assert preview_entry["category"] == "sample"
    assert preview_entry["media_kinds"] == ["image"]

    # Universal filter + server-side sort on tables/query
    filtered_tbl = tables.query_tables(
        multimodal_project,
        keys=["eval/samples"],
        filters=[
            {"field": "clip_score", "op": "gte", "value": "0.45"},
            {"field": "step", "op": "eq", "value": "20"},
        ],
        sort_by="clip_score",
        descending=True,
    )
    assert filtered_tbl["total"] == 2
    assert [r["cells"]["sample_id"] for r in filtered_tbl["items"]] == ["s2", "s1"]
    assert (
        filtered_tbl["items"][0]["cells"]["clip_score"]
        > filtered_tbl["items"][1]["cells"]["clip_score"]
    )

    # Query across multiple runs and verify GIF normalizes to image/gif
    res = tables.query_tables(
        multimodal_project,
        run_ids=["r1", "r2"],
        keys=["eval/samples"],
        search="animated",
    )
    assert res["total"] == 4
    assert res["steps"] == [10, 20]
    first_media = res["items"][0]["cells"]["output"]
    assert first_media["_type"] == "vis.media"
    assert first_media["kind"] == "image"
    assert first_media["mime"] == "image/gif"

    # Query audio cell and verify secure media byte serving over local HTTP
    audio_res = tables.query_tables(
        multimodal_project,
        run_ids=["r1"],
        keys=["eval/samples"],
        step=10,
        search="fox",
    )
    assert audio_res["total"] == 1
    audio_ref = audio_res["items"][0]["cells"]["audio"]
    assert audio_ref["kind"] == "audio"
    assert audio_ref["mime"] == "audio/wav"

    with TestClient(create_app(lock=False, allowed_hosts=["testserver"])) as client:
        # Untrusted cross-origin media access must be rejected (403)
        bad_origin = client.get(
            f"/api/vis/v1/projects/{multimodal_project}/media",
            params={"path": audio_ref["path"]},
            headers={"Origin": "https://evil.example"},
        )
        assert bad_origin.status_code == 403

        # Local media serving and table endpoints work without bearer tokens
        ok = client.get(
            f"/api/vis/v1/projects/{multimodal_project}/media",
            params={"path": audio_ref["path"]},
        )
        assert ok.status_code == 200
        assert ok.headers["content-type"].startswith("audio/wav")
        assert ok.headers["x-content-type-options"] == "nosniff"
        assert ok.content.startswith(b"RIFF")

        # HTTP catalog and query endpoints
        cat_resp = client.get(
            f"/api/vis/v1/projects/{multimodal_project}/tables/catalog",
        )
        assert cat_resp.status_code == 200
        assert [c["key"] for c in cat_resp.json()] == [
            "eval/category_summary",
            "eval/samples",
            "train/preview",
        ]

        q_resp = client.post(
            f"/api/vis/v1/projects/{multimodal_project}/tables/query",
            json={
                "run_ids": ["r1", "r2"],
                "keys": ["eval/samples"],
                "filters": None,
                "sort_by": "step",
                "descending": True,
                "limit": 2,
                "offset": 0,
            },
        )
        assert q_resp.status_code == 200
        q_body = q_resp.json()
        assert q_body["total"] == 8
        assert len(q_body["items"]) == 2


def test_media_endpoint_rejects_traversal_cross_project_and_symlinks(
    multimodal_project, tmp_path
):
    secret_file = tmp_path / "outside.png"
    secret_file.write_bytes(b"\x89PNG\r\n\x1a\n")

    media_proj_dir = Path(os.environ["TRACKIO_DIR"]) / "media" / multimodal_project
    media_proj_dir.mkdir(parents=True, exist_ok=True)
    symlink_path = media_proj_dir / "escape.png"
    symlink_path.symlink_to(secret_file)

    for bad_path in (
        "",
        "../outside.png",
        f"{multimodal_project}/../outside.png",
        "other-project/r1/0/a.png",
        f"{multimodal_project}/script.svg",
        f"{multimodal_project}/notes.txt",
    ):
        with pytest.raises(ValueError):
            tables.read_media(multimodal_project, bad_path)

    # Symlink pointing outside must be rejected (O_NOFOLLOW -> FileNotFoundError)
    with pytest.raises(FileNotFoundError):
        tables.read_media(multimodal_project, f"{multimodal_project}/escape.png")


def test_multimodal_vlm_episodes_and_freeform_scores(multimodal_project):
    detail = episodes.record_episode(
        multimodal_project,
        "r1",
        step=20,
        sample_id="vlm-q1",
        split="val",
        reward=None,
        scores={"wer": 0.042, "pass": True, "judge": "clean"},
        messages=[
            {
                "turn": 0,
                "role": "user",
                "content": [
                    {"type": "text", "text": "What is in this screenshot?"},
                    {
                        "type": "media",
                        "kind": "image",
                        "path": f"{multimodal_project}/r1/20/frame.png",
                        "mime": "image/png",
                        "caption": "browser viewport",
                    },
                ],
            },
            {
                "turn": 1,
                "role": "assistant",
                "content": "Let me crop the top-left corner.",
            },
        ],
        tool_events=[
            {
                "turn": 1,
                "type": "tool_call",
                "call_id": "crop-1",
                "name": "crop_image",
                "content": '{"box": [0, 0, 100, 100]}',
            },
            {
                "turn": 1,
                "type": "tool_result",
                "call_id": "crop-1",
                "name": "crop_image",
                "content": [
                    {"type": "text", "text": "Cropped region:"},
                    {
                        "type": "media",
                        "kind": "image",
                        "path": f"{multimodal_project}/r1/20/crop.png",
                    },
                ],
            },
        ],
    )
    fetched = episodes.get_episode(multimodal_project, detail["id"])
    assert fetched == detail
    assert fetched["scores"] == {"wer": 0.042, "pass": True, "judge": "clean"}

    # Record a second episode and verify universal search, filters, and dynamic scores.* sort
    episodes.record_episode(
        multimodal_project,
        "r2",
        step=30,
        sample_id="vlm-q2",
        split="val",
        reward=0.95,
        reward_components={"grounding": 0.92},
        scores={"wer": 0.015, "pass": True, "judge": "clean"},
        status="normal",
    )
    queried = episodes.list_episodes(
        multimodal_project,
        search="vlm-q",
        filters=[
            {"field": "scores.pass", "op": "eq", "value": "true"},
            {"field": "scores.wer", "op": "lte", "value": "0.05"},
        ],
        sort_by="scores.wer",
        descending=False,
    )
    assert queried["total"] == 2
    assert [ep["sample_id"] for ep in queried["items"]] == ["vlm-q2", "vlm-q1"]
    assert queried["items"][0]["scores"]["wer"] == 0.015
    assert fetched["num_turns"] == 2
    assert isinstance(fetched["messages"][0]["content"], list)
    assert fetched["tool_events"][1]["content"][1]["kind"] == "image"

    # Invalid multimodal parts and scores must still be rejected
    for bad_kwargs in (
        {"messages": [{"turn": 0, "role": "user", "content": []}]},
        {
            "messages": [
                {
                    "turn": 0,
                    "role": "user",
                    "content": [{"type": "media", "kind": "image"}],
                }
            ]
        },
        {
            "messages": [
                {
                    "turn": 0,
                    "role": "user",
                    "content": [
                        {"type": "media", "kind": "image", "path": "../escape.png"}
                    ],
                }
            ]
        },
        {"scores": {"bad": float("nan")}},
        {"scores": {"bad": [1, 2, 3]}},
    ):
        with pytest.raises(ValueError):
            episodes.record_episode(
                multimodal_project, "r1", step=25, sample_id="bad", **bad_kwargs
            )


def test_duplicate_step_row_id_lookup_and_reserved_column_names():
    run = trackio.init(
        project="dup-and-reserved-proj",
        id="r1",
        name="run-1",
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    run.log(
        {
            "samples": trackio.Table(
                columns=["uid", "key", "step", "run_id", "row_index"],
                data=[["original", "red", 999, "custom-run-a", 42]],
            )
        },
        step=7,
    )
    run.log(
        {
            "samples": trackio.Table(
                columns=["uid", "key", "step", "run_id", "row_index"],
                data=[["retry", "blue", 111, "custom-run-b", 5]],
            )
        },
        step=7,
    )
    run.finish()

    # Legacy query by (run_id, key, step, row_index) sees both duplicate-step rows (total=2)
    all_rows = tables.query_tables(
        "dup-and-reserved-proj",
        run_ids=["r1"],
        keys=["samples"],
        step=7,
        filters=[{"field": "meta:row_index", "op": "eq", "value": "0"}],
        limit=10,
    )
    assert all_rows["total"] == 2
    by_uid = {item["cells"]["uid"]: item for item in all_rows["items"]}
    assert set(by_uid) == {"original", "retry"}
    orig_id = by_uid["original"]["id"]
    retry_id = by_uid["retry"]["id"]
    assert orig_id != retry_id

    # Exact lookup by row_ids returns the exact row even when step and row_index match
    exact_retry = tables.query_tables(
        "dup-and-reserved-proj", row_ids=[retry_id], limit=1
    )
    assert exact_retry["total"] == 1
    assert exact_retry["items"][0]["cells"]["uid"] == "retry"

    exact_both = tables.query_tables(
        "dup-and-reserved-proj", row_ids=[retry_id, orig_id], limit=2
    )
    assert exact_both["total"] == 2
    assert {item["id"] for item in exact_both["items"]} == {orig_id, retry_id}

    # Exact lookup by record_id also disambiguates duplicate step
    exact_rec = tables.query_tables(
        "dup-and-reserved-proj",
        run_ids=["r1"],
        keys=["samples"],
        record_id=by_uid["retry"]["record_id"],
        step=7,
        limit=2,
    )
    assert exact_rec["total"] == 1
    assert exact_rec["items"][0]["id"] == retry_id

    # User columns named key / step / run_id / row_index filter & sort cleanly via cell:<name>
    blue_only = tables.query_tables(
        "dup-and-reserved-proj",
        keys=["samples"],
        filters=[{"field": "cell:key", "op": "eq", "value": "blue"}],
    )
    assert blue_only["total"] == 1
    assert blue_only["items"][0]["cells"]["uid"] == "retry"

    cell_step = tables.query_tables(
        "dup-and-reserved-proj",
        keys=["samples"],
        filters=[{"field": "cell:step", "op": "gt", "value": "500"}],
    )
    assert cell_step["total"] == 1
    assert cell_step["items"][0]["cells"]["uid"] == "original"

    cell_run_id = tables.query_tables(
        "dup-and-reserved-proj",
        keys=["samples"],
        filters=[{"field": "cell:run_id", "op": "eq", "value": "custom-run-b"}],
    )
    assert cell_run_id["total"] == 1
    assert cell_run_id["items"][0]["cells"]["uid"] == "retry"

    cell_row_index = tables.query_tables(
        "dup-and-reserved-proj",
        keys=["samples"],
        filters=[{"field": "cell:row_index", "op": "eq", "value": "42"}],
    )
    assert cell_row_index["total"] == 1
    assert cell_row_index["items"][0]["cells"]["uid"] == "original"

    # Sorting by cell:step sorts by user column (111 vs 999), not system step (both 7)
    sorted_asc = tables.query_tables(
        "dup-and-reserved-proj",
        keys=["samples"],
        sort_by="cell:step",
        descending=False,
    )
    assert [r["cells"]["uid"] for r in sorted_asc["items"]] == ["retry", "original"]

    # System metadata key filter still matches table name independently
    sys_key = tables.query_tables(
        "dup-and-reserved-proj",
        filters=[{"field": "key", "op": "eq", "value": "samples"}],
    )
    assert sys_key["total"] == 2
    sys_key_miss = tables.query_tables(
        "dup-and-reserved-proj",
        filters=[{"field": "meta:key", "op": "eq", "value": "blue"}],
    )
    assert sys_key_miss["total"] == 0

    # HTTP API contract accepts row_ids and cell: filters
    with TestClient(create_app(lock=False, allowed_hosts=["testserver"])) as client:
        resp = client.post(
            "/api/vis/v1/projects/dup-and-reserved-proj/tables/query",
            json={"row_ids": [retry_id], "limit": 1},
        )
        assert resp.status_code == 200
        assert resp.json()["items"][0]["cells"]["uid"] == "retry"

        resp_cell = client.post(
            "/api/vis/v1/projects/dup-and-reserved-proj/tables/query",
            json={
                "keys": ["samples"],
                "filters": [{"field": "cell:key", "op": "eq", "value": "blue"}],
            },
        )
        assert resp_cell.status_code == 200
        assert [r["cells"]["uid"] for r in resp_cell.json()["items"]] == ["retry"]
