"""Low-priority background columnar materializer for legacy non-columnar SQLite DBs.

Converts historical `metrics` JSON rows into `vis_metric_chunks` /
`vis_run_metric_keys` / `vis_run_columnar_meta` in small, resumable slices:
- Reads and packs chunks on a `streaming_scan=True` read-only connection so
  write locks are held only for millisecond-scale batch inserts.
- Yields immediately whenever foreground interactive reads are active
  (`read_guard.has_active_foreground_reads()`) or when a live writer holds
  SQLite's write lock (`busy_timeout_ms=250`).
- Publishes live progress to `visml.indexing` without touching fact tables or
  triggering spurious WebSocket metric/workspace refreshes (`section="cache"`).
"""

from __future__ import annotations

import sqlite3
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any

import orjson

from visml import columnar, indexing, read_guard
from visml.sidecar import file_sig as _stat_sig
from visml.storage import db, project_path

DEFAULT_BATCH_ROWS = 8192


def _list_metric_runs(conn: sqlite3.Connection) -> list[str]:
    """Return all run_ids that have metric rows (authoritative via covering index)."""
    return [
        str(row[0])
        for row in conn.execute("SELECT DISTINCT run_id FROM metrics ORDER BY run_id")
    ]


def project_columnar_status(project: str) -> dict[str, Any]:
    """Return O(runs) read-only summary of columnar coverage for `project`."""
    with db(project, readonly=True) as conn:
        run_ids = _list_metric_runs(conn)
        total = len(run_ids)
        complete = 0
        pending = 0
        for rid in run_ids:
            plan = columnar.plan_run_materialization(conn, rid)
            if plan is None:
                continue
            if plan["status"] == "complete":
                complete += 1
            else:
                pending += 1
    return {
        "project": project,
        "total_runs": total,
        "columnar_runs": complete,
        "pending_runs": pending,
    }


def _read_and_pack_batch(
    project: str,
    run_id: str,
    *,
    after_id: int,
    keys_after_id: int,
    batch_rows: int,
    should_yield: Callable[[], bool] | None,
) -> dict[str, Any] | None:
    row_ids: list[int] = []
    steps: list[int] = []
    timestamps: list[str] = []
    metrics_list: list[dict[str, Any]] = []
    payload_sizes: list[int] = []
    with db(project, readonly=True, streaming_scan=True) as conn:
        for row in conn.execute(
            "SELECT id, step, timestamp, metrics FROM metrics "
            "WHERE run_id=? AND id>? ORDER BY id LIMIT ?",
            (run_id, after_id, batch_rows),
        ):
            if should_yield is not None and should_yield():
                return None
            raw = row[3]
            if isinstance(raw, bytes):
                raw_bytes = raw
            elif isinstance(raw, str):
                raw_bytes = raw.encode("utf-8")
            else:
                continue
            try:
                parsed = orjson.loads(raw_bytes)
            except ValueError:
                parsed = {}
            if type(parsed) is not dict:
                parsed = {}
            row_ids.append(int(row[0]))
            steps.append(int(row[1]) if row[1] is not None else 0)
            timestamps.append(str(row[2]) if row[2] is not None else "")
            metrics_list.append(parsed)
            payload_sizes.append(len(raw_bytes))
    if not row_ids:
        return None
    if should_yield is not None and should_yield():
        return None
    key_stats, chunk_rows, slices, key_rows, key_bytes = (
        columnar.pack_rows_for_columnar(
            run_id,
            row_ids,
            steps,
            timestamps,
            metrics_list,
            payload_sizes,
            keys_after_id=keys_after_id,
        )
    )
    return {
        "first_id": row_ids[0],
        "last_id": row_ids[-1],
        "n_rows": len(row_ids),
        "key_rows": key_rows,
        "batch_bytes": key_bytes,
        "key_stats": key_stats,
        "chunk_rows": chunk_rows,
        "slices": slices,
    }


