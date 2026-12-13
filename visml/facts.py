"""Shared factual identity, revision clocks, mutation trackers, and query memory caches (T02 Facts).

Decouples derived projections (tables, series cache, subscriptions, layouts, overview)
from reaching into ``tracking`` internals while keeping factual clocks authoritative.
"""

from __future__ import annotations

import os
import threading
from collections import OrderedDict
from pathlib import Path
from typing import Any, NamedTuple

import orjson

from visml import read_guard
from visml.projections import ensure_mutation_tracker as ensure_mutation_tracker
from visml.storage import db, digest, project_path

_QUERY_MEM_CACHE_MAX = 64
_QUERY_MEM_CACHE: OrderedDict[tuple[Any, ...], Any] = OrderedDict()
_QUERY_MEM_LOCK = threading.Lock()


def open_cache_db(db_fn, project: str, *, busy_timeout_ms: int = 250):
    """Open a derived-cache write connection cleanly whether or not `db_fn` is monkeypatched."""
    if db_fn is db:
        return db_fn(project, section="cache", busy_timeout_ms=busy_timeout_ms)
    return db_fn(project)


def file_sig(path: Path) -> tuple[int, int, int]:
    try:
        st = os.stat(path)
        return (st.st_ino, st.st_mtime_ns, st.st_size)
    except OSError:
        return (0, 0, 0)


def db_identity(project: str) -> tuple[str, int]:
    db_file = project_path(project)
    try:
        db_ino = os.stat(db_file).st_ino
    except OSError:
        db_ino = 0
    return (str(db_file), db_ino)


def project_info(project: str) -> dict[str, Any]:
    with db(project, readonly=True) as conn:
        row = conn.execute("SELECT payload FROM vis_project_info WHERE id=1").fetchone()
    return {"id": project, **(orjson.loads(row[0]) if row else {})}


def group_source(row: dict[str, Any]) -> str:
    meta = row.get("meta")
    if isinstance(meta, dict) and meta.get("source") in ("recorded", "manual"):
        return str(meta["source"])
    expected_recorded_id = "group-" + digest(row["name"])[:16]
    return "recorded" if row["id"] == expected_recorded_id else "manual"


def query_mem_get(key: tuple[Any, ...]) -> Any:
    with _QUERY_MEM_LOCK:
        hit = _QUERY_MEM_CACHE.get(key)
        if hit is not None:
            _QUERY_MEM_CACHE.move_to_end(key)
        return hit


def query_mem_put(key: tuple[Any, ...], value: Any) -> None:
    with _QUERY_MEM_LOCK:
        _QUERY_MEM_CACHE[key] = value
        _QUERY_MEM_CACHE.move_to_end(key)
        while len(_QUERY_MEM_CACHE) > _QUERY_MEM_CACHE_MAX:
            _QUERY_MEM_CACHE.popitem(last=False)


def run_data_revisions(conn) -> dict[str, int]:
    """Read per-run data revisions from an open transaction, with legacy fallback."""
    revisions = {
        r[0]: int(r[1])
        for r in conn.execute(
            "SELECT run_id,revision FROM vis_data_revisions ORDER BY run_id"
        )
    }
    if not revisions and conn.execute("SELECT 1 FROM metrics LIMIT 1").fetchone():
        for (rid,) in conn.execute("SELECT DISTINCT run_id FROM metrics"):
            read_guard.check_cancelled()
            revisions.setdefault(rid, 0)
    return revisions


_MUTATION_SCHEMA = frozenset(
    {
        "vis_metrics_mutations",
        "vis_metrics_mut_update",
        "vis_metrics_mut_delete",
        "vis_metrics_mut_backfill",
    }
)


def tracked_schema(conn) -> set[str]:
    """Discover optional indexes once per snapshot. All mutation triggers are required."""
    names = {r[0] for r in conn.execute("SELECT name FROM sqlite_master")}
    return names if _MUTATION_SCHEMA <= names else set()


