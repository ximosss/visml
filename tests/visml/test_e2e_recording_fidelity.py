"""E2E: every value a training script logs through the real SDK reaches the HTTP API and CLI verbatim.

Writers are separate `python` processes using `import trackio as wandb`; readers are a
real `vis serve` over TCP and the `vis` CLI (HTTP and `--offline`). Ground truth is
re-derived in the test from the same deterministic generator the writer used.
"""

from __future__ import annotations

import json
import math
import sqlite3
import threading
import time
from pathlib import Path

import pytest
from e2e_live import LiveStack, point_value, same_value, wait_until

PROJECT = "fidelity"
N_STEPS = 300

GENERATOR = r"""
import math
import numpy as np

REDUCERS = {"r/min": "min", "r/max": "max", "r/mean": "mean", "r/last": "last", "r/none": "none"}

def payload(s):
    loss = 2.0 * math.exp(-s / 80.0) + 0.1 * math.sin(s)
    if s == 50:
        loss = float("nan")
    elif s == 51:
        loss = float("inf")
    elif s == 52:
        loss = float("-inf")
    p = {
        "train/loss": loss,
        "precise": s / 7.0 + 0.1 + 0.2,
        "bigint": 2**53 + s,
        "subnormal": -(s + 1) * 1e-310,
        "huge": 1.7976931348623157e308 if s == 7 else float(s),
        "negzero": -0.0,
        "np32": np.float32(s) / np.float32(3.0),
        "npint": np.int64(s * 1000),
        "flag": s % 2 == 0,
        "txt": f"step-{s}",
        "中文/损失": float(s % 17),
        "avg@1": s % 5,
        "a b (c)": s * 0.5,
        "ax/step": s * 4,
        "ax/val": float(s % 13),
    }
    for key in REDUCERS:
        p[key] = ((s * 37) % 101) / 10.0
    if s % 25 == 0:
        p["eval/acc"] = ((s * 13) % 29) / 29.0
    return p

def to_py(value):
    if isinstance(value, np.floating):
        return float(value)
    if isinstance(value, np.integer):
        return int(value)
    return value

CONFIG = {
    "optimizer": {"name": "adamw", "lr": 3e-4, "betas": [0.9, 0.999]},
    "seed": 7,
    "big": 2**60,
    "tag": "中文-ü-🙂",
    "use_amp": True,
    "warmup": None,
}
"""

WRITER = (
    GENERATOR
    + r"""
import sys
import trackio as wandb

N = int(sys.argv[1])
run = wandb.init(project="fidelity", id="golden", name="golden-run", config=CONFIG,
                 auto_log_cpu=False, auto_log_gpu=False,
                 settings=wandb.Settings(disable_git=True))
wandb.define_metric("ax/*", step_metric="ax/step")
for key, reducer in REDUCERS.items():
    wandb.define_metric(key, summary=reducer)
for s in range(N):
    wandb.log(payload(s))
wandb.log({"p/a": 1.25}, commit=False)
wandb.log({"p/b": 2.5})
wandb.log({"late": 3.5}, step=1000)
run.summary["manual"] = "keep"
run.finish()
assert run.write_failures == 0, run.write_failures
"""
)

NS: dict = {}
exec(GENERATOR, NS)  # noqa: S102 - deterministic test-only generator shared with the writer


def truth() -> dict[str, list[tuple[int, object]]]:
    series: dict[str, list[tuple[int, object]]] = {}
    for s in range(N_STEPS):
        for k, v in NS["payload"](s).items():
            series.setdefault(k, []).append((s, NS["to_py"](v)))
    series["p/a"] = [(N_STEPS, 1.25)]
    series["p/b"] = [(N_STEPS, 2.5)]
    series["late"] = [(1000, 3.5)]
    return series


NUMERIC_KEYS = [
    k for k, pts in truth().items() if not isinstance(pts[0][1], (bool, str))
]


@pytest.fixture(scope="module")
def stack(tmp_path_factory):
    root = Path(tmp_path_factory.mktemp("e2e-fidelity")).resolve()
    live = LiveStack(root / "data").start()
    live.python(WRITER, str(N_STEPS))
    try:
        yield live
    finally:
        live.stop()


