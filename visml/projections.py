"""Static declaration of Vis-ML run-scoped tables and derived projections.

Layer-0 manifest with zero imports from storage, tracking, tables, or trackio.
Cold processes (CLI, SDK, direct Trackio delete_run) load this exact manifest
without needing to import business or projection modules first.
"""

from __future__ import annotations

import sqlite3
from collections.abc import Callable, Iterable
from dataclasses import dataclass


@dataclass(frozen=True)
class ProjectionSpec:
    """Declarative cleanup rule for a run-scoped derived projection table."""

    table: str
    owner: str
    generation: int = 1
    legacy: bool = False
    run_id_column: str = "run_id"


# Factual / domain tables owned by storage migrations and fact change trackers.
FACT_RUN_TABLES: tuple[str, ...] = (
    "vis_group_runs",
    "vis_metric_origins",
    "vis_run_state",
    "vis_data_revisions",
    "vis_run_attempts",
    "vis_imports",
    "vis_shared_state",
    "vis_run_producers",
    "vis_metric_producers",
    "vis_episodes",
    "vis_import_jobs",
    "vis_resource_imports",
    "vis_resources",
    "vis_metrics_mutations",
    "vis_metrics_replace_probe",
    "vis_metrics_replace_id_probe",
    "vis_table_revisions",
    "vis_committed_summaries",
)

# Canonical single source of truth for all derived run-scoped projection tables
# (current generations + legacy tables retained for safe cleanup of old DBs).
DERIVED_PROJECTIONS: tuple[ProjectionSpec, ...] = (
    # Legacy v1 series cache, still cleaned on delete
    ProjectionSpec(
        "vis_series_cache", owner="metric_projection", generation=1, legacy=True
    ),
    ProjectionSpec(
        "vis_series_cache_runs", owner="metric_projection", generation=1, legacy=True
    ),
    # v2 was stored in the source database. v3 is disposable and external.
    ProjectionSpec(
        "vis_series_proj_v2_points",
        owner="metric_projection",
        generation=2,
        legacy=True,
    ),
    ProjectionSpec(
        "vis_series_proj_v2_runs", owner="metric_projection", generation=2, legacy=True
    ),
    # Write-time columnar key catalog & binary scalar chunks
    ProjectionSpec("vis_run_columnar_meta", owner="columnar", generation=1),
    ProjectionSpec("vis_run_metric_keys", owner="columnar", generation=1),
    ProjectionSpec("vis_metric_chunks", owner="columnar", generation=1),
    # Legacy project-DB run catalog & aggregation projections (moved to .visml-cache/query-v1-*.sqlite)
    ProjectionSpec("vis_run_catalog_meta", owner="tracking", generation=1, legacy=True),
    ProjectionSpec("vis_run_catalog_keys", owner="tracking", generation=1, legacy=True),
    ProjectionSpec("vis_run_agg_meta", owner="tracking", generation=1, legacy=True),
    # Legacy project-DB table projections (moved to .visml-cache/samples-v1-*.sqlite)
    ProjectionSpec("vis_run_table_catalog", owner="tables", generation=1, legacy=True),
    ProjectionSpec("vis_run_table_meta", owner="tables", generation=1, legacy=True),
    ProjectionSpec("vis_table_rows", owner="tables", generation=1, legacy=True),
    ProjectionSpec("vis_table_key_columns", owner="tables", generation=1, legacy=True),
    ProjectionSpec("vis_table_summary_runs", owner="tables", generation=1, legacy=True),
)

# Project-level derived caches cleared whenever a run is deleted.
PROJECT_CACHE_TABLES: tuple[str, ...] = ("vis_query_cache",)

# Current algorithm/format generation for series projections (A1).
SERIES_PROJECTION_GENERATION = 3


def declared_run_tables() -> tuple[str, ...]:
    """Return every declared run-scoped table (factual + derived) in cleanup order."""
    seen: set[str] = set()
    ordered: list[str] = []
    for table in (*FACT_RUN_TABLES, *(spec.table for spec in DERIVED_PROJECTIONS)):
        if table not in seen:
            seen.add(table)
            ordered.append(table)
    return tuple(ordered)


