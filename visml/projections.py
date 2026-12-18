"""Static declaration of Vis-ML run-scoped tables and derived projections.

Layer-0 manifest with zero imports from storage, tracking, tables, or trackio.
Cold processes (CLI, SDK, direct Trackio delete_run, offline run_moves) load this
exact manifest without needing to import business or projection modules first.
"""

from __future__ import annotations

import sqlite3
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from typing import Literal

RunTableKind = Literal["upstream", "fact", "tracker", "derived"]
RunDeletePolicy = Literal["cascade", "upstream", "bump_generation", "keep"]
RunMovePolicy = Literal["copy", "copy_auto_id", "rebuild", "reject", "custom"]


@dataclass(frozen=True)
class RunTableSpec:
    """Single source of truth for a run-scoped table's delete and move lifecycle."""

    table: str
    owner: str
    kind: RunTableKind
    on_delete: RunDeletePolicy = "cascade"
    on_move: RunMovePolicy = "copy"
    run_id_column: str = "run_id"
    generation: int = 1
    legacy: bool = False


@dataclass(frozen=True)
class ProjectionSpec:
    """Declarative cleanup rule for a run-scoped derived projection table."""

    table: str
    owner: str
    generation: int = 1
    legacy: bool = False
    run_id_column: str = "run_id"