def materialize_project_step(
    project: str,
    *,
    batch_rows: int = DEFAULT_BATCH_ROWS,
    max_runs: int = 1,
    max_batches: int = 4,
    should_yield: Callable[[], bool] | None = None,
    busy_timeout_ms: int = 250,
    report_progress: bool = True,
    keep_active_on_partial: bool = False,
    min_active_tail_rows: int = 0,
) -> dict[str, Any]:
    """Materialize up to `max_batches` columnar slices across pending legacy runs.

    Returns a summary dict with `rows_materialized`, `batches_committed`,
    `runs_completed`, `pending_runs`, `deferred_runs`, `yielded`, and `busy`.
    """
    if batch_rows < 1:
        raise ValueError("batch_rows must be >= 1")
    if max_batches < 1 or max_runs < 1:
        raise ValueError("max_batches and max_runs must be >= 1")

    def _must_yield() -> bool:
        return bool(should_yield is not None and should_yield())

    if _must_yield():
        return {
            "project": project,
            "rows_materialized": 0,
            "batches_committed": 0,
            "runs_completed": 0,
            "pending_runs": None,
            "deferred_runs": 0,
            "yielded": True,
            "busy": False,
        }

    with db(project, readonly=True) as conn:
        run_ids = _list_metric_runs(conn)
        plans: list[tuple[str, dict[str, Any]]] = []
        complete_runs = 0
        deferred_runs = 0
        for rid in run_ids:
            if _must_yield():
                return {
                    "project": project,
                    "rows_materialized": 0,
                    "batches_committed": 0,
                    "runs_completed": 0,
                    "pending_runs": None,
                    "deferred_runs": deferred_runs,
                    "yielded": True,
                    "busy": False,
                }
            plan = columnar.plan_run_materialization(
                conn, rid, min_active_tail_rows=min_active_tail_rows
            )
            if plan is None:
                continue
            if plan["status"] == "complete":
                complete_runs += 1
            elif plan["status"] == "deferred":
                deferred_runs += 1
            else:
                plans.append((rid, plan))

    total_runs = complete_runs + len(plans)
    if not plans:
        if report_progress:
            indexing.finish(project, "materializing")
        return {
            "project": project,
            "rows_materialized": 0,
            "batches_committed": 0,
            "runs_completed": 0,
            "pending_runs": 0,
            "deferred_runs": deferred_runs,
            "yielded": False,
            "busy": False,
        }

    rows_done = 0
    batches_done = 0
    runs_completed = 0
    yielded = False
    busy = False
    runs_touched = 0

    try:
        if report_progress:
            indexing.update(
                project,
                "materializing",
                runs_done=complete_runs,
                runs_total=total_runs,
                rows_scanned=0,
                rows_total=None,
            )

        for rid, plan in plans:
            if runs_touched >= max_runs or batches_done >= max_batches:
                break
            if _must_yield():
                yielded = True
                break
            runs_touched += 1
            after_id = int(plan["after_id"])
            keys_covered_id = int(plan.get("keys_covered_id", after_id))
            mut_seq = int(plan["mut_seq"])
            target_max_id = int(plan["target_max_id"])
            reset_existing = bool(plan["reset"])

            while batches_done < max_batches:
                if _must_yield():
                    yielded = True
                    break
                packed = _read_and_pack_batch(
                    project,
                    rid,
                    after_id=after_id,
                    keys_after_id=keys_covered_id,
                    batch_rows=batch_rows,
                    should_yield=_must_yield,
                )
                if packed is None:
                    if _must_yield():
                        yielded = True
                    elif after_id >= target_max_id:
                        runs_completed += 1
                    break
                if _must_yield():
                    yielded = True
                    break
                try:
                    with db(
                        project,
                        readonly=False,
                        section="cache",
                        busy_timeout_ms=busy_timeout_ms,
                    ) as wconn:
                        if not wconn.in_transaction:
                            wconn.execute("BEGIN IMMEDIATE")
                        committed = columnar.commit_materialized_batch(
                            wconn.cursor(),
                            rid,
                            expected_prev_last_id=after_id,
                            expected_keys_covered_id=keys_covered_id,
                            expected_mut_seq=mut_seq,
                            reset_existing=reset_existing,
                            batch_first_id=packed["first_id"],
                            batch_last_id=packed["last_id"],
                            batch_rows=packed["n_rows"],
                            key_rows=packed["key_rows"],
                            batch_bytes=packed["batch_bytes"],
                            key_stats=packed["key_stats"],
                            chunk_rows=packed["chunk_rows"],
                            chunk_slices=packed["slices"],
                        )
                except sqlite3.OperationalError:
                    busy = True
                    break
                if not committed:
                    # Concurrent mutation/delete/materializer raced us; re-plan next pass.
                    break
                after_id = int(packed["last_id"])
                keys_covered_id = max(keys_covered_id, after_id)
                reset_existing = False
                rows_done += int(packed["n_rows"])
                batches_done += 1
                if after_id >= target_max_id or int(packed["n_rows"]) < batch_rows:
                    runs_completed += 1
                    if report_progress:
                        indexing.update(
                            project,
                            "materializing",
                            runs_done=complete_runs + runs_completed,
                            runs_total=total_runs,
                            rows_scanned=rows_done,
                            rows_total=None,
                        )
                    break
                if report_progress:
                    indexing.update(
                        project,
                        "materializing",
                        runs_done=complete_runs + runs_completed,
                        runs_total=total_runs,
                        rows_scanned=rows_done,
                        rows_total=None,
                    )
            if yielded or busy:
                break
    finally:
        remaining_pending = max(0, len(plans) - runs_completed)
        if report_progress and (
            not keep_active_on_partial or remaining_pending == 0 or yielded or busy
        ):
            indexing.finish(project, "materializing")

    return {
        "project": project,
        "rows_materialized": rows_done,
        "batches_committed": batches_done,
        "runs_completed": runs_completed,
        "pending_runs": max(0, len(plans) - runs_completed),
        "deferred_runs": deferred_runs,
        "yielded": yielded,
        "busy": busy,
    }


