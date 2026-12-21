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
import fcntl
import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
from pathlib import Path
from typing import Any

from trackio.utils import canonical_project_name
from visml import fs_ops
from visml.admission import (
    JOURNAL,
    BackupError,
    PendingRunMove,
    admission_lock,
    require_regular_file,
    resolve_root,
    sqlite_tables,
    validate_project_id,
)
from visml.rollout_media import (
    EPISODE_BLOB_DIRNAME,
    decode_episode_blob,
    episode_blob_relpath,
    parse_episode_blob_ref,
)
from visml.sidecar import CACHE_DIRNAME
from visml.storage import data_root, digest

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
    rel = cleaned if cleaned.startswith("media/") else f"media/{cleaned}"
    parts = rel.split("/")
    if any(part in {"", ".", ".."} for part in parts):
        return None
    return rel


def _walk_media_refs(value: Any, live_media: set[str], depth: int = 0) -> None:
    if depth > 48:
        return
    if isinstance(value, dict):
        tag = value.get("_type")
        if isinstance(tag, str) and tag.startswith("trackio."):
            fp = value.get("file_path")
            if isinstance(fp, str):
                rel = _normalize_media_rel(fp)
                if rel is not None:
                    live_media.add(rel)
        elif tag == "vis.media":
            mp = value.get("path")
            if isinstance(mp, str):
                rel = _normalize_media_rel(mp)
                if rel is not None:
                    live_media.add(rel)
        for child in value.values():
            _walk_media_refs(child, live_media, depth + 1)
    elif isinstance(value, list):
        for child in value:
            _walk_media_refs(child, live_media, depth + 1)


def _scan_json_text_for_media(text: Any, live_media: set[str]) -> None:
    if isinstance(text, (bytes, memoryview)):
        raw = bytes(text)
        if b"file_path" not in raw and b"vis.media" not in raw:
            return
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            return
    if not isinstance(text, str):
        return
    if "file_path" not in text and "vis.media" not in text:
        return
    try:
        parsed = json.loads(text)
    except (ValueError, RecursionError):
        return
    _walk_media_refs(parsed, live_media)


def _scan_db_references(
    conn: sqlite3.Connection,
    proj_id: str,
    root: Path,
    live_media: set[str],
    live_episode_blobs: set[str],
    live_resources: set[str],
    live_artifacts_by_project: dict[str, set[str]],
) -> None:
    tables = sqlite_tables(conn)

    # 1. Trackio native media in metrics / system_metrics / traces
    for table, fields in (
        ("metrics", ("metrics",)),
        ("system_metrics", ("metrics",)),
        ("traces", ("messages", "metadata", "spans")),
    ):
        if table not in tables:
            continue
        columns = {row[1] for row in conn.execute(f'PRAGMA table_info("{table}")')}
        for field in fields:
            if field not in columns:
                continue
            for (val,) in conn.execute(f'SELECT "{field}" FROM "{table}"'):
                _scan_json_text_for_media(val, live_media)

    # 2. Vis-ML episodes metadata & cold payloads (inline or C1 CAS pointers)
    if "vis_episodes" in tables:
        ep_cols = {row[1] for row in conn.execute('PRAGMA table_info("vis_episodes")')}
        for field in ("metadata", "summary", "media_json", "payload"):
            if field not in ep_cols:
                continue
            for (val,) in conn.execute(f'SELECT "{field}" FROM vis_episodes'):
                _scan_json_text_for_media(val, live_media)

    if "vis_episode_payloads" in tables:
        for (raw,) in conn.execute("SELECT payload FROM vis_episode_payloads"):
            if raw is None:
                continue
            try:
                ref = parse_episode_blob_ref(raw)
            except ValueError:
                ref = None
            if ref is not None:
                live_episode_blobs.add(episode_blob_relpath(ref[0]))
            try:
                decoded = decode_episode_blob(raw, root=root)
            except (ValueError, OSError):
                continue
            _scan_json_text_for_media(decoded, live_media)

    # 3. Managed CAS resources (.visml-resources/sha256/...)
    if "vis_resources" in tables:
        for (payload,) in conn.execute("SELECT payload FROM vis_resources"):
            if not isinstance(payload, str):
                continue
            try:
                record = json.loads(payload)
            except (ValueError, RecursionError):
                continue
            if not isinstance(record, dict):
                continue
            managed_path = record.get("managed_path")
            if isinstance(managed_path, str) and managed_path.startswith(
                ".visml-resources/sha256/"
            ):
                live_resources.add(managed_path)
            sha = record.get("sha256")
            if isinstance(sha, str) and _SHA256_RE.fullmatch(sha):
                live_resources.add(f".visml-resources/sha256/{sha[:2]}/{sha}")

    # 4. Trackio artifact CAS blobs (artifacts/<proj>/blobs/sha256/<hh>/<digest>)
    if "artifact_versions" in tables:
        proj_set = live_artifacts_by_project.setdefault(proj_id, set())
        canonical_proj = canonical_project_name(proj_id)
        canonical_set = live_artifacts_by_project.setdefault(canonical_proj, set())
        for (manifest_text,) in conn.execute("SELECT manifest FROM artifact_versions"):
            if not isinstance(manifest_text, str):
                continue
            try:
                entries = json.loads(manifest_text)
            except (ValueError, RecursionError):
                continue
            if not isinstance(entries, list):
                continue
            for entry in entries:
                if not isinstance(entry, dict) or "ref" in entry:
                    continue
                sha = entry.get("digest")
                if isinstance(sha, str) and _SHA256_RE.fullmatch(sha):
                    proj_set.add(f"artifacts/{proj_id}/blobs/sha256/{sha[:2]}/{sha}")
                    canonical_set.add(
                        f"artifacts/{canonical_proj}/blobs/sha256/{sha[:2]}/{sha}"
                    )