# Canonical single source of truth for EVERY run-scoped table in a project DB.
# Order of `copy` / `copy_auto_id` entries is parent-before-child so `run_moves`
# copies parents first and deletes children first (reversed) under FK enforcement.
RUN_TABLE_SPECS: tuple[RunTableSpec, ...] = (
    # Upstream Trackio factual tables (deleted by Trackio delete_run itself)
    RunTableSpec(
        "configs",
        owner="trackio",
        kind="upstream",
        on_delete="upstream",
        on_move="copy_auto_id",
    ),
    RunTableSpec(
        "metrics",
        owner="trackio",
        kind="upstream",
        on_delete="upstream",
        on_move="copy_auto_id",
    ),
    RunTableSpec(
        "system_metrics",
        owner="trackio",
        kind="upstream",
        on_delete="upstream",
        on_move="copy_auto_id",
    ),
    RunTableSpec(
        "alerts",
        owner="trackio",
        kind="upstream",
        on_delete="upstream",
        on_move="copy_auto_id",
    ),
    RunTableSpec(
        "traces", owner="trackio", kind="upstream", on_delete="upstream", on_move="copy"
    ),
    RunTableSpec(
        "run_artifact_links",
        owner="trackio",
        kind="upstream",
        on_delete="upstream",
        on_move="custom",
    ),
    RunTableSpec(
        "external_run_artifact_links",
        owner="trackio",
        kind="upstream",
        on_delete="upstream",
        on_move="custom",
    ),
    RunTableSpec(
        "pending_uploads",
        owner="trackio",
        kind="upstream",
        on_delete="upstream",
        on_move="reject",
    ),
    # Vis-ML factual domain tables (copied on move, cascaded on delete)
    RunTableSpec(
        "vis_run_state",
        owner="storage",
        kind="fact",
        on_delete="cascade",
        on_move="copy",
    ),
    RunTableSpec(
        "vis_metric_origins",
        owner="sdk",
        kind="fact",
        on_delete="cascade",
        on_move="copy",
    ),
    RunTableSpec(
        "vis_run_attempts",
        owner="sdk",
        kind="fact",
        on_delete="cascade",
        on_move="copy_auto_id",
    ),
    RunTableSpec(
        "vis_imports", owner="imports", kind="fact", on_delete="cascade", on_move="copy"
    ),
    RunTableSpec(
        "vis_shared_state",
        owner="shared",
        kind="fact",
        on_delete="cascade",
        on_move="copy",
    ),
    RunTableSpec(
        "vis_run_producers",
        owner="shared",
        kind="fact",
        on_delete="cascade",
        on_move="copy",
    ),
    RunTableSpec(
        "vis_metric_producers",
        owner="shared",
        kind="fact",
        on_delete="cascade",
        on_move="copy",
    ),
    RunTableSpec(
        "vis_episodes",
        owner="episodes",
        kind="fact",
        on_delete="cascade",
        on_move="copy",
    ),
    RunTableSpec(
        "vis_episode_payloads",
        owner="episodes",
        kind="fact",
        on_delete="cascade",
        on_move="copy",
    ),
    RunTableSpec(
        "vis_import_jobs",
        owner="import_jobs",
        kind="fact",
        on_delete="cascade",
        on_move="copy",
    ),
    RunTableSpec(
        "vis_resource_imports",
        owner="resources",
        kind="fact",
        on_delete="cascade",
        on_move="copy",
    ),
    RunTableSpec(
        "vis_resources",
        owner="resources",
        kind="fact",
        on_delete="cascade",
        on_move="copy",
    ),
    RunTableSpec(
        "vis_group_runs",
        owner="tracking",
        kind="fact",
        on_delete="cascade",
        on_move="custom",
    ),
    # Committed summaries preserve manual overrides via dedicated move handler, then clear source
    RunTableSpec(
        "vis_committed_summaries",
        owner="committed_summary",
        kind="fact",
        on_delete="cascade",
        on_move="rebuild",
    ),
    # Fact change trackers & move identity tables
    RunTableSpec(
        "vis_data_revisions",
        owner="storage",
        kind="tracker",
        on_delete="cascade",
        on_move="custom",
    ),
    RunTableSpec(
        "vis_metrics_mutations",
        owner="facts",
        kind="tracker",
        on_delete="cascade",
        on_move="rebuild",
    ),
    RunTableSpec(
        "vis_table_revisions",
        owner="tables",
        kind="tracker",
        on_delete="cascade",
        on_move="rebuild",
    ),
    RunTableSpec(
        "vis_table_record_ids",
        owner="tables",
        kind="tracker",
        on_delete="cascade",
        on_move="rebuild",
    ),
    RunTableSpec(
        "vis_trace_run_clocks",
        owner="trace_index",
        kind="tracker",
        on_delete="cascade",
        on_move="rebuild",
    ),
    RunTableSpec(
        "vis_run_instances",
        owner="storage",
        kind="tracker",
        on_delete="bump_generation",
        on_move="rebuild",
    ),
    RunTableSpec(
        "vis_run_redirects",
        owner="run_moves",
        kind="tracker",
        on_delete="keep",
        on_move="custom",
    ),
    RunTableSpec(
        "vis_move_identities",
        owner="run_moves",
        kind="tracker",
        on_delete="keep",
        on_move="custom",
    ),
    # Derived run-scoped projection tables (current + legacy retained for safe cleanup)
    RunTableSpec(
        "vis_series_cache",
        owner="metric_projection",
        kind="derived",
        on_delete="cascade",
        on_move="rebuild",
        generation=1,
        legacy=True,
    ),
    RunTableSpec(
        "vis_series_cache_runs",
        owner="metric_projection",
        kind="derived",
        on_delete="cascade",
        on_move="rebuild",
        generation=1,
        legacy=True,
    ),
    RunTableSpec(
        "vis_series_proj_v2_points",
        owner="metric_projection",
        kind="derived",
        on_delete="cascade",
        on_move="rebuild",
        generation=2,
        legacy=True,
    ),
    RunTableSpec(
        "vis_series_proj_v2_runs",
        owner="metric_projection",
        kind="derived",
        on_delete="cascade",
        on_move="rebuild",
        generation=2,
        legacy=True,
    ),
    RunTableSpec(
        "vis_run_columnar_meta",
        owner="columnar",
        kind="derived",
        on_delete="cascade",
        on_move="rebuild",
        generation=1,
    ),
    RunTableSpec(
        "vis_run_metric_keys",
        owner="columnar",
        kind="derived",
        on_delete="cascade",
        on_move="rebuild",
        generation=1,
    ),
    RunTableSpec(
        "vis_metric_chunks",
        owner="columnar",
        kind="derived",
        on_delete="cascade",
        on_move="rebuild",
        generation=1,
    ),
    RunTableSpec(
        "vis_run_catalog_meta",
        owner="tracking",
        kind="derived",
        on_delete="cascade",
        on_move="rebuild",
        generation=1,
        legacy=True,
    ),
    RunTableSpec(
        "vis_run_catalog_keys",
        owner="tracking",
        kind="derived",
        on_delete="cascade",
        on_move="rebuild",
        generation=1,
        legacy=True,
    ),
    RunTableSpec(
        "vis_run_agg_meta",
        owner="tracking",
        kind="derived",
        on_delete="cascade",
        on_move="rebuild",
        generation=1,
        legacy=True,
    ),
    RunTableSpec(
        "vis_run_table_catalog",
        owner="tables",
        kind="derived",
        on_delete="cascade",
        on_move="rebuild",
        generation=1,
        legacy=True,
    ),
    RunTableSpec(
        "vis_run_table_meta",
        owner="tables",
        kind="derived",
        on_delete="cascade",
        on_move="rebuild",
        generation=1,
        legacy=True,
    ),
    RunTableSpec(
        "vis_table_rows",
        owner="tables",
        kind="derived",
        on_delete="cascade",
        on_move="rebuild",
        generation=1,
        legacy=True,
    ),
    RunTableSpec(
        "vis_table_key_columns",
        owner="tables",
        kind="derived",
        on_delete="cascade",
        on_move="rebuild",
        generation=1,
        legacy=True,
    ),
    RunTableSpec(
        "vis_table_summary_runs",
        owner="tables",
        kind="derived",
        on_delete="cascade",
        on_move="rebuild",
        generation=1,
        legacy=True,
    ),
)

