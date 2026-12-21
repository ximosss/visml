"""Native, framework-independent episode records.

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

import base64
import fcntl
import json
import math
import os
import sqlite3
import stat
import sys
import tempfile
import time
import uuid
import zlib
from array import array
from collections.abc import Iterable
from pathlib import Path
from typing import Any

import orjson

from visml import read_guard, rollout_index, trace_index
from visml.import_codec import open_local, unique_object
from visml.projections import ensure_rollout_trackers
from visml.rollout_media import decode_episode_blob, encode_episode_blob
from visml.storage import StaleWrite, data_root, db, digest, dumps

MAX_BYTES = 16_000_000
MAX_BATCH_BYTES = 64 * 1024 * 1024
MAX_BATCH_EPISODES = 256
DEFAULT_IMPORT_BUFFER_BYTES = 16 * 1024 * 1024
DEFAULT_IMPORT_BUFFER_EPISODES = MAX_BATCH_EPISODES
MAX_TOKENS = 131_072
MAX_STREAMS = 64
MAX_EVENTS = 10_000
MAX_CONTENT_PARTS = 64
MAX_PAGE_SIZE = 500
_STREAM_PACK_MIN_TOKENS = 256
STATUSES = ("normal", "error", "timeout", "truncated")
MEDIA_KINDS = ("image", "audio", "video")


def _pack_streams(streams: dict[str, list[float]]) -> dict[str, str]:
    """Deterministically pack numeric token streams as lossless zlib-compressed float64."""
    packed: dict[str, str] = {}
    for name in sorted(streams):
        arr = array("d", streams[name])
        if sys.byteorder != "little":
            arr.byteswap()
        packed[name] = base64.b64encode(zlib.compress(arr.tobytes(), 1)).decode("ascii")
    return packed


def _unpack_streams(packed: dict[str, str]) -> dict[str, list[float]]:
    out: dict[str, list[float]] = {}
    for name, encoded_val in packed.items():
        raw = zlib.decompress(base64.b64decode(encoded_val))
        arr = array("d")
        arr.frombytes(raw)
        if sys.byteorder != "little":
            arr.byteswap()
        out[name] = arr.tolist()
    return out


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
    conn.execute("""CREATE INDEX IF NOT EXISTS idx_vis_episodes_run_id_cursor
        ON vis_episodes(run_id)""")
    conn.execute("""CREATE INDEX IF NOT EXISTS vis_episodes_sample
        ON vis_episodes(sample_id,step,run_id)""")
    conn.execute("""CREATE INDEX IF NOT EXISTS vis_episodes_reward
        ON vis_episodes(reward,id)""")
    conn.execute("""CREATE TABLE IF NOT EXISTS vis_episode_payloads(
        episode_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        payload BLOB NOT NULL
    ) WITHOUT ROWID""")
    conn.execute("""CREATE INDEX IF NOT EXISTS vis_episode_payloads_run
        ON vis_episode_payloads(run_id)""")
    conn.execute("""CREATE TRIGGER IF NOT EXISTS vis_episodes_payload_delete
        AFTER DELETE ON vis_episodes BEGIN
            DELETE FROM vis_episode_payloads WHERE episode_id = OLD.id;
        END""")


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


def _validate_media_part(part):
    _fields(
        part,
        {"type", "kind"},
        {"path", "resource_id", "mime", "caption", "meta"},
        "media part",
    )
    if part["kind"] not in MEDIA_KINDS:
        raise ValueError(f"media kind must be one of {MEDIA_KINDS}")
    if "path" not in part and "resource_id" not in part:
        raise ValueError("media part requires path or resource_id")
    if "path" in part and part["path"] is not None:
        raw_path = _text(part["path"], "media.path", maximum=2048)
        if (
            "\\" in raw_path
            or "\x00" in raw_path
            or any(seg in ("", ".", "..") for seg in raw_path.split("/"))
        ):
            raise ValueError("Unsafe media.path")
    if "resource_id" in part and part["resource_id"] is not None:
        _text(part["resource_id"], "media.resource_id")
    if "mime" in part and part["mime"] is not None:
        _text(part["mime"], "media.mime", maximum=128)
    if "caption" in part and part["caption"] is not None:
        if not isinstance(part["caption"], str) or len(part["caption"].encode()) > 4096:
            raise ValueError("media.caption must be bounded text")
    if "meta" in part and part["meta"] is not None:
        meta = part["meta"]
        if not isinstance(meta, dict) or len(meta) > 32:
            raise ValueError("media.meta must be a bounded mapping")
        for k, v in meta.items():
            _text(k, "media.meta key", maximum=128)
            if v is not None and not isinstance(v, (bool, str)):
                _number(v, f"media.meta.{k}")


def _validate_content(content, name):
    if isinstance(content, str):
        return
    if not isinstance(content, list) or not 1 <= len(content) <= MAX_CONTENT_PARTS:
        raise ValueError(f"{name} must be text or 1..{MAX_CONTENT_PARTS} content parts")
    for part in content:
        if not isinstance(part, dict):
            raise ValueError(f"{name} parts must be objects")
        part_type = part.get("type")
        if part_type == "text":
            _fields(part, {"type", "text"}, set(), "text part")
            if not isinstance(part["text"], str):
                raise ValueError("text part.text must be text")
        elif part_type == "media":
            _validate_media_part(part)
        else:
            raise ValueError("Content part type must be text or media")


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
        _validate_content(message["content"], "message.content")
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
        if "content" in event:
            _validate_content(event["content"], "tool event.content")
        if "name" in event:
            _text(event["name"], "tool name")
        if event["type"] == "tool_call":
            if call_id in calls or "name" not in event:
                raise ValueError("Tool calls need a name and unique call_id")
            calls[call_id] = event.get("name")
        elif event["type"] == "tool_result":
            if call_id not in calls or call_id in results or "content" not in event:
                raise ValueError("Tool results need a preceding call and content")
            if "name" in event and event["name"] != calls[call_id]:
                raise ValueError("Tool result name does not match call")
            results.add(call_id)
        else:
            raise ValueError("Invalid tool event type")
    return len(turns)


def _normalize_scores(scores) -> dict[str, float | bool | str] | None:
    if scores is None:
        return None
    if not isinstance(scores, dict) or len(scores) > MAX_STREAMS:
        raise ValueError("scores must be a bounded mapping")
    normalized: dict[str, float | bool | str] = {}
    for k, v in scores.items():
        key = _text(k, "score key")
        if isinstance(v, bool):
            normalized[key] = v
        elif isinstance(v, str):
            if len(v.encode()) > 512:
                raise ValueError(f"score {key} string exceeds 512 bytes")
            normalized[key] = v
        else:
            normalized[key] = _number(v, f"score {key}")
    return normalized


def _prepare_episode(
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
    scores=None,
    status="normal",
    num_turns=None,
    num_tokens=None,
    messages=None,
    tool_events=None,
    tokens=None,
    streams=None,
):
    """Validate and encode one immutable episode before taking the writer lock.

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
    normalized_scores = _normalize_scores(scores)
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
    if normalized_scores is not None:
        payload["scores"] = normalized_scores
    if normalized_streams and len(tokens) >= _STREAM_PACK_MIN_TOKENS:
        storage_payload = dict(
            payload, streams={}, _packed_streams=_pack_streams(normalized_streams)
        )
        encoded = dumps(storage_payload)
    else:
        encoded = dumps(payload)
    if len(encoded.encode()) > MAX_BYTES:
        raise ValueError(f"Episode exceeds {MAX_BYTES} bytes")
    return payload, encoded, identity


