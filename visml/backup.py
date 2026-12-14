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
import ctypes
import errno
import fcntl
import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
import sys
import tarfile
import tempfile
from pathlib import Path, PurePosixPath

from visml.admission import BackupError, admission, alive
from visml.admission import safe_path as _path
from visml.sidecar import CACHE_DIRNAME

FORMAT_VERSION = 1
MAX_FILES = 100_000
MAX_BYTES = 20 * 1024**3
MAX_MANIFEST_BYTES = 16 * 1024**2
CHUNK = 1024 * 1024


def _excluded(name: str) -> bool:
    name = name.lower()
    return (
        name in {"locks", "lock", "service.token", ".env", "config", "settings"}
        or name.startswith(("agent-profiles", "secret", "credential", ".env."))
        or name.endswith((".lock", ".token", ".key", ".pem"))
        or name
        in {
            "config.json",
            "config.yaml",
            "config.yml",
            "config.toml",
            "settings.json",
            "settings.yaml",
            "settings.yml",
            "settings.toml",
        }
    )


def _hash(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while block := handle.read(CHUNK):
            digest.update(block)
    return digest.hexdigest()


def _tree(root: Path):
    """Fingerprint also excluded local files, but not transient lock/shm files."""
    result: dict[
        str, tuple[str, tuple[int, int, int, int, int, int], str | None, bool]
    ] = {}
    count = size = 0

    def walk(directory, omitted=False):
        nonlocal count, size
        for path in sorted(directory.iterdir()):
            if (
                directory == root
                and path.name == CACHE_DIRNAME
                and path.is_dir()
                and not path.is_symlink()
            ):
                continue
            info = path.lstat()
            name = path.relative_to(root).as_posix()
            _member_path(name)
            if stat.S_ISLNK(info.st_mode):
                raise BackupError(f"Symlink in data directory: {name}")
            if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                raise BackupError(f"Non-regular data path: {name}")
            count += 1
            if count > MAX_FILES:
                raise BackupError("Too many data paths")
            excluded = omitted or _excluded(path.name)
            metadata = (
                info.st_dev,
                info.st_ino,
                info.st_mode,
                info.st_size,
                info.st_mtime_ns,
                info.st_ctime_ns,
            )
            if path.is_dir():
                result[name] = ("directory", metadata, None, excluded)
                walk(path, excluded)
            else:
                if info.st_nlink != 1:
                    raise BackupError(f"Hardlinked source file: {name}")
                size += info.st_size
                if size > MAX_BYTES:
                    raise BackupError("Data directory exceeds size limit")
                # SQLite shared memory and locks change as our own readers attach.
                if path.name.endswith(("-shm", ".lock")):
                    continue
                result[name] = ("file", metadata, _hash(path), excluded)

    walk(root)
    return result


def _is_db(path: Path) -> bool:
    with path.open("rb") as handle:
        header = handle.read(16)
    return header == b"SQLite format 3\x00" or path.suffix.lower() in {
        ".db",
        ".sqlite",
        ".sqlite3",
    }


def _connect(path: Path, mode="ro", *, immutable=False):
    uri = path.as_uri() + f"?mode={mode}" + ("&immutable=1" if immutable else "")
    conn = sqlite3.connect(uri, uri=True, timeout=0)
    conn.row_factory = sqlite3.Row
    return conn


def _integrity(conn):
    if [r[0] for r in conn.execute("PRAGMA integrity_check")] != ["ok"]:
        raise BackupError("SQLite integrity check failed")


def _writers(conn):
    tables = {
        r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }
    if "vis_run_producers" in tables:
        for row in conn.execute(
            "SELECT * FROM vis_run_producers WHERE status='running'"
        ):
            if alive(row):
                raise BackupError("Active SDK writer; stop all producers before backup")
    if "vis_run_state" in tables:
        for row in conn.execute(
            "SELECT source,provenance FROM vis_run_state WHERE status='running'"
        ):
            if row["source"] != "sdk":
                continue
            try:
                pid = json.loads(row["provenance"])["pid"]
                if type(pid) is not int or pid <= 0:
                    raise ValueError("invalid PID")
            except (ValueError, KeyError, TypeError) as exc:
                raise BackupError("Cannot prove SDK writer is offline") from exc
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                continue
            except PermissionError:
                pass
            raise BackupError("Active SDK writer; stop all producers before backup")


def _within(path, root):
    return path == root or root in path.parents


def _fsync_directory(path: Path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _fsync_tree_directories(root: Path):
    # Children must be durable before the directory entries pointing to them.
    for directory, _, _ in os.walk(root, topdown=False):
        _fsync_directory(Path(directory))


def create_backup(output, *, data_dir=None) -> Path:
    """Create an offline backup while excluding any concurrent/pending move."""
    from visml.storage import data_root

    root = _path(data_root() if data_dir is None else data_dir)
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
    root, output = _path(data_dir), _path(output)
    if not root.is_dir():
        raise BackupError("Data directory does not exist")
    if _within(output, root):
        raise BackupError("Backup output must be outside the data directory")
    if output.exists():
        raise FileExistsError(output)
    if not output.parent.is_dir():
        raise BackupError("Output parent must exist")
    # Validate before opening any database or lock through a source-tree path.
    initial = _tree(root)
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
            if _is_db(path):
                conn = _connect(path, "rw")
                stack.callback(conn.close)
                try:
                    conn.execute("BEGIN IMMEDIATE")
                except sqlite3.Error as exc:
                    raise BackupError(
                        "SQLite writer is active; offline backup required"
                    ) from exc
                _writers(conn)
                databases[name] = conn
        baseline = _tree(root)
        for name in databases:
            if name not in baseline or baseline[name][1][:2] != initial[name][1][:2]:
                raise BackupError("SQLite path changed while acquiring locks")
        for name, (kind, _, _, excluded) in baseline.items():
            if (
                kind == "file"
                and not excluded
                and not name.endswith(("-wal", "-shm", "-journal"))
                and _is_db(root / name)
                and name not in databases
            ):
                raise BackupError("New SQLite database appeared while acquiring locks")
        with tempfile.TemporaryDirectory(
            prefix=".visml-backup-", dir=output.parent
        ) as tmp:
            stage = Path(tmp)
            payload = stage / "data"
            payload.mkdir()
            entries = []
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
                    with contextlib.closing(_connect(root / name)) as source:
                        with contextlib.closing(sqlite3.connect(target)) as dest:
                            source.backup(dest)
                            # Make the standalone image independent of WAL/shm files.
                            dest.execute("PRAGMA journal_mode=DELETE")
                            _integrity(dest)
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
                        "sha256": _hash(target),
                        **extra,
                    }
                )
            manifest = {
                "format": "visml-offline-backup",
                "version": FORMAT_VERSION,
                "entries": entries,
            }
            raw = json.dumps(manifest, sort_keys=True).encode()
            if len(raw) > MAX_MANIFEST_BYTES:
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
            if _tree(root) != baseline:
                raise BackupError(
                    "Source tree changed during backup; no bundle published"
                )
            bundle.chmod(0o600)
            with bundle.open("rb") as handle:
                os.fsync(handle.fileno())
            os.link(bundle, output)  # atomic publication, no replacement
            _fsync_directory(output.parent)
    return output


