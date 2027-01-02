"""Write-time per-run key catalog and packed binary columnar scalar chunks.

Layer-0 module (zero imports from other `visml.*` modules). Written atomically
inside `SQLiteStorage._insert_metric_rows` under a SAVEPOINT so projection errors
never roll back committed facts. Read paths query these tables read-only and
fall back to scanning `metrics` whenever a run was mutated or written via raw SQL.
"""

from __future__ import annotations

import array
import math
import sqlite3
import sys
import zlib
from collections.abc import Iterable, Sequence
from datetime import datetime
from typing import Any

import orjson

TS_KEY = "\x00_vis_ts"
CHUNK_MAX_ROWS = 2048
COALESCE_TAIL_ROWS = 256
_COALESCE_TAIL_ROWS = COALESCE_TAIL_ROWS
COLUMNAR_FORMAT_VERSION = 2
_MAX_SAFE_INT = 1 << 53
_NONFINITE_STRS = frozenset(("NaN", "Infinity", "-Infinity"))
_TAG_FLOAT = 0
_TAG_INT = 1
_TAG_NONE = 2
_TAG_NAN = 3
_TAG_INF = 4
_TAG_NINF = 5
_TAG_TO_NONFINITE = {
    _TAG_NAN: "NaN",
    _TAG_INF: "Infinity",
    _TAG_NINF: "-Infinity",
}
_CODEC_RAW = 1
_CODEC_ZLIB = 2
_CODEC_JSON = 3
_COMPRESS_THRESHOLD = 512
_LITTLE_ENDIAN = sys.byteorder == "little"


def ensure_schema(cursor: sqlite3.Cursor) -> None:
    """Create columnar index tables idempotently inside the caller's transaction.

    Rebuilds tables whose schema lacks `format_version` so corrupt or
    incompatible metadata cannot poison columnar reads.
    """
    existing = cursor.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_run_columnar_meta'"
    ).fetchone()
    if existing is not None:
        cols = {
            row[1] for row in cursor.execute("PRAGMA table_info(vis_run_columnar_meta)")
        }
        if "format_version" not in cols:
            cursor.execute("DROP TABLE IF EXISTS vis_metric_chunks")
            cursor.execute("DROP TABLE IF EXISTS vis_run_metric_keys")
            cursor.execute("DROP TABLE IF EXISTS vis_run_columnar_meta")
    cursor.execute(
        """CREATE TABLE IF NOT EXISTS vis_run_columnar_meta(
            run_id TEXT PRIMARY KEY,
            last_metric_id INTEGER NOT NULL,
            chunk_last_id INTEGER NOT NULL,
            chunk_batches INTEGER NOT NULL DEFAULT 0,
            row_count INTEGER NOT NULL,
            total_bytes INTEGER NOT NULL,
            mutation_seq INTEGER NOT NULL,
            format_version INTEGER NOT NULL DEFAULT 2
        ) WITHOUT ROWID"""
    )
    cursor.execute(
        """CREATE TABLE IF NOT EXISTS vis_run_metric_keys(
            run_id TEXT NOT NULL,
            metric_key TEXT NOT NULL,
            count INTEGER NOT NULL,
            has_numeric INTEGER NOT NULL,
            has_non_numeric INTEGER NOT NULL,
            PRIMARY KEY(run_id, metric_key)
        ) WITHOUT ROWID"""
    )
    cursor.execute(
        """CREATE TABLE IF NOT EXISTS vis_metric_chunks(
            run_id TEXT NOT NULL,
            metric_key TEXT NOT NULL,
            first_id INTEGER NOT NULL,
            last_id INTEGER NOT NULL,
            min_step INTEGER NOT NULL,
            max_step INTEGER NOT NULL,
            point_count INTEGER NOT NULL,
            stat_count INTEGER NOT NULL,
            stat_min REAL,
            stat_max REAL,
            stat_sum REAL NOT NULL,
            codec INTEGER NOT NULL,
            payload BLOB NOT NULL,
            PRIMARY KEY(run_id, metric_key, first_id)
        ) WITHOUT ROWID"""
    )


def _current_mutation_seq(cursor: sqlite3.Cursor, run_id: str) -> int | None:
    """Return current mutation_seq if all mutation triggers exist, else None."""
    names = {
        r[0]
        for r in cursor.execute(
            "SELECT name FROM sqlite_master WHERE name IN ("
            "'vis_metrics_mutations','vis_metrics_mut_update',"
            "'vis_metrics_mut_delete','vis_metrics_mut_backfill')"
        )
    }
    if len(names) < 4:
        return None
    row = cursor.execute(
        "SELECT mutation_seq FROM vis_metrics_mutations WHERE run_id=?",
        (run_id,),
    ).fetchone()
    return int(row[0]) if row else 0


def _pack_chunk(
    ids: list[int],
    steps: list[int],
    vals: list[float],
    tags: list[int],
    *,
    has_tags: bool,
    has_bigint: bool,
    raw_vals: list[Any] | None = None,
) -> tuple[int, bytes]:
    if has_bigint and raw_vals is not None:
        blob = orjson.dumps([ids, steps, raw_vals, tags])
        return _CODEC_JSON, zlib.compress(blob, 1) if len(
            blob
        ) >= _COMPRESS_THRESHOLD else blob
    a_ids = array.array("q", ids)
    a_steps = array.array("q", steps)
    a_vals = array.array("d", vals)
    if not _LITTLE_ENDIAN:
        a_ids.byteswap()
        a_steps.byteswap()
        a_vals.byteswap()
    flags = 1 if has_tags else 0
    parts = [bytes((flags,)), a_ids.tobytes(), a_steps.tobytes(), a_vals.tobytes()]
    if has_tags:
        parts.append(bytes(tags))
    raw = b"".join(parts)
    if len(raw) >= _COMPRESS_THRESHOLD:
        return _CODEC_ZLIB, zlib.compress(raw, 1)
    return _CODEC_RAW, raw


