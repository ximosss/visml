"""E2E: Idea cards and Markdown notes over a real `vis serve` — management, tracking, CAS, Git history.

Covers what a researcher and a coding agent do concurrently: create/link/update cards,
edit notes from the UI and from disk, rename/delete, search, and assets.
"""

from __future__ import annotations

import io
import json
import subprocess
import threading
import time
from pathlib import Path

import pytest
from e2e_live import LiveStack, wait_until
from PIL import Image

P = "ideas-e2e"

SEED = r"""
import sys, time, trackio as wandb
from pathlib import Path
kw = dict(project="ideas-e2e", auto_log_cpu=False, auto_log_gpu=False,
          settings=wandb.Settings(disable_git=True))
for rid, target in (("base", 100), ("ablate", 50)):
    run = wandb.init(id=rid, config={"target_steps": target}, **kw)
    for s in range(20):
        wandb.log({"eval/acc": s / 20})
    run.finish()
wandb.init(project="other-e2e", id="x1", auto_log_cpu=False, auto_log_gpu=False,
           settings=wandb.Settings(disable_git=True)).finish()
"""

HOLD = r"""
import sys, time, trackio as wandb
from pathlib import Path
sentinel = Path(sys.argv[1])
run = wandb.init(project="ideas-e2e", id="pending", auto_log_cpu=False, auto_log_gpu=False,
                 settings=wandb.Settings(disable_git=True))
wandb.log({"eval/acc": 0.1})
run.flush()
print("ready", flush=True)
while not sentinel.exists():
    time.sleep(0.1)
run.finish()
"""


@pytest.fixture(scope="module")
def stack(tmp_path_factory):
    root = Path(tmp_path_factory.mktemp("e2e-ideas")).resolve()
    live = LiveStack(root / "data").start()
    live.python(SEED)
    try:
        yield live
    finally:
        live.stop()


def notes_root(stack: LiveStack) -> Path:
    return stack.data_dir / "notes"


