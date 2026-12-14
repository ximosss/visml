from concurrent.futures import ThreadPoolExecutor

import pytest

from visml import layouts
from visml.notes import Conflict


def test_layout_multi_metric_order_pins_and_restart_read(experiment):
    initial = layouts.get_layout("test-project")
    assert initial["generated"] and initial["revision"] == 0
    payload = {
        "panels": [
            {
                "id": "combined",
                "metric_keys": ["train/loss", "eval/avg@1"],
                "custom": True,
                "pinned": False,
                "section": "custom",
                "x_metric": "train/tokens",
                "x_min": 0,
                "x_max": 1000,
                "y_min": 0.0,
                "y_max": 5.0,
                "x_label": "Tokens",
                "y_label": "Loss & Eval",
                "log_x": False,
                "log_y": False,
                "smooth": 0.6,
                "smooth_method": "gaussian",
                "chart_style": "area",
                "ignore_outliers": True,
                "max_runs": 10,
                "group_agg": "mean",
                "group_shading": "std",
                "show_legend": True,
                "legend_position": "north",
                "font_size": "medium",
                "color_by_metric": True,
                "x_axis": "defined",
            },
            {
                "id": "future",
                "metric_keys": ["future/metric"],
                "section": "custom",
                "chart_type": "bar",
            },
        ],
        "viz_panels": [
            {
                "id": "vp-1",
                "kind": "bar",
                "title": "Test RMSE",
                "section": "custom",
                "yPath": "summary.eval/avg@1",
                "orientation": "horizontal",
                "groupBy": "status",
                "sort": "desc",
            },
            {
                "id": "vp-2",
                "kind": "pie",
                "title": "Status Share",
                "mode": "count",
                "groupBy": "status",
                "donut": True,
            },
            {
                "id": "vp-3",
                "kind": "histogram",
                "title": "Loss Dist",
                "valuePath": "summary.train/loss",
                "bins": 10,
            },
            {
                "id": "vp-4",
                "kind": "boxplot",
                "title": "By Seed",
                "valuePath": "summary.eval/avg@1",
                "groupBy": "config.seed",
            },
            {
                "id": "vp-5",
                "kind": "heatmap",
                "title": "Grid",
                "xPath": "config.lr",
                "yPath": "config.wd",
                "valuePath": "summary.eval/avg@1",
            },
            {
                "id": "vp-6",
                "kind": "radar",
                "title": "Profile",
                "metricPaths": ["summary.a", "summary.b", "summary.c"],
                "normalize": True,
            },
            {
                "id": "vp-7",
                "kind": "importance",
                "title": "Impact",
                "targetPath": "summary.eval/avg@1",
                "method": "spearman",
            },
        ],
        "global_smooth": 0.9,
        "global_smooth_method": "running_avg",
        "global_log_y": True,
        "ignore_outliers": True,
        "point_aggregation": "random",
        "max_runs": 12,
        "use_grouping": True,
        "group_by": "config.lr",
        "group_agg": "max",
        "group_shading": "stderr",
        "show_legend": False,
        "sync_crosshair": True,
        "tooltip_mode": "closest",
        "relative_time": False,
        "grid_cols": 2,
        "x_axis": "step",
        "custom_sections": ["custom", "empty-sec"],
        "hidden_metrics": ["train/debug_norm"],
        "collapsed_sections": ["eval"],
        "section_order": ["custom", "empty-sec", "train", "eval"],
        "pinned_sections": ["custom"],
        "filter_regex": "loss|avg",
        "run_colors": {"run-1": "#2563eb", "run-2": "#dc2626"},
        "pinned_runs": ["run-1"],
        "table_section_overrides": {"eval/summary": "custom"},
        "summary_table_order": ["eval/summary"],
        "section_renames": {"eval": "Evaluation"},
    }
    saved = layouts.save_layout("test-project", payload, 0)
    assert saved["revision"] == 1 and not saved["generated"]
    assert saved["payload"] == payload
    assert saved["missing_metrics"] == ["future/metric"]
    assert layouts.get_layout("test-project")["payload"] == payload
    with pytest.raises(Conflict):
        layouts.save_layout("test-project", payload, 0)