def record_episode(project, run_id, **fields):
    return record_episodes(project, run_id, [fields])[0]


def record_episodes(project, run_id, records, *, writer_token=None):
    """Commit a producer microbatch as one transaction, including idempotent retries."""
    return commit_episodes(
        project, run_id, prepare_episodes(run_id, records), writer_token=writer_token
    )


def record_episodes_iter(
    project: str,
    run_id: str,
    records: Iterable[dict[str, Any]],
    *,
    batch_size: int = MAX_BATCH_EPISODES,
    writer_token: str | None = None,
) -> dict[str, int]:
    """Stream an arbitrary-length episode iterable in bounded-memory microbatches."""
    if type(batch_size) is not int or not 1 <= batch_size <= MAX_BATCH_EPISODES:
        raise ValueError(f"batch_size must be an integer in 1..{MAX_BATCH_EPISODES}")
    _text(run_id, "run_id")
    pending: list[tuple[dict, str, str]] = []
    pending_bytes = 0
    processed = 0
    batches = 0

    def flush() -> None:
        nonlocal pending, pending_bytes, processed, batches
        if not pending:
            return
        commit_episodes(project, run_id, pending, writer_token=writer_token)
        processed += len(pending)
        batches += 1
        pending = []
        pending_bytes = 0

    for record in records:
        if not isinstance(record, dict):
            raise ValueError("Episode record must be a mapping")
        entry = _prepare_episode(run_id, **record)
        entry_bytes = len(entry[1].encode())
        for field in ("messages", "tool_events", "tokens", "streams", "scores"):
            entry[0].pop(field, None)
        if pending and (
            len(pending) >= batch_size or pending_bytes + entry_bytes > MAX_BATCH_BYTES
        ):
            flush()
        pending.append(entry)
        pending_bytes += entry_bytes
        if len(pending) >= batch_size or pending_bytes >= MAX_BATCH_BYTES:
            flush()

    flush()
    return {"processed": processed, "batches": batches}


