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
from visml import admission, columnar, sdk, storage


def _admit_connection(db_path: Path):
    return admission.admission(data_dir=Path(db_path).parent)


def _project_deletion(project: str):
    from visml import lifecycle  # noqa: PLC0415

    return lifecycle.project_deletion(project)


def _preflight_shared(project: str, run_id: str | None, settings: Any):
    from visml import shared  # noqa: PLC0415

    return shared.preflight(project, run_id, settings)


def _refresh_metric_definitions(run: Any) -> None:
    from visml import shared  # noqa: PLC0415

    shared.refresh_metric_definitions(run)


def _summary_values(metrics: dict[str, Any]) -> dict[str, Any]:
    from visml import shared  # noqa: PLC0415

    return shared.summary_values(metrics)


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
    # Delegate cold/lifecycle hooks through module attributes at call time (late binding)
    # so runtime hooks and test monkeypatches take effect, while binding the per-scalar
    # hot-loop helpers directly to avoid extra lambda frames inside `Run._log_impl`.
    return TrackioSPI(
        stale_write_cls=storage.StaleWrite,
        admit_connection=_admit_connection,
        assert_no_pending_run_moves=lambda *a, **kw: (
            admission.assert_no_pending_run_moves(*a, **kw)
        ),
        migrate_db=lambda conn: storage.migrate(conn),
        validate_writer=lambda conn, run_id, token: storage.validate_writer(
            conn, run_id, token
        ),
        on_metrics_inserted=_on_metrics_inserted,
        delete_run_extensions=lambda cursor, run_id: storage.delete_run_extensions(
            cursor, run_id
        ),
        delete_run_files=lambda project, run_id: storage.delete_run_files(
            project, run_id
        ),
        before_move_run=_before_move_run,
        project_deletion=_project_deletion,
        open_project_db=lambda project: storage.db(project),
        config_cls=sdk.Config,
        settings_cls=sdk.Settings,
        tracked_summary_cls=sdk.TrackedSummary,
        disabled_run_cls=sdk.DisabledRun,
        preflight_shared=_preflight_shared,
        check_nonshared_run=lambda conn, run_id: sdk.check_nonshared_run(conn, run_id),
        register_run=lambda run: sdk.register_run(run),
        persist_state=lambda run, **kw: sdk.persist_state(run, **kw),
        safe=sdk.safe,
        metric_definition=lambda run, name, **kw: sdk.metric_definition(
            run, name, **kw
        ),
        record_origins=lambda run, payload: sdk.record_origins(run, payload),
        defined_axis=sdk.defined_axis,
        refresh_metric_definitions=_refresh_metric_definitions,
        summary_values=_summary_values,
    )


def register() -> None:
    """Register Vis-ML as the active Trackio SPI provider (idempotent)."""
    register_spi(build_visml_spi())