def _member_path(name):
    if not isinstance(name, str) or not name or "\\" in name or "\x00" in name:
        raise BackupError("Invalid archive path")
    parts = name.split("/")
    if any(p in {"", ".", ".."} for p in parts) or PurePosixPath(name).is_absolute():
        raise BackupError("Unsafe archive path")
    return parts


def _publish_directory(source, destination):
    libc = ctypes.CDLL(None, use_errno=True)
    rename = getattr(libc, "renameat2", None)
    if rename is not None:
        rename.argtypes = [
            ctypes.c_int,
            ctypes.c_char_p,
            ctypes.c_int,
            ctypes.c_char_p,
            ctypes.c_uint,
        ]
        rename.restype = ctypes.c_int
        failed = rename(-100, os.fsencode(source), -100, os.fsencode(destination), 1)
    elif sys.platform == "darwin" and getattr(libc, "renamex_np", None) is not None:
        renamex = libc.renamex_np
        renamex.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
        renamex.restype = ctypes.c_int
        # macOS <sys/stdio.h>: RENAME_EXCL (0x00000004) fails with EEXIST if target exists.
        failed = renamex(os.fsencode(source), os.fsencode(destination), 0x00000004)
    else:
        raise BackupError(
            "Atomic no-replace restore requires Linux renameat2 or macOS renamex_np"
        )
    if failed:
        code = ctypes.get_errno()
        if code == errno.EEXIST:
            raise FileExistsError(destination)
        raise OSError(code, os.strerror(code), str(destination))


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
                or count > MAX_FILES + 1
                or total > MAX_BYTES + MAX_MANIFEST_BYTES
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
    bundle, destination = _path(bundle), _path(destination)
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
                or first.size > MAX_MANIFEST_BYTES
                or first.size < 0
            ):
                raise BackupError("Missing or oversized manifest")
            handle = archive.extractfile(first)
            assert handle is not None
            try:
                manifest = json.loads(handle.read(MAX_MANIFEST_BYTES + 1))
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
            if not isinstance(entries, list) or len(entries) > MAX_FILES:
                raise BackupError("Invalid manifest entries")
            expected = {}
            total = 0
            for entry in entries:
                if not isinstance(entry, dict):
                    raise BackupError("Invalid manifest entry")
                name = entry.get("path")
                if not isinstance(name, str):
                    raise BackupError("Invalid manifest path")
                parts = _member_path(name)
                if name in expected or any(_excluded(p) for p in parts):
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
            if total > MAX_BYTES:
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
                parts = _member_path(member.name)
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
                            block = stream.read(min(CHUNK, remaining))
                            if not block:
                                raise BackupError("Truncated archive member")
                            out.write(block)
                            remaining -= len(block)
                        out.flush()
                        os.fsync(out.fileno())
                    if _hash(target) != entry["sha256"]:
                        raise BackupError("File hash mismatch")
                    if _is_db(target):
                        with contextlib.closing(
                            _connect(target, immutable=True)
                        ) as conn:
                            _integrity(conn)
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
        _fsync_tree_directories(stage)
        _publish_directory(stage, destination)
        # rename crosses two directories: persist removal from staging as well
        # as insertion into the destination parent. Do not undo a visible rename
        # if either fsync fails (another process may already be using the result).
        _fsync_directory(stage.parent)
        _fsync_directory(destination.parent)
    return destination
