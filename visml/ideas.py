"""Live Markdown Idea projections; no index, watcher, or second source of truth.

Public reads: cards, lineage, search, file_tree, snapshot, resolve_reference.
Public writes: create_card, update_card (note-hash CAS), propose_maintenance
(reviewed notes proposal, never an automatic write). Parent values are card IDs
in the owning project; groups/runs are canonical vis:// addresses. A snapshot's
revision hashes its returned content, including external note edits and run state.
"""

from __future__ import annotations

import contextlib
import fcntl
import math
from collections import Counter
from urllib.parse import quote

import yaml

from visml import address, notes, tracking
from visml.storage import db, digest, project_path, uid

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


def resolve_reference(value, kind=None):
    """Return {address, project, kind, id, status, data/error}; missing != invalid.

    Invalid syntax raises ValueError. Valid but deleted objects return missing.
    """
    target = _reference(value, kind)
    try:
        _project(target["project"])
        if target["kind"] == "run":
            data = tracking.run_detail(target["project"], target["id"])
        else:
            data = next(
                (
                    g
                    for g in tracking.groups(target["project"])
                    if g["id"] == target["id"]
                ),
                None,
            )
            if data is None:
                raise FileNotFoundError("Group not found")
        return {**target, "status": "resolved", "data": data}
    except FileNotFoundError as exc:
        return {**target, "status": "missing", "data": None, "error": str(exc)}


def _inventory():
    # Re-read files on every call; external editors are authoritative too.
    result = []
    for item in notes.list_notes():
        try:
            result.append(notes.read_note(item["path"]))
        except FileNotFoundError:
            continue  # An external editor may have removed a file while listing.
    return result


def _is_card(note):
    fm = note["frontmatter"]
    return "id" in fm and "project" in fm and "title" in fm


def _validate(fm, *, references=True):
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
    for field, kind in (("groups", "group"), ("runs", "run")):
        values = fm.get(field, [])
        if not isinstance(values, list) or len(values) > 1000:
            raise ValueError(f"{field} must be an address list (at most 1000)")
        for value in values:
            _reference(value, kind)
            if references:
                ref = resolve_reference(value, kind)
                if ref["status"] != "resolved":
                    raise FileNotFoundError(ref["error"])


def _parent_check(fm, inventory):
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
            raise ValueError("Parent must be an existing card in the same project")
        seen.add(parent)
        parent = owned[parent].get("parent")


@contextlib.contextmanager
def _graph_lock():
    # Separate from notes.write_lock: serialize graph validation + note CAS writes.
    # External editors cannot participate; reads surface their invalid relationships.
    with (notes.root() / ".vis-ideas.lock").open("a") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(handle, fcntl.LOCK_UN)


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
        "parent": parent,
        "conclusion": None,
        "target_steps": target_steps,
    }
    with _graph_lock():
        _validate(fm)
        _parent_check(fm, _inventory())
        return notes.write_note(
            f"projects/{project}/cards/{fm['id']}.md",
            _render(fm, "\n"),
            None,
        )


