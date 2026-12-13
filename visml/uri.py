"""Pure vis:// address syntax: formatting and parsing without domain resolution."""

from __future__ import annotations

import re
from urllib.parse import quote, unquote, urlsplit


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