def _reject_nonfinite_json(token: str) -> Any:
    raise ValueError(f"Out of range float values are not JSON compliant: {token}")


def _parse_finite_json_float(text: str) -> float:
    val = float(text)
    if not math.isfinite(val):
        raise ValueError("Out of range float values are not JSON compliant")
    return val


def import_episodes_jsonl(
    project: str,
    path: str | Path,
    *,
    run_id: str | None = None,
    batch_size: int = MAX_BATCH_EPISODES,
    max_line_bytes: int = MAX_BYTES,
    max_buffered_episodes: int = DEFAULT_IMPORT_BUFFER_EPISODES,
    max_buffered_bytes: int = DEFAULT_IMPORT_BUFFER_BYTES,
) -> dict[str, int]:
    """Stream-import a local JSONL file of episodes with bounded memory and lock windows."""
    if type(batch_size) is not int or not 1 <= batch_size <= MAX_BATCH_EPISODES:
        raise ValueError(f"batch_size must be an integer in 1..{MAX_BATCH_EPISODES}")
    if type(max_line_bytes) is not int or max_line_bytes < 1024:
        raise ValueError("max_line_bytes must be an integer >= 1024")
    if type(max_buffered_episodes) is not int or max_buffered_episodes < 1:
        raise ValueError("max_buffered_episodes must be an integer >= 1")
    if type(max_buffered_bytes) is not int or max_buffered_bytes < 1:
        raise ValueError("max_buffered_bytes must be an integer >= 1")
    if run_id is not None:
        _text(run_id, "run_id")

    resolved = Path(path).resolve()
    pending_by_run: dict[str, list[tuple[dict, str, str]]] = {}
    bytes_by_run: dict[str, int] = {}
    # Exact distinct-run counter: O(1) when --run is fixed; otherwise stores only short
    # distinct run_id strings (bounded by project run cardinality, negligible vs payloads).
    seen_runs: set[str] = set()
    saw_fixed_run = False
    total_pending_episodes = 0
    total_pending_bytes = 0
    processed = 0
    batches = 0

    def flush_run(target_run: str) -> None:
        nonlocal processed, batches, total_pending_episodes, total_pending_bytes
        buf = pending_by_run.pop(target_run, None)
        buf_bytes = bytes_by_run.pop(target_run, 0)
        if not buf:
            return
        commit_episodes(project, target_run, buf, writer_token=None)
        processed += len(buf)
        batches += 1
        total_pending_episodes -= len(buf)
        total_pending_bytes -= buf_bytes

    def evict_for_budget(incoming_bytes: int) -> None:
        while pending_by_run and (
            total_pending_episodes + 1 > max_buffered_episodes
            or total_pending_bytes + incoming_bytes > max_buffered_bytes
        ):
            if total_pending_bytes + incoming_bytes > max_buffered_bytes:
                victim = max(
                    pending_by_run,
                    key=lambda r: (bytes_by_run[r], len(pending_by_run[r]), r),
                )
            else:
                victim = max(
                    pending_by_run,
                    key=lambda r: (len(pending_by_run[r]), bytes_by_run[r], r),
                )
            flush_run(victim)

    with open_local(resolved) as handle:
        line_no = 0
        while True:
            raw = handle.readline(max_line_bytes + 1)
            if not raw:
                break
            line_no += 1
            if len(raw) > max_line_bytes:
                raise ValueError(f"JSONL line {line_no} exceeds max_line_bytes")
            stripped = raw.strip()
            if not stripped:
                continue
            item = json.loads(
                stripped.decode("utf-8"),
                object_pairs_hook=unique_object,
                parse_constant=_reject_nonfinite_json,
                parse_float=_parse_finite_json_float,
            )
            if not isinstance(item, dict):
                raise ValueError(f"JSONL line {line_no} must be a JSON object")
            record = dict(item)
            line_run = record.pop("run_id", None)
            if run_id is not None:
                if line_run is not None and line_run != run_id:
                    raise ValueError(
                        f"JSONL line {line_no} run_id {line_run!r} does not match --run {run_id!r}"
                    )
                target_run = run_id
            else:
                if not isinstance(line_run, str) or not line_run:
                    raise ValueError(
                        f"JSONL line {line_no} requires run_id when --run is omitted"
                    )
                target_run = _text(line_run, "run_id")
            if "id" in record and "episode_id" not in record:
                record["episode_id"] = record.pop("id")
            entry = _prepare_episode(target_run, **record)
            entry_bytes = len(entry[1].encode())
            for field in ("messages", "tool_events", "tokens", "streams", "scores"):
                entry[0].pop(field, None)

            cur_buf = pending_by_run.get(target_run)
            cur_bytes = bytes_by_run.get(target_run, 0)
            if cur_buf and (
                len(cur_buf) >= batch_size or cur_bytes + entry_bytes > MAX_BATCH_BYTES
            ):
                flush_run(target_run)

            evict_for_budget(entry_bytes)

            cur_buf = pending_by_run.setdefault(target_run, [])
            cur_buf.append(entry)
            bytes_by_run[target_run] = bytes_by_run.get(target_run, 0) + entry_bytes
            total_pending_episodes += 1
            total_pending_bytes += entry_bytes
            if run_id is not None:
                saw_fixed_run = True
            else:
                seen_runs.add(target_run)

            if (
                len(cur_buf) >= batch_size
                or bytes_by_run[target_run] >= MAX_BATCH_BYTES
            ):
                flush_run(target_run)
            elif (
                total_pending_episodes >= max_buffered_episodes
                or total_pending_bytes >= max_buffered_bytes
            ):
                if total_pending_bytes >= max_buffered_bytes:
                    victim = max(
                        pending_by_run,
                        key=lambda r: (bytes_by_run[r], len(pending_by_run[r]), r),
                    )
                else:
                    victim = max(
                        pending_by_run,
                        key=lambda r: (len(pending_by_run[r]), bytes_by_run[r], r),
                    )
                flush_run(victim)

    for target_run in sorted(pending_by_run):
        flush_run(target_run)

    run_count = (1 if saw_fixed_run else 0) if run_id is not None else len(seen_runs)
    return {"processed": processed, "runs": run_count, "batches": batches}


