"""Plain markdown is authoritative. Open direct writes with git versioning."""

from __future__ import annotations

import contextlib
import copy
import fcntl
import hashlib
import math
import os
import re
import stat
import subprocess
import tempfile
import threading
from collections import OrderedDict
from datetime import date, datetime
from pathlib import Path, PurePosixPath
from typing import Any
from urllib.parse import quote, unquote

import yaml

from visml.admission import Conflict
from visml.storage import data_root, uid

_NOTE_CACHE_LOCK = threading.Lock()
_NOTE_CACHE_MAX = 4096
# Key: (resolved_notes_root, rel_posix_path)
# Value: (stat_sig, parsed_record)
_NOTE_CACHE: OrderedDict[
    tuple[str, str],
    tuple[tuple[int, int, int, int, int], dict[str, Any]],
] = OrderedDict()


def _stat_key(st: os.stat_result) -> tuple[int, int, int, int, int]:
    return (st.st_dev, st.st_ino, st.st_mtime_ns, st.st_ctime_ns, st.st_size)


def _clone_note(record: dict[str, Any]) -> dict[str, Any]:
    return {
        "path": record["path"],
        "text": record["text"],
        "hash": record["hash"],
        "frontmatter": copy.deepcopy(record["frontmatter"]),
        "body": record["body"],
        "parse_error": record["parse_error"],
    }


def _evict_note_cache(notes_root: Path, *names: str) -> None:
    root_str = str(notes_root)
    with _NOTE_CACHE_LOCK:
        for name in names:
            _NOTE_CACHE.pop((root_str, name), None)


def tree_signature() -> tuple[str, tuple[tuple[str, int, int, int, int, int], ...]]:
    """Return a stat-only signature of all regular `.md` files under `<data_root>/notes`.

    Never creates directories or opens note contents. Skips `.git` and symlinks.
    """
    base = (data_root() / "notes").resolve()
    base_str = str(base)
    if not base.is_dir():
        return (base_str, ())
    entries: list[tuple[str, int, int, int, int, int]] = []
    stack: list[tuple[str, str]] = [(base_str, "")]
    while stack:
        cur_dir, prefix = stack.pop()
        try:
            with os.scandir(cur_dir) as it:
                for entry in it:
                    name = entry.name
                    if name == ".git":
                        continue
                    try:
                        if entry.is_symlink():
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            stack.append((entry.path, f"{prefix}{name}/"))
                            continue
                        if not name.endswith(".md") or not entry.is_file(
                            follow_symlinks=False
                        ):
                            continue
                        st = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    entries.append(
                        (
                            f"{prefix}{name}",
                            st.st_dev,
                            st.st_ino,
                            st.st_mtime_ns,
                            st.st_ctime_ns,
                            st.st_size,
                        )
                    )
        except OSError:
            continue
    entries.sort(key=lambda item: item[0])
    return (base_str, tuple(entries))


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


def path_project(name: str) -> str | None:
    """Derive owning project from canonical ``projects/<project>/...`` note paths."""
    parts = name.split("/") if isinstance(name, str) else []
    if len(parts) >= 3 and parts[0] == "projects" and parts[1]:
        return parts[1]
    return None


def note_project(name: str, fm: dict[str, Any] | None = None) -> str | None:
    """Return owning project from frontmatter ``project`` or ``projects/<project>/...`` path."""
    if isinstance(fm, dict):
        proj = fm.get("project")
        if isinstance(proj, str) and proj:
            return proj
        if proj is not None:
            return None
    return path_project(name)


def note_owner_key(
    name: str, fm: dict[str, Any] | None = None
) -> tuple[bool, str | None]:
    """Return ``(is_valid_owner, owner_project_or_None)``.

    Non-string YAML scalars (e.g. ``project: 2026``) return ``(False, None)`` so
    they are never bucketed as global shared notes.
    """
    if isinstance(fm, dict) and "project" in fm and fm["project"] is not None:
        proj = fm["project"]
        if isinstance(proj, str) and proj:
            return (True, proj)
        return (False, None)
    return (True, path_project(name))


