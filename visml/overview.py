"""One-command high-signal project overview snapshot for external agents."""

from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Any

from visml import ideas, notes, tables, tracking
from visml.storage import db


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


def project_overview(project: str) -> dict[str, Any]:
    """Return a concise, agent-friendly snapshot of a project's runs, metrics, tables, episodes, ideas, and notes."""
    info = tracking.project_info(project)
    runs = tracking.runs(project)
    groups = tracking.groups(project)
    catalog = tracking.catalog(project)
    table_cat = tables.table_catalog(project)
    idea_snap = ideas.snapshot(project)
    note_list = notes.list_notes(project)

    with db(project) as conn:
        ep_row = conn.execute(
            "SELECT COUNT(*) AS n FROM sqlite_master WHERE name='vis_episodes'"
        ).fetchone()
        episode_count = (
            int(conn.execute("SELECT COUNT(*) FROM vis_episodes").fetchone()[0])
            if ep_row and ep_row["n"]
            else 0
        )

    status_counts: dict[str, int] = {}
    for r in runs:
        st = str(r.get("status") or "unknown")
        status_counts[st] = status_counts.get(st, 0) + 1

    return {
        "project": info,
        "head_commit": _head_commit(info.get("repo")),
        "counts": {
            "runs": len(runs),
            "runs_by_status": status_counts,
            "groups": len(groups),
            "metrics": len(catalog),
            "tables": len(table_cat),
            "episodes": episode_count,
            "ideas": len(idea_snap["cards"]),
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
            for c in idea_snap["cards"][:20]
        ],
        "notes": [
            {
                "path": n["path"],
                "title": n["frontmatter"].get("title") or n["path"],
            }
            for n in note_list[:30]
        ],
        "tables": [
            {
                "key": t["key"],
                "category": t["category"],
                "count": t["count"],
                "columns": t["columns"][:12],
            }
            for t in table_cat[:20]
        ],
    }
