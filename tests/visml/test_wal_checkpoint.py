"""Regression tests for WAL checkpoint starvation prevention and active-WAL mmap safety."""

from __future__ import annotations

import sqlite3
import threading
import time
from pathlib import Path

from trackio.sqlite_storage import SQLiteStorage
from visml import app_runtime, storage, tracking


def _seed_wal_growth(project: str, *, target_wal_bytes: int = 400_000) -> Path:
    """Keep a read connection open while writing so SQLite leaves frames in -wal."""
    tracking.create_project(project, name=project)
    db_path = storage.project_path(project)
    wal_path = Path(f"{db_path}-wal")

    # Hold a brief external reader only while building the WAL file so auto-checkpoint
    # cannot reset frame 0 during setup, then release it before the test runs.
    holder = sqlite3.connect(db_path.resolve().as_uri() + "?mode=ro", uri=True)
    holder.execute("BEGIN")
    holder.execute("SELECT COUNT(*) FROM configs").fetchone()
    try:
        step = 0
        payload_pad = "x" * 1024
        while not wal_path.exists() or wal_path.stat().st_size < target_wal_bytes:
            rows = [
                {"loss": float(step + i) * 0.01, "pad": payload_pad} for i in range(40)
            ]
            SQLiteStorage.bulk_log(
                project,
                "run-wal",
                rows,
                steps=list(range(step, step + 40)),
                run_id="run-wal",
            )
            step += 40
    finally:
        holder.close()

    assert wal_path.stat().st_size >= target_wal_bytes
    return wal_path


def test_default_mmap_size_is_zero_and_explicit_opt_in_is_honored(
    experiment, monkeypatch
):
    monkeypatch.delenv("TRACKIO_SQLITE_MMAP_SIZE", raising=False)
    monkeypatch.setattr(
        storage,
        "detect_filesystem",
        lambda path=None: {
            "fstype": "ext4",
            "is_network_fs": False,
            "mount_point": "/",
        },
    )

    project = "wal-mmap-safety"
    _seed_wal_growth(project, target_wal_bytes=128 * 1024)

    # Default matches trackio/sqlite_storage.py (mmap_size=0) to avoid multi-process
    # readonly WAL mmap view corruption races.
    with storage.db(project, readonly=True) as conn:
        assert conn.execute("PRAGMA mmap_size").fetchone()[0] == 0

    # Explicit opt-in via TRACKIO_SQLITE_MMAP_SIZE is honored on local filesystems.
    monkeypatch.setenv("TRACKIO_SQLITE_MMAP_SIZE", "67108864")
    with storage.db(project, readonly=True) as conn:
        assert conn.execute("PRAGMA mmap_size").fetchone()[0] > 0


def test_maybe_checkpoint_wal_drains_continuous_readers_and_truncates(experiment):
    project = "wal-drain-readers"
    wal_path = _seed_wal_growth(project, target_wal_bytes=300_000)

    stop = threading.Event()
    errors: list[Exception] = []
    read_count = 0
    read_lock = threading.Lock()

    def reader_loop() -> None:
        nonlocal read_count
        while not stop.is_set():
            try:
                with storage.db(project, readonly=True) as conn:
                    conn.execute("BEGIN")
                    conn.execute("SELECT COUNT(*) FROM metrics").fetchone()
                    time.sleep(0.01)
                with read_lock:
                    read_count += 1
            except Exception as exc:
                errors.append(exc)

    threads = [threading.Thread(target=reader_loop) for _ in range(4)]
    for t in threads:
        t.start()
    try:
        # Let continuous overlapping readers establish active traffic.
        time.sleep(0.1)
        res = storage.maybe_checkpoint_wal(
            project,
            threshold_bytes=128 * 1024,
            cooldown_s=0.0,
            drain_timeout_s=2.0,
            busy_timeout_ms=1500,
        )
        assert res is not None
        assert res["checkpointed"] is True
        assert res["wal_after"] == 0
        assert not wal_path.exists() or wal_path.stat().st_size == 0
        # Ensure readers resumed cleanly after the checkpoint.
        before_resume = read_count
        time.sleep(0.1)
        assert read_count > before_resume
    finally:
        stop.set()
        for t in threads:
            t.join(timeout=5.0)

    assert not errors
    with sqlite3.connect(storage.project_path(project)) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"


def test_nested_readonly_lease_does_not_deadlock_during_checkpoint(experiment):
    project = "wal-nested-lease"
    _seed_wal_growth(project, target_wal_bytes=128 * 1024)

    ckpt_started = threading.Event()
    ckpt_result: list[dict | None] = []

    def run_ckpt() -> None:
        ckpt_started.set()
        ckpt_result.append(
            storage.maybe_checkpoint_wal(
                project,
                threshold_bytes=64 * 1024,
                cooldown_s=0.0,
                drain_timeout_s=3.0,
            )
        )

    with storage.db(project, readonly=True) as outer:
        outer.execute("SELECT 1").fetchone()
        t = threading.Thread(target=run_ckpt)
        t.start()
        ckpt_started.wait(timeout=2.0)
        time.sleep(0.05)
        # Re-entering db(readonly=True) on the same thread must not block on checkpointing=True.
        t0 = time.monotonic()
        with storage.db(project, readonly=True) as inner:
            inner.execute("SELECT 1").fetchone()
        assert (time.monotonic() - t0) < 0.5

    t.join(timeout=5.0)
    assert not t.is_alive()
    assert ckpt_result and ckpt_result[0] is not None
    assert ckpt_result[0]["checkpointed"] is True


