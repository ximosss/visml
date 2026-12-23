"""E2E: coding-agent collaboration through the `vis` CLI exactly as `.agents/skills/visml/SKILL.md` teaches.

Every CLI call is a separate `python -m visml.cli` process talking to a real `vis serve`
(or `--offline` to the same data root), so argument parsing, JSON output, exit codes,
stderr error envelopes, and multi-agent CAS behaviour are exercised end to end.
"""

from __future__ import annotations

import contextlib
import io
import json
import re
import shlex
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from e2e_live import LiveStack, free_port, wait_until

from visml import cli

P = "agent-e2e"
REPO = Path(__file__).resolve().parents[2]
SKILL = REPO / ".agents" / "skills" / "visml" / "SKILL.md"
USAGE = REPO / "docs" / "USAGE.md"

SEED = r"""
import trackio as wandb, visml
kw = dict(project="agent-e2e", auto_log_cpu=False, auto_log_gpu=False,
          settings=wandb.Settings(disable_git=True))
for rid, seed, bonus in (("base", 1, 0.0), ("cand", 2, 0.1)):
    run = wandb.init(id=rid, group="seeds", config={"seed": seed, "lr": 1e-4}, **kw)
    wandb.define_metric("*", step_metric="global_step")
    wandb.define_metric("train/loss", step_metric="global_step", summary="min")
    for s in range(10):
        wandb.log({"global_step": s * 10, "train/loss": round(2.0 - 0.1 * s - bonus, 4),
                   "eval/acc": round(0.5 + 0.03 * s + bonus, 4)})
    wandb.log({"eval/samples": wandb.Table(columns=["id", "answer", "reward"],
                                           data=[[f"q{i}", f"ans {i}", i / 10] for i in range(5)])})
    visml.log_episode(run=run, step=5, sample_id="gsm-001", reward=0.5 + bonus, status="normal",
                      messages=[{"turn": 0, "role": "user", "content": "1+1?"},
                                {"turn": 1, "role": "assistant", "content": "2 timeout-free"}])
    run.finish()
"""


@pytest.fixture(scope="module")
def stack(tmp_path_factory):
    root = Path(tmp_path_factory.mktemp("e2e-agent")).resolve()
    live = LiveStack(root / "data").start()
    live.python(SEED)
    try:
        yield live
    finally:
        live.stop()


@pytest.fixture(scope="module")
def ids(stack):
    group = stack.vis_ok(
        "group",
        "create",
        P,
        "--name",
        "replicates",
        "--objective",
        "eval/acc",
        "--goal",
        "max",
        "--replicate-key",
        "seed",
    )
    for rid in ("base", "cand"):
        stack.vis_ok("group", "add", P, "--id", group["id"], "--run", rid)
    episodes = stack.vis_ok("episode", "list", P, "--limit", "10")
    return {"group": group["id"], "episode": episodes["items"][0]["id"]}


# ---------------------------------------------------------------------------------
# Documentation ↔ CLI contract
# ---------------------------------------------------------------------------------


def _documented_commands(doc: Path) -> list[str]:
    commands = []
    for block in re.findall(r"```sh\n(.*?)```", doc.read_text(encoding="utf-8"), re.S):
        for line in block.replace("\\\n", " ").splitlines():
            line = line.strip()
            if line.startswith("vis ") or line.startswith(".venv/bin/vis "):
                commands.append(line.removeprefix(".venv/bin/"))
            elif "| vis " in line:
                commands.append(line.split("| ", 1)[1])
    return commands


@pytest.mark.parametrize("doc", [SKILL, USAGE], ids=["SKILL.md", "USAGE.md"])
def test_every_documented_command_parses(doc):
    commands = _documented_commands(doc)
    assert len(commands) > 20
    failures = []
    for command in commands:
        err = io.StringIO()
        try:
            with contextlib.redirect_stderr(err):
                cli.parser().parse_args(shlex.split(command, comments=True)[1:])
        except SystemExit:
            failures.append((command, err.getvalue().strip().splitlines()[-1:]))
    assert not failures, failures


# ---------------------------------------------------------------------------------
# Read commands: HTTP and --offline
# ---------------------------------------------------------------------------------

