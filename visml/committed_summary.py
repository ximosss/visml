"""Committed-fact metric summary reducer and manual-override ledger (A0).

Layer-1 module depending only on ``visml.definitions`` and ``visml.storage``.
Separates three distinct progress states:
  1. Training-side instant ``run.summary`` (in-memory on Trackio Run).
  2. Committed facts in SQLite ``metrics`` (authoritative).
  3. Committed auto-summary derived strictly from actually inserted rows,
     combined with explicit user manual summary overrides.
"""

from __future__ import annotations

import json
import math
import sqlite3
from typing import Any

import orjson

from visml.definitions import compile_definitions, resolve_compiled_definition
from visml.storage import digest, dumps

__all__ = [
    "apply_committed_rows",
    "ensure_committed_summary_table",
    "filter_summary_values",
    "sync_committed_summary",
]


def filter_summary_values(values: dict[str, Any]) -> dict[str, Any]:
    """Exclude rich Trackio media/table/trace payloads from scalar summaries."""

    def _is_rich(value: Any) -> bool:
        if isinstance(value, dict):
            kind = value.get("_type")
            return (isinstance(kind, str) and kind.startswith("trackio.")) or any(
                _is_rich(item) for item in value.values()
            )
        if isinstance(value, (list, tuple)):
            return any(_is_rich(item) for item in value)
        return False

    return {key: value for key, value in values.items() if not _is_rich(value)}


def ensure_committed_summary_table(conn: sqlite3.Connection) -> None:
    conn.execute(
        """CREATE TABLE IF NOT EXISTS vis_committed_summaries(
            run_id TEXT PRIMARY KEY,
            last_rowid INTEGER NOT NULL DEFAULT 0,
            defs_hash TEXT NOT NULL DEFAULT '',
            auto_summary TEXT NOT NULL DEFAULT '{}',
            stats TEXT NOT NULL DEFAULT '{}',
            manual_summary TEXT NOT NULL DEFAULT '{}',
            deleted_keys TEXT NOT NULL DEFAULT '[]'
        )"""
    )


def _is_real_number(value: Any) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    )


def _fold_payload(
    payload: dict[str, Any],
    *,
    compiled_defs,
    is_shared: bool,
    auto_summary: dict[str, Any],
    stats: dict[str, dict[str, Any]],
) -> None:
    filtered = filter_summary_values(payload) if is_shared else payload
    for key, value in filtered.items():
        if key in ("_step", "_timestamp", "_runtime"):
            continue
        reducer = (
            resolve_compiled_definition(compiled_defs, key).get("summary") or "last"
        )
        if reducer == "none":
            auto_summary.pop(key, None)
            continue
        if (
            reducer in ("min", "max", "mean")
            and isinstance(value, (int, float))
            and not isinstance(value, bool)
        ):
            entry = stats.get(key)
            if entry is None:
                entry = {"count": 0, "sum": 0, "min": value, "max": value}
                stats[key] = entry
            entry["count"] += 1
            entry["sum"] += value
            entry["min"] = min(entry["min"], value)
            entry["max"] = max(entry["max"], value)
            auto_summary[key] = (
                entry["sum"] / entry["count"] if reducer == "mean" else entry[reducer]
            )
        else:
            auto_summary[key] = value


def _project_reducer_state(
    stats: dict[str, dict[str, Any]], *, is_shared: bool
) -> dict[str, dict[str, Any]]:
    if not is_shared:
        return stats
    return {
        key: {"count": entry["count"], "sum": entry["sum"]}
        for key, entry in stats.items()
    }


def _merge_summary(
    auto_summary: dict[str, Any],
    manual_summary: dict[str, Any],
    deleted_keys: set[str],
    *,
    is_shared: bool,
) -> dict[str, Any]:
    merged = {k: v for k, v in auto_summary.items() if k not in deleted_keys}
    merged.update(manual_summary)
    if is_shared:
        merged = filter_summary_values(merged)
    return merged