def _raw_points(stack: LiveStack, run_id: str, key: str, **kw) -> list[dict]:
    """Page through raw points with the record cursor so nothing is truncated."""
    points: list[dict] = []
    after = 0
    while True:
        s = stack.metric_series(
            PROJECT, run_id, [key], after=after, max_points=5000, **kw
        )[key]
        points.extend(s["points"])
        if not s["next_cursor"]:
            return points
        after = s["next_cursor"]


# ---------------------------------------------------------------------------------
# Run metadata, config, summary
# ---------------------------------------------------------------------------------


def test_run_metadata_and_config_roundtrip(stack):
    run = stack.run_detail(PROJECT, "golden")
    assert run["name"] == "golden-run"
    assert run["status"] == "finished"
    assert run["exit_code"] == 0
    assert run["row_count"] == N_STEPS + 2
    assert run["last_step"] == 1000
    assert run["provenance"]["write_failures"] == 0
    user_config = {k: v for k, v in run["config"].items() if not k.startswith("_")}
    assert user_config == NS["CONFIG"]
    assert type(user_config["big"]) is int and user_config["big"] == 2**60


def test_summary_reducers_are_exact(stack):
    summary = stack.run_detail(PROJECT, "golden")["summary"]
    vals = [v for _, v in truth()["r/min"]]
    assert summary["r/min"] == min(vals)
    assert summary["r/max"] == max(vals)
    assert summary["r/mean"] == pytest.approx(sum(vals) / len(vals), rel=1e-12)
    assert summary["r/last"] == vals[-1]
    assert "r/none" not in summary
    last = NS["payload"](N_STEPS - 1)
    assert summary["train/loss"] == last["train/loss"]
    assert summary["bigint"] == 2**53 + N_STEPS - 1
    assert summary["txt"] == f"step-{N_STEPS - 1}"
    assert summary["flag"] is False
    assert summary["eval/acc"] == truth()["eval/acc"][-1][1]
    assert summary["p/a"] == 1.25 and summary["p/b"] == 2.5
    assert summary["late"] == 3.5
    assert summary["manual"] == "keep"


# ---------------------------------------------------------------------------------
# Catalog & raw values
# ---------------------------------------------------------------------------------


def test_catalog_lists_every_logged_key_with_exact_counts(stack):
    catalog = {
        c["key"]: c for c in stack.ok("GET", f"/projects/{PROJECT}/metrics/catalog")
    }
    expected = truth()
    assert set(expected) <= set(catalog), set(expected) - set(catalog)
    for key, pts in expected.items():
        assert catalog[key]["count"] == len(pts), key
        assert "golden" in catalog[key]["runs"]
        assert catalog[key]["numeric"] is (key in NUMERIC_KEYS), key


@pytest.mark.parametrize("key", NUMERIC_KEYS)
def test_every_numeric_value_roundtrips_bit_exact(stack, key):
    expected = truth()[key]
    points = _raw_points(stack, "golden", key)
    got = [(p["step"], point_value(p)) for p in points]
    assert [s for s, _ in got] == [s for s, _ in expected], key
    mismatches = [
        (s, e, g)
        for (s, e), (_, g) in zip(expected, got)
        if not same_value(float(e) if isinstance(g, float) else e, g)
    ]
    assert not mismatches, mismatches[:5]
    ints = [g for _, g in got if isinstance(g, int)]
    if key == "bigint":
        assert ints == [2**53 + s for s in range(N_STEPS)]


@pytest.mark.parametrize("key", NUMERIC_KEYS)
def test_exact_statistics_over_finite_values(stack, key):
    finite = [
        v for _, v in truth()[key] if isinstance(v, (int, float)) and math.isfinite(v)
    ]
    s = stack.metric_series(PROJECT, "golden", [key], raw=False, max_points=100)[key]
    stats = s["statistics"]
    assert stats["count"] == len(finite)
    assert stats["min"] == min(finite)
    assert stats["max"] == max(finite)
    assert stats["mean"] == pytest.approx(
        math.fsum(map(float, finite)) / len(finite), rel=1e-12, abs=1e-300
    )


def test_declared_step_metric_axis_uses_logged_x(stack):
    s = stack.metric_series(PROJECT, "golden", ["ax/val"], x_axis="defined")["ax/val"]
    assert [p["x"] for p in s["points"]] == [i * 4 for i in range(N_STEPS)]
    assert [p["y"] for p in s["points"]] == [float(i % 13) for i in range(N_STEPS)]


