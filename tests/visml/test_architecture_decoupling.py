"""Axiomatic Design decoupling & contract-boundary regression suite.

Guards the structural DAG invariant (zero multi-node SCCs in `visml/`) and every
isolated cross-functional boundary:
- F05/F06: Metric snapshot truth vs CAS-guarded cache publication (2x2 matrix)
- F07/F11: Guarded independences (comparison != chart cache; notes != runs)
- F08: Table versioning decoupled from scalar-only appends & tracking internals
- F13: Layout commit receipt decoupled from post-commit catalog failures
- F15: Composite version vectors & zero unrelated Idea recomputation on layout R/W
- F16: WebSocket metric notifications isolated from workspace/Idea failures
- F17: Overview summary decoupled from online table_catalog full scan & ideas.snapshot
"""

from __future__ import annotations

import ast
import json
import os
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import patch

import pytest
from starlette.testclient import TestClient

from visml import (
    comparison,
    ideas,
    layouts,
    notes,
    overview,
    subscriptions,
    tables,
)
from visml import tracking as t
from visml.app import API, create_app
from visml.storage import db, project_path


def _import_graph(*, include_local: bool) -> dict[str, set[str]]:
    pkg_dir = Path(__file__).resolve().parents[2] / "visml"
    trees = {
        f.stem: ast.parse(f.read_text(encoding="utf-8"))
        for f in pkg_dir.glob("*.py")
        if f.stem != "__init__"
    }
    edges: dict[str, set[str]] = {name: set() for name in trees}
    for name, tree in trees.items():
        nodes = ast.walk(tree) if include_local else tree.body
        for node in nodes:
            if isinstance(node, ast.ImportFrom) and node.module == "visml":
                edges[name].update(item.name for item in node.names)
            elif isinstance(node, ast.ImportFrom) and (node.module or "").startswith(
                "visml."
            ):
                edges[name].add(node.module.split(".")[1])
            elif isinstance(node, ast.Import):
                edges[name].update(
                    item.name.split(".")[1]
                    for item in node.names
                    if item.name.startswith("visml.")
                )
        edges[name].intersection_update(trees)
        edges[name].discard(name)
    return edges


def _multi_node_sccs(edges: dict[str, set[str]]) -> list[tuple[str, ...]]:
    reach = {k: {k} | v for k, v in edges.items()}
    for k in reach:
        for i in reach:
            if k in reach[i]:
                reach[i].update(reach[k])
    groups = {tuple(sorted(j for j in reach[k] if k in reach[j])) for k in reach}
    return sorted(g for g in groups if len(g) > 1)


def test_visml_module_import_graph_is_strict_dag():
    top_edges = _import_graph(include_local=False)
    all_edges = _import_graph(include_local=True)

    assert _multi_node_sccs(top_edges) == []
    assert _multi_node_sccs(all_edges) == []

    # Key architectural boundaries from target design matrix:
    assert all_edges["storage"].issubset({"admission", "projections", "read_guard"})
    assert all_edges["projections"] == set()
    assert all_edges["sidecar"] == set()
    assert all_edges["fs_ops"].issubset({"admission", "sidecar"})
    assert "backup" not in all_edges["run_moves"]
    assert all_edges["contracts"] == set()
    assert all_edges["series_cache"].issubset({"sidecar"})
    assert all_edges["query_cache"].issubset({"sidecar"})
    assert all_edges["columnar"] == set()
    assert "tracking" not in all_edges["tables"]
    assert "tracking" not in all_edges["comparison"]
    assert "ideas" not in all_edges["notes"]
    assert all_edges["uri"] == set()
    assert all_edges["admission"] == set()
    assert all("trackio_bridge" not in deps for deps in all_edges.values())

    # Pure Markdown + Git notes layer must have zero SQLite or Trackio DB coupling
    notes_tree = ast.parse(
        (Path(__file__).resolve().parents[2] / "visml" / "notes.py").read_text(
            encoding="utf-8"
        )
    )
    notes_imported_names: set[str] = set()
    for node in ast.walk(notes_tree):
        if isinstance(node, ast.Import):
            notes_imported_names.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            notes_imported_names.add(mod)
            notes_imported_names.update(f"{mod}.{a.name}" for a in node.names)
    assert not any(
        name == "sqlite3" or name.startswith("trackio") or name == "visml.storage.db"
        for name in notes_imported_names
    ), f"notes.py must remain DB-free; found {sorted(notes_imported_names)}"

    # `.visml-cache` substrate must be centralized in Layer-0 `visml/sidecar.py`:
    # sidecar SQLite modules must not bypass `open_sidecar_sqlite` with raw `sqlite3.connect`.
    pkg_dir = Path(__file__).resolve().parents[2] / "visml"
    raw_cache_literals: list[str] = []
    for path in sorted(pkg_dir.glob("*.py")):
        if path.stem == "sidecar":
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if (
                isinstance(node, ast.Constant)
                and isinstance(node.value, str)
                and node.value == ".visml-cache"
            ):
                raw_cache_literals.append(path.name)
                break
    assert raw_cache_literals == [], (
        f"Hardcoded '.visml-cache' must use visml.sidecar: {raw_cache_literals}"
    )

    for mod_name in ("query_cache.py", "series_cache.py", "rollout_index.py"):
        tree = ast.parse((pkg_dir / mod_name).read_text(encoding="utf-8"))
        raw_connects = [
            node.lineno
            for node in ast.walk(tree)
            if isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "connect"
            and isinstance(node.func.value, ast.Name)
            and node.func.value.id == "sqlite3"
        ]
        assert raw_connects == [], (
            f"{mod_name} must use visml.sidecar.open_sidecar_sqlite (lines {raw_connects})"
        )


def test_sidecar_open_sqlite_closes_connection_on_setup_failure(tmp_path):
    """If on_open or PRAGMA fails, open_sidecar_sqlite must close the connection."""
    from visml.sidecar import open_sidecar_sqlite, sidecar_path

    db_file = sidecar_path(tmp_path, "leak-check.sqlite", create=True)
    captured: list[sqlite3.Connection] = []

    def boom(conn: sqlite3.Connection) -> None:
        captured.append(conn)
        raise RuntimeError("setup failure")

    with pytest.raises(RuntimeError, match="setup failure"):
        open_sidecar_sqlite(db_file, write=True, on_open=boom)

    assert len(captured) == 1
    with pytest.raises(sqlite3.ProgrammingError):
        captured[0].execute("SELECT 1")


def test_trackio_spi_dynamic_attrs_reflect_reset_and_reregister():
    """trackio.Config / trackio.Settings must not stale-cache across SPI reset."""
    import trackio
    from trackio._spi import DefaultSettings, get_spi, register_spi, reset_spi

    original = get_spi()
    try:
        reset_spi(allow_autodiscovery=False)
        assert trackio.Config is dict
        assert trackio.Settings is DefaultSettings
    finally:
        register_spi(original)
    assert trackio.Config is original.config_cls
    assert trackio.Settings is original.settings_cls


@pytest.mark.parametrize("serial", [True, False])
@pytest.mark.parametrize("incremental", [True, False])
def test_metric_snapshot_truth_and_cas_cache_publication_matrix(
    experiment, serial: bool, incremental: bool
):
    """2x2 (serial/overtake x delta/full) must keep every snapshot exact and never corrupt cache."""
    project = (
        f"ad-{'serial' if serial else 'overtake'}-{'delta' if incremental else 'full'}"
    )
    t.create_project(project)
    sql = (
        "INSERT INTO metrics(run_id,run_name,timestamp,step,metrics) "
        "VALUES('r','r','2026-12-11T00:00:00',?,?)"
    )
    with db(project) as conn:
        conn.executemany(
            sql,
            [(k, json.dumps({"a": k} if k else {"a": 0, "b": 1})) for k in range(100)],
        )

    def append(step: int, values: dict):
        with db(project) as conn:
            conn.execute(sql, (step, json.dumps(values)))

    def read(limit: int = 250):
        res = t.metric_query(project, ["r"], ["a", "b"], max_points=limit)
        b = next(item for item in res["series"] if item["metric_key"] == "b")
        return [pt["step"] for pt in b["points"]], b["statistics"]["mean"]

    original_publish = t.series_cache.persist
    ready, release = threading.Event(), threading.Event()

    def observed_publish(*args, **kwargs):
        if not ready.is_set():
            ready.set()
            if not release.wait(10):
                raise TimeoutError("Writer barrier never released")
        return original_publish(*args, **kwargs)

    mutex = threading.Lock()
    arrived = threading.Event()

    def scheduled_read(newer: bool):
        if newer:
            arrived.set()
        with mutex if serial else nullcontext():
            return read()

    # Warm initial cache at rev 100
    assert read() == ([0], 1.0)
    append(100, {"a": 100})

    with (
        patch.object(t.series_cache, "persist", observed_publish),
        patch.object(t, "_SERIES_INCREMENTAL_MAX_DELTA", 2000 if incremental else 0),
    ):
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(scheduled_read, False)
            try:
                assert ready.wait(10)
                append(101, {"b": 9})
                second = pool.submit(scheduled_read, True)
                assert arrived.wait(10)
                if not serial:
                    second.result(timeout=10)
            finally:
                release.set()
            old = first.result(timeout=10)
            new = second.result(timeout=10)

        append(102, {"a": 102})
        final = read()

    assert old == ([0], 1.0)
    assert new == ([0, 101], 5.0)
    assert final == ([0, 101], 5.0)
    assert read(1000) == ([0, 101], 5.0)