def _rebuild_from_facts(
    conn: sqlite3.Connection,
    run_id: str,
    *,
    compiled_defs,
    is_shared: bool,
) -> tuple[int, dict[str, Any], dict[str, dict[str, Any]]]:
    auto_summary: dict[str, Any] = {}
    stats: dict[str, dict[str, Any]] = {}
    last_rowid = 0
    rows = conn.execute(
        "SELECT id, metrics FROM metrics WHERE run_id=? ORDER BY id",
        (run_id,),
    )
    for row in rows:
        last_rowid = int(row[0])
        raw = row[1]
        if not raw:
            continue
        try:
            payload = orjson.loads(raw)
        except Exception:
            continue
        if isinstance(payload, dict):
            _fold_payload(
                payload,
                compiled_defs=compiled_defs,
                is_shared=is_shared,
                auto_summary=auto_summary,
                stats=stats,
            )
    return last_rowid, auto_summary, stats


def _load_or_advance(
    conn: sqlite3.Connection,
    run_id: str,
    *,
    metric_defs: dict[str, Any],
    is_shared: bool,
    new_rows: list[tuple[int, Any]] | None = None,
    manual_override: dict[str, Any] | None = None,
    deleted_override: set[str] | None = None,
    merge_manual: bool = False,
) -> tuple[dict[str, Any], dict[str, dict[str, Any]], dict[str, Any]]:
    """Advance committed auto-summary inside caller's write transaction.

    Returns ``(merged_summary, projected_reducer_state, manual_summary)``.
    """
    ensure_committed_summary_table(conn)
    defs_hash = digest(metric_defs)
    compiled_defs = compile_definitions(metric_defs)
    existing = conn.execute(
        "SELECT last_rowid, defs_hash, auto_summary, stats, manual_summary, deleted_keys "
        "FROM vis_committed_summaries WHERE run_id=?",
        (run_id,),
    ).fetchone()

    if existing is None:
        # Cold or upgraded run: rebuild auto-summary strictly from committed metrics rows.
        last_rowid, auto_summary, stats = _rebuild_from_facts(
            conn, run_id, compiled_defs=compiled_defs, is_shared=is_shared
        )
        manual_summary: dict[str, Any] = {}
        deleted_keys: set[str] = set()
    else:
        prev_last_rowid = int(existing[0])
        prev_defs_hash = str(existing[1])
        auto_summary = json.loads(existing[2])
        stats = json.loads(existing[3])
        manual_summary = json.loads(existing[4])
        deleted_keys = set(json.loads(existing[5]))

        # Detect definition changes or historical rewrites/deletions.
        bounds = conn.execute(
            "SELECT COALESCE(MAX(id), 0), COUNT(*) FROM metrics WHERE run_id=?",
            (run_id,),
        ).fetchone()
        actual_max_id = int(bounds[0]) if bounds else 0

        if prev_defs_hash != defs_hash or actual_max_id < prev_last_rowid:
            last_rowid, auto_summary, stats = _rebuild_from_facts(
                conn, run_id, compiled_defs=compiled_defs, is_shared=is_shared
            )
        elif new_rows is not None and (
            not new_rows or int(new_rows[0][0]) > prev_last_rowid
        ):
            # Fast O(new_rows) incremental path when caller already fetched newly inserted rows.
            last_rowid = prev_last_rowid
            if new_rows and int(new_rows[0][0]) > prev_last_rowid:
                # Check whether any gap rows exist between prev_last_rowid and new_rows[0][0].
                first_new_id = int(new_rows[0][0])
                gap = conn.execute(
                    "SELECT id, metrics FROM metrics WHERE run_id=? AND id>? AND id<? ORDER BY id",
                    (run_id, prev_last_rowid, first_new_id),
                ).fetchall()
                for g_id, g_raw in gap:
                    last_rowid = int(g_id)
                    if g_raw:
                        try:
                            payload = orjson.loads(g_raw)
                        except Exception:
                            payload = None
                        if isinstance(payload, dict):
                            _fold_payload(
                                payload,
                                compiled_defs=compiled_defs,
                                is_shared=is_shared,
                                auto_summary=auto_summary,
                                stats=stats,
                            )
                for r_id, raw in new_rows:
                    last_rowid = int(r_id)
                    payload = raw if isinstance(raw, dict) else None
                    if payload is None and raw:
                        try:
                            payload = orjson.loads(raw)
                        except Exception:
                            payload = None
                    if isinstance(payload, dict):
                        _fold_payload(
                            payload,
                            compiled_defs=compiled_defs,
                            is_shared=is_shared,
                            auto_summary=auto_summary,
                            stats=stats,
                        )
        elif actual_max_id > prev_last_rowid:
            last_rowid = prev_last_rowid
            tail = conn.execute(
                "SELECT id, metrics FROM metrics WHERE run_id=? AND id>? ORDER BY id",
                (run_id, prev_last_rowid),
            ).fetchall()
            for r_id, raw in tail:
                last_rowid = int(r_id)
                if raw:
                    try:
                        payload = orjson.loads(raw)
                    except Exception:
                        payload = None
                    if isinstance(payload, dict):
                        _fold_payload(
                            payload,
                            compiled_defs=compiled_defs,
                            is_shared=is_shared,
                            auto_summary=auto_summary,
                            stats=stats,
                        )
        else:
            last_rowid = prev_last_rowid

    if manual_override is not None:
        if merge_manual:
            manual_summary = {**manual_summary, **manual_override}
        else:
            manual_summary = dict(manual_override)
    if deleted_override is not None:
        if merge_manual:
            deleted_keys.update(deleted_override)
        else:
            deleted_keys = set(deleted_override)

    # Any newly written manual key un-deletes that key.
    for key in manual_summary:
        deleted_keys.discard(key)

    conn.execute(
        """INSERT INTO vis_committed_summaries(
            run_id, last_rowid, defs_hash, auto_summary, stats, manual_summary, deleted_keys
        ) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(run_id) DO UPDATE SET
            last_rowid=excluded.last_rowid,
            defs_hash=excluded.defs_hash,
            auto_summary=excluded.auto_summary,
            stats=excluded.stats,
            manual_summary=excluded.manual_summary,
            deleted_keys=excluded.deleted_keys""",
        (
            run_id,
            last_rowid,
            defs_hash,
            dumps(auto_summary),
            dumps(stats),
            dumps(manual_summary),
            dumps(sorted(deleted_keys)),
        ),
    )

    merged_summary = _merge_summary(
        auto_summary, manual_summary, deleted_keys, is_shared=is_shared
    )
    projected_stats = _project_reducer_state(stats, is_shared=is_shared)
    return merged_summary, projected_stats, manual_summary