def unpack_chunk(
    codec: int, payload: bytes, point_count: int
) -> tuple[Any, Any, Any, bytes | None]:
    """Unpack one chunk into `(ids, steps, vals, tags)` sequences of length `point_count`."""
    if codec == _CODEC_JSON:
        raw = zlib.decompress(payload) if payload[:1] not in (b"[",) else payload
        ids_l, steps_l, vals_l, tags_l = orjson.loads(raw)
        return ids_l, steps_l, vals_l, bytes(tags_l)
    raw = zlib.decompress(payload) if codec == _CODEC_ZLIB else payload
    flags = raw[0]
    has_tags = bool(flags & 1)
    n8 = point_count * 8
    pos = 1
    a_ids = array.array("q")
    a_ids.frombytes(raw[pos : pos + n8])
    pos += n8
    a_steps = array.array("q")
    a_steps.frombytes(raw[pos : pos + n8])
    pos += n8
    a_vals = array.array("d")
    a_vals.frombytes(raw[pos : pos + n8])
    pos += n8
    if not _LITTLE_ENDIAN:
        a_ids.byteswap()
        a_steps.byteswap()
        a_vals.byteswap()
    tags = raw[pos : pos + point_count] if has_tags else None
    return a_ids, a_steps, a_vals, tags


def _parse_ts_epoch(values: dict[str, Any], iso_ts: str) -> tuple[float, int]:
    raw_ts = values.get("_timestamp")
    if isinstance(raw_ts, float):
        if math.isfinite(raw_ts):
            return raw_ts, _TAG_FLOAT
    elif isinstance(raw_ts, int) and not isinstance(raw_ts, bool):
        return float(raw_ts), _TAG_FLOAT
    if iso_ts:
        try:
            return datetime.fromisoformat(iso_ts).timestamp(), _TAG_FLOAT
        except (TypeError, ValueError):
            pass
    return math.nan, _TAG_NONE


def _aggregate_key_stats(
    metrics_list: Sequence[dict[str, Any]],
) -> dict[str, list[int]]:
    key_stats: dict[str, list[int]] = {}
    nonfinite_strs = _NONFINITE_STRS
    for payload in metrics_list:
        if type(payload) is not dict:
            continue
        for key, value in payload.items():
            info = key_stats.get(key)
            if info is None:
                info = [0, 0, 0]
                key_stats[key] = info
            info[0] += 1
            if value is None:
                continue
            vt = type(value)
            if vt is float or vt is int or (vt is str and value in nonfinite_strs):
                info[1] = 1
            else:
                info[2] = 1
    return key_stats


