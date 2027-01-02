"""Content-addressed invalidation state, including external Markdown & DB edits.

A digest is a state token, not a monotonic counter. Clients re-fetch projections when
it changes. Each section cache is keyed strictly by its true causal inputs:
- DB sections (`project`, `runs`, `groups`, `episodes`, `imports`, `layouts`, `resources`):
  keyed by project DB + WAL/SHM file signatures (bypassed when active `sdk-shared`
  runs exist so PID liveness refreshes).
- `notes`: keyed strictly by Markdown tree signature (`notes_sig`).
- `ideas`: keyed by composite version vector `(notes_sig, runs_digest, groups_digest,
  cross_project_db_sigs)` so external SQLite appends invalidate `ideas`, while
  unrelated layout reads/writes or cache writes NEVER trigger `ideas.snapshot`.
"""

from __future__ import annotations

import hashlib
import json
import threading
from collections import OrderedDict
from pathlib import Path
from time import monotonic
from typing import Any

from visml import facts, ideas, notes, read_guard
from visml.sidecar import file_sig as _stat_sig
from visml.storage import (
    db,
    project_path,
    register_commit_hook,
)
from visml.storage import (
    fast_digest as digest,
)

_STATE_LOCK = threading.Lock()
_IDEAS_COMPUTE_GATE = read_guard.KeyedGate()
_STATE_CACHE_MAX = 64
_IDEAS_SNAP_CACHE_MAX = 4
_DB_STATE_CACHE: OrderedDict[str, tuple[tuple[Any, ...], dict[str, str]]] = (
    OrderedDict()
)
_NOTES_ONLY_CACHE: OrderedDict[str, tuple[tuple[Any, ...], str]] = OrderedDict()
_IDEAS_STATE_CACHE: OrderedDict[
    str,
    tuple[
        tuple[Any, ...],
        tuple[str, ...],
        dict[str, tuple[tuple[str, ...], tuple[str, ...]]],
        tuple[tuple[str, str] | None, ...],
        str,
    ],
] = OrderedDict()
_IDEAS_SNAP_CACHE: OrderedDict[str, tuple[str, dict[str, Any]]] = OrderedDict()
_DEFAULT_IDEAS_SNAPSHOT = ideas.snapshot


class MetricWatch:
    """Observe local DB/WAL changes separately from workspace projections.

    Short checks during a burst let the chart see committed data between
    workspace refreshes. Idle files cost only stat calls, never SQLite reads.
    """

    def __init__(self, project: str):
        self.project = project
        self._sig: tuple[Any, ...] | None = None
        self._revisions: dict[str, int] | None = None
        self._active_until = 0.0

    def poll(self) -> dict[str, int] | None:
        path = project_path(self.project)
        sig = (_stat_sig(path), _stat_sig(Path(f"{path}-wal")))
        if sig == self._sig:
            return None
        with db(self.project, readonly=True) as conn:
            revisions = dict(
                conn.execute("SELECT run_id,revision FROM vis_data_revisions")
            )
        self._sig = sig
        if revisions == self._revisions:
            return None
        self._revisions = revisions
        self._active_until = monotonic() + 5
        return revisions

    def interval(self) -> float:
        return 0.25 if monotonic() < self._active_until else 1.0


def _db_file_sig(project: str) -> tuple[Any, ...]:
    path = project_path(project)
    return (
        str(path),
        _stat_sig(path),
        _stat_sig(Path(f"{path}-wal")),
        _stat_sig(Path(f"{path}-shm")),
    )


def _optional_db_file_sig(project: str) -> tuple[Any, ...]:
    try:
        return _db_file_sig(project)
    except (FileNotFoundError, ValueError):
        return (project, None)


def _notes_dir_sig(project: str) -> tuple[Any, ...]:
    root_str, entries = notes.tree_signature()
    return (root_str, project, entries)