def parse(text):
    match = re.match(r"^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)", text)
    try:
        fm = yaml.safe_load(match[1]) if match else {}
    except RecursionError:
        raise ValueError("Frontmatter exceeds YAML nesting limit") from None
    except yaml.YAMLError as exc:
        raise ValueError(f"Invalid YAML frontmatter: {exc}") from None
    if fm is None:
        fm = {}
    if not isinstance(fm, dict):
        raise ValueError("Frontmatter must be a YAML mapping")
    return normalize_frontmatter(fm), text[match.end() :] if match else text


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


def _read_note_cached(
    name: str,
    *,
    notes_root: Path | None = None,
    known_stat: tuple[int, int, int, int, int] | None = None,
) -> dict[str, Any]:
    base = root() if notes_root is None else notes_root
    cache_key = (str(base), name)
    if known_stat is not None:
        with _NOTE_CACHE_LOCK:
            hit = _NOTE_CACHE.get(cache_key)
            if hit is not None:
                _NOTE_CACHE.move_to_end(cache_key)
        if hit is not None and hit[0] == known_stat:
            return _clone_note(hit[1])
    return read_note(name)


def read_note(name):
    base = root()
    path = safe_path(name)
    try:
        st = path.stat()
    except OSError:
        _evict_note_cache(base, name)
        raise FileNotFoundError(f"Note not found: {name}") from None
    if not stat.S_ISREG(st.st_mode):
        _evict_note_cache(base, name)
        raise FileNotFoundError(f"Note not found: {name}")
    if st.st_size > 2_000_000:
        raise ValueError("Note exceeds 2 MB")
    sig = _stat_key(st)
    cache_key = (str(base), name)
    with _NOTE_CACHE_LOCK:
        hit = _NOTE_CACHE.get(cache_key)
        if hit is not None:
            _NOTE_CACHE.move_to_end(cache_key)
    if hit is not None and hit[0] == sig:
        return _clone_note(hit[1])
    with path.open("r", encoding="utf-8", newline="") as handle:
        text = handle.read()
    try:
        fm, body = parse(text)
        error = None
    except (yaml.YAMLError, ValueError) as exc:
        fm, body, error = {}, text, str(exc)
    record = {
        "path": name,
        "text": text,
        "hash": sha(text),
        "frontmatter": fm,
        "body": body,
        "parse_error": error,
    }
    try:
        after_sig = _stat_key(path.stat())
    except OSError:
        after_sig = None
    if after_sig == sig:
        with _NOTE_CACHE_LOCK:
            _NOTE_CACHE[cache_key] = (sig, record)
            _NOTE_CACHE.move_to_end(cache_key)
            while len(_NOTE_CACHE) > _NOTE_CACHE_MAX:
                _NOTE_CACHE.popitem(last=False)
    return _clone_note(record)


