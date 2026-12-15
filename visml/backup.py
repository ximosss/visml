"""Offline, whole-data-directory backup; not a cross-file online snapshot.

Stop the service AND all SDK producers before calling create_backup. The service
flock, SQLite RESERVED locks, live-producer checks and source-tree fingerprints
are fail-closed checks, not a protocol for uncooperative concurrent writers.
Keep the directory quiescent until this call returns (including file writers).
Callers must prevent concurrent path renames/symlink swaps in source and parents.
Only regular files/directories are supported; symlinks and hardlinks are refused.

Bundles are uncompressed tar files with a versioned SHA-256 manifest. Hashes
provide corruption detection, NOT authentication. Local credentials/configuration
and locks are omitted by name, not by scanning arbitrary user data for secrets.
Restore requires a new destination and never merges with an existing directory.
Atomic directory publication requires Linux renameat2(RENAME_NOREPLACE) or macOS
renamex_np(RENAME_EXCL).
"""

from __future__ import annotations

import contextlib
import fcntl
import json
import os
import re
import shutil
import sqlite3
import tarfile
import tempfile
from pathlib import Path, PurePosixPath
from typing import Any

from visml import fs_ops
from visml.admission import BackupError, admission
from visml.fs_ops import CHUNK, MAX_BYTES, MAX_FILES, MAX_MANIFEST_BYTES

FORMAT_VERSION = 1

__all__ = [
    "CHUNK",
    "FORMAT_VERSION",
    "MAX_BYTES",
    "MAX_FILES",
    "MAX_MANIFEST_BYTES",
    "BackupError",
    "create_backup",
    "restore_backup",
]


def create_backup(output, *, data_dir=None) -> Path:
    """Create an offline backup while excluding any concurrent/pending move."""
    from visml.storage import data_root

    root = fs_ops.safe_path(data_root() if data_dir is None else data_dir)
    if not root.is_dir():
        raise BackupError("Backup source must be an existing directory")
    with admission(data_dir=root):
        return _create_backup_admitted(output, data_dir=root)


def _create_backup_admitted(output, *, data_dir=None) -> Path:
    """Create a new bundle from a stopped, quiescent data directory; return its path.

    No output is published if validation or consistency checking fails. Existing
    output paths are never replaced. Staging/output must be outside the data dir.
    A parent-directory fsync failure after publication raises OSError but leaves
    the published output in place; durability is then uncertain, so inspect it
    before retrying. It is never deleted as error recovery.
    """
    if data_dir is None:
        from visml.storage import data_root

        data_dir = data_root()
    root, output = fs_ops.safe_path(data_dir), fs_ops.safe_path(output)
    if not root.is_dir():
        raise BackupError("Data directory does not exist")
    if fs_ops.is_within(output, root):
        raise BackupError("Backup output must be outside the data directory")
    if output.exists():
        raise FileExistsError(output)
    if not output.parent.is_dir():
        raise BackupError("Output parent must exist")
    # Validate before opening any database or lock through a source-tree path.
    initial = fs_ops.fingerprint_tree(root)
    with contextlib.ExitStack() as stack:
        fd = os.open(
            root / "service.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600
        )
        lock = stack.enter_context(os.fdopen(fd, "a"))
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise BackupError("Service is active; stop it before backup") from exc
        databases = {}
        for name, (kind, _, _, excluded) in initial.items():
            if (
                kind != "file"
                or excluded
                or name.endswith(("-wal", "-shm", "-journal"))
            ):
                continue
            path = root / name
            if fs_ops.is_sqlite_file(path):
                conn = fs_ops.open_sqlite(path, "rw")
                stack.callback(conn.close)
                try:
                    conn.execute("BEGIN IMMEDIATE")
                except sqlite3.Error as exc:
                    raise BackupError(
                        "SQLite writer is active; offline backup required"
                    ) from exc
                fs_ops.assert_no_active_writers(conn)
                databases[name] = conn
        baseline = fs_ops.fingerprint_tree(root)
        for name in databases:
            if name not in baseline or baseline[name][1][:2] != initial[name][1][:2]:
                raise BackupError("SQLite path changed while acquiring locks")
        for name, (kind, _, _, excluded) in baseline.items():
            if (
                kind == "file"
                and not excluded
                and not name.endswith(("-wal", "-shm", "-journal"))
                and fs_ops.is_sqlite_file(root / name)
                and name not in databases
            ):
                raise BackupError("New SQLite database appeared while acquiring locks")
        with tempfile.TemporaryDirectory(
            prefix=".visml-backup-", dir=output.parent
        ) as tmp:
            stage = Path(tmp)
            payload = stage / "data"
            payload.mkdir()
            entries: list[dict[str, Any]] = []
            for name, (kind, _, _, excluded) in baseline.items():
                if excluded:
                    continue
                if name.endswith(("-wal", "-journal")):
                    base = name.rsplit("-", 1)[0]
                    if base not in databases:
                        raise BackupError(f"Orphan SQLite sidecar: {name}")
                    continue
                target = payload / name
                if kind == "directory":
                    target.mkdir(parents=True, exist_ok=True)
                    entries.append({"path": name, "type": "directory"})
                    continue
                target.parent.mkdir(parents=True, exist_ok=True)
                if name in databases:
                    with contextlib.closing(fs_ops.open_sqlite(root / name)) as source:
                        with contextlib.closing(sqlite3.connect(target)) as dest:
                            source.backup(dest)
                            # Make the standalone image independent of WAL/shm files.
                            dest.execute("PRAGMA journal_mode=DELETE")
                            fs_ops.check_sqlite_integrity(dest)
                            version = dest.execute("PRAGMA user_version").fetchone()[0]
                    extra = {"sqlite_user_version": version}
                else:
                    shutil.copyfile(root / name, target)
                    extra = {}
                entries.append(
                    {
                        "path": name,
                        "type": "file",
                        "size": target.stat().st_size,
                        "sha256": fs_ops.hash_file(target),
                        **extra,
                    }
                )
            manifest = {
                "format": "visml-offline-backup",
                "version": FORMAT_VERSION,
                "entries": entries,
            }
            raw = json.dumps(manifest, sort_keys=True).encode()
            if len(raw) > fs_ops.MAX_MANIFEST_BYTES:
                raise BackupError("Manifest exceeds size limit")
            (stage / "manifest.json").write_bytes(raw)
            bundle = stage / "bundle.tar"
            with tarfile.open(bundle, "w", format=tarfile.USTAR_FORMAT) as archive:
                archive.add(stage / "manifest.json", arcname="manifest.json")
                for entry in entries:
                    archive.add(
                        payload / entry["path"],
                        arcname="data/" + entry["path"],
                        recursive=False,
                    )
            if fs_ops.fingerprint_tree(root) != baseline:
                raise BackupError(
                    "Source tree changed during backup; no bundle published"
                )
            bundle.chmod(0o600)
            with bundle.open("rb") as handle:
                os.fsync(handle.fileno())
            os.link(bundle, output)  # atomic publication, no replacement
            fs_ops.fsync_directory(output.parent)
    return output


