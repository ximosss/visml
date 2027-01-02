"""Live Markdown Idea projections; no index, watcher, or second source of truth.

Public reads: cards, lineage, search, file_tree, snapshot, resolve_reference.
Public writes: create_card, update_card (note-hash CAS). Parent values are card
IDs in the owning project; groups/runs are canonical vis:// addresses. A
snapshot's revision hashes its returned content, including external note edits
and run state.
"""

from __future__ import annotations

import copy
import math
import re
import threading
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import quote

import yaml

from visml import notes, tracking
from visml import uri as address
from visml.admission import follow_run_redirects
from visml.storage import digest, fast_digest, project_path, uid

STATUSES = ("idea", "doing", "done", "dropped")
FIELDS = {
    "title",
    "hypothesis",
    "status",
    "groups",
    "runs",
    "parent",
    "conclusion",
    "target_steps",
    "related_cards",
    "related_notes",
}


def _project(project):
    if not isinstance(project, str):
        raise ValueError("Project must be a canonical project ID")
    project_path(project)
    return project


def _identity(value):
    if (
        not isinstance(value, str)
        or not value
        or len(value) > 512
        or value in (".", "..")
        or any(c in value for c in "/\\")
        or any(ord(c) < 33 or ord(c) == 127 for c in value)
    ):
        raise ValueError("Invalid object ID")
    return value


def _reference(value, kind=None):
    target = address.parse(value)
    if target["kind"] not in ("group", "run") or (
        kind is not None and target["kind"] != kind
    ):
        raise ValueError("Expected a group/run address of the requested kind")
    # Validate project syntax even when the referenced database has disappeared.
    project_path(target["project"], must_exist=False)
    _identity(target["id"])
    canonical = (
        f"vis://{target['project']}/{target['kind']}/{quote(target['id'], safe='')}"
    )
    if target["selector"] is not None or value != canonical:
        raise ValueError("Expected a canonical group/run address without selectors")
    return target


class _ResolutionCache:
    """Per-operation cache eliminating O(K * N) scans across card & lineage resolution."""

    def __init__(self, *, primary_project: str | None = None) -> None:
        self.primary_project = primary_project
        self._primary_runs_list: list[dict[str, Any]] | None = None
        self._primary_runs_by_id: dict[str, dict[str, Any]] | None = None
        self._primary_extras: dict[str, dict[str, Any]] = {}
        self._groups_by_project: dict[str, dict[str, dict[str, Any]] | None] = {}
        self._run_details: dict[tuple[str, str], dict[str, Any] | None] = {}
        self._redirects: dict[
            tuple[str, str],
            tuple[str, str, list[dict[str, Any]]] | FileNotFoundError,
        ] = {}

    def follow_redirects(
        self, project: str, rid: str
    ) -> tuple[str, str, list[dict[str, Any]]]:
        key = (project, rid)
        cached = self._redirects.get(key)
        if cached is None:
            try:
                cached = follow_run_redirects(project, rid)
            except FileNotFoundError as exc:
                cached = exc
            self._redirects[key] = cached
        if isinstance(cached, FileNotFoundError):
            raise cached
        return cached

    def get_primary_runs(self) -> list[dict[str, Any]]:
        assert self.primary_project is not None
        if self._primary_runs_list is None:
            self._primary_runs_list = tracking.runs(self.primary_project)
            self._primary_runs_by_id = {r["id"]: r for r in self._primary_runs_list}
        return self._primary_runs_list

    def preload_primary_extras(self, run_ids: list[str]) -> None:
        if self.primary_project is None or not run_ids:
            return
        self.get_primary_runs()
        assert self._primary_runs_by_id is not None
        missing = [
            rid
            for rid in dict.fromkeys(run_ids)
            if rid in self._primary_runs_by_id and rid not in self._primary_extras
        ]
        if not missing:
            return
        shared_ids = [
            rid
            for rid in missing
            if self._primary_runs_by_id[rid].get("source") == "sdk-shared"
        ]
        self._primary_extras.update(
            tracking.batch_run_detail_extras(
                self.primary_project, missing, shared_run_ids=shared_ids
            )
        )

    def get_group(self, project: str, gid: str) -> dict[str, Any] | None:
        if project not in self._groups_by_project:
            try:
                _project(project)
                self._groups_by_project[project] = {
                    g["id"]: g for g in tracking.groups(project)
                }
            except FileNotFoundError:
                self._groups_by_project[project] = None
        by_id = self._groups_by_project[project]
        if by_id is None:
            raise FileNotFoundError(f"Project not found: {project}")
        return by_id.get(gid)

    def get_run_detail(self, project: str, rid: str) -> dict[str, Any]:
        if project == self.primary_project:
            self.get_primary_runs()
            assert self._primary_runs_by_id is not None
            base = self._primary_runs_by_id.get(rid)
            if base is None:
                raise FileNotFoundError(f"Run not found: {rid}")
            if rid not in self._primary_extras:
                self.preload_primary_extras([rid])
            extra = self._primary_extras.get(rid, {"origins": [], "attempts": []})
            row = {
                **base,
                "origins": list(extra.get("origins", ())),
                "attempts": list(extra.get("attempts", ())),
            }
            if "shared" in extra:
                row["shared"] = extra["shared"]
            return row
        key = (project, rid)
        if key not in self._run_details:
            try:
                _project(project)
                self._run_details[key] = tracking.run_detail(project, rid)
            except FileNotFoundError:
                self._run_details[key] = None
        cached = self._run_details[key]
        if cached is None:
            raise FileNotFoundError(f"Run not found: {rid}")
        return copy.deepcopy(cached)