def test_unassigned_metrics_and_concurrent_cas(experiment):
    payload = {"panels": [{"id": "loss", "metric_keys": ["train/loss"]}]}
    saved = layouts.save_layout("test-project", payload, 0)
    assert saved["new_metrics"] == ["eval/avg@1"]

    def update(_):
        try:
            return layouts.save_layout("test-project", payload, 1)["revision"]
        except Conflict:
            return "conflict"

    with ThreadPoolExecutor(2) as executor:
        results = list(executor.map(update, range(2)))
    assert results.count(2) == 1 and results.count("conflict") == 1


@pytest.mark.parametrize(
    "payload",
    [
        {},
        {"panels": [], "unknown": 1},
        {"panels": [{"id": "a", "metric_keys": []}]},
        {"panels": [{"id": "a", "metric_keys": ["loss"], "pinned": 1}]},
        {"panels": [], "global_smooth": True},
        {"panels": [], "global_smooth": float("nan")},
        {"panels": [], "filter_regex": "["},
        {"panels": [{"id": "a", "metric_keys": ["loss"], "chart_type": "pie"}]},
        {"panels": [], "viz_panels": [{"id": "v1", "kind": "bogus", "title": "Bad"}]},
        {
            "panels": [],
            "viz_panels": [
                {"id": "v1", "kind": "bar", "title": "Bad section", "section": 123}
            ],
        },
        {"panels": [], "custom_sections": [123]},
        {"panels": [], "hidden_metrics": [123]},
        {"panels": [], "global_smooth_method": "bogus"},
        {"panels": [], "point_aggregation": "lttb"},
        {"panels": [], "max_runs": 0},
        {"panels": [], "group_agg": "median"},
        {"panels": [], "group_shading": "iqr"},
        {"panels": [], "tooltip_mode": "hover"},
        {"panels": [], "global_log_y": "yes"},
        {"panels": [], "run_colors": {"r1": "red"}},
        {"panels": [], "pinned_runs": [123]},
        {"panels": [], "table_section_overrides": {"": "sec"}},
        {"panels": [], "section_renames": {"": "sec"}},
        {"panels": [{"id": "a", "metric_keys": ["loss"], "group_shading": "bad"}]},
        {"panels": [], "grid_cols": 5},
        {"panels": [{"id": "a", "metric_keys": ["loss"], "chart_style": "bar"}]},
        {"panels": [{"id": "a", "metric_keys": ["loss"], "legend_position": "center"}]},
        {"panels": [{"id": "a", "metric_keys": ["loss"], "x_min": float("inf")}]},
        {
            "panels": [],
            "viz_panels": [
                {"id": "v1", "kind": "histogram", "title": "Bad bins", "bins": 1}
            ],
        },
        {
            "panels": [
                {"id": "same", "metric_keys": ["a"]},
                {"id": "same", "metric_keys": ["b"]},
            ]
        },
    ],
)
def test_bad_layout_is_rejected(experiment, payload):
    with pytest.raises(ValueError):
        layouts.save_layout("test-project", payload, 0)


def test_explorer_prefs_domain_is_orthogonal_to_runs_layout(experiment, monkeypatch):
    from visml import tracking

    # Legacy runs layout seeds explorer prefs on first read before explorer is written.
    runs_saved = layouts.save_layout(
        "test-project",
        {
            "panels": [],
            "pinned_runs": ["r1"],
            "run_colors": {"r1": "#2563eb"},
            "group_by": "groups",
        },
        0,
    )
    assert runs_saved["revision"] == 1

    # Explorer domain never touches metric catalog even if catalog fails.
    def _boom(*_args, **_kwargs):
        raise RuntimeError("catalog unavailable")

    monkeypatch.setattr(tracking, "catalog", _boom)
    seeded = layouts.get_layout("test-project", "explorer")
    assert seeded["generated"] is True
    assert seeded["revision"] == 0
    assert seeded["payload"] == {
        "pinned_runs": ["r1"],
        "run_colors": {"r1": "#2563eb"},
        "group_by": "groups",
    }

    # Commit explorer prefs independently (revision 0 -> 1); runs revision stays untouched at 1.
    exp1 = layouts.commit_layout(
        "test-project",
        {"pinned_runs": ["r1", "r2"], "run_colors": {"r1": "#2563eb"}, "group_by": ""},
        0,
        name="explorer",
    )
    assert exp1["revision"] == 1
    assert exp1["generated"] is False
    assert layouts.get_saved_layout("test-project", "runs")["revision"] == 1

    # Committing runs panel layout does not bump or conflict with explorer revision.
    runs2 = layouts.commit_layout(
        "test-project",
        {"panels": [], "grid_cols": 4},
        1,
        name="runs",
    )
    assert runs2["revision"] == 2
    assert layouts.get_saved_layout("test-project", "explorer")["revision"] == 1

    # Explorer rejects dashboard/panel fields.
    with pytest.raises(ValueError):
        layouts.commit_layout(
            "test-project",
            {"panels": [], "pinned_runs": []},
            1,
            name="explorer",
        )