def _build_chunk_rows(
    run_id: str,
    row_ids: Sequence[int],
    steps: Sequence[int],
    timestamps: Sequence[str],
    metrics_list: Sequence[dict[str, Any]],
) -> tuple[list[tuple[Any, ...]], int]:
    """Pack contiguous metric rows into binary columnar chunks (pure CPU, no DB I/O)."""
    n_rows = len(row_ids)
    isfinite = math.isfinite
    nonfinite_strs = _NONFINITE_STRS
    chunk_rows: list[tuple[Any, ...]] = []
    slices = 0
    for start in range(0, n_rows, CHUNK_MAX_ROWS):
        end = min(start + CHUNK_MAX_ROWS, n_rows)
        slices += 1
        # Per-key accumulators for this slice:
        # [ids, steps, vals, tags, has_tags, has_bigint, raw_vals,
        #  min_step, max_step, stat_count, stat_min, stat_max, stat_sum]
        per_key: dict[str, list[Any]] = {}
        ts_ids: list[int] = []
        ts_steps: list[int] = []
        ts_vals: list[float] = []
        ts_tags: list[int] = []
        ts_has_tags = False
        ts_min_step = int(steps[start])
        ts_max_step = ts_min_step
        ts_sc = 0
        ts_smin: float | None = None
        ts_smax: float | None = None
        ts_ssum = 0.0

        for idx in range(start, end):
            rec_id = int(row_ids[idx])
            rec_step = int(steps[idx])
            payload = metrics_list[idx]
            if type(payload) is not dict:
                continue
            if rec_step < ts_min_step:
                ts_min_step = rec_step
            if rec_step > ts_max_step:
                ts_max_step = rec_step
            ts_val, ts_tag = _parse_ts_epoch(payload, timestamps[idx])
            ts_ids.append(rec_id)
            ts_steps.append(rec_step)
            ts_vals.append(ts_val)
            ts_tags.append(ts_tag)
            if ts_tag != _TAG_FLOAT:
                ts_has_tags = True
            else:
                ts_sc += 1
                ts_ssum += ts_val
                if ts_smin is None or ts_val < ts_smin:
                    ts_smin = ts_val
                if ts_smax is None or ts_val > ts_smax:
                    ts_smax = ts_val

            for key, value in payload.items():
                vt = type(value)
                if vt is float:
                    if isfinite(value):
                        fval = value
                        tag = _TAG_FLOAT
                        is_num = True
                        is_big = False
                    elif math.isnan(value):
                        fval = math.nan
                        tag = _TAG_NAN
                        is_num = False
                        is_big = False
                    else:
                        fval = value
                        tag = _TAG_INF if value > 0 else _TAG_NINF
                        is_num = False
                        is_big = False
                elif vt is int:
                    fval = float(value)
                    tag = _TAG_INT
                    is_num = True
                    is_big = abs(value) > _MAX_SAFE_INT
                elif value is None:
                    fval = math.nan
                    tag = _TAG_NONE
                    is_num = False
                    is_big = False
                elif vt is str and value in nonfinite_strs:
                    if value == "NaN":
                        fval = math.nan
                        tag = _TAG_NAN
                    elif value == "Infinity":
                        fval = math.inf
                        tag = _TAG_INF
                    else:
                        fval = -math.inf
                        tag = _TAG_NINF
                    is_num = False
                    is_big = False
                else:
                    continue

                acc = per_key.get(key)
                if acc is None:
                    acc = [
                        [rec_id],
                        [rec_step],
                        [fval],
                        [tag],
                        tag != _TAG_FLOAT,
                        is_big,
                        [value] if is_big else None,
                        rec_step,
                        rec_step,
                        1 if is_num else 0,
                        fval if is_num else None,
                        fval if is_num else None,
                        fval if is_num else 0.0,
                    ]
                    per_key[key] = acc
                else:
                    acc[0].append(rec_id)
                    acc[1].append(rec_step)
                    acc[2].append(fval)
                    acc[3].append(tag)
                    if tag != _TAG_FLOAT:
                        acc[4] = True
                    if is_big and not acc[5]:
                        acc[5] = True
                        prev_vals = [
                            int(v)
                            if t == _TAG_INT
                            else (None if t != _TAG_FLOAT else v)
                            for v, t in zip(acc[2][:-1], acc[3][:-1])
                        ]
                        prev_vals.append(value)
                        acc[6] = prev_vals
                    elif acc[6] is not None:
                        acc[6].append(value if is_num else None)
                    if rec_step < acc[7]:
                        acc[7] = rec_step
                    if rec_step > acc[8]:
                        acc[8] = rec_step
                    if is_num:
                        acc[9] += 1
                        if acc[10] is None or fval < acc[10]:
                            acc[10] = fval
                        if acc[11] is None or fval > acc[11]:
                            acc[11] = fval
                        acc[12] += fval

        if ts_ids:
            codec, blob = _pack_chunk(
                ts_ids,
                ts_steps,
                ts_vals,
                ts_tags,
                has_tags=ts_has_tags,
                has_bigint=False,
            )
            chunk_rows.append(
                (
                    run_id,
                    TS_KEY,
                    ts_ids[0],
                    ts_ids[-1],
                    ts_min_step,
                    ts_max_step,
                    len(ts_ids),
                    ts_sc,
                    ts_smin,
                    ts_smax,
                    ts_ssum,
                    codec,
                    blob,
                )
            )
        for key, acc in per_key.items():
            codec, blob = _pack_chunk(
                acc[0],
                acc[1],
                acc[2],
                acc[3],
                has_tags=acc[4],
                has_bigint=acc[5],
                raw_vals=acc[6],
            )
            chunk_rows.append(
                (
                    run_id,
                    key,
                    acc[0][0],
                    acc[0][-1],
                    acc[7],
                    acc[8],
                    len(acc[0]),
                    acc[9],
                    acc[10],
                    acc[11],
                    acc[12],
                    codec,
                    blob,
                )
            )
    return chunk_rows, slices


def pack_rows_for_columnar(
    run_id: str,
    row_ids: Sequence[int],
    steps: Sequence[int],
    timestamps: Sequence[str],
    metrics_list: Sequence[dict[str, Any]],
    payload_sizes: Sequence[int],
    *,
    keys_after_id: int = 0,
) -> tuple[dict[str, list[int]], list[tuple[Any, ...]], int, int, int]:
    """Pack a contiguous slice of metric rows outside any SQLite write lock.

    When `keys_after_id > 0`, `vis_run_metric_keys` / `row_count` / `total_bytes`
    are aggregated only for rows with `id > keys_after_id` so catching up
    unchunked tails (where `chunk_last_id < last_metric_id`) never double-counts keys.
    """
    if keys_after_id > 0:
        uncovered_metrics = [
            m
            for rid_val, m in zip(row_ids, metrics_list)
            if int(rid_val) > keys_after_id
        ]
        uncovered_sizes = [
            sz
            for rid_val, sz in zip(row_ids, payload_sizes)
            if int(rid_val) > keys_after_id
        ]
        key_stats = _aggregate_key_stats(uncovered_metrics)
        key_rows = len(uncovered_metrics)
        key_bytes = sum(uncovered_sizes)
    else:
        key_stats = _aggregate_key_stats(metrics_list)
        key_rows = len(row_ids)
        key_bytes = sum(payload_sizes)
    chunk_rows, slices = _build_chunk_rows(
        run_id, row_ids, steps, timestamps, metrics_list
    )
    return key_stats, chunk_rows, slices, key_rows, key_bytes


