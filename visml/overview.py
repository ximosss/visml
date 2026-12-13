"""One-command high-signal project overview snapshot for external agents."""

from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Any

from visml import episodes, ideas, notes, tables, tracking


def _truncate_value(value: Any, max_chars: int = 160) -> Any:
    if isinstance(value, str):
        if len(value) > max_chars:
            return value[:max_chars] + f"... [+{len(value) - max_chars} chars]"
        return value
    if isinstance(value, dict):
        if value.get("_type") == "vis.media":
            return value
        return {k: _truncate_value(v, max_chars) for k, v in list(value.items())[:24]}
    if isinstance(value, list):
        out = [_truncate_value(v, max_chars) for v in value[:12]]
        if len(value) > 12:
            out.append(f"... [+{len(value) - 12} more]")
        return out
    return value


def _head_commit(repo: str | None) -> str | None:
    if not repo:
        return None
    repo_path = Path(repo).expanduser()
    if not repo_path.is_dir():
        return None
    proc = subprocess.run(
        ["git", "-C", str(repo_path), "rev-parse", "HEAD"],
        capture_output=True,
        text=True,
        timeout=5,
    )
    return proc.stdout.strip() if proc.returncode == 0 else None


def project_overview(project: str, *, allow_partial: bool = False) -> dict[str, Any]:
    """Return a concise, agent-friendly snapshot of a project's runs, metrics, tables, episodes, ideas, and notes.

    When ``allow_partial=False`` (default strict mode), uses persisted current table summaries
    with zero online scans and falls back to exact table summary evaluation on cold/stale DBs.
    When ``allow_partial=True``, never triggers online table detail scanning; unavailable or
    cold table summaries are reported explicitly as ``None`` / ``table_summary_status`` (never 0).
    """
    info = tracking.project_info(project)
    runs = tracking.runs(project)
    groups = tracking.groups(project)
    catalog = tracking.catalog(project)
    idea_cards = ideas.card_summaries(project)
    note_list = notes.list_notes(project)
    episode_count = episodes.episode_count(project)

    table_summary_status = "current"
    table_summary_revisions: dict[str, int] | None = None
    table_count: int | None
    table_preview: list[dict[str, Any]] | None
    if allow_partial:
        try:
            snap = tables.read_table_summary(project)
            table_summary_status = str(snap["status"])
            table_count = snap["total"]
            table_preview = (
                snap["items"][:20] if isinstance(snap["items"], list) else None
            )
            if snap["source_revisions"]:
                table_summary_revisions = snap["source_revisions"]
        except Exception:
            table_summary_status = "unavailable"
            table_count = None
            table_preview = None
    else:
        table_summaries = tables.table_summary(project)
        table_count = len(table_summaries)
        table_preview = table_summaries[:20]

    status_counts: dict[str, int] = {}
    for r in runs:
        st = str(r.get("status") or "unknown")
        status_counts[st] = status_counts.get(st, 0) + 1

    result: dict[str, Any] = {
        "project": info,
        "head_commit": _head_commit(info.get("repo")),
        "counts": {
            "runs": len(runs),
            "runs_by_status": status_counts,
            "groups": len(groups),
            "metrics": len(catalog),
            "tables": table_count,
            "episodes": episode_count,
            "ideas": len(idea_cards),
            "notes": len(note_list),
        },
        "recent_runs": [
            {
                "id": r["id"],
                "name": r["name"],
                "status": r["status"],
                "last_step": r["last_step"],
                "groups": r["groups"],
                "commit": (r.get("provenance") or {}).get("commit"),
                "summary": _truncate_value(r.get("summary") or {}, 100),
            }
            for r in runs[:15]
        ],
        "metric_keys": [m["key"] for m in catalog[:60]],
        "groups": [
            {
                "id": g["id"],
                "name": g["name"],
                "run_count": len(g["runs"]),
                "objective_metric": g.get("objective_metric"),
            }
            for g in groups
        ],
        "ideas": [
            {
                "id": c["id"],
                "path": c["path"],
                "title": c["frontmatter"].get("title"),
                "status": c["frontmatter"].get("status"),
                "hypothesis": c["frontmatter"].get("hypothesis"),
                "conclusion": c["frontmatter"].get("conclusion"),
            }
            for c in idea_cards[:20]
        ],
        "notes": [
            {
                "path": n["path"],
                "title": n["frontmatter"].get("title") or n["path"],
            }
            for n in note_list[:30]
        ],
        "tables": table_preview,
    }
    if allow_partial:
        result["table_summary_status"] = table_summary_status
        if table_summary_revisions is not None:
            result["table_summary_revisions"] = table_summary_revisions
    return result