def prepare_episodes(run_id, records, *, summaries_only=False):
    """Freeze validated data before enqueueing or acquiring a database lock."""
    prepared: list[tuple[dict, str, str]] = []
    size = 0
    for record in records:
        if len(prepared) >= MAX_BATCH_EPISODES:
            raise ValueError(f"At most {MAX_BATCH_EPISODES} episodes per batch")
        entry = _prepare_episode(run_id, **record)
        size += len(entry[1].encode())
        if size > MAX_BATCH_BYTES:
            raise ValueError(
                f"Episode batch exceeds {MAX_BATCH_BYTES // (1024 * 1024)} MiB"
            )
        if summaries_only:
            # The queued write needs only the serialized detail and scalar SQL bindings.
            for field in ("messages", "tool_events", "tokens", "streams", "scores"):
                entry[0].pop(field, None)
        prepared.append(entry)
    return prepared


def commit_episodes(project, run_id, prepared, *, writer_token):
    from visml.storage import validate_writer

    if not prepared:
        return []
    with db(project) as conn:
        # Serialize run-existence validation and insertion with other writers.
        # A migration may already have opened a write transaction.
        if not conn.in_transaction:
            conn.execute("BEGIN IMMEDIATE")
        ensure_schema(conn)
        ensure_rollout_trackers(conn)
        tables = {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        if writer_token is not None:
            validate_writer(conn, run_id, writer_token)
        # Trackio runs can exist without metrics; configs records their identity.
        if not conn.execute(
            "SELECT 1 FROM configs WHERE run_id=? UNION ALL SELECT 1 FROM metrics WHERE run_id=? LIMIT 1",
            (run_id, run_id),
        ).fetchone():
            raise FileNotFoundError(f"Run not found: {run_id}")
        return [_insert_episode(conn, tables, run_id, *entry) for entry in prepared]


def _header_payload_json(payload: dict, encoded: str) -> str:
    """Build a compact hot-header JSON for `vis_episodes.payload` (no overflow pages)."""
    scores = payload.get("scores")
    if scores is None and '"scores"' in encoded:
        try:
            scores = orjson.loads(encoded).get("scores")
        except ValueError:
            scores = None
    if scores is not None:
        return dumps({"_ext": 1, "scores": scores})
    return '{"_ext":1}'


def _load_stored_payload(
    conn: sqlite3.Connection, episode_id: str, inline_payload: str
) -> str:
    """Resolve full episode payload from cold `vis_episode_payloads`, falling back to inline."""
    if '"_ext":1' in inline_payload:
        blob_row = conn.execute(
            "SELECT payload FROM vis_episode_payloads WHERE episode_id=?",
            (episode_id,),
        ).fetchone()
        if blob_row is not None and blob_row[0] is not None:
            return decode_episode_blob(blob_row[0], root=data_root())
    return inline_payload


def _insert_episode(conn, tables, run_id, payload, encoded, identity):
    episode_id = payload["id"]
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
    created_at = time.time()
    header_json = _header_payload_json(payload, encoded)
    result = conn.execute(
        """INSERT INTO vis_episodes
            (id,run_id,step,split,sample_id,sampling_group,sample_index,identity,
             reward,reward_components,status,num_turns,num_tokens,payload,created_at)
            VALUES(:id,:run_id,:step,:split,:sample_id,:sampling_group,:sample_index,:identity,
              :reward,:components,:status,:num_turns,:num_tokens,:encoded,:created_at)
            ON CONFLICT DO NOTHING""",
        dict(
            payload,
            identity=identity,
            components=dumps(payload["reward_components"]),
            encoded=header_json,
            created_at=created_at,
        ),
    )
    if result.rowcount:
        conn.execute(
            "INSERT OR REPLACE INTO vis_episode_payloads(episode_id, run_id, payload) "
            "VALUES(?,?,?)",
            (episode_id, run_id, encode_episode_blob(encoded, root=data_root())),
        )
        return dict(payload, created_at=created_at)
    existing = conn.execute(
        "SELECT payload,created_at FROM vis_episodes WHERE id=?", (episode_id,)
    ).fetchone()
    if existing is None:
        raise Conflict(
            "Episode ID or sampling identity already has different content/ownership"
        )
    stored = _load_stored_payload(conn, episode_id, existing["payload"])
    if stored != encoded:
        if (
            "_packed_streams" not in stored and "_packed_streams" not in encoded
        ) or dumps(_decode_payload(stored)) != dumps(_decode_payload(encoded)):
            raise Conflict(
                "Episode ID or sampling identity already has different content/ownership"
            )
    return dict(payload, created_at=existing["created_at"])


def _decode_payload(raw: str) -> dict:
    data = orjson.loads(raw)
    packed = data.pop("_packed_streams", None)
    if isinstance(packed, dict):
        data["streams"] = _unpack_streams(packed)
    return data


def episode_spool_dir(data_dir: Path | None = None) -> Path:
    """Return the local durable spool directory for unconfirmed async episode batches."""
    root = data_root() if data_dir is None else Path(data_dir)
    return root / "inbox" / "episodes"


def write_episode_spool(
    project: str,
    run_id: str,
    prepared: list[tuple[dict, str, str]],
    *,
    writer_token: str = "",
    data_dir: Path | None = None,
    fsync: bool = False,
) -> Path:
    """Atomically spool a validated microbatch to local disk before background SQLite commit."""
    spool_dir = episode_spool_dir(data_dir)
    spool_dir.mkdir(parents=True, exist_ok=True)
    envelope = {
        "format": 1,
        "project": project,
        "run_id": run_id,
        "writer_token": writer_token,
        "entries": [
            [payload, encoded, identity] for payload, encoded, identity in prepared
        ],
    }
    raw = zlib.compress(orjson.dumps(envelope), 1)
    target = (
        spool_dir / f"{time.time_ns():020d}-{os.getpid()}-{uuid.uuid4().hex}.epbatch"
    )
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", suffix=".epbatch", dir=spool_dir)
    try:
        with os.fdopen(fd, "wb") as handle:
            fd = -1
            handle.write(raw)
            handle.flush()
            if fsync:
                os.fsync(handle.fileno())
        os.replace(tmp_name, target)
    except BaseException:
        if fd >= 0:
            os.close(fd)
        Path(tmp_name).unlink(missing_ok=True)
        raise
    return target


def remove_episode_spool(path: Path | None) -> None:
    if path is None:
        return
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def quarantine_episode_spool(path: Path | None) -> None:
    if path is None or not path.exists():
        return
    qdir = path.parent / "quarantine"
    try:
        qdir.mkdir(parents=True, exist_ok=True)
        os.replace(path, qdir / path.name)
    except OSError:
        pass


def replay_episode_spool(data_dir: Path | None = None) -> dict[str, int]:
    """Idempotently replay spooled episode microbatches into SQLite; quarantine invalid ones."""
    spool_dir = episode_spool_dir(data_dir)
    stats = {"replayed_batches": 0, "replayed_episodes": 0, "quarantined": 0}
    if not spool_dir.is_dir() or spool_dir.is_symlink():
        return stats
    try:
        dir_fd = os.open(spool_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        return stats
    try:
        names = sorted(
            name
            for name in os.listdir(spool_dir)
            if name.endswith(".epbatch") and not name.startswith(".")
        )
        for name in names:
            path = spool_dir / name
            try:
                fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dir_fd)
            except OSError:
                continue
            try:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode):
                    continue
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    continue
                with os.fdopen(fd, "rb") as handle:
                    fd = -1
                    raw = handle.read(MAX_BATCH_BYTES + 1)
                    if len(raw) > MAX_BATCH_BYTES:
                        quarantine_episode_spool(path)
                        stats["quarantined"] += 1
                        continue
                    envelope = orjson.loads(zlib.decompress(raw))
                    if not isinstance(envelope, dict) or envelope.get("format") != 1:
                        raise ValueError("Unsupported episode spool format")
                    project = envelope["project"]
                    run_id = envelope["run_id"]
                    writer_token = envelope.get("writer_token", "")
                    entries = envelope["entries"]
                    if not isinstance(entries, list):
                        raise ValueError("Invalid episode spool entries")
                    prepared = [
                        (dict(item[0]), str(item[1]), str(item[2])) for item in entries
                    ]
                    committed = commit_episodes(
                        project, run_id, prepared, writer_token=writer_token
                    )
                    remove_episode_spool(path)
                    stats["replayed_batches"] += 1
                    stats["replayed_episodes"] += len(committed)
            except (
                Conflict,
                StaleWrite,
                FileNotFoundError,
                ValueError,
                KeyError,
                TypeError,
                zlib.error,
            ):
                quarantine_episode_spool(path)
                stats["quarantined"] += 1
            except (sqlite3.OperationalError, OSError):
                # Transient DB lock or I/O error: keep spool file intact for the next retry.
                continue
            finally:
                if fd >= 0:
                    os.close(fd)
    finally:
        os.close(dir_fd)
    return stats