def cleanup_run_tables(
    cursor: sqlite3.Cursor,
    run_id: str,
    *,
    extra_tables: Iterable[str] = (),
    hooks: Iterable[Callable[[sqlite3.Cursor, str, set[str]], None]] = (),
) -> None:
    """Delete run-scoped factual and derived projection rows inside caller's transaction.

    Missing tables (e.g. legacy or lazily-created projections not yet initialized in
    this database) are safely skipped. Any error deleting from an existing table
    propagates so the caller rolls back the transaction cleanly.
    """
    existing = {
        row[0]
        for row in cursor.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }
    specs_by_table = {spec.table: spec for spec in DERIVED_PROJECTIONS}
    ordered: list[str] = list(declared_run_tables())
    for table in extra_tables:
        if table not in ordered:
            ordered.append(table)

    for table in ordered:
        if table in existing:
            spec = specs_by_table.get(table)
            col = spec.run_id_column if spec is not None else "run_id"
            cursor.execute(f"DELETE FROM {table} WHERE {col}=?", (run_id,))

    # Bump per-run instance generation if tracked, so recreating the same run_id
    # never matches stale projections or in-memory caches.
    if "vis_run_instances" in existing:
        cursor.execute(
            "INSERT INTO vis_run_instances(run_id, generation) VALUES(?, 1) "
            "ON CONFLICT(run_id) DO UPDATE SET generation = generation + 1",
            (run_id,),
        )

    for hook in hooks:
        hook(cursor, run_id, existing)

    for cache_table in PROJECT_CACHE_TABLES:
        if cache_table in existing:
            cursor.execute(f"DELETE FROM {cache_table}")


def ensure_mutation_tracker(conn) -> None:
    """Install historical change counters on `metrics` without altering migrations."""
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_metrics_mutations("
        "run_id TEXT PRIMARY KEY, mutation_seq INTEGER NOT NULL) WITHOUT ROWID"
    )
    # Explicit insertions into a hole in historical IDs are not append-only.
    # MAX(id) here is the table's rightmost rowid, independent of run length.
    conn.execute(
        "CREATE TRIGGER IF NOT EXISTS vis_metrics_mut_backfill "
        "AFTER INSERT ON metrics WHEN NEW.id < (SELECT MAX(id) FROM metrics) BEGIN "
        "INSERT INTO vis_metrics_mutations(run_id, mutation_seq) VALUES(NEW.run_id, 1) "
        "ON CONFLICT(run_id) DO UPDATE SET mutation_seq = mutation_seq + 1; END"
    )
    conn.execute(
        "CREATE TRIGGER IF NOT EXISTS vis_metrics_mut_update "
        "AFTER UPDATE ON metrics BEGIN "
        "INSERT INTO vis_metrics_mutations(run_id, mutation_seq) VALUES(OLD.run_id, 1) "
        "ON CONFLICT(run_id) DO UPDATE SET mutation_seq = mutation_seq + 1; "
        "INSERT INTO vis_metrics_mutations(run_id, mutation_seq) VALUES(NEW.run_id, 1) "
        "ON CONFLICT(run_id) DO UPDATE SET mutation_seq = mutation_seq + 1; "
        "END"
    )
    conn.execute(
        "CREATE TRIGGER IF NOT EXISTS vis_metrics_mut_delete "
        "AFTER DELETE ON metrics BEGIN "
        "INSERT INTO vis_metrics_mutations(run_id, mutation_seq) VALUES(OLD.run_id, 1) "
        "ON CONFLICT(run_id) DO UPDATE SET mutation_seq = mutation_seq + 1; "
        "END"
    )
    # Detect external `INSERT OR REPLACE` even when PRAGMA recursive_triggers=OFF:
    # BEFORE INSERT records an active PK/(run_id,log_id) conflict; AFTER INSERT only
    # fires if the row was actually replaced (INSERT OR IGNORE never fires AFTER INSERT).
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_metrics_replace_probe("
        "run_id TEXT NOT NULL, log_id TEXT NOT NULL, "
        "PRIMARY KEY(run_id, log_id)) WITHOUT ROWID"
    )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_metrics_replace_id_probe("
        "metric_id INTEGER PRIMARY KEY, run_id TEXT NOT NULL) WITHOUT ROWID"
    )
    conn.execute(
        "CREATE TRIGGER IF NOT EXISTS vis_metrics_mut_pre_replace_log "
        "BEFORE INSERT ON metrics "
        "WHEN NEW.log_id IS NOT NULL "
        "AND EXISTS(SELECT 1 FROM metrics WHERE run_id = NEW.run_id AND log_id = NEW.log_id) "
        "BEGIN "
        "INSERT OR IGNORE INTO vis_metrics_replace_probe(run_id, log_id) "
        "VALUES(NEW.run_id, NEW.log_id); "
        "END"
    )
    conn.execute(
        "CREATE TRIGGER IF NOT EXISTS vis_metrics_mut_pre_replace_id "
        "BEFORE INSERT ON metrics "
        "WHEN NEW.id IS NOT NULL AND EXISTS(SELECT 1 FROM metrics WHERE id = NEW.id) "
        "BEGIN "
        "INSERT OR REPLACE INTO vis_metrics_replace_id_probe(metric_id, run_id) "
        "SELECT id, run_id FROM metrics WHERE id = NEW.id; "
        "END"
    )
    conn.execute(
        "CREATE TRIGGER IF NOT EXISTS vis_metrics_mut_post_replace "
        "AFTER INSERT ON metrics "
        "WHEN (NEW.log_id IS NOT NULL "
        "AND EXISTS(SELECT 1 FROM vis_metrics_replace_probe WHERE run_id = NEW.run_id AND log_id = NEW.log_id)) "
        "OR EXISTS(SELECT 1 FROM vis_metrics_replace_id_probe WHERE metric_id = NEW.id) "
        "BEGIN "
        "INSERT INTO vis_metrics_mutations(run_id, mutation_seq) VALUES(NEW.run_id, 1) "
        "ON CONFLICT(run_id) DO UPDATE SET mutation_seq = mutation_seq + 1; "
        "INSERT INTO vis_metrics_mutations(run_id, mutation_seq) "
        "SELECT run_id, 1 FROM vis_metrics_replace_id_probe "
        "WHERE metric_id = NEW.id AND run_id != NEW.run_id "
        "ON CONFLICT(run_id) DO UPDATE SET mutation_seq = mutation_seq + 1; "
        "DELETE FROM vis_metrics_replace_probe WHERE run_id = NEW.run_id AND log_id = NEW.log_id; "
        "DELETE FROM vis_metrics_replace_id_probe WHERE metric_id = NEW.id; "
        "END"
    )