def test_layout_put_does_not_commit_when_catalog_fails_and_commit_layout_is_independent(
    experiment,
):
    client = TestClient(create_app(lock=False), base_url="http://localhost")
    url = f"{API}/projects/test-project/layouts/runs"
    body = {
        "expected_revision": 0,
        "payload": {"panels": [], "collapsed_sections": ["train"]},
    }

    with patch.object(
        t, "catalog", side_effect=sqlite3.OperationalError("catalog down")
    ):
        failed = client.put(url, json=body)
        assert failed.status_code == 503

    # Nothing was committed when catalog failed pre-commit
    after_fail = client.get(url).json()
    assert after_fail["revision"] == 0

    # Retrying with expected_revision=0 succeeds cleanly (no phantom 409)
    ok = client.put(url, json=body)
    assert ok.status_code == 200
    assert ok.json()["revision"] == 1
    assert ok.json()["payload"]["collapsed_sections"] == ["train"]

    # Pure commit_layout command succeeds even when catalog is unavailable
    with patch.object(
        t, "catalog", side_effect=sqlite3.OperationalError("catalog down")
    ):
        committed = layouts.commit_layout(
            "test-project",
            {"panels": [], "collapsed_sections": ["eval"]},
            1,
        )
        assert committed["revision"] == 2
    client.close()


def test_table_catalog_skips_scalar_only_appends_but_tracks_table_mutations(experiment):
    p = "table-decouple"
    t.create_project(p)
    sql = (
        "INSERT INTO metrics(run_id,run_name,timestamp,step,metrics) "
        "VALUES('r1','r1','2026-12-11T00:00:00',?,?)"
    )
    with db(p) as conn:
        conn.execute(sql, (0, json.dumps({"loss": 1.0})))

    assert tables.table_catalog(p) == []

    with patch.object(
        tables, "_scan_run_tables", wraps=tables._scan_run_tables
    ) as scan:
        # Pure scalar append must NOT trigger table scan
        with db(p) as conn:
            conn.execute(sql, (1, json.dumps({"loss": 0.5})))
        assert tables.table_catalog(p) == []
        assert scan.call_count == 0

        # Mixed scalar + table row MUST trigger scan
        with db(p) as conn:
            conn.execute(
                sql,
                (
                    2,
                    json.dumps(
                        {
                            "loss": 0.25,
                            "samples": {
                                "_type": "trackio.table",
                                "_value": [{"prompt": "hi", "score": 1}],
                            },
                        }
                    ),
                ),
            )
        cat = tables.table_catalog(p)
        assert scan.call_count == 1
        assert [entry["key"] for entry in cat] == ["samples"]

        # Deleting the table row MUST invalidate and remove the table key
        with db(p) as conn:
            conn.execute("DELETE FROM metrics WHERE run_id='r1' AND step=2")
        assert tables.table_catalog(p) == []
        assert scan.call_count == 2


def test_subscriptions_layout_isolation_and_external_append_coherence(experiment):
    p = "subs-decouple"
    t.create_project(p)
    sql = (
        "INSERT INTO metrics(run_id,run_name,timestamp,step,metrics) "
        "VALUES('r1','r1','2026-12-11T00:00:00',?,?)"
    )
    with db(p) as conn:
        conn.execute(sql, (0, json.dumps({"loss": 1.0})))

    layouts.save_layout(p, {"panels": []}, 0)
    subscriptions.state(p)

    with patch.object(ideas, "snapshot", wraps=ideas.snapshot) as snap:
        subscriptions.state(p)
        assert snap.call_count == 0

        layouts.get_layout(p)
        subscriptions.state(p)
        assert snap.call_count == 0

        layouts.save_layout(p, {"panels": [], "collapsed_sections": ["train"]}, 1)
        subscriptions.state(p)
        assert snap.call_count == 0

    # External SQLite connection append must update both runs and ideas sections
    before = subscriptions.state(p)["sections"]
    with sqlite3.connect(project_path(p)) as ext_conn:
        ext_conn.execute(sql, (1, json.dumps({"loss": 0.5})))
    ext_conn.close()
    after = subscriptions.state(p)["sections"]
    direct_ideas_rev = ideas.snapshot(p)["revision"]
    assert after["runs"] != before["runs"]
    assert after["ideas"] != before["ideas"]
    assert after["ideas"] == direct_ideas_rev


def test_websocket_metrics_channel_survives_idea_snapshot_failure(experiment):
    p = "test-project"
    client = TestClient(create_app(lock=False), base_url="http://localhost")
    subscriptions.invalidate_cache(p)

    with patch.object(ideas, "snapshot", side_effect=ValueError("broken idea")):
        # HTTP /state keeps explicit failure semantics
        assert client.get(f"{API}/projects/{p}/state").status_code == 400
        # Metric HTTP query unaffected
        metric = {
            "run_ids": [experiment.id],
            "metric_keys": ["loss"],
            "max_points": 250,
        }
        assert (
            client.post(f"{API}/projects/{p}/metrics/query", json=metric).status_code
            == 200
        )
        # WebSocket stays open: delivers metrics.changed AND workspace.changed without 4400
        with client.websocket_connect(f"ws://localhost{API}/events") as ws:
            ws.send_json({"project": p})
            first = ws.receive_json()
            second = ws.receive_json()
            assert first["type"] == "metrics.changed"
            assert second["type"] == "workspace.changed"
            assert "runs" in second["sections"]
    client.close()


def test_overview_isolated_from_table_catalog_and_idea_snapshot_errors(experiment):
    p = "test-project"
    client = TestClient(create_app(lock=False), base_url="http://localhost")
    with (
        patch.object(
            tables, "table_catalog", side_effect=sqlite3.OperationalError("down")
        ),
        patch.object(ideas, "snapshot", side_effect=ValueError("down")),
    ):
        resp = client.get(f"{API}/projects/{p}/overview")
        assert resp.status_code == 200
        body = resp.json()
        assert body["counts"]["runs"] >= 1
        assert "tables" in body["counts"]
        assert "ideas" in body["counts"]
    client.close()


def test_guarded_independences_comparison_and_plain_notes(experiment):
    import trackio

    p = "test-project"
    r2 = trackio.init(
        project=p,
        id="second-run",
        auto_log_cpu=False,
        auto_log_gpu=False,
        settings=trackio.Settings(disable_git=True),
    )
    for step in range(4):
        r2.log({"loss": float(step + 1)}, step=step)
    r2.finish()
    notes.write_note(f"projects/{p}/plain.md", "# Plain Note\n", None)

    with (
        patch.object(
            t, "metric_query", side_effect=AssertionError("unexpected chart query")
        ),
        patch.object(
            t,
            "_get_or_build_run_series",
            side_effect=AssertionError("unexpected chart cache read"),
        ),
    ):
        res = comparison.compare_runs(
            p, experiment.id, "second-run", metric_keys=["loss"]
        )
        assert res["metrics"][0]["metric_key"] == "loss"
        assert res["metrics"][0]["right"]["mean"] == 2.5

    with patch.object(t, "runs", side_effect=RuntimeError("runs blocked")):
        assert notes.read_note(f"projects/{p}/plain.md")["text"] == "# Plain Note\n"
        assert isinstance(overview.project_overview, object)


# ---------------------------------------------------------------------------
# A0–A5 Complete Decoupling Acceptance Gates (G01–G13)
# ---------------------------------------------------------------------------


def test_cross_package_trackio_visml_has_zero_sccs():
    """A5: No cross-package dependency cycles between `trackio` and `visml`."""
    root = Path(__file__).resolve().parents[2]
    src: dict[str, ast.AST] = {}
    for pkg in ("visml", "trackio"):
        for path in sorted((root / pkg).glob("*.py")):
            if path.name == "__init__.py":
                continue
            src[f"{pkg}.{path.stem}"] = ast.parse(path.read_text(encoding="utf-8"))

    edges: dict[str, set[str]] = {k: set() for k in src}
    for mod, tree in src.items():
        pkg = mod.split(".")[0]
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                base = (pkg + "." if node.level == 1 else "") + (node.module or "")
                edges[mod].add(base)
                for alias in node.names:
                    edges[mod].add(base.rstrip(".") + "." + alias.name)
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    edges[mod].add(alias.name)
        edges[mod].intersection_update(src)
        edges[mod].discard(mod)

    all_sccs = _multi_node_sccs(edges)
    cross_sccs = [
        grp
        for grp in all_sccs
        if any(m.startswith("visml.") for m in grp)
        and any(m.startswith("trackio.") for m in grp)
    ]
    assert cross_sccs == []


def test_trackio_package_has_zero_static_visml_imports():
    """Unidirectional package boundary: `trackio/` must never statically import `visml`."""
    root = Path(__file__).resolve().parents[2] / "trackio"
    offenders: list[tuple[str, str]] = []
    for path in sorted(root.rglob("*.py")):
        if "frontend" in path.parts:
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.name == "visml" or alias.name.startswith("visml."):
                        offenders.append((str(path.relative_to(root)), alias.name))
            elif isinstance(node, ast.ImportFrom):
                mod = node.module or ""
                if mod == "visml" or mod.startswith("visml."):
                    offenders.append((str(path.relative_to(root)), mod))
    assert offenders == [], f"Found static trackio->visml imports: {offenders}"


