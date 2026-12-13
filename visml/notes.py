"""Plain markdown is authoritative. Open direct writes with git versioning."""

from __future__ import annotations

import contextlib
import fcntl
import hashlib
import math
import os
import re
import stat
import subprocess
import tempfile
import time
from datetime import date, datetime
from pathlib import Path

import yaml

from visml.admission import Conflict
from visml.storage import data_root, db, uid

_PROPOSAL_HOOKS: dict[str, tuple] = {}


def register_proposal_hook(source: str, lock_factory, validator) -> None:
    """Register legacy proposal lock & validator hooks for a specific proposal source."""
    _PROPOSAL_HOOKS[source] = (lock_factory, validator)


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


def search_notes(query, project=None, limit=100):
    """Case-insensitive full-text search across notes (all projects when project is None)."""
    if not isinstance(query, str) or not query.strip() or len(query) > 1000:
        raise ValueError("Expected a nonempty search query of at most 1000 characters")
    if type(limit) is not int or not 1 <= limit <= 1000:
        raise ValueError("Invalid search limit")
    needle = query.casefold()
    result = []
    for item in list_notes(project):
        try:
            note = read_note(item["path"])
        except (ValueError, FileNotFoundError):
            continue
        if needle not in note["text"].casefold():
            continue
        matches = [
            {"line": i, "text": line.strip()[:240]}
            for i, line in enumerate(note["text"].splitlines(), 1)
            if needle in line.casefold()
        ][:8]
        result.append(
            {
                "path": note["path"],
                "hash": note["hash"],
                "frontmatter": note["frontmatter"],
                "parse_error": note["parse_error"],
                "matching_lines": matches,
            }
        )
        if len(result) == limit:
            break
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


def write_note(name, text, expected_hash=None, *, force=False):
    if len(text.encode()) > 2_000_000:
        raise ValueError("Note exceeds 2 MB")
    parse(
        text
    )  # Invalid existing files are readable, invalid replacements are not accepted.
    path = safe_path(name)
    with write_lock():
        _no_symlinks(name)
        if not force:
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


def delete_note(name):
    """Directly delete a note and record the removal in the notes git repository."""
    path = safe_path(name)
    with write_lock():
        _no_symlinks(name)
        if not path.is_file():
            raise FileNotFoundError(f"Note not found: {name}")
        relative = path.relative_to(root()).as_posix()
        path.unlink()
        try:
            if (root() / ".git").exists():
                subprocess.run(
                    [
                        "git",
                        "-C",
                        str(root()),
                        "rm",
                        "-q",
                        "--ignore-unmatch",
                        "--",
                        relative,
                    ],
                    capture_output=True,
                    text=True,
                    timeout=10,
                    check=False,
                )
                subprocess.run(
                    [
                        "git",
                        "-C",
                        str(root()),
                        "-c",
                        "user.name=Vis-ML",
                        "-c",
                        "user.email=visml@localhost",
                        "commit",
                        "-q",
                        "-m",
                        f"Delete {relative}",
                        "--",
                        relative,
                    ],
                    capture_output=True,
                    text=True,
                    timeout=10,
                    check=False,
                )
        except subprocess.SubprocessError:
            pass
    return {"path": name, "deleted": True}


def rename_note(old_name, new_name):
    """Atomically rename/move a note inside the notes repository with git commit."""
    old_path = safe_path(old_name)
    new_path = safe_path(new_name)
    if old_path == new_path:
        return read_note(old_name)
    with write_lock():
        _no_symlinks(old_name)
        _no_symlinks(new_name)
        if not old_path.is_file():
            raise FileNotFoundError(f"Note not found: {old_name}")
        if new_path.exists():
            raise Conflict(f"Note already exists: {new_name}")
        new_path.parent.mkdir(parents=True, exist_ok=True)
        new_path = safe_path(new_name)
        old_rel = old_path.relative_to(root()).as_posix()
        new_rel = new_path.relative_to(root()).as_posix()
        os.replace(old_path, new_path)
        commit_info: dict[str, object] = {}
        try:
            if not (root() / ".git").exists():
                subprocess.run(
                    ["git", "-C", str(root()), "init", "-q"],
                    capture_output=True,
                    text=True,
                    timeout=10,
                    check=True,
                )
            subprocess.run(
                ["git", "-C", str(root()), "add", "-A", "--", old_rel, new_rel],
                capture_output=True,
                text=True,
                timeout=10,
                check=True,
            )
            subprocess.run(
                [
                    "git",
                    "-C",
                    str(root()),
                    "-c",
                    "user.name=Vis-ML",
                    "-c",
                    "user.email=visml@localhost",
                    "commit",
                    "-q",
                    "-m",
                    f"Rename {old_rel} to {new_rel}",
                    "--",
                    old_rel,
                    new_rel,
                ],
                capture_output=True,
                text=True,
                timeout=10,
                check=True,
            )
            head = subprocess.run(
                ["git", "-C", str(root()), "rev-parse", "HEAD"],
                capture_output=True,
                text=True,
                timeout=10,
                check=True,
            ).stdout.strip()
            commit_info = {"commit": head}
        except subprocess.SubprocessError:
            commit_info = {
                "commit": None,
                "git_warning": "File renamed; git commit failed",
            }
    return {**read_note(new_name), **commit_info}