class SeriesSource(NamedTuple):
    instance: str
    generation: int
    mutation: int


def series_sources(
    conn, schema: set[str], run_ids: list[str]
) -> dict[str, SeriesSource]:
    """Read all selected identities at the query watermark, including sparse generations."""
    if not {"vis_db_instance", "vis_run_instances"} <= schema:
        return {}
    instance = conn.execute(
        "SELECT instance_id FROM vis_db_instance WHERE id=1"
    ).fetchone()
    if not instance or not instance[0]:
        return {}
    marks = ",".join("?" for _ in run_ids)
    generations = dict(
        conn.execute(
            f"SELECT run_id,generation FROM vis_run_instances WHERE run_id IN ({marks})",
            run_ids,
        )
    )
    mutations = dict(
        conn.execute(
            f"SELECT run_id,mutation_seq FROM vis_metrics_mutations WHERE run_id IN ({marks})",
            run_ids,
        )
    )
    return {
        rid: SeriesSource(instance[0], generations.get(rid, 0), mutations.get(rid, 0))
        for rid in run_ids
    }


def read_mutation_seqs(conn) -> tuple[bool, dict[str, int]]:
    """Return (tracker_ready, {run_id: mutation_seq}) from a readonly connection."""
    if not tracked_schema(conn):
        return False, {}
    seqs = {
        r["run_id"]: int(r["mutation_seq"])
        for r in conn.execute("SELECT run_id, mutation_seq FROM vis_metrics_mutations")
    }
    return True, seqs


def resolve_write_mutation_seq(
    write_conn,
    rid: str,
    rev: int,
    read_tracker_ready: bool,
    read_mut_seq: int,
) -> int:
    """Resolve the safe mutation_seq to persist alongside a derived cache entry."""
    if read_tracker_ready:
        return read_mut_seq
    cur_rev_row = write_conn.execute(
        "SELECT revision FROM vis_data_revisions WHERE run_id=?",
        (rid,),
    ).fetchone()
    cur_rev = int(cur_rev_row[0]) if cur_rev_row else 0
    if cur_rev != rev:
        return -1
    cur_mut_row = write_conn.execute(
        "SELECT mutation_seq FROM vis_metrics_mutations WHERE run_id=?",
        (rid,),
    ).fetchone()
    return int(cur_mut_row[0]) if cur_mut_row else 0


def ensure_table_change_tracker(conn) -> None:
    """Lazily install table/media-only change counters on `metrics` without altering migrations.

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


def read_table_revisions(conn) -> tuple[bool, dict[str, int]]:
    """Return `(tracker_ready, {run_id: table_revision})` from a readonly connection."""
    has_table = bool(
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_table_revisions'"
        ).fetchone()
    )
    if not has_table:
        return False, {}
    trig_count = int(
        conn.execute(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' "
            "AND name IN ('vis_metrics_tbl_insert','vis_metrics_tbl_update','vis_metrics_tbl_delete')"
        ).fetchone()[0]
    )
    if trig_count < 3:
        return False, {}
    revs = {
        r["run_id"]: int(r["revision"])
        for r in conn.execute("SELECT run_id, revision FROM vis_table_revisions")
    }
    return True, revs


def resolve_write_table_rev(
    write_conn,
    rid: str,
    data_rev: int,
    read_tracker_ready: bool,
    read_table_rev: int,
) -> int:
    """Resolve the safe table_rev to persist alongside a table catalog/index entry."""
    if read_tracker_ready:
        return read_table_rev
    cur_rev_row = write_conn.execute(
        "SELECT revision FROM vis_data_revisions WHERE run_id=?",
        (rid,),
    ).fetchone()
    cur_rev = int(cur_rev_row[0]) if cur_rev_row else 0
    if cur_rev != data_rev:
        return -1
    cur_tbl_row = write_conn.execute(
        "SELECT revision FROM vis_table_revisions WHERE run_id=?",
        (rid,),
    ).fetchone()
    return int(cur_tbl_row[0]) if cur_tbl_row else 0
