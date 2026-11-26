"""Native, framework-independent episode records (PRD L1–L4 backend).

Public API: ensure_schema(conn), record_episode(project, run_id, **fields),
list_episodes(project, **filters), get_episode(project, episode_id, *, run_id=None),
compare_episodes(project, sample_id, **filters). All return JSON-compatible dicts.

Records are immutable. A caller-supplied episode_id is project-wide and belongs
to exactly one run; otherwise an ID is derived from (run, step, split, sample,
sampling_group, sample_index). Exact retries return the existing record; changed
payloads raise Conflict. No status or reward is inferred from conversation text.
Messages are ordered {turn, role, content} objects; tool_events are ordered
{turn, type, call_id, name?, content?} objects (type: tool_call/tool_result).
Text tokens and arbitrary named numeric streams are episode-wide, in token order.
No viewer, training-framework integration, or success judgement is provided.
"""

from __future__ import annotations

import json
import math
import sqlite3
import time

from visml.storage import db, digest, dumps

MAX_BYTES = 2_000_000
MAX_TOKENS = 100_000
MAX_STREAMS = 64
MAX_EVENTS = 10_000
MAX_PAGE_SIZE = 500
STATUSES = ("normal", "error", "timeout", "truncated")


class Conflict(ValueError):
    """An existing episode ID/identity has different content or ownership."""


def ensure_schema(conn: sqlite3.Connection):
    """Idempotent DDL; does not commit or alter Trackio/user_version/migrations."""
    conn.execute("""CREATE TABLE IF NOT EXISTS vis_episodes(
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL, step INTEGER NOT NULL,
        split TEXT NOT NULL, sample_id TEXT NOT NULL, sampling_group TEXT,
        sample_index INTEGER NOT NULL, identity TEXT NOT NULL UNIQUE,
        reward REAL, reward_components TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('normal','error','timeout','truncated')),
        num_turns INTEGER NOT NULL, num_tokens INTEGER NOT NULL,
        payload TEXT NOT NULL, created_at REAL NOT NULL)""")
    conn.execute("""CREATE INDEX IF NOT EXISTS vis_episodes_run_step
        ON vis_episodes(run_id,step,split)""")
    conn.execute("""CREATE INDEX IF NOT EXISTS vis_episodes_sample
        ON vis_episodes(sample_id,step,run_id)""")
    conn.execute("""CREATE INDEX IF NOT EXISTS vis_episodes_reward
        ON vis_episodes(reward,id)""")


def _text(value, name, *, maximum=512):
    if not isinstance(value, str) or not value or len(value.encode()) > maximum:
        raise ValueError(f"{name} must be nonempty text of at most {maximum} bytes")
    return value


def _integer(value, name):
    if type(value) is not int or not 0 <= value <= 2**63 - 1:
        raise ValueError(f"{name} must be a nonnegative SQLite integer")
    return value


def _number(value, name):
    if type(value) not in (int, float):
        raise ValueError(f"{name} must be a finite number (not bool or text)")
    try:
        result = float(value)
    except OverflowError:
        raise ValueError(f"{name} must be a finite number") from None
    if not math.isfinite(result):
        raise ValueError(f"{name} must be a finite number")
    return result


def _objects(value, name):
    if not isinstance(value, list) or len(value) > MAX_EVENTS:
        raise ValueError(f"{name} must be a list of at most {MAX_EVENTS} objects")
    if any(not isinstance(item, dict) for item in value):
        raise ValueError(f"{name} entries must be objects")
    return value


def _fields(item, required, optional, name):
    if not required <= item.keys() or item.keys() - required - optional:
        raise ValueError(f"Invalid {name} fields")