def test_commit_false_merges_into_one_row_and_explicit_step_is_kept(stack):
    pa = stack.metric_series(PROJECT, "golden", ["p/a"])["p/a"]["points"]
    pb = stack.metric_series(PROJECT, "golden", ["p/b"])["p/b"]["points"]
    late = stack.metric_series(PROJECT, "golden", ["late"])["late"]["points"]
    assert len(pa) == len(pb) == 1
    assert pa[0]["record_id"] == pb[0]["record_id"] and pa[0]["step"] == N_STEPS
    assert late[0]["step"] == 1000 and late[0]["y"] == 3.5


def test_http_and_offline_cli_return_identical_facts(stack):
    keys = "train/loss,bigint,np32,中文/损失,avg@1,eval/acc"
    strip = ("watermark", "read_at")
    online = stack.vis_ok(
        "metrics",
        PROJECT,
        "--runs",
        "golden",
        "--keys",
        keys,
        "--raw",
        "--max-points",
        "1000",
    )
    offline = stack.vis_ok(
        "metrics",
        PROJECT,
        "--runs",
        "golden",
        "--keys",
        keys,
        "--raw",
        "--max-points",
        "1000",
        offline=True,
    )
    for doc in (online, offline):
        for k in strip:
            doc.pop(k, None)
    assert online == offline
    on_run = stack.vis_ok("run-info", PROJECT, "golden")
    off_run = stack.vis_ok("run-info", PROJECT, "golden", offline=True)
    for k in ("config", "summary", "status", "exit_code", "last_step", "row_count"):
        assert on_run[k] == off_run[k], k
    assert stack.vis_ok("catalog", PROJECT) == stack.vis_ok(
        "catalog", PROJECT, offline=True
    )


# ---------------------------------------------------------------------------------
# Display downsampling vs exact facts
# ---------------------------------------------------------------------------------

LONG_WRITER = r"""
import math, random, trackio as wandb
random.seed(1)
run = wandb.init(project="fidelity", id="long", auto_log_cpu=False, auto_log_gpu=False,
                 settings=wandb.Settings(disable_git=True))
for s in range(20000):
    v = math.sin(s / 700.0) + random.random() * 0.01
    if s == 777: v = -40.0
    if s == 12345: v = 55.0
    if s == 15000: v = float("nan")
    wandb.log({"val": v})
run.finish()
"""


@pytest.fixture(scope="module")
def long_run(stack):
    stack.python(LONG_WRITER)
    return stack


@pytest.mark.parametrize("budget", [250, 512, 1000])
def test_downsampling_keeps_spikes_endpoints_and_exact_stats(long_run, budget):
    s = long_run.metric_series(PROJECT, "long", ["val"], raw=False, max_points=budget)[
        "val"
    ]
    assert s["downsampled"] is True and len(s["points"]) <= budget
    xs = [p["x"] for p in s["points"]]
    assert xs[0] == 0 and xs[-1] == 19999
    assert xs == sorted(xs)
    by_x = {p["x"]: p["y"] for p in s["points"]}
    assert by_x.get(777) == -40.0 and by_x.get(12345) == 55.0
    assert s["statistics"]["count"] == 19999
    assert s["statistics"]["min"] == -40.0 and s["statistics"]["max"] == 55.0


@pytest.mark.xfail(
    strict=True,
    reason="BUG: minmax display downsampling drops NaN/Inf markers (only finite y is ranked), "
    "so a divergence in a run longer than the UI point budget (250-1000) is invisible in charts",
)
def test_downsampled_series_keeps_nonfinite_markers(long_run):
    s = long_run.metric_series(PROJECT, "long", ["val"], raw=False, max_points=512)[
        "val"
    ]
    assert any(p.get("nonfinite") == "NaN" for p in s["points"])


# ---------------------------------------------------------------------------------
# Live recording, cache invalidation & concurrency
# ---------------------------------------------------------------------------------

LIVE_WRITER = r"""
import sys, time, trackio as wandb
run = wandb.init(project="fidelity", id="live", auto_log_cpu=False, auto_log_gpu=False,
                 settings=wandb.Settings(disable_git=True))
for s in range(40):
    wandb.log({"live/v": s * 1.5})
    if s % 5 == 4:
        run.flush()
        time.sleep(0.4)
run.finish()
"""


