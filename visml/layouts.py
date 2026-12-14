"""CAS-persisted Runs panel layouts; no browser state or demo objects in storage."""

from __future__ import annotations

import json
import math
import re
import time

from visml import facts, tracking
from visml.admission import Conflict
from visml.storage import db, digest, dumps

EXPLORER_LAYOUT_ID = "explorer"
EXPLORER_FIELDS = frozenset({"pinned_runs", "run_colors", "group_by"})
MAX_LAYOUT_BYTES = 1_000_000


def ensure_schema(conn):
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_layouts(id TEXT PRIMARY KEY,payload TEXT NOT NULL,revision INTEGER NOT NULL,updated_at REAL NOT NULL)"
    )


def _validate_run_colors(rc) -> None:
    if (
        not isinstance(rc, dict)
        or len(rc) > 5000
        or any(
            not isinstance(k, str)
            or not k
            or len(k) > 200
            or not isinstance(v, str)
            or not re.fullmatch(r"#[0-9a-fA-F]{6}", v)
            for k, v in rc.items()
        )
    ):
        raise ValueError("Invalid run_colors")


def _validate_explorer(value) -> None:
    if not isinstance(value, dict) or set(value) - EXPLORER_FIELDS:
        raise ValueError("Invalid explorer preferences fields")
    if "pinned_runs" in value:
        items = value["pinned_runs"]
        if (
            not isinstance(items, list)
            or len(items) > 5000
            or any(not isinstance(item, str) or len(item) > 2000 for item in items)
        ):
            raise ValueError("Invalid pinned_runs")
    if "run_colors" in value:
        _validate_run_colors(value["run_colors"])
    if "group_by" in value and (
        not isinstance(value["group_by"], str) or len(value["group_by"]) > 500
    ):
        raise ValueError("Invalid group_by")
    if len(dumps(value).encode()) > MAX_LAYOUT_BYTES:
        raise ValueError("Explorer preferences exceed 1 MB")


def _extract_explorer_seed_from_payload(raw) -> tuple[dict, bool]:
    """Extract legacy explorer prefs from a decoded `runs` layout payload.

    Leaves `group_by` omitted when unset so callers can distinguish an explicit
    empty-string "Ungrouped" choice from a never-configured default.
    """
    seed: dict = {"pinned_runs": [], "run_colors": {}}
    if not isinstance(raw, dict):
        return seed, False
    has_legacy = False
    if isinstance(raw.get("pinned_runs"), list):
        seed["pinned_runs"] = raw["pinned_runs"]
        if raw["pinned_runs"]:
            has_legacy = True
    if isinstance(raw.get("run_colors"), dict):
        seed["run_colors"] = raw["run_colors"]
        if raw["run_colors"]:
            has_legacy = True
    if isinstance(raw.get("group_by"), str):
        seed["group_by"] = raw["group_by"]
        has_legacy = True
    return seed, has_legacy


def _extract_explorer_seed(conn) -> dict:
    """Seed explorer prefs from legacy runs layout when no explorer row exists yet."""
    try:
        legacy = conn.execute(
            "SELECT payload FROM vis_layouts WHERE id='runs'"
        ).fetchone()
    except Exception as exc:
        if "no such table" in str(exc).lower():
            legacy = None
        else:
            raise
    if not legacy:
        return {"pinned_runs": [], "run_colors": {}}
    try:
        raw = json.loads(legacy["payload"])
    except Exception:
        return {"pinned_runs": [], "run_colors": {}}
    seed, _ = _extract_explorer_seed_from_payload(raw)
    return seed


def _finite_number(value, name: str):
    if type(value) not in (int, float) or not math.isfinite(value):
        raise ValueError(f"{name} must be a finite number")


