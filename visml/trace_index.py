"""Compact summaries for immutable Vis-ML episodes and Trackio's native traces."""

from __future__ import annotations

import math
from datetime import datetime

import orjson

from visml import read_guard, rollout_index
from visml.rollout_media import is_media_dict, normalize_media
from visml.storage import digest, dumps

COLUMNS = "id,run_id,step,split,sample_id,sampling_group,sample_index,reward,reward_components,status,num_turns,num_tokens,created_at,scores_json"


def _number(value):
    return type(value) in (int, float) and math.isfinite(value)


def _count(value, default):
    return value if type(value) is int and 0 <= value < 2**63 else default


def _mapping(value):
    return value if isinstance(value, dict) else {}


def native_summary(row):
    meta = _mapping(orjson.loads(row["metadata"]))
    tokens = meta.get("tokens")
    try:
        created = datetime.fromisoformat(row["timestamp"]).timestamp()
    except (ValueError, OverflowError, OSError):
        created = 0
    scores = {
        k: v
        for k, v in _mapping(meta.get("scores")).items()
        if _number(v) or isinstance(v, (str, bool))
    }
    for name in ("duration_ms", "latency_ms", "cost_usd"):
        if _number(meta.get(name)):
            scores.setdefault(name, meta[name])
    reward = meta.get("reward")
    status = meta.get("status")
    sample = meta.get("sample_id")
    return dict(
        id="trackio-" + digest(row["id"]),
        run_id=row["run_id"],
        step=row["step"],
        split=str(meta.get("split") or "train"),
        sample_id=str(sample if sample is not None else row["id"]),
        sampling_group=str(meta.get("sampling_group") or row["key"]),
        sample_index=_count(meta.get("sample_index"), row["trace_index"] or 0),
        reward=reward if _number(reward) else None,
        reward_components={
            k: v
            for k, v in _mapping(meta.get("reward_components")).items()
            if _number(v)
        },
        status=status
        if status in ("normal", "error", "timeout", "truncated")
        else "unknown",
        num_turns=_count(meta.get("num_turns"), row["turns"]),
        num_tokens=_count(
            meta.get("num_tokens"), len(tokens) if isinstance(tokens, list) else 0
        ),
        created_at=created,
        scores=scores,
    )


def _content(content):
    if isinstance(content, str):
        return content
    parts = []
    for part in content if isinstance(content, list) else [content]:
        if isinstance(part, dict) and is_media_dict(part):
            parts.append(dict(type="media", **normalize_media(part)))
        elif isinstance(part, dict) and isinstance(part.get("text"), str):
            parts.append(dict(type="text", text=part["text"]))
        elif part is not None:
            parts.append(
                dict(type="text", text=part if isinstance(part, str) else dumps(part))
            )
    return parts or ""


def native_detail(row):
    summary = native_summary(row)
    raw = orjson.loads(row["messages"])
    meta = _mapping(orjson.loads(row["metadata"]))
    messages = []
    events = []
    for turn, msg in enumerate(raw):
        msg = _mapping(msg)
        role = str(msg.get("role") or "unknown")
        content = _content(msg.get("content"))
        if role == "tool" and msg.get("tool_call_id"):
            events.append(
                dict(
                    turn=turn,
                    type="tool_result",
                    call_id=str(msg["tool_call_id"]),
                    content=content,
                )
            )
        else:
            messages.append(dict(turn=turn, role=role, content=content))
        for call in (
            msg.get("tool_calls") if isinstance(msg.get("tool_calls"), list) else []
        ):
            call = _mapping(call)
            fn = _mapping(call.get("function"))
            events.append(
                dict(
                    turn=turn,
                    type="tool_call",
                    call_id=str(call.get("id") or len(events)),
                    name=str(fn.get("name") or ""),
                    content=_content(fn.get("arguments")),
                )
            )
    tokens = meta.get("tokens")
    if not isinstance(tokens, list) or not all(isinstance(t, str) for t in tokens):
        tokens = []
    streams = {
        k: v
        for k, v in _mapping(meta.get("streams")).items()
        if isinstance(v, list) and len(v) == len(tokens) and all(map(_number, v))
    }
    return dict(
        summary,
        source="trackio",
        messages=messages,
        tool_events=events,
        tokens=tokens,
        streams=streams,
        native=dict(
            id=row["id"],
            key=row["key"],
            metadata=meta,
            messages=raw,
            spans=orjson.loads(row["spans"]) if "spans" in row.keys() else [],
        ),
    )


def _native_alias(src, native_id):
    # User-supplied episode IDs own their exact spelling, including the prefix.
    candidate = "trackio-" + digest(native_id)
    suffix = 0
    while src.execute("SELECT 1 FROM vis_episodes WHERE id=?", (candidate,)).fetchone():
        suffix += 1
        candidate = "trackio-" + digest(native_id) + "-" + str(suffix)
    return candidate


