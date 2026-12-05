"""CAS-persisted Runs panel layouts; no browser state or demo objects in storage."""

from __future__ import annotations

import json
import math
import re
import time

from visml import tracking
from visml.notes import Conflict
from visml.storage import db, digest, dumps


def ensure_schema(conn):
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_layouts(id TEXT PRIMARY KEY,payload TEXT NOT NULL,revision INTEGER NOT NULL,updated_at REAL NOT NULL)"
    )


def _validate(value):
    fields = {
        "panels",
        "collapsed_sections",
        "section_order",
        "pinned_sections",
        "global_smooth",
        "filter_regex",
    }
    if not isinstance(value, dict) or "panels" not in value or set(value) - fields:
        raise ValueError("Invalid layout fields")
    panels = value.get("panels", [])
    if not isinstance(panels, list) or len(panels) > 500:
        raise ValueError("Layout supports at most 500 panels")
    ids = set()
    for panel in panels:
        if not isinstance(panel, dict) or set(panel) - {
            "id",
            "metric_keys",
            "title",
            "section",
            "pinned",
            "x_axis",
            "smooth",
            "log_y",
        }:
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
        if "title" in panel and (
            not isinstance(panel["title"], str) or len(panel["title"]) > 500
        ):
            raise ValueError("Invalid panel title")
        if "section" in panel and (
            not isinstance(panel["section"], str) or len(panel["section"]) > 2000
        ):
            raise ValueError("Invalid panel section")
        if any(type(panel[k]) is not bool for k in ("pinned", "log_y") if k in panel):
            raise ValueError("Panel flags must be booleans")
        if panel.get("x_axis", "step") not in (
            "step",
            "record",
            "timestamp",
            "defined",
        ):
            raise ValueError("Invalid panel axis")
        if "smooth" in panel:
            _smooth(panel["smooth"])
    for list_key in ("collapsed_sections", "section_order", "pinned_sections"):
        items = value.get(list_key, [])
        if (
            not isinstance(items, list)
            or len(items) > 500
            or any(
                not isinstance(section, str) or len(section) > 2000 for section in items
            )
        ):
            raise ValueError(f"Invalid {list_key}")
    if "global_smooth" in value:
        _smooth(value["global_smooth"])
    expression = value.get("filter_regex", "")
    if not isinstance(expression, str) or len(expression) > 500:
        raise ValueError("Filter regex exceeds 500 characters")
    try:
        re.compile(expression)
    except re.error as exc:
        raise ValueError("Invalid metric filter regex") from exc
    if len(dumps(value).encode()) > 1_000_000:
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


def get_layout(project, name="runs"):
    _name(name)
    catalog = tracking.catalog(project)
    metrics = {metric["key"] for metric in catalog}
    with db(project) as conn:
        ensure_schema(conn)
        row = conn.execute("SELECT * FROM vis_layouts WHERE id=?", (name,)).fetchone()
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


def save_layout(project, payload, expected_revision, name="runs"):
    _name(name)
    _validate(payload)
    if type(expected_revision) is not int or expected_revision < 0:
        raise ValueError("Invalid expected layout revision")
    tracking.project_info(project)
    with db(project) as conn:
        ensure_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT revision FROM vis_layouts WHERE id=?", (name,)
        ).fetchone()
        if (row[0] if row else 0) != expected_revision:
            raise Conflict("Layout changed; reload and merge")
        conn.execute(
            "INSERT INTO vis_layouts VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,revision=excluded.revision,updated_at=excluded.updated_at",
            (name, dumps(payload), expected_revision + 1, time.time()),
        )
    return get_layout(project, name)