def invalidate_cache(project: str | None = None, *, section: str | None = None) -> None:
    """Invalidate cached section digests.

    When `section` is specified (e.g. from storage commit hooks), only affected
    caches are cleared so layout writes or derived cache writes never force
    unrelated `notes` or `ideas` recomputation.
    """
    if section == "cache":
        return
    with _STATE_LOCK:
        if project is None:
            _DB_STATE_CACHE.clear()
            _NOTES_ONLY_CACHE.clear()
            _IDEAS_STATE_CACHE.clear()
            _IDEAS_SNAP_CACHE.clear()
            return
        _DB_STATE_CACHE.pop(project, None)
        if section is None:
            _NOTES_ONLY_CACHE.pop(project, None)
            _IDEAS_STATE_CACHE.pop(project, None)
            _IDEAS_SNAP_CACHE.pop(project, None)
        elif section == "notes":
            _NOTES_ONLY_CACHE.pop(project, None)
            _IDEAS_STATE_CACHE.pop(project, None)
            _IDEAS_SNAP_CACHE.pop(project, None)
        elif section == "ideas":
            _IDEAS_STATE_CACHE.pop(project, None)
            _IDEAS_SNAP_CACHE.pop(project, None)
        # Note: for `section="layouts"` or general DB writes, `ideas` is keyed by
        # `(notes_sig, db_sections["runs"], db_sections["groups"], ...)` so it
        # automatically recomputes if and only if runs/groups actually changed!


def _on_storage_commit(project: str, section: str | None) -> None:
    if section == "cache":
        return
    with _STATE_LOCK:
        _DB_STATE_CACHE.pop(project, None)


register_commit_hook(_on_storage_commit)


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


def _compute_db_sections(project: str, db_sig: tuple[Any, ...]) -> dict[str, str]:
    with _STATE_LOCK:
        cached_db = _DB_STATE_CACHE.get(project)
        if cached_db is not None and cached_db[0] == db_sig:
            _DB_STATE_CACHE.move_to_end(project)
            return cached_db[1]

    with db(project, readonly=True) as conn:
        info_row = conn.execute(
            "SELECT payload FROM vis_project_info WHERE id=1"
        ).fetchone()
        info = (
            {"id": project, **json.loads(info_row[0])} if info_row else {"id": project}
        )
        runs_hash = _runs_digest(conn)
        layouts = [
            tuple(row)
            for row in conn.execute("SELECT id,revision FROM vis_layouts ORDER BY id")
        ]
        resources = [
            tuple(row)
            for row in conn.execute(
                "SELECT run_id,id,manifest_hash FROM vis_resource_imports ORDER BY run_id,id"
            )
        ]
        schema = {row[0] for row in conn.execute("SELECT name FROM sqlite_master")}
        artifacts = (
            [
                tuple(row)
                for row in conn.execute(
                    "SELECT artifact_id,version,created_at FROM artifact_versions ORDER BY artifact_id,version"
                )
            ]
            if "artifact_versions" in schema
            else []
        )
        artifact_aliases = (
            [
                tuple(row)
                for row in conn.execute(
                    "SELECT artifact_id,alias,artifact_version_id FROM artifact_aliases ORDER BY artifact_id,alias"
                )
            ]
            if "artifact_aliases" in schema
            else []
        )
        artifact_links = (
            [
                tuple(row)
                for row in conn.execute(
                    "SELECT id,run_id,artifact_version_id,direction FROM run_artifact_links ORDER BY id"
                )
            ]
            if "run_artifact_links" in schema
            else []
        )
        external_artifact_links = (
            [
                tuple(row)
                for row in conn.execute(
                    "SELECT id,run_id,source_project,source_version_id,direction "
                    "FROM external_run_artifact_links ORDER BY id"
                )
            ]
            if "external_run_artifact_links" in schema
            else []
        )
        tracked = "vis_trace_clock" in schema and all(
            f"vis_watch_{table}_{event}" in schema
            for table in ("traces", "vis_episodes")
            if table in schema
            for event in ("insert", "update", "delete")
        )
        episode_state = (
            tuple(
                conn.execute(
                    "SELECT revision,epoch FROM vis_trace_clock WHERE id=1"
                ).fetchone()
            )
            if tracked
            else db_sig
        )
        table_tracked, table_revs = facts.read_table_revisions(conn)
        if table_tracked:
            if "vis_run_instances" in schema and table_revs:
                marks = ",".join("?" for _ in table_revs)
                run_gens = dict(
                    conn.execute(
                        f"SELECT run_id, generation FROM vis_run_instances WHERE run_id IN ({marks})",
                        list(table_revs),
                    )
                )
                sample_state: Any = [
                    (rid, int(run_gens.get(rid, 0)), rev)
                    for rid, rev in sorted(table_revs.items())
                ]
            else:
                sample_state = sorted(table_revs.items())
        else:
            sample_state = db_sig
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
            row["source"] = facts.group_source(row)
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
        "samples": digest(sample_state),
        "imports": digest(import_state),
        "layouts": digest(layouts),
        "resources": digest(
            {
                "resources": resources,
                "artifacts": artifacts,
                "artifact_aliases": artifact_aliases,
                "artifact_links": artifact_links,
                "external_artifact_links": external_artifact_links,
            }
        ),
    }
    if not has_active_shared:
        with _STATE_LOCK:
            _DB_STATE_CACHE[project] = (db_sig, db_sections)
            _DB_STATE_CACHE.move_to_end(project)
            while len(_DB_STATE_CACHE) > _STATE_CACHE_MAX:
                _DB_STATE_CACHE.popitem(last=False)
    return db_sections


