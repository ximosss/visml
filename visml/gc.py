"""Offline storage garbage collection and SQLite page reclamation.

Sweeps unreferenced files across managed media (`media/`), externalized episode
CAS blobs (`.visml-blobs/sha256/`), managed resources (`.visml-resources/sha256/`),
artifact CAS blobs (`artifacts/<proj>/blobs/sha256/`, including `.partial.`
uploads), and stale/obsolete disposable sidecars (`.visml-cache/`), then
reclaims SQLite freelist pages via `PRAGMA incremental_vacuum` or `--full-vacuum`.

Safety invariants:
- Strictly offline: requires exclusive admission lock, exclusive `service.lock`,
  no pending run moves, and `BEGIN IMMEDIATE` + zero live writers across EVERY
  project database in the data root.
- Cross-project reference safe: always scans EVERY `<root>/*.db` before deleting
  any file so cross-project borrowed media (`vis move-run`) and deduplicated CAS
  blobs are never swept while referenced by another project.
- Never follows symlinks.
"""

from __future__ import annotations

import contextlib
import contextvars
import fcntl
import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
import zlib
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from trackio.console import CONSOLE_FILE_PREFIX, CONSOLE_FILE_SUFFIX
from trackio.utils import canonical_project_name
from visml import fs_ops
from visml.admission import (
    JOURNAL,
    BackupError,
    PendingRunMove,
    RunMoveError,
    admission_lock,
    require_regular_file,
    resolve_root,
    sqlite_tables,
    validate_project_id,
)
from visml.media_refs import MEDIA_COLUMNS, media_paths
from visml.rollout_media import (
    EPISODE_BLOB_DIRNAME,
    decode_episode_blob,
    episode_blob_relpath,
    parse_episode_blob_ref,
)
from visml.sidecar import CACHE_DIRNAME
from visml.storage import data_root, detect_filesystem, digest, rotate_db_instance

__all__ = ["collect_garbage"]

_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_ROLLOUT_SIDECAR_RE = re.compile(
    r"^(samples|traces)-v(\d+)-([0-9a-f]+)\.sqlite(?:-wal|-shm)?$"
)
_QUERY_SIDECAR_RE = re.compile(r"^query-v(\d+)-([0-9a-f]+)\.sqlite(?:-wal|-shm)?$")
_SERIES_SIDECAR_RE = re.compile(r"^series-v(\d+)\.sqlite(?:-wal|-shm)?$")


def _normalize_media_rel(raw_path: str) -> str | None:
    cleaned = raw_path.replace("\\", "/").lstrip("/")
    if not cleaned:
        return None
    # Trackio `file_path` and Vis-ML `media.path` are always relative to `<root>/media/`.
    # Never strip a leading `media/` segment because `"media"` itself is a valid project ID.
    rel = f"media/{cleaned}"
    parts = rel.split("/")
    if any(part in {"", ".", ".."} for part in parts):
        return None
    return rel


def _register_pending_upload(
    root: Path,
    proj_id: str,
    file_path: Any,
    kind: Any,
    digest_val: Any,
    live_media: set[str],
    live_artifacts_by_project: dict[str, set[str]],
) -> None:
    """Protect pending media and artifact blobs regardless of absolute or relative file_path."""
    canonical_proj = canonical_project_name(proj_id)
    if isinstance(digest_val, str) and _SHA256_RE.fullmatch(digest_val):
        if kind == "artifact_blob":
            proj_set = live_artifacts_by_project.setdefault(proj_id, set())
            canonical_set = live_artifacts_by_project.setdefault(canonical_proj, set())
            proj_set.add(
                f"artifacts/{proj_id}/blobs/sha256/{digest_val[:2]}/{digest_val}"
            )
            canonical_set.add(
                f"artifacts/{canonical_proj}/blobs/sha256/{digest_val[:2]}/{digest_val}"
            )
    if not isinstance(file_path, str) or not file_path:
        return
    normalized_fp = file_path.replace("\\", "/")
    rel_under_root: str | None = None
    fp_obj = Path(normalized_fp)
    if fp_obj.is_absolute():
        for base in dict.fromkeys((root, root.resolve())):
            try:
                rel_under_root = fp_obj.relative_to(base).as_posix()
                break
            except ValueError:
                continue
        if rel_under_root is None:
            # Handle symlinked parent segments on macOS/Linux (e.g., /var -> /private/var)
            # without dereferencing the leaf file itself.
            try:
                parent_rel = (
                    fp_obj.parent.resolve().relative_to(root.resolve()).as_posix()
                )
                rel_under_root = (
                    fp_obj.name if parent_rel == "." else f"{parent_rel}/{fp_obj.name}"
                )
            except (ValueError, OSError):
                rel_under_root = None
    if rel_under_root is not None:
        parts = rel_under_root.split("/")
        if any(part in {"", ".", ".."} for part in parts):
            return
        if parts[0] == "media" and len(parts) >= 2:
            live_media.add(rel_under_root)
            return
        if parts[0] == "artifacts" and len(parts) >= 2:
            live_artifacts_by_project.setdefault(parts[1], set()).add(rel_under_root)
            return
    if kind == "artifact_blob":
        return
    rel = _normalize_media_rel(normalized_fp)
    if rel is not None:
        live_media.add(rel)


