"""Opt-in repository-local Git gates, installed by make install/make hooks."""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FORBIDDEN_NAMES = {
    ".env",
    ".netrc",
    "service.token",
    "service.lock",
    "agent-profiles.local.json",
}
FORBIDDEN_DIRS = {".venv", "node_modules", ".local", ".worktrees", "import-sources"}
CREDENTIALS = re.compile(
    rb"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:sk-proj-|sk-ant-|ghp_|github_pat_)[A-Za-z0-9_-]{24,}"
)


def git(*args: str) -> bytes:
    return subprocess.check_output(["git", *args], cwd=ROOT)


def staged_files() -> list[str]:
    return [
        x.decode()
        for x in git(
            "diff", "--cached", "--name-only", "--diff-filter=ACMRT", "-z"
        ).split(b"\0")
        if x
    ]


def validate_staged() -> list[str]:
    files = staged_files()
    for name in files:
        path = Path(name)
        if (
            path.name in FORBIDDEN_NAMES
            or FORBIDDEN_DIRS.intersection(path.parts)
            or path.suffix in {".db", ".db-wal", ".db-shm"}
        ):
            raise ValueError(f"Refusing to commit local state/credential: {name}")
        # Inspect the index blob, never the worktree or a symlink's target.
        if CREDENTIALS.search(git("show", f":{name}")):
            raise ValueError(f"Possible credential/private key in staged file: {name}")
    return files


def pre_push(updates: list[list[str]]) -> None:
    if any(len(row) != 4 for row in updates):
        raise ValueError("Invalid pre-push ref input")
    commits = [row[1] for row in updates if set(row[1]) != {"0"}]
    if not commits:
        return
    head = git("rev-parse", "HEAD").strip()
    if git("status", "--porcelain", "--untracked-files=all"):
        raise ValueError("Push checks require a clean committed worktree")
    for commit in commits:
        if git("rev-parse", f"{commit}^{{commit}}").strip() != head:
            raise ValueError(
                "Push only the checked-out HEAD; check other branches in their own worktrees"
            )
    subprocess.run(["make", "ci"], cwd=ROOT, check=True)
    if git("rev-parse", "HEAD").strip() != head or git(
        "status", "--porcelain", "--untracked-files=all"
    ):
        raise ValueError("Worktree/HEAD changed during CI; retry on a clean snapshot")


def main() -> int:
    try:
        if len(sys.argv) != 2 or sys.argv[1] not in (
            "install",
            "pre-commit",
            "pre-push",
        ):
            raise ValueError("Usage: scripts/hooks.py install|pre-commit|pre-push")
        action = sys.argv[1]
        if action == "install":
            git("config", "--local", "core.hooksPath", ".githooks")
            print("Installed repository-local hooks; no global Git config changed")
            return 0
        if action == "pre-commit":
            subprocess.run(
                [sys.executable, "scripts/worktree.py", "check", "--require-task"],
                cwd=ROOT,
                check=True,
            )
            git("diff", "--cached", "--check")
            files = validate_staged()
            backend = any(
                p.startswith(
                    ("visml/", "trackio/", "tests/", "scripts/", ".github/workflows/")
                )
                or p
                in (
                    "pyproject.toml",
                    "uv.lock",
                    "Makefile",
                    ".python-version",
                    "web/e2e/server.py",
                )
                for p in files
            )
            frontend = any(p.startswith("web/") or p == ".node-version" for p in files)
            if backend:
                subprocess.run(["make", "check-backend"], cwd=ROOT, check=True)
            else:
                # Also cover docs-only/deletion-only commits excluded from blob scanning.
                subprocess.run(["make", "check-docs"], cwd=ROOT, check=True)
            if frontend:
                subprocess.run(["make", "check-web"], cwd=ROOT, check=True)
        else:
            # Validate the exact pushed commit, not unrelated/uncommitted fixes.
            pre_push([line.split() for line in sys.stdin if line.strip()])
        return 0
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        print(f"Git gate: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