def update_card(name, patch, expected_hash=None, *, force=False):
    """Patch editable frontmatter, preserving body/unknown metadata.

    When expected_hash is omitted or force=True, writes directly without CAS gating.
    """
    if not isinstance(patch, dict) or not patch or set(patch) - FIELDS:
        raise ValueError("Expected a nonempty patch of editable card properties")
    with _graph_lock():
        note = notes.read_note(name)
        if not force and expected_hash is not None and note["hash"] != expected_hash:
            raise notes.Conflict("Card changed; reload and merge")
        if note["parse_error"] or not _is_card(note):
            raise ValueError("Not a valid card")
        fm = {**note["frontmatter"], **patch}
        _validate(fm)
        _parent_check(fm, _inventory())
        return notes.write_note(
            name,
            _render(fm, note["body"]),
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


def _card(note):
    fm = note["frontmatter"]
    issues, refs, rows = [], [], {}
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
                ref = resolve_reference(value, kind)
                if ref["status"] == "resolved":
                    if kind == "run":
                        run_refs = [ref]
                    else:
                        run_refs = [
                            resolve_reference(
                                f"vis://{ref['project']}/run/{quote(rid, safe='')}",
                                "run",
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
    target = fm.get("target_steps")
    progress = _progress(
        list(rows.values()), target if type(target) is int and target > 0 else None
    )
    if issues:
        progress["fraction"] = None
    return {
        "path": note["path"],
        "hash": note["hash"],
        "frontmatter": fm,
        "id": fm.get("id"),
        "source_project": fm.get("project"),
        "references": refs,
        "runs": list(rows.values()),
        "progress": progress,
        "issues": issues,
    }


def cards(project):
    """Owned cards plus cards explicitly linking this project's groups/runs.

    Each card includes source_project, cross_project, references (resolved/missing/
    invalid), unique runs, observed status counts and nullable progress.fraction.
    """
    _project(project)
    result = []
    for note in _inventory():
        if not _is_card(note):
            continue
        fm = note["frontmatter"]
        visible = fm.get("project") == project
        for field, kind in (("groups", "group"), ("runs", "run")):
            values = fm.get(field, [])
            for value in values if isinstance(values, list) else []:
                try:
                    visible |= _reference(value, kind)["project"] == project
                except (ValueError, TypeError):
                    pass
        if visible:
            result.append(
                {**_card(note), "cross_project": fm.get("project") != project}
            )
    # Validate externally edited parent relationships without hiding broken cards.
    inventory = _inventory()
    for card in result:
        try:
            _parent_check(card["frontmatter"], inventory)
        except (ValueError, TypeError) as exc:
            card["issues"].append(str(exc))
    return result


def _lineage(project, values):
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
    return {
        "nodes": [
            {"id": c["id"], "path": c["path"], "issues": c["issues"]} for c in owned
        ],
        "edges": edges,
        "orphan_runs": [r for r in tracking.runs(project) if r["id"] not in linked],
    }


def lineage(project):
    """Parent edges (including missing parents/cycle issues) and unlinked local runs."""
    return _lineage(project, cards(project))


def _project_notes(project, inventory):
    for note in inventory:
        fm = note["frontmatter"]
        # Unassigned ordinary notes are workspace-wide, not foreign project notes.
        if fm.get("project") in (None, project):
            yield note
            continue
        for field, kind in (("groups", "group"), ("runs", "run")):
            values = fm.get(field, [])
            for value in values if isinstance(values, list) else []:
                try:
                    if _reference(value, kind)["project"] == project:
                        yield note
                        break
                except (ValueError, TypeError):
                    pass
            else:
                continue
            break


def search(project, query, limit=100):
    """Case-insensitive literal full-text search, including externally edited files."""
    _project(project)
    if not isinstance(query, str) or not query.strip() or len(query) > 1000:
        raise ValueError("Expected a nonempty search query of at most 1000 characters")
    if type(limit) is not int or not 1 <= limit <= 1000:
        raise ValueError("Invalid search limit")
    result = []
    for note in _project_notes(project, _inventory()):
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
                    "frontmatter": note["frontmatter"],
                    "parse_error": note["parse_error"],
                    "matching_lines": lines,
                }
            )
            if len(result) == limit:
                break
    return result


def file_tree(project):
    """Flat tree: sorted directory entries + Markdown files, with note hashes/errors."""
    _project(project)
    entries = {}
    for note in _project_notes(project, _inventory()):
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


def snapshot(project):
    """Poll revision for subscriptions. Content digest, not a transactional DB clock.

    Files/DBs are independently read; a concurrent external edit may be reflected
    in the next poll. revision describes exactly the content returned here.
    """
    values = cards(project)
    result = {
        "project": project,
        "cards": values,
        "lineage": _lineage(project, values),
        "files": file_tree(project),
    }
    return {**result, "revision": digest(result)}


def propose_maintenance(name, text, base_hash):
    """Only a pending, diff-reviewable proposal; source cannot be overridden.

    Existing notes must have exactly one unambiguous agent section; notes.propose
    enforces byte-for-byte preservation outside that section (incl. frontmatter).
    New cards are schema/parent/reference checked; no property edits by agents.
    """
    before = notes.read_note(name) if notes.safe_path(name).exists() else None
    if before:
        for content in (before["text"], text):
            start, end = "<!-- visml:agent:start -->", "<!-- visml:agent:end -->"
            if (
                content.count(start) != 1
                or content.count(end) != 1
                or content.index(start) > content.index(end)
            ):
                raise ValueError("Expected exactly one ordered agent section")
    else:
        fm, _ = notes.parse(text)
        if {"id", "project", "title"}.issubset(fm):
            _validate(fm)
            _parent_check(fm, _inventory())
    return notes.propose(name, text, base_hash, source="agent")


IDEA_AGENT_FIELDS = {"status", "conclusion", "groups", "runs", "parent", "target_steps"}


def _validate_update_proposal(value):
    if value["before_text"] is None:
        raise ValueError("Idea property proposals require an existing card")
    before, body = notes.parse(value["before_text"])
    after, after_body = notes.parse(value["after_text"])
    changed = {
        key for key in before.keys() | after.keys() if before.get(key) != after.get(key)
    }
    if body != after_body or changed - IDEA_AGENT_FIELDS:
        raise ValueError(
            "Idea agent may propose only approved properties, not identity or human text"
        )
    _validate(after)
    _parent_check(after, _inventory())


def propose_update(name, patch, base_hash):
    """Propose reviewed Idea properties; no arbitrary source or whole-text input.

    Allowed: status/conclusion/groups/runs/parent/target_steps. Human title,
    hypothesis, body, unknown metadata and identity stay unchanged. notes.apply
    rechecks schema, references and parent cycles under the graph write lock.
    """
    if not isinstance(patch, dict) or not patch or set(patch) - IDEA_AGENT_FIELDS:
        raise ValueError("Expected a patch of approved Idea agent properties")
    with _graph_lock():
        note = notes.read_note(name)
        if note["hash"] != base_hash:
            raise notes.Conflict("Card changed; reload and merge")
        if note["parse_error"] or not _is_card(note):
            raise ValueError("Not a valid card")
        fm = {**note["frontmatter"], **patch}
        text = _render(fm, note["body"])
        _validate_update_proposal({"before_text": note["text"], "after_text": text})
    # Do not hold the graph lock while acquiring the proposal DB write lock.
    return notes.propose(name, text, base_hash, source="idea-agent")


def proposals(project, status=None):
    """List reviewable note changes visible to a project, newest first, with diff."""
    _project(project)
    if status not in (None, "proposed", "applied", "rejected"):
        raise ValueError("Invalid proposal status")
    with db(notes.workspace()) as conn:
        rows = conn.execute(
            "SELECT id,path,before_text,after_text,operation FROM vis_note_changes"
            + (" WHERE status=?" if status else "")
            + " ORDER BY created_at DESC,id",
            (status,) if status else (),
        ).fetchall()
    result = []
    for row in rows:
        fm, _ = notes.parse(
            row["before_text"] if row["operation"] == "delete" else row["after_text"]
        )
        if list(_project_notes(project, [{"frontmatter": fm}])):
            result.append(notes.change(row["id"]))
    return result


def proposal_status(identity):
    """Return notes.change's persisted status, full before/after text and diff."""
    return notes.change(identity)


def reject_proposal(identity):
    """Reject only a pending change; serialize with notes.apply's status check."""
    with db(notes.workspace()) as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT * FROM vis_note_changes WHERE id=?", (identity,)
        ).fetchone()
        if not row:
            raise FileNotFoundError("Note proposal not found")
        if row["status"] != "proposed":
            raise notes.Conflict("Proposal is not pending")
        if notes._delete_started(row):
            raise notes.Conflict(
                "Deletion may already have happened; retry apply before reverting"
            )
        conn.execute(
            "UPDATE vis_note_changes SET status='rejected' WHERE id=? AND status='proposed'",
            (identity,),
        )
    return notes.change(identity)
