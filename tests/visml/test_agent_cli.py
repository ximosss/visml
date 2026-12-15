"""Tests for the external-agent `vis` CLI, project overview, and open direct Markdown writes."""

from __future__ import annotations

import json

import pytest
from starlette.testclient import TestClient

import trackio
from visml import cli, episodes, notes
from visml.app import create_app


@pytest.fixture
def api():
    with TestClient(create_app(lock=False, allowed_hosts=["testserver"])) as client:
        yield client


def test_project_overview_and_direct_open_writes_http(experiment, api):
    prefix = "/api/vis/v1/projects/test-project"
    # Direct note write without expected_hash
    written = api.put(
        "/api/vis/v1/notes/projects/test-project/notes/findings.md",
        json={"text": "# Findings\n\nDirect write works.\n"},
    )
    assert written.status_code == 200, written.text

    # Overwrite directly again (no permission walls or region locks)
    overwritten = api.put(
        "/api/vis/v1/notes/projects/test-project/notes/findings.md",
        json={"text": "# Findings\n\nUpdated directly.\n"},
    )
    assert overwritten.status_code == 200, overwritten.text
    assert (
        api.get("/api/vis/v1/notes/projects/test-project/notes/findings.md").json()[
            "text"
        ]
        == "# Findings\n\nUpdated directly.\n"
    )

    # Create idea and directly update status/conclusion without expected_hash
    card = api.post(
        prefix + "/ideas", json={"title": "Direct idea", "hypothesis": "Works"}
    ).json()
    assert "visml:agent:start" not in card["text"]
    updated = api.patch(
        "/api/vis/v1/ideas/properties",
        json={"path": card["path"], "patch": {"status": "done", "conclusion": "Done!"}},
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["frontmatter"]["status"] == "done"

    # Overview snapshot reflects runs, metrics, ideas, notes
    overview = api.get(prefix + "/overview").json()
    assert overview["project"]["id"] == "test-project"
    assert "train/loss" in overview["metric_keys"]
    assert overview["counts"]["runs"] >= 1
    assert overview["counts"]["ideas"] == 1
    assert overview["counts"]["notes"] >= 1

    # Removed pages/context-packs/cards/verify routes return 404
    assert api.get(prefix + "/pages").status_code == 404
    assert api.get(prefix + "/context-packs").status_code == 404
    assert api.get(prefix + "/context-basket").status_code == 404
    assert api.get(prefix + "/cards").status_code == 404
    assert api.post(prefix + "/notes/verify", json={"path": "a.md"}).status_code == 404
    assert "code_map" not in overview

    # Batch group membership update & group deletion
    grp = api.post(
        prefix + "/groups",
        json={"name": "batch-grp", "objective_metric": "train/loss", "goal": "min"},
    )
    assert grp.status_code == 200, grp.text
    gid = grp.json()["id"]
    added = api.post(prefix + f"/groups/{gid}/runs", json={"add": ["r1"]})
    assert added.status_code == 200 and "r1" in added.json()["runs"]
    removed_run = api.post(prefix + f"/groups/{gid}/runs", json={"remove": ["r1"]})
    assert removed_run.status_code == 200 and "r1" not in removed_run.json()["runs"]
    assert api.delete(prefix + f"/groups/{gid}").json()["deleted"] is True

    # Direct note delete
    removed = api.delete("/api/vis/v1/notes/projects/test-project/notes/findings.md")
    assert removed.status_code == 200 and removed.json()["deleted"] is True
    assert (
        api.get("/api/vis/v1/notes/projects/test-project/notes/findings.md").status_code
        == 404
    )


def test_external_agent_cli_discovery_query_and_write_offline(experiment, capsys):
    # Add a table + episode so every discovery command has real data
    run = trackio.init(
        project="test-project", id="r_tbl", auto_log_cpu=False, auto_log_gpu=False
    )
    run.log(
        {
            "eval/samples": trackio.Table(
                columns=["question", "reward"],
                data=[["q1", 1.0], ["q2", 0.0]],
            )
        },
        step=5,
    )
    run.finish()
    ep = episodes.record_episode(
        "test-project", "r1", step=10, sample_id="sample-9", reward=0.25, status="error"
    )
    capsys.readouterr()

    # 1. vis overview --offline
    assert cli.main(["overview", "test-project", "--offline"]) == 0
    ov = json.loads(capsys.readouterr().out)
    assert ov["project"]["id"] == "test-project"
    assert "train/loss" in ov["metric_keys"]
    assert ov["counts"]["tables"] >= 1
    assert ov["counts"]["episodes"] >= 1

    # 2. vis catalog / runs / run-info / metrics / search --offline
    assert cli.main(["catalog", "test-project", "--offline"]) == 0
    cat = json.loads(capsys.readouterr().out)
    assert any(m["key"] == "train/loss" for m in cat)

    assert cli.main(["run-info", "test-project", "r1", "--offline"]) == 0
    detail = json.loads(capsys.readouterr().out)
    assert detail["id"] == "r1"

    assert (
        cli.main(
            [
                "metrics",
                "test-project",
                "--runs",
                "r1",
                "--keys",
                "train/loss",
                "--range",
                "0",
                "10",
                "--offline",
            ]
        )
        == 0
    )
    metrics_out = json.loads(capsys.readouterr().out)
    assert metrics_out["series"][0]["statistics"]["count"] == 11

    assert (
        cli.main(
            ["search", "test-project", "sample-9", "--kind", "episode", "--offline"]
        )
        == 0
    )
    search_out = json.loads(capsys.readouterr().out)
    assert search_out["items"][0]["address"].endswith(ep["id"])

    # 3. vis table catalog / query --offline
    assert cli.main(["table", "catalog", "test-project", "--offline"]) == 0
    tcat = json.loads(capsys.readouterr().out)
    assert tcat[0]["key"] == "eval/samples"

    assert (
        cli.main(
            [
                "table",
                "query",
                "test-project",
                "--key",
                "eval/samples",
                "--filters",
                '[{"field":"reward","op":"eq","value":"0"}]',
                "--offline",
            ]
        )
        == 0
    )
    trows = json.loads(capsys.readouterr().out)
    assert trows["total"] == 1

    # 4. vis episode list / show --offline
    assert (
        cli.main(["episode", "show", "test-project", "--id", ep["id"], "--offline"])
        == 0
    )
    ep_out = json.loads(capsys.readouterr().out)
    assert ep_out["sample_id"] == "sample-9"

    # 5. vis note write / show / delete --offline
    note_path = "projects/test-project/notes/cli-finding.md"
    assert (
        cli.main(
            [
                "note",
                "write",
                "--path",
                note_path,
                "--text",
                "# CLI Finding\n\nLoss at step 4: [0.2](vis://test-project/run/r1/metric/train/loss@4)\n",
                "--offline",
            ]
        )
        == 0
    )
    capsys.readouterr()

    assert cli.main(["note", "show", "--path", note_path, "--offline"]) == 0
    shown = json.loads(capsys.readouterr().out)
    assert "CLI Finding" in shown["text"]

    assert cli.main(["note", "list", "--project", "test-project", "--offline"]) == 0
    listed = json.loads(capsys.readouterr().out)
    assert any(item["path"] == note_path for item in listed)

    assert cli.main(["note", "delete", "--path", note_path, "--offline"]) == 0
    capsys.readouterr()
    with pytest.raises(FileNotFoundError):
        notes.read_note(note_path)

    # 6. vis group / artifact / idea offline CLI discovery
    assert cli.main(["group", "list", "test-project", "--offline"]) == 0
    assert isinstance(json.loads(capsys.readouterr().out), list)
    assert cli.main(["artifact", "list", "test-project", "--offline"]) == 0
    assert isinstance(json.loads(capsys.readouterr().out), list)
    assert cli.main(["idea", "list", "test-project", "--offline"]) == 0
    assert "cards" in json.loads(capsys.readouterr().out)
    assert cli.main(["idea", "lineage", "test-project", "--offline"]) == 0
    assert "orphan_runs" in json.loads(capsys.readouterr().out)


def test_cli_project_group_note_layout_state_and_resources_offline(
    experiment, tmp_path, capsys
):
    capsys.readouterr()

    # Project create / info / update offline
    assert (
        cli.main(
            [
                "project",
                "create",
                "cli-proj",
                "--name",
                "CLI Project",
                "--brief",
                "Initial brief",
                "--offline",
            ]
        )
        == 0
    )
    created = json.loads(capsys.readouterr().out)
    assert created["id"] == "cli-proj" and created["name"] == "CLI Project"

    assert (
        cli.main(
            [
                "project",
                "update",
                "cli-proj",
                "--primary-metric",
                "eval/acc",
                "--target",
                "0.9",
                "--offline",
            ]
        )
        == 0
    )
    updated = json.loads(capsys.readouterr().out)
    assert updated["primary_metric"] == "eval/acc" and updated["target"] == 0.9

    assert cli.main(["project", "info", "cli-proj", "--offline"]) == 0
    assert json.loads(capsys.readouterr().out)["brief"] == "Initial brief"

    # Group create / add / remove / delete offline (regression: --offline must not hit HTTP)
    assert (
        cli.main(
            [
                "group",
                "create",
                "test-project",
                "--name",
                "offline-grp",
                "--objective",
                "train/loss",
                "--goal",
                "min",
                "--offline",
            ]
        )
        == 0
    )
    grp = json.loads(capsys.readouterr().out)
    gid = grp["id"]
    assert grp["name"] == "offline-grp"

    assert (
        cli.main(
            ["group", "add", "test-project", "--id", gid, "--run", "r1", "--offline"]
        )
        == 0
    )
    assert json.loads(capsys.readouterr().out) == {
        "group_id": gid,
        "run_id": "r1",
        "member": True,
    }

    assert (
        cli.main(
            ["group", "remove", "test-project", "--id", gid, "--run", "r1", "--offline"]
        )
        == 0
    )
    assert json.loads(capsys.readouterr().out) == {
        "group_id": gid,
        "run_id": "r1",
        "member": False,
    }

    assert cli.main(["group", "delete", "test-project", "--id", gid, "--offline"]) == 0
    assert json.loads(capsys.readouterr().out)["deleted"] is True

    # Note write / search / rename / delete offline
    old_note = "projects/test-project/notes/draft.md"
    new_note = "projects/test-project/notes/final.md"
    assert (
        cli.main(
            [
                "note",
                "write",
                "--path",
                old_note,
                "--text",
                "# Draft\n\nReward collapse needle.\n",
                "--offline",
            ]
        )
        == 0
    )
    capsys.readouterr()

    assert (
        cli.main(
            [
                "note",
                "search",
                "--query",
                "collapse needle",
                "--project",
                "test-project",
                "--offline",
            ]
        )
        == 0
    )
    hits = json.loads(capsys.readouterr().out)
    assert any(hit["path"] == old_note for hit in hits)

    assert (
        cli.main(["note", "rename", "--old", old_note, "--new", new_note, "--offline"])
        == 0
    )
    renamed = json.loads(capsys.readouterr().out)
    assert renamed["path"] == new_note
    assert cli.main(["note", "delete", "--path", new_note, "--offline"]) == 0
    capsys.readouterr()

    # Layout show / save (runs & explorer), state, and resources offline
    assert (
        cli.main(
            [
                "layout",
                "show",
                "test-project",
                "--name",
                "explorer",
                "--no-catalog",
                "--offline",
            ]
        )
        == 0
    )
    exp_layout = json.loads(capsys.readouterr().out)
    assert exp_layout["id"] == "explorer"
    layout_file = tmp_path / "explorer.json"
    layout_file.write_text(json.dumps({"pinned_runs": ["r1"]}), encoding="utf-8")
    assert (
        cli.main(
            [
                "layout",
                "save",
                "test-project",
                "--name",
                "explorer",
                "--file",
                str(layout_file),
                "--expected-revision",
                str(exp_layout["revision"]),
                "--no-catalog",
                "--offline",
            ]
        )
        == 0
    )
    saved = json.loads(capsys.readouterr().out)
    assert saved["revision"] == exp_layout["revision"] + 1
    assert saved["payload"]["pinned_runs"] == ["r1"]

    assert cli.main(["state", "test-project", "--offline"]) == 0
    st = json.loads(capsys.readouterr().out)
    assert "sections" in st and "revision" in st

    assert cli.main(["resources", "test-project", "r1", "--offline"]) == 0
    assert json.loads(capsys.readouterr().out) == []


def test_cli_http_routes_for_new_project_group_note_and_layout_actions(
    experiment, api, monkeypatch, tmp_path, capsys
):
    capsys.readouterr()

    def fake_request(method, path, payload=None):
        resp = api.request(method, "/api/vis/v1" + path, json=payload)
        if resp.status_code >= 400:
            raise ValueError(resp.text)
        return resp.json()

    monkeypatch.setattr(cli, "request", fake_request)

    assert cli.main(["project", "update", "test-project", "--brief", "HTTP brief"]) == 0
    assert json.loads(capsys.readouterr().out)["brief"] == "HTTP brief"

    assert cli.main(["group", "create", "test-project", "--name", "http-grp"]) == 0
    gid = json.loads(capsys.readouterr().out)["id"]
    assert cli.main(["group", "delete", "test-project", "--id", gid]) == 0
    assert json.loads(capsys.readouterr().out)["deleted"] is True

    src = "projects/test-project/notes/http-old.md"
    dst = "projects/test-project/notes/http-new.md"
    assert cli.main(["note", "write", "--path", src, "--text", "unique-http-hit"]) == 0
    capsys.readouterr()
    assert cli.main(["note", "search", "--query", "unique-http-hit"]) == 0
    assert any(h["path"] == src for h in json.loads(capsys.readouterr().out))
    assert cli.main(["note", "rename", "--old", src, "--new", dst]) == 0
    assert json.loads(capsys.readouterr().out)["path"] == dst

    assert (
        cli.main(
            ["layout", "show", "test-project", "--name", "explorer", "--no-catalog"]
        )
        == 0
    )
    assert json.loads(capsys.readouterr().out)["id"] == "explorer"