def _validate(value):
    fields = {
        "panels",
        "viz_panels",
        "custom_sections",
        "collapsed_sections",
        "section_order",
        "pinned_sections",
        "hidden_metrics",
        "global_smooth",
        "global_smooth_method",
        "global_log_y",
        "ignore_outliers",
        "point_aggregation",
        "max_runs",
        "use_grouping",
        "group_by",
        "group_agg",
        "group_shading",
        "show_legend",
        "sync_crosshair",
        "tooltip_mode",
        "relative_time",
        "grid_cols",
        "x_axis",
        "filter_regex",
        "run_colors",
        "pinned_runs",
        "table_section_overrides",
        "summary_table_order",
        "section_renames",
    }
    if not isinstance(value, dict) or "panels" not in value or set(value) - fields:
        raise ValueError("Invalid layout fields")
    panels = value.get("panels", [])
    if not isinstance(panels, list) or len(panels) > 2000:
        raise ValueError("Layout supports at most 2000 panels")
    ids = set()
    allowed_panel_fields = {
        "id",
        "metric_keys",
        "title",
        "section",
        "pinned",
        "custom",
        "hidden",
        "x_axis",
        "x_metric",
        "x_min",
        "x_max",
        "y_min",
        "y_max",
        "x_label",
        "y_label",
        "log_x",
        "log_y",
        "smooth",
        "smooth_method",
        "chart_type",
        "chart_style",
        "ignore_outliers",
        "max_runs",
        "group_agg",
        "group_shading",
        "show_legend",
        "legend_position",
        "font_size",
        "color_by_metric",
    }
    for panel in panels:
        if not isinstance(panel, dict) or set(panel) - allowed_panel_fields:
            raise ValueError("Invalid panel fields")
        identity, keys = panel.get("id"), panel.get("metric_keys")
        if (
            not isinstance(identity, str)
            or not identity
            or len(identity) > 200
            or identity in ids
        ):
            raise ValueError(
                "Panel IDs must be unique, nonempty and at most 200 characters"
            )
        ids.add(identity)
        if (
            not isinstance(keys, list)
            or not 1 <= len(keys) <= 50
            or any(not isinstance(k, str) or not k or len(k) > 2000 for k in keys)
            or len(set(keys)) != len(keys)
        ):
            raise ValueError("Panel requires 1..50 distinct metric names")
        for str_key, limit in (
            ("title", 500),
            ("section", 2000),
            ("x_metric", 2000),
            ("x_label", 200),
            ("y_label", 200),
        ):
            if str_key in panel and (
                not isinstance(panel[str_key], str) or len(panel[str_key]) > limit
            ):
                raise ValueError(f"Invalid panel {str_key}")
        for bool_key in (
            "pinned",
            "custom",
            "hidden",
            "log_x",
            "log_y",
            "ignore_outliers",
            "show_legend",
            "color_by_metric",
        ):
            if bool_key in panel and type(panel[bool_key]) is not bool:
                raise ValueError("Panel flags must be booleans")
        if panel.get("x_axis", "step") not in (
            "step",
            "record",
            "timestamp",
            "defined",
        ):
            raise ValueError("Invalid panel axis")
        for bound_key in ("x_min", "x_max", "y_min", "y_max"):
            if bound_key in panel and panel[bound_key] is not None:
                _finite_number(panel[bound_key], bound_key)
        if "smooth" in panel:
            _smooth(panel["smooth"])
        if "smooth_method" in panel and panel["smooth_method"] not in (
            "ema",
            "running_avg",
            "gaussian",
        ):
            raise ValueError("Invalid panel smooth_method")
        if "chart_type" in panel and panel["chart_type"] not in (
            "auto",
            "line",
            "bar",
        ):
            raise ValueError("Invalid panel chart_type")
        if "chart_style" in panel and panel["chart_style"] not in (
            "line",
            "area",
            "stacked_area",
        ):
            raise ValueError("Invalid panel chart_style")
        if "max_runs" in panel and (
            type(panel["max_runs"]) is not int or not 1 <= panel["max_runs"] <= 200
        ):
            raise ValueError("Invalid panel max_runs")
        if "group_agg" in panel and panel["group_agg"] not in (
            "none",
            "mean",
            "min",
            "max",
        ):
            raise ValueError("Invalid panel group_agg")
        if "group_shading" in panel and panel["group_shading"] not in (
            "minmax",
            "std",
            "stderr",
            "none",
        ):
            raise ValueError("Invalid panel group_shading")
        if "legend_position" in panel and panel["legend_position"] not in (
            "north",
            "south",
            "east",
            "west",
        ):
            raise ValueError("Invalid panel legend_position")
        if "font_size" in panel and panel["font_size"] not in (
            "small",
            "medium",
            "large",
            "auto",
        ):
            raise ValueError("Invalid panel font_size")
    viz_panels = value.get("viz_panels", [])
    if not isinstance(viz_panels, list) or len(viz_panels) > 100:
        raise ValueError("Layout supports at most 100 analysis viz panels")
    viz_ids = set()
    allowed_viz_kinds = {
        "scatter",
        "bar",
        "parallel",
        "pie",
        "histogram",
        "boxplot",
        "heatmap",
        "radar",
        "importance",
    }
    allowed_viz_fields = {
        "id",
        "kind",
        "title",
        "section",
        "xPath",
        "yPath",
        "colorPath",
        "sizePath",
        "valuePath",
        "targetPath",
        "groupBy",
        "dimensions",
        "metricPaths",
        "logX",
        "logY",
        "showTrendline",
        "orientation",
        "sort",
        "mode",
        "donut",
        "bins",
        "normalize",
        "method",
    }
    for vp in viz_panels:
        if not isinstance(vp, dict) or set(vp) - allowed_viz_fields:
            raise ValueError("Invalid viz panel fields")
        vid = vp.get("id")
        if not isinstance(vid, str) or not vid or len(vid) > 200 or vid in viz_ids:
            raise ValueError("Viz panel IDs must be unique nonempty strings")
        viz_ids.add(vid)
        if vp.get("kind") not in allowed_viz_kinds:
            raise ValueError("Invalid viz panel kind")
        if not isinstance(vp.get("title"), str) or len(vp["title"]) > 500:
            raise ValueError("Invalid viz panel title")
        if "section" in vp and (
            not isinstance(vp["section"], str) or len(vp["section"]) > 2000
        ):
            raise ValueError("Invalid viz panel section")
        for list_field in ("dimensions", "metricPaths"):
            if list_field in vp:
                arr = vp[list_field]
                if (
                    not isinstance(arr, list)
                    or len(arr) > 30
                    or any(not isinstance(item, str) or len(item) > 500 for item in arr)
                ):
                    raise ValueError(f"Invalid viz panel {list_field}")
        if "bins" in vp and (type(vp["bins"]) is not int or not 2 <= vp["bins"] <= 100):
            raise ValueError("Viz panel bins must be an integer in 2..100")
    for list_key in (
        "custom_sections",
        "collapsed_sections",
        "section_order",
        "pinned_sections",
        "hidden_metrics",
        "pinned_runs",
        "summary_table_order",
    ):
        items = value.get(list_key, [])
        if (
            not isinstance(items, list)
            or len(items) > 5000
            or any(
                not isinstance(section, str) or len(section) > 2000 for section in items
            )
        ):
            raise ValueError(f"Invalid {list_key}")
    if "global_smooth" in value:
        _smooth(value["global_smooth"])
    if "global_smooth_method" in value and value["global_smooth_method"] not in (
        "ema",
        "running_avg",
        "gaussian",
    ):
        raise ValueError("Invalid global_smooth_method")
    for bool_key in (
        "global_log_y",
        "ignore_outliers",
        "use_grouping",
        "show_legend",
        "sync_crosshair",
        "relative_time",
    ):
        if bool_key in value and type(value[bool_key]) is not bool:
            raise ValueError(f"Invalid {bool_key}")
    if "group_by" in value and (
        not isinstance(value["group_by"], str) or len(value["group_by"]) > 500
    ):
        raise ValueError("Invalid group_by")
    if "group_shading" in value and value["group_shading"] not in (
        "minmax",
        "std",
        "stderr",
        "none",
    ):
        raise ValueError("Invalid group_shading")
    if "tooltip_mode" in value and value["tooltip_mode"] not in ("all", "closest"):
        raise ValueError("Invalid tooltip_mode")
    if "run_colors" in value:
        _validate_run_colors(value["run_colors"])
    if "table_section_overrides" in value:
        tso = value["table_section_overrides"]
        if (
            not isinstance(tso, dict)
            or len(tso) > 5000
            or any(
                not isinstance(k, str)
                or not k
                or len(k) > 2000
                or not isinstance(v, str)
                or not v
                or len(v) > 2000
                for k, v in tso.items()
            )
        ):
            raise ValueError("Invalid table_section_overrides")
    if "section_renames" in value:
        sr = value["section_renames"]
        if (
            not isinstance(sr, dict)
            or len(sr) > 5000
            or any(
                not isinstance(k, str)
                or not k
                or len(k) > 2000
                or not isinstance(v, str)
                or not v
                or len(v) > 2000
                for k, v in sr.items()
            )
        ):
            raise ValueError("Invalid section_renames")
    if "point_aggregation" in value and value["point_aggregation"] not in (
        "full",
        "random",
    ):
        raise ValueError("Invalid point_aggregation")
    if "max_runs" in value and (
        type(value["max_runs"]) is not int or not 1 <= value["max_runs"] <= 200
    ):
        raise ValueError("Invalid max_runs")
    if "group_agg" in value and value["group_agg"] not in ("mean", "min", "max"):
        raise ValueError("Invalid group_agg")
    if "grid_cols" in value and (
        type(value["grid_cols"]) is not int or value["grid_cols"] not in (1, 2, 3, 4)
    ):
        raise ValueError("Invalid grid_cols")
    if "x_axis" in value and value["x_axis"] not in (
        "step",
        "record",
        "timestamp",
        "defined",
    ):
        raise ValueError("Invalid x_axis")
    expression = value.get("filter_regex", "")
    if not isinstance(expression, str) or len(expression) > 500:
        raise ValueError("Filter regex exceeds 500 characters")
    try:
        re.compile(expression)
    except re.error as exc:
        raise ValueError("Invalid metric filter regex") from exc
    if len(dumps(value).encode()) > MAX_LAYOUT_BYTES:
        raise ValueError("Layout exceeds 1 MB")