def test_a0_commit_boundary_failed_write_replay_idempotency_and_idle_skip(
    isolated_storage,
):
    """G01 / A0: Uncommitted values stay in training-side summary only; replay is idempotent; idle ticks skip DB writes."""
    import trackio
    from trackio import fragments
    from trackio.sqlite_storage import SQLiteStorage
    from visml import sdk

    p = "a0-commit"
    run = trackio.init(
        project=p,
        id="r1",
        auto_log_cpu=False,
        auto_log_gpu=False,
        settings=trackio.Settings(disable_git=True),
    )
    # Visible before first data point
    assert any(r["id"] == "r1" and r["status"] == "running" for r in t.runs(p))

    run.define_metric("loss", summary="mean")
    run.summary["custom_note"] = "keep-me"
    run.log({"loss": 1.0}, step=0)
    assert run.flush() is True

    # Idle persist_state ticks with no state changes must execute 0 DB write transactions.
    with patch.object(sdk, "db", wraps=sdk.db) as db_spy:
        sdk.persist_state(run)
        sdk.persist_state(run)
        assert db_spy.call_count == 0

    # Nested config mutation MUST be detected and persisted.
    run.config["nested"] = {"lr": 0.01}
    with patch.object(sdk, "db", wraps=sdk.db) as db_spy:
        sdk.persist_state(run)
        assert db_spy.call_count == 1

    # Simulate SQLite write failure for loss=9: falls back to local JSONL inbox.
    with patch.object(
        SQLiteStorage, "bulk_log", side_effect=OSError("simulated outage")
    ):
        run.log({"loss": 9.0}, step=1)
        run.flush()

    # Instant training-side summary sees mean(1, 9) = 5.0 immediately.
    assert run.summary["loss"] == pytest.approx(5.0)
    # Committed fact query and committed auto-summary MUST still reflect only loss=1.0,
    # while explicit manual override ("custom_note") is preserved.
    committed_run = next(r for r in t.runs(p) if r["id"] == "r1")
    assert committed_run["summary"]["loss"] == pytest.approx(1.0)
    assert committed_run["summary"]["custom_note"] == "keep-me"
    q_before = t.metric_query(p, ["r1"], ["loss"], max_points=50)["series"][0]
    assert q_before["statistics"]["count"] == 1
    assert q_before["statistics"]["mean"] == pytest.approx(1.0)

    # Capture fragment bytes so we can replay the exact same record twice.
    inbox_files = list(fragments.local_inbox_dir().rglob("*.jsonl"))
    assert len(inbox_files) >= 1
    saved_records = []
    for fpath in inbox_files:
        saved_records.extend(fragments.parse_fragment_bytes(fpath.read_bytes()))
    assert len(saved_records) == 1

    # Replay 1: inserts loss=9, advances committed auto-summary to mean(1, 9) = 5.0.
    assert fragments.import_inbox_dir() == 1
    committed_after = next(r for r in t.runs(p) if r["id"] == "r1")
    assert committed_after["summary"]["loss"] == pytest.approx(5.0)
    assert committed_after["summary"]["custom_note"] == "keep-me"

    # Replay 2 (duplicate log_id): 0 new inserts, still 2 rows, mean stays 5.0!
    assert fragments.import_records(saved_records) == 0
    committed_dup = next(r for r in t.runs(p) if r["id"] == "r1")
    assert committed_dup["summary"]["loss"] == pytest.approx(5.0)
    q_after = t.metric_query(p, ["r1"], ["loss"], max_points=50)["series"][0]
    assert q_after["statistics"]["count"] == 2
    assert q_after["statistics"]["mean"] == pytest.approx(5.0)
    run.finish()


def test_a1_legacy_poisoned_v1_series_cache_is_never_trusted(isolated_storage):
    """G05 / A1: Legacy poisoned vis_series_cache* rows are ignored; v3 rebuilds exact stats."""
    import zlib

    import orjson

    p = "a1-upgrade"
    t.create_project(p)
    with db(p) as conn:
        for i in range(100):
            payload = {"a": float(i), "b": 1.0} if i == 0 else {"a": float(i)}
            conn.execute(
                "INSERT INTO metrics(run_id,run_name,timestamp,step,metrics) VALUES('r','r','2026-12-11T00:00:00',?,?)",
                (i, json.dumps(payload)),
            )
        conn.execute(
            "INSERT INTO metrics(run_id,run_name,timestamp,step,metrics) VALUES('r','r','2026-12-11T00:00:00',100,'{\"a\":100}')"
        )
        conn.execute(
            "INSERT INTO metrics(run_id,run_name,timestamp,step,metrics) VALUES('r','r','2026-12-11T00:00:00',101,'{\"b\":9}')"
        )
        conn.execute(
            "INSERT INTO metrics(run_id,run_name,timestamp,step,metrics) VALUES('r','r','2026-12-11T00:00:00',102,'{\"a\":102}')"
        )
        # Inject poisoned legacy v1 cache tables matching exact rev=103 with duplicate b point (mean 6.33)
        conn.execute(
            "CREATE TABLE IF NOT EXISTS vis_series_cache_runs("
            "run_id TEXT NOT NULL, x_axis TEXT NOT NULL, revision INTEGER NOT NULL,"
            " defs_hash TEXT NOT NULL, max_points INTEGER NOT NULL,"
            " last_metric_id INTEGER NOT NULL DEFAULT 0,"
            " cached_row_count INTEGER NOT NULL DEFAULT 0,"
            " mutation_seq INTEGER NOT NULL DEFAULT -1,"
            " PRIMARY KEY(run_id, x_axis)) WITHOUT ROWID"
        )
        conn.execute(
            "CREATE TABLE IF NOT EXISTS vis_series_cache("
            "run_id TEXT NOT NULL, x_axis TEXT NOT NULL, metric_key TEXT NOT NULL,"
            " original_count INTEGER NOT NULL, stat_count INTEGER NOT NULL,"
            " stat_min REAL, stat_max REAL, stat_sum REAL NOT NULL, points BLOB NOT NULL,"
            " PRIMARY KEY(run_id, x_axis, metric_key)) WITHOUT ROWID"
        )
        rev = conn.execute(
            "SELECT revision FROM vis_data_revisions WHERE run_id='r'"
        ).fetchone()[0]
        poisoned_pts = zlib.compress(
            orjson.dumps(
                [
                    [0, 1.0, 0, 1, "2026-12-11T00:00:00", None],
                    [101, 9.0, 101, 102, "2026-12-11T00:00:00", None],
                    [101, 9.0, 101, 102, "2026-12-11T00:00:00", None],
                ]
            ),
            level=1,
        )
        conn.execute(
            "INSERT INTO vis_series_cache_runs VALUES('r','step',?,'',512,103,103,0)",
            (rev,),
        )
        conn.execute(
            "INSERT INTO vis_series_cache VALUES('r','step','b',3,3,1.0,9.0,19.0,?)",
            (poisoned_pts,),
        )

    for budget in (250, 1000):
        res = t.metric_query(p, ["r"], ["a", "b"], max_points=budget)
        b_series = next(s for s in res["series"] if s["metric_key"] == "b")
        assert [pt["step"] for pt in b_series["points"]] == [0, 101]
        assert b_series["statistics"]["count"] == 2
        assert b_series["statistics"]["mean"] == pytest.approx(5.0)

    # Append unrelated scalar and confirm v2 stays exact (never falls back to v1).
    with db(p) as conn:
        conn.execute(
            "INSERT INTO metrics(run_id,run_name,timestamp,step,metrics) VALUES('r','r','2026-12-11T00:00:00',103,'{\"a\":103}')"
        )
    res_after = t.metric_query(p, ["r"], ["a", "b"], max_points=250)
    b_after = next(s for s in res_after["series"] if s["metric_key"] == "b")
    assert [pt["step"] for pt in b_after["points"]] == [0, 101]
    assert b_after["statistics"]["mean"] == pytest.approx(5.0)


def test_a2_chunked_delta_above_2000_and_shared_lock_budget(isolated_storage):
    """G06 / A2: Appending >2000 rows uses chunked delta (0 full rescans); held write lock has bounded total wait."""
    import time

    from visml import series_cache
    from visml.storage import project_path

    p = "a2-scale"
    t.create_project(p)
    runs = [f"r{i}" for i in range(12)]
    with db(p) as conn:
        conn.executemany(
            "INSERT INTO metrics(run_id,run_name,timestamp,step,metrics) VALUES(?,?,'2026-12-11T00:00:00',?,?)",
            [
                (r, r, i, json.dumps({"loss": float(i)}))
                for r in runs
                for i in range(20)
            ],
        )

    # Warm v3 projection for all 12 runs
    baseline = t.metric_query(p, runs, ["loss"], max_points=250)
    assert len(baseline["series"]) == 12

    # Append 2,005 rows (> 2,000 chunk size) to r0 -> MUST use chunked delta with 0 full extractions!
    with db(p) as conn:
        conn.executemany(
            "INSERT INTO metrics(run_id,run_name,timestamp,step,metrics) VALUES('r0','r0','2026-12-11T00:00:00',?,?)",
            [(20 + i, json.dumps({"loss": float(20 + i)})) for i in range(2005)],
        )
    with patch.object(
        t, "_extract_run_series_cache", wraps=t._extract_run_series_cache
    ) as full_spy:
        res_2005 = t.metric_query(p, ["r0"], ["loss"], max_points=250)
        assert full_spy.call_count == 0
    s0 = res_2005["series"][0]
    assert s0["original_count"] == 2025
    assert s0["statistics"]["count"] == 2025
    assert s0["statistics"]["min"] == pytest.approx(0.0)
    assert s0["statistics"]["max"] == pytest.approx(2024.0)
    assert s0["statistics"]["mean"] == pytest.approx(1012.0)

    # Disabling cache publication MUST return identical series & watermarks.
    with patch.object(series_cache, "CACHE_PUBLISH_ENABLED", False):
        res_nopub = t.metric_query(p, ["r0"], ["loss"], max_points=250)
    assert res_nopub["watermark"] == res_2005["watermark"]
    assert res_nopub["series"][0]["statistics"] == s0["statistics"]

    # Append 1 row to all 12 runs, hold external BEGIN IMMEDIATE write lock, and verify
    # shared PublishBudget caps total wait (~250ms, NOT 12 * 250ms = 3s).
    with db(p) as conn:
        conn.executemany(
            "INSERT INTO metrics(run_id,run_name,timestamp,step,metrics) VALUES(?,?,'2026-12-11T00:00:00',9999,'{\"loss\":9.0}')",
            [(r, r) for r in runs],
        )
    holder = sqlite3.connect(project_path(p))
    try:
        holder.execute("BEGIN IMMEDIATE")
        t0 = time.monotonic()
        res_locked = t.metric_query(p, runs, ["loss"], max_points=250)
        elapsed = time.monotonic() - t0
    finally:
        holder.rollback()
        holder.close()
    assert len(res_locked["series"]) == 12
    assert elapsed < 1.0