def get_episode(project, episode_id, *, run_id=None):
    """Return full detail, optionally requiring the owning run; missing -> FileNotFoundError."""
    _text(episode_id, "episode_id")
    if run_id is not None:
        _text(run_id, "run_id")
    with db(project, readonly=True) as conn:
        if not conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_episodes'"
        ).fetchone():
            raise FileNotFoundError(f"Episode not found: {episode_id}")
        row = conn.execute(
            "SELECT * FROM vis_episodes WHERE id=?", (episode_id,)
        ).fetchone()
        if row is not None and (run_id is None or row["run_id"] == run_id):
            raw_payload = row["payload"]
            if (
                '"_ext":1' in raw_payload
                and conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_episode_payloads'"
                ).fetchone()
            ):
                raw_payload = _load_stored_payload(conn, episode_id, raw_payload)
            data = _decode_payload(raw_payload)
            data["created_at"] = row["created_at"]
            return data
    if episode_id.startswith("trackio-"):
        with rollout_index.snapshot(
            project, "traces", db, trace_index.populate
        ) as index:
            native = index.execute(
                "SELECT native_id FROM vis_episodes WHERE id=? AND native_id IS NOT NULL",
                (episode_id,),
            ).fetchone()
        if native:
            with db(project, readonly=True) as conn:
                row = conn.execute(
                    "SELECT *,json_array_length(messages) AS turns FROM traces WHERE id=?",
                    (native[0],),
                ).fetchone()
                if row and (run_id is None or row["run_id"] == run_id):
                    return dict(trace_index.native_detail(row), id=episode_id)
    raise FileNotFoundError(f"Episode not found: {episode_id}")