def _no_symlinks(name):
    safe_path(name)
    path = root()
    for part in Path(name).parts:
        path /= part
        if path.is_symlink():
            raise ValueError("Symlink note paths cannot be modified")


def _propose_delete(name, base_hash):
    """Internal human-revert operation; never expose as an agent/HTTP mutation."""
    with write_lock():
        _no_symlinks(name)
        before = read_note(name)
        if base_hash is None or before["hash"] != base_hash:
            raise Conflict("Note changed since the applied version")
    identity = uid("change")
    with db(workspace()) as conn:
        conn.execute(
            "INSERT INTO vis_note_changes(id,path,base_hash,before_text,after_text,status,source,created_at,operation) VALUES(?,?,?,?,?,'proposed','human-revert',?,'delete')",
            (identity, name, base_hash, before["text"], "", time.time()),
        )
    return change(identity)


def _delete_started(value):
    # A durable receipt means the file operation may already have happened.
    # Reject must not label that operation rejected; retry apply to finalize it.
    return value["operation"] == "delete" and os.path.lexists(
        root() / ".vis-deleted" / value["id"]
    )


def _delete_note(value):
    """CAS move into a private receipt, retained for crash recovery and audit.

    No symlink components are followed. Absence alone is never proof of success:
    only this proposal's archived exact before-image allows a retry to finalize.
    External editors do not share our lock; a detected rename/hash race restores
    the moved entry without overwriting a newly created file, or retains it in
    the receipt for explicit recovery if the original name has been reused.
    """
    if (
        value["source"] != "human-revert"
        or value["before_text"] is None
        or value["base_hash"] != sha(value["before_text"])
        or value["after_text"] != ""
        or not re.fullmatch(r"change-[0-9a-f]{32}", value["id"])
    ):
        raise ValueError("Invalid human deletion proposal")

    def open_dir(stack, name, parent=None):
        fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        stack.callback(os.close, fd)
        return fd

    def image_hash(name, directory):
        fd = os.open(
            name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory
        )
        with os.fdopen(fd) as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > 2_000_000:
                raise ValueError("Deletion requires a regular note of at most 2 MB")
            result = sha(handle.read())
            os.fsync(handle.fileno())
            return result, info

    with write_lock(), contextlib.ExitStack() as stack:
        _no_symlinks(value["path"])
        base = open_dir(stack, root())
        try:
            os.mkdir(".vis-deleted", mode=0o700, dir_fd=base)
        except FileExistsError:
            pass
        archive = open_dir(stack, ".vis-deleted", base)
        parent = base
        parts = Path(value["path"]).parts
        for part in parts[:-1]:
            parent = open_dir(stack, part, parent)
        filename, receipt = parts[-1], value["id"]
        try:
            archived_hash, _ = image_hash(receipt, archive)
        except FileNotFoundError:
            archived_hash = None
        if archived_hash is not None:
            if archived_hash != value["base_hash"]:
                raise Conflict(
                    "Deletion receipt differs; recover archived content explicitly"
                )
            try:
                os.stat(filename, dir_fd=parent, follow_symlinks=False)
            except FileNotFoundError:
                os.fsync(archive)
                os.fsync(parent)
                os.fsync(base)
                return
            raise Conflict("Note was recreated after deletion; refusing to remove it")
        try:
            current_hash, info = image_hash(filename, parent)
        except FileNotFoundError:
            raise Conflict("Note is missing without a deletion receipt") from None
        current = os.stat(filename, dir_fd=parent, follow_symlinks=False)
        if current_hash != value["base_hash"] or (current.st_dev, current.st_ino) != (
            info.st_dev,
            info.st_ino,
        ):
            raise Conflict("Note changed since the applied version")
        os.rename(filename, receipt, src_dir_fd=parent, dst_dir_fd=archive)
        try:
            archived_hash, _ = image_hash(receipt, archive)
            if archived_hash != value["base_hash"]:
                raise Conflict("Note changed during deletion")
        except (ValueError, OSError, Conflict):
            # link is exclusive: never clobber an external editor's replacement.
            try:
                os.link(
                    receipt,
                    filename,
                    src_dir_fd=archive,
                    dst_dir_fd=parent,
                    follow_symlinks=False,
                )
                os.unlink(receipt, dir_fd=archive)
            except FileExistsError:
                pass  # Retain the unexpected image for manual recovery.
            os.fsync(archive)
            os.fsync(parent)
            raise
        os.fsync(archive)
        os.fsync(parent)
        os.fsync(base)
        git_commit(root() / value["path"])