def _lstat_dir_no_symlink(path: Path, stage: str) -> bool:
    """Return True iff `path` is a real directory with zero symlink ancestors; fail closed on symlinks."""
    fs_ops.safe_path(path)
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    except OSError as exc:
        raise BackupError(f"[{stage}] Cannot inspect {path}: {exc}") from exc
    if stat.S_ISLNK(info.st_mode):
        raise BackupError(f"[{stage}] Symlink path is not allowed: {path}")
    return stat.S_ISDIR(info.st_mode)


def _check_db_sidecars_no_symlink(db_path: Path, stage: str) -> None:
    """Reject symlinked SQLite WAL/SHM/journal sidecars before opening a project DB."""
    for suffix in ("-wal", "-shm", "-journal"):
        sidecar = Path(f"{db_path}{suffix}")
        try:
            info = sidecar.lstat()
        except FileNotFoundError:
            continue
        except OSError as exc:
            raise BackupError(f"[{stage}] Cannot inspect {sidecar}: {exc}") from exc
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
            raise BackupError(
                f"[{stage}] Unsafe SQLite sidecar path is not allowed: {sidecar}"
            )


def _scan_json_text_for_media(
    table: str, field: str, text: Any, live_media: set[str]
) -> None:
    try:
        for path in media_paths(table, field, text):
            rel = _normalize_media_rel(path)
            if rel is None:
                raise ValueError("Invalid media path")
            live_media.add(rel)
    except (ValueError, RecursionError) as exc:
        raise BackupError("Cannot determine live media from project JSON") from exc


def _scan_db_references(
    conn: sqlite3.Connection,
    proj_id: str,
    root: Path,
    live_media: set[str],
    live_episode_blobs: set[str],
    live_resources: set[str],
    live_artifacts_by_project: dict[str, set[str]],
    console_ids: dict[fs_ops.FileIdentity, set[str]],
) -> None:
    tables = sqlite_tables(conn)
    # The project directory can itself have a case or Unicode alias. The
    # immutable run ID survives renames, nested display names and redirects.
    directory = fs_ops.file_identity(root / "media" / canonical_project_name(proj_id))
    if directory is not None:
        owners = console_ids.setdefault(directory, set())
        for table in ("configs", "vis_run_state", "vis_run_redirects"):
            if table not in tables:
                continue
            columns = {r[1] for r in conn.execute(f'PRAGMA table_info("{table}")')}
            if "run_id" in columns:
                owners.update(
                    hashlib.sha256(rid.encode()).hexdigest()
                    for (rid,) in conn.execute(f'SELECT run_id FROM "{table}"')
                    if rid
                )

    for table, fields in MEDIA_COLUMNS:
        if table not in tables:
            continue
        columns = {row[1] for row in conn.execute(f'PRAGMA table_info("{table}")')}
        for field in fields:
            if field not in columns:
                continue
            for (val,) in conn.execute(f'SELECT "{field}" FROM "{table}"'):
                _scan_json_text_for_media(table, field, val, live_media)

    if "pending_uploads" in tables:
        pu_cols = {
            row[1] for row in conn.execute('PRAGMA table_info("pending_uploads")')
        }
        select_cols = [c for c in ("file_path", "kind", "digest") if c in pu_cols]
        if select_cols:
            col_sql = ", ".join(f'"{c}"' for c in select_cols)
            for row in conn.execute(f"SELECT {col_sql} FROM pending_uploads"):
                row_map = dict(zip(select_cols, row, strict=True))
                _register_pending_upload(
                    root,
                    proj_id,
                    row_map.get("file_path"),
                    row_map.get("kind"),
                    row_map.get("digest"),
                    live_media,
                    live_artifacts_by_project,
                )

    if "vis_episode_payloads" in tables:
        for (raw,) in conn.execute("SELECT payload FROM vis_episode_payloads"):
            if raw is None:
                continue
            try:
                ref = parse_episode_blob_ref(raw)
            except ValueError as exc:
                raise BackupError(
                    f"Corrupt episode blob reference in {proj_id}: {exc}"
                ) from exc
            if ref is not None:
                live_episode_blobs.add(episode_blob_relpath(ref[0]))
            try:
                decoded = decode_episode_blob(raw, root=root)
            except (ValueError, OSError, zlib.error) as exc:
                raise BackupError(
                    f"Corrupt or unreadable episode blob in {proj_id}: {exc}"
                ) from exc
            _scan_json_text_for_media(
                "vis_episode_payloads", "payload", decoded, live_media
            )

    # 3. Managed CAS resources (.visml-resources/sha256/...)
    if "vis_resources" in tables:
        for (payload,) in conn.execute("SELECT payload FROM vis_resources"):
            try:
                record = json.loads(payload)
            except (TypeError, ValueError, RecursionError) as exc:
                raise BackupError("Cannot determine live resource references") from exc
            if not isinstance(record, dict):
                raise BackupError("Invalid resource record")
            managed_path = record.get("managed_path")
            has_valid_managed = False
            if isinstance(managed_path, str) and managed_path.startswith(
                ".visml-resources/sha256/"
            ):
                live_resources.add(managed_path)
                has_valid_managed = True
            sha = record.get("sha256")
            has_valid_sha = False
            if isinstance(sha, str) and _SHA256_RE.fullmatch(sha):
                live_resources.add(f".visml-resources/sha256/{sha[:2]}/{sha}")
                has_valid_sha = True
            if (
                record.get("status") == "available"
                and not has_valid_managed
                and not has_valid_sha
            ):
                raise BackupError("Invalid available resource record")

    # 4. Trackio artifact CAS blobs (artifacts/<proj>/blobs/sha256/<hh>/<digest>)
    if "artifact_versions" in tables:
        proj_set = live_artifacts_by_project.setdefault(proj_id, set())
        canonical_proj = canonical_project_name(proj_id)
        canonical_set = live_artifacts_by_project.setdefault(canonical_proj, set())
        for (manifest_text,) in conn.execute("SELECT manifest FROM artifact_versions"):
            try:
                entries = json.loads(manifest_text)
            except (TypeError, ValueError, RecursionError) as exc:
                raise BackupError("Cannot determine live artifact references") from exc
            if not isinstance(entries, list):
                raise BackupError("Invalid artifact manifest")
            for entry in entries:
                if not isinstance(entry, dict):
                    raise BackupError("Invalid artifact entry")
                if "ref" in entry:
                    continue
                sha = entry.get("digest")
                if not isinstance(sha, str) or not _SHA256_RE.fullmatch(sha):
                    raise BackupError("Invalid artifact digest")
                proj_set.add(f"artifacts/{proj_id}/blobs/sha256/{sha[:2]}/{sha}")
                canonical_set.add(
                    f"artifacts/{canonical_proj}/blobs/sha256/{sha[:2]}/{sha}"
                )


