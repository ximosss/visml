"""Freeze both possible transport texts before attempting native ACP recovery.

CLI-owned native memory is opaque (like its internal system prompt). A v3 preview
explicitly discloses that boundary and contains the exact native and fallback
texts/hashes; transport chooses one, never synthesizes a new prompt after preview.
"""

from __future__ import annotations

import hashlib
from pathlib import Path

from visml.storage import db


def freeze_prompt(project, thread_id, agent, repo, blocks, message, history, skill):
    from visml.research import render_prompt

    fallback = render_prompt(blocks, message, history, skill)
    result = {
        "render_version": 2,
        "prompt": fallback,
        "prompt_hash": hashlib.sha256(fallback.encode()).hexdigest(),
    }
    if not repo:
        return result
    cwd = str(Path(repo).expanduser().resolve())
    with db(project) as conn:
        if not conn.execute(
            "SELECT 1 FROM sqlite_master WHERE name='vis_agent_sessions'"
        ).fetchone():
            return result
        row = conn.execute(
            "SELECT s.* FROM vis_agent_sessions s JOIN vis_turns t ON t.id=s.turn_id "
            "WHERE s.thread_id=? AND s.profile=? AND s.cwd=? AND s.load_supported=1 AND t.status='completed'",
            (thread_id, agent, cwd),
        ).fetchone()
    if row is None:
        return result
    candidate = {
        key: row[key]
        for key in (
            "thread_id",
            "profile",
            "cwd",
            "source",
            "session_id",
            "turn_id",
            "load_supported",
        )
    }
    native = render_prompt(
        blocks,
        message,
        "Native continuation: prior CLI session memory is opaque and is not repeated in this outgoing text. "
        "If native load fails, the separately frozen fallback contains a bounded transcript excerpt, not a model summary.",
        skill,
    )
    native_hash = hashlib.sha256(native.encode()).hexdigest()
    return {
        "render_version": 3,
        "prompt": native,
        "prompt_hash": native_hash,
        "continuation_plan": {
            "candidate": candidate,
            "native": {"prompt": native, "prompt_hash": native_hash},
            "fallback": {"prompt": fallback, "prompt_hash": result["prompt_hash"]},
            "memory_boundary": "Native CLI memory is opaque; both possible Vis-ML transport texts are frozen below",
        },
    }