def _iter_regular_files_no_symlink(base: Path) -> list[Path]:
    """Return sorted regular files under `base`, never traversing or yielding symlinks."""
    if not base.exists() or base.is_symlink() or not base.is_dir():
        return []
    found: list[Path] = []
    stack = [base]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as entries:
                children = sorted(entries, key=lambda e: e.name)
        except OSError:
            continue
        for entry in children:
            try:
                info = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            if stat.S_ISLNK(info.st_mode):
                continue
            p = Path(entry.path)
            if stat.S_ISDIR(info.st_mode):
                stack.append(p)
            elif stat.S_ISREG(info.st_mode):
                found.append(p)
    found.sort()
    return found


def _prune_empty_dirs(base: Path) -> None:
    """Remove empty real subdirectories under `base` (never removing `base` itself)."""
    if not base.exists() or base.is_symlink() or not base.is_dir():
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
            d.rmdir()
        except OSError:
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


def collect_garbage(
    project: str | None = None,
    *,
    data_dir: str | Path | None = None,
    dry_run: bool = False,
    full_vacuum: bool = False,
) -> dict[str, Any]:
    """Sweep orphan media/blobs/resources/artifacts/sidecars and reclaim SQLite space."""
    root = resolve_root(data_root() if data_dir is None else data_dir)
    if not root.is_dir():
        raise FileNotFoundError(f"Data directory not found: {root}")
    if project is not None:
        validate_project_id(project)
        target_db = root / f"{project}.db"
        if not target_db.is_file():
            raise FileNotFoundError(f"Project not found: {project}")

    with admission_lock(root, exclusive=True):
        marker = root / JOURNAL
        if marker.exists() or marker.is_symlink():
            raise PendingRunMove(
                "Pending run move; stop writers and call recover_run_moves before gc"
            )
        with contextlib.ExitStack() as stack:
            lock_path = root / "service.lock"
            if lock_path.exists() or lock_path.is_symlink():
                require_regular_file(lock_path)
            fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            lock = stack.enter_context(os.fdopen(fd, "a"))
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise BackupError(
                    "Service is active; stop it before running vis gc"
                ) from exc

            # Open and exclusively guard ALL top-level project DBs.
            project_dbs: list[tuple[str, Path, sqlite3.Connection]] = []
            for entry in sorted(root.iterdir()):
                if not entry.name.endswith(".db") or entry.name.startswith(
                    "vis-move-journal"
                ):
                    continue
                require_regular_file(entry)
                conn = fs_ops.open_sqlite(entry, "rw")
                stack.callback(conn.close)
                try:
                    conn.execute("BEGIN IMMEDIATE")
                except sqlite3.Error as exc:
                    raise BackupError(
                        "SQLite writer is active; stop all writers before running vis gc"
                    ) from exc
                fs_ops.assert_no_active_writers(conn)
                project_dbs.append((entry.stem, entry, conn))

            live_media: set[str] = set()
            live_episode_blobs: set[str] = set()
            live_resources: set[str] = set()
            live_artifacts_by_project: dict[str, set[str]] = {}
            live_rollout_digests: set[str] = set()
            live_query_hashes: set[str] = set()

            for proj_id, _db_path, conn in project_dbs:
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
                )

            orphans: dict[str, list[tuple[Path, int]]] = {
                "media": [],
                "episode_blobs": [],
                "resources": [],
                "artifacts": [],
                "sidecars": [],
            }

            # 1. Media sweep (scoped to project dir if requested, checked against GLOBAL live_media)
            media_base = (
                root / "media" / canonical_project_name(project)
                if project is not None
                else root / "media"
            )
            for path in _iter_regular_files_no_symlink(media_base):
                rel = path.relative_to(root).as_posix()
                if rel not in live_media:
                    orphans["media"].append((path, path.lstat().st_size))

            # 2. Episode CAS blobs sweep (global CAS store)
            ep_blob_base = root / EPISODE_BLOB_DIRNAME / "sha256"
            for path in _iter_regular_files_no_symlink(ep_blob_base):
                rel = path.relative_to(root).as_posix()
                if rel not in live_episode_blobs:
                    orphans["episode_blobs"].append((path, path.lstat().st_size))

            # 3. Managed resources sweep (global CAS store)
            res_base = root / ".visml-resources" / "sha256"
            for path in _iter_regular_files_no_symlink(res_base):
                rel = path.relative_to(root).as_posix()
                if rel not in live_resources:
                    orphans["resources"].append((path, path.lstat().st_size))

            # 4. Artifact CAS blobs sweep (including `.partial.` upload leftovers)
            artifacts_root = root / "artifacts"
            if artifacts_root.is_dir() and not artifacts_root.is_symlink():
                if project is not None:
                    candidate_dirs = []
                    for name in dict.fromkeys(
                        (project, canonical_project_name(project))
                    ):
                        p = artifacts_root / name
                        if p.is_dir() and not p.is_symlink():
                            candidate_dirs.append(p)
                else:
                    candidate_dirs = [
                        p
                        for p in sorted(artifacts_root.iterdir())
                        if p.is_dir() and not p.is_symlink()
                    ]
                for proj_dir in candidate_dirs:
                    blobs_dir = proj_dir / "blobs" / "sha256"
                    live_set = live_artifacts_by_project.get(proj_dir.name, set())
                    for path in _iter_regular_files_no_symlink(blobs_dir):
                        rel = path.relative_to(root).as_posix()
                        if rel not in live_set:
                            orphans["artifacts"].append((path, path.lstat().st_size))

            # 5. Stale / obsolete disposable sidecars in .visml-cache/
            cache_dir = root / CACHE_DIRNAME
            if cache_dir.is_dir() and not cache_dir.is_symlink():
                for entry in sorted(cache_dir.iterdir()):
                    try:
                        info = entry.lstat()
                    except OSError:
                        continue
                    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
                        continue
                    if not _is_live_sidecar(
                        entry.name, live_rollout_digests, live_query_hashes
                    ):
                        orphans["sidecars"].append((entry, info.st_size))

            if not dry_run:
                for items in orphans.values():
                    for path, _size in items:
                        path.unlink(missing_ok=True)
                _prune_empty_dirs(root / "media")
                _prune_empty_dirs(ep_blob_base)
                _prune_empty_dirs(res_base)
                _prune_empty_dirs(artifacts_root)

            # 6. SQLite freelist reclamation on target project DB(s)
            target_dbs = [
                (pid, pth, conn)
                for pid, pth, conn in project_dbs
                if project is None or pid == project
            ]
            sqlite_bytes_reclaimed = 0
            freelist_before_total = 0
            freelist_after_total = 0
            vacuumed_projects: list[str] = []

            for pid, db_path, conn in target_dbs:
                page_size = int(conn.execute("PRAGMA page_size").fetchone()[0])
                fl_before = int(conn.execute("PRAGMA freelist_count").fetchone()[0])
                freelist_before_total += fl_before
                if dry_run:
                    sqlite_bytes_reclaimed += fl_before * page_size
                    freelist_after_total += fl_before
                    vacuumed_projects.append(pid)
                    continue

                before_bytes = _db_disk_bytes(db_path)
                conn.rollback()
                conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()
                if full_vacuum:
                    db_size = db_path.stat().st_size
                    free_bytes = shutil.disk_usage(root).free
                    if free_bytes < int(max(db_size, 1) * 1.2):
                        raise BackupError(
                            f"Insufficient free disk space for --full-vacuum on {pid}"
                        )
                    conn.execute("PRAGMA auto_vacuum = INCREMENTAL")
                    conn.execute("VACUUM")
                    conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()
                else:
                    conn.execute("PRAGMA incremental_vacuum").fetchall()
                    conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()
                conn.execute("PRAGMA optimize")
                fl_after = int(conn.execute("PRAGMA freelist_count").fetchone()[0])
                freelist_after_total += fl_after
                after_bytes = _db_disk_bytes(db_path)
                sqlite_bytes_reclaimed += max(0, before_bytes - after_bytes)
                vacuumed_projects.append(pid)

            category_summary = {
                name: {
                    "files": len(items),
                    "bytes": sum(sz for _, sz in items),
                }
                for name, items in orphans.items()
            }
            files_reclaimed = sum(v["files"] for v in category_summary.values())
            file_bytes_reclaimed = sum(v["bytes"] for v in category_summary.values())

            return {
                "dry_run": dry_run,
                "project": project,
                "vacuum_mode": "dry_run"
                if dry_run
                else ("full" if full_vacuum else "incremental"),
                "projects_scanned": [pid for pid, _, _ in project_dbs],
                "projects_vacuumed": vacuumed_projects,
                "categories": category_summary,
                "files_reclaimed": files_reclaimed,
                "file_bytes_reclaimed": file_bytes_reclaimed,
                "sqlite_freelist_pages_before": freelist_before_total,
                "sqlite_freelist_pages_after": freelist_after_total,
                "sqlite_bytes_reclaimed": sqlite_bytes_reclaimed,
                "total_bytes_reclaimed": file_bytes_reclaimed + sqlite_bytes_reclaimed,
            }
