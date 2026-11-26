"""Bounded deterministic extractive summaries for explicitly referenced conversations."""

from __future__ import annotations

import json

from visml.storage import db, digest


def summary(project, thread_id):
    with db(project) as conn:
        conn.execute("BEGIN")
        thread = conn.execute(
            "SELECT * FROM vis_threads WHERE id=?", (thread_id,)
        ).fetchone()
        if thread is None:
            raise FileNotFoundError("Thread not found")
        last_seq = conn.execute(
            "SELECT COALESCE(MAX(seq),0) FROM vis_thread_events WHERE thread_id=?",
            (thread_id,),
        ).fetchone()[0]
        counts = dict(
            conn.execute(
                "SELECT type,COUNT(*) FROM vis_thread_events WHERE thread_id=? GROUP BY type",
                (thread_id,),
            )
        )
        rows = conn.execute(
            "SELECT seq,turn_id,type,payload FROM vis_thread_events WHERE thread_id=? AND type IN ('user.message','acp.agent_message_chunk') ORDER BY seq DESC LIMIT 1001",
            (thread_id,),
        ).fetchall()
    truncated = len(rows) > 1000
    rows = rows[:1000]
    questions, answers = [], {}
    answer_order = []
    for row in reversed(rows):
        payload = json.loads(row["payload"])
        if row["type"] == "user.message":
            text = str(payload.get("text", ""))
            questions.append(
                {
                    "seq": row["seq"],
                    "turn_id": row["turn_id"],
                    "text": text[:500],
                    "truncated": len(text) > 500,
                }
            )
        else:
            identity = row["turn_id"]
            if identity not in answers:
                answers[identity] = ""
                answer_order.append(identity)
            text = str(payload.get("content", {}).get("text", ""))
            if len(answers[identity]) < 8000:
                answers[identity] = (answers[identity] + text)[:8000]
    excerpts = []
    for identity in answer_order[-3:]:
        paragraphs = [
            part.strip() for part in answers[identity].split("\n\n") if part.strip()
        ]
        text = "\n\n".join(paragraphs[:2])[:1500]
        excerpts.append(
            {
                "turn_id": identity,
                "text": text,
                "truncated": text != answers[identity].strip(),
            }
        )
    result = {
        "thread_id": thread_id,
        "title": thread["title"],
        "last_seq": last_seq,
        "summary_kind": "deterministic_extractive_not_model_generated",
        "questions": questions[-5:],
        "answer_excerpts": excerpts,
        "event_counts": counts,
        "events_scanned": len(rows),
        "scan_truncated": truncated,
        "source_seq_range": [
            min((row["seq"] for row in rows), default=0),
            max((row["seq"] for row in rows), default=0),
        ],
        "limitations": "Only recent questions and leading answer paragraphs; tool outputs and older turns are not summarized",
    }
    return {**result, "hash": digest(result)}