_EPISODE_SQL_SORT_KEYS = frozenset(
    {
        "step",
        "reward",
        "created_at",
        "num_turns",
        "num_tokens",
        "sample_id",
        "status",
        "run_id",
        "split",
    }
)
_EPISODE_FILTER_OPS = frozenset({"eq", "ne", "gt", "gte", "lt", "lte", "contains"})


def _valid_episode_sort_key(sort_by: str) -> bool:
    if not isinstance(sort_by, str) or not sort_by or len(sort_by) > 256:
        return False
    if sort_by in _EPISODE_SQL_SORT_KEYS:
        return True
    if sort_by.startswith("reward_components.") and len(sort_by) > len(
        "reward_components."
    ):
        return True
    return sort_by.startswith("scores.") and len(sort_by) > len("scores.")


def _episode_field_value(item: dict, field: str):
    if field in ("run", "run_id"):
        return item.get("run_id")
    if field in (
        "step",
        "sample_id",
        "split",
        "sampling_group",
        "sample_index",
        "reward",
        "status",
        "num_turns",
        "num_tokens",
        "created_at",
    ):
        return item.get(field)
    if field.startswith("reward_components."):
        sub = field[len("reward_components.") :]
        rc = item.get("reward_components")
        return rc.get(sub) if isinstance(rc, dict) else None
    if field.startswith("scores."):
        sub = field[len("scores.") :]
        sc = item.get("scores")
        return sc.get(sub) if isinstance(sc, dict) else None
    return None


def _ep_float(value) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value) if math.isfinite(value) else None
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            f = float(text)
            return f if math.isfinite(f) else None
        except ValueError:
            return None
    return None


def _episode_matches_filter(item: dict, field: str, op: str, target) -> bool:
    target_str = "" if target is None else str(target).strip()
    if not target_str:
        return True
    raw = _episode_field_value(item, field)
    if op == "contains":
        return raw is not None and target_str.lower() in str(raw).lower()
    if op in ("eq", "ne"):
        if isinstance(raw, bool):
            low = target_str.lower()
            if low in ("true", "1", "yes"):
                equal = raw is True
            elif low in ("false", "0", "no"):
                equal = raw is False
            else:
                equal = False
            return equal if op == "eq" else not equal
        rn = _ep_float(raw)
        tn = _ep_float(target)
        if rn is not None and tn is not None:
            equal = rn == tn
        else:
            equal = raw is not None and str(raw).lower() == target_str.lower()
        return equal if op == "eq" else not equal
    rn = _ep_float(raw)
    tn = _ep_float(target)
    if rn is None or tn is None:
        return False
    if op == "gt":
        return rn > tn
    if op == "gte":
        return rn >= tn
    if op == "lt":
        return rn < tn
    return rn <= tn