# Backwards-compatible views derived from RUN_TABLE_SPECS.
FACT_RUN_TABLES: tuple[str, ...] = tuple(
    spec.table
    for spec in RUN_TABLE_SPECS
    if spec.kind in ("fact", "tracker") and spec.on_delete == "cascade"
)

DERIVED_PROJECTIONS: tuple[ProjectionSpec, ...] = tuple(
    ProjectionSpec(
        table=spec.table,
        owner=spec.owner,
        generation=spec.generation,
        legacy=spec.legacy,
        run_id_column=spec.run_id_column,
    )
    for spec in RUN_TABLE_SPECS
    if spec.kind == "derived"
)

# Project-level derived caches cleared whenever a run is deleted.
PROJECT_CACHE_TABLES: tuple[str, ...] = ("vis_query_cache",)

# Current algorithm/format generation for series projections.
# v4 supersedes pre-fix v3 series checkpoints that could have been built from v1 columnar data.
SERIES_PROJECTION_GENERATION = 4


def declared_run_tables() -> tuple[str, ...]:
    """Return every Vis-ML run-scoped table deleted on cascade in cleanup order."""
    seen: set[str] = set()
    ordered: list[str] = []
    for table in (*FACT_RUN_TABLES, *(spec.table for spec in DERIVED_PROJECTIONS)):
        if table not in seen:
            seen.add(table)
            ordered.append(table)
    return tuple(ordered)


def move_copy_tables() -> tuple[str, ...]:
    """Return run-scoped tables copied row-by-row on move in parent-before-child order."""
    return tuple(
        spec.table
        for spec in RUN_TABLE_SPECS
        if spec.on_move in ("copy", "copy_auto_id")
    )


def move_auto_id_tables() -> frozenset[str]:
    """Return copied tables whose autoincrement `id` column is omitted on target insert."""
    return frozenset(
        spec.table for spec in RUN_TABLE_SPECS if spec.on_move == "copy_auto_id"
    )


def move_rebuild_tables() -> frozenset[str]:
    """Return derived/tracker tables cleared at source and rebuilt lazily at target."""
    return frozenset(
        spec.table for spec in RUN_TABLE_SPECS if spec.on_move == "rebuild"
    )


def move_reject_tables() -> frozenset[str]:
    """Return run-scoped tables whose rows refuse offline run moves."""
    return frozenset(spec.table for spec in RUN_TABLE_SPECS if spec.on_move == "reject")


def move_custom_tables() -> frozenset[str]:
    """Return run-scoped tables requiring an explicit custom move handler."""
    return frozenset(spec.table for spec in RUN_TABLE_SPECS if spec.on_move == "custom")


def move_handled_tables() -> frozenset[str]:
    """Return every declared run-scoped table recognized by run_moves."""
    return frozenset(spec.table for spec in RUN_TABLE_SPECS)


