"""Project metadata and Run Group CRUD over local project SQLite databases."""

from __future__ import annotations

import json
import re
import threading
import time
from collections import OrderedDict
from pathlib import Path
from typing import Any

import orjson

from visml import facts
from visml.storage import db, dumps, project_path, uid

_PROJECT_META_LOCK = threading.Lock()
_PROJECT_META_CACHE: OrderedDict[str, tuple[tuple[Any, ...], dict[str, Any]]] = (
    OrderedDict()
)
_PROJECT_META_CACHE_MAX = 256

project_info = facts.project_info


def invalidate_project_meta_cache(project: str | None = None) -> None:
    with _PROJECT_META_LOCK:
        if project is None:
            _PROJECT_META_CACHE.clear()
        else:
            _PROJECT_META_CACHE.pop(project, None)


def create_project(project: str, **info):
    from trackio.sqlite_storage import SQLiteStorage

    project_path(project, must_exist=False)
    if project.startswith(("vis-", "registry-")):
        raise ValueError("Reserved project prefix")
    SQLiteStorage.init_db(project)
    return update_project(project, info)


def update_project(project, patch):
    allowed = {"name", "brief", "repo", "primary_metric", "target", "baseline_run"}
    if set(patch) - allowed:
        raise ValueError(f"Unknown project fields: {sorted(set(patch) - allowed)}")
    with db(project) as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT payload FROM vis_project_info WHERE id=1").fetchone()
        value = {**(json.loads(row[0]) if row else {}), **patch}
        conn.execute(
            "INSERT INTO vis_project_info VALUES(1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
            (dumps(value),),
        )
    invalidate_project_meta_cache(project)
    return {"id": project, **value}


def open_project(project):
    """Explicit navigation receipt; reads alone do not reorder the homepage."""
    info = project_info(project)
    with db(project) as conn:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS vis_project_access(id INTEGER PRIMARY KEY CHECK(id=1),opened_at REAL NOT NULL)"
        )
        opened_at = time.time()
        conn.execute(
            "INSERT INTO vis_project_access VALUES(1,?) ON CONFLICT(id) DO UPDATE SET opened_at=excluded.opened_at",
            (opened_at,),
        )
    invalidate_project_meta_cache(project)
    return {**info, "last_opened_at": opened_at}


def projects():
    from trackio.sqlite_storage import SQLiteStorage

    result = []
    for project in SQLiteStorage.get_projects():
        if not re.fullmatch(
            r"[A-Za-z0-9][A-Za-z0-9_-]{0,119}", project
        ) or project.startswith(("registry-", "vis-")):
            continue
        try:
            db_p = project_path(project)
        except (FileNotFoundError, ValueError):
            continue
        sig = (str(db_p), facts.file_sig(db_p), facts.file_sig(Path(f"{db_p}-wal")))
        with _PROJECT_META_LOCK:
            cached = _PROJECT_META_CACHE.get(project)
            if cached is not None and cached[0] == sig:
                _PROJECT_META_CACHE.move_to_end(project)
                result.append(dict(cached[1]))
                continue
        with db(project, readonly=True) as conn:
            info_row = conn.execute(
                "SELECT payload FROM vis_project_info WHERE id=1"
            ).fetchone()
            info = {"id": project, **(orjson.loads(info_row[0]) if info_row else {})}
            exists = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE name='vis_project_access'"
            ).fetchone()
            row = (
                conn.execute(
                    "SELECT opened_at FROM vis_project_access WHERE id=1"
                ).fetchone()
                if exists
                else None
            )
        entry = {**info, "last_opened_at": row[0] if row else None}
        with _PROJECT_META_LOCK:
            _PROJECT_META_CACHE[project] = (sig, entry)
            _PROJECT_META_CACHE.move_to_end(project)
            while len(_PROJECT_META_CACHE) > _PROJECT_META_CACHE_MAX:
                _PROJECT_META_CACHE.popitem(last=False)
        result.append(dict(entry))
    return sorted(result, key=lambda item: (-(item["last_opened_at"] or 0), item["id"]))


def run_exists(conn, rid: str) -> bool:
    return (
        conn.execute("SELECT 1 FROM configs WHERE run_id=? LIMIT 1", (rid,)).fetchone()
        is not None
        or conn.execute(
            "SELECT 1 FROM vis_run_state WHERE run_id=? LIMIT 1", (rid,)
        ).fetchone()
        is not None
        or conn.execute(
            "SELECT 1 FROM metrics WHERE run_id=? LIMIT 1", (rid,)
        ).fetchone()
        is not None
    )