def list_notes(project=None):
    base_str, entries = tree_signature()
    if not entries:
        return []
    base = Path(base_str)
    result = []
    for rel, dev, ino, mtime_ns, ctime_ns, size in entries:
        try:
            note = _read_note_cached(
                rel,
                notes_root=base,
                known_stat=(dev, ino, mtime_ns, ctime_ns, size),
            )
        except (ValueError, FileNotFoundError):
            continue
        fm = note["frontmatter"]
        groups = fm.get("groups") or []
        if isinstance(groups, str):
            groups = [groups]
        elif not isinstance(groups, list):
            groups = []
        valid_owner, owner = note_owner_key(rel, fm)
        if (
            project
            and (not valid_owner or owner not in (None, project))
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
def graph_lock():
    """Serialize cross-file graph validation/rewrites with note CAS writes.

    Always acquire ``graph_lock`` before ``write_lock`` to prevent deadlocks.
    """
    with (root() / ".vis-ideas.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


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
            with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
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
        _evict_note_cache(root(), name, path.relative_to(root()).as_posix())
        result = git_commit(path)
        # Acknowledge exactly this revision before the next writer enters.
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
        _evict_note_cache(root(), name, relative)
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


def _rewrite_frontmatter_note_ref(
    value: Any, old_rel: str, new_rel: str, *, kind: str
) -> Any:
    if not isinstance(value, str):
        return value
    if value == old_rel:
        return new_rel
    prefix = "vis://"
    marker = f"/{kind}/"
    if value.startswith(prefix) and marker in value:
        rest = value[len(prefix) :]
        proj, _, encoded = rest.partition(marker)
        if proj and encoded and "@" not in encoded:
            decoded = unquote(encoded)
            if decoded == old_rel:
                new_proj = path_project(new_rel) or proj
                return f"vis://{new_proj}/{kind}/{quote(new_rel, safe='/')}"
    return value


def _rewrite_card_links_on_rename(old_rel: str, new_rel: str) -> list[str]:
    """Update frontmatter ``related_notes``/``related_cards`` pointing to ``old_rel``."""
    base_str, entries = tree_signature()
    if not entries:
        return []
    base = Path(base_str)
    updated: list[str] = []
    for rel, dev, ino, mtime_ns, ctime_ns, size in entries:
        if rel == new_rel:
            continue
        try:
            note = _read_note_cached(
                rel,
                notes_root=base,
                known_stat=(dev, ino, mtime_ns, ctime_ns, size),
            )
        except (ValueError, FileNotFoundError):
            continue
        if note["parse_error"]:
            continue
        fm = note["frontmatter"]
        if not isinstance(fm, dict):
            continue
        changed = False
        for field, kind in (("related_notes", "note"), ("related_cards", "idea")):
            raw_list = fm.get(field)
            if not isinstance(raw_list, list):
                continue
            rewritten = [
                _rewrite_frontmatter_note_ref(item, old_rel, new_rel, kind=kind)
                for item in raw_list
            ]
            if rewritten != raw_list:
                fm[field] = rewritten
                changed = True
        if not changed:
            continue
        eol = "\r\n" if "\r\n" in note["text"] else "\n"
        dumped = yaml.safe_dump(fm, allow_unicode=True, sort_keys=False)
        if eol == "\r\n":
            dumped = dumped.replace("\n", "\r\n")
        new_text = f"---{eol}{dumped}---{eol}{note['body']}"
        note_file = safe_path(rel)
        _no_symlinks(rel)
        tmp_fd, tmp = tempfile.mkstemp(prefix=".vis-", dir=note_file.parent)
        try:
            with os.fdopen(tmp_fd, "w", encoding="utf-8", newline="") as handle:
                handle.write(new_text)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp, note_file)
            dirfd = os.open(note_file.parent, os.O_DIRECTORY)
            try:
                os.fsync(dirfd)
            finally:
                os.close(dirfd)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)
        _evict_note_cache(root(), rel, note_file.relative_to(root()).as_posix())
        updated.append(rel)
    return updated


def rename_note(old_name, new_name, *, update_references: bool = True):
    """Atomically rename/move a note inside the notes repository with git commit."""
    old_path = safe_path(old_name)
    new_path = safe_path(new_name)
    if old_path == new_path:
        return read_note(old_name)
    updated_cards: list[str] = []
    with graph_lock(), write_lock():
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
        _evict_note_cache(root(), old_name, new_name, old_rel, new_rel)
        if update_references:
            updated_cards = _rewrite_card_links_on_rename(old_rel, new_rel)
        commit_paths = [old_rel, new_rel, *updated_cards]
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
                ["git", "-C", str(root()), "add", "-A", "--", *commit_paths],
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
                    *commit_paths,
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
    return {**read_note(new_name), **commit_info, "updated_cards": updated_cards}


def _no_symlinks(name):
    safe_path(name)
    path = root()
    for part in Path(name).parts:
        path /= part
        if path.is_symlink():
            raise ValueError("Symlink note paths cannot be modified")


MAX_NOTE_ASSET_BYTES = 10 * 1024 * 1024
_ALLOWED_ASSET_EXTS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif"})


