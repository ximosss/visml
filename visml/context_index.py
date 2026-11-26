"""Fresh-on-read context discovery. Ordinary Markdown remains authoritative."""

from __future__ import annotations

import re
import subprocess
from pathlib import Path
from urllib.parse import quote

from visml import notes, tracking
from visml.address import metric_address, parse
from visml.sdk import git
from visml.storage import db, digest

KINDS = {
    "run",
    "group",
    "metric",
    "note",
    "idea",
    "config",
    "code",
    "episode",
    "thread",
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
    results = []
    needle = query.casefold()

    def add(kind, title, address, **meta):
        if kind in chosen and (
            not needle or needle in (title + " " + address).casefold()
        ):
            results.append({"kind": kind, "title": title, "address": address, **meta})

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
    if chosen & {"note", "idea"}:
        for note in notes.list_notes(project):
            fm = note["frontmatter"]
            kind = (
                "idea"
                if fm.get("id")
                and fm.get("status") in ("idea", "doing", "done", "dropped")
                else "note"
            )
            add(
                kind,
                str(fm.get("title") or note["path"]),
                f"vis://{project}/{kind}/{quote(note['path'], safe='/')}",
                path=note["path"],
                hash=note["hash"],
                source_project=fm.get("project"),
            )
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
    if "thread" in chosen:
        with db(project) as conn:
            threads = conn.execute(
                "SELECT id,title FROM vis_threads ORDER BY created_at DESC"
            ).fetchall()
        for thread in threads:
            add(
                "thread",
                thread["title"],
                f"vis://{project}/thread/{quote(thread['id'], safe='')}",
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
    results.sort(
        key=lambda item: (item["kind"], item["title"].casefold(), item["address"])
    )
    return {
        "items": results[:limit],
        "total": len(results),
        "revision": digest(results),
        "index_mode": "fresh-on-read",
        "total_is_lower_bound": truncated,
    }


def related_ideas(project, run_ids):
    from visml.ideas import cards

    addresses = {f"vis://{project}/run/{quote(rid, safe='')}" for rid in run_ids}
    return [
        {
            key: card[key]
            for key in (
                "id",
                "path",
                "hash",
                "frontmatter",
                "source_project",
                "cross_project",
                "progress",
                "issues",
            )
        }
        for card in cards(project)
        if any(run["address"] in addresses for run in card["runs"])
    ]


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