def test_live_points_stream_in_incrementally_with_ws_invalidation(stack):
    from websockets.sync.client import connect

    events: list[dict] = []
    stop = threading.Event()

    def listen():
        with connect(stack.url.replace("http", "ws") + "/api/vis/v1/events") as ws:
            ws.send(json.dumps({"project": PROJECT}))
            while not stop.is_set():
                try:
                    events.append(json.loads(ws.recv(timeout=0.5)))
                except TimeoutError:
                    continue

    listener = threading.Thread(target=listen, daemon=True)
    listener.start()
    time.sleep(1.0)
    proc = stack.spawn_python(LIVE_WRITER)

    seen: list[dict] = []
    after = 0
    counts: list[int] = []
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        try:
            s = stack.metric_series(PROJECT, "live", ["live/v"], after=after)["live/v"]
        except AssertionError:
            time.sleep(0.2)
            continue
        if s["points"]:
            seen.extend(s["points"])
            after = s["points"][-1]["record_id"]
        counts.append(len(seen))
        if len(seen) >= 40 and proc.poll() is not None:
            break
        time.sleep(0.2)
    proc.wait(timeout=30)
    stop.set()
    listener.join(timeout=5)

    assert proc.returncode == 0, proc.stderr.read() if proc.stderr else ""
    assert [p["y"] for p in seen] == [s * 1.5 for s in range(40)]
    assert len({c for c in counts if 0 < c < 40}) >= 2, (
        f"no incremental visibility: {counts}"
    )
    revs = [e for e in events if e.get("type") == "metrics.changed"]
    assert len(revs) >= 2, events
    assert stack.run_detail(PROJECT, "live")["status"] == "finished"


def test_raw_sql_mutation_invalidates_cached_reads(stack):
    """Columnar/series caches must never serve a value that differs from the fact table."""
    key = "precise"
    before = stack.metric_series(PROJECT, "golden", [key], raw=False, max_points=100)[
        key
    ]
    assert before["statistics"]["max"] != 999.0
    db = stack.data_dir / f"{PROJECT}.db"
    with sqlite3.connect(db, timeout=30) as conn:
        row_id, payload = conn.execute(
            "SELECT id, metrics FROM metrics WHERE run_id='golden' AND step=10"
        ).fetchone()
        data = json.loads(payload)
        data[key] = 999.0
        conn.execute(
            "UPDATE metrics SET metrics=? WHERE id=?", (json.dumps(data), row_id)
        )

    def refreshed():
        s = stack.metric_series(PROJECT, "golden", [key], raw=False, max_points=100)[
            key
        ]
        return s if s["statistics"]["max"] == 999.0 else None

    s = wait_until(
        refreshed, timeout=20, message="stale cached statistics after mutation"
    )
    raw = {p["step"]: p["y"] for p in _raw_points(stack, "golden", key)}
    assert raw[10] == 999.0 and s["statistics"]["count"] == N_STEPS
    with sqlite3.connect(db, timeout=30) as conn:
        data[key] = NS["payload"](10)[key]
        conn.execute(
            "UPDATE metrics SET metrics=? WHERE id=?", (json.dumps(data), row_id)
        )
    wait_until(
        lambda: stack.metric_series(
            PROJECT, "golden", [key], raw=False, max_points=100
        )[key]["statistics"]["max"]
        != 999.0,
        message="restore",
    )


PARALLEL_WRITER = r"""
import sys, trackio as wandb
rid = sys.argv[1]
run = wandb.init(project="fidelity", id=rid, auto_log_cpu=False, auto_log_gpu=False,
                 settings=wandb.Settings(disable_git=True))
for s in range(3000):
    wandb.log({"par/v": s + 0.25, "par/w": -s})
    if s % 500 == 0:
        run.flush()
run.finish()
assert run.write_failures == 0
"""


def test_concurrent_writers_with_concurrent_readers_lose_nothing(stack):
    rids = [f"par-{i}" for i in range(3)]
    errors: list[str] = []
    stop = threading.Event()

    def reader():
        while not stop.is_set():
            for rid in rids:
                res = stack.request(
                    "POST",
                    f"/projects/{PROJECT}/metrics/query",
                    {"run_ids": [rid], "metric_keys": ["par/v"], "max_points": 250},
                )
                if res.status not in (200, 404):
                    errors.append(f"{res.status}: {res.raw[:300]!r}")
            stack.request("GET", f"/projects/{PROJECT}/metrics/catalog")

    readers = [threading.Thread(target=reader, daemon=True) for _ in range(3)]
    for t in readers:
        t.start()
    procs = [stack.spawn_python(PARALLEL_WRITER, rid) for rid in rids]
    outs = [p.communicate(timeout=180) for p in procs]
    stop.set()
    for t in readers:
        t.join(timeout=30)
    for p, (_, err) in zip(procs, outs):
        assert p.returncode == 0, err
        assert "failed to flush" not in err, err
    assert not errors, errors[:3]
    for rid in rids:
        pts = _raw_points(stack, rid, "par/v")
        assert [p["y"] for p in pts] == [s + 0.25 for s in range(3000)]
        assert stack.run_detail(PROJECT, rid)["row_count"] == 3000