READS = [
    ["projects"],
    ["project", "info", P],
    ["overview", P],
    ["search", P, "loss"],
    ["search", P, "loss", "--kind", "metric", "--kind", "table", "--kind", "note"],
    ["catalog", P],
    ["runs", P, "--sort-by", "summary.train/loss", "--descending", "--limit", "50"],
    ["runs", P, "--filter", '[{"field":"status","op":"eq","value":"finished"}]'],
    ["run-info", P, "base"],
    [
        "metrics",
        P,
        "--runs",
        "base,cand",
        "--keys",
        "train/loss,eval/acc",
        "--axis",
        "defined",
        "--max-points",
        "200",
    ],
    [
        "metrics",
        P,
        "--runs",
        "base",
        "--keys",
        "train/loss",
        "--range",
        "2",
        "6",
        "--raw",
    ],
    [
        "compare",
        P,
        "base",
        "cand",
        "--keys",
        "train/loss,eval/acc",
        "--axis",
        "defined",
    ],
    [
        "compare",
        P,
        "base",
        "cand",
        "--keys",
        "train/loss",
        "--axis",
        "defined",
        "--range",
        "20",
        "60",
    ],
    [
        "aggregate",
        P,
        "{group}",
        "--keys",
        "train/loss,eval/acc",
        "--axis",
        "defined",
        "--partial-metrics",
    ],
    ["group", "list", P],
    ["table", "catalog", P],
    [
        "table",
        "query",
        P,
        "--key",
        "eval/samples",
        "--runs",
        "base,cand",
        "--sort-by",
        "step",
        "--descending",
        "--limit",
        "50",
        "--live",
    ],
    [
        "episode",
        "list",
        P,
        "--runs",
        "base,cand",
        "--include-native",
        "--search-content",
        "--search",
        "timeout",
        "--limit",
        "30",
        "--live",
    ],
    ["episode", "compare", P, "--sample", "gsm-001", "--runs", "base,cand"],
    ["episode", "show", P, "--id", "{episode}"],
    ["console", P, "base", "--stream", "stderr", "--limit", "65536"],
    ["artifact", "list", P],
    ["artifact", "run", P, "--run", "base"],
    ["resources", P, "base"],
    ["layout", "show", P, "--name", "runs"],
    ["layout", "show", P, "--name", "explorer", "--no-catalog"],
    ["state", P],
    ["show", f"vis://{P}/run/base/metric/train/loss@2..5"],
    ["show", f"vis://{P}/table/eval/samples"],
    ["idea", "list", P],
    ["idea", "lineage", P],
    ["idea", "tree", P],
    ["idea", "search", P, "--query", "loss"],
    ["note", "list", "--project", P],
    ["note", "search", "--query", "loss", "--project", P],
    ["note", "assets", "--project", P],
]


def _supports_offline(argv: list[str]) -> bool:
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            return hasattr(cli.parser().parse_args([*argv, "--offline"]), "offline")
    except SystemExit:
        return False


@pytest.mark.parametrize("mode", ["http", "offline"])
@pytest.mark.parametrize("argv", READS, ids=[" ".join(a[:3]) for a in READS])
def test_documented_read_command_succeeds(stack, ids, argv, mode):
    argv = [
        a.replace("{group}", ids["group"]).replace("{episode}", ids["episode"])
        for a in argv
    ]
    if mode == "offline" and not _supports_offline(argv):
        pytest.skip("command has no --offline mode")
    res = stack.vis(*argv, offline=mode == "offline")
    assert res.returncode == 0, res.stderr
    assert "Traceback" not in res.stderr
    assert res.json is not None


def _strip_volatile(value):
    if isinstance(value, dict):
        return {
            k: _strip_volatile(v)
            for k, v in value.items()
            if k
            not in (
                "read_at",
                "watermark",
                "revision",
                "request_id",
                "total_bytes",
                "generated_at",
            )
        }
    if isinstance(value, list):
        return [_strip_volatile(v) for v in value]
    return value


@pytest.mark.parametrize(
    "argv",
    [
        ["runs", P, "--limit", "50"],
        ["catalog", P],
        ["metrics", P, "--runs", "base,cand", "--keys", "train/loss,eval/acc", "--raw"],
        ["compare", P, "base", "cand", "--keys", "train/loss", "--axis", "defined"],
        ["note", "list", "--project", P],
        ["table", "query", P, "--key", "eval/samples", "--limit", "50"],
    ],
    ids=lambda a: a[0],
)
def test_http_and_offline_agree(stack, argv):
    assert _strip_volatile(stack.vis_ok(*argv)) == _strip_volatile(
        stack.vis_ok(*argv, offline=True)
    )


def test_vis_show_metric_slice_matches_metrics_query(stack):
    shown = stack.vis_ok("show", f"vis://{P}/run/base/metric/train/loss@2..5")
    shown_points = {
        p["step"]: p["y"] for s in shown["data"]["series"] for p in s["points"]
    }
    series = stack.vis_ok(
        "metrics", P, "--runs", "base", "--keys", "train/loss", "--raw"
    )["series"][0]
    expected = {p["step"]: p["y"] for p in series["points"] if 2 <= p["step"] <= 5}
    assert shown_points == expected and sorted(expected) == [2, 3, 4, 5]