def test_a3_readonly_table_summary_and_cross_project_idea_double_check(
    isolated_storage,
):
    """G07 & G09 / A3: Cold read_table_summary never fakes 0 or scans; cross-project interleaving converges."""
    from visml.storage import project_path

    for proj in ("outer", "inner"):
        t.create_project(proj)

    def ext_append(proj: str, step: int, payload: dict) -> None:
        conn = sqlite3.connect(project_path(proj))
        try:
            with conn:
                conn.execute(
                    "INSERT INTO metrics(run_id,run_name,timestamp,step,metrics) "
                    "VALUES('r','r','2026-12-11T00:00:00',?,?)",
                    (step, json.dumps(payload)),
                )
        finally:
            conn.close()

    ext_append("inner", 1, {"loss": 1.0})

    # Cold DB: read_table_summary returns status='unknown', total=None (never 0) with 0 scans.
    with patch.object(
        tables, "_scan_run_tables", side_effect=AssertionError("must not scan")
    ):
        cold = tables.read_table_summary("inner")
        assert cold["status"] == "unknown"
        assert cold["total"] is None
        assert cold["items"] is None
        partial_ov = overview.project_overview("inner", allow_partial=True)
        assert partial_ov["table_summary_status"] == "unknown"
        assert partial_ov["counts"]["tables"] is None
        assert partial_ov["counts"]["runs"] == 1

    # Warm summary, append pure scalar -> even strict overview makes 0 calls to _scan_run_tables.
    assert tables.table_summary("inner") == []
    ext_append("inner", 2, {"loss": 2.0})
    with patch.object(
        tables, "_scan_run_tables", side_effect=sqlite3.OperationalError("blocked")
    ):
        warm = tables.read_table_summary("inner")
        assert warm["status"] == "current"
        assert warm["total"] == 0
        strict_ov = overview.project_overview("inner")
        assert strict_ov["counts"]["tables"] == 0

    # Cross-project Idea snapshot interleaving (outer -> inner):
    ideas.create_card("outer", "Cross", runs=["vis://inner/run/r"])
    orig_snapshot = ideas.snapshot
    subscriptions.invalidate_cache()

    def interleaved_snapshot(proj: str):
        snap = orig_snapshot(proj)
        ext_append("inner", 7, {"loss": 7.0})
        return snap

    with patch.object(ideas, "snapshot", side_effect=interleaved_snapshot):
        subscriptions.state("outer")

    actual = orig_snapshot("outer")["revision"]
    observed_after = [
        subscriptions.state("outer")["sections"]["ideas"] for _ in range(5)
    ]
    assert observed_after == [actual] * 5


def test_a4_lightweight_layout_commit_and_read_independent_of_catalog(experiment):
    """G10 / A4: include_catalog=false commits & reads saved layout even when catalog is unavailable."""
    p = "test-project"
    client = TestClient(create_app(lock=False), base_url="http://localhost")
    body = {
        "expected_revision": 0,
        "payload": {"panels": [], "grid_cols": 4},
    }
    with patch.object(t, "catalog", side_effect=sqlite3.OperationalError("down")):
        # Strict PUT still fails cleanly pre-commit with 503.
        strict_fail = client.put(f"{API}/projects/{p}/layouts/runs", json=body)
        assert strict_fail.status_code == 503

        # Lightweight commit receipt & saved read succeed without catalog.
        light_put = client.put(
            f"{API}/projects/{p}/layouts/runs?include_catalog=false", json=body
        )
        assert light_put.status_code == 200
        assert light_put.json()["revision"] == 1
        assert light_put.json()["payload"]["grid_cols"] == 4

        light_get = client.get(f"{API}/projects/{p}/layouts/runs?include_catalog=false")
        assert light_get.status_code == 200
        assert light_get.json()["revision"] == 1
        assert light_get.json()["payload"]["grid_cols"] == 4
    client.close()


