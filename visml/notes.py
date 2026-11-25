"""Plain markdown is authoritative. CAS writes and reviewed agent proposals."""

from __future__ import annotations

import contextlib
import fcntl
import hashlib
import math
import os
import re
import subprocess
import tempfile
import time
from datetime import date, datetime
from pathlib import Path

import yaml

from visml.storage import data_root, db, uid


class Conflict(ValueError):
    pass


def root():
    path = data_root() / "notes"
    path.mkdir(parents=True, exist_ok=True)
    return path.resolve()


def safe_path(name):
    if not name or not name.endswith(".md") or len(name) > 1024 or "\\" in name:
        raise ValueError("Expected a relative .md path")
    path = (root() / name).resolve()
    if (
        not path.is_relative_to(root())
        or Path(name).is_absolute()
        or any(p in (".", "..", ".git") for p in Path(name).parts)
    ):
        raise ValueError("Note path escapes the notes repository")
    return path


def normalize_frontmatter(value, *, depth=0, budget=None, active=None):
    # SafeLoader prevents code execution, not alias cycles or expansion bombs.
    budget = [10000, 2_000_000] if budget is None else budget
    active = set() if active is None else active
    budget[0] -= 1
    if depth > 32 or budget[0] < 0:
        raise ValueError("Frontmatter exceeds nesting/node budget")
    if isinstance(value, (dict, list)):
        if id(value) in active:
            raise ValueError("Cyclic YAML aliases are not supported")
        active.add(id(value))
        try:
            if isinstance(value, dict):
                return {
                    normalize_frontmatter(
                        str(k), depth=depth + 1, budget=budget, active=active
                    ): normalize_frontmatter(
                        v, depth=depth + 1, budget=budget, active=active
                    )
                    for k, v in value.items()
                }
            return [
                normalize_frontmatter(v, depth=depth + 1, budget=budget, active=active)
                for v in value
            ]
        finally:
            active.remove(id(value))
    if isinstance(value, (date, datetime)):
        value = value.isoformat()
    if (
        value is None
        or isinstance(value, (str, bool, int))
        or (isinstance(value, float) and math.isfinite(value))
    ):
        budget[1] -= len(str(value).encode())
        if budget[1] < 0:
            raise ValueError("Expanded frontmatter exceeds byte budget")
        return value
    raise ValueError(
        "Unsupported frontmatter value; use JSON-compatible types or dates"
    )


def parse(text):
    match = re.match(r"^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)", text)
    try:
        fm = yaml.safe_load(match[1]) if match else {}
    except RecursionError:
        raise ValueError("Frontmatter exceeds YAML nesting limit") from None
    if fm is None:
        fm = {}
    if not isinstance(fm, dict):
        raise ValueError("Frontmatter must be a YAML mapping")
    return normalize_frontmatter(fm), text[match.end() :] if match else text


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


def read_note(name):
    path = safe_path(name)
    if not path.is_file():
        raise FileNotFoundError(f"Note not found: {name}")
    if path.stat().st_size > 2_000_000:
        raise ValueError("Note exceeds 2 MB")
    text = path.read_text()
    try:
        fm, body = parse(text)
        error = None
    except (yaml.YAMLError, ValueError) as exc:
        fm, body, error = {}, text, str(exc)
    return {
        "path": name,
        "text": text,
        "hash": sha(text),
        "frontmatter": fm,
        "body": body,
        "parse_error": error,
    }


def list_notes(project=None):
    result = []
    for path in sorted(root().rglob("*.md")):
        if path.is_symlink() or ".git" in path.parts:
            continue
        try:
            note = read_note(path.relative_to(root()).as_posix())
        except (ValueError, FileNotFoundError):
            continue
        fm = note["frontmatter"]
        groups = fm.get("groups") or []
        if isinstance(groups, str):
            groups = [groups]
        elif not isinstance(groups, list):
            groups = []
        if (
            project
            and fm.get("project") not in (None, project)
            and not any(f"vis://{project}/group/" in str(g) for g in groups)
        ):
            continue
        result.append({k: v for k, v in note.items() if k not in ("text", "body")})
    return result


@contextlib.contextmanager
def write_lock():
    with (root() / ".vis-write.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


def git_commit(path):
    def run(*args):
        return subprocess.run(
            ["git", "-C", str(root()), *args],
            capture_output=True,
            text=True,
            timeout=10,
            check=True,
        )

    try:
        if not (root() / ".git").exists():
            run("init", "-q")
        relative = path.relative_to(root()).as_posix()
        run("add", "--", relative)
        run(
            "-c",
            "user.name=Vis-ML",
            "-c",
            "user.email=visml@localhost",
            "commit",
            "-q",
            "-m",
            f"Update {relative}",
            "--",
            relative,
        )
        return {"commit": run("rev-parse", "HEAD").stdout.strip()}
    except subprocess.SubprocessError:
        return {
            "commit": None,
            "git_warning": "File saved; git commit failed or content was unchanged",
        }


def write_note(name, text, expected_hash):
    if len(text.encode()) > 2_000_000:
        raise ValueError("Note exceeds 2 MB")
    parse(
        text
    )  # Invalid existing files are readable, invalid replacements are not accepted.
    path = safe_path(name)
    with write_lock():
        current = read_note(name)["hash"] if path.exists() else None
        if current != expected_hash:
            raise Conflict("Note changed since it was read; reload and merge")
        path.parent.mkdir(parents=True, exist_ok=True)
        # Recheck symlink resolution after directory creation.
        path = safe_path(name)
        fd, tmp = tempfile.mkstemp(prefix=".vis-", dir=path.parent)
        try:
            with os.fdopen(fd, "w") as handle:
                handle.write(text)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp, path)
            dirfd = os.open(path.parent, os.O_DIRECTORY)
            try:
                os.fsync(dirfd)
            finally:
                os.close(dirfd)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)
        result = git_commit(path)
    return {**read_note(name), **result}