def ensure_table_change_tracker(conn) -> None:
    """Install table/media-only change counters on `metrics` without altering migrations.

    Fires only on INSERT/UPDATE/DELETE touching rows whose JSON payload contains `"_type"`
    (Trackio Tables, Images, Audio, Video), so pure scalar appends do not invalidate table caches.
    """
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_table_revisions("
        "run_id TEXT PRIMARY KEY, revision INTEGER NOT NULL) WITHOUT ROWID"
    )
    conn.execute(
        "CREATE TRIGGER IF NOT EXISTS vis_metrics_tbl_insert "
        "AFTER INSERT ON metrics WHEN instr(NEW.metrics, '\"_type\"') > 0 BEGIN "
        "INSERT INTO vis_table_revisions(run_id, revision) VALUES(NEW.run_id, 1) "
        "ON CONFLICT(run_id) DO UPDATE SET revision = revision + 1; "
        "END"
    )
    conn.execute(
        "CREATE TRIGGER IF NOT EXISTS vis_metrics_tbl_update "
        "AFTER UPDATE ON metrics WHEN instr(OLD.metrics, '\"_type\"') > 0 "
        "OR instr(NEW.metrics, '\"_type\"') > 0 BEGIN "
        "INSERT INTO vis_table_revisions(run_id, revision) VALUES(OLD.run_id, 1) "
        "ON CONFLICT(run_id) DO UPDATE SET revision = revision + 1; "
        "INSERT INTO vis_table_revisions(run_id, revision) VALUES(NEW.run_id, 1) "
        "ON CONFLICT(run_id) DO UPDATE SET revision = revision + 1; "
        "END"
    )
    conn.execute(
        "CREATE TRIGGER IF NOT EXISTS vis_metrics_tbl_delete "
        "AFTER DELETE ON metrics WHEN instr(OLD.metrics, '\"_type\"') > 0 BEGIN "
        "INSERT INTO vis_table_revisions(run_id, revision) VALUES(OLD.run_id, 1) "
        "ON CONFLICT(run_id) DO UPDATE SET revision = revision + 1; "
        "END"
    )


def ensure_rollout_trackers(conn: sqlite3.Connection) -> None:
    """Only record change counters on the writer. No payload or index publication."""
    names = {
        r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }
    if "metrics" in names and {"run_id", "metrics"} <= {
        r[1] for r in conn.execute("PRAGMA table_info(metrics)")
    }:
        ensure_table_change_tracker(conn)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_trace_clock(id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, epoch INTEGER NOT NULL)"
    )
    conn.execute("INSERT OR IGNORE INTO vis_trace_clock VALUES(1,0,0)")
    for table in ("traces", "vis_episodes"):
        if table not in names:
            continue
        for event in ("insert", "update", "delete"):
            # Explicit historical rowids cannot be processed by a tail cursor.
            reset = (
                f"EXISTS(SELECT 1 FROM {table} WHERE rowid>NEW.rowid)"
                if event == "insert"
                else "1"
            )
            conn.execute(f"""CREATE TRIGGER IF NOT EXISTS vis_watch_{table}_{event}
                AFTER {event} ON {table} BEGIN
                UPDATE vis_trace_clock SET revision=revision+1,epoch=epoch+({reset}) WHERE id=1;
                END""")
