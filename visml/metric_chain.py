"""Validated metric-card navigation graphs; edges describe claims, not causal proof."""

from __future__ import annotations

from urllib.parse import quote

from visml.address import metric_address, resolve


def validate(graph, citation_count):
    if not isinstance(graph, dict) or set(graph) != {"nodes", "edges"}:
        raise ValueError("Chain requires nodes and edges")
    nodes, edges = graph["nodes"], graph["edges"]
    if (
        not isinstance(nodes, list)
        or not 1 <= len(nodes) <= 50
        or not isinstance(edges, list)
        or len(edges) > 100
    ):
        raise ValueError("Chain supports 1..50 nodes and at most 100 edges")
    ids = set()
    for node in nodes:
        if not isinstance(node, dict) or not {"id", "label", "kind"} <= set(node):
            raise ValueError("Chain node requires id, label and kind")
        if (
            any(
                not isinstance(node[field], str)
                or not node[field]
                or len(node[field]) > 500
                for field in ("id", "label", "kind")
            )
            or node["id"] in ids
        ):
            raise ValueError("Chain node IDs must be distinct and labels nonempty")
        ids.add(node["id"])
        extra = set(node) - {"id", "label", "kind"}
        if node["kind"] == "metric":
            if (
                extra != {"metric_key"}
                or not isinstance(node["metric_key"], str)
                or not node["metric_key"]
                or len(node["metric_key"]) > 2000
            ):
                raise ValueError("Metric node requires metric_key")
        elif node["kind"] == "code":
            if (
                extra != {"citation_index"}
                or type(node["citation_index"]) is not int
                or not 0 <= node["citation_index"] < citation_count
            ):
                raise ValueError("Code node requires a verified citation index")
        elif node["kind"] == "episodes":
            if extra:
                raise ValueError(
                    "Episode node is scoped by the selected run/step, not an arbitrary file"
                )
        else:
            raise ValueError("Unknown chain node kind")
    adjacent: dict[str, list[str]] = {identity: [] for identity in ids}
    seen = set()
    for edge in edges:
        if (
            not isinstance(edge, dict)
            or set(edge) != {"from", "to"}
            or edge["from"] not in ids
            or edge["to"] not in ids
        ):
            raise ValueError("Chain edge must reference existing node IDs")
        pair = (edge["from"], edge["to"])
        if pair in seen:
            raise ValueError("Duplicate chain edge")
        seen.add(pair)
        adjacent[pair[0]].append(pair[1])
    active, visited = set(), set()

    def visit(identity):
        if identity in active:
            raise ValueError("Metric chain must be acyclic")
        if identity in visited:
            return
        active.add(identity)
        for child in adjacent[identity]:
            visit(child)
        active.remove(identity)
        visited.add(identity)

    for identity in ids:
        visit(identity)
    return graph


def resolve_chain(project, card_id, run_id, step=None):
    from visml import episodes, research, tracking

    tracking.run_detail(project, run_id)
    card = research.get_card(project, card_id)
    graph = card["payload"].get("chain")
    if graph is None:
        return {
            "card_id": card_id,
            "nodes": [],
            "edges": [],
            "status": "text_only_legacy_chain",
        }
    validate(graph, len(card["payload"]["citations"]))
    if step is not None and (type(step) is not int or step < 0):
        raise ValueError("Chain step must be a nonnegative stored step")
    nodes = []
    for node in graph["nodes"]:
        result = dict(node)
        try:
            if node["kind"] == "metric":
                address = metric_address(
                    project, node["metric_key"], run_id=run_id, selector=step
                )
                result.update(
                    address=address, data=resolve(address, max_points=100)["data"]
                )
            elif node["kind"] == "code":
                result["data"] = research.card_citation_content(
                    project, card_id, node["citation_index"]
                )
            else:
                result["data"] = episodes.list_episodes(
                    project, run_id=run_id, step=step, limit=100
                )
                for episode in result["data"]["items"]:
                    episode["address"] = (
                        f"vis://{project}/run/{quote(run_id, safe='')}/episode/{quote(episode['id'], safe='')}"
                    )
            result["status"] = "resolved"
        except (FileNotFoundError, ValueError) as exc:
            result.update(status="unavailable", reason=str(exc))
        nodes.append(result)
    return {
        "card_id": card_id,
        "run_id": run_id,
        "step": step,
        "nodes": nodes,
        "edges": graph["edges"],
        "applicability": research.card_applicability(project, card_id, run_id),
        "caveat": "Validated navigation targets do not independently verify the claimed computational or causal chain",
    }