def run_id_column_for(table: str) -> str:
    """Return the declared run_id column name for ``table`` (defaults to ``'run_id'``)."""
    for spec in RUN_TABLE_SPECS:
        if spec.table == table:
            return spec.run_id_column
    return "run_id"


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
    specs_by_table = {spec.table: spec for spec in RUN_TABLE_SPECS}
    ordered: list[str] = list(declared_run_tables())
    for table in extra_tables:
        if table not in ordered:
            ordered.append(table)

    for table in ordered:
        if table in existing:
            spec = specs_by_table.get(table)
            col = spec.run_id_column if spec is not None else "run_id"
            cursor.execute(f'DELETE FROM "{table}" WHERE "{col}"=?', (run_id,))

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
    # Clean up any legacy replace-probe objects if present; the supported write
    # protocol is append-only (`INSERT` / `INSERT OR IGNORE`) plus `UPDATE` / `DELETE`
    # (out-of-band `INSERT OR REPLACE` with `recursive_triggers=OFF` is unsupported).
    conn.execute("DROP TRIGGER IF EXISTS vis_metrics_mut_pre_replace_log")
    conn.execute("DROP TRIGGER IF EXISTS vis_metrics_mut_pre_replace_id")
    conn.execute("DROP TRIGGER IF EXISTS vis_metrics_mut_post_replace")
    conn.execute("DROP TABLE IF EXISTS vis_metrics_replace_probe")
    conn.execute("DROP TABLE IF EXISTS vis_metrics_replace_id_probe")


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
        "CREATE TABLE IF NOT EXISTS vis_table_record_ids("
        "run_id TEXT NOT NULL, metric_id INTEGER NOT NULL, "
        "PRIMARY KEY(run_id, metric_id)) WITHOUT ROWID"
    )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_table_ptr_watermarks("
        "id INTEGER PRIMARY KEY CHECK(id=1), covered_after_id INTEGER NOT NULL)"
    )
    conn.execute(
        "INSERT OR IGNORE INTO vis_table_ptr_watermarks(id, covered_after_id) "
        "VALUES(1, COALESCE((SELECT MAX(id) FROM metrics), 0))"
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
    conn.execute(
        "CREATE TRIGGER IF NOT EXISTS vis_metrics_tbl_ptr_insert "
        "AFTER INSERT ON metrics WHEN instr(NEW.metrics, '\"_type\"') > 0 BEGIN "
        "INSERT OR IGNORE INTO vis_table_record_ids(run_id, metric_id) "
        "VALUES(NEW.run_id, NEW.id); "
        "END"
    )
    conn.execute(
        "CREATE TRIGGER IF NOT EXISTS vis_metrics_tbl_ptr_update "
        "AFTER UPDATE ON metrics WHEN instr(OLD.metrics, '\"_type\"') > 0 "
        "OR instr(NEW.metrics, '\"_type\"') > 0 BEGIN "
        "DELETE FROM vis_table_record_ids WHERE run_id=OLD.run_id AND metric_id=OLD.id; "
        "INSERT OR IGNORE INTO vis_table_record_ids(run_id, metric_id) "
        "SELECT NEW.run_id, NEW.id WHERE instr(NEW.metrics, '\"_type\"') > 0; "
        "END"
    )
    conn.execute(
        "CREATE TRIGGER IF NOT EXISTS vis_metrics_tbl_ptr_delete "
        "AFTER DELETE ON metrics WHEN instr(OLD.metrics, '\"_type\"') > 0 BEGIN "
        "DELETE FROM vis_table_record_ids WHERE run_id=OLD.run_id AND metric_id=OLD.id; "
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
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_trace_run_clocks("
        "run_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, "
        "epoch INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID"
    )
    for table in ("traces", "vis_episodes"):
        if table not in names:
            continue
        # Single-column (run_id) B-tree index on a rowid table stores (run_id, rowid),
        # keeping both the AFTER INSERT backfill probe and per-run incremental rowid
        # cursor scans O(log N) instead of O(N) per insert.
        conn.execute(
            f"CREATE INDEX IF NOT EXISTS idx_{table}_run_id_cursor ON {table}(run_id)"
        )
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
            if event == "insert":
                trig_name = f"vis_watch_run_{table}_insert"
                existing_trig = conn.execute(
                    "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?",
                    (trig_name,),
                ).fetchone()
                if existing_trig is not None and "excluded.epoch" not in (
                    existing_trig[0] or ""
                ):
                    conn.execute(f"DROP TRIGGER IF EXISTS {trig_name}")
                run_reset = f"EXISTS(SELECT 1 FROM {table} WHERE run_id=NEW.run_id AND rowid>NEW.rowid)"
                conn.execute(f"""CREATE TRIGGER IF NOT EXISTS {trig_name}
                    AFTER INSERT ON {table} BEGIN
                    INSERT INTO vis_trace_run_clocks(run_id, revision, epoch)
                    VALUES(NEW.run_id, 1, ({run_reset}))
                    ON CONFLICT(run_id) DO UPDATE SET
                        revision = revision + 1,
                        epoch = epoch + excluded.epoch;
                    END""")
            elif event == "update":
                conn.execute(f"""CREATE TRIGGER IF NOT EXISTS vis_watch_run_{table}_update
                    AFTER UPDATE ON {table} BEGIN
                    INSERT INTO vis_trace_run_clocks(run_id, revision, epoch)
                    VALUES(OLD.run_id, 1, 1)
                    ON CONFLICT(run_id) DO UPDATE SET revision = revision + 1, epoch = epoch + 1;
                    INSERT INTO vis_trace_run_clocks(run_id, revision, epoch)
                    VALUES(NEW.run_id, 1, 1)
                    ON CONFLICT(run_id) DO UPDATE SET revision = revision + 1, epoch = epoch + 1;
                    END""")
            else:
                conn.execute(f"""CREATE TRIGGER IF NOT EXISTS vis_watch_run_{table}_delete
                    AFTER DELETE ON {table} BEGIN
                    INSERT INTO vis_trace_run_clocks(run_id, revision, epoch)
                    VALUES(OLD.run_id, 1, 1)
                    ON CONFLICT(run_id) DO UPDATE SET revision = revision + 1, epoch = epoch + 1;
                    END""")
