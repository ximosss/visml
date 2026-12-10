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
        if (
            parts[0] == "run"
            and parts[2] == "episode"
            and len(parts) == 4
            and selector is None
        ):
            return {
                **result,
                "kind": "episode",
                "run_id": result["id"],
                "id": unquote(parts[3]),
            }
        if parts[0] == "run" and parts[2] == "config" and len(parts) > 3:
            return {**result, "kind": "config", "key": unquote("/".join(parts[3:]))}
    if parts[0] == "table" and len(parts) > 1 and selector is None:
        return {**result, "kind": "table", "table_key": unquote("/".join(parts[1:]))}
    if parts[0] == "code" and len(parts) > 2:
        if selector is not None and not re.fullmatch(r"\d+(?:\.\.\d+)?", selector):
            raise ValueError("Code selector must be line or start..end")
        return {
            **result,
            "kind": "code",
            "commit": unquote(parts[1]),
            "file": unquote("/".join(parts[2:])),
        }
    if parts[0] == "episode" and len(parts) == 2 and selector is None:
        return {**result, "kind": "episode", "id": unquote(parts[1])}
    if parts[0] in ("note", "idea") and len(parts) > 1:
        return {**result, "kind": parts[0], "id": unquote("/".join(parts[1:]))}
    raise ValueError("Unsupported Vis-ML object type")


def resolve(address, run_ids=None, max_points=200, *, _visited=None):
    target = parse(address)
    project, kind = target["project"], target["kind"]
    if kind == "episode" and not target.get("run_id"):
        from visml.run_moves import resolve_object_redirect

        redirect = resolve_object_redirect(project, kind, target["id"])
        if redirect:
            visited = set() if _visited is None else set(_visited)
            identity = (project, "episode:" + target["id"])
            if identity in visited or len(visited) >= 16:
                raise ValueError("Object redirect cycle or depth limit")
            visited.add(identity)
            result = resolve(
                redirect["address"], max_points=max_points, _visited=visited
            )
            return {
                **result,
                "requested_address": address,
                "redirects": [redirect, *result.get("redirects", [])],
            }
    owner_run = (
        target.get("run_id")
        if kind == "episode"
        else target.get("id")
        if kind in ("run", "run_metric", "config")
        else None
    )
    if owner_run:
        from visml.run_moves import resolve_run_redirect

        redirect = resolve_run_redirect(project, owner_run)
        if redirect:
            visited = set() if _visited is None else set(_visited)
            identity = (project, owner_run)
            if identity in visited or len(visited) >= 16:
                raise ValueError("Run redirect cycle or depth limit")
            visited.add(identity)
            destination, rid = redirect["target_project"], redirect["target_run_id"]
            if kind == "run_metric":
                next_address = metric_address(
                    destination,
                    target["metric_key"],
                    run_id=rid,
                    selector=target["selector"],
                )
            elif kind == "config":
                next_address = f"vis://{destination}/run/{quote(rid, safe='')}/config/{quote(target['key'], safe='/')}"
            elif kind == "episode":
                next_address = f"vis://{destination}/run/{quote(rid, safe='')}/episode/{quote(target['id'], safe='')}"
            else:
                next_address = redirect["address"]
            result = resolve(
                next_address, run_ids=run_ids, max_points=max_points, _visited=visited
            )
            return {
                **result,
                "requested_address": address,
                "redirects": [redirect, *result.get("redirects", [])],
            }
    if kind == "run":
        return {**target, "data": tracking.run_detail(project, target["id"])}
    if kind == "group":
        group = next(
            (g for g in tracking.groups(project) if g["id"] == target["id"]), None
        )
        if not group:
            raise FileNotFoundError("Group not found")
        return {**target, "data": group}
    if kind == "episode":
        from visml.episodes import get_episode

        return {
            **target,
            "data": get_episode(project, target["id"], run_id=target.get("run_id")),
        }
    if kind == "config":
        run = tracking.run_detail(project, target["id"])
        value = tracking.field(run, "config." + target["key"])
        if value is None and target["key"] not in run["config"]:
            raise FileNotFoundError("Configuration key not found")
        return {**target, "data": value}
    if kind in ("note", "idea"):
        from visml.notes import list_notes, read_note

        tracking.project_info(project)
        if target["id"] not in {note["path"] for note in list_notes(project)}:
            raise FileNotFoundError("Note is not visible in this project")
        note = read_note(target["id"])
        if kind == "idea" and (
            not note["frontmatter"].get("id")
            or note["frontmatter"].get("status")
            not in ("idea", "doing", "done", "dropped")
        ):
            raise ValueError("Reference is not an Idea card")
        return {**target, "data": note}
    if kind == "table":
        from visml.tables import query_tables

        return {
            **target,
            "data": query_tables(
                project,
                run_ids=run_ids,
                keys=[target["table_key"]],
                limit=min(50, max(1, max_points)),
            ),
        }
    if kind == "code":
        from visml.context_index import historical_code

        code = historical_code(project, target["commit"], target["file"])
        if target["selector"]:
            bounds = list(map(int, target["selector"].split("..")))
            start_line = bounds[0]
            end_line = bounds[1] if len(bounds) == 2 else bounds[0]
            lines = code["text"].splitlines()
            if start_line < 1 or end_line < start_line or end_line > len(lines):
                raise ValueError("Code line range out of bounds")
            code = {
                **code,
                "start_line": start_line,
                "end_line": end_line,
                "text": "\n".join(lines[start_line - 1 : end_line]),
            }
        return {**target, "data": code}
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
        # Resolve dynamic selectors from the SAME read snapshot; chunk large projects (>200 runs).
        if len(ids) <= 200:
            data = tracking.metric_query(
                project,
                ids,
                [target["metric_key"]],
                range=range_,
                max_points=max(4, max_points),
            )
        else:
            merged_series = []
            merged_watermark = {}
            last_chunk = None
            for start in range(0, len(ids), 200):
                chunk = tracking.metric_query(
                    project,
                    ids[start : start + 200],
                    [target["metric_key"]],
                    range=range_,
                    max_points=max(4, max_points),
                )
                merged_series.extend(chunk["series"])
                merged_watermark.update(chunk["watermark"])
                last_chunk = chunk
            assert last_chunk is not None
            data = {
                **last_chunk,
                "series": merged_series,
                "watermark": merged_watermark,
            }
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