def _compute_notes_digest(project: str, notes_sig: tuple[Any, ...]) -> str:
    with _STATE_LOCK:
        cached = _NOTES_ONLY_CACHE.get(project)
        if cached is not None and cached[0] == notes_sig:
            _NOTES_ONLY_CACHE.move_to_end(project)
            return cached[1]
    val = digest(notes.list_notes(project))
    if _notes_dir_sig(project) == notes_sig:
        with _STATE_LOCK:
            _NOTES_ONLY_CACHE[project] = (notes_sig, val)
            _NOTES_ONLY_CACHE.move_to_end(project)
            while len(_NOTES_ONLY_CACHE) > _STATE_CACHE_MAX:
                _NOTES_ONLY_CACHE.popitem(last=False)
    return val


def _snapshot_external_deps(
    project: str,
    snap: dict[str, Any],
    base_deps: dict[str, tuple[tuple[str, ...], tuple[str, ...]]],
) -> dict[str, tuple[tuple[str, ...], tuple[str, ...]]]:
    run_deps: dict[str, set[str]] = {p: set(rids) for p, (rids, _) in base_deps.items()}
    group_deps: dict[str, set[str]] = {
        p: set(gids) for p, (_, gids) in base_deps.items()
    }

    def _record_project(proj: Any) -> None:
        if isinstance(proj, str) and proj and proj != project:
            run_deps.setdefault(proj, set())
            group_deps.setdefault(proj, set())

    def _record_run(proj: Any, rid: Any) -> None:
        if isinstance(proj, str) and proj and proj != project:
            _record_project(proj)
            if isinstance(rid, str) and rid:
                run_deps[proj].add(rid)

    def _record_ref(ref: Any) -> None:
        if not isinstance(ref, dict):
            return
        ref_proj = ref.get("project")
        ref_id = ref.get("id")
        ref_kind = ref.get("kind")
        if isinstance(ref_proj, str) and ref_proj and ref_proj != project:
            _record_project(ref_proj)
            if isinstance(ref_id, str) and ref_id:
                if ref_kind == "run":
                    run_deps[ref_proj].add(ref_id)
                elif ref_kind == "group":
                    group_deps[ref_proj].add(ref_id)
        for hop in ref.get("redirects") or ():
            if isinstance(hop, dict):
                _record_run(hop.get("source_project"), hop.get("source_run_id"))
                _record_run(hop.get("target_project"), hop.get("target_run_id"))
        for sub_ref in ref.get("run_references") or ():
            _record_ref(sub_ref)

    for card in snap.get("cards") or ():
        _record_project(card.get("source_project"))
        for ref in card.get("references") or ():
            _record_ref(ref)
    return {
        ext_p: (tuple(sorted(run_deps[ext_p])), tuple(sorted(group_deps[ext_p])))
        for ext_p in sorted(run_deps)
    }


_IN_CLAUSE_CHUNK = 500


def _chunked(items: tuple[str, ...], size: int = _IN_CLAUSE_CHUNK):
    for i in range(0, len(items), size):
        yield items[i : i + size]