def test_a5_cold_delete_and_restore_instance_rotation(isolated_storage, tmp_path):
    """G12 / A5: Unified manifest cleans all derived projections; delete+recreate & backup restore rotate identity."""
    from trackio.sqlite_storage import SQLiteStorage
    from visml import backup
    from visml.projections import DERIVED_PROJECTIONS
    from visml.storage import read_db_instance

    p = "a5-maint"
    t.create_project(p)
    with db(p) as conn:
        conn.execute(
            "INSERT INTO configs(run_id,run_name,config,created_at) VALUES('r1','r1','{}','2026-12-11T00:00:00')"
        )
        conn.execute(
            "INSERT INTO metrics(run_id,run_name,timestamp,step,metrics) VALUES('r1','r1','2026-12-11T00:00:00',0,'{\"loss\":10.0}')"
        )

    # Populate v3 series projection and table summary projection.
    s1 = t.metric_query(p, ["r1"], ["loss"], max_points=50)
    assert s1["series"][0]["statistics"]["mean"] == pytest.approx(10.0)
    tables.table_summary(p)

    # Backup before deleting, then restore and verify DB instance rotated.
    bundle = tmp_path / "snap.tar"
    backup.create_backup(bundle)
    restored = tmp_path / "restored"
    backup.restore_backup(bundle, restored)
    assert not (restored / ".visml-cache").exists()
    with db(p, readonly=True) as orig_conn:
        orig_inst = read_db_instance(orig_conn)
    with sqlite3.connect(restored / f"{p}.db") as rest_conn:
        rest_inst = read_db_instance(rest_conn)
    assert orig_inst and rest_inst and orig_inst != rest_inst

    # Delete run via Trackio SQLiteStorage.delete_run -> ALL declared derived tables cleaned.
    assert SQLiteStorage.delete_run(p, "r1", run_id="r1") is True
    with db(p, readonly=True) as conn:
        existing = {
            r[0]
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        for spec in DERIVED_PROJECTIONS:
            if spec.table in existing:
                cnt = conn.execute(
                    f"SELECT COUNT(*) FROM {spec.table} WHERE {spec.run_id_column}='r1'"
                ).fetchone()[0]
                assert cnt == 0, f"Orphan rows left in {spec.table}"

    # Recreate run with the exact same ID 'r1' and different metric value -> never reuses old projection!
    with db(p) as conn:
        conn.execute(
            "INSERT INTO configs(run_id,run_name,config,created_at) VALUES('r1','r1','{}','2026-12-11T00:00:00')"
        )
        conn.execute(
            "INSERT INTO metrics(run_id,run_name,timestamp,step,metrics) VALUES('r1','r1','2026-12-11T00:00:00',0,'{\"loss\":99.0}')"
        )
    s2 = t.metric_query(p, ["r1"], ["loss"], max_points=50)
    assert s2["series"][0]["statistics"]["mean"] == pytest.approx(99.0)


def test_read_paths_never_contend_on_project_sqlite_write_lock(
    isolated_storage, monkeypatch
):
    """Catalog, runs, summary checkpoints, and metric queries must publish exclusively
    to `.visml-cache/query-v1-*.sqlite` and succeed even while a training writer holds
    `BEGIN IMMEDIATE` on `<project>.db`."""
    import contextlib

    import trackio
    from trackio.sqlite_storage import SQLiteStorage
    from visml import committed_summary, query_cache, storage

    p = "zero-lock-contention"
    run = trackio.init(project=p, name="writer-run")
    run.log({"loss": 4.0, "acc": 0.5}, step=0)
    run.summary["note"] = "manual-keep"
    run.finish()

    # Append an uncheckpointed tail row (simulating live training ahead of summary flush).
    SQLiteStorage.bulk_log(
        p,
        "writer-run",
        [{"loss": 1.5, "acc": 0.9}],
        steps=[1],
        run_id=run.id,
        writer_token=run._vis_writer_token,
    )

    # Hold an exclusive write transaction on <project>.db simulating an active training flush.
    writer_conn = sqlite3.connect(project_path(p), timeout=0.05)
    try:
        writer_conn.execute("BEGIN IMMEDIATE")

        # All read paths must complete immediately without waiting on or writing <project>.db.
        runs_res = t.runs(p)
        item = next(r for r in runs_res if r["id"] == run.id)
        assert item["row_count"] == 2
        assert item["summary"]["loss"] == pytest.approx(1.5)
        assert item["summary"]["note"] == "manual-keep"

        cat_res = t.catalog(p)
        cat_keys = {entry["key"]: entry for entry in cat_res}
        assert cat_keys["loss"]["count"] == 2
        assert cat_keys["acc"]["count"] == 2

        q_v3 = t.metric_query(p, [run.id], ["loss"], max_points=250)
        assert q_v3["series"][0]["statistics"]["count"] == 2

        q_nonstd = t.metric_query(p, [run.id], ["loss"], max_points=1000, smooth=0.5)
        assert len(q_nonstd["series"][0]["points"]) == 2

        # Clear in-memory caches and verify disk sidecar serves repeat reads with 0 metrics scans
        # and 0 summary tail folds while the training write lock is STILL held.
        t.clear_query_mem_cache()

        traced_sql: list[str] = []
        orig_db = storage.db

        @contextlib.contextmanager
        def tracing_db(project: str, *, readonly: bool = False):
            assert readonly is True, "Read path must never open project DB for writing"
            with orig_db(project, readonly=readonly) as conn:
                conn.set_trace_callback(traced_sql.append)
                try:
                    yield conn
                finally:
                    conn.set_trace_callback(None)

        monkeypatch.setattr(t, "db", tracing_db)
        with patch.object(
            committed_summary,
            "_fold_payload",
            side_effect=AssertionError("unexpected repeated summary fold"),
        ):
            runs_res2 = t.runs(p)
            assert next(r for r in runs_res2 if r["id"] == run.id)["summary"][
                "loss"
            ] == pytest.approx(1.5)
            cat_res2 = t.catalog(p)
            assert {entry["key"] for entry in cat_res2} == {"loss", "acc"}
            q_nonstd2 = t.metric_query(
                p, [run.id], ["loss"], max_points=1000, smooth=0.5
            )
            assert len(q_nonstd2["series"][0]["points"]) == 2
        monkeypatch.setattr(t, "db", orig_db)

        metric_scans = [sql for sql in traced_sql if "FROM metrics" in sql]
        assert metric_scans == [], (
            f"Unexpected metrics scan on sidecar hit: {metric_scans}"
        )
    finally:
        writer_conn.rollback()
        writer_conn.close()

    # Project DB must never have created legacy cache tables or populated vis_query_cache.
    with db(p, readonly=True) as conn:
        tables_present = {
            r[0]
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert "vis_run_agg_meta" not in tables_present
        assert "vis_run_catalog_meta" not in tables_present
        assert "vis_run_catalog_keys" not in tables_present
        assert "vis_query_cache" not in tables_present

    # Sidecar cache file exists under .visml-cache and degrades gracefully if unwritable.
    sidecar = query_cache.cache_path(project_path(p).parent, p, create=False)
    assert sidecar.is_file()


def test_query_cache_degrades_gracefully_when_cache_dir_unwritable(isolated_storage):
    """A blocked/unwritable `.visml-cache` must never break `runs`, `catalog`, or `metric_query`."""
    p = "unwritable-cache"
    t.create_project(p)
    with db(p) as conn:
        conn.execute(
            "INSERT INTO configs(run_id,run_name,config,created_at) VALUES('r1','r1','{}','2026-12-11T00:00:00')"
        )
        conn.execute(
            "INSERT INTO metrics(run_id,run_name,timestamp,step,metrics) VALUES('r1','r1','2026-12-11T00:00:00',0,'{\"loss\":2.5}')"
        )
    # Block `.visml-cache` by placing a regular file at that path.
    blocker = project_path(p).parent / ".visml-cache"
    if blocker.exists():
        import shutil

        shutil.rmtree(blocker)
    blocker.write_text("not a directory", encoding="utf-8")

    assert t.runs(p)[0]["summary"]["loss"] == pytest.approx(2.5)
    assert [m["key"] for m in t.catalog(p)] == ["loss"]
    res = t.metric_query(p, ["r1"], ["loss"], max_points=1000, smooth=0.2)
    assert len(res["series"][0]["points"]) == 1


def test_cold_start_catalog_and_queries_skip_full_history_json_and_handle_mutations(
    isolated_storage, monkeypatch
):
    """Cold start (empty `.visml-cache`) must serve catalog and metric queries from
    write-time columnar tables without full-history JSON parsing, while still staying
    exact across raw-SQL tail appends, historical mutations, and run deletion."""
    import shutil

    from trackio.sqlite_storage import SQLiteStorage
    from visml import columnar

    p = "cold-columnar"
    t.create_project(p)
    bigint = (1 << 56) + 7
    rows = []
    for step in range(40):
        row: dict[str, object] = {
            "loss": 10.0 - step * 0.1,
            "global_step": step * 4,
            "big_id": bigint + step,
            "flag": step % 2 == 0,
            "label": f"s{step}",
        }
        if step == 5:
            row["sparse"] = None
        elif step == 10:
            row["sparse"] = float("nan")
        elif step == 15:
            row["sparse"] = 3.5
        rows.append(row)
    SQLiteStorage.bulk_log(p, "r1", rows, steps=list(range(40)), run_id="r1")

    # Save a defined step_metric for `loss` on `global_step`
    with db(p) as conn:
        conn.execute(
            "INSERT OR REPLACE INTO vis_run_state(run_id,status,summary,tags,notes,started_at,provenance,source,metric_defs) "
            "VALUES('r1','finished','{}','[]','',0,'{}','sdk',?)",
            (json.dumps({"loss": {"step_metric": "global_step"}}),),
        )

    # True cold start: wipe `.visml-cache` and in-memory query caches completely.
    cache_dir = project_path(p).parent / ".visml-cache"
    if cache_dir.exists():
        shutil.rmtree(cache_dir)
    t.clear_query_mem_cache()

    # 1. Cold catalog must NOT invoke `_scan_run_catalog_rows`.
    with patch.object(
        t,
        "_scan_run_catalog_rows",
        side_effect=AssertionError("cold catalog should use write-time columnar keys"),
    ):
        cat = {m["key"]: m for m in t.catalog(p)}
    assert cat["loss"]["count"] == 40 and cat["loss"]["numeric"] is True
    assert cat["big_id"]["count"] == 40 and cat["big_id"]["numeric"] is True
    assert cat["flag"]["numeric"] is False
    assert cat["label"]["numeric"] is False
    assert cat["sparse"]["count"] == 3 and cat["sparse"]["numeric"] is True

    # 2. Cold metric queries (step, defined, timestamp, bigint, sparse, smooth+range)
    # must serve from binary chunks without scanning full metrics JSON blobs.
    import contextlib

    from visml import storage

    traced_sql: list[str] = []
    orig_db = storage.db

    @contextlib.contextmanager
    def tracing_db(project: str, *, readonly: bool = False):
        with orig_db(project, readonly=readonly) as conn:
            conn.set_trace_callback(traced_sql.append)
            try:
                yield conn
            finally:
                conn.set_trace_callback(None)

    monkeypatch.setattr(t, "db", tracing_db)
    try:
        q_step = t.metric_query(p, ["r1"], ["loss", "big_id", "sparse"], max_points=100)
        by_key = {s["metric_key"]: s for s in q_step["series"]}
        assert by_key["loss"]["original_count"] == 40
        assert by_key["loss"]["statistics"]["min"] == pytest.approx(6.1)
        assert by_key["big_id"]["points"][-1]["y"] == bigint + 39
        assert [
            (pt["step"], pt["y"], pt.get("nonfinite"))
            for pt in by_key["sparse"]["points"]
        ] == [(5, None, None), (10, None, "NaN"), (15, 3.5, None)]
        assert all(pt["timestamp"] for pt in by_key["loss"]["points"])

        q_def = t.metric_query(p, ["r1"], ["loss"], x_axis="defined", max_points=100)
        assert q_def["series"][0]["points"][-1]["x"] == 39 * 4

        q_ts = t.metric_query(p, ["r1"], ["loss"], x_axis="timestamp", max_points=100)
        assert q_ts["series"][0]["original_count"] == 40

        q_smooth = t.metric_query(
            p, ["r1"], ["loss"], range=[10, 20], smooth=0.5, max_points=100
        )
        assert q_smooth["series"][0]["original_count"] == 11
        assert q_smooth["series"][0]["points"][0]["step"] == 10
        assert q_smooth["series"][0]["points"][-1]["step"] == 20
        assert all(pt["timestamp"] for pt in q_smooth["series"][0]["points"])
    finally:
        monkeypatch.setattr(t, "db", orig_db)

    json_blob_scans = [
        sql
        for sql in traced_sql
        if "FROM metrics" in sql
        and ("metrics FROM metrics" in sql or "m.metrics" in sql)
    ]
    assert json_blob_scans == [], (
        f"Unexpected full-history JSON scan on cold start: {json_blob_scans}"
    )

    # 3. Direct raw-SQL append (bypassing _insert_metric_rows) merges tail cleanly.
    with db(p) as conn:
        conn.execute(
            "INSERT INTO metrics(run_id,run_name,timestamp,step,metrics) "
            "VALUES('r1','r1','2026-12-12T00:00:00',40,'{\"loss\":0.5,\"tail_only\":9.0}')"
        )
    cat_after_tail = {m["key"]: m for m in t.catalog(p)}
    assert cat_after_tail["loss"]["count"] == 41
    assert cat_after_tail["tail_only"]["count"] == 1
    q_tail = t.metric_query(p, ["r1"], ["loss", "tail_only"], max_points=100)
    by_tail = {s["metric_key"]: s for s in q_tail["series"]}
    assert by_tail["loss"]["original_count"] == 41
    assert by_tail["loss"]["points"][-1]["y"] == pytest.approx(0.5)
    assert by_tail["tail_only"]["points"][0]["y"] == pytest.approx(9.0)

    # 4. Historical UPDATE invalidates columnar index and falls back to authoritative metrics.
    with db(p) as conn:
        conn.execute(
            "UPDATE metrics SET metrics='{\"loss\":999.0}' WHERE run_id='r1' AND step=0"
        )
    q_mut = t.metric_query(p, ["r1"], ["loss"], max_points=100)
    assert q_mut["series"][0]["statistics"]["max"] == pytest.approx(999.0)

    # 5. Deleting run cleans all columnar tables.
    assert SQLiteStorage.delete_run(p, "r1", run_id="r1") is True
    with db(p, readonly=True) as conn:
        assert columnar.read_chunk_watermark(conn, "r1", mut_seq=0) == 0
        for tbl in (
            "vis_run_columnar_meta",
            "vis_run_metric_keys",
            "vis_metric_chunks",
        ):
            assert (
                conn.execute(
                    f"SELECT COUNT(*) FROM {tbl} WHERE run_id='r1'"
                ).fetchone()[0]
                == 0
            )


def test_trackio_package_has_zero_visml_table_dependencies():
    """SQL schema boundary: `trackio/` must never reference `vis_*` extension tables directly."""
    import re

    from visml import projections

    vis_tables = set(projections.declared_run_tables()) | {
        "vis_layouts",
        "vis_groups",
        "vis_project_info",
        "vis_migrations",
        "vis_db_instance",
        "vis_run_instances",
        "vis_revision_clock",
        "vis_trace_clock",
        "vis_table_ptr_watermarks",
    }
    root = Path(__file__).resolve().parents[2] / "trackio"
    pattern = re.compile(r"\b(vis_[a-z0-9_]+)\b")
    offenders: list[tuple[str, int, str]] = []
    for path in sorted(root.rglob("*.py")):
        if "frontend" in path.parts:
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Constant) and isinstance(node.value, str):
                for match in pattern.findall(node.value):
                    if match in vis_tables:
                        offenders.append(
                            (str(path.relative_to(root)), node.lineno, match)
                        )
    assert offenders == [], (
        f"Found direct vis_* SQL table refs in trackio/: {offenders}"
    )


def test_spi_bootstrap_state_explicit_provider_failure_and_shared_guard(
    isolated_storage, monkeypatch
):
    """Explicit invalid provider raises; failed bootstrap does not downgrade; shared requires extension."""
    import trackio
    from trackio import _spi

    original = _spi.get_spi()
    try:
        # 1. Explicit nonexistent provider fails immediately instead of silent fallback.
        monkeypatch.setenv(
            "TRACKIO_EXTENSION_PROVIDER", "missing_visml_provider_xyz:register"
        )
        _spi.reset_spi(allow_autodiscovery=True)
        with pytest.raises(ImportError):
            trackio.init(
                project="spi-missing-provider",
                id="r1",
                mode="shared",
                auto_log_cpu=False,
                auto_log_gpu=False,
            )
        assert _spi.spi_bootstrap_state() == "failed"

        # 2. Failed autodiscovery must keep reporting the original error on subsequent calls.
        monkeypatch.delenv("TRACKIO_EXTENSION_PROVIDER", raising=False)

        def broken():
            raise RuntimeError("provider startup failed")

        monkeypatch.setattr(_spi, "_autodiscover", broken)
        _spi.reset_spi(allow_autodiscovery=True)
        for _ in range(2):
            with pytest.raises(RuntimeError, match="provider startup failed"):
                _spi.get_spi()
        assert _spi.spi_bootstrap_state() == "failed"

        # 3. Partial registration followed by exception must roll back `_ACTIVE_SPI`.
        def partial_then_fail():
            _spi.register_spi(_spi.TrackioSPI(supports_shared_mode=True))
            raise RuntimeError("post-register failure")

        monkeypatch.setattr(_spi, "_autodiscover", partial_then_fail)
        _spi.reset_spi(allow_autodiscovery=True)
        for _ in range(2):
            with pytest.raises(RuntimeError, match="post-register failure"):
                _spi.get_spi()
        assert _spi.spi_bootstrap_state() == "failed"

        # 4. Unconfigured (disabled extensions): normal mode works, shared mode raises.
        _spi.reset_spi(allow_autodiscovery=False)
        assert _spi.spi_bootstrap_state() == "unconfigured"
        with pytest.raises(NotImplementedError, match="Shared mode"):
            trackio.init(
                project="spi-unconfigured-shared",
                id="r1",
                mode="shared",
                auto_log_cpu=False,
                auto_log_gpu=False,
            )
    finally:
        _spi.register_spi(original)


def test_direct_run_registration_propagates_move_guard(isolated_storage):
    """Direct `Run(...)` construction must propagate `RunIdentityMoved` via explicit error policy."""
    import trackio
    from trackio.run import Run
    from visml import admission, run_moves

    src, dst = "move-guard-src", "move-guard-dst"
    run = trackio.init(
        project=src,
        id="moved-id",
        auto_log_cpu=False,
        auto_log_gpu=False,
        settings=trackio.Settings(disable_git=True),
    )
    run.log({"z": 1.0})
    run.finish()
    t.create_project(dst)
    run_moves.move_run(src, "moved-id", dst, offline=True)

    with pytest.raises(admission.RunIdentityMoved):
        Run(
            url=None,
            project=src,
            client=None,
            name="moved-id",
            run_id="moved-id",
            capture_git=False,
        )


def test_projection_fact_parity_duplicates_replace_legacy_and_partial_sidecar(
    isolated_storage,
):
    """Fact-table parity across intra-batch duplicate log_ids, external REPLACE, legacy v1 columnar, and partial sidecar corruption."""
    from contextlib import closing

    from trackio.sqlite_storage import SQLiteStorage
    from visml import query_cache
    from visml.storage import data_root

    def qvals(proj: str, keys: list[str], budget: int) -> dict[str, list]:
        res = t.metric_query(proj, ["r"], keys, max_points=budget)
        return {
            item["metric_key"]: [pt["y"] for pt in item["points"]]
            for item in res["series"]
        }

    # 1. Intra-batch duplicate log_id: SQLite INSERT OR IGNORE keeps first row; projections must match.
    p_dup = "parity-dup"
    t.create_project(p_dup)
    rec = SQLiteStorage.bulk_log(
        p_dup,
        "r",
        [{"loss": 1.0, "first": 1}, {"loss": 9.0, "other": 9}],
        steps=[0, 1],
        run_id="r",
        log_ids=["same", "same"],
    )
    assert rec["inserted_count"] == 1
    expected_dup = {"loss": [1.0], "first": [1], "other": []}
    for budget in (256, 1000):
        assert qvals(p_dup, ["loss", "first", "other"], budget) == expected_dup

    # 2. Legacy v1 columnar tables (missing format_version) are ignored on read even if poisoned.
    p_leg = "parity-legacy-col"
    t.create_project(p_leg)
    SQLiteStorage.bulk_log(p_leg, "r", [{"loss": 2.0}], steps=[0], run_id="r")
    with db(p_leg) as conn:
        conn.execute("DROP TABLE vis_run_columnar_meta")
        conn.execute(
            "CREATE TABLE vis_run_columnar_meta("
            "run_id TEXT PRIMARY KEY, last_metric_id INTEGER NOT NULL, "
            "chunk_last_id INTEGER NOT NULL, chunk_batches INTEGER NOT NULL DEFAULT 0, "
            "row_count INTEGER NOT NULL, total_bytes INTEGER NOT NULL, "
            "mutation_seq INTEGER NOT NULL) WITHOUT ROWID"
        )
        conn.execute("INSERT INTO vis_run_columnar_meta VALUES('r', 1, 1, 1, 1, 10, 0)")
        conn.execute("DELETE FROM vis_run_metric_keys WHERE run_id='r'")
        conn.execute("INSERT INTO vis_run_metric_keys VALUES('r', 'ghost', 1, 1, 0)")
    assert [m["key"] for m in t.catalog(p_leg)] == ["loss"]
    assert qvals(p_leg, ["loss", "ghost"], 256) == {"loss": [2.0], "ghost": []}

    # 3. Idempotent duplicate retry (INSERT OR IGNORE) leaves no stray run-bound probe
    # rows and never blocks cross-project `move_run`, while series cache v4 ignores v3.
    import trackio
    from visml import projections, run_moves, sidecar

    assert projections.SERIES_PROJECTION_GENERATION == 4
    p_move_src, p_move_dst = "parity-idem-src", "parity-idem-dst"
    t.create_project(p_move_dst)
    run = trackio.init(
        project=p_move_src,
        id="idem-run",
        auto_log_cpu=False,
        auto_log_gpu=False,
        settings=trackio.Settings(disable_git=True),
    )
    run.log({"loss": 1.5}, step=0)
    run.finish()
    # Replay the exact same log_id twice (simulating inbox / retry idempotency).
    SQLiteStorage.bulk_log(
        p_move_src,
        "idem-run",
        [{"loss": 2.0}],
        run_id="idem-run",
        log_ids=["idem-key"],
        steps=[1],
    )
    dup_rec = SQLiteStorage.bulk_log(
        p_move_src,
        "idem-run",
        [{"loss": 99.0}],
        run_id="idem-run",
        log_ids=["idem-key"],
        steps=[1],
    )
    assert dup_rec["inserted_count"] == 0
    # Cross-project move MUST succeed after idempotent duplicate replay!
    moved = run_moves.move_run(p_move_src, "idem-run", p_move_dst, offline=True)
    assert moved["run_id"] == "idem-run"
    assert moved["target_project"] == p_move_dst
    # Series cache uses series-v4.sqlite (stale series-v3.sqlite is never read).
    stale_v3 = sidecar.sidecar_path(data_root(), "series-v3.sqlite", create=True)
    stale_v3.write_bytes(b"corrupt-legacy-v3-data")
    q_moved = t.metric_query(p_move_dst, ["idem-run"], ["loss"], max_points=256)
    assert [pt["y"] for pt in q_moved["series"][0]["points"]] == [1.5, 2.0]
    t.series_cache.flush()
    assert sidecar.sidecar_path(data_root(), "series-v4.sqlite").exists()

    # 4. Partial sidecar corruption: dropped table, truncated row, AND same-count key
    # tampering are all detected & recovered even with O(1) memoized verification.
    p_sc = "parity-sidecar"
    t.create_project(p_sc)
    SQLiteStorage.bulk_log(p_sc, "r", [{"a": 11.0}], run_id="r", steps=[0])
    assert [m["key"] for m in t.catalog(p_sc)] == ["a"]
    sc_path = query_cache.cache_path(data_root(), p_sc)
    with closing(sqlite3.connect(sc_path)) as sc, sc:
        sc.execute("DROP TABLE run_catalog_keys")
    SQLiteStorage.bulk_log(p_sc, "r", [{"b": 22.0}], run_id="r", steps=[1])
    assert sorted(m["key"] for m in t.catalog(p_sc)) == ["a", "b"]
    for budget in (256, 1000):
        assert qvals(p_sc, ["a", "b"], budget) == {"a": [11.0], "b": [22.0]}

    # Table exists, but a row is deleted from `run_catalog_keys` while meta stays intact:
    # change token invalidates memoized verification and rejects the truncated negative hint!
    with closing(sqlite3.connect(sc_path)) as sc, sc:
        sc.execute("DELETE FROM run_catalog_keys WHERE metric_key='a'")
        sc.execute("DELETE FROM query_blobs")
    for budget in (256, 1000):
        assert qvals(p_sc, ["a", "b"], budget) == {"a": [11.0], "b": [22.0]}
    assert sorted(m["key"] for m in t.catalog(p_sc)) == ["a", "b"]

    # Same row count (2) but tampered metric_key ('a' renamed to 'fake'): digest check catches it!
    with closing(sqlite3.connect(sc_path)) as sc, sc:
        sc.execute("UPDATE run_catalog_keys SET metric_key='fake' WHERE metric_key='a'")
        sc.execute("DELETE FROM query_blobs")
    for budget in (256, 1000):
        assert qvals(p_sc, ["a", "b"], budget) == {"a": [11.0], "b": [22.0]}


def test_samples_digest_tracks_reused_run_id_and_cross_project_layout_avoids_idea_recompute(
    isolated_storage,
):
    """Samples digest distinguishes same-ID delete+recreate; external layout edits do not recompute ideas."""
    from trackio.sqlite_storage import SQLiteStorage

    # 1. Samples digest changes on delete + recreate with same ID, stays stable on scalar append.
    p = "samples-reused-id"
    t.create_project(p)
    versions: list[str] = []
    for key in ("old_key", "new_key"):
        payload = {key: {"_type": "trackio.table", "_value": [{"text": key}]}}
        SQLiteStorage.bulk_log(p, "r", [payload], run_id="r", config={"seed": 1})
        versions.append(subscriptions.state(p)["sections"]["samples"])
        if key == "old_key":
            assert SQLiteStorage.delete_run(p, "r", "r")
    assert versions[0] != versions[1]
    # Pure scalar append must NOT churn samples digest.
    SQLiteStorage.bulk_log(p, "r", [{"loss": 0.5}], run_id="r", steps=[1])
    assert subscriptions.state(p)["sections"]["samples"] == versions[1]

    # 2. Cross-project layout edits must not trigger `ideas.snapshot` recomputation.
    for proj in ("ext-inner", "ext-outer"):
        t.create_project(proj)
    SQLiteStorage.bulk_log("ext-inner", "r", [{"loss": 1.0}], run_id="r")
    ideas.create_card("ext-outer", "ref", runs=["vis://ext-inner/run/r"])
    subscriptions.invalidate_cache()
    with patch.object(ideas, "snapshot", wraps=ideas.snapshot) as snap:
        baseline = subscriptions.state("ext-outer")["sections"]["ideas"]
        assert snap.call_count == 1
        layouts.commit_layout("ext-outer", {"panels": []}, 0)
        assert subscriptions.state("ext-outer")["sections"]["ideas"] == baseline
        assert snap.call_count == 1
        layouts.commit_layout("ext-inner", {"panels": []}, 0)
        assert subscriptions.state("ext-outer")["sections"]["ideas"] == baseline
        assert snap.call_count == 1
        # Real factual change in inner DOES recompute and advance ideas digest.
        SQLiteStorage.bulk_log(
            "ext-inner", "r", [{"loss": 0.25}], run_id="r", steps=[1]
        )
        updated = subscriptions.state("ext-outer")["sections"]["ideas"]
        assert snap.call_count == 2
        assert updated != baseline


def test_contracts_limits_and_workspace_sections_match_frontend(experiment):
    """Backend contracts, subscriptions sections, and web planner constants stay in lockstep."""
    import re

    from visml import contracts

    root = Path(__file__).resolve().parents[2]
    panel_bank_src = (root / "web" / "src" / "lib" / "panelBank.ts").read_text(
        encoding="utf-8"
    )
    limits_match = re.search(
        r"export const METRIC_QUERY_LIMITS\s*=\s*\{(?P<body>[^}]+)\}",
        panel_bank_src,
    )
    assert limits_match is not None, "METRIC_QUERY_LIMITS missing in panelBank.ts"
    body = limits_match.group("body")

    def _ts_int(field: str) -> int:
        m = re.search(rf"\b{field}\s*:\s*([0-9_]+)", body)
        assert m is not None, f"{field} missing in METRIC_QUERY_LIMITS"
        return int(m.group(1).replace("_", ""))

    assert _ts_int("maxRuns") == contracts.MAX_METRIC_QUERY_RUNS
    assert _ts_int("maxKeys") == contracts.MAX_METRIC_QUERY_KEYS
    assert _ts_int("minPoints") == contracts.MIN_METRIC_QUERY_POINTS
    assert _ts_int("maxPoints") == contracts.MAX_METRIC_QUERY_POINTS
    assert _ts_int("maxBudget") == contracts.MAX_METRIC_QUERY_BUDGET

    # Subscriptions section keys must match contracts.WORKSPACE_SECTION_KEYS and coreTypes.ts
    state_sections = set(subscriptions.state("test-project")["sections"].keys())
    assert state_sections == set(contracts.WORKSPACE_SECTION_KEYS)

    core_types_src = (root / "web" / "src" / "lib" / "coreTypes.ts").read_text(
        encoding="utf-8"
    )
    sec_match = re.search(
        r"export const WORKSPACE_SECTION_KEYS\s*=\s*\[(?P<body>[^\]]+)\]",
        core_types_src,
    )
    assert sec_match is not None, "WORKSPACE_SECTION_KEYS missing in coreTypes.ts"
    ts_sections = re.findall(r"['\"]([a-z_]+)['\"]", sec_match.group("body"))
    assert tuple(ts_sections) == contracts.WORKSPACE_SECTION_KEYS


def test_visml_has_zero_cross_module_private_accesses():
    """Business modules must only depend on public APIs of sibling visml modules."""
    pkg_dir = Path(__file__).resolve().parents[2] / "visml"
    mods = {p.stem for p in pkg_dir.glob("*.py") if p.stem != "__init__"}
    violations: list[str] = []
    for path in sorted(pkg_dir.glob("*.py")):
        if path.stem == "__init__":
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"))
        aliases: dict[str, str] = {}
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom) and node.module == "visml":
                for alias in node.names:
                    if alias.name in mods:
                        aliases[alias.asname or alias.name] = alias.name
            elif isinstance(node, ast.ImportFrom) and (node.module or "").startswith(
                "visml."
            ):
                target_mod = node.module.split(".")[1]
                if target_mod in mods:
                    for alias in node.names:
                        if alias.name.startswith("_") and not alias.name.startswith(
                            "__"
                        ):
                            violations.append(
                                f"{path.stem} -> {target_mod}.{alias.name}"
                            )
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.name.startswith("visml."):
                        target_mod = alias.name.split(".")[1]
                        if target_mod in mods:
                            aliases[alias.asname or alias.name] = target_mod
        for node in ast.walk(tree):
            if (
                isinstance(node, ast.Attribute)
                and isinstance(node.value, ast.Name)
                and node.value.id in aliases
                and node.attr.startswith("_")
                and not node.attr.startswith("__")
            ):
                violations.append(
                    f"{path.stem} -> {aliases[node.value.id]}.{node.attr}"
                )
    assert sorted(set(violations)) == [], (
        f"Cross-module private member accesses forbidden: {sorted(set(violations))}"
    )


