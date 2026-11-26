"""Content-addressed invalidation state, including external Markdown edits.

A digest is a state token, not a monotonic counter. Clients re-fetch projections when
it changes. No filesystem watcher or transient queue is required to recover after restart.
"""

from visml import ideas, maintenance, notes, research, tracking
from visml.storage import db, digest


def state(project):
    info = tracking.project_info(project)
    runs = tracking.runs(project)
    with db(project) as conn:
        cards = [
            tuple(row)
            for row in conn.execute(
                "SELECT id,source_identity FROM vis_metric_cards ORDER BY id"
            )
        ]
        analyses = [
            tuple(row)
            for row in conn.execute(
                "SELECT id,snapshot_id FROM vis_analyses ORDER BY id"
            )
        ]
        comments = [
            tuple(row)
            for row in conn.execute("SELECT id,revision FROM vis_comments ORDER BY id")
        ]
        layouts = [
            tuple(row)
            for row in conn.execute("SELECT id,revision FROM vis_layouts ORDER BY id")
        ]
        resources = [
            tuple(row)
            for row in conn.execute(
                "SELECT run_id,id,manifest_hash FROM vis_resource_imports ORDER BY run_id,id"
            )
        ]
        episode_state = tuple(
            conn.execute("SELECT COUNT(*),MAX(created_at) FROM vis_episodes").fetchone()
        )
        has_imports = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE name='vis_import_jobs'"
        ).fetchone()
        import_state = (
            [
                tuple(row)
                for row in conn.execute(
                    "SELECT id,status,rows,updated_at FROM vis_import_jobs ORDER BY id"
                )
            ]
            if has_imports
            else []
        )
    sections = {
        "project": digest(info),
        "runs": digest(runs),
        "groups": digest(tracking.groups(project)),
        "pages": digest(research.pages(project)),
        "notes": digest(notes.list_notes(project)),
        "cards": digest(cards),
        "analyses": digest(analyses),
        "maintenance": digest(maintenance.sessions(project)),
        "ideas": ideas.snapshot(project)["revision"],
        "proposals": digest(ideas.proposals(project)),
        "episodes": digest(episode_state),
        "imports": digest(import_state),
        "comments": digest(comments),
        "layouts": digest(layouts),
        "resources": digest(resources),
    }
    return {"project": project, "revision": digest(sections), "sections": sections}