def git_log(stack: LiveStack, *paths: str) -> list[str]:
    out = subprocess.run(
        ["git", "-C", str(notes_root(stack)), "log", "--format=%s", "--", *paths],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    return [line for line in out.splitlines() if line]


def create(stack: LiveStack, **body) -> dict:
    return stack.ok("POST", f"/projects/{P}/ideas", body)


def patch(stack: LiveStack, path: str, patch_: dict, **kw) -> object:
    return stack.request(
        "PATCH", "/ideas/properties", {"path": path, "patch": patch_, **kw}
    )


def card_view(stack: LiveStack, card_id: str) -> dict:
    snap = stack.ok("GET", f"/projects/{P}/ideas")
    return next(c for c in snap["cards"] if c["id"] == card_id)


def put_note(stack: LiveStack, path: str, text: str, **kw):
    return stack.request("PUT", f"/notes/{path}", {"text": text, **kw})


# ---------------------------------------------------------------------------------
# Idea cards
# ---------------------------------------------------------------------------------


def test_card_create_persists_file_resolves_links_and_progress(stack):
    assert put_note(stack, f"projects/{P}/notes/plan.md", "# Plan\n").status == 200
    card = create(
        stack,
        title="KL sweep",
        hypothesis="Lower KL → stabler reward",
        runs=[f"vis://{P}/run/base", f"vis://{P}/run/ablate"],
        related_notes=[f"projects/{P}/notes/plan.md"],
    )
    fm = card["frontmatter"]
    on_disk = (notes_root(stack) / card["path"]).read_text(encoding="utf-8")
    assert on_disk == card["text"] and "KL sweep" in on_disk
    assert fm["status"] == "idea" and fm["project"] == P
    assert git_log(stack, card["path"]) == [f"Update {card['path']}"]

    view = card_view(stack, fm["id"])
    assert view["issues"] == []
    assert {r["status"] for r in view["references"]} == {"resolved"}
    assert [r["status"] for r in view["related_notes"]] == ["resolved"]
    progress = view["progress"]
    assert progress["run_count"] == 2 and progress["status_counts"] == {"finished": 2}
    by_addr = {r["address"]: r for r in progress["runs"]}
    assert by_addr[f"vis://{P}/run/base"]["current"] == 19
    assert by_addr[f"vis://{P}/run/base"]["target"] == 100
    assert by_addr[f"vis://{P}/run/ablate"]["target"] == 50


@pytest.mark.parametrize(
    "body",
    [
        {"title": "x", "runs": [f"vis://{P}/run/does-not-exist"]},
        {"title": "x", "groups": [f"vis://{P}/group/nope"]},
        {"title": "x", "related_notes": [f"projects/{P}/notes/missing.md"]},
        {"title": "x", "parent": "idea-missing"},
        {"title": "x", "runs": [f"vis://{P}/run/base@final"]},
        {"title": "   "},
        {"title": "x", "target_steps": 0},
    ],
)
def test_card_create_rejects_invalid_or_dangling_links_atomically(stack, body):
    before = (
        set((notes_root(stack) / "projects" / P / "cards").glob("*.md"))
        if (notes_root(stack) / "projects" / P / "cards").exists()
        else set()
    )
    res = stack.request("POST", f"/projects/{P}/ideas", body)
    assert 400 <= res.status < 500, res.raw
    assert res.body["error"]["code"] in (
        "not_found",
        "invalid_request",
        "validation_error",
    ), res.body
    after = (
        set((notes_root(stack) / "projects" / P / "cards").glob("*.md"))
        if (notes_root(stack) / "projects" / P / "cards").exists()
        else set()
    )
    assert after == before


def test_cas_update_conflict_force_and_atomic_body_commit(stack):
    card = create(stack, title="CAS card", runs=[f"vis://{P}/run/base"])
    path, h0 = card["path"], card["hash"]
    commits0 = len(git_log(stack, path))

    ok = patch(
        stack,
        path,
        {"status": "doing", "conclusion": "partial"},
        expected_hash=h0,
        body="## Evidence\n\nvis://ideas-e2e/run/base/metric/eval%2Facc@0..10\n",
    )
    assert ok.status == 200, ok.raw
    h1 = ok.body["hash"]
    assert ok.body["frontmatter"]["status"] == "doing"
    assert ok.body["body"].startswith("## Evidence")
    assert len(git_log(stack, path)) == commits0 + 1  # frontmatter + body in one commit

    stale = patch(stack, path, {"conclusion": "overwrite"}, expected_hash=h0)
    assert stale.status == 409 and stale.body["error"]["code"] == "conflict"
    assert (
        card_view(stack, card["frontmatter"]["id"])["frontmatter"]["conclusion"]
        == "partial"
    )

    forced = patch(stack, path, {"conclusion": "forced"}, expected_hash=h0, force=True)
    assert forced.status == 200 and forced.body["hash"] != h1
    assert forced.body["body"].startswith("## Evidence")  # body preserved when omitted


@pytest.mark.parametrize(
    ("patch_", "code"),
    [
        ({"status": "finished"}, 400),
        ({"owner": "me"}, 400),
        ({}, 400),
        ({"title": ""}, 400),
        ({"target_steps": -5}, 400),
        ({"hypothesis": 42}, 400),
    ],
)
def test_card_patch_validation(stack, patch_, code):
    card = create(stack, title="validate me")
    res = patch(stack, card["path"], patch_, expected_hash=card["hash"])
    assert res.status == code, res.raw
    assert (notes_root(stack) / card["path"]).read_text() == card["text"]


def test_status_lifecycle_via_status_endpoint(stack):
    card = create(stack, title="lifecycle")
    h = card["hash"]
    for status in ("doing", "done", "dropped", "idea", "doing"):
        res = stack.request(
            "POST",
            "/ideas/status",
            {"path": card["path"], "status": status, "expected_hash": h},
        )
        assert res.status == 200, res.raw
        assert res.body["frontmatter"]["status"] == status
        h = res.body["hash"]
    stale = stack.request(
        "POST",
        "/ideas/status",
        {"path": card["path"], "status": "done", "expected_hash": card["hash"]},
    )
    assert stale.status == 409


def test_lineage_parent_child_cycle_self_link_and_cross_project_parent(stack):
    root = create(stack, title="root idea")
    rid = root["frontmatter"]["id"]
    child = create(stack, title="child", parent=rid)
    cid = child["frontmatter"]["id"]
    grand = create(stack, title="grandchild", parent=cid, related_cards=[rid])
    gid = grand["frontmatter"]["id"]

    lineage = stack.ok("GET", f"/projects/{P}/ideas/lineage")
    edges = json.dumps(lineage)
    assert rid in edges and cid in edges and gid in edges
    tree = {n["id"]: n for n in lineage["nodes"]}
    assert tree[gid].get("issues", []) == []

    cycle = patch(stack, root["path"], {"parent": gid}, expected_hash=root["hash"])
    assert cycle.status == 400 and "cycle" in cycle.body["error"]["message"].lower()
    self_link = patch(
        stack, root["path"], {"related_cards": [rid]}, expected_hash=root["hash"]
    )
    assert self_link.status == 400

    other = stack.ok("POST", "/projects/other-e2e/ideas", {"title": "foreign"})
    cross = patch(
        stack,
        child["path"],
        {"parent": other["frontmatter"]["id"]},
        expected_hash=child["hash"],
    )
    assert cross.status == 400


def test_card_reflects_run_state_transitions_for_review(stack, tmp_path):
    sentinel = tmp_path / "finish-now"
    proc = stack.spawn_python(HOLD, str(sentinel))
    try:
        wait_until(
            lambda: proc.stdout.readline().strip() == "ready", timeout=60, interval=0
        )
        card = create(stack, title="waiting on run", runs=[f"vis://{P}/run/pending"])
        doing = patch(
            stack, card["path"], {"status": "doing"}, expected_hash=card["hash"]
        )
        assert doing.status == 200
        cid = card["frontmatter"]["id"]
        rev0 = stack.ok("GET", f"/projects/{P}/ideas")["revision"]
        assert card_view(stack, cid)["progress"]["status_counts"] == {"running": 1}
        sentinel.write_text("1")
        proc.wait(timeout=30)
        wait_until(
            lambda: card_view(stack, cid)["progress"]["status_counts"]
            == {"finished": 1},
            message="card progress never saw run finish",
        )
        assert stack.ok("GET", f"/projects/{P}/ideas")["revision"] != rev0
    finally:
        if proc.poll() is None:
            proc.kill()


def test_external_disk_edit_of_card_is_visible_without_restart(stack):
    card = create(stack, title="disk edit")
    file = notes_root(stack) / card["path"]
    file.write_text(
        file.read_text().replace("title: disk edit", "title: edited in vim")
    )
    view = wait_until(
        lambda: (v := card_view(stack, card["frontmatter"]["id"]))["frontmatter"][
            "title"
        ]
        == "edited in vim"
        and v,
        message="external edit not visible",
    )
    assert view["hash"] != card["hash"]
    stale = patch(stack, card["path"], {"status": "doing"}, expected_hash=card["hash"])
    assert stale.status == 409


def test_search_finds_cards_and_notes_including_cjk(stack):
    create(stack, title="奖励崩塌 调查", hypothesis="熵正则 mitigates collapse")
    assert (
        put_note(
            stack, f"projects/{P}/notes/zh.md", "# 实验记录\n\n梯度裁剪 helps.\n"
        ).status
        == 200
    )
    hits = stack.ok("GET", f"/projects/{P}/notes/search?q=%E5%A5%96%E5%8A%B1")  # 奖励
    assert any("奖励崩塌" in json.dumps(h, ensure_ascii=False) for h in hits), hits
    note_hits = stack.ok(
        "GET", "/notes/search?q=%E6%A2%AF%E5%BA%A6&project=" + P
    )  # 梯度
    assert f"projects/{P}/notes/zh.md" in json.dumps(note_hits, ensure_ascii=False)
    ctx = stack.ok(
        "POST",
        f"/projects/{P}/contexts/search",
        {"query": "奖励崩塌", "kinds": None, "limit": 20},
    )
    assert [i["kind"] for i in ctx["items"]] == ["idea"]


@pytest.mark.xfail(
    strict=True,
    reason="GAP: `vis search` / contexts/search only matches titles and addresses; card hypothesis/"
    "conclusion/body and note bodies are not searched although SKILL.md presents it as the entry point",
)
def test_workspace_search_matches_card_and_note_content(stack):
    create(stack, title="entropy card", hypothesis="unique-hypothesis-token")
    put_note(
        stack, f"projects/{P}/notes/body-only.md", "# Title\n\nunique-body-token\n"
    )
    for token in ("unique-hypothesis-token", "unique-body-token"):
        ctx = stack.ok(
            "POST",
            f"/projects/{P}/contexts/search",
            {"query": token, "kinds": None, "limit": 20},
        )
        assert ctx["total"] >= 1, token


@pytest.mark.xfail(
    strict=True,
    reason="BUG: a note under projects/<A>/ without a `project:` frontmatter key is returned by "
    "GET /notes?project=B (`vis note list`) and counted in every project's overview; the UI notes "
    "tree is scoped correctly",
)
def test_note_without_frontmatter_stays_in_its_project(stack):
    path = f"projects/{P}/notes/no-frontmatter.md"
    assert put_note(stack, path, "# plain agent note\n").status == 200
    other = stack.ok("GET", "/notes?project=other-e2e")
    assert path not in [n["path"] for n in other]


# ---------------------------------------------------------------------------------
# Dangling references (rename/delete of linked objects)
# ---------------------------------------------------------------------------------


@pytest.mark.xfail(
    strict=True,
    reason="BUG: POST /notes/rename rewrites image links but not Idea `related_notes`; "
    "every card linking the note now shows 'Missing related note'",
)
def test_note_rename_updates_card_related_notes(stack):
    assert put_note(stack, f"projects/{P}/notes/old-name.md", "# Old\n").status == 200
    card = create(
        stack, title="links note", related_notes=[f"projects/{P}/notes/old-name.md"]
    )
    stack.ok(
        "POST",
        "/notes/rename",
        {
            "old_path": f"projects/{P}/notes/old-name.md",
            "new_path": f"projects/{P}/notes/new-name.md",
        },
    )
    view = card_view(stack, card["frontmatter"]["id"])
    assert view["issues"] == []
    assert view["frontmatter"]["related_notes"] == [f"projects/{P}/notes/new-name.md"]


def _dangle_note(stack: LiveStack) -> dict:
    put_note(stack, f"projects/{P}/notes/to-delete.md", "# temp\n")
    card = create(
        stack, title="dangling note", related_notes=[f"projects/{P}/notes/to-delete.md"]
    )
    stack.ok("DELETE", f"/notes/projects/{P}/notes/to-delete.md")
    return card


def _dangle_group(stack: LiveStack) -> dict:
    gid = stack.ok(
        "POST", f"/projects/{P}/groups", {"name": f"tmp-{time.monotonic_ns()}"}
    )["id"]
    card = create(stack, title="dangling group", groups=[f"vis://{P}/group/{gid}"])
    stack.ok("DELETE", f"/projects/{P}/groups/{gid}")
    return card


def _dangle_parent(stack: LiveStack) -> dict:
    parent = create(stack, title="doomed parent")
    card = create(stack, title="orphan child", parent=parent["frontmatter"]["id"])
    stack.ok("DELETE", f"/notes/{parent['path']}")
    return card


@pytest.mark.xfail(
    strict=True,
    reason="BUG: update_card re-validates every existing link, so once a linked note/group/parent "
    "disappears the card rejects ALL patches (even status-only) — users cannot conclude it",
)
@pytest.mark.parametrize(
    "dangle",
    [_dangle_note, _dangle_group, _dangle_parent],
    ids=["note", "group", "parent"],
)
def test_status_only_update_succeeds_despite_dangling_link(stack, dangle):
    card = dangle(stack)
    view = card_view(stack, card["frontmatter"]["id"])
    assert view["issues"], "precondition: card must surface the dangling link"
    res = patch(
        stack,
        card["path"],
        {"status": "done", "conclusion": "verified"},
        expected_hash=view["hash"],
    )
    assert res.status == 200, res.raw


# ---------------------------------------------------------------------------------
# Notes
# ---------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "text",
    [
        "# Plain\n",
        "---\ntitle: 中文 🙂\ntags: [a, b]\n---\n\n正文 with trailing spaces   \n\n$$\\alpha$$\n",
        pytest.param(
            "line1\r\nline2\r\n",
            marks=pytest.mark.xfail(
                strict=True,
                reason="BUG (minor): CRLF is kept on disk but GET /notes returns LF text, so the next "
                "UI/agent save silently rewrites the file's line endings",
            ),
        ),
        "no trailing newline",
        "\n\n\t indented code\n",
    ],
    ids=["plain", "frontmatter-cjk", "crlf", "no-eol", "whitespace"],
)
def test_note_text_roundtrips_byte_exact(stack, text):
    path = f"projects/{P}/notes/rt-{abs(hash(text))}.md"
    w = put_note(stack, path, text)
    assert w.status == 200, w.raw
    assert w.body["commit"]
    got = stack.ok("GET", f"/notes/{path}")
    assert got["text"] == text and got["hash"] == w.body["hash"]
    assert (notes_root(stack) / path).read_bytes() == text.encode("utf-8")