def test_wal_checkpoint_cooldown_disable_and_poll_inbox_hook(experiment, monkeypatch):
    project = "wal-poll-hook"
    wal_path = _seed_wal_growth(project, target_wal_bytes=200_000)

    # Disabled when VISML_WAL_CHECKPOINT_MB=0
    monkeypatch.setenv("VISML_WAL_CHECKPOINT_MB", "0")
    assert storage.maybe_checkpoint_wal(project, cooldown_s=0.0) is None
    assert wal_path.stat().st_size >= 200_000

    # Enabled via env threshold -> poll_inbox_once checkpoints and clears -wal
    monkeypatch.setenv("VISML_WAL_CHECKPOINT_MB", "0.1")
    idle_sigs: dict[str, tuple[tuple[int, int, int], ...]] = {}
    app_runtime.poll_inbox_once(idle_sigs)
    assert not wal_path.exists() or wal_path.stat().st_size == 0

    # Cooldown prevents immediate re-checkpointing after poll_inbox_once's checkpoint
    _seed_wal_growth(project, target_wal_bytes=200_000)
    assert (
        storage.maybe_checkpoint_wal(
            project, threshold_bytes=64 * 1024, cooldown_s=60.0
        )
        is None
    )
    # Bypassing cooldown with cooldown_s=0.0 checkpoints and arms cooldown for subsequent calls
    first = storage.maybe_checkpoint_wal(
        project, threshold_bytes=64 * 1024, cooldown_s=0.0
    )
    assert first is not None and first["checkpointed"] is True
    _seed_wal_growth(project, target_wal_bytes=200_000)
    assert (
        storage.maybe_checkpoint_wal(
            project, threshold_bytes=64 * 1024, cooldown_s=60.0
        )
        is None
    )


def test_maybe_checkpoint_wal_fast_fails_when_called_under_same_thread_readonly(
    experiment,
):
    project = "wal-same-thread-reentry"
    _seed_wal_growth(project, target_wal_bytes=128 * 1024)

    with storage.db(project, readonly=True) as conn:
        conn.execute("SELECT 1").fetchone()
        t0 = time.monotonic()
        res = storage.maybe_checkpoint_wal(
            project,
            threshold_bytes=64 * 1024,
            cooldown_s=0.0,
            drain_timeout_s=2.0,
        )
        elapsed = time.monotonic() - t0
    assert res is not None
    assert res["checkpointed"] is False
    assert res["reason"] == "readers_busy"
    assert elapsed < 0.2


def test_maybe_checkpoint_wal_does_not_recreate_deleted_db(experiment, monkeypatch):
    project = "wal-no-recreate"
    wal_path = _seed_wal_growth(project, target_wal_bytes=128 * 1024)
    db_path = storage.project_path(project)

    # Simulate the narrow race where the .db file is deleted right after project_path()
    # resolves it while a stale -wal file briefly remains on disk.
    orig_wal_size = storage._wal_file_size

    def unlink_on_probe(path: Path) -> int:
        size = orig_wal_size(path)
        if path == db_path and db_path.exists():
            db_path.unlink()
        return size

    monkeypatch.setattr(storage, "_wal_file_size", unlink_on_probe)
    res = storage.maybe_checkpoint_wal(
        project, threshold_bytes=64 * 1024, cooldown_s=0.0
    )
    assert res is not None
    assert res["checkpointed"] is False
    assert not db_path.exists()
    assert wal_path.exists()


def test_maybe_checkpoint_wal_respects_admission_guard(experiment):
    import pytest

    from visml.admission import JOURNAL, PendingRunMove

    project = "wal-admission"
    _seed_wal_growth(project, target_wal_bytes=128 * 1024)
    journal = storage.data_root() / JOURNAL
    journal.write_text("pending", encoding="utf-8")
    try:
        with pytest.raises(PendingRunMove):
            storage.maybe_checkpoint_wal(
                project, threshold_bytes=64 * 1024, cooldown_s=0.0
            )
    finally:
        journal.unlink(missing_ok=True)


def test_wal_gate_eviction_keeps_active_gates_under_single_lock(monkeypatch):
    monkeypatch.setattr(storage, "_WAL_GATES_MAX", 2)
    with storage._WAL_GATES_LOCK:
        saved = dict(storage._WAL_GATES)
        storage._WAL_GATES.clear()
        try:
            g1 = storage._wal_gate_locked("/tmp/g1.db")
            g1.active_readers = 1
            storage._wal_gate_locked("/tmp/g2.db")
            storage._wal_gate_locked("/tmp/g3.db")
            # Active gate g1 must not be evicted; idle g2 is evicted instead.
            assert "/tmp/g1.db" in storage._WAL_GATES
            assert storage._WAL_GATES["/tmp/g1.db"] is g1
            assert "/tmp/g2.db" not in storage._WAL_GATES
            assert "/tmp/g3.db" in storage._WAL_GATES
        finally:
            storage._WAL_GATES.clear()
            storage._WAL_GATES.update(saved)