_SCAN_STATS: contextvars.ContextVar[dict[Path, os.stat_result] | None] = (
    contextvars.ContextVar("_visml_gc_scan_stats", default=None)
)


def _iter_regular_files_no_symlink(base: Path) -> list[Path]:
    """Return sorted regular files under `base`, never traversing or yielding symlinks."""
    fs_ops.safe_path(base)
    try:
        base_info = base.lstat()
    except FileNotFoundError:
        return []
    except OSError as exc:
        raise BackupError(f"[scan] Cannot inspect {base}: {exc}") from exc
    if stat.S_ISLNK(base_info.st_mode):
        raise BackupError(f"[scan] Symlink path is not allowed: {base}")
    if not stat.S_ISDIR(base_info.st_mode):
        return []
    found: list[Path] = []
    scan_stats = _SCAN_STATS.get()
    stack = [base]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as entries:
                children = sorted(entries, key=lambda e: e.name)
        except OSError as exc:
            raise BackupError(f"[scan] Cannot scan {current}: {exc}") from exc
        for entry in children:
            try:
                info = entry.stat(follow_symlinks=False)
            except OSError as exc:
                raise BackupError(f"[scan] Cannot inspect {entry.path}: {exc}") from exc
            if stat.S_ISLNK(info.st_mode):
                continue
            p = Path(entry.path)
            if stat.S_ISDIR(info.st_mode):
                stack.append(p)
            elif stat.S_ISREG(info.st_mode):
                found.append(p)
                if scan_stats is not None:
                    scan_stats[p] = info
    found.sort()
    return found


def _prune_empty_dirs(root: Path, base: Path) -> None:
    """Remove empty real subdirectories under `base` using dir_fd (never removing `base` itself)."""
    try:
        if not _lstat_dir_no_symlink(base, "prune"):
            return
    except BackupError:
        return
    dirs: list[Path] = []
    stack = [base]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as entries:
                for entry in entries:
                    try:
                        info = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if stat.S_ISDIR(info.st_mode) and not stat.S_ISLNK(info.st_mode):
                        p = Path(entry.path)
                        dirs.append(p)
                        stack.append(p)
        except OSError:
            continue
    for d in sorted(dirs, key=lambda p: len(p.parts), reverse=True):
        try:
            rel = d.relative_to(root).as_posix()
            with _open_verified_parent(root, rel, "prune") as (parent_fd, leaf):
                os.rmdir(leaf, dir_fd=parent_fd)
        except (BackupError, OSError, ValueError):
            pass