def append_batch(
    cursor: sqlite3.Cursor,
    run_id: str,
    *,
    before_max_id: int,
    row_ids: Sequence[int],
    steps: Sequence[int],
    timestamps: Sequence[str],
    metrics_list: Sequence[dict[str, Any]],
    payload_sizes: Sequence[int],
) -> None:
    """Update write-time key catalog and columnar chunks for one inserted batch.

    Strictly O(batch). Safe under SAVEPOINT; skips cleanly on raw-SQL gaps or
    missing mutation trackers so readers always remain exact.
    """
    n_rows = len(row_ids)
    if n_rows == 0:
        return
    mut_seq = _current_mutation_seq(cursor, run_id)
    if mut_seq is None:
        return
    ensure_schema(cursor)
    meta = cursor.execute(
        "SELECT last_metric_id, chunk_last_id, chunk_batches, row_count, total_bytes, "
        "mutation_seq, format_version "
        "FROM vis_run_columnar_meta WHERE run_id=?",
        (run_id,),
    ).fetchone()
    if meta is None:
        if before_max_id != 0 or mut_seq != 0:
            # Existing unindexed history precedes this batch; skip without scanning history.
            return
        prev_chunk_last_id = 0
        prev_chunk_batches = 0
        prev_rows = 0
        prev_bytes = 0
    else:
        if (
            int(meta[0]) != before_max_id
            or int(meta[5]) != mut_seq
            or int(meta[6]) != COLUMNAR_FORMAT_VERSION
        ):
            return
        prev_chunk_last_id = int(meta[1])
        prev_chunk_batches = int(meta[2])
        prev_rows = int(meta[3])
        prev_bytes = int(meta[4])

    # Aggregate catalog key counts across this batch.
    key_stats = _aggregate_key_stats(metrics_list)
    batch_bytes = sum(payload_sizes)

    if key_stats:
        cursor.executemany(
            """INSERT INTO vis_run_metric_keys(
                run_id, metric_key, count, has_numeric, has_non_numeric
            ) VALUES(?,?,?,?,?)
            ON CONFLICT(run_id, metric_key) DO UPDATE SET
                count = vis_run_metric_keys.count + excluded.count,
                has_numeric = vis_run_metric_keys.has_numeric | excluded.has_numeric,
                has_non_numeric = vis_run_metric_keys.has_non_numeric | excluded.has_non_numeric""",
            [(run_id, k, info[0], info[1], info[2]) for k, info in key_stats.items()],
        )

    new_last_id = int(row_ids[-1])
    new_chunk_last_id = prev_chunk_last_id
    new_chunk_batches = prev_chunk_batches

    # Only append columnar chunks immediately when contiguous with chunk_last_id and
    # batch size/width avoids tiny-chunk fragmentation on very wide 1-row-per-flush streams.
    allow_chunks = prev_chunk_last_id == before_max_id and (
        n_rows >= 16
        or (len(key_stats) <= 64 and prev_chunk_batches < 256)
        or prev_chunk_batches < 8
    )
    if allow_chunks:
        chunk_rows, slices = _build_chunk_rows(
            run_id, row_ids, steps, timestamps, metrics_list
        )
        if chunk_rows:
            cursor.executemany(
                """INSERT INTO vis_metric_chunks(
                    run_id, metric_key, first_id, last_id, min_step, max_step,
                    point_count, stat_count, stat_min, stat_max, stat_sum, codec, payload
                ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                chunk_rows,
            )
            new_chunk_last_id = new_last_id
            new_chunk_batches = prev_chunk_batches + slices
    elif (new_last_id - prev_chunk_last_id) >= _COALESCE_TAIL_ROWS:
        # Once small deferred flushes (e.g. <16 rows/flush after batch 256) accumulate
        # at least _COALESCE_TAIL_ROWS for this run, coalesce them right here so
        # long-running live runs never build an unbounded unchunked tail when the
        # background materializer yields to foreground reads.
        should_coalesce = n_rows >= _COALESCE_TAIL_ROWS or (
            cursor.execute(
                "SELECT 1 FROM metrics WHERE run_id=? AND id>? "
                "ORDER BY id LIMIT 1 OFFSET ?",
                (run_id, prev_chunk_last_id, _COALESCE_TAIL_ROWS - 1),
            ).fetchone()
            is not None
        )
        if should_coalesce:
            prior_limit = (
                CHUNK_MAX_ROWS if n_rows < CHUNK_MAX_ROWS else n_rows + CHUNK_MAX_ROWS
            )
            t_ids: list[int] = []
            t_steps: list[int] = []
            t_ts: list[str] = []
            t_metrics: list[dict[str, Any]] = []
            tail_ok = True
            prior_truncated = False
            for rec in cursor.execute(
                "SELECT id, step, timestamp, metrics FROM metrics "
                "WHERE run_id=? AND id>? AND id<=? ORDER BY id LIMIT ?",
                (run_id, prev_chunk_last_id, before_max_id, prior_limit + 1),
            ):
                if len(t_ids) >= prior_limit:
                    prior_truncated = True
                    break
                raw_payload = rec[3]
                if raw_payload is None:
                    tail_ok = False
                    break
                payload_bytes = (
                    bytes(raw_payload)
                    if isinstance(raw_payload, (bytes, bytearray, memoryview))
                    else str(raw_payload).encode("utf-8")
                )
                try:
                    parsed = orjson.loads(payload_bytes)
                except ValueError:
                    tail_ok = False
                    break
                if type(parsed) is not dict:
                    tail_ok = False
                    break
                t_ids.append(int(rec[0]))
                t_steps.append(int(rec[1]) if rec[1] is not None else 0)
                t_ts.append(str(rec[2]) if rec[2] is not None else "")
                t_metrics.append(parsed)
            if tail_ok and not prior_truncated:
                # All prior deferred rows were loaded; append the already-parsed
                # current batch in memory so large (>2048-row) batches drain to 0
                # pending rows without re-reading or re-parsing them from SQLite.
                t_ids.extend(int(rid_i) for rid_i in row_ids)
                t_steps.extend(int(st) for st in steps)
                t_ts.extend(str(ts) for ts in timestamps)
                t_metrics.extend(metrics_list)
            if tail_ok and t_ids:
                chunk_rows, slices = _build_chunk_rows(
                    run_id, t_ids, t_steps, t_ts, t_metrics
                )
                if chunk_rows:
                    cursor.executemany(
                        """INSERT INTO vis_metric_chunks(
                            run_id, metric_key, first_id, last_id, min_step, max_step,
                            point_count, stat_count, stat_min, stat_max, stat_sum, codec, payload
                        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                        chunk_rows,
                    )
                    new_chunk_last_id = t_ids[-1]
                    new_chunk_batches = prev_chunk_batches + slices

    cursor.execute(
        """INSERT INTO vis_run_columnar_meta(
            run_id, last_metric_id, chunk_last_id, chunk_batches,
            row_count, total_bytes, mutation_seq, format_version
        ) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(run_id) DO UPDATE SET
            last_metric_id=excluded.last_metric_id,
            chunk_last_id=excluded.chunk_last_id,
            chunk_batches=excluded.chunk_batches,
            row_count=excluded.row_count,
            total_bytes=excluded.total_bytes,
            mutation_seq=excluded.mutation_seq,
            format_version=excluded.format_version""",
        (
            run_id,
            new_last_id,
            new_chunk_last_id,
            new_chunk_batches,
            prev_rows + n_rows,
            prev_bytes + batch_bytes,
            mut_seq,
            COLUMNAR_FORMAT_VERSION,
        ),
    )


def _run_is_active(cursor: sqlite3.Cursor, run_id: str) -> bool:
    """Return True when `vis_run_state` exists and currently marks `run_id` as running."""
    if (
        cursor.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_run_state'"
        ).fetchone()
        is None
    ):
        return False
    row = cursor.execute(
        "SELECT status FROM vis_run_state WHERE run_id=?", (run_id,)
    ).fetchone()
    return row is not None and row[0] == "running"


