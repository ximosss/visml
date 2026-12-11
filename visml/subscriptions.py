"""Content-addressed invalidation state, including external Markdown edits.

A digest is a state token, not a monotonic counter. Clients re-fetch projections when
it changes. No filesystem watcher or transient queue is required to recover after restart.
"""

import hashlib
import json
import os
import threading
from pathlib import Path
from typing import Any

from visml import ideas, notes, tracking
from visml.storage import data_root, db, digest, project_path

_STATE_LOCK = threading.Lock()
_DB_STATE_CACHE: dict[str, tuple[tuple[Any, ...], dict[str, str]]] = {}
_NOTES_STATE_CACHE: dict[str, tuple[tuple[Any, ...], dict[str, str]]] = {}


def _stat_sig(path: Path) -> tuple[int, int, int]:
    try:
        st = os.stat(path)
        return (st.st_ino, st.st_mtime_ns, st.st_size)
    except OSError:
        return (0, 0, 0)


def _db_file_sig(project: str) -> tuple[Any, ...]:
    path = project_path(project)
    return (
        str(path),
        _stat_sig(path),
        _stat_sig(Path(f"{path}-wal")),
        _stat_sig(Path(f"{path}-shm")),
    )


def _notes_dir_sig(project: str) -> tuple[Any, ...]:
    root = data_root() / "notes"
    if not root.is_dir():
        return (str(root), project, ())
    entries: list[tuple[str, int, int, int]] = []
    for base, dirs, files in os.walk(root):
        dirs.sort()
        for name in sorted(files):
            if not name.endswith(".md"):
                continue
            full = Path(base) / name
            ino, mtime_ns, size = _stat_sig(full)
            entries.append((str(full.relative_to(root)), ino, mtime_ns, size))
    return (str(root), project, tuple(entries))


def invalidate_cache(project: str | None = None) -> None:
    with _STATE_LOCK:
        if project is None:
            _DB_STATE_CACHE.clear()
            _NOTES_STATE_CACHE.clear()
        else:
            _DB_STATE_CACHE.pop(project, None)
            _NOTES_STATE_CACHE.pop(project, None)


def _runs_digest(conn):
    """Hash all run-visible metadata and data revisions without scanning `metrics`."""
    hasher = hashlib.sha256()

    def feed(tag: str, rows) -> None:
        hasher.update(tag.encode())
        hasher.update(b"\x00")
        for row in rows:
            for value in row:
                if value is None:
                    hasher.update(b"\x01")
                else:
                    raw = str(value).encode("utf-8")
                    hasher.update(b"\x02")
                    hasher.update(str(len(raw)).encode("ascii"))
                    hasher.update(b":")
                    hasher.update(raw)
            hasher.update(b"\x03")

    feed(
        "rev",
        conn.execute("SELECT run_id,revision FROM vis_data_revisions ORDER BY run_id"),
    )
    feed(
        "cfg",
        conn.execute(
            "SELECT run_id,run_name,config,created_at FROM configs ORDER BY run_id"
        ),
    )
    state_rows = conn.execute(
        "SELECT run_id,status,exit_code,tags,summary,notes,provenance,source "
        "FROM vis_run_state ORDER BY run_id"
    ).fetchall()
    feed("state", state_rows)
    feed(
        "grp",
        conn.execute(
            "SELECT run_id,group_id FROM vis_group_runs ORDER BY run_id,group_id"
        ),
    )
    shared_ids = [row["run_id"] for row in state_rows if row["source"] == "sdk-shared"]
    if shared_ids:
        from visml.shared import describe

        shared_payload = [
            (rid, digest(describe(conn, rid, full=False))) for rid in shared_ids
        ]
        feed("shared", shared_payload)
    return hasher.hexdigest()


def state(project):
    db_sig = _db_file_sig(project)
    notes_sig = _notes_dir_sig(project)

    db_sections: dict[str, str] | None = None
    notes_sections: dict[str, str] | None = None
    with _STATE_LOCK:
        cached_db = _DB_STATE_CACHE.get(project)
        if cached_db is not None and cached_db[0] == db_sig:
            db_sections = cached_db[1]
        cached_notes = _NOTES_STATE_CACHE.get(project)
        if cached_notes is not None and cached_notes[0] == notes_sig:
            notes_sections = cached_notes[1]

    if db_sections is None:
        with db(project, readonly=True) as conn:
            info_row = conn.execute(
                "SELECT payload FROM vis_project_info WHERE id=1"
            ).fetchone()
            info = (
                {"id": project, **json.loads(info_row[0])}
                if info_row
                else {"id": project}
            )
            runs_hash = _runs_digest(conn)
            layouts = [
                tuple(row)
                for row in conn.execute(
                    "SELECT id,revision FROM vis_layouts ORDER BY id"
                )
            ]
            resources = [
                tuple(row)
                for row in conn.execute(
                    "SELECT run_id,id,manifest_hash FROM vis_resource_imports ORDER BY run_id,id"
                )
            ]
            episode_state = tuple(
                conn.execute(
                    "SELECT COUNT(*),MAX(created_at) FROM vis_episodes"
                ).fetchone()
            )
            has_imports = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE name='vis_import_jobs'"
            ).fetchone()
            import_state = (
                [
                    tuple(row)
                    for row in conn.execute(
                        "SELECT id,status,rows,updated_at FROM vis_import_jobs ORDER BY id"
                    )
                ]
                if has_imports
                else []
            )
            group_rows = [
                dict(r)
                for r in conn.execute("SELECT * FROM vis_groups ORDER BY created_at")
            ]
            members_by_group: dict[str, list[str]] = {}
            for gid, rid in conn.execute(
                "SELECT group_id,run_id FROM vis_group_runs ORDER BY group_id,run_id"
            ):
                members_by_group.setdefault(gid, []).append(rid)
            for row in group_rows:
                row["runs"] = members_by_group.get(row["id"], [])
                row["meta"] = json.loads(row["meta"])
                row["source"] = tracking._group_source(row)
            # Only cache DB sections if there are no active sdk-shared runs whose PID liveness
            # could flip without touching the SQLite file.
            has_active_shared = bool(
                conn.execute(
                    "SELECT 1 FROM vis_run_state WHERE source='sdk-shared' AND status='running' LIMIT 1"
                ).fetchone()
            )
        db_sections = {
            "project": digest(info),
            "runs": runs_hash,
            "groups": digest(group_rows),
            "episodes": digest(episode_state),
            "imports": digest(import_state),
            "layouts": digest(layouts),
            "resources": digest(resources),
        }
        if not has_active_shared:
            with _STATE_LOCK:
                if len(_DB_STATE_CACHE) > 64:
                    _DB_STATE_CACHE.clear()
                _DB_STATE_CACHE[project] = (db_sig, db_sections)

    if notes_sections is None:
        notes_sections = {
            "notes": digest(notes.list_notes(project)),
            "ideas": ideas.snapshot(project)["revision"],
        }
        with _STATE_LOCK:
            if len(_NOTES_STATE_CACHE) > 64:
                _NOTES_STATE_CACHE.clear()
            _NOTES_STATE_CACHE[project] = (notes_sig, notes_sections)

    sections = {**db_sections, **notes_sections}
    return {"project": project, "revision": digest(sections), "sections": sections}