def populate(src, conn, reset):
    conn.execute("""CREATE TABLE IF NOT EXISTS vis_episodes(
        seq INTEGER PRIMARY KEY,id TEXT UNIQUE,run_id TEXT,step INTEGER,split TEXT,sample_id TEXT,
        sampling_group TEXT,sample_index INTEGER,reward REAL,reward_components TEXT,status TEXT,
        num_turns INTEGER,num_tokens INTEGER,created_at REAL,scores_json TEXT,native_id TEXT,source_id INTEGER)""")
    for name, cols in (
        ("step", "step DESC,id"),
        ("latest", "step DESC,seq DESC"),
        ("run", "run_id,step DESC,seq DESC"),
        ("sample", "sample_id,step"),
        ("reward", "reward,id"),
        ("cursor", "(native_id IS NOT NULL),source_id"),
    ):
        conn.execute(f"CREATE INDEX IF NOT EXISTS ep_{name} ON vis_episodes({cols})")
    conn.execute(
        "CREATE TABLE IF NOT EXISTS checkpoint(revision INTEGER,epoch INTEGER)"
    )
    names = {r[0] for r in src.execute("SELECT name FROM sqlite_master")}
    sources = [t for t in ("vis_episodes", "traces") if t in names]
    tracked = "vis_trace_clock" in names and all(
        f"vis_watch_{t}_{event}" in names
        for t in sources
        for event in ("insert", "update", "delete")
    )
    stamp = (
        tuple(
            src.execute(
                "SELECT revision,epoch FROM vis_trace_clock WHERE id=1"
            ).fetchone()
        )
        if tracked
        else (-1, -1)
    )
    old = conn.execute("SELECT revision,epoch FROM checkpoint").fetchone()
    if reset or not tracked or not old or old[1] != stamp[1] or old[0] > stamp[0]:
        conn.execute("DELETE FROM vis_episodes")
        conn.execute("DROP TABLE IF EXISTS conversation_text")
        rollout_index.invalidate_pages(conn)
    elif tuple(old) == stamp:
        return
    for table in sources:
        native = table == "traces"
        high = conn.execute(
            "SELECT max(source_id) FROM vis_episodes WHERE (native_id IS NOT NULL)=?",
            (native,),
        ).fetchone()[0]
        where = "" if high is None else " WHERE rowid>?"
        args = () if high is None else (high,)
        if native:
            rows = src.execute(
                "SELECT rowid AS source_id,id,run_id,step,timestamp,key,trace_index,metadata,json_array_length(messages) AS turns FROM traces"
                + where
                + " ORDER BY rowid",
                args,
            )
        else:
            rows = src.execute(
                "SELECT rowid AS source_id,"
                + COLUMNS.replace(
                    "scores_json", "json_extract(payload,'$.scores') AS scores_json"
                )
                + " FROM vis_episodes"
                + where
                + " ORDER BY rowid",
                args,
            )
        for row in rows:
            read_guard.check_cancelled()
            if native:
                data = native_summary(row)
                data["id"] = _native_alias(src, row["id"])
                data.update(
                    scores_json=dumps(data.pop("scores")),
                    reward_components=dumps(data["reward_components"]),
                )
                values = tuple(data[k] for k in COLUMNS.split(","))
            else:
                values = tuple(row)[1:]
                if row["id"].startswith("trackio-"):
                    collision = conn.execute(
                        "SELECT native_id FROM vis_episodes WHERE id=? AND native_id IS NOT NULL",
                        (row["id"],),
                    ).fetchone()
                    if collision:
                        conn.execute(
                            "UPDATE vis_episodes SET id=? WHERE id=?",
                            (_native_alias(src, collision[0]), row["id"]),
                        )
                        rollout_index.invalidate_pages(conn)
            conn.execute(
                f"INSERT INTO vis_episodes({COLUMNS},native_id,source_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (*values, row["id"] if native else None, row["source_id"]),
            )
    conn.execute("DELETE FROM checkpoint")
    conn.execute("INSERT INTO checkpoint VALUES(?,?)", stamp)


def populate_search(src, conn, reset):
    """Build conversation text only on demand. Never index Vis-ML token arrays."""
    populate(src, conn, reset)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS conversation_text(seq INTEGER PRIMARY KEY, body TEXT)"
    )
    after = conn.execute(
        "SELECT coalesce(max(seq),0) FROM conversation_text"
    ).fetchone()[0]
    for seq, source_id, native in conn.execute(
        "SELECT seq,source_id,native_id IS NOT NULL FROM vis_episodes WHERE seq>? ORDER BY seq",
        (after,),
    ):
        read_guard.check_cancelled()
        if native:
            # Trackio has already normalized messages, tools, metadata and spans.
            text = src.execute(
                "SELECT search_text FROM traces WHERE rowid=?", (source_id,)
            ).fetchone()[0]
        else:
            text = src.execute(
                "SELECT json_extract(payload,'$.messages','$.tool_events') FROM vis_episodes WHERE rowid=?",
                (source_id,),
            ).fetchone()[0]
        conn.execute("INSERT INTO conversation_text VALUES(?,?)", (seq, text.lower()))
