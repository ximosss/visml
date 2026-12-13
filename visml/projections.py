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
    "vis_table_revisions",
    "vis_committed_summaries",
)

# Canonical single source of truth for all derived run-scoped projection tables
# (current generations + legacy tables retained for safe cleanup of old DBs).
DERIVED_PROJECTIONS: tuple[ProjectionSpec, ...] = (
    # Legacy v1 series cache (untrusted by A1 v2 reader, still cleaned on delete)
    ProjectionSpec(
        "vis_series_cache", owner="metric_projection", generation=1, legacy=True
    ),
    ProjectionSpec(
        "vis_series_cache_runs", owner="metric_projection", generation=1, legacy=True
    ),
    # A1 v2 generation-isolated series projection
    ProjectionSpec(
        "vis_series_proj_v2_points", owner="metric_projection", generation=2
    ),
    ProjectionSpec("vis_series_proj_v2_runs", owner="metric_projection", generation=2),
    # Run catalog & aggregation projections
    ProjectionSpec("vis_run_catalog_meta", owner="tracking", generation=1),
    ProjectionSpec("vis_run_catalog_keys", owner="tracking", generation=1),
    ProjectionSpec("vis_run_agg_meta", owner="tracking", generation=1),
    # Table projections & A3 read-only table summary projection
    ProjectionSpec("vis_run_table_catalog", owner="tables", generation=1),
    ProjectionSpec("vis_run_table_meta", owner="tables", generation=1),
    ProjectionSpec("vis_table_rows", owner="tables", generation=1),
    ProjectionSpec("vis_table_key_columns", owner="tables", generation=1),
    ProjectionSpec("vis_table_summary_runs", owner="tables", generation=1),
)

# Project-level derived caches cleared whenever a run is deleted.
PROJECT_CACHE_TABLES: tuple[str, ...] = ("vis_query_cache",)

# Current algorithm/format generation for series projections (A1).
SERIES_PROJECTION_GENERATION = 2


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