def test_all_run_id_tables_declared_in_projections_manifest(isolated_storage):
    """Every SQLite table with a run_id column must have an explicit RunTableSpec."""
    from visml import columnar, committed_summary, projections, run_moves

    specs = projections.RUN_TABLE_SPECS
    declared = [spec.table for spec in specs]
    assert len(declared) == len(set(declared)), "Duplicate table in RUN_TABLE_SPECS"
    declared_set = set(declared)

    t.create_project("schema-manifest-check")
    with db("schema-manifest-check") as conn:
        projections.ensure_mutation_tracker(conn)
        projections.ensure_table_change_tracker(conn)
        columnar.ensure_schema(conn)
        committed_summary.ensure_committed_summary_table(conn)
        run_moves._redirect_schema(conn)
        run_moves._object_redirect_schema(conn)
        tables_with_run_id = {
            row[0]
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()
            if "run_id"
            in [c[1] for c in conn.execute(f'PRAGMA table_info("{row[0]}")')]
        }

    undeclared = sorted(tables_with_run_id - declared_set)
    assert undeclared == [], (
        f"Tables with run_id column missing from projections.RUN_TABLE_SPECS: {undeclared}"
    )


@pytest.mark.parametrize("policy", ["reject", "custom"])
def test_run_moves_enforces_declared_reject_and_unhandled_custom_policies(
    isolated_storage, monkeypatch, policy: str
):
    """Adding a reject or unhandled custom RunTableSpec must fail closed and preserve both DBs."""
    import trackio
    from visml import projections, run_moves

    src, dst = f"policy-src-{policy}", f"policy-dst-{policy}"
    t.create_project(dst)
    run = trackio.init(
        project=src,
        id="r-policy",
        auto_log_cpu=False,
        auto_log_gpu=False,
        settings=trackio.Settings(disable_git=True),
    )
    run.log({"loss": 1.0}, step=0)
    run.finish()

    table_name = f"vis_synthetic_{policy}"
    for proj in (src, dst):
        with db(proj) as conn:
            conn.execute(
                f'CREATE TABLE "{table_name}"(run_id TEXT NOT NULL, note TEXT NOT NULL)'
            )
    with db(src) as conn:
        conn.execute(
            f'INSERT INTO "{table_name}"(run_id, note) VALUES(?, ?)',
            ("r-policy", "must-not-vanish"),
        )

    extended_specs = (
        *projections.RUN_TABLE_SPECS,
        projections.RunTableSpec(
            table_name,
            owner="synthetic",
            kind="fact",
            on_delete="cascade",
            on_move=policy,  # type: ignore[arg-type]
        ),
    )
    monkeypatch.setattr(projections, "RUN_TABLE_SPECS", extended_specs)

    with pytest.raises(run_moves.RunMoveError):
        run_moves.move_run(src, "r-policy", dst, offline=True)

    # Source retains run + synthetic row; target remains completely untouched.
    with db(src, readonly=True) as conn:
        assert (
            conn.execute(
                "SELECT COUNT(*) FROM configs WHERE run_id='r-policy'"
            ).fetchone()[0]
            == 1
        )
        assert (
            conn.execute(
                f"SELECT COUNT(*) FROM \"{table_name}\" WHERE run_id='r-policy'"
            ).fetchone()[0]
            == 1
        )
    with db(dst, readonly=True) as conn:
        assert (
            conn.execute(
                "SELECT COUNT(*) FROM configs WHERE run_id='r-policy'"
            ).fetchone()[0]
            == 0
        )
        assert (
            conn.execute(
                f"SELECT COUNT(*) FROM \"{table_name}\" WHERE run_id='r-policy'"
            ).fetchone()[0]
            == 0
        )