def workspace():
    from trackio.sqlite_storage import SQLiteStorage

    SQLiteStorage.init_db("vis-workspace")
    with db("vis-workspace") as conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            "CREATE TABLE IF NOT EXISTS vis_note_changes(id TEXT PRIMARY KEY,path TEXT NOT NULL,base_hash TEXT,before_text TEXT,after_text TEXT NOT NULL,status TEXT NOT NULL,source TEXT NOT NULL,created_at REAL NOT NULL,applied_hash TEXT,operation TEXT NOT NULL DEFAULT 'write')"
        )
        if "operation" not in {
            r["name"] for r in conn.execute("PRAGMA table_info(vis_note_changes)")
        }:
            conn.execute(
                "ALTER TABLE vis_note_changes ADD COLUMN operation TEXT NOT NULL DEFAULT 'write'"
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
            "INSERT INTO vis_note_changes(id,path,base_hash,before_text,after_text,status,source,created_at,applied_hash,operation) VALUES(?,?,?,?,?,?,?,?,NULL,'write')",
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
    source = change(identity)["source"]
    hook = _PROPOSAL_HOOKS.get(source)
    if hook is not None:
        lock_factory, _ = hook
        # Match domain lock order (e.g. Idea graph lock -> proposal DB -> note file).
        with lock_factory():
            return _apply(identity)
    return _apply(identity)


def _apply(identity):
    # Serialize status checks with apply/reject, not just the Markdown CAS write.
    # Files and SQLite cannot commit atomically: a retry can finalize an exact
    # after-image left by an interrupted apply, but never overwrites a later edit.
    with db(workspace()) as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT * FROM vis_note_changes WHERE id=?", (identity,)
        ).fetchone()
        if not row:
            raise FileNotFoundError("Note proposal not found")
        if row["status"] != "proposed":
            raise Conflict("Proposal is not pending")
        hook = _PROPOSAL_HOOKS.get(row["source"])
        if hook is not None:
            _, validator = hook
            validator(row)
        if row["operation"] == "delete":
            _delete_note(row)
            applied_hash = None  # Absence, not the hash of an empty Markdown file.
        elif row["operation"] == "write":
            _no_symlinks(row["path"])
            after_hash = sha(row["after_text"])
            try:
                result = write_note(row["path"], row["after_text"], row["base_hash"])
                if result["hash"] != after_hash:
                    raise Conflict("Note changed before apply could record its result")
                applied_hash = after_hash
            except Conflict:
                current = (
                    read_note(row["path"]) if safe_path(row["path"]).exists() else None
                )
                if current is None or current["hash"] != after_hash:
                    raise
                applied_hash = after_hash
        else:
            raise ValueError("Unsupported note proposal operation")
        conn.execute(
            "UPDATE vis_note_changes SET status='applied',applied_hash=? WHERE id=? AND status='proposed'",
            (applied_hash, identity),
        )
    return change(identity)


def revert(identity):
    value = change(identity)
    if value["status"] != "applied":
        raise Conflict("Proposal is not applied")
    if value["operation"] == "delete":
        # Restoring is another reviewed create, CAS against absence.
        _no_symlinks(value["path"])
        return propose(value["path"], value["before_text"], None, source="human-revert")
    if value["before_text"] is None:
        if value["applied_hash"] != sha(value["after_text"]):
            raise Conflict("Applied version differs from the reviewed creation")
        return _propose_delete(value["path"], value["applied_hash"])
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
    text = "---\n" + yaml.safe_dump(fm, allow_unicode=True, sort_keys=False) + "---\n\n"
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