def _reference_projects(
    value, kind=None, *, rcache: _ResolutionCache | None = None
) -> tuple[str, str]:
    """Return `(requested_project, final_project)` for a canonical group/run URI."""
    target = _reference(value, kind)
    req_proj = target["project"]
    if target["kind"] == "run":
        try:
            if rcache is not None:
                final_proj, _, _ = rcache.follow_redirects(req_proj, target["id"])
            else:
                final_proj, _, _ = follow_run_redirects(req_proj, target["id"])
            return req_proj, final_proj
        except (FileNotFoundError, ValueError):
            return req_proj, req_proj
    return req_proj, req_proj


def resolve_reference(value, kind=None, *, _cache: _ResolutionCache | None = None):
    """Return {address, project, kind, id, status, data/error}; missing != invalid.

    Invalid syntax raises ValueError. Valid but deleted objects return missing.
    Follows committed multi-hop run redirects while preserving requested_address.
    """
    target = _reference(value, kind)
    try:
        if target["kind"] == "run":
            if _cache is not None:
                final_proj, final_id, redirects = _cache.follow_redirects(
                    target["project"], target["id"]
                )
                data = _cache.get_run_detail(final_proj, final_id)
            else:
                final_proj, final_id, redirects = follow_run_redirects(
                    target["project"], target["id"]
                )
                _project(final_proj)
                data = tracking.run_detail(final_proj, final_id)
            canonical_addr = f"vis://{final_proj}/run/{quote(final_id, safe='')}"
            resolved = {
                **target,
                "project": final_proj,
                "id": final_id,
                "address": canonical_addr,
                "status": "resolved",
                "data": data,
            }
            if redirects:
                resolved["requested_address"] = value
                resolved["redirects"] = redirects
            return resolved
        group_data: dict[str, Any] | None
        if _cache is not None:
            group_data = _cache.get_group(target["project"], target["id"])
        else:
            _project(target["project"])
            group_data = next(
                (
                    g
                    for g in tracking.groups(target["project"])
                    if g["id"] == target["id"]
                ),
                None,
            )
        if group_data is None:
            raise FileNotFoundError("Group not found")
        return {**target, "status": "resolved", "data": group_data}
    except FileNotFoundError as exc:
        return {**target, "status": "missing", "data": None, "error": str(exc)}


@dataclass(frozen=True)
class _InventorySnapshot:
    sig: tuple[str, tuple[tuple[str, int, int, int, int, int], ...]]
    notes: tuple[dict[str, Any], ...]
    by_path: dict[str, dict[str, Any]]
    by_sig: dict[str, tuple[tuple[int, int, int, int, int], dict[str, Any]]]
    cards: tuple[dict[str, Any], ...]
    notes_by_owner: dict[str | None, tuple[dict[str, Any], ...]]
    foreign_ref_notes: tuple[dict[str, Any], ...]


_INV_LOCK = threading.Lock()
_INV_CACHE: _InventorySnapshot | None = None