def _conversation(messages, tool_events):
    last = -1
    turns = set()
    for message in _objects(messages, "messages"):
        _fields(message, {"turn", "role", "content"}, set(), "message")
        turn = _integer(message["turn"], "message.turn")
        if turn < last:
            raise ValueError("messages must be ordered by turn")
        last = turn
        turns.add(turn)
        if message["role"] not in ("system", "user", "assistant", "tool"):
            raise ValueError("Invalid message role")
        if not isinstance(message["content"], str):
            raise ValueError("message.content must be text")
    calls = {}
    results = set()
    last = -1
    for event in _objects(tool_events, "tool_events"):
        _fields(event, {"turn", "type", "call_id"}, {"name", "content"}, "tool event")
        turn = _integer(event["turn"], "tool event.turn")
        if turn < last:
            raise ValueError("tool_events must be ordered by turn")
        last = turn
        turns.add(turn)
        call_id = _text(event["call_id"], "call_id")
        if "content" in event and not isinstance(event["content"], str):
            raise ValueError("tool event.content must be text")
        if "name" in event:
            _text(event["name"], "tool name")
        if event["type"] == "tool_call":
            if call_id in calls or "name" not in event:
                raise ValueError("Tool calls need a name and unique call_id")
            calls[call_id] = event.get("name")
        elif event["type"] == "tool_result":
            if call_id not in calls or call_id in results or "content" not in event:
                raise ValueError("Tool results need a preceding call and text content")
            if "name" in event and event["name"] != calls[call_id]:
                raise ValueError("Tool result name does not match call")
            results.add(call_id)
        else:
            raise ValueError("Invalid tool event type")
    return len(turns)