def apply_committed_rows(
    conn: sqlite3.Connection,
    run_id: str,
    inserted_rows: list[tuple[int, Any]],
) -> None:
    """Fold newly committed rows into ``vis_committed_summaries`` and ``vis_run_state``.

    Called inside the same SQLite write transaction as the ``metrics`` insert.
    No-op if ``vis_run_state`` does not exist for ``run_id`` or if no rows were
    actually inserted (e.g. duplicate ``log_id`` replay).
    """
    if not inserted_rows:
        return
    has_state_table = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_run_state'"
    ).fetchone()
    if not has_state_table:
        return
    row = conn.execute(
        "SELECT metric_defs, source FROM vis_run_state WHERE run_id=?",
        (run_id,),
    ).fetchone()
    if row is None:
        return
    source = str(row[1]) if row[1] else "sdk"
    if source == "wandb":
        # Historical imports preserve their imported summary directly.
        return
    metric_defs = json.loads(row[0]) if row[0] else {}
    is_shared = source == "sdk-shared"
    merged_summary, projected_stats, _ = _load_or_advance(
        conn,
        run_id,
        metric_defs=metric_defs,
        is_shared=is_shared,
        new_rows=inserted_rows,
    )
    conn.execute(
        "UPDATE vis_run_state SET summary=?, reducer_state=? WHERE run_id=?",
        (dumps(merged_summary), dumps(projected_stats), run_id),
    )


def sync_committed_summary(
    conn: sqlite3.Connection,
    run_id: str,
    *,
    metric_defs: dict[str, Any],
    is_shared: bool,
    manual_summary: dict[str, Any] | None = None,
    deleted_keys: set[str] | None = None,
    merge_manual: bool = False,
) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    """Synchronize committed auto-summary with explicit manual overrides in ``vis_run_state``."""
    merged_summary, projected_stats, _ = _load_or_advance(
        conn,
        run_id,
        metric_defs=metric_defs,
        is_shared=is_shared,
        manual_override=manual_summary,
        deleted_override=deleted_keys,
        merge_manual=merge_manual,
    )
    return merged_summary, projected_stats