def _inventory_snapshot() -> _InventorySnapshot:
    """Return a stat-verified inventory of Markdown notes, reading only changed files."""
    global _INV_CACHE
    sig = notes.tree_signature()
    with _INV_LOCK:
        cached = _INV_CACHE
    if cached is not None and cached.sig == sig:
        return cached

    prev_by_sig = (
        cached.by_sig if (cached is not None and cached.sig[0] == sig[0]) else {}
    )

    all_notes: list[dict[str, Any]] = []
    by_path: dict[str, dict[str, Any]] = {}
    by_sig: dict[str, tuple[tuple[int, int, int, int, int], dict[str, Any]]] = {}
    for rel, dev, ino, mtime_ns, ctime_ns, size in sig[1]:
        fsig = (dev, ino, mtime_ns, ctime_ns, size)
        reused = prev_by_sig.get(rel)
        if reused is not None and reused[0] == fsig:
            note = reused[1]
        else:
            try:
                note = notes.read_note(rel)
            except (ValueError, FileNotFoundError):
                continue
        all_notes.append(note)
        by_path[rel] = note
        by_sig[rel] = (fsig, note)

    cards_list = tuple(n for n in all_notes if _is_card(n))
    by_owner_mut: dict[str | None, list[dict[str, Any]]] = {}
    foreign_refs: list[dict[str, Any]] = []
    for note in all_notes:
        fm = note["frontmatter"]
        valid_owner, owner = notes.note_owner_key(note["path"], fm)
        if valid_owner:
            by_owner_mut.setdefault(owner, []).append(note)
            if owner is not None and (fm.get("groups") or fm.get("runs")):
                foreign_refs.append(note)

    snap = _InventorySnapshot(
        sig=sig,
        notes=tuple(all_notes),
        by_path=by_path,
        by_sig=by_sig,
        cards=cards_list,
        notes_by_owner={k: tuple(v) for k, v in by_owner_mut.items()},
        foreign_ref_notes=tuple(foreign_refs),
    )
    if notes.tree_signature() == sig:
        with _INV_LOCK:
            _INV_CACHE = snap
    return snap


def _inventory():
    return list(_inventory_snapshot().notes)


def _is_card(note):
    fm = note["frontmatter"]
    return "id" in fm and "project" in fm and "title" in fm


def _note_project(path, fm):
    return notes.note_project(path, fm)


def _note_title(note):
    fm = note.get("frontmatter") or {}
    title = fm.get("title")
    if isinstance(title, str) and title.strip():
        return title.strip()
    body = note.get("body") or ""
    match = re.search(r"^#\s+(.+)$", body, flags=re.MULTILINE)
    if match:
        return match.group(1).strip()
    return Path(note["path"]).stem