def plan_run_materialization(
    conn: sqlite3.Connection,
    run_id: str,
    *,
    min_active_tail_rows: int = 0,
) -> dict[str, Any] | None:
    """Inspect a run read-only and decide whether background columnar materialization is needed.

    When `min_active_tail_rows > 0`, already-columnar runs that are still `running`
    defer small unchunked tails (`< min_active_tail_rows`) with `status="deferred"`
    so background materialization does not defeat write-time tail coalescing by
    slicing live 1-2 row appends into single-point chunks.
    """
    cursor = conn.cursor()
    mut_seq = _current_mutation_seq(cursor, run_id)
    if mut_seq is None:
        return None
    max_row = cursor.execute(
        "SELECT MAX(id) FROM metrics WHERE run_id=?", (run_id,)
    ).fetchone()
    actual_max_id = int(max_row[0] or 0) if max_row else 0
    if actual_max_id <= 0:
        return None
    if not has_columnar_tables(conn):
        return {
            "status": "rebuild",
            "after_id": 0,
            "keys_covered_id": 0,
            "mut_seq": mut_seq,
            "target_max_id": actual_max_id,
            "reset": False,
        }
    meta = cursor.execute(
        "SELECT last_metric_id, chunk_last_id, mutation_seq, format_version "
        "FROM vis_run_columnar_meta WHERE run_id=?",
        (run_id,),
    ).fetchone()
    if meta is None:
        return {
            "status": "rebuild",
            "after_id": 0,
            "keys_covered_id": 0,
            "mut_seq": mut_seq,
            "target_max_id": actual_max_id,
            "reset": False,
        }
    last_id = int(meta[0])
    chunk_last_id = int(meta[1])
    meta_mut = int(meta[2])
    meta_ver = int(meta[3])
    if (
        meta_mut == mut_seq
        and meta_ver == COLUMNAR_FORMAT_VERSION
        and chunk_last_id > 0
        and chunk_last_id <= last_id
    ):
        if chunk_last_id >= actual_max_id and last_id >= actual_max_id:
            return {
                "status": "complete",
                "after_id": chunk_last_id,
                "keys_covered_id": last_id,
                "mut_seq": mut_seq,
                "target_max_id": actual_max_id,
                "reset": False,
            }
        if min_active_tail_rows > 0 and _run_is_active(cursor, run_id):
            has_enough = (
                actual_max_id - chunk_last_id
            ) >= min_active_tail_rows and cursor.execute(
                "SELECT 1 FROM metrics WHERE run_id=? AND id>? "
                "ORDER BY id LIMIT 1 OFFSET ?",
                (run_id, chunk_last_id, min_active_tail_rows - 1),
            ).fetchone() is not None
            if not has_enough:
                return {
                    "status": "deferred",
                    "after_id": chunk_last_id,
                    "keys_covered_id": last_id,
                    "mut_seq": mut_seq,
                    "target_max_id": actual_max_id,
                    "reset": False,
                }
        # Resume directly from chunk_last_id (even when chunk_last_id < last_metric_id
        # after wide single-row appends) without rebuilding already-chunked history.
        return {
            "status": "resume",
            "after_id": chunk_last_id,
            "keys_covered_id": last_id,
            "mut_seq": mut_seq,
            "target_max_id": actual_max_id,
            "reset": False,
        }
    return {
        "status": "rebuild",
        "after_id": 0,
        "keys_covered_id": 0,
        "mut_seq": mut_seq,
        "target_max_id": actual_max_id,
        "reset": True,
    }