def _filtered_runs_digest(
    conn,
    run_ids: set[str],
    group_ids: tuple[str, ...],
) -> tuple[str, str]:
    """Hash only referenced runs/groups (and redirects) in an external project."""
    if not run_ids and not group_ids:
        return ("", "")
    group_rows: list[dict[str, Any]] = []
    resolved_runs = set(run_ids)
    if group_ids:
        raw_groups: list[dict[str, Any]] = []
        members_by_group: dict[str, list[str]] = {}
        for chunk in _chunked(group_ids):
            gmarks = ",".join("?" for _ in chunk)
            raw_groups.extend(
                dict(r)
                for r in conn.execute(
                    f"SELECT * FROM vis_groups WHERE id IN ({gmarks})",
                    chunk,
                )
            )
            for gid, rid in conn.execute(
                f"SELECT group_id,run_id FROM vis_group_runs WHERE group_id IN ({gmarks})",
                chunk,
            ):
                members_by_group.setdefault(gid, []).append(rid)
                resolved_runs.add(rid)
        raw_groups.sort(key=lambda r: (r["created_at"], r["id"]))
        for row in raw_groups:
            row["runs"] = sorted(members_by_group.get(row["id"], []))
            row["meta"] = json.loads(row["meta"])
            row["source"] = facts.group_source(row)
        group_rows = raw_groups
    if not resolved_runs:
        return ("", digest(group_rows))

    ordered_runs = tuple(sorted(resolved_runs))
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

    def query_chunks(sql_template: str) -> list[Any]:
        out: list[Any] = []
        for chunk in _chunked(ordered_runs):
            marks = ",".join("?" for _ in chunk)
            out.extend(conn.execute(sql_template.format(marks=marks), chunk).fetchall())
        return out

    feed(
        "rev",
        query_chunks(
            "SELECT run_id,revision FROM vis_data_revisions WHERE run_id IN ({marks}) ORDER BY run_id"
        ),
    )
    feed(
        "cfg",
        query_chunks(
            "SELECT run_id,run_name,config,created_at FROM configs WHERE run_id IN ({marks}) ORDER BY run_id"
        ),
    )
    state_rows = query_chunks(
        "SELECT run_id,status,exit_code,tags,summary,notes,provenance,source "
        "FROM vis_run_state WHERE run_id IN ({marks}) ORDER BY run_id"
    )
    feed("state", state_rows)
    feed(
        "grp",
        query_chunks(
            "SELECT run_id,group_id FROM vis_group_runs WHERE run_id IN ({marks}) ORDER BY run_id,group_id"
        ),
    )
    if conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_run_redirects'"
    ).fetchone():
        feed(
            "redir",
            query_chunks(
                "SELECT run_id,target_project,target_run_id FROM vis_run_redirects WHERE run_id IN ({marks}) ORDER BY run_id"
            ),
        )
    shared_ids = [row["run_id"] for row in state_rows if row["source"] == "sdk-shared"]
    if shared_ids:
        from visml.shared import describe

        shared_payload = [
            (rid, digest(describe(conn, rid, full=False))) for rid in shared_ids
        ]
        feed("shared", shared_payload)
    return (hasher.hexdigest(), digest(group_rows))


def _project_runs_groups_digest(
    project: str,
    *,
    run_ids: tuple[str, ...] | None = None,
    group_ids: tuple[str, ...] | None = None,
) -> tuple[str, str] | None:
    """Read factual `(runs_digest, groups_digest)` without mutating caches."""
    try:
        with db(project, readonly=True) as conn:
            if run_ids is not None or group_ids is not None:
                return _filtered_runs_digest(
                    conn, set(run_ids or ()), tuple(group_ids or ())
                )
            runs_hash = _runs_digest(conn)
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
                row["source"] = facts.group_source(row)
            return (runs_hash, digest(group_rows))
    except (FileNotFoundError, ValueError):
        return None


def _lookup_ideas_cache(
    project: str,
    notes_sig: tuple[Any, ...],
    db_sections: dict[str, str],
) -> str | None:
    with _STATE_LOCK:
        cached = _IDEAS_STATE_CACHE.get(project)
    if cached is None:
        return None
    (
        cached_key,
        ext_projects,
        cached_ext_deps,
        cached_ext_facts,
        cached_rev,
    ) = cached
    ext_sigs = tuple(_optional_db_file_sig(p) for p in ext_projects)
    cur_key = (notes_sig, db_sections["runs"], db_sections["groups"], ext_sigs)
    if cur_key == cached_key:
        with _STATE_LOCK:
            if _IDEAS_STATE_CACHE.get(project) is cached:
                _IDEAS_STATE_CACHE.move_to_end(project)
        return cached_rev
    # Secondary factual check: if only external DB file signatures changed
    # (e.g. an unrelated layout save or unreferenced run append in a referenced
    # project), verify only the referenced runs/groups before recomputing.
    if cur_key[:3] == cached_key[:3]:
        cached_sigs = cached_key[3]
        facts_unchanged = True
        for ext_p, old_sig, new_sig, old_fact in zip(
            ext_projects, cached_sigs, ext_sigs, cached_ext_facts
        ):
            if new_sig != old_sig:
                dep_runs, dep_groups = cached_ext_deps.get(ext_p, ((), ()))
                if (
                    _project_runs_groups_digest(
                        ext_p, run_ids=dep_runs, group_ids=dep_groups
                    )
                    != old_fact
                ):
                    facts_unchanged = False
                    break
        if facts_unchanged:
            with _STATE_LOCK:
                if _IDEAS_STATE_CACHE.get(project) is cached:
                    _IDEAS_STATE_CACHE[project] = (
                        cur_key,
                        ext_projects,
                        cached_ext_deps,
                        cached_ext_facts,
                        cached_rev,
                    )
                    _IDEAS_STATE_CACHE.move_to_end(project)
            return cached_rev
    return None