def _smooth(value):
    if (
        type(value) not in (int, float)
        or not math.isfinite(value)
        or not 0 <= value < 1
    ):
        raise ValueError("Smoothing must be finite and in [0,1)")


def _name(name):
    if not isinstance(name, str) or not re.fullmatch(
        r"[A-Za-z0-9][A-Za-z0-9_-]{0,99}", name
    ):
        raise ValueError("Invalid layout ID")


def _build_layout_view(
    name: str,
    payload: dict,
    revision: int,
    updated_at: float | None,
    generated: bool,
    catalog: list[dict],
) -> dict:
    metrics = {metric["key"] for metric in catalog}
    assigned = {key for panel in payload["panels"] for key in panel["metric_keys"]}
    return {
        "id": name,
        "revision": revision,
        "updated_at": updated_at,
        "generated": generated,
        "payload": payload,
        "new_metrics": sorted(metrics - assigned),
        "missing_metrics": sorted(assigned - metrics),
    }


def get_saved_layout(project, name="runs"):
    """Read only the persisted layout revision and payload without touching metric catalog (A4).

    Never synthesizes a fake empty default layout or empty catalog diff arrays.
    For the orthogonal `explorer` domain, seeds from legacy `runs` prefs when absent.
    """
    _name(name)
    facts.project_info(project)
    with db(project, readonly=True) as conn:
        try:
            row = conn.execute(
                "SELECT * FROM vis_layouts WHERE id=?", (name,)
            ).fetchone()
        except Exception as exc:
            if "no such table" in str(exc).lower():
                row = None
            else:
                raise
        if row:
            return {
                "id": name,
                "revision": row["revision"],
                "updated_at": row["updated_at"],
                "generated": False,
                "payload": json.loads(row["payload"]),
            }
        if name == EXPLORER_LAYOUT_ID:
            return {
                "id": name,
                "revision": 0,
                "updated_at": None,
                "generated": True,
                "payload": _extract_explorer_seed(conn),
            }
    return {
        "id": name,
        "revision": 0,
        "updated_at": None,
        "generated": False,
        "payload": None,
    }