def plan_project_materialization(
    conn: sqlite3.Connection,
    *,
    min_active_tail_rows: int = 0,
    should_yield: Any = None,
) -> tuple[list[tuple[str, dict[str, Any]]], bool]:
    """Batch-plan columnar materialization for every metric run in O(1) SQL queries.

    Returns ``(run_plans, yielded)`` where ``run_plans`` is a sorted list of
    ``(run_id, plan)`` pairs matching ``plan_run_materialization`` semantics without
    issuing per-run SQLite queries across hundreds/thousands of runs.
    """
    cursor = conn.cursor()
    schema = {str(r[0]) for r in cursor.execute("SELECT name FROM sqlite_master")}
    required_mut = {
        "vis_metrics_mutations",
        "vis_metrics_mut_update",
        "vis_metrics_mut_delete",
        "vis_metrics_mut_backfill",
    }
    if not (required_mut <= schema):
        return [], False

    if should_yield is not None and should_yield():
        return [], True

    max_rows = [
        (str(r[0]), int(r[1] or 0))
        for r in cursor.execute(
            "SELECT run_id, MAX(id) FROM metrics GROUP BY run_id ORDER BY run_id"
        )
    ]
    if not max_rows:
        return [], False
    if should_yield is not None and should_yield():
        return [], True

    mut_seqs = {
        str(r[0]): int(r[1])
        for r in cursor.execute(
            "SELECT run_id, mutation_seq FROM vis_metrics_mutations"
        )
    }
    has_col = has_columnar_tables(conn)
    meta_by_run: dict[str, tuple[int, int, int, int]] = {}
    if has_col:
        meta_by_run = {
            str(r[0]): (int(r[1]), int(r[2]), int(r[3]), int(r[4]))
            for r in cursor.execute(
                "SELECT run_id, last_metric_id, chunk_last_id, mutation_seq, format_version "
                "FROM vis_run_columnar_meta"
            )
        }
    active_runs: set[str] = set()
    if min_active_tail_rows > 0 and "vis_run_state" in schema:
        active_runs = {
            str(r[0])
            for r in cursor.execute(
                "SELECT run_id FROM vis_run_state WHERE status='running'"
            )
        }

    plans: list[tuple[str, dict[str, Any]]] = []
    for rid, actual_max_id in max_rows:
        if should_yield is not None and should_yield():
            return [], True
        if actual_max_id <= 0:
            continue
        mut_seq = mut_seqs.get(rid, 0)
        if not has_col:
            plans.append(
                (
                    rid,
                    {
                        "status": "rebuild",
                        "after_id": 0,
                        "keys_covered_id": 0,
                        "mut_seq": mut_seq,
                        "target_max_id": actual_max_id,
                        "reset": False,
                    },
                )
            )
            continue
        meta = meta_by_run.get(rid)
        if meta is None:
            plans.append(
                (
                    rid,
                    {
                        "status": "rebuild",
                        "after_id": 0,
                        "keys_covered_id": 0,
                        "mut_seq": mut_seq,
                        "target_max_id": actual_max_id,
                        "reset": False,
                    },
                )
            )
            continue
        last_id, chunk_last_id, meta_mut, meta_ver = meta
        if (
            meta_mut == mut_seq
            and meta_ver == COLUMNAR_FORMAT_VERSION
            and chunk_last_id > 0
            and chunk_last_id <= last_id
        ):
            if chunk_last_id >= actual_max_id and last_id >= actual_max_id:
                plans.append(
                    (
                        rid,
                        {
                            "status": "complete",
                            "after_id": chunk_last_id,
                            "keys_covered_id": last_id,
                            "mut_seq": mut_seq,
                            "target_max_id": actual_max_id,
                            "reset": False,
                        },
                    )
                )
                continue
            if min_active_tail_rows > 0 and rid in active_runs:
                has_enough = (
                    actual_max_id - chunk_last_id
                ) >= min_active_tail_rows and cursor.execute(
                    "SELECT 1 FROM metrics WHERE run_id=? AND id>? "
                    "ORDER BY id LIMIT 1 OFFSET ?",
                    (rid, chunk_last_id, min_active_tail_rows - 1),
                ).fetchone() is not None
                if not has_enough:
                    plans.append(
                        (
                            rid,
                            {
                                "status": "deferred",
                                "after_id": chunk_last_id,
                                "keys_covered_id": last_id,
                                "mut_seq": mut_seq,
                                "target_max_id": actual_max_id,
                                "reset": False,
                            },
                        )
                    )
                    continue
            plans.append(
                (
                    rid,
                    {
                        "status": "resume",
                        "after_id": chunk_last_id,
                        "keys_covered_id": last_id,
                        "mut_seq": mut_seq,
                        "target_max_id": actual_max_id,
                        "reset": False,
                    },
                )
            )
            continue
        plans.append(
            (
                rid,
                {
                    "status": "rebuild",
                    "after_id": 0,
                    "keys_covered_id": 0,
                    "mut_seq": mut_seq,
                    "target_max_id": actual_max_id,
                    "reset": True,
                },
            )
        )
    return plans, False