# ---------------------------------------------------------------------------------
# Lifecycle: resume, failure, crash
# ---------------------------------------------------------------------------------

LIFECYCLE = r"""
import os, signal, sys, time, trackio as wandb
mode = sys.argv[1]
kw = dict(project="fidelity", auto_log_cpu=False, auto_log_gpu=False,
          settings=wandb.Settings(disable_git=True))
if mode == "resume":
    for part in range(2):
        run = wandb.init(id="resumed", resume="allow", config={"part": part}, **kw)
        wandb.define_metric("y", summary="max")
        for s in range(3):
            wandb.log({"y": 10 - part * 10 + s})
        run.finish()
elif mode == "exception":
    with wandb.init(id="raised", **kw):
        wandb.log({"x": 1.0})
        raise RuntimeError("boom")
elif mode == "exit_code":
    run = wandb.init(id="exit3", **kw)
    wandb.log({"x": 1.0})
    run.finish(exit_code=3)
elif mode in ("sigkill", "sigterm"):
    run = wandb.init(id=mode, **kw)
    for s in range(5):
        wandb.log({"x": float(s)})
    run.flush()
    os.kill(os.getpid(), signal.SIGKILL if mode == "sigkill" else signal.SIGTERM)
    time.sleep(5)
elif mode in ("config_nan", "config_inf"):
    bad = float("nan") if mode == "config_nan" else float("inf")
    run = wandb.init(id=mode, config={"clip": bad, "lr": 1e-3}, **kw)
    for s in range(5):
        wandb.log({"x": float(s)})
    run.finish()
elif mode == "timestamps":
    run = wandb.init(id="timestamps", **kw)
    for s in range(4):
        wandb.log({"t": float(s)})
        time.sleep(0.2)
    run.finish()
elif mode == "nested":
    run = wandb.init(id="nested", **kw)
    for s in range(5):
        wandb.log({"opt": {"lr": 0.1 * s, "mom": {"beta1": 0.9}}})
    run.finish()
"""


def test_resume_continues_steps_config_and_reducer_state(stack):
    stack.python(LIFECYCLE, "resume")
    run = stack.run_detail(PROJECT, "resumed")
    assert (
        run["status"] == "finished" and run["last_step"] == 5 and run["row_count"] == 6
    )
    assert run["summary"]["y"] == 12
    assert run["config"]["part"] == 1
    assert len(run["attempts"]) == 2
    pts = stack.metric_series(PROJECT, "resumed", ["y"])["y"]["points"]
    assert [(p["step"], p["y"]) for p in pts] == [
        (0, 10),
        (1, 11),
        (2, 12),
        (3, 0),
        (4, 1),
        (5, 2),
    ]


def test_exception_and_explicit_exit_code_mark_run_failed(stack):
    proc = stack.python(LIFECYCLE, "exception", check=False)
    assert proc.returncode != 0 and "boom" in proc.stderr
    stack.python(LIFECYCLE, "exit_code")
    raised = stack.run_detail(PROJECT, "raised")
    exit3 = stack.run_detail(PROJECT, "exit3")
    assert raised["status"] == "failed" and raised["exit_code"] == 1
    assert exit3["status"] == "failed" and exit3["exit_code"] == 3
    assert raised["summary"]["x"] == 1.0


@pytest.mark.parametrize("mode", ["sigkill", "sigterm"])
def test_killed_process_keeps_flushed_points(stack, mode):
    stack.python(LIFECYCLE, mode, check=False)
    pts = stack.metric_series(PROJECT, mode, ["x"])["x"]["points"]
    assert [p["y"] for p in pts] == [0.0, 1.0, 2.0, 3.0, 4.0]


