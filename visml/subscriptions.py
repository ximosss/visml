"""Content-addressed invalidation state, including external Markdown edits.

A digest is a state token, not a monotonic counter. Clients re-fetch projections when
it changes. No filesystem watcher or transient queue is required to recover after restart.
"""

import hashlib

from visml import ideas, notes, tracking
from visml.storage import db, digest


def _runs_digest(conn):
    """Hash all run-visible metadata and data revisions without scanning `metrics`."""
    hasher = hashlib.sha256()

    def feed(tag: str, rows) -> None:
        hasher.update(tag.encode())
        hasher.update(b"\x00")
        for row in rows:
            for value in row:
                if value is None:
                    hasher.update(b"\x01")
                else:
                    raw = str(value).encode("utf-8")
                    hasher.update(b"\x02")
                    hasher.update(str(len(raw)).encode("ascii"))
                    hasher.update(b":")
                    hasher.update(raw)
            hasher.update(b"\x03")

    feed(
        "rev",
        conn.execute("SELECT run_id,revision FROM vis_data_revisions ORDER BY run_id"),
    )
    feed(
        "cfg",
        conn.execute(
            "SELECT run_id,run_name,config,created_at FROM configs ORDER BY run_id"
        ),
    )
    state_rows = conn.execute(
        "SELECT run_id,status,exit_code,tags,summary,notes,provenance,source "
        "FROM vis_run_state ORDER BY run_id"
    ).fetchall()
    feed("state", state_rows)
    feed(
        "grp",
        conn.execute(
            "SELECT run_id,group_id FROM vis_group_runs ORDER BY run_id,group_id"
        ),
    )
    shared_ids = [row["run_id"] for row in state_rows if row["source"] == "sdk-shared"]
    if shared_ids:
        from visml.shared import describe

        shared_payload = [
            (rid, digest(describe(conn, rid, full=False))) for rid in shared_ids
        ]
        feed("shared", shared_payload)
    return hasher.hexdigest()


def state(project):
    info = tracking.project_info(project)
    with db(project) as conn:
        runs_hash = _runs_digest(conn)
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
        "runs": runs_hash,
        "groups": digest(tracking.groups(project)),
        "notes": digest(notes.list_notes(project)),
        "ideas": ideas.snapshot(project)["revision"],
        "episodes": digest(episode_state),
        "imports": digest(import_state),
        "layouts": digest(layouts),
        "resources": digest(resources),
    }
    return {"project": project, "revision": digest(sections), "sections": sections}