class BackgroundMaterializer:
    """Single-threaded idle background worker gradually materializing legacy DBs."""

    def __init__(
        self,
        list_projects: Callable[[], list[dict[str, Any]]],
        *,
        idle_delay_s: float = 5.0,
        poll_interval_s: float = 2.0,
        slice_pause_s: float = 0.05,
        batch_rows: int = DEFAULT_BATCH_ROWS,
    ) -> None:
        self._list_projects = list_projects
        self._idle_delay_s = idle_delay_s
        self._poll_interval_s = poll_interval_s
        self._slice_pause_s = slice_pause_s
        self._batch_rows = batch_rows
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        # project -> file signature when confirmed 100% columnar
        self._done_sigs: dict[str, tuple[tuple[int, int, int], ...]] = {}

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(
            target=self._run,
            name="visml-columnar-materializer",
            daemon=True,
        )
        self._thread.start()

    def stop(self, *, timeout: float = 2.0) -> None:
        self._stop.set()
        thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=timeout)
        self._thread = None
        for pid in list(self._done_sigs):
            indexing.finish(pid, "materializing")

    def _should_yield(self) -> bool:
        return self._stop.is_set() or read_guard.has_active_foreground_reads()

    def _project_sig(self, project: str) -> tuple[tuple[int, int, int], ...] | None:
        try:
            db_p = project_path(project)
        except (FileNotFoundError, ValueError):
            return None
        return (_stat_sig(db_p), _stat_sig(Path(f"{db_p}-wal")))

    def _run(self) -> None:
        if self._stop.wait(self._idle_delay_s):
            return
        while not self._stop.is_set():
            did_work = False
            if self._should_yield():
                self._stop.wait(0.25)
                continue
            try:
                projects = self._list_projects()
            except Exception:
                self._stop.wait(self._poll_interval_s)
                continue
            for proj in projects:
                if self._should_yield():
                    break
                pid = str(proj.get("id") or "")
                if not pid:
                    continue
                sig = self._project_sig(pid)
                if sig is None or self._done_sigs.get(pid) == sig:
                    continue
                try:
                    res = materialize_project_step(
                        pid,
                        batch_rows=self._batch_rows,
                        max_runs=1,
                        max_batches=2,
                        should_yield=self._should_yield,
                        busy_timeout_ms=200,
                        report_progress=True,
                        keep_active_on_partial=True,
                        min_active_tail_rows=columnar.COALESCE_TAIL_ROWS,
                    )
                except Exception:
                    continue
                if res["pending_runs"] == 0 and not res["yielded"] and not res["busy"]:
                    new_sig = self._project_sig(pid)
                    if new_sig is not None:
                        self._done_sigs[pid] = new_sig
                if res["batches_committed"] > 0:
                    did_work = True
                    # Give interactive traffic / OS page cache breathing room between slices.
                    if self._stop.wait(self._slice_pause_s):
                        return
                    break
            if not did_work:
                self._stop.wait(self._poll_interval_s)