def _compute_ideas_digest_and_snapshot(
    project: str,
    notes_sig: tuple[Any, ...],
    db_sig: tuple[Any, ...],
    db_sections: dict[str, str],
) -> tuple[str, dict[str, Any] | None]:
    hit = _lookup_ideas_cache(project, notes_sig, db_sections)
    if hit is not None:
        with _STATE_LOCK:
            snap_hit = _IDEAS_SNAP_CACHE.get(project)
            if snap_hit is not None and snap_hit[0] == hit:
                _IDEAS_SNAP_CACHE.move_to_end(project)
                return hit, snap_hit[1]
        return hit, None

    with _IDEAS_COMPUTE_GATE.acquire(project) as waited:
        if waited:
            hit = _lookup_ideas_cache(project, notes_sig, db_sections)
            if hit is not None:
                with _STATE_LOCK:
                    snap_hit = _IDEAS_SNAP_CACHE.get(project)
                    if snap_hit is not None and snap_hit[0] == hit:
                        _IDEAS_SNAP_CACHE.move_to_end(project)
                        return hit, snap_hit[1]
                return hit, None

        # Double-check local & cross-project factual inputs BEFORE and AFTER computing
        # `ideas.snapshot(project)`: if any external DB or Markdown file changed
        # factually mid-flight, return uncached so the very next stable poll catches up.
        before_deps = ideas.external_dependencies(project)
        before_ext = tuple(before_deps.keys())
        before_ext_sigs = tuple(_optional_db_file_sig(p) for p in before_ext)
        before_ext_facts = {
            p: _project_runs_groups_digest(
                p, run_ids=before_deps[p][0], group_ids=before_deps[p][1]
            )
            for p in before_ext
        }

        snap = ideas.snapshot(project)
        val = snap["revision"]

        after_deps = _snapshot_external_deps(project, snap, before_deps)
        after_ext = tuple(after_deps.keys())
        after_notes = _notes_dir_sig(project)
        after_db = _db_file_sig(project)
        after_ext_sigs = tuple(_optional_db_file_sig(p) for p in after_ext)

        local_facts_stable = after_db == db_sig or _project_runs_groups_digest(
            project
        ) == (
            db_sections["runs"],
            db_sections["groups"],
        )
        # Note: cross-project group cards expand their member run IDs into `after_deps`,
        # whereas `before_deps` only listed the group ID (which `_filtered_runs_digest`
        # already expands). Compare factual digests rather than raw tuple equality so
        # cross-project group snapshots cache cleanly when external facts didn't change.
        ext_facts_stable = after_ext == before_ext
        if ext_facts_stable:
            for ext_p, b_sig, a_sig in zip(after_ext, before_ext_sigs, after_ext_sigs):
                if b_sig != a_sig or after_deps[ext_p] != before_deps[ext_p]:
                    dep_runs, dep_groups = after_deps[ext_p]
                    if _project_runs_groups_digest(
                        ext_p, run_ids=dep_runs, group_ids=dep_groups
                    ) != before_ext_facts.get(ext_p):
                        ext_facts_stable = False
                        break

        stable = after_notes == notes_sig and local_facts_stable and ext_facts_stable
        with _STATE_LOCK:
            if stable:
                full_key = (
                    notes_sig,
                    db_sections["runs"],
                    db_sections["groups"],
                    after_ext_sigs,
                )
                stable_ext_facts = tuple(before_ext_facts.get(p) for p in after_ext)
                _IDEAS_STATE_CACHE[project] = (
                    full_key,
                    after_ext,
                    after_deps,
                    stable_ext_facts,
                    val,
                )
                _IDEAS_STATE_CACHE.move_to_end(project)
                while len(_IDEAS_STATE_CACHE) > _STATE_CACHE_MAX:
                    _IDEAS_STATE_CACHE.popitem(last=False)
                _IDEAS_SNAP_CACHE[project] = (val, snap)
                _IDEAS_SNAP_CACHE.move_to_end(project)
                while len(_IDEAS_SNAP_CACHE) > _IDEAS_SNAP_CACHE_MAX:
                    _IDEAS_SNAP_CACHE.popitem(last=False)
            else:
                _IDEAS_STATE_CACHE.pop(project, None)
                _IDEAS_SNAP_CACHE.pop(project, None)
        return val, snap