def sniff_image_format(data: bytes) -> tuple[str, str]:
    """Verify raster image magic bytes and return ``(ext, mime)``; fail closed on SVG/HTML/unknown."""
    if len(data) < 12:
        raise ValueError("Unsupported image format; expected PNG, JPEG, WebP, or GIF")
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return (".png", "image/png")
    if data.startswith(b"\xff\xd8\xff"):
        return (".jpg", "image/jpeg")
    if data.startswith((b"GIF87a", b"GIF89a")):
        return (".gif", "image/gif")
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return (".webp", "image/webp")
    raise ValueError("Unsupported image format; expected PNG, JPEG, WebP, or GIF")


def safe_asset_path(name: str) -> Path:
    """Validate a relative raster image asset path inside ``<data_root>/notes``."""
    if not name or len(name) > 1024 or "\\" in name:
        raise ValueError("Expected a relative image asset path")
    suffix = Path(name).suffix.lower()
    if suffix not in _ALLOWED_ASSET_EXTS:
        raise ValueError("Unsupported image asset extension")
    if Path(name).is_absolute() or any(
        part in (".", "..", ".git") for part in Path(name).parts
    ):
        raise ValueError("Note asset path escapes the notes repository")
    path = (root() / name).resolve()
    if not path.is_relative_to(root()):
        raise ValueError("Note asset path escapes the notes repository")
    return path


def _no_asset_symlinks(name: str) -> None:
    safe_asset_path(name)
    base = root()
    cur = base
    for part in Path(name).parts:
        cur /= part
        if cur.is_symlink():
            raise ValueError("Symlink note asset paths are not allowed")


def save_note_asset(
    data: bytes,
    *,
    note_path: str | None = None,
    filename: str | None = None,
) -> dict[str, Any]:
    """Persist a verified raster image beside ``note_path`` (under ``assets/``) without bloating git."""
    _ = filename
    if not data:
        raise ValueError("Empty image upload")
    if len(data) > MAX_NOTE_ASSET_BYTES:
        raise ValueError(
            f"Image exceeds {MAX_NOTE_ASSET_BYTES // (1024 * 1024)} MB limit"
        )
    ext, mime = sniff_image_format(data)
    digest = hashlib.sha256(data).hexdigest()

    if note_path:
        safe_path(note_path)
        parent_rel = Path(note_path).parent
        asset_dir_rel = (
            parent_rel / "assets"
            if str(parent_rel) not in ("", ".")
            else Path("assets")
        )
    else:
        asset_dir_rel = Path("assets")

    stem = digest[:16]
    rel = (asset_dir_rel / f"{stem}{ext}").as_posix()
    with write_lock():
        _no_asset_symlinks(rel)
        target = safe_asset_path(rel)
        if target.exists():
            if target.is_symlink() or not target.is_file():
                raise ValueError("Invalid existing note asset target")
            existing = target.read_bytes()
            if existing != data:
                # Guard against theoretical 64-bit prefix collision with full digest name.
                stem = digest
                rel = (asset_dir_rel / f"{stem}{ext}").as_posix()
                _no_asset_symlinks(rel)
                target = safe_asset_path(rel)
        if not target.exists():
            target.parent.mkdir(parents=True, exist_ok=True)
            _no_asset_symlinks(rel)
            target = safe_asset_path(rel)
            fd, tmp = tempfile.mkstemp(prefix=".vis-asset-", dir=target.parent)
            try:
                with os.fdopen(fd, "wb") as handle:
                    handle.write(data)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(tmp, target)
                dirfd = os.open(target.parent, os.O_DIRECTORY)
                try:
                    os.fsync(dirfd)
                finally:
                    os.close(dirfd)
            finally:
                if os.path.exists(tmp):
                    os.unlink(tmp)
    return {
        "path": rel,
        "relative_path": f"assets/{stem}{ext}",
        "sha256": digest,
        "mime": mime,
        "size_bytes": len(data),
    }


