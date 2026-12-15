"""Online redirect reads must not inherit offline backup's fail-fast policy."""

import sqlite3
from concurrent.futures import ThreadPoolExecutor, TimeoutError
from threading import Event

import pytest

from visml import fs_ops, run_moves


def _database(tmp_path):
    path = tmp_path / "project.db"
    with sqlite3.connect(path) as conn:
        # DELETE journal makes the transient lock deterministic, without relying
        # on the much shorter WAL recovery/checkpoint window seen at startup.
        conn.execute("PRAGMA journal_mode=DELETE")
        run_moves._redirect_schema(conn)
        run_moves._object_redirect_schema(conn)
        conn.execute("INSERT INTO vis_run_redirects VALUES('r1','target','r2','m1')")
        conn.execute(
            "INSERT INTO vis_object_redirects VALUES('episode','e1','target','e2','m1')"
        )
    return path


def _resolve(kind, tmp_path):
    if kind == "run":
        return run_moves.resolve_run_redirect("project", "r1", data_dir=tmp_path)
    return run_moves.resolve_object_redirect(
        "project", "episode", "e1", data_dir=tmp_path
    )


@pytest.mark.parametrize("kind", ["run", "object"])
def test_online_redirect_connection_policy(tmp_path, monkeypatch, kind):
    _database(tmp_path)
    original = run_moves._tables

    def inspect(conn):
        # Same standard busy handling as storage.db, not timeout=0 from backup.
        # This assertion detects the bug deterministically even without a race.
        assert conn.execute("PRAGMA busy_timeout").fetchone()[0] == 5000
        with pytest.raises(sqlite3.OperationalError, match="readonly"):
            conn.execute("CREATE TABLE should_not_exist(id)")
        return original(conn)

    monkeypatch.setattr(run_moves, "_tables", inspect)
    assert _resolve(kind, tmp_path)["target_project"] == "target"
    # Offline probes must retain their separate fail-fast policy.
    with fs_ops.open_sqlite(tmp_path / "project.db") as conn:
        assert conn.execute("PRAGMA busy_timeout").fetchone()[0] == 0


@pytest.mark.parametrize("kind", ["run", "object"])
def test_online_redirect_waits_for_concurrent_storage_lock(tmp_path, monkeypatch, kind):
    path = _database(tmp_path)
    entered = Event()
    original = run_moves._tables

    def read_tables(conn):
        entered.set()
        return original(conn)

    monkeypatch.setattr(run_moves, "_tables", read_tables)
    with sqlite3.connect(path) as writer, ThreadPoolExecutor(max_workers=1) as pool:
        writer.execute("BEGIN EXCLUSIVE")
        future = pool.submit(_resolve, kind, tmp_path)
        try:
            assert entered.wait(2), "Reader never reached the schema lookup"
            # While the writer owns the lock, the reader must wait, not fail.
            with pytest.raises(TimeoutError):
                future.result(timeout=0.05)
        finally:
            writer.rollback()
        assert future.result(timeout=2)["target_project"] == "target"


def test_missing_redirect_project_is_not_created(tmp_path):
    assert run_moves.resolve_run_redirect("missing", "r1", data_dir=tmp_path) is None
    assert (
        run_moves.resolve_object_redirect("missing", "episode", "e1", data_dir=tmp_path)
        is None
    )
    assert not (tmp_path / "missing.db").exists()