def workspace():
    from trackio.sqlite_storage import SQLiteStorage

    SQLiteStorage.init_db("vis-workspace")
    with db("vis-workspace") as conn:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS vis_note_changes(id TEXT PRIMARY KEY,path TEXT NOT NULL,base_hash TEXT,before_text TEXT,after_text TEXT NOT NULL,status TEXT NOT NULL,source TEXT NOT NULL,created_at REAL NOT NULL,applied_hash TEXT)"
        )
    return "vis-workspace"


def propose(name, text, base_hash, source="agent"):
    safe_path(name)
    parse(text)
    if len(text.encode()) > 2_000_000:
        raise ValueError("Note exceeds 2 MB")
    before = read_note(name) if safe_path(name).exists() else None
    if (before["hash"] if before else None) != base_hash:
        raise Conflict("Proposal base is stale")
    # Agent proposals may create new notes or replace only their explicitly marked section.
    if source == "agent" and before:
        pattern = r"<!-- visml:agent:start -->[\s\S]*?<!-- visml:agent:end -->"
        a = re.search(pattern, before["text"])
        b = re.search(pattern, text)
        if (
            not a
            or not b
            or before["text"][: a.start()] != text[: b.start()]
            or before["text"][a.end() :] != text[b.end() :]
        ):
            raise ValueError(
                "Agent may edit only the <!-- visml:agent:start/end --> region, or create a new note"
            )
    identity = uid("change")
    with db(workspace()) as conn:
        conn.execute(
            "INSERT INTO vis_note_changes VALUES(?,?,?,?,?,?,?,?,NULL)",
            (
                identity,
                name,
                base_hash,
                before["text"] if before else None,
                text,
                "proposed",
                source,
                time.time(),
            ),
        )
    return change(identity)


def change(identity):
    with db(workspace()) as conn:
        row = conn.execute(
            "SELECT * FROM vis_note_changes WHERE id=?", (identity,)
        ).fetchone()
    if not row:
        raise FileNotFoundError("Note proposal not found")
    value = dict(row)
    import difflib

    value["diff"] = "".join(
        difflib.unified_diff(
            (row["before_text"] or "").splitlines(True),
            row["after_text"].splitlines(True),
            fromfile="before/" + row["path"],
            tofile="after/" + row["path"],
        )
    )
    return value


def apply(identity):
    value = change(identity)
    if value["status"] != "proposed":
        raise Conflict("Proposal is not pending")
    result = write_note(value["path"], value["after_text"], value["base_hash"])
    with db(workspace()) as conn:
        conn.execute(
            "UPDATE vis_note_changes SET status='applied',applied_hash=? WHERE id=? AND status='proposed'",
            (result["hash"], identity),
        )
    return change(identity)


def revert(identity):
    value = change(identity)
    if value["status"] != "applied":
        raise Conflict("Proposal is not applied")
    if value["before_text"] is None:
        raise Conflict(
            "Undo a newly created note by reviewing/deleting it explicitly; automatic deletion is disabled"
        )
    # Undo is another proposal against exactly the applied version, not git reset.
    return propose(
        value["path"],
        value["before_text"],
        value["applied_hash"],
        source="human-revert",
    )


def create_card(project, title, hypothesis="", groups=None, parent=None):
    identity = uid("idea")
    fm = {
        "id": identity,
        "project": project,
        "title": title,
        "status": "idea",
        "hypothesis": hypothesis,
        "groups": groups or [],
        "parent": parent,
        "conclusion": None,
    }
    text = (
        "---\n"
        + yaml.safe_dump(fm, allow_unicode=True, sort_keys=False)
        + "---\n\n<!-- visml:agent:start -->\n<!-- visml:agent:end -->\n"
    )
    return write_note(f"projects/{project}/cards/{identity}.md", text, None)


def card_status(name, status, expected_hash):
    if status not in ("idea", "doing", "done", "dropped"):
        raise ValueError("Invalid idea status")
    note = read_note(name)
    if note["hash"] != expected_hash:
        raise Conflict("Card changed")
    match = re.match(r"^---\n([\s\S]*?)\n---", note["text"])
    if not match:
        raise ValueError("Card has no frontmatter")
    header = match[1]
    header = (
        re.sub(r"^status:.*$", f"status: {status}", header, flags=re.MULTILINE)
        if re.search(r"^status:", header, re.MULTILINE)
        else header + f"\nstatus: {status}"
    )
    return write_note(
        name, "---\n" + header + "\n---" + note["text"][match.end() :], expected_hash
    )
