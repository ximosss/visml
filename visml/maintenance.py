"""Durable project/Idea conversations; agent writes remain reviewed note proposals.

These are not fake metric pages. They share the existing turn/event/context transport,
while explicitly recording a workspace scope and a bounded, frozen input snapshot.
"""

from __future__ import annotations

import json
import time
from pathlib import Path

from visml import notes, research, tracking
from visml.storage import db, digest, dumps, uid


def ensure_schema(conn):
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_maintenance_sessions("
        "id TEXT PRIMARY KEY,thread_id TEXT NOT NULL UNIQUE,title TEXT NOT NULL,"
        "idea_path TEXT,status TEXT NOT NULL DEFAULT 'open',"
        "revision INTEGER NOT NULL DEFAULT 1,created_at REAL NOT NULL)"
    )


def get_session(project, identity):
    with db(project) as conn:
        ensure_schema(conn)
        row = conn.execute(
            "SELECT * FROM vis_maintenance_sessions WHERE id=?", (identity,)
        ).fetchone()
    if not row:
        raise FileNotFoundError("Maintenance session not found")
    return dict(row)


def sessions(project):
    with db(project) as conn:
        ensure_schema(conn)
        return [
            dict(row)
            for row in conn.execute(
                "SELECT * FROM vis_maintenance_sessions ORDER BY created_at DESC,id"
            )
        ]


def create_session(project, title="Research maintenance", idea_path=None):
    tracking.project_info(project)
    if not isinstance(title, str) or not title.strip() or len(title) > 500:
        raise ValueError("Session title must contain 1..500 characters")
    if idea_path is not None:
        note = notes.read_note(idea_path)
        fm = note["frontmatter"]
        if fm.get("project") != project or not fm.get("id"):
            raise ValueError("Maintenance Idea must belong to this project")
    identity, thread = uid("maintenance"), uid("thread")
    with db(project) as conn:
        ensure_schema(conn)
        conn.execute(
            "INSERT INTO vis_threads VALUES(?,?,?)", (thread, title, time.time())
        )
        conn.execute(
            "INSERT INTO vis_maintenance_sessions(id,thread_id,title,idea_path,created_at) VALUES(?,?,?,?,?)",
            (identity, thread, title, idea_path, time.time()),
        )
    return get_session(project, identity)


def update_session(project, identity, expected_revision, status):
    if status not in ("open", "closed"):
        raise ValueError("Invalid maintenance session status")
    with db(project) as conn:
        ensure_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT * FROM vis_maintenance_sessions WHERE id=?", (identity,)
        ).fetchone()
        if not row:
            raise FileNotFoundError("Maintenance session not found")
        if row["revision"] != expected_revision:
            raise notes.Conflict("Maintenance session changed")
        if conn.execute(
            "SELECT 1 FROM vis_turns WHERE thread_id=? AND status IN ('queued','starting','running','waiting_permission','cancelling')",
            (row["thread_id"],),
        ).fetchone():
            raise notes.Conflict("Stop the active turn before changing session status")
        conn.execute(
            "UPDATE vis_maintenance_sessions SET status=?,revision=revision+1 WHERE id=?",
            (status, identity),
        )
    return get_session(project, identity)


def compile_context(project, session_id, message, agent="codex", references=None):
    if (
        not isinstance(message, str)
        or not message.strip()
        or len(message.encode()) > 32000
    ):
        raise ValueError("Message must be nonempty and at most 32000 UTF-8 bytes")
    session = get_session(project, session_id)
    if session["status"] != "open":
        raise notes.Conflict("Maintenance session is closed")
    info = tracking.project_info(project)
    runs = tracking.runs(project)
    groups = tracking.groups(project)
    related = notes.list_notes(project)
    selected = notes.read_note(session["idea_path"]) if session["idea_path"] else None
    if selected and selected["frontmatter"].get("project") != project:
        raise notes.Conflict("Idea no longer belongs to this project")
    explicit = [
        research.resolve(address, max_points=100) for address in references or []
    ]
    identity = uid("context")
    blocks = [
        {
            "kind": "workspace",
            "content": {
                "project_id": project,
                "session_id": session_id,
                "thread_id": session["thread_id"],
                "snapshot_id": identity,
                "purpose": "Propose research progress, notes and experiment summaries. Do not run experiments or apply changes.",
            },
        },
        {"kind": "brief", "content": info},
        {
            "kind": "runs",
            "content": [
                {
                    key: run[key]
                    for key in (
                        "id",
                        "name",
                        "status",
                        "last_step",
                        "summary",
                        "groups",
                        "revision",
                    )
                }
                for run in runs
            ],
        },
        {"kind": "groups", "content": groups},
        {"kind": "notes", "content": related},
    ]
    if selected:
        blocks.append({"kind": "idea", "content": selected})
    if explicit:
        blocks.append({"kind": "references", "content": explicit})
    input_sections = {
        block["kind"]: digest(block["content"])
        for block in blocks
        if block["kind"] != "workspace"
    }
    with db(project) as conn:
        previous = conn.execute(
            "SELECT type,payload FROM vis_thread_events WHERE thread_id=? AND type IN ('user.message','acp.agent_message_chunk') ORDER BY seq DESC LIMIT 1000",
            (session["thread_id"],),
        ).fetchall()
    transcript = []
    previous_context = None
    for row in reversed(previous):
        payload = json.loads(row["payload"])
        if row["type"] == "user.message":
            previous_context = payload.get("snapshot_id")
        transcript.append(
            "User: " + payload["text"]
            if row["type"] == "user.message"
            else payload.get("content", {}).get("text", "")
        )
    history = "\n".join(transcript).encode()[-16000:].decode(errors="ignore")
    changes = {}
    if previous_context:
        before = research.snapshot(project, previous_context)["payload"].get(
            "input_sections", {}
        )
        changes = {
            key: {"before": before.get(key), "after": input_sections.get(key)}
            for key in before.keys() | input_sections.keys()
            if before.get(key) != input_sections.get(key)
        }
    if changes:
        blocks.append({"kind": "changes", "content": changes})
    bounded, overflow, total = research.budget_blocks(project, identity, blocks)
    skill = (Path(__file__).parent / "skill" / "SKILL.md").read_text()
    from visml.continuation import freeze_prompt

    frozen_prompt = freeze_prompt(
        project,
        session["thread_id"],
        agent,
        info.get("repo"),
        bounded,
        message,
        history,
        skill,
    )
    payload = {
        "scope": "maintenance",
        "page_id": session_id,
        "page_revision": session["revision"],
        "message": message,
        "agent": agent,
        "blocks": bounded,
        "overflow_blocks": overflow,
        "project": info,
        "references": explicit,
        "render_version": 2,
        "changes": changes,
        "input_sections": input_sections,
        "input_hash": digest(
            {"runs": runs, "groups": groups, "notes": related, "idea": selected}
        ),
        **frozen_prompt,
        "budget": {
            "max_block_bytes": 16000,
            "max_total_bytes": 48000,
            "actual_bytes": total,
            "prompt_bytes": len(frozen_prompt["prompt"].encode()),
        },
    }
    hash_ = digest(payload)
    with db(project) as conn:
        conn.execute(
            "INSERT INTO vis_context_snapshots VALUES(?,?,?,?,?)",
            (identity, session_id, hash_, dumps(payload), time.time()),
        )
    return {"id": identity, "hash": hash_, "payload": payload}
