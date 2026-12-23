"""Fresh-on-read context discovery. Ordinary Markdown remains authoritative."""

from __future__ import annotations

import re
import subprocess
from pathlib import Path
from urllib.parse import quote

from visml import notes, tracking
from visml.sdk import git
from visml.storage import db, digest
from visml.uri import metric_address, parse

KINDS = {
    "run",
    "group",
    "metric",
    "note",
    "idea",
    "config",
    "code",
    "episode",
    "table",
}


def historical_code(project, commit, file):
    if not isinstance(commit, str) or not re.fullmatch(r"[0-9a-fA-F]{7,40}", commit):
        raise ValueError("Code references require an explicit git commit hash")
    if (
        not isinstance(file, str)
        or not file
        or Path(file).is_absolute()
        or any(part in (".", "..", ".git") for part in file.split("/"))
        or "\\" in file
        or ":" in file
    ):
        raise ValueError("Expected a repository-relative code file")
    repo = tracking.project_info(project).get("repo")
    if not repo or not Path(repo).expanduser().is_dir():
        raise FileNotFoundError("Project repository is not available")
    repo = Path(repo).expanduser().resolve()
    try:
        resolved = git(repo, "rev-parse", commit + "^{commit}")
        # Check size before asking git to allocate the blob.
        size = int(git(repo, "cat-file", "-s", f"{resolved}:{file}"))
        if size > 2_000_000:
            raise ValueError("Code file exceeds 2 MB")
        content = git(repo, "show", f"{resolved}:{file}", binary=True)
    except subprocess.SubprocessError as exc:
        raise FileNotFoundError("Code file or commit not found") from exc
    if b"\0" in content:
        raise ValueError("Code reference must be a text file")
    try:
        text = content.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError("Code reference must be UTF-8 text") from exc
    import hashlib

    return {
        "file": file,
        "commit": resolved,
        "text": text,
        "line_count": len(text.splitlines()),
        "blob_hash": hashlib.sha256(content).hexdigest(),
    }


def search(project, query="", kinds=None, limit=50):
    if not isinstance(query, str) or len(query) > 500 or not 1 <= limit <= 200:
        raise ValueError("Invalid search query or limit")
    chosen = set(KINDS if kinds is None else kinds)
    if chosen - KINDS or not chosen:
        raise ValueError("Unsupported context kind")
    info = tracking.project_info(project)
    ranked: list[tuple[int, dict]] = []
    needle = query.casefold()

    def add(kind, title, address, *, _rank: int = 0, _matched: bool = False, **meta):
        if kind in chosen and (
            _matched or not needle or needle in (title + " " + address).casefold()
        ):
            ranked.append(
                (_rank, {"kind": kind, "title": title, "address": address, **meta})
            )

    if chosen & {"run", "config"}:
        for run in tracking.runs(project):
            base = f"vis://{project}/run/{quote(run['id'], safe='')}"
            add("run", run["name"], base, run_id=run["id"])
            if "config" in chosen:
                for key in run["config"]:
                    add(
                        "config",
                        f"{run['name']}: {key}",
                        base + "/config/" + quote(key, safe="/"),
                    )
    if "group" in chosen:
        for group in tracking.groups(project):
            add(
                "group",
                group["name"],
                f"vis://{project}/group/{quote(group['id'], safe='')}",
            )
    if "metric" in chosen:
        for metric in tracking.catalog(project):
            add("metric", metric["key"], metric_address(project, metric["key"]))
    if "table" in chosen:
        from visml.tables import table_catalog

        for entry in table_catalog(project):
            add(
                "table",
                entry["key"],
                f"vis://{project}/table/{quote(entry['key'], safe='/')}",
                category=entry["category"],
                count=entry["count"],
            )
    if chosen & {"note", "idea"}:
        for note in notes.list_notes(project):
            fm = note["frontmatter"]
            kind = (
                "idea"
                if fm.get("id")
                and fm.get("status") in ("idea", "doing", "done", "dropped")
                else "note"
            )
            if kind not in chosen:
                continue
            title = str(fm.get("title") or note["path"])
            addr = f"vis://{project}/{kind}/{quote(note['path'], safe='/')}"
            meta = {
                "path": note["path"],
                "hash": note["hash"],
                "source_project": notes.note_project(note["path"], fm),
            }
            if not needle or needle in (title + " " + addr).casefold():
                add(kind, title, addr, _rank=0, _matched=True, **meta)
                continue
            fm_parts: list[str] = []
            for field in ("hypothesis", "conclusion"):
                val = fm.get(field)
                if isinstance(val, str) and val:
                    fm_parts.append(val)
            tags = fm.get("tags")
            if isinstance(tags, list):
                fm_parts.extend(str(t) for t in tags)
            if fm_parts and needle in " ".join(fm_parts).casefold():
                add(kind, title, addr, _rank=1, _matched=True, **meta)
                continue
            try:
                full_note = notes.read_note(note["path"])
            except (FileNotFoundError, ValueError):
                continue
            if needle in (full_note.get("body") or "").casefold():
                add(kind, title, addr, _rank=2, _matched=True, **meta)
    truncated = False
    if "episode" in chosen:
        with db(project) as conn:
            rows = conn.execute(
                "SELECT id,run_id,step,sample_id FROM vis_episodes WHERE instr(lower(sample_id || ' (run=' || run_id || ', step=' || step || ')'),?)>0 ORDER BY step DESC,id LIMIT 201",
                (needle,),
            ).fetchall()
        truncated = len(rows) > 200
        for row in rows[:200]:
            add(
                "episode",
                f"{row['sample_id']} (run={row['run_id']}, step={row['step']})",
                f"vis://{project}/episode/{quote(row['id'], safe='')}",
                run_id=row["run_id"],
                step=row["step"],
            )
    if "code" in chosen and info.get("repo"):
        try:
            repo = Path(info["repo"]).expanduser()
            commit = git(repo, "rev-parse", "HEAD")
            for file in (
                git(repo, "ls-tree", "-r", "--name-only", "-z", commit, binary=True)
                .decode("utf-8", errors="replace")
                .split("\0")
            ):
                if file:
                    add(
                        "code",
                        file,
                        f"vis://{project}/code/{commit}/{quote(file, safe='/')}",
                        commit=commit,
                    )
        except (OSError, subprocess.SubprocessError):
            pass
    ranked.sort(
        key=lambda pair: (
            pair[0],
            pair[1]["kind"],
            pair[1]["title"].casefold(),
            pair[1]["address"],
        )
    )
    results = [item for _, item in ranked]
    return {
        "items": results[:limit],
        "total": len(results),
        "revision": digest(results),
        "index_mode": "fresh-on-read",
        "total_is_lower_bound": truncated,
    }


def metric_notes(project, metric_key):
    """Only notes that actually cite this project's metric, not every project note."""
    result = []
    for entry in notes.list_notes(project):
        try:
            note = notes.read_note(entry["path"])
        except FileNotFoundError:
            continue
        for address in re.findall(r"vis://[^\s<>\)\]]+", note["body"]):
            try:
                target = parse(address)
            except ValueError:
                continue
            if target["project"] == project and target.get("metric_key") == metric_key:
                result.append(entry)
                break
    return result