def groups(project):
    with db(project, readonly=True) as conn:
        result = [
            dict(r)
            for r in conn.execute("SELECT * FROM vis_groups ORDER BY created_at")
        ]
        members_by_group: dict[str, list[str]] = {}
        for gid, rid in conn.execute(
            "SELECT group_id,run_id FROM vis_group_runs ORDER BY group_id,run_id"
        ):
            members_by_group.setdefault(gid, []).append(rid)
        for row in result:
            row["runs"] = members_by_group.get(row["id"], [])
            row["meta"] = json.loads(row["meta"])
            row["source"] = facts.group_source(row)
    return result


def save_group(
    project,
    name,
    id=None,
    objective_metric=None,
    goal=None,
    replicate_key=None,
    meta=None,
):
    if goal not in (None, "min", "max") or not name:
        raise ValueError("Group needs a name and goal min/max/null")
    gid = id or uid("group")
    with db(project) as conn:
        existing = conn.execute(
            "SELECT meta,name FROM vis_groups WHERE id=?", (gid,)
        ).fetchone()
        merged_meta = dict(meta or {})
        if "source" not in merged_meta:
            if existing:
                prev_meta = json.loads(existing["meta"])
                merged_meta["source"] = facts.group_source(
                    {"id": gid, "name": existing["name"], "meta": prev_meta}
                )
            else:
                merged_meta["source"] = "manual"
        conn.execute(
            "INSERT INTO vis_groups VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,objective_metric=excluded.objective_metric,goal=excluded.goal,replicate_key=excluded.replicate_key,meta=excluded.meta",
            (
                gid,
                name,
                objective_metric,
                goal,
                replicate_key,
                dumps(merged_meta),
                time.time(),
            ),
        )
    return next(g for g in groups(project) if g["id"] == gid)


_UNSET = object()


def update_group(
    project,
    gid: str,
    *,
    name: Any = _UNSET,
    objective_metric: Any = _UNSET,
    goal: Any = _UNSET,
    replicate_key: Any = _UNSET,
    meta: Any = _UNSET,
):
    """Partially update an existing group's metadata without clobbering omitted fields."""
    with db(project) as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT * FROM vis_groups WHERE id=?", (gid,)).fetchone()
        if row is None:
            raise FileNotFoundError(f"Group not found: {gid}")
        next_name = row["name"] if name is _UNSET else name
        next_obj = (
            row["objective_metric"] if objective_metric is _UNSET else objective_metric
        )
        next_goal = row["goal"] if goal is _UNSET else goal
        next_rep = row["replicate_key"] if replicate_key is _UNSET else replicate_key
        if next_goal not in (None, "min", "max") or not next_name:
            raise ValueError("Group needs a name and goal min/max/null")
        prev_meta = json.loads(row["meta"])
        next_meta = prev_meta if meta is _UNSET else {**prev_meta, **dict(meta or {})}
        if "source" not in next_meta:
            next_meta["source"] = facts.group_source(
                {"id": gid, "name": row["name"], "meta": prev_meta}
            )
        conn.execute(
            "UPDATE vis_groups SET name=?,objective_metric=?,goal=?,replicate_key=?,meta=? WHERE id=?",
            (next_name, next_obj, next_goal, next_rep, dumps(next_meta), gid),
        )
    return next(g for g in groups(project) if g["id"] == gid)


def delete_group(project, gid):
    with db(project) as conn:
        cur = conn.execute("DELETE FROM vis_groups WHERE id=?", (gid,))
        if cur.rowcount == 0:
            raise FileNotFoundError("Group not found")
    return {"id": gid, "deleted": True}


def group_member(project, gid, rid, add=True):
    with db(project) as conn:
        if not run_exists(conn, rid):
            raise FileNotFoundError(f"Run not found: {rid}")
        if not conn.execute("SELECT 1 FROM vis_groups WHERE id=?", (gid,)).fetchone():
            raise FileNotFoundError("Group not found")
        if add:
            conn.execute("INSERT OR IGNORE INTO vis_group_runs VALUES(?,?)", (gid, rid))
        else:
            conn.execute(
                "DELETE FROM vis_group_runs WHERE group_id=? AND run_id=?", (gid, rid)
            )
    return {"group_id": gid, "run_id": rid, "member": add}


def update_group_runs(project, gid, add=None, remove=None):
    add_ids = list(dict.fromkeys(add or []))
    remove_ids = list(dict.fromkeys(remove or []))
    with db(project) as conn:
        conn.execute("BEGIN IMMEDIATE")
        if not conn.execute("SELECT 1 FROM vis_groups WHERE id=?", (gid,)).fetchone():
            raise FileNotFoundError("Group not found")
        for rid in add_ids:
            if not run_exists(conn, rid):
                raise FileNotFoundError(f"Run not found: {rid}")
            conn.execute("INSERT OR IGNORE INTO vis_group_runs VALUES(?,?)", (gid, rid))
        for rid in remove_ids:
            conn.execute(
                "DELETE FROM vis_group_runs WHERE group_id=? AND run_id=?", (gid, rid)
            )
    return next(g for g in groups(project) if g["id"] == gid)