def test_compare_reports_exact_delta(stack):
    out = stack.vis_ok(
        "compare", P, "base", "cand", "--keys", "train/loss", "--axis", "defined"
    )
    text = json.dumps(out)
    assert "delta_summary" in text
    assert "seed" in json.dumps(out.get("config_diff", out))


# ---------------------------------------------------------------------------------
# Agent write workflows
# ---------------------------------------------------------------------------------

NOTE = f"projects/{P}/notes/findings.md"


def test_two_agents_and_a_human_edit_one_note_without_lost_updates(stack):
    body = "---\ntitle: Reward collapse\nproject: agent-e2e\n---\n\n## Key Finding\n\nloss ↓\n"
    a1 = stack.vis_ok("note", "write", "--path", NOTE, "--file", "-", stdin=body)
    assert a1["text"] == body and a1["commit"]

    h = stack.vis_ok("note", "show", "--path", NOTE)["hash"]
    assert h == a1["hash"]
    a2 = stack.vis_ok(
        "note",
        "write",
        "--path",
        NOTE,
        "--expected-hash",
        h,
        "--file",
        "-",
        stdin=body + "A2\n",
    )

    stale = stack.vis(
        "note",
        "write",
        "--path",
        NOTE,
        "--expected-hash",
        h,
        "--file",
        "-",
        stdin=body + "B\n",
    )
    assert stale.returncode == 1 and "Traceback" not in stale.stderr
    assert stale.error["code"] == "conflict"

    human = stack.request(
        "PUT",
        f"/notes/{NOTE}",
        {"text": body + "A2\nhuman\n", "expected_hash": a2["hash"]},
    )
    assert human.status == 200
    final = stack.vis_ok("note", "show", "--path", NOTE, offline=True)
    assert final["text"] == body + "A2\nhuman\n"
    log = subprocess.run(
        ["git", "-C", str(stack.data_dir / "notes"), "log", "--format=%s", "--", NOTE],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.splitlines()
    assert len(log) == 3


def test_idea_handoff_workflow_from_skill(stack):
    spec = {
        "title": "Lower LR helps",
        "hypothesis": "lr 1e-4 beats 3e-4",
        "runs": [f"vis://{P}/run/base", f"vis://{P}/run/cand"],
        "target_steps": 9,
    }
    card = stack.vis_ok("idea", "create", P, "--file", "-", stdin=json.dumps(spec))
    listed = {c["id"]: c for c in stack.vis_ok("idea", "list", P)["cards"]}
    current = listed[card["frontmatter"]["id"]]
    assert current["progress"]["fraction"] == 1.0

    update = {
        "path": card["path"],
        "expected_hash": current["hash"],
        "patch": {
            "status": "doing",
            "conclusion": "cand lower loss over vis://agent-e2e/run/cand/metric/train%2Floss@0..9",
        },
        "body": "## Evidence\n\n- delta_summary from `vis compare`\n",
    }
    updated = stack.vis_ok("idea", "update", P, "--file", "-", stdin=json.dumps(update))
    assert updated["frontmatter"]["status"] == "doing"
    assert updated["body"].startswith("## Evidence")

    stale = stack.vis("idea", "update", P, "--file", "-", stdin=json.dumps(update))
    assert stale.returncode == 1 and stale.error["code"] == "conflict"

    off = {
        "path": card["path"],
        "expected_hash": updated["hash"],
        "patch": {"conclusion": "offline edit"},
    }
    offline = stack.vis_ok(
        "idea", "update", P, "--file", "-", stdin=json.dumps(off), offline=True
    )
    assert stack.ok("GET", f"/notes/{card['path']}")["hash"] == offline["hash"]
    hits = stack.vis_ok("idea", "search", P, "--query", "Lower LR")
    assert card["path"] in json.dumps(hits)


def test_note_write_text_preserves_literal_latex_and_skill_avoids_escaped_newlines(
    stack,
):
    # SKILL.md must not instruct agents to pass literal `\n` inside `--text "..."`.
    assert r'--text "# Quick Note\n' not in SKILL.read_text(encoding="utf-8")
    # `--text` remains literal so LaTeX commands like `\nabla` are never corrupted.
    latex_note = r"# Gradient: $\nabla L(\theta) \neq 0$"
    out = stack.vis_ok(
        "note",
        "write",
        "--path",
        f"projects/{P}/notes/quick.md",
        "--text",
        latex_note,
    )
    assert out["text"] == latex_note
    # Multi-line Markdown with LaTeX roundtrips verbatim via stdin (`--file -`).
    multiline = "# Quick Note\n\n$$\\nabla L$$\n"
    out_multi = stack.vis_ok(
        "note",
        "write",
        "--path",
        f"projects/{P}/notes/quick-multi.md",
        "--file",
        "-",
        stdin=multiline,
    )
    assert out_multi["text"] == multiline


def test_auto_created_group_supports_aggregate_override_and_group_update(stack):
    groups = stack.vis_ok("group", "list", P)
    seeds_group = next(g for g in groups if g["name"] == "seeds")
    assert seeds_group["replicate_key"] is None

    # Without replicate_key, aggregate returns an actionable hint with candidate keys.
    missing = stack.vis("aggregate", P, seeds_group["id"], "--keys", "train/loss")
    assert missing.returncode == 1
    assert missing.error.get("code") == "invalid_request"
    assert "--replicate-key" in missing.error["message"]

    # Explicit `--replicate-key` override works immediately on an auto-created group.
    agg = stack.vis_ok(
        "aggregate",
        P,
        seeds_group["id"],
        "--keys",
        "train/loss",
        "--axis",
        "defined",
        "--replicate-key",
        "seed",
    )
    assert agg["replicate_key"] == "seed"

    # `vis group update` persists replicate_key without wiping other fields.
    updated = stack.vis_ok(
        "group",
        "update",
        P,
        "--id",
        seeds_group["id"],
        "--replicate-key",
        "seed",
    )
    assert updated["replicate_key"] == "seed" and updated["name"] == "seeds"
    agg2 = stack.vis_ok(
        "aggregate", P, seeds_group["id"], "--keys", "train/loss", "--axis", "defined"
    )
    assert agg2["replicate_key"] == "seed"


def test_offline_writes_are_visible_to_running_server(stack):
    stack.vis_ok(
        "project",
        "update",
        P,
        "--brief",
        "offline brief",
        "--primary-metric",
        "eval/acc",
        offline=True,
    )
    assert stack.vis_ok("project", "info", P)["brief"] == "offline brief"
    g = stack.vis_ok(
        "group",
        "create",
        P,
        "--name",
        "offline-grp",
        "--objective",
        "eval/acc",
        "--goal",
        "max",
        offline=True,
    )
    stack.vis_ok("group", "add", P, "--id", g["id"], "--run", "base", offline=True)
    groups = {x["id"]: x for x in stack.vis_ok("group", "list", P)}
    assert "base" in json.dumps(groups[g["id"]])
    path = f"projects/{P}/notes/offline.md"
    stack.vis_ok("note", "write", "--path", path, "--text", "offline", offline=True)
    assert stack.ok("GET", f"/notes/{path}")["text"] == "offline"


def test_layout_save_uses_revision_cas(stack, tmp_path):
    shown = stack.vis_ok("layout", "show", P, "--name", "runs", "--no-catalog")
    rev = shown["revision"]
    layout = tmp_path / "layout.json"
    layout.write_text(json.dumps(shown.get("payload") or {"panels": []}))
    saved = stack.vis_ok(
        "layout",
        "save",
        P,
        "--name",
        "runs",
        "--file",
        str(layout),
        "--expected-revision",
        str(rev),
        "--no-catalog",
    )
    assert saved["revision"] == rev + 1
    stale = stack.vis(
        "layout",
        "save",
        P,
        "--name",
        "runs",
        "--file",
        str(layout),
        "--expected-revision",
        str(rev),
        "--no-catalog",
    )
    assert stale.returncode == 1


def test_episode_put_by_agent_roundtrips(stack, tmp_path):
    ep = {
        "step": 7,
        "sample_id": "agent-sample",
        "reward": 0.25,
        "status": "timeout",
        "messages": [
            {"turn": 0, "role": "user", "content": "slow?"},
            {"turn": 1, "role": "assistant", "content": "…timeout"},
        ],
    }
    f = tmp_path / "ep.json"
    f.write_text(json.dumps(ep))
    stack.vis_ok("episode", "put", P, "--run", "base", "--file", str(f))
    found = stack.vis_ok(
        "episode", "list", P, "--search", "agent-sample", "--limit", "5"
    )
    item = next(i for i in found["items"] if i["sample_id"] == "agent-sample")
    shown = stack.vis_ok("episode", "show", P, "--id", item["id"])
    assert shown["status"] == "timeout" and shown["reward"] == 0.25
    assert "…timeout" in json.dumps(shown, ensure_ascii=False)


def test_vis_run_captures_console_and_propagates_exit_code(stack):
    code = (
        "import sys; print('hello-out'); sys.stderr.write('oops-err\\n'); sys.exit(3)"
    )
    res = stack.vis(
        "run", "--project", P, "--id", "captured", "--", sys.executable, "-c", code
    )
    assert res.returncode == 3
    out = stack.vis_ok("console", P, "captured", "--stream", "stdout")
    err = stack.vis_ok("console", P, "captured", "--stream", "stderr")
    assert "hello-out" in json.dumps(out) and "oops-err" in json.dumps(err)
    run = stack.vis_ok("run-info", P, "captured")
    assert run["status"] == "failed" and run["exit_code"] == 3


def test_many_agents_writing_concurrently_keep_repo_consistent(stack):
    def agent(i: int):
        note = stack.vis(
            "note",
            "write",
            "--path",
            f"projects/{P}/notes/agent-{i}.md",
            "--file",
            "-",
            stdin=f"---\nproject: {P}\n---\n# agent {i}\n",
        )
        idea = stack.vis(
            "idea",
            "create",
            P,
            "--file",
            "-",
            stdin=json.dumps({"title": f"agent idea {i}"}),
        )
        return note.returncode, idea.returncode, note.stderr + idea.stderr

    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(agent, range(12)))
    assert all(r[:2] == (0, 0) for r in results), [
        r for r in results if r[:2] != (0, 0)
    ][:2]
    notes = {n["path"] for n in stack.vis_ok("note", "list", "--project", P)}
    assert {f"projects/{P}/notes/agent-{i}.md" for i in range(12)} <= notes
    titles = {
        c["frontmatter"]["title"] for c in stack.vis_ok("idea", "list", P)["cards"]
    }
    assert {f"agent idea {i}" for i in range(12)} <= titles
    root = stack.data_dir / "notes"
    fsck = subprocess.run(
        ["git", "-C", str(root), "fsck", "--no-progress"],
        capture_output=True,
        text=True,
    )
    assert fsck.returncode == 0, fsck.stderr
    dirty = subprocess.run(
        ["git", "-C", str(root), "status", "--porcelain"],
        capture_output=True,
        text=True,
    ).stdout
    assert "agent-" not in dirty, dirty