def open_note_asset(name: str) -> tuple[int, int, str, int]:
    """Safely open a verified raster image anywhere inside ``<data_root>/notes`` (no symlinks)."""
    path = safe_asset_path(name)
    _no_asset_symlinks(name)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(str(path), flags)
    except FileNotFoundError as exc:
        raise FileNotFoundError(f"Note asset not found: {name}") from exc
    except OSError as exc:
        raise ValueError(f"Cannot open note asset: {name}") from exc
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError("Note asset must be a regular file")
        if st.st_size <= 0 or st.st_size > MAX_NOTE_ASSET_BYTES:
            raise ValueError("Note asset size out of bounds")
        header = os.pread(fd, 16, 0)
        _ext, mime = sniff_image_format(header)
        return fd, int(st.st_size), mime, int(st.st_mtime_ns)
    except Exception:
        os.close(fd)
        raise


_MD_IMG_RE = re.compile(
    r'(!\[[^\]]*\]\(\s*)(?:<([^>\n]+)>|([^\s()]+(?:\([^\s()]*\)[^\s()]*)*))(\s+(?:"[^"]*"|\'[^\']*\'))?\s*\)'
)
_HTML_IMG_RE = re.compile(r'<img\b[^>]*\bsrc=["\']([^"\']+)["\']', re.IGNORECASE)
_CLEANABLE_ASSET_DIRS = frozenset({"assets", "figures", "images"})


def _asset_project(rel_posix: str) -> str | None:
    parts = PurePosixPath(rel_posix).parts
    if len(parts) >= 3 and parts[0] == "projects":
        return parts[1]
    return None


def _resolve_rel_asset_ref(note_rel: str, raw_href: str) -> str | None:
    href = raw_href.strip()
    if (
        not href
        or "\\" in href
        or href.startswith("/")
        or re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", href)
    ):
        return None
    clean = re.split(r"[?#]", href, maxsplit=1)[0]
    if not clean or PurePosixPath(clean).suffix.lower() not in _ALLOWED_ASSET_EXTS:
        return None
    base_parts = list(PurePosixPath(note_rel).parent.parts)
    if base_parts == ["."]:
        base_parts = []
    resolved = list(base_parts)
    for raw_seg in clean.split("/"):
        if not raw_seg or raw_seg == ".":
            continue
        seg = unquote(raw_seg)
        if seg == "..":
            if not resolved:
                return None
            resolved.pop()
            continue
        if seg == ".git" or "/" in seg or "\\" in seg:
            return None
        resolved.append(seg)
    return "/".join(resolved) if resolved else None


def _extract_markdown_image_refs(note_rel: str, text: str) -> set[str]:
    refs: set[str] = set()
    for match in _MD_IMG_RE.finditer(text):
        href = match.group(2) or match.group(3) or ""
        target = _resolve_rel_asset_ref(note_rel, href)
        if target:
            refs.add(target)
    for match in _HTML_IMG_RE.finditer(text):
        target = _resolve_rel_asset_ref(note_rel, match.group(1))
        if target:
            refs.add(target)
    return refs


def _build_asset_ref_index() -> dict[str, list[str]]:
    refs_by_asset: dict[str, set[str]] = {}
    for item in list_notes():
        note_path = item["path"]
        try:
            text = read_note(note_path)["text"]
        except (FileNotFoundError, ValueError, OSError):
            continue
        for asset_rel in _extract_markdown_image_refs(note_path, text):
            refs_by_asset.setdefault(asset_rel, set()).add(note_path)
    return {k: sorted(v) for k, v in refs_by_asset.items()}


def _compute_relative_href(note_rel: str, target_rel: str, old_href: str) -> str:
    note_dir = PurePosixPath(note_rel).parent
    rel = os.path.relpath(
        target_rel, "." if str(note_dir) in ("", ".") else str(note_dir)
    ).replace("\\", "/")
    if old_href.startswith("./") and not rel.startswith(("./", "../")):
        rel = f"./{rel}"
    return rel