def test_resources_section_digest_tracks_artifact_aliases_and_run_links(
    isolated_storage,
):
    """Adding an artifact alias or run_artifact_link must advance sections['resources']."""
    import trackio
    from visml import subscriptions
    from visml.storage import db

    project = "artifact-link-watch"
    run = trackio.init(
        project=project,
        id="r-art",
        auto_log_cpu=False,
        auto_log_gpu=False,
        settings=trackio.Settings(disable_git=True),
    )
    run.log({"loss": 0.5}, step=0)
    run.finish()

    with db(project) as conn:
        conn.execute(
            "INSERT INTO artifacts(name, type, created_at) VALUES('ds', 'dataset', '2026-01-01T00:00:00Z')"
        )
        art_id = conn.execute("SELECT id FROM artifacts WHERE name='ds'").fetchone()[0]
        conn.execute(
            "INSERT INTO artifact_versions(artifact_id, version, manifest_digest, manifest, size_bytes, created_at) "
            "VALUES(?, 0, 'd0', '{}', 10, '2026-01-01T00:00:00Z')",
            (art_id,),
        )
        ver_id = conn.execute(
            "SELECT id FROM artifact_versions WHERE artifact_id=? AND version=0",
            (art_id,),
        ).fetchone()[0]

    base_res = subscriptions.state(project)["sections"]["resources"]

    with db(project) as conn:
        conn.execute(
            "INSERT INTO artifact_aliases(artifact_id, alias, artifact_version_id) VALUES(?, 'best', ?)",
            (art_id, ver_id),
        )
    after_alias = subscriptions.state(project)["sections"]["resources"]
    assert after_alias != base_res

    with db(project) as conn:
        conn.execute(
            "INSERT INTO run_artifact_links(run_id, run_name, run_project, artifact_version_id, direction, created_at) "
            "VALUES('r-art', 'r-art', ?, ?, 'input', '2026-01-01T00:00:01Z')",
            (project, ver_id),
        )
    after_link = subscriptions.state(project)["sections"]["resources"]
    assert after_link != after_alias