def get_layout(project, name="runs"):
    _name(name)
    if name == EXPLORER_LAYOUT_ID:
        return get_saved_layout(project, name)
    catalog = tracking.catalog(project)
    with db(project, readonly=True) as conn:
        try:
            row = conn.execute(
                "SELECT * FROM vis_layouts WHERE id=?", (name,)
            ).fetchone()
        except Exception as exc:
            if "no such table" in str(exc).lower():
                row = None
            else:
                raise
    if row:
        payload = json.loads(row["payload"])
        revision, updated_at, generated = row["revision"], row["updated_at"], False
    else:
        payload = {
            "panels": [
                {
                    "id": "panel-" + digest(metric["key"])[:24],
                    "metric_keys": [metric["key"]],
                }
                for metric in catalog
            ],
            "global_smooth": 0,
            "collapsed_sections": [],
            "filter_regex": "",
        }
        revision, updated_at, generated = 0, None, True
    return _build_layout_view(name, payload, revision, updated_at, generated, catalog)


def commit_layout(project, payload, expected_revision, name="runs"):
    """Pure CAS layout commit command (T13 Layout), independent of metric catalog health."""
    _name(name)
    if name == EXPLORER_LAYOUT_ID:
        _validate_explorer(payload)
    else:
        _validate(payload)
    if type(expected_revision) is not int or expected_revision < 0:
        raise ValueError("Invalid expected layout revision")
    facts.project_info(project)
    serialized = dumps(payload)
    next_revision = expected_revision + 1
    updated_at = time.time()
    with db(project, section="layouts") as conn:
        ensure_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT revision, payload FROM vis_layouts WHERE id=?", (name,)
        ).fetchone()
        if (row["revision"] if row else 0) != expected_revision:
            raise Conflict("Layout changed; reload and merge")
        # Lossless lazy migration: before a panel-only `runs` save overwrites a
        # legacy `runs` row that still holds sidebar prefs, materialize `explorer`
        # in the same transaction so pinned runs, colors, and group_by are never lost.
        # Any migration validation failure aborts the entire transaction and preserves
        # the existing `runs` row intact.
        if name == "runs" and row is not None:
            has_explorer = conn.execute(
                "SELECT 1 FROM vis_layouts WHERE id=?", (EXPLORER_LAYOUT_ID,)
            ).fetchone()
            if not has_explorer:
                try:
                    old_raw = json.loads(row["payload"])
                except Exception as exc:
                    raise ValueError(
                        "Existing runs layout is unreadable; refusing to overwrite before explorer migration"
                    ) from exc
                seed, has_legacy = _extract_explorer_seed_from_payload(old_raw)
                if has_legacy:
                    _validate_explorer(seed)
                    conn.execute(
                        "INSERT INTO vis_layouts VALUES(?,?,?,?)",
                        (EXPLORER_LAYOUT_ID, dumps(seed), 1, updated_at),
                    )
        conn.execute(
            "INSERT INTO vis_layouts VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,revision=excluded.revision,updated_at=excluded.updated_at",
            (name, serialized, next_revision, updated_at),
        )
    return {
        "id": name,
        "revision": next_revision,
        "updated_at": updated_at,
        "generated": False,
        "payload": json.loads(serialized),
    }


def save_layout(project, payload, expected_revision, name="runs"):
    """Validate, capture catalog snapshot BEFORE commit, then build v1 receipt from committed values."""
    _name(name)
    if name == EXPLORER_LAYOUT_ID:
        return commit_layout(project, payload, expected_revision, name=name)
    _validate(payload)
    if type(expected_revision) is not int or expected_revision < 0:
        raise ValueError("Invalid expected layout revision")
    # Capture catalog snapshot BEFORE committing so a catalog failure fails cleanly
    # before any write occurs (never commits revision+1 while returning 503).
    catalog = tracking.catalog(project)
    committed = commit_layout(project, payload, expected_revision, name=name)
    return _build_layout_view(
        name,
        committed["payload"],
        committed["revision"],
        committed["updated_at"],
        False,
        catalog,
    )
