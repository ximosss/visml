"""Committed-fact metric summary reducer and manual-override ledger (A0).

The SDK checkpoints projections independently of the native fact transaction.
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
from visml.facts import ensure_mutation_tracker, tracked_schema
from visml.storage import digest, dumps

__all__ = [
    "summary_at_snapshot",
    "summary_at_snapshot_with_checkpoint",
    "publish_summary_checkpoints",
    "resume_summary",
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
            deleted_keys TEXT NOT NULL DEFAULT '[]', mutation_seq INTEGER NOT NULL DEFAULT -1
        )"""
    )

    if not _has_sequence(conn):
        # A pre-upgrade cursor has no proof of historical coverage.
        conn.execute(
            "ALTER TABLE vis_committed_summaries ADD COLUMN mutation_seq INTEGER NOT NULL DEFAULT -1"
        )
    ensure_mutation_tracker(conn)


def _has_sequence(conn):
    return any(
        row[1] == "mutation_seq"
        for row in conn.execute("PRAGMA table_info(vis_committed_summaries)")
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
        if reducer in ("min", "max", "mean"):
            if (
                isinstance(value, (int, float))
                and not isinstance(value, bool)
                and math.isfinite(value)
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
                    entry["sum"] / entry["count"]
                    if reducer == "mean"
                    else entry[reducer]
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


def _load_or_advance(
    conn: sqlite3.Connection,
    run_id: str,
    *,
    metric_defs: dict[str, Any],
    is_shared: bool,
    manual_override: dict[str, Any] | None = None,
    deleted_override: set[str] | None = None,
    merge_manual: bool = False,
    persist: bool = True,
    legacy: dict[str, Any] | None = None,
    external_checkpoint: dict[str, Any] | None = None,
    run_revision: int = 0,
    run_generation: int = 0,
):
    """Fold one snapshot. The cursor and accumulator are a single checkpoint.

    The mutation counter invalidates non-append edits, including deletion of
    a nonterminal row. Reads may see a newer fact tail than the last SDK flush.
    """
    if persist:
        ensure_committed_summary_table(conn)
    defs_hash = digest(metric_defs)
    existing = conn.execute(
        "SELECT * FROM vis_committed_summaries WHERE run_id=?", (run_id,)
    ).fetchone()
    tracker_ok = persist or (bool(tracked_schema(conn)) and _has_sequence(conn))
    mutation = (
        conn.execute(
            "SELECT mutation_seq FROM vis_metrics_mutations WHERE run_id=?", (run_id,)
        ).fetchone()
        if tracker_ok
        else None
    )
    seq = int(mutation[0]) if mutation else 0
    manual_summary = json.loads(existing["manual_summary"]) if existing else {}
    deleted_keys = set(json.loads(existing["deleted_keys"])) if existing else set()
    last_rowid = 0
    auto_summary: dict[str, Any] = {}
    stats: dict[str, dict[str, Any]] = {}
    reused_checkpoint = False
    used_external = False
    if (
        tracker_ok
        and existing
        and "mutation_seq" in existing.keys()
        and existing["mutation_seq"] == seq
        and existing["defs_hash"] == defs_hash
    ):
        last_rowid = existing["last_rowid"]
        auto_summary = json.loads(existing["auto_summary"])
        stats = json.loads(existing["stats"])
        reused_checkpoint = True
    exact_external = False
    if (
        not persist
        and tracker_ok
        and external_checkpoint is not None
        and external_checkpoint.get("generation") == run_generation
        and external_checkpoint.get("mutation_seq") == seq
        and external_checkpoint.get("defs_hash") == defs_hash
        and int(external_checkpoint.get("revision", -1)) <= run_revision
        and (
            not reused_checkpoint
            or int(external_checkpoint.get("last_rowid", 0)) > last_rowid
        )
    ):
        last_rowid = int(external_checkpoint["last_rowid"])
        auto_summary = dict(external_checkpoint["auto_summary"])
        stats = {k: dict(v) for k, v in external_checkpoint["stats"].items()}
        reused_checkpoint = True
        used_external = True
        exact_external = (
            run_revision > 0
            and int(external_checkpoint.get("revision", -1)) == run_revision
        )
    compiled_defs = compile_definitions(metric_defs)
    rows_folded = 0
    if not exact_external:
        for row_id, raw in conn.execute(
            "SELECT id,metrics FROM metrics WHERE run_id=? AND id>? ORDER BY id",
            (run_id, last_rowid),
        ):
            last_rowid = int(row_id)
            rows_folded += 1
            try:
                payload = orjson.loads(raw)
            except orjson.JSONDecodeError:
                continue
            if isinstance(payload, dict):
                _fold_payload(
                    payload,
                    compiled_defs=compiled_defs,
                    is_shared=is_shared,
                    auto_summary=auto_summary,
                    stats=stats,
                )
    if existing is None and legacy:
        # Old databases lack key provenance. Preserve custom values, including
        # overrides distinct from their reconstructed automatic values.
        manual_summary = {
            k: v
            for k, v in legacy.items()
            if k not in auto_summary or auto_summary[k] != v
        }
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

    if persist:
        conn.execute(
            """INSERT INTO vis_committed_summaries(
                run_id,last_rowid,defs_hash,auto_summary,stats,manual_summary,deleted_keys,mutation_seq
            ) VALUES(?,?,?,?,?,?,?,?)
            ON CONFLICT(run_id) DO UPDATE SET
                last_rowid=excluded.last_rowid, defs_hash=excluded.defs_hash,
                auto_summary=excluded.auto_summary, stats=excluded.stats,
                manual_summary=excluded.manual_summary, deleted_keys=excluded.deleted_keys,
                mutation_seq=excluded.mutation_seq""",
            (
                run_id,
                last_rowid,
                defs_hash,
                dumps(auto_summary),
                dumps(stats),
                dumps(manual_summary),
                dumps(sorted(deleted_keys)),
                seq,
            ),
        )

    merged_summary = _merge_summary(
        auto_summary, manual_summary, deleted_keys, is_shared=is_shared
    )
    projected_stats = _project_reducer_state(stats, is_shared=is_shared)
    checkpoint: dict[str, Any] | None = None
    if (
        not persist
        and tracker_ok
        and existing is not None
        and (rows_folded > 0 or not reused_checkpoint)
        and (rows_folded > 0 or not used_external)
    ):
        checkpoint = {
            "run_id": run_id,
            "generation": run_generation,
            "revision": run_revision,
            "last_rowid": last_rowid,
            "defs_hash": defs_hash,
            "auto_summary": auto_summary,
            "stats": stats,
            "mutation_seq": seq,
            "prev_last_rowid": int(existing["last_rowid"]),
            "prev_mutation_seq": int(existing["mutation_seq"]),
        }
    return (
        merged_summary,
        projected_stats,
        set(manual_summary),
        deleted_keys,
        checkpoint,
    )


def resume_summary(conn, previous):
    """Migrate per run, even when another run already created the ledger."""
    merged, stats, manual_keys, deleted_keys, _ = _load_or_advance(
        conn,
        previous["run_id"],
        metric_defs=json.loads(previous["metric_defs"]),
        is_shared=previous["source"] == "sdk-shared",
        legacy=json.loads(previous["summary"]),
    )
    return merged, stats, manual_keys, deleted_keys


def summary_at_snapshot_with_checkpoint(
    conn,
    state,
    *,
    external_checkpoint: dict[str, Any] | None = None,
    run_revision: int = 0,
    run_generation: int = 0,
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    """Read summary at the caller's pinned snapshot and return an optional sidecar checkpoint."""
    if (
        state.get("source") not in ("sdk", "sdk-shared")
        or not conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_committed_summaries'"
        ).fetchone()
    ):
        return orjson.loads(state.get("summary", "{}")), None
    if not conn.execute(
        "SELECT 1 FROM vis_committed_summaries WHERE run_id=?", (state["run_id"],)
    ).fetchone():
        return orjson.loads(state["summary"]), None
    raw_defs = state["metric_defs"]
    merged, _, _, _, checkpoint = _load_or_advance(
        conn,
        state["run_id"],
        metric_defs=orjson.loads(raw_defs),
        is_shared=state["source"] == "sdk-shared",
        persist=False,
        external_checkpoint=external_checkpoint,
        run_revision=run_revision,
        run_generation=run_generation,
    )
    if checkpoint is not None:
        checkpoint["raw_metric_defs"] = raw_defs
    return merged, checkpoint


def summary_at_snapshot(conn, state):
    """Strict catalog and comparison reads share the caller's pinned snapshot."""
    merged, _ = summary_at_snapshot_with_checkpoint(conn, state)
    return merged


def publish_summary_checkpoints(
    conn: sqlite3.Connection, checkpoints: list[dict[str, Any]]
) -> int:
    """Advance stale auto-summary cursors with strict CAS without touching manual overrides."""
    if not checkpoints or not tracked_schema(conn) or not _has_sequence(conn):
        return 0
    updated = 0
    for cp in checkpoints:
        cur = conn.execute(
            """UPDATE vis_committed_summaries
            SET last_rowid=?, defs_hash=?, auto_summary=?, stats=?, mutation_seq=?
            WHERE run_id=?
              AND last_rowid=?
              AND mutation_seq=?
              AND ? = COALESCE((SELECT mutation_seq FROM vis_metrics_mutations WHERE run_id=?), 0)
              AND EXISTS (
                  SELECT 1 FROM vis_run_state WHERE run_id=? AND metric_defs=?
              )""",
            (
                cp["last_rowid"],
                cp["defs_hash"],
                dumps(cp["auto_summary"]),
                dumps(cp["stats"]),
                cp["mutation_seq"],
                cp["run_id"],
                cp["prev_last_rowid"],
                cp["prev_mutation_seq"],
                cp["mutation_seq"],
                cp["run_id"],
                cp["run_id"],
                cp["raw_metric_defs"],
            ),
        )
        updated += cur.rowcount
    return updated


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
    merged_summary, projected_stats, _, _, _ = _load_or_advance(
        conn,
        run_id,
        metric_defs=metric_defs,
        is_shared=is_shared,
        manual_override=manual_summary,
        deleted_override=deleted_keys,
        merge_manual=merge_manual,
    )
    return merged_summary, projected_stats