def _rewrite_note_asset_refs(
    note_rel: str, text: str, old_rel: str, new_rel: str
) -> str:
    def _replace_md(match: re.Match[str]) -> str:
        alt_prefix = match.group(1)
        bracketed = match.group(2)
        plain = match.group(3)
        href = bracketed or plain or ""
        if _resolve_rel_asset_ref(note_rel, href) != old_rel:
            return match.group(0)
        suffix_match = re.search(r"([?#].*)$", href)
        suffix = suffix_match.group(1) if suffix_match else ""
        base_href = href[: -len(suffix)] if suffix else href
        updated_href = _compute_relative_href(note_rel, new_rel, base_href) + suffix
        title_part = match.group(4) or ""
        if bracketed is not None or re.search(r"[\s()<>]", updated_href):
            return f"{alt_prefix}<{updated_href}>{title_part})"
        return f"{alt_prefix}{updated_href}{title_part})"

    def _replace_html(match: re.Match[str]) -> str:
        href = match.group(1)
        if _resolve_rel_asset_ref(note_rel, href) != old_rel:
            return match.group(0)
        suffix_match = re.search(r"([?#].*)$", href)
        suffix = suffix_match.group(1) if suffix_match else ""
        base_href = href[: -len(suffix)] if suffix else href
        updated_href = _compute_relative_href(note_rel, new_rel, base_href) + suffix
        full = match.group(0)
        start, end = match.span(1)
        mstart = match.start()
        return full[: start - mstart] + updated_href + full[end - mstart :]

    updated = _MD_IMG_RE.sub(_replace_md, text)
    return _HTML_IMG_RE.sub(_replace_html, updated)


def _prune_empty_asset_dir(dir_path: Path) -> None:
    base = root()
    if (
        dir_path == base
        or not dir_path.is_relative_to(base)
        or dir_path.is_symlink()
        or dir_path.name not in _CLEANABLE_ASSET_DIRS
    ):
        return
    try:
        dir_path.rmdir()
    except OSError:
        pass


def list_note_assets(project: str | None = None) -> list[dict[str, Any]]:
    """List verified raster image assets under ``<data_root>/notes`` with note backlinks."""
    base = (data_root() / "notes").resolve()
    if not base.is_dir():
        return []
    refs_by_asset = _build_asset_ref_index()
    results: list[dict[str, Any]] = []
    stack: list[tuple[str, str]] = [(str(base), "")]
    while stack:
        cur_dir, prefix = stack.pop()
        try:
            with os.scandir(cur_dir) as it:
                for entry in it:
                    name = entry.name
                    if name == ".git" or name.startswith("."):
                        continue
                    try:
                        if entry.is_symlink():
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            stack.append((entry.path, f"{prefix}{name}/"))
                            continue
                        if not entry.is_file(follow_symlinks=False):
                            continue
                        if Path(name).suffix.lower() not in _ALLOWED_ASSET_EXTS:
                            continue
                        st = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if st.st_size <= 0 or st.st_size > MAX_NOTE_ASSET_BYTES:
                        continue
                    rel_posix = f"{prefix}{name}"
                    owner = _asset_project(rel_posix)
                    if project is not None and owner != project:
                        continue
                    try:
                        fd = os.open(
                            entry.path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
                        )
                        try:
                            header = os.pread(fd, 16, 0)
                            _ext, mime = sniff_image_format(header)
                        finally:
                            os.close(fd)
                    except (OSError, ValueError):
                        continue
                    results.append(
                        {
                            "path": rel_posix,
                            "project": owner,
                            "name": name,
                            "mime": mime,
                            "size_bytes": int(st.st_size),
                            "mtime": float(st.st_mtime),
                            "referenced_by": refs_by_asset.get(rel_posix, []),
                        }
                    )
        except OSError:
            continue
    results.sort(key=lambda item: item["path"])
    return results


