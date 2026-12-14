"""Compact summaries for immutable Vis-ML episodes and Trackio's native traces."""

from __future__ import annotations

import heapq
import math
import time
from collections.abc import Iterator
from datetime import datetime
from typing import Any

import orjson

from visml import read_guard, rollout_index
from visml.rollout_media import decode_episode_blob, is_media_dict, normalize_media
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


def _has_fts(conn) -> bool:
    return (
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE name='conversation_text_fts'"
        ).fetchone()
        is not None
    )


def _delete_run_from_sidecar(conn, rid: str) -> None:
    if _has_fts(conn):
        conn.execute(
            "DELETE FROM conversation_text_fts WHERE rowid IN "
            "(SELECT seq FROM vis_episodes WHERE run_id=?)",
            (rid,),
        )
    conn.execute("DELETE FROM vis_episodes WHERE run_id=?", (rid,))
    conn.execute("DELETE FROM run_checkpoints WHERE run_id=?", (rid,))


def _insert_one_source_row(src, conn, table: str, row) -> int:
    native = table == "traces"
    sid = int(row["source_id"])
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
        (*values, row["id"] if native else None, sid),
    )
    return sid


def _insert_source_rows(src, conn, table: str, rows) -> int:
    max_source_id = 0
    for row in rows:
        read_guard.check_cancelled()
        sid = _insert_one_source_row(src, conn, table, row)
        if sid > max_source_id:
            max_source_id = sid
    return max_source_id


def _query_source_rows(
    src, table: str, *, run_id: str | None = None, after_rowid: int | None = None
):
    clauses: list[str] = []
    args: list[object] = []
    if run_id is not None:
        clauses.append("run_id=?")
        args.append(run_id)
    if after_rowid is not None and after_rowid > 0:
        clauses.append("rowid>?")
        args.append(after_rowid)
    where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
    if table == "traces":
        return src.execute(
            "SELECT rowid AS source_id,id,run_id,step,timestamp,key,trace_index,metadata,"
            "json_array_length(messages) AS turns FROM traces"
            + where
            + " ORDER BY rowid",
            args,
        )
    return src.execute(
        "SELECT rowid AS source_id,"
        + COLUMNS.replace(
            "scores_json", "json_extract(payload,'$.scores') AS scores_json"
        )
        + " FROM vis_episodes"
        + where
        + " ORDER BY rowid",
        args,
    )


def _iter_dirty_source_rows_ordered(
    src,
    table: str,
    dirty_after: dict[str, int],
    *,
    total_active_runs: int,
):
    """Yield new rows for `dirty_after` runs in strict global `source_id` (`rowid`) order.

    Uses per-run index queries for 1 dirty run, k-way heap merge for small dirty
    subsets (<= 32 runs), and a single sequential scan for full/bulk rebuilds.
    """
    if not dirty_after:
        return
    if len(dirty_after) == 1:
        rid, after = next(iter(dirty_after.items()))
        for row in _query_source_rows(src, table, run_id=rid, after_rowid=after):
            yield row
        return
    if len(dirty_after) <= 32 and len(dirty_after) < total_active_runs:
        heap: list[tuple[int, str, int, Any, Iterator[Any]]] = []
        seq_tie = 0
        for rid, after in sorted(dirty_after.items()):
            it = iter(_query_source_rows(src, table, run_id=rid, after_rowid=after))
            first = next(it, None)
            if first is not None:
                seq_tie += 1
                heapq.heappush(heap, (int(first["source_id"]), rid, seq_tie, first, it))
        while heap:
            _, rid, _, row, it = heapq.heappop(heap)
            yield row
            nxt = next(it, None)
            if nxt is not None:
                seq_tie += 1
                heapq.heappush(heap, (int(nxt["source_id"]), rid, seq_tie, nxt, it))
        return
    min_after = min(dirty_after.values())
    for row in _query_source_rows(src, table, after_rowid=min_after):
        rid = row["run_id"]
        cutoff = dirty_after.get(rid)
        if cutoff is not None and int(row["source_id"]) > cutoff:
            yield row