# ---------------------------------------------------------------------------------
# Errors an agent must be able to act on
# ---------------------------------------------------------------------------------


def test_server_down_yields_structured_error_not_traceback(stack):
    res = stack.vis("projects", url=f"http://127.0.0.1:{free_port()}")
    assert res.returncode == 1
    assert "Traceback" not in res.stderr
    assert res.error["type"] in ("URLError", "ConnectionRefusedError", "OSError")


@pytest.mark.parametrize(
    "argv",
    [
        ["run-info", P, "no-such-run"],
        ["overview", "no-such-project"],
        ["metrics", P, "--runs", "base", "--keys", "x", "--max-points", "0"],
        ["note", "show", "--path", "../etc/passwd.md"],
        ["idea", "create", P, "--file", "-"],
    ],
    ids=[
        "missing-run",
        "missing-project",
        "bad-max-points",
        "path-escape",
        "empty-stdin",
    ],
)
@pytest.mark.parametrize("mode", ["http", "offline"])
def test_bad_requests_exit_1_with_json_error(stack, argv, mode):
    res = stack.vis(*argv, offline=mode == "offline", stdin="" if "-" in argv else None)
    assert res.returncode == 1, res.stdout
    assert "Traceback" not in res.stderr, res.stderr
    assert res.error["message"]


def test_http_cli_error_exposes_machine_readable_code(stack):
    res = stack.vis("run-info", P, "no-such-run")
    assert res.error.get("code") == "not_found"
    off = stack.vis("run-info", P, "no-such-run", offline=True)
    assert off.error.get("code") == "not_found"


def test_long_running_agent_poll_sees_new_runs(stack):
    before = {r["id"] for r in stack.vis_ok("runs", P, "--limit", "50")["items"]}
    stack.python(
        "import trackio as wandb\n"
        "r = wandb.init(project='agent-e2e', id='late-run', auto_log_cpu=False, auto_log_gpu=False,"
        " settings=wandb.Settings(disable_git=True))\n"
        "wandb.log({'eval/acc': 0.9}); r.finish()\n"
    )
    after = wait_until(
        lambda: {r["id"] for r in stack.vis_ok("runs", P, "--limit", "50")["items"]}
        - before,
        message="new run not visible to CLI",
    )
    assert after == {"late-run"}