def _db_disk_bytes(db_path: Path) -> int:
    total = 0
    for suffix in ("", "-wal", "-shm"):
        p = Path(f"{db_path}{suffix}")
        try:
            info = p.lstat()
            if stat.S_ISREG(info.st_mode):
                total += info.st_size
        except OSError:
            pass
    return total


def _is_live_sidecar(
    filename: str, live_rollout_digests: set[str], live_query_hashes: set[str]
) -> bool:
    m = _ROLLOUT_SIDECAR_RE.fullmatch(filename)
    if m:
        kind, ver, dig = m.group(1), m.group(2), m.group(3)
        if kind == "samples":
            return ver == "2" and dig in live_rollout_digests
        return ver == "1" and dig in live_rollout_digests
    m = _QUERY_SIDECAR_RE.fullmatch(filename)
    if m:
        ver, dig = m.group(1), m.group(2)
        return ver == "2" and dig in live_query_hashes
    m = _SERIES_SIDECAR_RE.fullmatch(filename)
    if m:
        return m.group(1) == "4"
    # Unknown files inside .visml-cache are left untouched to fail safe.
    return True


def _has_pending_inbox_files(root: Path) -> str | None:
    """Return a reason if unreplayed inbox JSONL fragments or episode spools exist."""
    inbox = root / "inbox"
    if not _lstat_dir_no_symlink(inbox, "inbox"):
        return None
    for path in _iter_regular_files_no_symlink(inbox):
        if path.name.endswith(".jsonl") and not path.name.startswith("."):
            return "Pending JSONL inbox fragments exist; recover/replay before running vis gc"
    ep_spool = inbox / "episodes"
    if _lstat_dir_no_symlink(ep_spool, "inbox"):
        for path in _iter_regular_files_no_symlink(ep_spool):
            if path.name.endswith(".epbatch") and not path.name.startswith("."):
                return (
                    "Pending episode spool batches exist; replay before running vis gc"
                )
    return None


def _native_protection(
    root: Path,
    rel: str,
    console_ids: dict[fs_ops.FileIdentity, set[str]],
) -> str | None:
    parts = rel.split("/")
    if len(parts) < 3:
        return None
    project_dir = root / "media" / parts[1]
    # save(project=...) is valid even before the first run creates a DB.
    if parts[2] == "files" or (
        parts[2].casefold() == "files"
        and fs_ops.file_identity(project_dir / parts[2])
        == fs_ops.file_identity(project_dir / "files")
    ):
        return "sdk-save"
    filename = parts[-1]
    if filename.startswith(CONSOLE_FILE_PREFIX) and filename.endswith(
        CONSOLE_FILE_SUFFIX
    ):
        fields = filename.removesuffix(CONSOLE_FILE_SUFFIX).rsplit("-", 2)
        if (
            len(fields) != 3
            or not _SHA256_RE.fullmatch(fields[1])
            or not fields[2].isdigit()
        ):
            return "unknown-console"
        directory = fs_ops.file_identity(project_dir)
        if directory is not None and fields[1] in console_ids.get(directory, set()):
            return "live-console"
    return None


def _live_identities(root: Path, paths: set[str]) -> set[fs_ops.FileIdentity]:
    result = set()
    for rel in paths:
        fs_ops.validate_member_path(rel)
        identity = fs_ops.file_identity(root / rel)
        if identity is not None:
            result.add(identity)
    return result


def _remove_project_rollout_sidecars(root: Path, proj_id: str) -> None:
    """Remove disposable rollout sidecars for `proj_id` after full VACUUM renumbers rowids."""
    cache_dir = root / CACHE_DIRNAME
    if not cache_dir.is_dir() or cache_dir.is_symlink():
        return
    dig = digest(proj_id)
    for kind, ver in (("traces", "1"), ("samples", "2")):
        for suffix in ("", "-wal", "-shm"):
            p = cache_dir / f"{kind}-v{ver}-{dig}.sqlite{suffix}"
            try:
                info = p.lstat()
                if stat.S_ISREG(info.st_mode):
                    p.unlink(missing_ok=True)
            except OSError:
                pass


@dataclass(frozen=True)
class _PlanItem:
    category: str
    path: str
    decision: str
    reason: str
    identity: fs_ops.FileIdentity
    size: int
    modified: int

    def describe(self) -> dict[str, Any]:
        return dict(
            category=self.category,
            path=self.path,
            decision=self.decision,
            reason=self.reason,
            bytes=self.size,
        )