def _summary_from_row(row: sqlite3.Row) -> dict:
    raw = dict(row)
    scores_json = raw.pop("scores_json", None)
    item = {
        **raw,
        "reward_components": json.loads(raw["reward_components"]),
    }
    if scores_json is not None:
        parsed = json.loads(scores_json)
        if isinstance(parsed, dict):
            item["scores"] = parsed
    return item


def _episode_sort_key(val) -> tuple[int, float, str]:
    if val is None:
        return (2, 0.0, "")
    if isinstance(val, bool):
        return (0, 1.0 if val else 0.0, "")
    if isinstance(val, (int, float)):
        return (0, float(val), "")
    return (1, 0.0, str(val).lower())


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
    search=None,
    filters=None,
    sort_by="step",
    descending=False,
    limit=100,
    offset=0,
    include_native=False,
    search_content=False,
    live=False,
    snapshot=None,
):
    """Return {items: summaries, total, limit, offset}; deterministic ID tie-break.

    reward bounds exclude unscored episodes; reward sorting places nulls last in
    both directions. sort_by supports core columns plus reward_components.* / scores.*.
    Pass live=True and reuse the returned snapshot on subsequent pages.
    """
    if not _valid_episode_sort_key(sort_by):
        raise ValueError("Invalid episode sort key")
    if type(descending) is not bool:
        raise ValueError("descending must be bool")
    _integer(limit, "limit")
    _integer(offset, "offset")
    if not 1 <= limit <= MAX_PAGE_SIZE:
        raise ValueError(f"limit must be 1..{MAX_PAGE_SIZE}")
    norm_filters: list[tuple[str, str, object]] = []
    if filters is not None:
        if not isinstance(filters, list) or len(filters) > 30:
            raise ValueError("filters must be a list of at most 30 rules")
        for rule in filters:
            if not isinstance(rule, dict):
                raise ValueError("Each filter rule must be an object")
            field = rule.get("field")
            op = rule.get("op")
            if not isinstance(field, str) or not field.strip() or len(field) > 256:
                raise ValueError("Invalid filter field")
            if not isinstance(op, str) or op not in _EPISODE_FILTER_OPS:
                raise ValueError(f"Invalid filter op: {op}")
            # Nested keys are literal, including any trailing whitespace,
            # but an empty nested key ("scores." / "reward_components.") is invalid.
            if field.startswith(("scores.", "reward_components.")):
                if field in ("scores.", "reward_components."):
                    raise ValueError("Invalid filter field")
            else:
                field = field.strip()
            norm_filters.append((field, op, rule.get("value")))
    needle = (
        search.strip().lower() if isinstance(search, str) and search.strip() else None
    )
    clauses, args = [], []
    if run_ids is not None:
        if not isinstance(run_ids, list) or not 1 <= len(run_ids) <= 2000:
            raise ValueError("run_ids must contain 1..2000 run IDs")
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
            if (
                key == "status"
                and value not in STATUSES
                and not (include_native and value == "unknown")
            ):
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
    # Push search and SQL-compatible column filters down to SQLite so large episode
    # tables avoid loading all rows into Python memory.
    sql_clauses = list(clauses)
    sql_args = list(args)
    remaining_filters: list[tuple[str, str, object]] = []
    _sql_num_cols = frozenset(
        {"step", "reward", "num_turns", "num_tokens", "sample_index"}
    )
    _sql_txt_cols = frozenset(
        {"run_id", "sample_id", "split", "sampling_group", "status"}
    )
    for f_field, f_op, f_val in norm_filters:
        col = "run_id" if f_field == "run" else f_field
        target_str = "" if f_val is None else str(f_val).strip()
        if not target_str:
            continue
        if col in _sql_num_cols:
            num = _ep_float(f_val)
            if num is not None and f_op in ("eq", "ne", "gt", "gte", "lt", "lte"):
                op_sql = {
                    "eq": "=",
                    "ne": "!=",
                    "gt": ">",
                    "gte": ">=",
                    "lt": "<",
                    "lte": "<=",
                }[f_op]
                if f_op == "ne":
                    sql_clauses.append(f"({col} IS NULL OR {col} != ?)")
                else:
                    sql_clauses.append(f"{col} {op_sql} ?")
                sql_args.append(num)
                continue
        elif col in _sql_txt_cols:
            if f_op == "contains":
                sql_clauses.append(f"instr(lower(COALESCE({col}, '')), ?) > 0")
                sql_args.append(target_str.lower())
                continue
            if f_op == "eq":
                sql_clauses.append(f"lower(COALESCE({col}, '')) = ?")
                sql_args.append(target_str.lower())
                continue
            if f_op == "ne":
                sql_clauses.append(f"lower(COALESCE({col}, '')) != ?")
                sql_args.append(target_str.lower())
                continue
        remaining_filters.append((f_field, f_op, f_val))

    if needle is not None:
        sql_clauses.append(
            "instr(lower(sample_id || ' ' || run_id || ' ' || split || ' ' || "
            "COALESCE(sampling_group, '') || ' ' || status || ' ' || CAST(step AS TEXT)), ?) > 0"
        )
        sql_args.append(needle)
        if search_content:
            if len(needle) >= 3:
                fts_query = '"' + needle.replace('"', '""') + '"'
                sql_clauses[-1] = (
                    "("
                    + sql_clauses[-1]
                    + " OR seq IN (SELECT rowid FROM conversation_text_fts "
                    + "WHERE conversation_text_fts MATCH ?))"
                )
                sql_args.append(fts_query)
            else:
                sql_clauses[-1] = (
                    "("
                    + sql_clauses[-1]
                    + " OR seq IN (SELECT rowid FROM conversation_text_fts "
                    + "WHERE instr(body,?)>0))"
                )
                sql_args.append(needle)

    use_sql_fast_path = not remaining_filters and sort_by in _EPISODE_SQL_SORT_KEYS
    populate = (
        trace_index.populate_search
        if search_content and needle
        else trace_index.populate
    )
    with rollout_index.snapshot(project, "traces", db, populate) as conn:
        select_cols = trace_index.COLUMNS
        if not include_native:
            sql_clauses.append("native_id IS NULL")
        else:
            select_cols += (
                ",CASE WHEN native_id IS NULL THEN 'visml' ELSE 'trackio' END AS source"
            )
        high, token = rollout_index.window(conn, "vis_episodes", "seq", snapshot)
        extra = {"snapshot": token} if live or snapshot else {}
        if snapshot:
            sql_clauses.append("seq<=?")
            sql_args.append(high)
        sql_where = " WHERE " + " AND ".join(sql_clauses) if sql_clauses else ""
        if use_sql_fast_path:
            order = f"{sort_by} {'DESC' if descending else 'ASC'},id ASC"
            if live and sort_by == "step":
                order = f"step {'DESC' if descending else 'ASC'},seq DESC"
            if sort_by == "reward":
                order = "reward IS NULL ASC," + order
            total = conn.execute(
                "SELECT COUNT(*) FROM vis_episodes" + sql_where, sql_args
            ).fetchone()[0]
            read_guard.check_cancelled()
            rows = conn.execute(
                f"SELECT {select_cols} FROM vis_episodes"
                + sql_where
                + " ORDER BY "
                + order
                + " LIMIT ? OFFSET ?",
                [*sql_args, limit, offset],
            ).fetchall()
            items = [_summary_from_row(row) for row in rows]
            return dict(items=items, total=total, limit=limit, offset=offset, **extra)

        def matches(after):
            where = sql_where
            args = list(sql_args)
            if after is not None:
                where += (" AND " if where else " WHERE ") + "seq>?"
                args.append(after)
            # seq aliases rowid. On delta queries avoid the planner's full id
            # index walk to satisfy the tie-break order.
            access = " NOT INDEXED" if after is not None else ""
            rows = conn.execute(
                f"SELECT {select_cols} FROM vis_episodes{access}"
                + where
                + " ORDER BY id ASC",
                args,
            )
            for row in rows:
                read_guard.check_cancelled()
                item = _summary_from_row(row)
                if all(
                    _episode_matches_filter(item, field, op, value)
                    for field, op, value in remaining_filters
                ):
                    yield item

        page, total = rollout_index.ranked_page(
            matches,
            lambda item: _episode_field_value(item, sort_by),
            _episode_sort_key,
            descending,
            offset,
            limit,
            token=token if live and not snapshot else None,
            query=[select_cols, sql_where, sql_args, remaining_filters, sort_by],
            tie=lambda item: item["id"],
        )
        return dict(items=page, total=total, limit=limit, offset=offset, **extra)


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


def episode_count(project: str) -> int:
    """Lightweight readonly episode count port for Overview."""
    with db(project, readonly=True) as conn:
        ep_row = conn.execute(
            "SELECT COUNT(*) AS n FROM sqlite_master WHERE name='vis_episodes'"
        ).fetchone()
        if not ep_row or not ep_row["n"]:
            return 0
        total = int(conn.execute("SELECT COUNT(*) FROM vis_episodes").fetchone()[0])
        if conn.execute("SELECT 1 FROM sqlite_master WHERE name='traces'").fetchone():
            total += int(conn.execute("SELECT COUNT(*) FROM traces").fetchone()[0])
        return total