@pytest.mark.xfail(
    strict=True,
    reason="BUG: no liveness/crash detection; a SIGKILL/SIGTERM'd (OOM, preempted) run reports "
    "status='running' forever, so linked Idea cards never reach 'Needs review'",
)
@pytest.mark.parametrize("mode", ["sigkill", "sigterm"])
def test_killed_process_is_not_reported_running_forever(stack, mode):
    stack.python(LIFECYCLE, mode, check=False)
    time.sleep(3)
    assert stack.run_detail(PROJECT, mode)["status"] != "running"


@pytest.mark.xfail(
    strict=True,
    reason="BUG: a NaN/Inf value in wandb.init(config=...) makes run registration fail "
    "(storage.dumps allow_nan=False); every metric flush is then rejected and quarantined, "
    "the script exits 0 and the run never appears",
)
@pytest.mark.parametrize("mode", ["config_nan", "config_inf"])
def test_nonfinite_config_value_does_not_lose_the_run(stack, mode):
    stack.python(LIFECYCLE, mode)
    time.sleep(2)
    res = stack.request("GET", f"/projects/{PROJECT}/runs/{mode}")
    assert res.status == 200, res.raw[:300]
    assert res.body["row_count"] == 5


@pytest.mark.xfail(
    strict=True,
    reason="BUG: metric timestamps are stamped at background flush time (0.5 s batches), "
    "not at wandb.log() time, so wall-clock/relative-time axes collapse logs into steps",
)
def test_each_log_call_gets_its_own_timestamp(stack):
    stack.python(LIFECYCLE, "timestamps")
    pts = stack.metric_series(PROJECT, "timestamps", ["t"])["t"]["points"]
    stamps = [p["timestamp"] for p in pts]
    assert len(set(stamps)) == 4, stamps


@pytest.mark.xfail(
    strict=True,
    reason="GAP: nested dict metrics (W&B flattens {'opt': {'lr': ..}} to 'opt.lr') are stored "
    "as one non-numeric key and can never be charted or queried",
)
def test_nested_dict_metrics_are_plottable(stack):
    stack.python(LIFECYCLE, "nested")
    keys = {c["key"] for c in stack.ok("GET", f"/projects/{PROJECT}/metrics/catalog")}
    assert {"opt/lr", "opt.lr"} & keys, sorted(k for k in keys if k.startswith("opt"))


# ---------------------------------------------------------------------------------
# Tables & media
# ---------------------------------------------------------------------------------

TABLE_WRITER = r"""
import trackio as wandb
from PIL import Image
run = wandb.init(project="fidelity", id="tables", auto_log_cpu=False, auto_log_gpu=False,
                 settings=wandb.Settings(disable_git=True))
rows = [[f"q{i}", f"answer {i} – 中文", round(i * 0.1, 3), i % 2 == 0] for i in range(30)]
wandb.log({"eval/samples": wandb.Table(columns=["id", "text", "reward", "ok"], data=rows)})
wandb.log({"media/img": wandb.Image(Image.new("RGB", (8, 6), (10, 20, 30)), caption="cap-1")})
run.finish()
"""


def test_table_rows_roundtrip_exactly(stack):
    stack.python(TABLE_WRITER)
    res = stack.ok(
        "POST",
        f"/projects/{PROJECT}/tables/query",
        {"keys": ["eval/samples"], "run_ids": ["tables"], "limit": 100, "offset": 0},
    )
    rows = res.get("rows") or res.get("items")
    assert rows is not None, list(res)
    assert len(rows) == 30 and res.get("total", 30) == 30
    flat = json.dumps(rows, ensure_ascii=False)
    for i in range(30):
        assert f"answer {i} – 中文" in flat
    catalog = json.dumps(stack.ok("GET", f"/projects/{PROJECT}/tables/catalog"))
    assert "eval/samples" in catalog


@pytest.mark.xfail(
    strict=True,
    reason="BUG: records rejected during replay are moved to <data_dir>/quarantine/ but neither "
    "/diagnostics (`vis doctor`) nor the UI reports them; silent loss stays invisible",
)
def test_quarantined_records_are_reported_by_diagnostics(stack):
    stack.python(LIFECYCLE, "config_nan")
    wait_until(
        lambda: any((stack.data_dir / "quarantine").glob("*/*.jsonl")),
        timeout=30,
        message="precondition: replay should quarantine the rejected batch",
    )
    diag = stack.ok("GET", "/diagnostics")
    assert diag["healthy"] is False or "quarantin" in json.dumps(diag).lower()
