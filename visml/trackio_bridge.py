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

import orjson

from trackio._spi import TrackioSPI, register_spi
from visml import admission, columnar, sdk, storage


def _admit_connection(db_path: Path):
    return admission.admission(data_dir=Path(db_path).parent.expanduser().resolve())


def _assert_no_pending_run_moves(*args: Any, **kwargs: Any) -> None:
    if kwargs.get("data_dir") is not None:
        kwargs = {
            **kwargs,
            "data_dir": Path(kwargs["data_dir"]).expanduser().resolve(),
        }
    admission.assert_no_pending_run_moves(*args, **kwargs)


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
            else:
                # Slow path (intra-batch/cross-batch duplicate log_ids or non-contiguous
                # rowids): project strictly from the rows actually committed to `metrics`
                # inside this transaction so columnar projections never diverge from facts.
                r_ids: list[int] = []
                r_steps: list[int] = []
                r_ts: list[str] = []
                r_metrics: list[dict[str, Any]] = []
                r_sizes: list[int] = []
                matched = True
                for rec in cursor.execute(
                    "SELECT id, step, timestamp, metrics FROM metrics "
                    "WHERE run_id=? AND id>? ORDER BY id",
                    (run_id, before_max_id),
                ):
                    raw_payload = rec[3]
                    if raw_payload is None:
                        matched = False
                        break
                    payload_bytes = (
                        bytes(raw_payload)
                        if isinstance(raw_payload, (bytes, bytearray, memoryview))
                        else str(raw_payload).encode("utf-8")
                    )
                    parsed = orjson.loads(payload_bytes)
                    if type(parsed) is not dict:
                        matched = False
                        break
                    r_ids.append(int(rec[0]))
                    r_steps.append(int(rec[1]))
                    r_ts.append(str(rec[2]) if rec[2] is not None else "")
                    r_metrics.append(parsed)
                    r_sizes.append(len(payload_bytes))
                if matched and len(r_ids) == inserted_count and r_ids:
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


def _validate_producers(
    cursor: sqlite3.Cursor, run_id: str, producer_ids: list[str | None]
) -> None:
    """Required write hook: reject unknown or deleted shared producers."""
    ids = {pid for pid in producer_ids if pid}
    if not ids:
        return
    known = {
        row[0]
        for row in cursor.execute(
            "SELECT id FROM vis_run_producers WHERE run_id=?",
            (run_id,),
        )
    }
    if ids - known:
        raise ValueError(
            "Unknown/deleted shared producer; refusing to resurrect its run"
        )


def _record_metric_producers(
    cursor: sqlite3.Cursor,
    run_id: str,
    log_ids: list[str | None],
    producer_ids: list[str | None],
) -> None:
    """Required write hook: record shared producer attribution for inserted rows."""
    pairs = [
        (lid, run_id, pid, lid, run_id)
        for lid, pid in zip(log_ids, producer_ids)
        if lid and pid
    ]
    if pairs:
        cursor.executemany(
            "INSERT OR IGNORE INTO vis_metric_producers(log_id,run_id,producer_id) "
            "SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM metrics WHERE log_id=? AND run_id=?)",
            pairs,
        )


def _read_run_revision(cursor: sqlite3.Cursor, run_id: str) -> int:
    rev_table = cursor.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_data_revisions'"
    ).fetchone()
    if not rev_table:
        return 0
    rev_row = cursor.execute(
        "SELECT revision FROM vis_data_revisions WHERE run_id = ?",
        (run_id,),
    ).fetchone()
    return int(rev_row[0]) if rev_row else 0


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
        supports_shared_mode=True,
        stale_write_cls=storage.StaleWrite,
        admit_connection=_admit_connection,
        assert_no_pending_run_moves=_assert_no_pending_run_moves,
        migrate_db=lambda conn: storage.migrate(conn),
        validate_writer=lambda conn, run_id, token: storage.validate_writer(
            conn, run_id, token
        ),
        validate_producers=_validate_producers,
        record_metric_producers=_record_metric_producers,
        read_run_revision=_read_run_revision,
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
        register_run_nonshared=lambda run: sdk.safe_register_run(run),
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