def commit_materialized_batch(
    cursor: sqlite3.Cursor,
    run_id: str,
    *,
    expected_prev_last_id: int,
    expected_mut_seq: int,
    reset_existing: bool,
    batch_first_id: int,
    batch_last_id: int,
    batch_rows: int,
    batch_bytes: int,
    key_stats: dict[str, list[int]],
    chunk_rows: Sequence[tuple[Any, ...]],
    chunk_slices: int,
    expected_keys_covered_id: int | None = None,
    key_rows: int | None = None,
) -> bool:
    """Atomically commit one pre-packed columnar batch inside caller's write transaction.

    Re-checks mutation_seq, run existence, and contiguous cursor before writing so
    concurrent training appends, updates, or run deletes can never produce stale chunks.
    """
    if batch_rows <= 0:
        return False
    exp_keys_id = (
        expected_prev_last_id
        if expected_keys_covered_id is None
        else int(expected_keys_covered_id)
    )
    add_key_rows = batch_rows if key_rows is None else int(key_rows)
    cur_mut = _current_mutation_seq(cursor, run_id)
    if cur_mut is None or cur_mut != expected_mut_seq:
        return False
    # Verify the run and batch boundary rows still exist (run was not deleted mid-flight).
    if (
        cursor.execute(
            "SELECT 1 FROM metrics WHERE run_id=? AND id=?", (run_id, batch_last_id)
        ).fetchone()
        is None
    ):
        return False
    ensure_schema(cursor)
    meta = cursor.execute(
        "SELECT last_metric_id, chunk_last_id, chunk_batches, row_count, total_bytes, "
        "mutation_seq, format_version "
        "FROM vis_run_columnar_meta WHERE run_id=?",
        (run_id,),
    ).fetchone()
    if reset_existing:
        if expected_prev_last_id != 0:
            return False
        # Do not clobber if another writer already materialized cleanly while we packed.
        if (
            meta is not None
            and int(meta[5]) == cur_mut
            and int(meta[6]) == COLUMNAR_FORMAT_VERSION
            and int(meta[1]) >= batch_last_id
        ):
            return False
        cursor.execute("DELETE FROM vis_metric_chunks WHERE run_id=?", (run_id,))
        cursor.execute("DELETE FROM vis_run_metric_keys WHERE run_id=?", (run_id,))
        cursor.execute("DELETE FROM vis_run_columnar_meta WHERE run_id=?", (run_id,))
        prev_last_metric_id = 0
        prev_chunk_batches = 0
        prev_rows = 0
        prev_bytes = 0
    elif expected_prev_last_id == 0:
        if meta is not None:
            return False
        # Guard against missing earlier rows when starting from scratch.
        earlier = cursor.execute(
            "SELECT 1 FROM metrics WHERE run_id=? AND id<? LIMIT 1",
            (run_id, batch_first_id),
        ).fetchone()
        if earlier is not None:
            return False
        prev_last_metric_id = 0
        prev_chunk_batches = 0
        prev_rows = 0
        prev_bytes = 0
    else:
        if (
            meta is None
            or int(meta[0]) != exp_keys_id
            or int(meta[1]) != expected_prev_last_id
            or int(meta[5]) != cur_mut
            or int(meta[6]) != COLUMNAR_FORMAT_VERSION
        ):
            return False
        prev_last_metric_id = int(meta[0])
        prev_chunk_batches = int(meta[2])
        prev_rows = int(meta[3])
        prev_bytes = int(meta[4])

    if key_stats:
        cursor.executemany(
            """INSERT INTO vis_run_metric_keys(
                run_id, metric_key, count, has_numeric, has_non_numeric
            ) VALUES(?,?,?,?,?)
            ON CONFLICT(run_id, metric_key) DO UPDATE SET
                count = vis_run_metric_keys.count + excluded.count,
                has_numeric = vis_run_metric_keys.has_numeric | excluded.has_numeric,
                has_non_numeric = vis_run_metric_keys.has_non_numeric | excluded.has_non_numeric""",
            [(run_id, k, info[0], info[1], info[2]) for k, info in key_stats.items()],
        )
    if chunk_rows:
        cursor.executemany(
            """INSERT INTO vis_metric_chunks(
                run_id, metric_key, first_id, last_id, min_step, max_step,
                point_count, stat_count, stat_min, stat_max, stat_sum, codec, payload
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            chunk_rows,
        )
    cursor.execute(
        """INSERT INTO vis_run_columnar_meta(
            run_id, last_metric_id, chunk_last_id, chunk_batches,
            row_count, total_bytes, mutation_seq, format_version
        ) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(run_id) DO UPDATE SET
            last_metric_id=excluded.last_metric_id,
            chunk_last_id=excluded.chunk_last_id,
            chunk_batches=excluded.chunk_batches,
            row_count=excluded.row_count,
            total_bytes=excluded.total_bytes,
            mutation_seq=excluded.mutation_seq,
            format_version=excluded.format_version""",
        (
            run_id,
            max(prev_last_metric_id, batch_last_id),
            batch_last_id,
            prev_chunk_batches + chunk_slices,
            prev_rows + add_key_rows,
            prev_bytes + batch_bytes,
            cur_mut,
            COLUMNAR_FORMAT_VERSION,
        ),
    )
    return True


def has_columnar_tables(conn: sqlite3.Connection) -> bool:
    if not conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_run_columnar_meta'"
    ).fetchone():
        return False
    cols = {row[1] for row in conn.execute("PRAGMA table_info(vis_run_columnar_meta)")}
    return "format_version" in cols


def read_run_catalog(
    conn: sqlite3.Connection, run_id: str, *, mut_seq: int
) -> tuple[int, int, int, dict[str, list[int]]] | None:
    """Return `(last_metric_id, row_count, total_bytes, keys_dict)` if valid, else None."""
    if not has_columnar_tables(conn):
        return None
    meta = conn.execute(
        "SELECT last_metric_id, row_count, total_bytes, mutation_seq, format_version "
        "FROM vis_run_columnar_meta WHERE run_id=?",
        (run_id,),
    ).fetchone()
    if (
        meta is None
        or int(meta[3]) != mut_seq
        or int(meta[0]) <= 0
        or int(meta[4]) != COLUMNAR_FORMAT_VERSION
    ):
        return None
    keys: dict[str, list[int]] = {}
    for row in conn.execute(
        "SELECT metric_key, count, has_numeric, has_non_numeric "
        "FROM vis_run_metric_keys WHERE run_id=?",
        (run_id,),
    ):
        keys[row[0]] = [int(row[1]), int(row[2]), int(row[3])]
    return int(meta[0]), int(meta[1]), int(meta[2]), keys


def read_run_columnar_info(
    conn: sqlite3.Connection, run_id: str, *, mut_seq: int
) -> tuple[int, int, int] | None:
    """Return `(chunk_last_id, row_count, key_count)` if columnar chunks are valid, else None."""
    if not has_columnar_tables(conn):
        return None
    meta = conn.execute(
        "SELECT chunk_last_id, row_count, mutation_seq, format_version "
        "FROM vis_run_columnar_meta WHERE run_id=?",
        (run_id,),
    ).fetchone()
    if (
        meta is None
        or int(meta[2]) != mut_seq
        or int(meta[0]) <= 0
        or int(meta[3]) != COLUMNAR_FORMAT_VERSION
    ):
        return None
    key_count = int(
        conn.execute(
            "SELECT COUNT(*) FROM vis_run_metric_keys WHERE run_id=?", (run_id,)
        ).fetchone()[0]
    )
    return int(meta[0]), int(meta[1]), key_count


def read_chunk_watermark(conn: sqlite3.Connection, run_id: str, *, mut_seq: int) -> int:
    """Return contiguous `chunk_last_id` if columnar chunks are valid for `run_id`, else 0."""
    if not has_columnar_tables(conn):
        return 0
    meta = conn.execute(
        "SELECT chunk_last_id, mutation_seq, format_version "
        "FROM vis_run_columnar_meta WHERE run_id=?",
        (run_id,),
    ).fetchone()
    if (
        meta is None
        or int(meta[1]) != mut_seq
        or int(meta[2]) != COLUMNAR_FORMAT_VERSION
    ):
        return 0
    return int(meta[0])


def read_chunks_raw(
    conn: sqlite3.Connection,
    run_id: str,
    keys: Iterable[str] | None,
    *,
    after_id: int = 0,
    max_id: int | None = None,
    step_lo: float | None = None,
    step_hi: float | None = None,
) -> dict[
    str, list[tuple[int, int, int, int, float | None, float | None, float, int, bytes]]
]:
    """Fetch matching raw chunk rows grouped by `metric_key` in `first_id` order."""
    clauses: list[str] = ["run_id=?"]
    params: list[Any] = [run_id]
    if keys is not None:
        key_list = sorted(set(keys))
        if not key_list:
            return {}
        placeholders = ",".join("?" for _ in key_list)
        clauses.append(f"metric_key IN ({placeholders})")
        params.extend(key_list)
    if after_id > 0:
        clauses.append("last_id>?")
        params.append(after_id)
    if max_id is not None:
        clauses.append("first_id<=?")
        params.append(max_id)
    if step_lo is not None:
        clauses.append("max_step>=?")
        params.append(math.floor(step_lo))
    if step_hi is not None:
        clauses.append("min_step<=?")
        params.append(math.ceil(step_hi))
    where = " AND ".join(clauses)
    out: dict[
        str,
        list[tuple[int, int, int, int, float | None, float | None, float, int, bytes]],
    ] = {}
    for row in conn.execute(
        "SELECT metric_key, first_id, last_id, point_count, stat_count, "
        "stat_min, stat_max, stat_sum, codec, payload "
        f"FROM vis_metric_chunks WHERE {where} ORDER BY metric_key, first_id",
        params,
    ):
        out.setdefault(row[0], []).append(
            (
                int(row[1]),
                int(row[2]),
                int(row[3]),
                int(row[4]),
                row[5],
                row[6],
                float(row[7]),
                int(row[8]),
                row[9],
            )
        )
    return out


def read_chunk_stats_up_to(
    conn: sqlite3.Connection,
    run_id: str,
    keys: Iterable[str],
    *,
    max_last_id: int,
) -> dict[str, tuple[int, float | None, float | None, float]]:
    """Aggregate precomputed chunk stats for chunks completely at or before `max_last_id`."""
    key_list = sorted(set(keys))
    if not key_list or max_last_id <= 0:
        return {}
    placeholders = ",".join("?" for _ in key_list)
    out: dict[str, tuple[int, float | None, float | None, float]] = {}
    for row in conn.execute(
        "SELECT metric_key, SUM(stat_count), MIN(stat_min), MAX(stat_max), SUM(stat_sum) "
        f"FROM vis_metric_chunks WHERE run_id=? AND metric_key IN ({placeholders}) "
        "AND last_id<=? GROUP BY metric_key",
        [run_id, *key_list, max_last_id],
    ):
        cnt = int(row[1] or 0)
        out[row[0]] = (
            cnt,
            float(row[2]) if cnt > 0 and row[2] is not None else None,
            float(row[3]) if cnt > 0 and row[3] is not None else None,
            float(row[4] or 0.0),
        )
    return out


def decode_point_value(raw_val: Any, tag: int) -> tuple[Any, str | None]:
    if tag == _TAG_FLOAT:
        return float(raw_val), None
    if tag == _TAG_INT:
        return int(raw_val), None
    if tag == _TAG_NONE:
        return None, None
    return None, _TAG_TO_NONFINITE.get(tag)


def lookup_timestamps(
    conn: sqlite3.Connection, record_ids: Iterable[int]
) -> dict[int, str]:
    """Look up ISO timestamp strings by primary key for only the sampled output points."""
    unique_ids = sorted(set(record_ids))
    if not unique_ids:
        return {}
    out: dict[int, str] = {}
    for start in range(0, len(unique_ids), 500):
        batch = unique_ids[start : start + 500]
        marks = ",".join("?" for _ in batch)
        for row in conn.execute(
            f"SELECT id, timestamp FROM metrics WHERE id IN ({marks})",
            batch,
        ):
            out[int(row[0])] = str(row[1]) if row[1] is not None else ""
    return out


def lookup_producers(
    conn: sqlite3.Connection, run_id: str, record_ids: Iterable[int]
) -> dict[int, str]:
    """Look up producer_id by metric record id for only the sampled output points."""
    unique_ids = sorted(set(record_ids))
    if not unique_ids:
        return {}
    out: dict[int, str] = {}
    for start in range(0, len(unique_ids), 500):
        batch = unique_ids[start : start + 500]
        marks = ",".join("?" for _ in batch)
        for row in conn.execute(
            "SELECT m.id, p.producer_id FROM metrics AS m "
            "JOIN vis_metric_producers AS p "
            "ON p.log_id = m.log_id AND p.run_id = m.run_id "
            f"WHERE m.run_id = ? AND m.id IN ({marks})",
            [run_id, *batch],
        ):
            if row[1] is not None:
                out[int(row[0])] = str(row[1])
    return out