def test_cleanup_run_tables_honors_fact_spec_custom_run_id_column(monkeypatch):
    """cleanup_run_tables must consult RUN_TABLE_SPECS (not only DERIVED_PROJECTIONS) for run_id_column."""
    import sqlite3

    from visml import projections

    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE vis_custom_fact(owner_run TEXT NOT NULL, val TEXT)")
    conn.execute("INSERT INTO vis_custom_fact VALUES('r1', 'drop'), ('r2', 'keep')")
    custom_spec = projections.RunTableSpec(
        "vis_custom_fact",
        owner="test",
        kind="fact",
        on_delete="cascade",
        on_move="copy",
        run_id_column="owner_run",
    )
    monkeypatch.setattr(
        projections, "RUN_TABLE_SPECS", (*projections.RUN_TABLE_SPECS, custom_spec)
    )
    monkeypatch.setattr(
        projections,
        "FACT_RUN_TABLES",
        (*projections.FACT_RUN_TABLES, "vis_custom_fact"),
    )
    assert projections.run_id_column_for("vis_custom_fact") == "owner_run"

    projections.cleanup_run_tables(conn.cursor(), "r1")
    rows = conn.execute("SELECT owner_run, val FROM vis_custom_fact").fetchall()
    assert rows == [("r2", "keep")]
    conn.close()


def test_note_cache_avoids_rereads_on_scalar_ticks_and_external_unreferenced_runs(
    isolated_storage,
):
    """Scalar ticks never re-read unchanged Markdown; external unreferenced runs do not trigger ideas.snapshot."""
    from trackio.sqlite_storage import SQLiteStorage

    for proj in ("active-proj", "other-notes", "ext-src"):
        t.create_project(proj)

    SQLiteStorage.bulk_log("active-proj", "r1", [{"loss": 1.0}], run_id="r1")
    SQLiteStorage.bulk_log("ext-src", "linked", [{"loss": 1.0}], run_id="linked")
    SQLiteStorage.bulk_log("ext-src", "unrelated", [{"loss": 1.0}], run_id="unrelated")

    ideas.create_card("active-proj", "Cross ref", runs=["vis://ext-src/run/linked"])
    other_dir = notes.root() / "projects" / "other-notes" / "notes"
    other_dir.mkdir(parents=True, exist_ok=True)
    past = time.time() - 5.0
    for i in range(120):
        p = other_dir / f"note-{i}.md"
        p.write_text(f"---\nproject: other-notes\ntitle: Note {i}\n---\nBody {i}\n")
        os.utime(p, (past, past))
    for p in notes.root().rglob("*.md"):
        os.utime(p, (past, past))

    # Warm caches once.
    baseline = subscriptions.state("active-proj")["sections"]

    # 1. Scalar append on local run must trigger 0 Markdown file reads.
    SQLiteStorage.bulk_log("active-proj", "r1", [{"loss": 0.5}], run_id="r1", steps=[1])
    with patch.object(notes, "read_note", wraps=notes.read_note) as read_spy:
        after_local = subscriptions.state("active-proj")["sections"]
        assert read_spy.call_count == 0
    assert after_local["runs"] != baseline["runs"]

    # 2. Scalar append on an UNREFERENCED run in external project triggers 0 ideas.snapshot calls.
    with (
        patch.object(ideas, "snapshot", wraps=ideas.snapshot) as snap_spy,
        patch.object(notes, "read_note", wraps=notes.read_note) as read_spy,
    ):
        SQLiteStorage.bulk_log(
            "ext-src", "unrelated", [{"loss": 0.2}], run_id="unrelated", steps=[1]
        )
        after_unrelated = subscriptions.state("active-proj")["sections"]
        assert snap_spy.call_count == 0
        assert read_spy.call_count == 0
        assert after_unrelated["ideas"] == after_local["ideas"]

        # 3. Scalar append on the REFERENCED external run DOES advance ideas digest with 0 note re-reads.
        SQLiteStorage.bulk_log(
            "ext-src", "linked", [{"loss": 0.2}], run_id="linked", steps=[1]
        )
        after_linked = subscriptions.state("active-proj")["sections"]
        assert snap_spy.call_count == 1
        assert read_spy.call_count == 0
        assert after_linked["ideas"] != after_local["ideas"]

    # 4. External edit to 1 of 120 notes reads ONLY that 1 edited file (not all 120).
    edited = other_dir / "note-0.md"
    edited.write_text(
        "---\nproject: other-notes\ntitle: Edited 0\n---\nUpdated content\n"
    )
    with patch.object(notes, "read_note", wraps=notes.read_note) as read_spy:
        _ = ideas.snapshot("active-proj")
        assert read_spy.call_count == 1


def test_racy_stat_cache_invalidation_non_string_project_and_multihop_deps(
    isolated_storage, monkeypatch
):
    """Verify racy-stat protection across notes/ideas/subscriptions, non-string YAML
    `project:` isolation, and multi-hop redirect dependency tracking."""
    from visml import ideas, notes, run_moves, subscriptions
    from visml import tracking as t

    for proj in ("obs-proj", "hop-a", "hop-b", "hop-c"):
        t.create_project(proj)

    # 1. Non-string YAML project (int 2026) must NOT leak into obs-proj's notes/file_tree.
    weird = notes.root() / "weird-int-proj.md"
    weird.write_text("---\nproject: 2026\ntitle: Int Project\n---\nBody\n")
    snap = ideas.snapshot("obs-proj")
    assert all(f["path"] != "weird-int-proj.md" for f in snap["files"])
    assert all(n["path"] != "weird-int-proj.md" for n in notes.list_notes("obs-proj"))

    # 2. Multi-hop redirect hop-a -> hop-b -> hop-c must track intermediate hop-b!
    import trackio

    root_dir = Path(isolated_storage).resolve()
    hop_run = trackio.init(
        project="hop-a",
        id="r-hop",
        name="r-hop",
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    hop_run.log({"loss": 1.0}, step=0)
    hop_run.finish()
    run_moves.move_run("hop-a", "r-hop", "hop-b", data_dir=root_dir, offline=True)
    run_moves.move_run("hop-b", "r-hop", "hop-c", data_dir=root_dir, offline=True)
    ideas.create_card("obs-proj", "Multi hop", runs=["vis://hop-a/run/r-hop"])
    deps = ideas.external_dependencies("obs-proj")
    assert {"hop-a", "hop-b", "hop-c"} <= set(deps.keys())

    # 3. Simulate Linux racy-stat window: same-size, same-mtime in-place overwrite must NOT
    #    be served stale by notes.read_note or subscriptions.state().
    monkeypatch.setattr(notes, "_RACY_STAT_NS", 5_000_000_000)
    monkeypatch.setattr(ideas, "_INV_RACY_NS", 5_000_000_000)
    racy_file = notes.root() / "projects" / "obs-proj" / "racy.md"
    racy_file.parent.mkdir(parents=True, exist_ok=True)
    racy_file.write_text("---\nproject: obs-proj\ntitle: AAAA\n---\nBody\n")
    st0 = racy_file.stat()

    first_state = subscriptions.state("obs-proj")["sections"]
    assert (
        notes.read_note("projects/obs-proj/racy.md")["frontmatter"]["title"] == "AAAA"
    )

    # Overwrite in-place with identical byte length AND identical mtime (coarse kernel tick).
    with open(racy_file, "r+", encoding="utf-8") as fh:
        fh.seek(0)
        fh.write("---\nproject: obs-proj\ntitle: BBBB\n---\nBody\n")
    os.utime(racy_file, ns=(st0.st_atime_ns, st0.st_mtime_ns))

    assert (
        notes.read_note("projects/obs-proj/racy.md")["frontmatter"]["title"] == "BBBB"
    )
    second_state = subscriptions.state("obs-proj")["sections"]
    assert second_state["notes"] != first_state["notes"]
    assert second_state["ideas"] != first_state["ideas"]