def test_runs_save_losslessly_migrates_legacy_explorer_prefs(experiment):
    """Overwriting legacy `runs` with panel-only payload preserves sidebar prefs in `explorer`."""
    layouts.save_layout(
        "test-project",
        {
            "panels": [],
            "pinned_runs": ["r1"],
            "run_colors": {"r1": "#2563eb"},
            "group_by": "groups",
        },
        0,
        name="runs",
    )
    # Before any explorer write, saving panel-only `runs` must lazily materialize `explorer`.
    runs2 = layouts.commit_layout(
        "test-project",
        {"panels": [], "grid_cols": 4},
        1,
        name="runs",
    )
    assert runs2["revision"] == 2
    migrated = layouts.get_layout("test-project", "explorer")
    assert migrated["generated"] is False
    assert migrated["revision"] == 1
    assert migrated["payload"] == {
        "pinned_runs": ["r1"],
        "run_colors": {"r1": "#2563eb"},
        "group_by": "groups",
    }


def test_explorer_seed_distinguishes_unset_group_by_from_explicit_empty(experiment):
    """Unset `group_by` stays omitted in generated explorer seed; explicit empty string is kept."""
    fresh = layouts.get_layout("test-project", "explorer")
    assert fresh["generated"] is True
    assert fresh["payload"] == {"pinned_runs": [], "run_colors": {}}
    assert "group_by" not in fresh["payload"]

    layouts.save_layout(
        "test-project",
        {"panels": [], "group_by": ""},
        0,
        name="runs",
    )
    seeded = layouts.get_layout("test-project", "explorer")
    assert seeded["generated"] is True
    assert seeded["payload"]["group_by"] == ""


def test_legacy_large_layout_migrates_losslessly_and_invalid_migration_aborts(
    experiment,
):
    """Legacy `runs` layouts up to 1 MB migrate losslessly; unmigratable legacy rows abort the save."""
    from visml.storage import db, dumps

    large_legacy = {
        "panels": [],
        "pinned_runs": ["pin"],
        "group_by": "groups",
        "run_colors": {str(i).zfill(160): "#101010" for i in range(1600)},
    }
    assert len(dumps(large_legacy).encode()) > 256_000
    layouts.commit_layout("test-project", large_legacy, 0, name="runs")
    initial = layouts.get_saved_layout("test-project", "explorer")["payload"]
    assert len(initial["run_colors"]) == 1600

    # Panel-only runs save must materialize the full 1,600 colors + pins + group_by into `explorer`.
    layouts.commit_layout(
        "test-project", {"panels": [], "grid_cols": 4}, 1, name="runs"
    )
    final = layouts.get_saved_layout("test-project", "explorer")
    assert final["generated"] is False
    assert final["revision"] == 1
    assert final["payload"] == initial

    # Subsequent edits on the migrated large explorer preferences must also succeed.
    edited = layouts.commit_layout(
        "test-project",
        {**final["payload"], "pinned_runs": ["pin", "pin2"]},
        1,
        name="explorer",
    )
    assert edited["revision"] == 2
    assert edited["payload"]["pinned_runs"] == ["pin", "pin2"]

    # If a legacy `runs` row contains invalid explorer data before migration, abort the
    # entire transaction and preserve the original `runs` row intact.
    with db("test-project") as conn:
        conn.execute("DELETE FROM vis_layouts WHERE id='explorer'")
        conn.execute(
            "UPDATE vis_layouts SET payload=?, revision=5 WHERE id='runs'",
            (
                dumps(
                    {
                        "panels": [],
                        "run_colors": {"r1": "not-a-hex-color"},
                    }
                ),
            ),
        )
    with pytest.raises(ValueError, match="Invalid run_colors"):
        layouts.commit_layout(
            "test-project", {"panels": [], "grid_cols": 2}, 5, name="runs"
        )
    preserved = layouts.get_saved_layout("test-project", "runs")
    assert preserved["revision"] == 5
    assert preserved["payload"]["run_colors"] == {"r1": "not-a-hex-color"}
