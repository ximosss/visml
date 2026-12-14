"""Vis-ML adapter implementing Trackio's thin extension SPI.

Composition-root module (zero incoming edges from other `visml.*` modules) that
registers Vis-ML storage, columnar indexing, admission, lifecycle, and SDK hooks
into `trackio._spi`. This keeps the dependency arrow strictly unidirectional:
`visml -> trackio`, with zero static `trackio -> visml` imports.
"""

from __future__ import annotations

import sqlite3
from pathlib import Path
from typing import Any

from trackio._spi import TrackioSPI, register_spi
from visml import admission, columnar, lifecycle, sdk, shared, storage


def _admit_connection(db_path: Path):
    return admission.admission(data_dir=Path(db_path).parent)


def _on_metrics_inserted(
    cursor: sqlite3.Cursor,
    run_id: str,
    *,
    before_max_id: int,
    first_rowid: int,
    last_rowid: int,
    inserted_count: int,
    metrics_list: list[dict[str, Any]],
    steps: list[int],
    timestamps: list[str],
    payload_sizes: list[int],
    log_ids: list[str | None] | None = None,
) -> None:
    """Write-time columnar key catalog & binary scalar chunks under a SAVEPOINT."""
    try:
        cursor.execute("SAVEPOINT vis_columnar")
        try:
            if (
                inserted_count == len(metrics_list)
                and (last_rowid - first_rowid + 1) == inserted_count
            ):
                columnar.append_batch(
                    cursor,
                    run_id,
                    before_max_id=before_max_id,
                    row_ids=range(first_rowid, last_rowid + 1),
                    steps=steps,
                    timestamps=timestamps,
                    metrics_list=metrics_list,
                    payload_sizes=payload_sizes,
                )
            elif log_ids:
                by_lid = {
                    lid: (metrics_list[idx], payload_sizes[idx])
                    for idx, lid in enumerate(log_ids)
                    if lid is not None
                }
                r_ids: list[int] = []
                r_steps: list[int] = []
                r_ts: list[str] = []
                r_metrics: list[dict[str, Any]] = []
                r_sizes: list[int] = []
                matched = True
                for rec in cursor.execute(
                    "SELECT id, step, timestamp, log_id FROM metrics "
                    "WHERE run_id=? AND id>? ORDER BY id",
                    (run_id, before_max_id),
                ):
                    hit = by_lid.get(rec[3])
                    if hit is None:
                        matched = False
                        break
                    r_ids.append(int(rec[0]))
                    r_steps.append(int(rec[1]))
                    r_ts.append(str(rec[2]) if rec[2] is not None else "")
                    r_metrics.append(hit[0])
                    r_sizes.append(hit[1])
                if matched and r_ids:
                    columnar.append_batch(
                        cursor,
                        run_id,
                        before_max_id=before_max_id,
                        row_ids=r_ids,
                        steps=r_steps,
                        timestamps=r_ts,
                        metrics_list=r_metrics,
                        payload_sizes=r_sizes,
                    )
            cursor.execute("RELEASE SAVEPOINT vis_columnar")
        except Exception:
            cursor.execute("ROLLBACK TO SAVEPOINT vis_columnar")
            cursor.execute("RELEASE SAVEPOINT vis_columnar")
    except Exception:
        pass


def _before_move_run(
    conn: sqlite3.Connection,
    run_name: str | None,
    run_id: str | None,
) -> None:
    """Refuse upstream raw move_run for Vis-ML managed runs; direct to offline run_moves."""
    from trackio.sqlite_storage import SQLiteStorage

    if conn.execute(
        "SELECT 1 FROM sqlite_master WHERE name='vis_run_state'"
    ).fetchone():
        identity = SQLiteStorage._resolve_run_identity(
            conn, run_name=run_name, run_id=run_id
        )
        if (
            identity
            and conn.execute(
                "SELECT 1 FROM vis_run_state WHERE run_id=?", (identity[1],)
            ).fetchone()
        ):
            raise NotImplementedError(
                "Use visml.run_moves.move_run(source_project, run_id, target_project, offline=True) "
                "with the service and all writers stopped"
            )


def build_visml_spi() -> TrackioSPI:
    return TrackioSPI(
        stale_write_cls=storage.StaleWrite,
        admit_connection=_admit_connection,
        assert_no_pending_run_moves=admission.assert_no_pending_run_moves,
        migrate_db=storage.migrate,
        validate_writer=storage.validate_writer,
        on_metrics_inserted=_on_metrics_inserted,
        delete_run_extensions=storage.delete_run_extensions,
        delete_run_files=storage.delete_run_files,
        before_move_run=_before_move_run,
        project_deletion=lifecycle.project_deletion,
        open_project_db=storage.db,
        config_cls=sdk.Config,
        settings_cls=sdk.Settings,
        tracked_summary_cls=sdk.TrackedSummary,
        disabled_run_cls=sdk.DisabledRun,
        preflight_shared=shared.preflight,
        check_nonshared_run=sdk.check_nonshared_run,
        register_run=sdk.register_run,
        persist_state=sdk.persist_state,
        safe=sdk.safe,
        metric_definition=sdk.metric_definition,
        record_origins=sdk.record_origins,
        defined_axis=sdk.defined_axis,
        refresh_metric_definitions=shared.refresh_metric_definitions,
        summary_values=shared.summary_values,
    )


def register() -> None:
    """Register Vis-ML as the active Trackio SPI provider (idempotent)."""
    register_spi(build_visml_spi())