def test_note_lifecycle_list_rename_delete_with_git_history(stack):
    path = f"projects/{P}/notes/life.md"
    first = put_note(stack, path, "# v1\n").body
    second = put_note(stack, path, "# v2\n", expected_hash=first["hash"]).body
    listed = stack.ok("GET", f"/notes?project={P}")
    assert path in json.dumps(listed)
    same = put_note(stack, path, "# v2\n", expected_hash=second["hash"])
    assert (
        same.status == 200
        and same.body["commit"] is None
        and same.body.get("git_warning")
    )
    moved = stack.ok(
        "POST",
        "/notes/rename",
        {"old_path": path, "new_path": f"projects/{P}/notes/life2.md"},
    )
    assert moved["text"] == "# v2\n"
    assert stack.get(f"/notes/{path}").status == 404
    stack.ok("DELETE", f"/notes/projects/{P}/notes/life2.md")
    assert not (notes_root(stack) / f"projects/{P}/notes/life2.md").exists()
    history = git_log(stack)
    assert f"Update {path}" in history
    assert any("Rename" in h and "life2.md" in h for h in history)
    status = subprocess.run(
        ["git", "-C", str(notes_root(stack)), "status", "--porcelain"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    assert "life" not in status


@pytest.mark.parametrize(
    "bad",
    [
        "../escape.md",
        "projects/../../escape.md",
        "/etc/passwd.md",
        ".git/config.md",
        "projects/x/notes/a.txt",
        "projects\\x\\a.md",
    ],
)
def test_note_paths_cannot_escape_repository(stack, bad):
    res = stack.request("PUT", "/notes/" + bad, {"text": "pwn", "force": True})
    assert res.status in (400, 404, 422), (res.status, res.raw)
    assert not (stack.data_dir / "escape.md").exists()
    assert not (stack.data_dir.parent / "escape.md").exists()


def test_note_symlink_target_is_refused(stack, tmp_path):
    outside = tmp_path / "outside.md"
    outside.write_text("secret")
    link_dir = notes_root(stack) / "projects" / P / "notes"
    link_dir.mkdir(parents=True, exist_ok=True)
    (link_dir / "link.md").symlink_to(outside)
    res = put_note(stack, f"projects/{P}/notes/link.md", "overwrite", force=True)
    assert res.status >= 400
    assert outside.read_text() == "secret"
    (link_dir / "link.md").unlink()


def test_note_size_limit(stack):
    big = put_note(stack, f"projects/{P}/notes/big.md", "x" * 2_000_001)
    assert big.status in (400, 413, 422)
    assert not (notes_root(stack) / f"projects/{P}/notes/big.md").exists()


@pytest.mark.xfail(
    strict=True,
    reason="BUG (minor): yaml.YAMLError from invalid frontmatter is not mapped to a client error; "
    "PUT /notes returns 500 internal_error, so agents get no actionable message",
)
def test_invalid_frontmatter_is_a_client_error(stack):
    broken = put_note(
        stack, f"projects/{P}/notes/broken.md", "---\ntitle: [unclosed\n---\nbody\n"
    )
    assert broken.status == 400, broken.raw
    assert not (notes_root(stack) / f"projects/{P}/notes/broken.md").exists()


def test_parallel_cas_writers_exactly_one_wins_no_lost_update(stack):
    path = f"projects/{P}/notes/race.md"
    base = put_note(stack, path, "# base\n").body["hash"]
    results: dict[int, int] = {}

    def writer(i: int):
        results[i] = put_note(stack, path, f"# writer {i}\n", expected_hash=base).status

    threads = [threading.Thread(target=writer, args=(i,)) for i in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    winners = [i for i, s in results.items() if s == 200]
    assert len(winners) == 1, results
    assert sorted(s for s in results.values() if s != 200) == [409] * 7
    assert stack.ok("GET", f"/notes/{path}")["text"] == f"# writer {winners[0]}\n"


def test_parallel_card_updates_serialize_without_corruption(stack):
    card = create(stack, title="parallel", runs=[f"vis://{P}/run/base"])
    path = card["path"]
    statuses: list[int] = []

    def updater(i: int):
        statuses.append(patch(stack, path, {"conclusion": f"c{i}"}).status)

    threads = [threading.Thread(target=updater, args=(i,)) for i in range(10)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert statuses == [200] * 10
    final = stack.ok("GET", f"/notes/{path}")
    assert final["parse_error"] is None
    assert final["frontmatter"]["conclusion"] in {f"c{i}" for i in range(10)}
    assert final["frontmatter"]["runs"] == [f"vis://{P}/run/base"]


def test_note_write_emits_workspace_event_for_live_ui(stack):
    from websockets.sync.client import connect

    with connect(stack.url.replace("http", "ws") + "/api/vis/v1/events") as ws:
        ws.send(json.dumps({"project": P}))
        deadline = time.monotonic() + 10
        initial = None
        while time.monotonic() < deadline and initial is None:
            msg = json.loads(ws.recv(timeout=5))
            if msg["type"] == "workspace.changed":
                initial = msg
        assert initial is not None
        put_note(stack, f"projects/{P}/notes/live-{time.monotonic_ns()}.md", "# live\n")
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            msg = json.loads(ws.recv(timeout=15))
            if (
                msg["type"] == "workspace.changed"
                and msg["revision"] != initial["revision"]
            ):
                changed = {
                    k
                    for k, v in msg["sections"].items()
                    if initial["sections"].get(k) != v
                }
                assert changed, msg
                return
        pytest.fail("no workspace.changed after note write")


def test_note_asset_upload_serve_and_rename_rewrites_links(stack):
    buf = io.BytesIO()
    Image.new("RGB", (5, 4), (1, 2, 3)).save(buf, format="PNG")
    png = buf.getvalue()
    note = f"projects/{P}/notes/with-img.md"
    up = stack.ok(
        "POST",
        f"/notes-assets?note_path={note}&filename=curve.png",
        raw_body=png,
        content_type="application/octet-stream",
    )
    rel = up["path"].split("/notes/", 1)[1]
    assert put_note(stack, note, f"# img\n\n![c]({rel})\n").status == 200
    served = stack.get("/notes-assets/" + up["path"])
    assert served.status == 200 and served.raw == png
    new = f"projects/{P}/notes/assets/renamed.png"
    stack.ok("POST", "/notes-assets/rename", {"old_path": up["path"], "new_path": new})
    assert "assets/renamed.png" in stack.ok("GET", f"/notes/{note}")["text"]
    assert stack.get("/notes-assets/" + new).raw == png
    bad = stack.request(
        "POST",
        "/notes-assets?filename=x.png",
        raw_body=b"not an image",
        content_type="application/octet-stream",
    )
    assert bad.status == 400
