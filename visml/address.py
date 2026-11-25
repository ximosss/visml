"""Canonical vis:// addresses. Parse structure before percent-decoding names."""

from __future__ import annotations

import re
from urllib.parse import quote, unquote, urlsplit

from visml import tracking


def metric_address(project, key, run_id=None, group_id=None, selector=None):
    prefix = (
        f"run/{quote(run_id, safe='')}/"
        if run_id
        else f"group/{quote(group_id, safe='')}/"
        if group_id
        else ""
    )
    return f"vis://{project}/{prefix}metric/{quote(key, safe='/')}" + (
        f"@{selector}" if selector is not None else ""
    )


def parse(address):
    if (
        not isinstance(address, str)
        or len(address) > 4096
        or re.search(r"%(?![0-9a-fA-F]{2})", address)
    ):
        raise ValueError("Invalid address encoding")
    url = urlsplit(address)
    if (
        url.scheme != "vis"
        or not url.netloc
        or url.query
        or url.fragment
        or "@" in url.netloc
    ):
        raise ValueError(
            "Expected vis://project/object; encode #, ?, @ in object names"
        )
    path = url.path.lstrip("/")
    selector = None
    if "@" in path:
        path, selector = path.rsplit("@", 1)
        if not re.fullmatch(r"(\d+(?:\.\.\d+)?|final|min|max)", selector):
            raise ValueError(
                "Unsupported selector; use step, from..to, final, min or max"
            )
        if ".." in selector and int(selector.split("..")[0]) > int(
            selector.split("..")[1]
        ):
            raise ValueError("Selection start exceeds end")
    parts = path.split("/")
    result = {"project": url.netloc, "selector": selector, "address": address}
    if parts[0] == "metric" and len(parts) > 1:
        return {**result, "kind": "metric", "metric_key": unquote("/".join(parts[1:]))}
    if parts[0] in ("run", "group") and len(parts) >= 2:
        result.update(kind=parts[0], id=unquote(parts[1]))
        if len(parts) == 2:
            return result
        if parts[2] == "metric" and len(parts) > 3:
            return {
                **result,
                "kind": parts[0] + "_metric",
                "metric_key": unquote("/".join(parts[3:])),
            }
        if parts[0] == "run" and parts[2] == "config" and len(parts) > 3:
            return {**result, "kind": "config", "key": unquote("/".join(parts[3:]))}
    if parts[0] in ("note", "page", "context") and len(parts) > 1:
        return {**result, "kind": parts[0], "id": unquote("/".join(parts[1:]))}
    raise ValueError("Unsupported Vis-ML object type")


def resolve(address, run_ids=None, max_points=200):
    target = parse(address)
    project, kind = target["project"], target["kind"]
    if kind == "run":
        return {**target, "data": tracking.run_detail(project, target["id"])}
    if kind == "group":
        group = next(
            (g for g in tracking.groups(project) if g["id"] == target["id"]), None
        )
        if not group:
            raise FileNotFoundError("Group not found")
        return {**target, "data": group}
    if kind == "config":
        run = tracking.run_detail(project, target["id"])
        value = tracking.field(run, "config." + target["key"])
        if value is None and target["key"] not in run["config"]:
            raise FileNotFoundError("Configuration key not found")
        return {**target, "data": value}
    if kind == "note":
        from visml.notes import read_note

        return {**target, "data": read_note(target["id"])}
    if kind == "context":
        from visml.research import snapshot

        return {**target, "data": snapshot(project, target["id"])}
    if kind == "page":
        from visml.research import get_page

        return {**target, "data": get_page(project, target["id"])}
    if kind in ("metric", "run_metric", "group_metric"):
        if kind == "run_metric":
            ids = [target["id"]]
        elif kind == "group_metric":
            group = next(
                (g for g in tracking.groups(project) if g["id"] == target["id"]), None
            )
            if not group:
                raise FileNotFoundError("Group not found")
            ids = group["runs"]
        else:
            ids = run_ids or [r["id"] for r in tracking.runs(project)]
        selector = target["selector"]
        range_ = None
        if selector and selector[0].isdigit():
            bounds = list(map(int, selector.split("..")))
            range_ = bounds if len(bounds) == 2 else [bounds[0], bounds[0]]
        # Min/max sampling preserves extrema plus endpoints with a budget of at least four.
        # Resolve dynamic selectors from the SAME read snapshot; never paginate across live revisions.
        data = tracking.metric_query(
            project,
            ids,
            [target["metric_key"]],
            range=range_,
            max_points=max(4, max_points),
        )
        if not any(s["original_count"] for s in data["series"]):
            raise FileNotFoundError("No observations for address")
        if selector in ("final", "min", "max"):
            for s in data["series"]:
                full = s["points"]
                valid = [p for p in full if isinstance(p["y"], (int, float))]
                point = (
                    full[-1]
                    if selector == "final" and full
                    else (
                        min(valid, key=lambda p: p["y"])
                        if selector == "min"
                        else max(valid, key=lambda p: p["y"])
                    )
                    if valid
                    else None
                )
                s["points"] = [point] if point else []
                s["resolved_selector"] = point["step"] if point else None
        return {**target, "resolved_run_ids": ids, "data": data}
    raise ValueError("Unsupported address")