def _parse_card_ref(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 1024:
        raise ValueError("Invalid related card reference")
    if value.startswith("vis://"):
        target = address.parse(value)
        if target["kind"] != "idea" or target["selector"] is not None:
            raise ValueError("Expected a canonical vis:// idea address")
        project_path(target["project"], must_exist=False)
        target_id = target["id"]
        if target_id.endswith(".md"):
            notes.safe_path(target_id)
            return {"project": target["project"], "path": target_id, "id": None}
        _identity(target_id)
        return {"project": target["project"], "path": None, "id": target_id}
    if value.endswith(".md") or "/" in value:
        notes.safe_path(value)
        return {"project": None, "path": value, "id": None}
    _identity(value)
    return {"project": None, "path": None, "id": value}


def _resolve_card_ref(value, own_project, inventory):
    parsed = _parse_card_ref(value)
    matched = None
    if parsed["path"] is not None:
        for item in inventory:
            if _is_card(item) and item["path"] == parsed["path"]:
                if (
                    parsed["project"] is None
                    or item["frontmatter"].get("project") == parsed["project"]
                ):
                    matched = item
                    break
    else:
        candidates = [
            item
            for item in inventory
            if _is_card(item)
            and item["frontmatter"].get("id") == parsed["id"]
            and (
                parsed["project"] is None
                or item["frontmatter"].get("project") == parsed["project"]
            )
        ]
        matched = next(
            (c for c in candidates if c["frontmatter"].get("project") == own_project),
            candidates[0] if candidates else None,
        )
    if matched is None:
        return {
            "ref": value,
            "id": parsed["id"],
            "project": parsed["project"],
            "path": parsed["path"],
            "title": Path(parsed["path"]).stem if parsed["path"] else value,
            "status": "missing",
            "cross_project": parsed["project"] not in (None, own_project),
            "address": None,
            "error": f"Card not found: {value}",
        }
    target_fm = matched["frontmatter"]
    target_project = target_fm["project"]
    return {
        "ref": value,
        "id": target_fm["id"],
        "project": target_project,
        "path": matched["path"],
        "title": target_fm["title"],
        "status": "resolved",
        "cross_project": target_project != own_project,
        "address": f"vis://{target_project}/idea/{quote(matched['path'], safe='/')}",
    }


def _parse_note_ref(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 1024:
        raise ValueError("Invalid related note reference")
    if value.startswith("vis://"):
        target = address.parse(value)
        if target["kind"] != "note" or target["selector"] is not None:
            raise ValueError("Expected a canonical vis:// note address")
        project_path(target["project"], must_exist=False)
        notes.safe_path(target["id"])
        return {"project": target["project"], "path": target["id"]}
    notes.safe_path(value)
    return {"project": None, "path": value}


def _resolve_note_ref(value, own_project, inventory_by_path):
    parsed = _parse_note_ref(value)
    path = parsed["path"]
    matched = inventory_by_path.get(path)
    if matched is None:
        proj = parsed["project"] or _note_project(path, {})
        return {
            "ref": value,
            "path": path,
            "project": proj,
            "title": Path(path).stem,
            "status": "missing",
            "cross_project": proj not in (None, own_project),
            "address": None,
            "error": f"Note not found: {value}",
        }
    proj = _note_project(path, matched["frontmatter"])
    addr_project = proj or own_project
    return {
        "ref": value,
        "path": path,
        "project": proj,
        "title": _note_title(matched),
        "status": "resolved",
        "cross_project": proj not in (None, own_project),
        "address": f"vis://{addr_project}/note/{quote(path, safe='/')}",
    }


def _validate(fm, *, references=True, inventory=None, prev_fm=None):
    _project(fm.get("project"))
    _identity(fm.get("id"))
    if not isinstance(fm.get("title"), str) or not fm["title"].strip():
        raise ValueError("Card title must be nonempty")
    if fm.get("status") not in STATUSES:
        raise ValueError("Invalid idea status")
    for key in ("hypothesis", "conclusion"):
        if fm.get(key) is not None and not isinstance(fm[key], str):
            raise ValueError(f"{key} must be a string or null")
    if fm.get("parent") is not None:
        _identity(fm["parent"])
    target = fm.get("target_steps")
    if target is not None and (type(target) is not int or target <= 0):
        raise ValueError("target_steps must be a positive integer or null")

    def _existing_set(field: str) -> set[str]:
        if prev_fm is None:
            return set()
        raw = prev_fm.get(field)
        if not isinstance(raw, list):
            return set()
        return {v for v in raw if isinstance(v, str)}

    for field, kind in (("groups", "group"), ("runs", "run")):
        values = fm.get(field, [])
        if not isinstance(values, list) or len(values) > 1000:
            raise ValueError(f"{field} must be an address list (at most 1000)")
        prior = _existing_set(field)
        for value in values:
            _reference(value, kind)
            if references and (prev_fm is None or value not in prior):
                ref = resolve_reference(value, kind)
                if ref["status"] != "resolved":
                    raise FileNotFoundError(ref["error"])
    related_cards = fm.get("related_cards", [])
    if not isinstance(related_cards, list) or len(related_cards) > 200:
        raise ValueError("related_cards must be a reference list (at most 200)")
    related_notes = fm.get("related_notes", [])
    if not isinstance(related_notes, list) or len(related_notes) > 200:
        raise ValueError("related_notes must be a reference list (at most 200)")
    prior_cards = _existing_set("related_cards")
    prior_notes = _existing_set("related_notes")
    inv = None
    inv_by_path = None
    if references and (related_cards or related_notes):
        inv = _inventory() if inventory is None else inventory
        inv_by_path = {item["path"]: item for item in inv}
    for value in related_cards:
        _parse_card_ref(value)
        if references and inv is not None:
            resolved = _resolve_card_ref(value, fm["project"], inv)
            if resolved["id"] == fm["id"] and resolved["project"] == fm["project"]:
                raise ValueError("Card cannot link to itself")
            if resolved["status"] != "resolved" and (
                prev_fm is None or value not in prior_cards
            ):
                raise FileNotFoundError(resolved["error"])
    for value in related_notes:
        _parse_note_ref(value)
        if (
            references
            and inv_by_path is not None
            and (prev_fm is None or value not in prior_notes)
        ):
            resolved = _resolve_note_ref(value, fm["project"], inv_by_path)
            if resolved["status"] != "resolved":
                raise FileNotFoundError(resolved["error"])


def _parent_check(fm, inventory, *, allow_missing_parent=False):
    owned = {}
    for note in inventory:
        other = note["frontmatter"]
        if _is_card(note) and other.get("project") == fm["project"]:
            identity = other.get("id")
            if not isinstance(identity, str):
                continue
            if identity in owned:
                raise ValueError("Duplicate card IDs in project")
            owned[identity] = other
    owned[fm["id"]] = fm
    seen = {fm["id"]}
    parent = fm.get("parent")
    while parent is not None:
        _identity(parent)
        if parent in seen:
            raise ValueError("Idea parent cycle")
        if parent not in owned:
            if allow_missing_parent:
                break
            raise ValueError("Parent must be an existing card in the same project")
        seen.add(parent)
        parent = owned[parent].get("parent")


_graph_lock = notes.graph_lock


def _render(fm, body):
    return (
        "---\n"
        + yaml.safe_dump(fm, allow_unicode=True, sort_keys=False)
        + "---\n"
        + body
    )


def create_card(
    project,
    title,
    hypothesis="",
    groups=None,
    parent=None,
    *,
    runs=None,
    target_steps=None,
    related_cards=None,
    related_notes=None,
):
    """Create a human-authored card; linked objects and parent must exist."""
    fm = {
        "id": uid("idea"),
        "project": project,
        "title": title,
        "hypothesis": hypothesis,
        "status": "idea",
        "groups": groups or [],
        "runs": runs or [],
        "related_cards": related_cards or [],
        "related_notes": related_notes or [],
        "parent": parent,
        "conclusion": None,
        "target_steps": target_steps,
    }
    with _graph_lock():
        inventory = _inventory()
        _validate(fm, inventory=inventory)
        _parent_check(fm, inventory)
        return notes.write_note(
            f"projects/{project}/cards/{fm['id']}.md",
            _render(fm, "\n"),
            None,
        )


def update_card(name, patch, expected_hash=None, *, force=False, body=None):
    """Patch frontmatter and optionally replace the Markdown body in one CAS write.

    When expected_hash is omitted or force=True, writes directly without CAS gating.
    """
    if body is not None and not isinstance(body, str):
        raise ValueError("Expected a Markdown body")
    if not isinstance(patch, dict) or not patch or set(patch) - FIELDS:
        raise ValueError("Expected a nonempty patch of editable card properties")
    with _graph_lock():
        note = notes.read_note(name)
        if not force and expected_hash is not None and note["hash"] != expected_hash:
            raise notes.Conflict("Card changed; reload and merge")
        if note["parse_error"] or not _is_card(note):
            raise ValueError("Not a valid card")
        prev_fm = note["frontmatter"]
        fm = {**prev_fm, **patch}
        inventory = _inventory()
        _validate(fm, inventory=inventory, prev_fm=prev_fm)
        parent_changed = "parent" in patch and patch["parent"] != prev_fm.get("parent")
        _parent_check(
            fm,
            inventory,
            allow_missing_parent=not parent_changed,
        )
        return notes.write_note(
            name,
            _render(fm, note["body"] if body is None else body),
            note["hash"] if (force or expected_hash is None) else expected_hash,
            force=force or expected_hash is None,
        )


def _progress(rows, target_steps=None):
    """Only explicit card/config.target_steps yields a fraction, never status guesses.

    Steps are reported as logged (no +1). Aggregate fraction is available only
    when every unique run has a target and an observed nonnegative last_step.
    """
    values = []
    for row in rows:
        target = (
            target_steps
            if target_steps is not None
            else row["config"].get("target_steps")
        )
        if type(target) is not int or target <= 0:
            target = None
        current = row["last_step"]
        if (
            not isinstance(current, (int, float))
            or isinstance(current, bool)
            or not math.isfinite(current)
            or current < 0
        ):
            current = None
        values.append(
            {
                "address": row["address"],
                "current": current,
                "target": target,
                "fraction": min(current / target, 1.0)
                if current is not None and target
                else None,
            }
        )
    known = [v for v in values if v["fraction"] is not None]
    return {
        "run_count": len(rows),
        "status_counts": dict(sorted(Counter(r["status"] for r in rows).items())),
        "known_target_count": len(known),
        "runs": values,
        "fraction": sum(min(v["current"], v["target"]) for v in known)
        / sum(v["target"] for v in known)
        if values and len(known) == len(values)
        else None,
    }


def _card(
    note,
    *,
    inventory=None,
    inventory_by_path=None,
    rcache: _ResolutionCache | None = None,
):
    fm = note["frontmatter"]
    issues, refs, rows = [], [], {}
    if inventory is None:
        snap = _inventory_snapshot()
        inv = snap.cards
        inv_by_path = snap.by_path
    else:
        inv = inventory
        inv_by_path = (
            {item["path"]: item for item in inv}
            if inventory_by_path is None
            else inventory_by_path
        )
    own_project = fm.get("project")
    try:
        _validate(fm, references=False)
    except (ValueError, FileNotFoundError) as exc:
        issues.append(str(exc))
    for field, kind in (("groups", "group"), ("runs", "run")):
        values = fm.get(field, [])
        if not isinstance(values, list):
            continue
        for value in values:
            try:
                ref = resolve_reference(value, kind, _cache=rcache)
                if ref["status"] == "resolved":
                    if kind == "run":
                        run_refs = [ref]
                    else:
                        run_refs = [
                            resolve_reference(
                                f"vis://{ref['project']}/run/{quote(rid, safe='')}",
                                "run",
                                _cache=rcache,
                            )
                            for rid in ref["data"]["runs"]
                        ]
                        ref = {**ref, "run_references": run_refs}
                        ref["progress"] = _progress(
                            [
                                {**r["data"], "address": r["address"]}
                                for r in run_refs
                                if r["status"] == "resolved"
                            ]
                        )
                        if any(r["status"] != "resolved" for r in run_refs):
                            ref["progress"]["fraction"] = None
                    for run in run_refs:
                        if run["status"] == "resolved":
                            rows[run["address"]] = {
                                **run["data"],
                                "address": run["address"],
                            }
                        else:
                            issues.append(f"Missing run: {run['address']}")
                else:
                    issues.append(f"Missing reference: {value}")
            except (ValueError, TypeError) as exc:
                ref = {
                    "address": value,
                    "kind": kind,
                    "status": "invalid",
                    "data": None,
                    "error": str(exc),
                }
                issues.append(f"Invalid reference: {value}")
            refs.append(ref)
    resolved_cards = []
    seen_cards = set()
    raw_related_cards = fm.get("related_cards", [])
    if isinstance(raw_related_cards, list):
        for value in raw_related_cards:
            try:
                cref = _resolve_card_ref(value, own_project, inv)
                if cref["status"] != "resolved":
                    issues.append(f"Missing related card: {value}")
                key = cref["path"] or cref["ref"]
                if key not in seen_cards:
                    seen_cards.add(key)
                    resolved_cards.append(cref)
            except (ValueError, TypeError) as exc:
                resolved_cards.append(
                    {
                        "ref": str(value),
                        "id": None,
                        "project": None,
                        "path": None,
                        "title": str(value),
                        "status": "invalid",
                        "cross_project": False,
                        "address": None,
                        "error": str(exc),
                    }
                )
                issues.append(f"Invalid related card: {value}")
    resolved_notes = []
    seen_notes = set()
    raw_related_notes = fm.get("related_notes", [])
    if isinstance(raw_related_notes, list):
        for value in raw_related_notes:
            try:
                nref = _resolve_note_ref(value, own_project, inv_by_path)
                if nref["status"] != "resolved":
                    issues.append(f"Missing related note: {value}")
                key = nref["path"] or nref["ref"]
                if key not in seen_notes:
                    seen_notes.add(key)
                    resolved_notes.append(nref)
            except (ValueError, TypeError) as exc:
                resolved_notes.append(
                    {
                        "ref": str(value),
                        "path": None,
                        "project": None,
                        "title": str(value),
                        "status": "invalid",
                        "cross_project": False,
                        "address": None,
                        "error": str(exc),
                    }
                )
                issues.append(f"Invalid related note: {value}")
    target = fm.get("target_steps")
    progress = _progress(
        list(rows.values()), target if type(target) is int and target > 0 else None
    )
    if issues:
        progress["fraction"] = None
    return {
        "path": note["path"],
        "draft_scope": digest(str(notes.root().resolve())),
        "hash": note["hash"],
        "frontmatter": copy.deepcopy(fm),
        "id": fm.get("id"),
        "source_project": own_project,
        "references": refs,
        "runs": list(rows.values()),
        "related_cards": resolved_cards,
        "related_notes": resolved_notes,
        "progress": progress,
        "issues": issues,
    }


def card_summaries(project):
    """Lightweight Markdown-only card summaries for Overview without loading project runs."""
    _project(project)
    inv_snap = _inventory_snapshot()
    result = []
    for note in inv_snap.cards:
        fm = note["frontmatter"]
        visible = fm.get("project") == project
        for field, kind in (("groups", "group"), ("runs", "run")):
            values = fm.get(field, [])
            for value in values if isinstance(values, list) else []:
                try:
                    req_p, final_p = _reference_projects(value, kind)
                    visible |= project in (req_p, final_p)
                except (ValueError, TypeError):
                    pass
        if visible:
            result.append(
                {
                    "id": fm["id"],
                    "path": note["path"],
                    "frontmatter": copy.deepcopy(fm),
                }
            )
    return result


def external_dependencies(
    project: str,
) -> dict[str, tuple[tuple[str, ...], tuple[str, ...]]]:
    """Return per-external-project `(run_ids, group_ids)` referenced by visible cards."""
    _project(project)
    inv_snap = _inventory_snapshot()
    run_deps: dict[str, set[str]] = {}
    group_deps: dict[str, set[str]] = {}
    for note in inv_snap.cards:
        fm = note["frontmatter"]
        visible = fm.get("project") == project
        card_runs: list[tuple[str, str]] = []
        card_groups: list[tuple[str, str]] = []
        for field, kind in (("groups", "group"), ("runs", "run")):
            values = fm.get(field, [])
            for value in values if isinstance(values, list) else []:
                try:
                    target = _reference(value, kind)
                    req_p = target["project"]
                    if kind == "run":
                        hops: list[dict[str, Any]] = []
                        try:
                            final_p, final_id, hops = follow_run_redirects(
                                req_p, target["id"]
                            )
                        except (FileNotFoundError, ValueError):
                            final_p, final_id = req_p, target["id"]
                        hop_pairs: list[tuple[str, str]] = [
                            (req_p, target["id"]),
                            (final_p, final_id),
                        ]
                        for hop in hops:
                            sp = hop.get("source_project")
                            sr = hop.get("source_run_id")
                            tp = hop.get("target_project")
                            tr = hop.get("target_run_id")
                            if isinstance(sp, str) and isinstance(sr, str):
                                hop_pairs.append((sp, sr))
                            if isinstance(tp, str) and isinstance(tr, str):
                                hop_pairs.append((tp, tr))
                        for hp, hid in hop_pairs:
                            if hp == project:
                                visible = True
                            elif hp:
                                card_runs.append((hp, hid))
                    else:
                        if req_p == project:
                            visible = True
                        else:
                            card_groups.append((req_p, target["id"]))
                except (ValueError, TypeError):
                    pass
        if visible:
            src_proj = fm.get("project")
            if isinstance(src_proj, str) and src_proj and src_proj != project:
                run_deps.setdefault(src_proj, set())
                group_deps.setdefault(src_proj, set())
            for ext_p, rid in card_runs:
                run_deps.setdefault(ext_p, set()).add(rid)
                group_deps.setdefault(ext_p, set())
            for ext_p, gid in card_groups:
                group_deps.setdefault(ext_p, set()).add(gid)
                run_deps.setdefault(ext_p, set())
    return {
        ext_p: (tuple(sorted(run_deps[ext_p])), tuple(sorted(group_deps[ext_p])))
        for ext_p in sorted(run_deps)
    }


def referenced_projects(project) -> tuple[str, ...]:
    """Return sorted external project IDs referenced by this project's visible Idea cards."""
    return tuple(external_dependencies(project).keys())


def _cards_from_snapshot(
    project: str,
    inv_snap: _InventorySnapshot,
    *,
    rcache: _ResolutionCache | None = None,
) -> list[dict[str, Any]]:
    cache = rcache if rcache is not None else _ResolutionCache()
    visible_notes: list[dict[str, Any]] = []
    primary_run_ids: list[str] = []
    for note in inv_snap.cards:
        fm = note["frontmatter"]
        visible = fm.get("project") == project
        for field, kind in (("groups", "group"), ("runs", "run")):
            values = fm.get(field, [])
            for value in values if isinstance(values, list) else []:
                try:
                    req_p, final_p = _reference_projects(value, kind, rcache=cache)
                    visible |= project in (req_p, final_p)
                except (ValueError, TypeError):
                    pass
        if visible:
            visible_notes.append(note)
            if cache.primary_project is not None:
                for value in (
                    fm.get("runs", []) if isinstance(fm.get("runs"), list) else []
                ):
                    try:
                        target = _reference(value, "run")
                        fp, fid, _ = cache.follow_redirects(
                            target["project"], target["id"]
                        )
                        if fp == cache.primary_project:
                            primary_run_ids.append(fid)
                    except (ValueError, TypeError, FileNotFoundError):
                        pass
                for value in (
                    fm.get("groups", []) if isinstance(fm.get("groups"), list) else []
                ):
                    try:
                        target = _reference(value, "group")
                        grp = cache.get_group(target["project"], target["id"])
                        if grp is not None:
                            for rid in grp.get("runs", ()):
                                try:
                                    fp, fid, _ = cache.follow_redirects(
                                        target["project"], rid
                                    )
                                    if fp == cache.primary_project:
                                        primary_run_ids.append(fid)
                                except (ValueError, TypeError, FileNotFoundError):
                                    pass
                    except (ValueError, TypeError, FileNotFoundError):
                        pass

    if cache.primary_project is not None and primary_run_ids:
        cache.preload_primary_extras(primary_run_ids)

    result = []
    for note in visible_notes:
        fm = note["frontmatter"]
        result.append(
            {
                **_card(
                    note,
                    inventory=inv_snap.cards,
                    inventory_by_path=inv_snap.by_path,
                    rcache=cache,
                ),
                "cross_project": fm.get("project") != project,
            }
        )
    # Validate externally edited parent relationships without hiding broken cards.
    for card in result:
        try:
            _parent_check(card["frontmatter"], inv_snap.cards)
        except (ValueError, TypeError) as exc:
            card["issues"].append(str(exc))
    return result


def cards(project):
    """Owned cards plus cards explicitly linking this project's groups/runs.

    Each card includes source_project, cross_project, references (resolved/missing/
    invalid), unique runs, related_cards, related_notes, observed status counts
    and nullable progress.fraction.
    """
    _project(project)
    return _cards_from_snapshot(project, _inventory_snapshot())


def _lineage(project, values, *, project_runs: list[dict[str, Any]] | None = None):
    owned = [c for c in values if c["source_project"] == project]
    ids = {c["id"] for c in owned if isinstance(c["id"], str)}
    edges = [
        {
            "parent": c["frontmatter"].get("parent"),
            "child": c["id"],
            "path": c["path"],
            "status": "resolved"
            if c["frontmatter"].get("parent") in ids
            else "missing",
        }
        for c in owned
        if isinstance(c["frontmatter"].get("parent"), str)
    ]
    linked = {
        r["id"]
        for c in values
        for r in c["runs"]
        if r["address"].startswith(f"vis://{project}/run/")
    }
    all_runs = tracking.runs(project) if project_runs is None else project_runs
    return {
        "nodes": [
            {"id": c["id"], "path": c["path"], "issues": c["issues"]} for c in owned
        ],
        "edges": edges,
        "orphan_runs": [r for r in all_runs if r["id"] not in linked],
    }


def lineage(project):
    """Parent edges (including missing parents/cycle issues) and unlinked local runs."""
    _project(project)
    rcache = _ResolutionCache(primary_project=project)
    values = _cards_from_snapshot(project, _inventory_snapshot(), rcache=rcache)
    return _lineage(project, values, project_runs=rcache.get_primary_runs())


def _project_notes(project: str, inv_snap: _InventorySnapshot):
    matched: dict[str, dict[str, Any]] = {}
    for note in inv_snap.notes_by_owner.get(project, ()):
        matched[note["path"]] = note
    for note in inv_snap.notes_by_owner.get(None, ()):
        matched[note["path"]] = note
    for note in inv_snap.foreign_ref_notes:
        if note["path"] in matched:
            continue
        fm = note["frontmatter"]
        for field, kind in (("groups", "group"), ("runs", "run")):
            values = fm.get(field, [])
            for value in values if isinstance(values, list) else []:
                try:
                    if project in _reference_projects(value, kind):
                        matched[note["path"]] = note
                        break
                except (ValueError, TypeError):
                    pass
            else:
                continue
            break
    for path in sorted(matched):
        yield matched[path]


def search(project, query, limit=100):
    """Case-insensitive literal full-text search, including externally edited files."""
    _project(project)
    if not isinstance(query, str) or not query.strip() or len(query) > 1000:
        raise ValueError("Expected a nonempty search query of at most 1000 characters")
    if type(limit) is not int or not 1 <= limit <= 1000:
        raise ValueError("Invalid search limit")
    result = []
    for note in _project_notes(project, _inventory_snapshot()):
        if query.casefold() in note["text"].casefold():
            lines = [
                i
                for i, line in enumerate(note["text"].splitlines(), 1)
                if query.casefold() in line.casefold()
            ]
            result.append(
                {
                    "path": note["path"],
                    "hash": note["hash"],
                    "frontmatter": copy.deepcopy(note["frontmatter"]),
                    "parse_error": note["parse_error"],
                    "matching_lines": lines,
                }
            )
            if len(result) == limit:
                break
    return result


def _file_tree_from_snapshot(
    project: str, inv_snap: _InventorySnapshot
) -> list[dict[str, Any]]:
    entries: dict[str, dict[str, Any]] = {}
    for note in _project_notes(project, inv_snap):
        parts = note["path"].split("/")
        for depth in range(1, len(parts)):
            name = "/".join(parts[:depth])
            entries[name] = {"path": name, "kind": "directory"}
        entries[note["path"]] = {
            "path": note["path"],
            "kind": "file",
            "hash": note["hash"],
            "parse_error": note["parse_error"],
        }
    return [entries[key] for key in sorted(entries)]


def file_tree(project):
    """Flat tree: sorted directory entries + Markdown files, with note hashes/errors."""
    _project(project)
    return _file_tree_from_snapshot(project, _inventory_snapshot())


def snapshot(project):
    """Poll revision for subscriptions. Content digest, not a transactional DB clock.

    Files/DBs are independently read; a concurrent external edit may be reflected
    in the next poll. revision describes exactly the content returned here.
    """
    _project(project)
    inv_snap = _inventory_snapshot()
    rcache = _ResolutionCache(primary_project=project)
    values = _cards_from_snapshot(project, inv_snap, rcache=rcache)
    result = {
        "project": project,
        "cards": values,
        "lineage": _lineage(project, values, project_runs=rcache.get_primary_runs()),
        "files": _file_tree_from_snapshot(project, inv_snap),
    }
    return {**result, "revision": fast_digest(result)}