def _compute_ideas_digest(
    project: str,
    notes_sig: tuple[Any, ...],
    db_sig: tuple[Any, ...],
    db_sections: dict[str, str],
) -> str:
    val, _ = _compute_ideas_digest_and_snapshot(project, notes_sig, db_sig, db_sections)
    return val


def cached_ideas_snapshot(project: str) -> dict[str, Any]:
    """Return the verified `ideas.snapshot(project)`, reusing WS-computed snapshots on cache hit."""
    if ideas.snapshot is not _DEFAULT_IDEAS_SNAPSHOT:
        return ideas.snapshot(project)
    db_sig = _db_file_sig(project)
    notes_sig = _notes_dir_sig(project)
    db_sections = _compute_db_sections(project, db_sig)
    _rev, snap = _compute_ideas_digest_and_snapshot(
        project, notes_sig, db_sig, db_sections
    )
    if snap is not None:
        return snap
    # Only reached if `_IDEAS_STATE_CACHE` hit after `_IDEAS_SNAP_CACHE` evicted this project.
    snap = ideas.snapshot(project)
    with _STATE_LOCK:
        if (
            project in _IDEAS_STATE_CACHE
            and _IDEAS_STATE_CACHE[project][4] == snap["revision"]
        ):
            _IDEAS_SNAP_CACHE[project] = (snap["revision"], snap)
            _IDEAS_SNAP_CACHE.move_to_end(project)
            while len(_IDEAS_SNAP_CACHE) > _IDEAS_SNAP_CACHE_MAX:
                _IDEAS_SNAP_CACHE.popitem(last=False)
    return snap


def state(
    project: str,
    *,
    tolerate_section_errors: bool = False,
    last_known: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Compute per-section workspace digests.

    When `tolerate_section_errors=True` (used by the WebSocket workspace producer),
    a failing optional section (such as `ideas`) retains its last-known-good value
    (never synthesizing fake empty digests) so live subscriptions keep running.
    """
    db_sig = _db_file_sig(project)
    notes_sig = _notes_dir_sig(project)

    db_sections = _compute_db_sections(project, db_sig)
    sections: dict[str, str] = dict(db_sections)
    degraded: list[str] = []

    try:
        sections["notes"] = _compute_notes_digest(project, notes_sig)
    except Exception:
        if not tolerate_section_errors:
            raise
        degraded.append("notes")
        if last_known and "notes" in last_known:
            sections["notes"] = last_known["notes"]

    try:
        sections["ideas"] = _compute_ideas_digest(
            project, notes_sig, db_sig, db_sections
        )
    except Exception:
        if not tolerate_section_errors:
            raise
        degraded.append("ideas")
        if last_known and "ideas" in last_known:
            sections["ideas"] = last_known["ideas"]

    result: dict[str, Any] = {
        "project": project,
        "revision": digest(sections),
        "sections": sections,
    }
    if degraded:
        result["degraded"] = degraded
    return result


_DEFAULT_STATE = state


def resilient_state(
    project: str,
    last_known: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Fault-isolated workspace section poll for live WebSocket subscriptions.

    If `subscriptions.state` has been monkeypatched by a test, delegates to it;
    otherwise isolates individual section failures (e.g. broken Idea frontmatter)
    so the WebSocket stays open and other sections + metrics continue streaming.
    """
    if state is not _DEFAULT_STATE:
        return state(project)
    return _DEFAULT_STATE(
        project,
        tolerate_section_errors=True,
        last_known=last_known,
    )