@contextlib.contextmanager
def _open_verified_parent(root: Path, rel: str, stage: str):
    """Walk `rel` from `root` with O_NOFOLLOW and yield `(parent_fd, leaf_name)`."""
    fs_ops.validate_member_path(rel)
    parts = rel.split("/")
    open_flags = (
        os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    )
    try:
        cur_fd = os.open(root, open_flags)
    except OSError as exc:
        raise BackupError(f"[{stage}] Cannot open root for {rel}: {exc}") from exc
    try:
        for seg in parts[:-1]:
            try:
                next_fd = os.open(seg, open_flags, dir_fd=cur_fd)
            except OSError as exc:
                raise BackupError(
                    f"[{stage}] Directory unavailable or symlink on {rel}: {exc}"
                ) from exc
            os.close(cur_fd)
            cur_fd = next_fd
        yield cur_fd, parts[-1]
    finally:
        os.close(cur_fd)


def _verify_item_in_parent(
    parent_fd: int, leaf: str, item: _PlanItem, stage: str
) -> None:
    try:
        info = os.lstat(leaf, dir_fd=parent_fd)
    except OSError as exc:
        raise BackupError(
            f"[{stage}] GC target unavailable ({item.path}): {exc}"
        ) from exc
    if (
        not stat.S_ISREG(info.st_mode)
        or (info.st_dev, info.st_ino) != item.identity
        or info.st_size != item.size
        or info.st_mtime_ns != item.modified
    ):
        raise BackupError(f"[{stage}] File changed during GC ({item.path})")


def _project_inventory(root: Path, stage: str) -> list[Path]:
    # Exhaust the iterator here: a partial inventory is never a valid snapshot.
    try:
        return sorted(p for p in root.iterdir() if p.name.endswith(".db"))
    except OSError as exc:
        raise BackupError(
            f"[{stage}] Cannot scan project inventory at {root}: {exc}"
        ) from exc


@contextlib.contextmanager
def _gc_io_errors(root: Path):
    """Keep uncategorized OS, SQLite, and file-safety failures in the GC error contract."""
    try:
        yield
    except (BackupError, PendingRunMove):
        raise
    except (OSError, sqlite3.Error, RunMoveError) as exc:
        raise BackupError(f"GC filesystem error at {root}: {exc}") from exc


def _execute_plan(
    root: Path,
    plan: list[_PlanItem],
    databases: list[tuple[str, Path, sqlite3.Connection, fs_ops.FileIdentity]],
) -> None:
    """Recheck the complete snapshot before the first unlink, under all offline locks."""
    pending = _has_pending_inbox_files(root)
    if pending:
        raise BackupError(pending)
    if os.path.lexists(root / JOURNAL):
        raise PendingRunMove("Pending run move during GC")
    current_dbs = set(_project_inventory(root, "preflight"))
    if current_dbs != {path for _, path, _, _ in databases}:
        raise BackupError("[preflight] Project inventory changed during GC")
    for _, db_path, conn, expected_id in databases:
        try:
            info = db_path.lstat()
        except OSError as exc:
            raise BackupError(
                f"[preflight] Project DB unavailable ({db_path.name}): {exc}"
            ) from exc
        if (
            stat.S_ISLNK(info.st_mode)
            or not stat.S_ISREG(info.st_mode)
            or (info.st_dev, info.st_ino) != expected_id
        ):
            raise BackupError(
                f"[preflight] Project DB replaced during GC ({db_path.name})"
            )
        fs_ops.assert_no_active_writers(conn)

    # Full preflight verification before unlinking the very first file.
    for item in plan:
        fs_ops.safe_path(root / item.path)
        with _open_verified_parent(root, item.path, "preflight") as (parent_fd, leaf):
            _verify_item_in_parent(parent_fd, leaf, item, "preflight")

    orphans = [item for item in plan if item.decision == "orphan"]
    deleted: list[str] = []
    for idx, item in enumerate(orphans):
        try:
            fs_ops.safe_path(root / item.path)
            with _open_verified_parent(root, item.path, "unlink") as (parent_fd, leaf):
                _verify_item_in_parent(parent_fd, leaf, item, "unlink")
                os.unlink(leaf, dir_fd=parent_fd)
            deleted.append(item.path)
        except (BackupError, OSError) as exc:
            remaining = [o.path for o in orphans[idx + 1 :]]
            err = BackupError(
                f"[unlink] GC stopped on {item.path} "
                f"(deleted={len(deleted)}, remaining={len(remaining)}): {exc}"
            )
            err.gc_progress = {  # type: ignore[attr-defined]
                "deleted": list(deleted),
                "failed": item.path,
                "remaining": remaining,
            }
            raise err from exc


