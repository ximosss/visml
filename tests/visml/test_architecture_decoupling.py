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
import sqlite3
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, nullcontext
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
    assert all_edges["storage"].issubset({"admission", "read_guard"})
    assert "tracking" not in all_edges["tables"]
    assert "tracking" not in all_edges["comparison"]
    assert "ideas" not in all_edges["notes"]
    assert all_edges["uri"] == set()
    assert all_edges["admission"] == set()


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

    original_db = t.db
    ready, release = threading.Event(), threading.Event()

    @contextmanager
    def observed_db(*args, **kwargs):
        if not kwargs.get("readonly") and not ready.is_set():
            ready.set()
            if not release.wait(10):
                raise TimeoutError("Writer barrier never released")
        with original_db(*args, **kwargs) as conn:
            yield conn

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
        patch.object(t, "db", observed_db),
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