def rename_note_asset(
    old_name: str, new_name: str, *, update_references: bool = True
) -> dict[str, Any]:
    """Atomically rename/move a raster image asset and optionally rewrite Markdown links."""
    base = root()
    old_path = safe_asset_path(old_name)
    # Validate containment via safe_asset_path while preserving requested leaf casing
    # (on case-insensitive filesystems like macOS APFS, Path.resolve() folds existing leaf names).
    safe_asset_path(new_name)
    new_rel = PurePosixPath(new_name).as_posix()
    new_path = base / new_rel
    old_rel = old_path.relative_to(base).as_posix()
    if old_rel == new_rel:
        if not old_path.is_file() or old_path.is_symlink():
            raise FileNotFoundError(f"Note asset not found: {old_name}")
        return {"path": new_rel, "old_path": old_rel, "updated_notes": []}

    updated_notes: list[str] = []
    with write_lock():
        _no_asset_symlinks(old_name)
        _no_asset_symlinks(new_name)
        if not old_path.is_file():
            raise FileNotFoundError(f"Note asset not found: {old_name}")
        case_only_rename = False
        if new_path.exists():
            try:
                case_only_rename = os.path.samefile(old_path, new_path)
            except OSError:
                case_only_rename = False
            if not case_only_rename:
                raise Conflict(f"Note asset already exists: {new_name}")
        # Verify file magic matches the target extension's image format.
        fd = os.open(str(old_path), os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        try:
            header = os.pread(fd, 16, 0)
            src_ext, _src_mime = sniff_image_format(header)
        finally:
            os.close(fd)
        dst_ext = new_path.suffix.lower()
        dst_norm = ".jpg" if dst_ext == ".jpeg" else dst_ext
        if dst_norm != src_ext:
            raise ValueError(
                f"Target extension {dst_ext} does not match image format {src_ext}"
            )
        new_path.parent.mkdir(parents=True, exist_ok=True)
        _no_asset_symlinks(new_name)
        safe_asset_path(new_name)
        old_parent = old_path.parent
        if case_only_rename:
            # Two-step rename guarantees casing updates on case-insensitive filesystems.
            hop_fd, hop_tmp = tempfile.mkstemp(
                prefix=".vis-rename-", dir=new_path.parent
            )
            os.close(hop_fd)
            os.unlink(hop_tmp)
            os.replace(old_path, hop_tmp)
            os.replace(hop_tmp, new_path)
        else:
            os.replace(old_path, new_path)
        _prune_empty_asset_dir(old_parent)

        if update_references:
            for item in list_notes():
                note_rel = item["path"]
                try:
                    current_note = read_note(note_rel)
                except (FileNotFoundError, ValueError, OSError):
                    continue
                old_text = current_note["text"]
                new_text = _rewrite_note_asset_refs(
                    note_rel, old_text, old_rel, new_rel
                )
                if new_text == old_text:
                    continue
                note_file = safe_path(note_rel)
                _no_symlinks(note_rel)
                tmp_fd, tmp = tempfile.mkstemp(prefix=".vis-", dir=note_file.parent)
                try:
                    with os.fdopen(tmp_fd, "w", encoding="utf-8", newline="") as handle:
                        handle.write(new_text)
                        handle.flush()
                        os.fsync(handle.fileno())
                    os.replace(tmp, note_file)
                    dirfd = os.open(note_file.parent, os.O_DIRECTORY)
                    try:
                        os.fsync(dirfd)
                    finally:
                        os.close(dirfd)
                finally:
                    if os.path.exists(tmp):
                        os.unlink(tmp)
                _evict_note_cache(
                    root(), note_rel, note_file.relative_to(root()).as_posix()
                )
                git_commit(note_file)
                updated_notes.append(note_rel)

    return {
        "path": new_rel,
        "old_path": old_rel,
        "updated_notes": updated_notes,
    }


def delete_note_asset(name: str) -> dict[str, Any]:
    """Delete a verified raster image asset inside ``<data_root>/notes``."""
    path = safe_asset_path(name)
    rel = path.relative_to(root()).as_posix()
    with write_lock():
        _no_asset_symlinks(name)
        if not path.is_file():
            raise FileNotFoundError(f"Note asset not found: {name}")
        parent = path.parent
        path.unlink()
        _prune_empty_asset_dir(parent)
    return {"path": rel, "deleted": True}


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
