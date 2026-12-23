"""Crash-durable local disk spooling and idempotent replay for episode microbatches."""

from __future__ import annotations

import fcntl
import os
import sqlite3
import stat
import tempfile
import time
import uuid
import zlib
from collections.abc import Callable
from pathlib import Path
from typing import Any

import orjson

from visml.admission import Conflict
from visml.storage import StaleWrite, data_root


def episode_spool_dir(data_dir: Path | None = None) -> Path:
    """Return the local durable spool directory for unconfirmed async episode batches."""
    root = data_root() if data_dir is None else Path(data_dir)
    return root / "inbox" / "episodes"


def write_episode_spool(
    project: str,
    run_id: str,
    prepared: list[tuple[dict, str, str]],
    *,
    writer_token: str = "",
    data_dir: Path | None = None,
    fsync: bool = False,
) -> Path:
    """Atomically spool a validated microbatch to local disk before background SQLite commit."""
    spool_dir = episode_spool_dir(data_dir)
    spool_dir.mkdir(parents=True, exist_ok=True)
    envelope = {
        "format": 1,
        "project": project,
        "run_id": run_id,
        "writer_token": writer_token,
        "entries": [
            [payload, encoded, identity] for payload, encoded, identity in prepared
        ],
    }
    raw = zlib.compress(orjson.dumps(envelope), 1)
    target = (
        spool_dir / f"{time.time_ns():020d}-{os.getpid()}-{uuid.uuid4().hex}.epbatch"
    )
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", suffix=".epbatch", dir=spool_dir)
    try:
        with os.fdopen(fd, "wb") as handle:
            fd = -1
            handle.write(raw)
            handle.flush()
            if fsync:
                os.fsync(handle.fileno())
        os.replace(tmp_name, target)
    except BaseException:
        if fd >= 0:
            os.close(fd)
        Path(tmp_name).unlink(missing_ok=True)
        raise
    return target


def remove_episode_spool(path: Path | None) -> None:
    if path is None:
        return
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def quarantine_episode_spool(path: Path | None) -> None:
    if path is None or not path.exists():
        return
    qdir = path.parent / "quarantine"
    try:
        qdir.mkdir(parents=True, exist_ok=True)
        os.replace(path, qdir / path.name)
    except OSError:
        pass


def replay_episode_spool(
    *,
    commit_fn: Callable[..., list[Any]],
    max_batch_bytes: int,
    data_dir: Path | None = None,
) -> dict[str, int]:
    """Idempotently replay spooled episode microbatches via ``commit_fn``; quarantine invalid ones."""
    spool_dir = episode_spool_dir(data_dir)
    stats = {"replayed_batches": 0, "replayed_episodes": 0, "quarantined": 0}
    if not spool_dir.is_dir() or spool_dir.is_symlink():
        return stats
    try:
        dir_fd = os.open(spool_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        return stats
    try:
        names = sorted(
            name
            for name in os.listdir(spool_dir)
            if name.endswith(".epbatch") and not name.startswith(".")
        )
        for name in names:
            path = spool_dir / name
            try:
                fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dir_fd)
            except OSError:
                continue
            try:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode):
                    continue
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    continue
                with os.fdopen(fd, "rb") as handle:
                    fd = -1
                    raw = handle.read(max_batch_bytes + 1)
                    if len(raw) > max_batch_bytes:
                        quarantine_episode_spool(path)
                        stats["quarantined"] += 1
                        continue
                    envelope = orjson.loads(zlib.decompress(raw))
                    if not isinstance(envelope, dict) or envelope.get("format") != 1:
                        raise ValueError("Unsupported episode spool format")
                    project = envelope["project"]
                    run_id = envelope["run_id"]
                    writer_token = envelope.get("writer_token", "")
                    entries = envelope["entries"]
                    if not isinstance(entries, list):
                        raise ValueError("Invalid episode spool entries")
                    prepared = [
                        (dict(item[0]), str(item[1]), str(item[2])) for item in entries
                    ]
                    committed = commit_fn(
                        project, run_id, prepared, writer_token=writer_token
                    )
                    remove_episode_spool(path)
                    stats["replayed_batches"] += 1
                    stats["replayed_episodes"] += len(committed)
            except (
                Conflict,
                StaleWrite,
                FileNotFoundError,
                ValueError,
                KeyError,
                TypeError,
                zlib.error,
            ):
                quarantine_episode_spool(path)
                stats["quarantined"] += 1
            except (sqlite3.OperationalError, OSError):
                # Transient DB lock or I/O error: keep spool file intact for the next retry.
                continue
            finally:
                if fd >= 0:
                    os.close(fd)
    finally:
        os.close(dir_fd)
    return stats