def populate(src, conn, reset):
    # Ensure monotonic AUTOINCREMENT seq and generation-aware run_checkpoints so
    # deleting/recreating the same run_id never matches stale sidecar rows or reuses FTS5 rowids.
    ep_sql_row = conn.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='vis_episodes'"
    ).fetchone()
    cp_has_table = (
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='run_checkpoints'"
        ).fetchone()
        is not None
    )
    cp_cols = (
        {r[1] for r in conn.execute("PRAGMA table_info(run_checkpoints)")}
        if cp_has_table
        else set()
    )
    upgraded_schema = False
    if (
        ep_sql_row is not None and "AUTOINCREMENT" not in (ep_sql_row[0] or "").upper()
    ) or (cp_has_table and "generation" not in cp_cols):
        conn.execute("DROP TABLE IF EXISTS vis_episodes")
        conn.execute("DROP TABLE IF EXISTS conversation_text")
        conn.execute("DROP TABLE IF EXISTS conversation_text_fts")
        conn.execute("DROP TABLE IF EXISTS run_checkpoints")
        conn.execute("DROP TABLE IF EXISTS checkpoint")
        upgraded_schema = True

    conn.execute("""CREATE TABLE IF NOT EXISTS vis_episodes(
        seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE,run_id TEXT,step INTEGER,split TEXT,sample_id TEXT,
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
    conn.execute(
        """CREATE TABLE IF NOT EXISTS run_checkpoints(
            run_id TEXT PRIMARY KEY,
            generation INTEGER NOT NULL DEFAULT 0,
            revision INTEGER NOT NULL,
            epoch INTEGER NOT NULL,
            max_vis_rowid INTEGER NOT NULL,
            max_native_rowid INTEGER NOT NULL
        ) WITHOUT ROWID"""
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
    if not reset and not upgraded_schema and tracked and old and tuple(old) == stamp:
        return

    run_tracked = (
        tracked
        and "vis_trace_run_clocks" in names
        and all(
            f"vis_watch_run_{t}_{event}" in names
            for t in sources
            for event in ("insert", "update", "delete")
        )
    )

    if run_tracked:
        old_run_cps = {
            r[0]: (int(r[1]), int(r[2]), int(r[3]), int(r[4]), int(r[5]))
            for r in conn.execute(
                "SELECT run_id, generation, revision, epoch, max_vis_rowid, max_native_rowid "
                "FROM run_checkpoints"
            )
        }
        has_untracked_sidecar_rows = (
            not old_run_cps
            and conn.execute("SELECT 1 FROM vis_episodes LIMIT 1").fetchone()
            is not None
        )
        if reset or upgraded_schema or has_untracked_sidecar_rows:
            conn.execute("DELETE FROM vis_episodes")
            conn.execute("DROP TABLE IF EXISTS conversation_text")
            conn.execute("DROP TABLE IF EXISTS conversation_text_fts")
            conn.execute("DELETE FROM run_checkpoints")
            conn.execute("DELETE FROM checkpoint")
            rollout_index.invalidate_pages(conn)
            old_run_cps = {}

        run_clocks = {
            r[0]: (int(r[1]), int(r[2]))
            for r in src.execute(
                "SELECT run_id, revision, epoch FROM vis_trace_run_clocks"
            )
        }
        run_gens = (
            {
                r[0]: int(r[1])
                for r in src.execute("SELECT run_id, generation FROM vis_run_instances")
            }
            if "vis_run_instances" in names
            else {}
        )
        active_rids: set[str] = set()
        for table in sources:
            for (rid,) in src.execute(f"SELECT DISTINCT run_id FROM {table}"):
                read_guard.check_cancelled()
                active_rids.add(rid)

        # 1. Remove deleted runs and reset mutated/reused runs while keeping untouched runs intact.
        dirty_runs: dict[str, list[int]] = {}
        for rid in sorted(old_run_cps.keys() | active_rids):
            read_guard.check_cancelled()
            old_cp = old_run_cps.get(rid)
            if rid not in active_rids:
                if old_cp is not None:
                    _delete_run_from_sidecar(conn, rid)
                    rollout_index.invalidate_pages(conn)
                continue
            cur_gen = run_gens.get(rid, 0)
            cur_rev, cur_epoch = run_clocks.get(rid, (0, 0))
            if (
                old_cp is not None
                and old_cp[0] == cur_gen
                and old_cp[1] == cur_rev
                and old_cp[2] == cur_epoch
            ):
                continue
            append_only = (
                old_cp is not None
                and old_cp[0] == cur_gen
                and old_cp[2] == cur_epoch
                and 0 <= old_cp[1] < cur_rev
            )
            if append_only and old_cp is not None:
                max_vis, max_nat = old_cp[3], old_cp[4]
            else:
                if old_cp is not None:
                    _delete_run_from_sidecar(conn, rid)
                    rollout_index.invalidate_pages(conn)
                max_vis, max_nat = 0, 0
            # [cur_gen, cur_rev, cur_epoch, max_vis, max_nat]
            dirty_runs[rid] = [cur_gen, cur_rev, cur_epoch, max_vis, max_nat]

        # 2. Insert dirty runs' rows in strict global source_id order per source table
        #    so live `ORDER BY step DESC, seq DESC` always preserves arrival order across runs.
        if dirty_runs:
            inserted_since_ckpt = 0
            sentinels_written = False
            last_ckpt = time.monotonic()
            for table in sources:
                is_native = table == "traces"
                idx_slot = 4 if is_native else 3
                dirty_after = {rid: info[idx_slot] for rid, info in dirty_runs.items()}
                for row in _iter_dirty_source_rows_ordered(
                    src,
                    table,
                    dirty_after,
                    total_active_runs=len(active_rids),
                ):
                    read_guard.check_cancelled()
                    rid = row["run_id"]
                    sid = _insert_one_source_row(src, conn, table, row)
                    if sid > dirty_runs[rid][idx_slot]:
                        dirty_runs[rid][idx_slot] = sid
                    inserted_since_ckpt += 1
                    now = time.monotonic()
                    if inserted_since_ckpt >= 1000 or (now - last_ckpt >= 0.5):
                        if not sentinels_written:
                            # Mark dirty runs as in-progress (revision=-1) before committing
                            # partial rows so any interrupted sync cleanly resets them on retry.
                            conn.executemany(
                                "INSERT OR REPLACE INTO run_checkpoints"
                                "(run_id, generation, revision, epoch, max_vis_rowid, max_native_rowid) "
                                "VALUES(?,?,?,?,?,?)",
                                [
                                    (d_rid, info[0], -1, info[2], 0, 0)
                                    for d_rid, info in dirty_runs.items()
                                ],
                            )
                            sentinels_written = True
                        rollout_index.checkpoint(conn)
                        inserted_since_ckpt = 0
                        last_ckpt = now

            conn.executemany(
                "INSERT OR REPLACE INTO run_checkpoints"
                "(run_id, generation, revision, epoch, max_vis_rowid, max_native_rowid) "
                "VALUES(?,?,?,?,?,?)",
                [
                    (rid, info[0], info[1], info[2], info[3], info[4])
                    for rid, info in dirty_runs.items()
                ],
            )

        conn.execute("DELETE FROM checkpoint")
        conn.execute("INSERT INTO checkpoint VALUES(?,?)", stamp)
        return

    # Legacy fallback (pre-vis_trace_run_clocks DBs).
    if (
        reset
        or upgraded_schema
        or not tracked
        or not old
        or old[1] != stamp[1]
        or old[0] > stamp[0]
    ):
        conn.execute("DELETE FROM vis_episodes")
        conn.execute("DROP TABLE IF EXISTS conversation_text")
        conn.execute("DROP TABLE IF EXISTS conversation_text_fts")
        conn.execute("DELETE FROM run_checkpoints")
        rollout_index.invalidate_pages(conn)
    for table in sources:
        native = table == "traces"
        high = conn.execute(
            "SELECT max(source_id) FROM vis_episodes WHERE (native_id IS NOT NULL)=?",
            (native,),
        ).fetchone()[0]
        rows = _query_source_rows(src, table, after_rowid=high)
        _insert_source_rows(src, conn, table, rows)
    conn.execute("DELETE FROM checkpoint")
    conn.execute("INSERT INTO checkpoint VALUES(?,?)", stamp)


def populate_search(src, conn, reset):
    """Build FTS5 trigram conversation index only on demand. Never index token arrays."""
    populate(src, conn, reset)
    conn.execute("DROP TABLE IF EXISTS conversation_text")
    conn.execute(
        "CREATE VIRTUAL TABLE IF NOT EXISTS conversation_text_fts "
        "USING fts5(body, tokenize='trigram')"
    )
    has_payloads = (
        src.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_episode_payloads'"
        ).fetchone()
        is not None
    )
    after = conn.execute(
        "SELECT coalesce(max(rowid),0) FROM conversation_text_fts"
    ).fetchone()[0]
    indexed = 0
    last_ckpt = time.monotonic()
    for seq, source_id, native in conn.execute(
        "SELECT seq,source_id,native_id IS NOT NULL FROM vis_episodes WHERE seq>? ORDER BY seq",
        (after,),
    ):
        read_guard.check_cancelled()
        if native:
            # Trackio has already normalized messages, tools, metadata and spans.
            row = src.execute(
                "SELECT search_text FROM traces WHERE rowid=?", (source_id,)
            ).fetchone()
            text = row[0] if row and row[0] is not None else ""
        elif has_payloads:
            row = src.execute(
                "SELECT e.payload, p.payload FROM vis_episodes e "
                "LEFT JOIN vis_episode_payloads p ON p.episode_id = e.id "
                "WHERE e.rowid=?",
                (source_id,),
            ).fetchone()
            if row is None:
                text = ""
            elif row[1] is not None:
                decoded = orjson.loads(decode_episode_blob(row[1]))
                text = orjson.dumps(
                    [decoded.get("messages"), decoded.get("tool_events")]
                ).decode("utf-8")
            elif row[0] is not None:
                decoded = orjson.loads(row[0])
                text = orjson.dumps(
                    [decoded.get("messages"), decoded.get("tool_events")]
                ).decode("utf-8")
            else:
                text = ""
        else:
            row = src.execute(
                "SELECT json_extract(payload,'$.messages','$.tool_events') FROM vis_episodes WHERE rowid=?",
                (source_id,),
            ).fetchone()
            text = row[0] if row and row[0] is not None else ""
        conn.execute(
            "INSERT INTO conversation_text_fts(rowid, body) VALUES(?,?)",
            (seq, text.lower()),
        )
        indexed += 1
        now = time.monotonic()
        if indexed >= 500 or (now - last_ckpt >= 0.5):
            rollout_index.checkpoint(conn)
            indexed = 0
            last_ckpt = now