def collect_garbage(
    project: str | None = None,
    *,
    data_dir: str | Path | None = None,
    dry_run: bool = False,
    full_vacuum: bool = False,
) -> dict[str, Any]:
    """Sweep orphan media/blobs/resources/artifacts/sidecars and reclaim SQLite space."""
    raw_dir = data_root() if data_dir is None else data_dir
    try:
        root = resolve_root(raw_dir)
    except (OSError, RunMoveError) as exc:
        if isinstance(exc, FileNotFoundError):
            raise FileNotFoundError(f"Data directory not found: {raw_dir}") from exc
        raise BackupError(f"GC filesystem error at {raw_dir}: {exc}") from exc
    try:
        root_info = root.lstat()
    except FileNotFoundError as exc:
        raise FileNotFoundError(f"Data directory not found: {root}") from exc
    except OSError as exc:
        raise BackupError(f"GC filesystem error at {root}: {exc}") from exc
    if stat.S_ISLNK(root_info.st_mode):
        raise BackupError(f"Symlink path is not allowed: {root}")
    if not stat.S_ISDIR(root_info.st_mode):
        raise FileNotFoundError(f"Data directory not found: {root}")
    if project is not None:
        validate_project_id(project)
        target_db = root / f"{project}.db"
        try:
            target_info = target_db.lstat()
        except FileNotFoundError as exc:
            raise FileNotFoundError(f"Project not found: {project}") from exc
        except OSError as exc:
            raise BackupError(f"GC filesystem error at {target_db}: {exc}") from exc
        if stat.S_ISLNK(target_info.st_mode):
            raise BackupError(f"Symlink path is not allowed: {target_db}")
        if not stat.S_ISREG(target_info.st_mode):
            raise BackupError(f"Project database is not a regular file: {target_db}")

    filesystem = detect_filesystem(root)
    if not dry_run and (
        filesystem["is_network_fs"] or filesystem["fstype"] == "unknown"
    ):
        raise BackupError(
            "Unverified filesystem identity: only GC preview (--dry-run) is available"
        )
    with _gc_io_errors(root), admission_lock(root, exclusive=True):
        marker = root / JOURNAL
        if marker.exists() or marker.is_symlink():
            raise PendingRunMove(
                "Pending run move; stop writers and call recover_run_moves before gc"
            )
        with contextlib.ExitStack() as stack:
            lock_path = root / "service.lock"
            if lock_path.is_symlink() or lock_path.exists():
                require_regular_file(lock_path)
            fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            lock = stack.enter_context(os.fdopen(fd, "a"))
            lock_stat = os.fstat(lock.fileno())
            if not stat.S_ISREG(lock_stat.st_mode) or lock_stat.st_nlink != 1:
                raise BackupError(f"Invalid service lock file: {lock_path}")
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise BackupError(
                    "Service is active; stop it before running vis gc"
                ) from exc

            pending_inbox = _has_pending_inbox_files(root)
            if pending_inbox is not None:
                raise BackupError(pending_inbox)

            # Open and exclusively guard ALL top-level project DBs.
            project_dbs: list[
                tuple[str, Path, sqlite3.Connection, fs_ops.FileIdentity]
            ] = []
            for entry in _project_inventory(root, "scan"):
                require_regular_file(entry)
                _check_db_sidecars_no_symlink(entry, "scan")
                db_stat = entry.lstat()
                db_identity = fs_ops.FileIdentity(db_stat.st_dev, db_stat.st_ino)
                try:
                    conn = fs_ops.open_sqlite(entry, "rw")
                    stack.callback(conn.close)
                    conn.execute("BEGIN IMMEDIATE")
                except sqlite3.Error as exc:
                    raise BackupError(
                        "SQLite writer is active; stop all writers before running vis gc"
                    ) from exc
                fs_ops.assert_no_active_writers(conn)
                project_dbs.append((entry.stem, entry, conn, db_identity))

            live_media: set[str] = set()
            live_episode_blobs: set[str] = set()
            live_resources: set[str] = set()
            live_artifacts_by_project: dict[str, set[str]] = {}
            console_ids: dict[fs_ops.FileIdentity, set[str]] = {}
            live_rollout_digests: set[str] = set()
            live_query_hashes: set[str] = set()

            for proj_id, _db_path, conn, _db_id in project_dbs:
                live_rollout_digests.add(digest(proj_id))
                live_query_hashes.add(
                    hashlib.sha256(proj_id.encode("utf-8")).hexdigest()[:16]
                )
                _scan_db_references(
                    conn,
                    proj_id,
                    root,
                    live_media,
                    live_episode_blobs,
                    live_resources,
                    live_artifacts_by_project,
                    console_ids,
                )

            live_paths = live_media | live_episode_blobs | live_resources
            for paths in live_artifacts_by_project.values():
                live_paths.update(paths)
            identities = _live_identities(root, live_paths)

            plan: list[_PlanItem] = []
            try:
                root_device = root.stat().st_dev
            except OSError as exc:
                raise BackupError(
                    f"[root] Cannot stat data root {root}: {exc}"
                ) from exc

            scan_stats: dict[Path, os.stat_result] = {}
            stats_token = _SCAN_STATS.set(scan_stats)
            stack.callback(_SCAN_STATS.reset, stats_token)

            def inspect(
                path: Path, category: str, protection: str | None = None
            ) -> None:
                rel = path.relative_to(root).as_posix()
                enumerated = scan_stats.get(path)
                try:
                    safe = fs_ops.safe_path(path)
                    info = safe.lstat()
                except OSError as exc:
                    raise BackupError(
                        f"[plan] File unavailable during GC plan ({rel}): {exc}"
                    ) from exc
                identity = fs_ops.FileIdentity(info.st_dev, info.st_ino)
                if not stat.S_ISREG(info.st_mode):
                    raise BackupError(f"[plan] GC file changed ({rel})")
                if enumerated is not None and (
                    (info.st_dev, info.st_ino) != (enumerated.st_dev, enumerated.st_ino)
                    or info.st_size != enumerated.st_size
                    or info.st_mtime_ns != enumerated.st_mtime_ns
                ):
                    raise BackupError(
                        f"[plan] File replaced between scan and plan ({rel})"
                    )
                if not info.st_ino or info.st_dev != root_device:
                    decision, reason = "unknown", "unverified-filesystem"
                elif rel in live_paths or identity in identities:
                    decision, reason = (
                        "live",
                        "reference" if rel in live_paths else "physical-alias",
                    )
                elif protection:
                    decision = (
                        "unknown" if protection == "unknown-console" else "protected"
                    )
                    reason = protection
                else:
                    decision, reason = (
                        "orphan",
                        "unreferenced" if category != "sidecars" else "obsolete-cache",
                    )
                plan.append(
                    _PlanItem(
                        category,
                        rel,
                        decision,
                        reason,
                        identity,
                        info.st_size,
                        info.st_mtime_ns,
                    )
                )

            # 1. Media sweep (scoped to project dir if requested, checked against GLOBAL live_media)
            media_base = (
                root / "media" / canonical_project_name(project)
                if project is not None
                else root / "media"
            )
            for path in _iter_regular_files_no_symlink(media_base):
                rel = path.relative_to(root).as_posix()
                inspect(path, "media", _native_protection(root, rel, console_ids))

            # 2. Episode CAS blobs sweep (global CAS store)
            ep_blob_base = root / EPISODE_BLOB_DIRNAME / "sha256"
            for path in _iter_regular_files_no_symlink(ep_blob_base):
                inspect(path, "episode_blobs")

            # 3. Managed resources sweep (global CAS store)
            res_base = root / ".visml-resources" / "sha256"
            for path in _iter_regular_files_no_symlink(res_base):
                inspect(path, "resources")

            # 4. Artifact CAS blobs sweep (including `.partial.` upload leftovers)
            artifacts_root = root / "artifacts"
            artifact_candidate_dirs: list[Path] = []
            if _lstat_dir_no_symlink(artifacts_root, "scan"):
                if project is not None:
                    for name in dict.fromkeys(
                        (project, canonical_project_name(project))
                    ):
                        p = artifacts_root / name
                        if _lstat_dir_no_symlink(p, "scan"):
                            artifact_candidate_dirs.append(p)
                else:
                    try:
                        with os.scandir(artifacts_root) as entries:
                            art_entries = sorted(entries, key=lambda e: e.name)
                    except OSError as exc:
                        raise BackupError(
                            f"[scan] Cannot scan {artifacts_root}: {exc}"
                        ) from exc
                    for art_entry in art_entries:
                        try:
                            art_info = art_entry.stat(follow_symlinks=False)
                        except OSError as exc:
                            raise BackupError(
                                f"[scan] Cannot inspect {art_entry.path}: {exc}"
                            ) from exc
                        if stat.S_ISLNK(art_info.st_mode):
                            raise BackupError(
                                f"[scan] Symlink path is not allowed: {art_entry.path}"
                            )
                        if stat.S_ISDIR(art_info.st_mode):
                            artifact_candidate_dirs.append(Path(art_entry.path))
                for proj_dir in artifact_candidate_dirs:
                    blobs_dir = proj_dir / "blobs" / "sha256"
                    for path in _iter_regular_files_no_symlink(blobs_dir):
                        inspect(path, "artifacts")

            # 5. Stale / obsolete disposable sidecars in .visml-cache/
            cache_dir = root / CACHE_DIRNAME
            if _lstat_dir_no_symlink(cache_dir, "cache-scan"):
                try:
                    with os.scandir(cache_dir) as entries:
                        cache_entries = sorted(entries, key=lambda e: e.name)
                except OSError as exc:
                    raise BackupError(
                        f"[cache-scan] Cannot scan {cache_dir}: {exc}"
                    ) from exc
                for cache_entry in cache_entries:
                    try:
                        info = cache_entry.stat(follow_symlinks=False)
                    except OSError as exc:
                        raise BackupError(
                            f"[cache-scan] Cannot inspect {cache_entry.path}: {exc}"
                        ) from exc
                    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
                        continue
                    entry_path = Path(cache_entry.path)
                    scan_stats[entry_path] = info
                    current = _is_live_sidecar(
                        cache_entry.name, live_rollout_digests, live_query_hashes
                    )
                    inspect(
                        entry_path,
                        "sidecars",
                        "current-or-unknown-cache" if current else None,
                    )

            if not dry_run:
                _execute_plan(root, plan, project_dbs)
                _prune_empty_dirs(root, media_base)
                _prune_empty_dirs(root, ep_blob_base)
                _prune_empty_dirs(root, res_base)
                if project is not None:
                    for proj_dir in artifact_candidate_dirs:
                        _prune_empty_dirs(root, proj_dir)
                else:
                    _prune_empty_dirs(root, artifacts_root)

            # 6. SQLite freelist reclamation on target project DB(s)
            target_dbs = [
                (pid, pth, conn)
                for pid, pth, conn, _db_id in project_dbs
                if project is None or pid == project
            ]
            sqlite_bytes_reclaimed = 0
            freelist_before_total = 0
            freelist_after_total = 0
            vacuumed_projects: list[str] = []

            for pid, db_path, conn in target_dbs:
                page_size = int(conn.execute("PRAGMA page_size").fetchone()[0])
                fl_before = int(conn.execute("PRAGMA freelist_count").fetchone()[0])
                auto_vacuum_mode = int(conn.execute("PRAGMA auto_vacuum").fetchone()[0])
                freelist_before_total += fl_before
                if dry_run:
                    can_reclaim = full_vacuum or auto_vacuum_mode != 0
                    if can_reclaim:
                        sqlite_bytes_reclaimed += fl_before * page_size
                    freelist_after_total += fl_before
                    vacuumed_projects.append(pid)
                    continue

                before_bytes = _db_disk_bytes(db_path)
                conn.rollback()
                ckpt = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
                if ckpt and ckpt[0]:
                    raise BackupError(
                        f"SQLite reader/writer prevents WAL checkpoint on {pid}"
                    )
                if full_vacuum:
                    db_size = db_path.stat().st_size
                    free_bytes = shutil.disk_usage(root).free
                    if free_bytes < int(max(db_size, 1) * 2.2):
                        raise BackupError(
                            f"Insufficient free disk space for --full-vacuum on {pid}"
                        )
                    conn.execute("PRAGMA auto_vacuum = INCREMENTAL")
                    conn.execute("VACUUM")
                    # Full VACUUM can renumber implicit rowids on vis_episodes/traces.
                    # Rotate vis_db_instance and drop disposable rollout sidecars so
                    # incremental rowid checkpoints rebuild cleanly on next read.
                    conn.execute("BEGIN IMMEDIATE")
                    rotate_db_instance(conn)
                    conn.commit()
                    ckpt_after = conn.execute(
                        "PRAGMA wal_checkpoint(TRUNCATE)"
                    ).fetchone()
                    if ckpt_after and ckpt_after[0]:
                        raise BackupError(
                            f"SQLite reader/writer prevents post-VACUUM checkpoint on {pid}"
                        )
                    _remove_project_rollout_sidecars(root, pid)
                else:
                    conn.execute("PRAGMA incremental_vacuum").fetchall()
                    ckpt_after = conn.execute(
                        "PRAGMA wal_checkpoint(TRUNCATE)"
                    ).fetchone()
                    if ckpt_after and ckpt_after[0]:
                        raise BackupError(
                            f"SQLite reader/writer prevents WAL checkpoint on {pid}"
                        )
                conn.execute("PRAGMA optimize")
                fl_after = int(conn.execute("PRAGMA freelist_count").fetchone()[0])
                freelist_after_total += fl_after
                after_bytes = _db_disk_bytes(db_path)
                sqlite_bytes_reclaimed += max(0, before_bytes - after_bytes)
                vacuumed_projects.append(pid)

            category_summary = {
                key: {"files": 0, "bytes": 0}
                for key in (
                    "media",
                    "episode_blobs",
                    "resources",
                    "artifacts",
                    "sidecars",
                )
            }
            for item in plan:
                if item.decision == "orphan":
                    category_summary[item.category]["files"] += 1
                    category_summary[item.category]["bytes"] += item.size
            files_reclaimed = sum(v["files"] for v in category_summary.values())
            file_bytes_reclaimed = sum(v["bytes"] for v in category_summary.values())

            return {
                "dry_run": dry_run,
                "plan": [item.describe() for item in plan],
                "project": project,
                "vacuum_mode": "dry_run"
                if dry_run
                else ("full" if full_vacuum else "incremental"),
                "projects_scanned": [pid for pid, _, _, _ in project_dbs],
                "projects_vacuumed": vacuumed_projects,
                "categories": category_summary,
                "files_reclaimed": files_reclaimed,
                "file_bytes_reclaimed": file_bytes_reclaimed,
                "sqlite_freelist_pages_before": freelist_before_total,
                "sqlite_freelist_pages_after": freelist_after_total,
                "sqlite_bytes_reclaimed": sqlite_bytes_reclaimed,
                "total_bytes_reclaimed": file_bytes_reclaimed + sqlite_bytes_reclaimed,
            }