def _validate_tar_headers(bundle):
    """Bound parsing before tarfile can consume PAX/GNU extension payloads."""
    length = bundle.stat().st_size
    count = total = 0
    with bundle.open("rb") as stream:
        while True:
            header = stream.read(512)
            if len(header) != 512:
                raise BackupError("Truncated tar header")
            if header == bytes(512):
                tail = stream.read(10241)
                if len(tail) > 10240 or any(tail):
                    raise BackupError("Unexpected data after tar end marker")
                return
            try:
                member = tarfile.TarInfo.frombuf(header, "utf-8", "strict")
            except (tarfile.HeaderError, UnicodeError) as exc:
                raise BackupError("Invalid tar header") from exc
            if member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE):
                raise BackupError("Links and tar extensions are forbidden")
            count += 1
            total += member.size
            if (
                member.size < 0
                or count > fs_ops.MAX_FILES + 1
                or total > fs_ops.MAX_BYTES + fs_ops.MAX_MANIFEST_BYTES
            ):
                raise BackupError("Archive exceeds limits")
            end = stream.tell() + ((member.size + 511) // 512) * 512
            if end > length:
                raise BackupError("Truncated tar payload")
            stream.seek(end)


def restore_backup(bundle, destination) -> Path:
    """Validate an untrusted bundle in private staging, then publish a new directory.

    No extractall, links, compressed archives, duplicate paths or implicit entries
    are accepted. Hashes and SQLite integrity/version are checked before publish.
    Caller must keep the destination parent free of concurrent path manipulation.
    Directory fsync failure after rename raises OSError but leaves the published
    destination in place with uncertain durability; it is never rolled back.
    """
    bundle, destination = fs_ops.safe_path(bundle), fs_ops.safe_path(destination)
    if destination.exists():
        raise FileExistsError(destination)
    if not destination.parent.is_dir():
        raise BackupError("Destination parent must exist")
    _validate_tar_headers(bundle)
    with tempfile.TemporaryDirectory(
        prefix=".visml-restore-", dir=destination.parent
    ) as tmp:
        stage = Path(tmp) / "data"
        stage.mkdir(mode=0o700)
        with tarfile.open(bundle, "r:") as archive:
            first = archive.next()
            if (
                first is None
                or first.name != "manifest.json"
                or not first.isfile()
                or first.size > fs_ops.MAX_MANIFEST_BYTES
                or first.size < 0
            ):
                raise BackupError("Missing or oversized manifest")
            handle = archive.extractfile(first)
            assert handle is not None
            try:
                manifest = json.loads(handle.read(fs_ops.MAX_MANIFEST_BYTES + 1))
            except (ValueError, UnicodeError) as exc:
                raise BackupError("Invalid manifest") from exc
            if (
                not isinstance(manifest, dict)
                or manifest.get("format") != "visml-offline-backup"
                or type(manifest.get("version")) is not int
                or manifest["version"] != FORMAT_VERSION
            ):
                raise BackupError("Unsupported backup format/version")
            entries = manifest.get("entries")
            if not isinstance(entries, list) or len(entries) > fs_ops.MAX_FILES:
                raise BackupError("Invalid manifest entries")
            expected = {}
            total = 0
            for entry in entries:
                if not isinstance(entry, dict):
                    raise BackupError("Invalid manifest entry")
                name = entry.get("path")
                if not isinstance(name, str):
                    raise BackupError("Invalid manifest path")
                parts = fs_ops.validate_member_path(name)
                if name in expected or any(fs_ops.is_excluded_name(p) for p in parts):
                    raise BackupError("Duplicate or excluded manifest path")
                if name.endswith(("-wal", "-shm", "-journal")):
                    raise BackupError("SQLite sidecars are not allowed in bundles")
                if entry.get("type") == "file":
                    size = entry.get("size")
                    if (
                        type(size) is not int
                        or size < 0
                        or not re.fullmatch("[0-9a-f]{64}", str(entry.get("sha256")))
                    ):
                        raise BackupError("Invalid file size/hash")
                    total += size
                elif entry.get("type") != "directory":
                    raise BackupError("Invalid entry type")
                expected[name] = entry
            if total > fs_ops.MAX_BYTES:
                raise BackupError("Bundle exceeds size limit")
            for name in expected:
                for parent in PurePosixPath(name).parents:
                    if (
                        str(parent) != "."
                        and expected.get(str(parent), {}).get("type") != "directory"
                    ):
                        raise BackupError("Missing or conflicting parent directory")
            seen = set()
            for member in archive:
                # TarFile iteration may return the cached first header.
                if member is first:
                    continue
                parts = fs_ops.validate_member_path(member.name)
                if parts[0] != "data" or len(parts) < 2:
                    raise BackupError("Unexpected archive member")
                name = "/".join(parts[1:])
                entry = expected.get(name)
                if name in seen or entry is None:
                    raise BackupError("Duplicate or unlisted archive member")
                seen.add(name)
                target = stage / name
                if entry["type"] == "directory":
                    if not member.isdir() or member.size != 0:
                        raise BackupError("Invalid directory member")
                    target.mkdir(parents=True, exist_ok=True)
                else:
                    if not member.isfile() or member.size != entry["size"]:
                        raise BackupError("Invalid file member (links are forbidden)")
                    target.parent.mkdir(parents=True, exist_ok=True)
                    stream = archive.extractfile(member)
                    assert stream is not None
                    with target.open("xb") as out:
                        remaining = member.size
                        while remaining:
                            block = stream.read(min(fs_ops.CHUNK, remaining))
                            if not block:
                                raise BackupError("Truncated archive member")
                            out.write(block)
                            remaining -= len(block)
                        out.flush()
                        os.fsync(out.fileno())
                    if fs_ops.hash_file(target) != entry["sha256"]:
                        raise BackupError("File hash mismatch")
                    if fs_ops.is_sqlite_file(target):
                        with contextlib.closing(
                            fs_ops.open_sqlite(target, immutable=True)
                        ) as conn:
                            fs_ops.check_sqlite_integrity(conn)
                            if conn.execute("PRAGMA user_version").fetchone()[
                                0
                            ] != entry.get("sqlite_user_version"):
                                raise BackupError("SQLite version mismatch")
                            has_vis_migrations = (
                                conn.execute(
                                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_migrations'"
                                ).fetchone()
                                is not None
                            )
                        if has_vis_migrations:
                            # Rotate DB instance identity on restore (even when restored to the
                            # same filesystem path) while leaving zero WAL/SHM sidecar files.
                            with contextlib.closing(sqlite3.connect(target)) as wconn:
                                wconn.execute("PRAGMA journal_mode=DELETE")
                                from visml.storage import rotate_db_instance

                                rotate_db_instance(wconn)
                                wconn.commit()
                    elif "sqlite_user_version" in entry:
                        raise BackupError("Expected SQLite database")
            if seen != expected.keys():
                raise BackupError("Missing archive members")
        fs_ops.fsync_tree_directories(stage)
        fs_ops.publish_directory(stage, destination)
        # rename crosses two directories: persist removal from staging as well
        # as insertion into the destination parent. Do not undo a visible rename
        # if either fsync fails (another process may already be using the result).
        fs_ops.fsync_directory(stage.parent)
        fs_ops.fsync_directory(destination.parent)
    return destination