def record_episode(
    project,
    run_id,
    *,
    step,
    sample_id,
    episode_id=None,
    split="train",
    sampling_group=None,
    sample_index=0,
    reward=None,
    reward_components=None,
    status="normal",
    num_turns=None,
    num_tokens=None,
    messages=None,
    tool_events=None,
    tokens=None,
    streams=None,
):
    """Atomically persist one bounded immutable record; return its full detail.

    Null reward means unscored (e.g. SFT), never success. Counts may summarize
    omitted detail; when detail is supplied they must match it. Turn IDs are
    nonnegative, ordered, and shared between messages/events. Unfinished tool
    calls are allowed, but orphan/duplicate results are rejected.
    """
    _text(run_id, "run_id")
    _integer(step, "step")
    _text(sample_id, "sample_id")
    _text(split, "split", maximum=128)
    _integer(sample_index, "sample_index")
    if sampling_group is not None:
        _text(sampling_group, "sampling_group")
    if status not in STATUSES:
        raise ValueError(f"status must be one of {STATUSES}; success is not inferred")
    reward = None if reward is None else _number(reward, "reward")
    components = {} if reward_components is None else reward_components
    if not isinstance(components, dict) or len(components) > MAX_STREAMS:
        raise ValueError("reward_components must be a bounded mapping")
    components = {
        _text(k, "reward component"): _number(v, "reward component")
        for k, v in components.items()
    }
    has_conversation = messages is not None or tool_events is not None
    messages = [] if messages is None else messages
    tool_events = [] if tool_events is None else tool_events
    turns = _conversation(messages, tool_events)
    num_turns = turns if num_turns is None else _integer(num_turns, "num_turns")
    if has_conversation and num_turns != turns:
        raise ValueError("num_turns does not match distinct conversation turns")
    has_tokens = tokens is not None
    tokens = [] if tokens is None else tokens
    if not isinstance(tokens, list) or len(tokens) > MAX_TOKENS:
        raise ValueError(f"tokens must be a list of at most {MAX_TOKENS} strings")
    if any(not isinstance(token, str) for token in tokens):
        raise ValueError("tokens must contain text only")
    num_tokens = (
        len(tokens) if num_tokens is None else _integer(num_tokens, "num_tokens")
    )
    if has_tokens and num_tokens != len(tokens):
        raise ValueError("num_tokens does not match tokens")
    streams = {} if streams is None else streams
    if not isinstance(streams, dict) or len(streams) > MAX_STREAMS:
        raise ValueError("streams must be a bounded mapping")
    normalized_streams = {}
    for name, values in streams.items():
        _text(name, "stream name")
        if not has_tokens or not isinstance(values, list) or len(values) != len(tokens):
            raise ValueError("Every stream must have exactly one value per text token")
        normalized_streams[name] = [_number(v, f"stream {name}") for v in values]
    identity = digest([run_id, step, split, sample_id, sampling_group, sample_index])
    episode_id = (
        "ep-" + identity if episode_id is None else _text(episode_id, "episode_id")
    )
    payload = dict(
        id=episode_id,
        run_id=run_id,
        step=step,
        split=split,
        sample_id=sample_id,
        sampling_group=sampling_group,
        sample_index=sample_index,
        reward=reward,
        reward_components=components,
        status=status,
        num_turns=num_turns,
        num_tokens=num_tokens,
        messages=messages,
        tool_events=tool_events,
        tokens=tokens,
        streams=normalized_streams,
    )
    encoded = dumps(payload)
    if len(encoded.encode()) > MAX_BYTES:
        raise ValueError(f"Episode exceeds {MAX_BYTES} bytes")
    with db(project) as conn:
        # Serialize run-existence validation and insertion with other writers.
        # A migration may already have opened a write transaction.
        if not conn.in_transaction:
            conn.execute("BEGIN IMMEDIATE")
        ensure_schema(conn)
        tables = {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        if (
            "vis_object_redirects" in tables
            and conn.execute(
                "SELECT 1 FROM vis_object_redirects WHERE kind='episode' AND object_id=?",
                (episode_id,),
            ).fetchone()
        ):
            raise Conflict("Episode ID moved to another project and cannot be reused")
        if "vis_object_reservations" in tables:
            reserved = conn.execute(
                "SELECT owner_run_id FROM vis_object_reservations WHERE kind='episode' AND object_id=?",
                (episode_id,),
            ).fetchone()
            if reserved and (
                reserved[0] != run_id
                or not conn.execute(
                    "SELECT 1 FROM vis_episodes WHERE id=?", (episode_id,)
                ).fetchone()
            ):
                raise Conflict("Episode ID is reserved by historical move aliases")
        # Trackio runs can exist without metrics; configs records their identity.
        if not conn.execute(
            "SELECT 1 FROM configs WHERE run_id=? UNION ALL SELECT 1 FROM metrics WHERE run_id=? LIMIT 1",
            (run_id, run_id),
        ).fetchone():
            raise FileNotFoundError(f"Run not found: {run_id}")
        conn.execute(
            """INSERT INTO vis_episodes
            (id,run_id,step,split,sample_id,sampling_group,sample_index,identity,
             reward,reward_components,status,num_turns,num_tokens,payload,created_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING""",
            (
                episode_id,
                run_id,
                step,
                split,
                sample_id,
                sampling_group,
                sample_index,
                identity,
                reward,
                dumps(components),
                status,
                num_turns,
                num_tokens,
                encoded,
                time.time(),
            ),
        )
        row = conn.execute(
            "SELECT * FROM vis_episodes WHERE id=?", (episode_id,)
        ).fetchone()
        if row is None or row["payload"] != encoded:
            raise Conflict(
                "Episode ID or sampling identity already has different content/ownership"
            )
        return _detail(row)


def _detail(row):
    return {**json.loads(row["payload"]), "created_at": row["created_at"]}


def get_episode(project, episode_id, *, run_id=None):
    """Return full detail, optionally requiring the owning run; missing -> FileNotFoundError."""
    _text(episode_id, "episode_id")
    if run_id is not None:
        _text(run_id, "run_id")
    with db(project) as conn:
        ensure_schema(conn)
        row = conn.execute(
            "SELECT * FROM vis_episodes WHERE id=?", (episode_id,)
        ).fetchone()
        if row is None or (run_id is not None and row["run_id"] != run_id):
            raise FileNotFoundError(f"Episode not found: {episode_id}")
        return _detail(row)


def list_episodes(
    project,
    *,
    run_id=None,
    run_ids=None,
    step=None,
    step_min=None,
    step_max=None,
    sample_id=None,
    split=None,
    sampling_group=None,
    status=None,
    reward_min=None,
    reward_max=None,
    sort_by="step",
    descending=False,
    limit=100,
    offset=0,
):
    """Return {items: summaries, total, limit, offset}; deterministic ID tie-break.

    reward bounds exclude unscored episodes; reward sorting places nulls last in
    both directions. sort_by: step/reward/created_at/num_turns/num_tokens.
    Offset pagination is deterministic for an unchanged dataset, not a snapshot.
    """
    if sort_by not in ("step", "reward", "created_at", "num_turns", "num_tokens"):
        raise ValueError("Invalid episode sort key")
    if type(descending) is not bool:
        raise ValueError("descending must be bool")
    _integer(limit, "limit")
    _integer(offset, "offset")
    if not 1 <= limit <= MAX_PAGE_SIZE:
        raise ValueError(f"limit must be 1..{MAX_PAGE_SIZE}")
    clauses, args = [], []
    if run_ids is not None:
        if not isinstance(run_ids, list) or not 1 <= len(run_ids) <= 100:
            raise ValueError("run_ids must contain 1..100 run IDs")
        for rid in run_ids:
            _text(rid, "run_id")
        clauses.append("run_id IN (" + ",".join("?" for _ in run_ids) + ")")
        args.extend(run_ids)
    for key, value in dict(
        run_id=run_id,
        sample_id=sample_id,
        split=split,
        sampling_group=sampling_group,
        status=status,
    ).items():
        if value is not None:
            _text(value, key)
            if key == "status" and value not in STATUSES:
                raise ValueError("Invalid episode status")
            clauses.append(f"{key}=?")
            args.append(value)
    for key, op, value in [
        ("step", "=", step),
        ("step", ">=", step_min),
        ("step", "<=", step_max),
        ("reward", ">=", reward_min),
        ("reward", "<=", reward_max),
    ]:
        if value is not None:
            clauses.append(f"{key}{op}?")
            args.append(_integer(value, key) if key == "step" else _number(value, key))
    if step_min is not None and step_max is not None and step_min > step_max:
        raise ValueError("step_min exceeds step_max")
    if reward_min is not None and reward_max is not None and reward_min > reward_max:
        raise ValueError("reward_min exceeds reward_max")
    where = " WHERE " + " AND ".join(clauses) if clauses else ""
    order = f"{sort_by} {'DESC' if descending else 'ASC'},id ASC"
    if sort_by == "reward":
        order = "reward IS NULL ASC," + order
    with db(project) as conn:
        ensure_schema(conn)
        # Keep total and page in one read snapshot when concurrent writers append.
        conn.execute("SAVEPOINT vis_episode_query")
        try:
            total = conn.execute(
                "SELECT COUNT(*) FROM vis_episodes" + where, args
            ).fetchone()[0]
            rows = conn.execute(
                "SELECT id,run_id,step,split,sample_id,sampling_group,sample_index,"
                "reward,reward_components,status,num_turns,num_tokens,created_at FROM vis_episodes"
                + where
                + " ORDER BY "
                + order
                + " LIMIT ? OFFSET ?",
                [*args, limit, offset],
            ).fetchall()
        finally:
            conn.execute("RELEASE vis_episode_query")
        # Do not fetch/decode large conversation/token payloads for summary pages.
        items = [
            {**dict(row), "reward_components": json.loads(row["reward_components"])}
            for row in rows
        ]
        return dict(items=items, total=total, limit=limit, offset=offset)


def compare_episodes(
    project,
    sample_id,
    *,
    run_ids=None,
    step_min=None,
    step_max=None,
    split=None,
    limit=100,
    offset=0,
):
    """Same-question summaries across runs/steps, ordered by step then stable ID.

    Multiple samples remain separate (no averaging, best-of selection, or implied
    success). Use get_episode on returned IDs for messages/token details.
    """
    _text(sample_id, "sample_id")
    return list_episodes(
        project,
        sample_id=sample_id,
        run_ids=run_ids,
        step_min=step_min,
        step_max=step_max,
        split=split,
        sort_by="step",
        limit=limit,
        offset=offset,
    )
