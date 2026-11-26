#!/usr/bin/env python3
"""Manage task worktrees without dependencies (Python 3.11+).

Run from anywhere inside a worktree. The original worktree must retain main.
Task directories use a readable prefix plus a SHA-256 of the exact branch name;
no branch name is ever interpreted as a path or shell command. Existing branches
without a checkout are left alone unless explicitly passed to ``new``.

``check`` validates binding, not cleanliness or hook installation; main is valid
unless --require-task is supplied. Legacy non-managed task directories must be
migrated explicitly, not silently adopted. ``finish`` only fast-forwards main:
it neither commits, pushes, nor deletes the task. Removing a task also deletes
its branch, and rejects ignored artifacts as well as dirty/untracked files.

New branches are attached only after successful detached checkout, so checkout
hooks run detached. A failing hook's local artifacts are retained for recovery
without creating the requested branch. Like Git itself, these commands assume
no concurrent external process is changing worktree files or refs.
"""

from __future__ import annotations

import argparse
import ast
import hashlib
import os
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path


class WorktreeError(Exception):
    """An actionable, expected refusal."""


def git(cwd: Path, *args: str, ok: tuple[int, ...] = (0,)) -> str:
    result = subprocess.run(
        ["git", "-C", str(cwd), *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        encoding="utf-8",
        errors="surrogateescape",
        check=False,
    )
    if result.returncode not in ok:
        raise WorktreeError(
            result.stderr.strip()
            or result.stdout.strip()
            or f"Git command failed (exit {result.returncode}): {args[0]}"
        )
    return result.stdout


@dataclass(frozen=True)
class Worktree:
    path: Path
    branch: str | None
    locked: bool = False
    prunable: bool = False


def worktrees(cwd: Path) -> list[Worktree]:
    result = []
    # Prefer NUL delimiters, but support Git 2.34 (Ubuntu 22.04), which
    # predates -z. Fail closed on ambiguous legacy porcelain paths.
    nul = True
    try:
        output = git(cwd, "worktree", "list", "--porcelain", "-z")
    except WorktreeError:
        nul = False
        output = git(
            cwd, "-c", "core.quotePath=true", "worktree", "list", "--porcelain"
        )
    for record in output.split("\0\0" if nul else "\n\n"):
        fields = record.split("\0") if nul else record.split("\n")
        fields = [field for field in fields if field]
        if not fields:
            continue
        values = dict(field.partition(" ")[::2] for field in fields)
        allowed = {
            "worktree",
            "HEAD",
            "branch",
            "bare",
            "detached",
            "locked",
            "prunable",
        }
        if (
            len(values) != len(fields)
            or not values.keys() <= allowed
            or "worktree" not in values
        ):
            raise WorktreeError(
                "Ambiguous worktree paths; upgrade Git for NUL-delimited paths."
            )
        if "bare" in values:
            raise WorktreeError("Bare repositories are not supported.")
        result.append(
            Worktree(
                Path(
                    ast.literal_eval("b" + values["worktree"]).decode(
                        "utf-8", "surrogateescape"
                    )
                    if not nul and values["worktree"].startswith('"')
                    else values["worktree"]
                ).resolve(),
                values.get("branch", "").removeprefix("refs/heads/") or None,
                "locked" in values,
                "prunable" in values,
            )
        )
    return result


def validate_branch(cwd: Path, branch: str) -> None:
    if branch == "main":
        raise WorktreeError("main belongs to the original worktree, not a task.")
    if branch.startswith("-"):
        raise WorktreeError("Branch names must not start with '-'.")
    # Do not use --branch: it expands @{-1}, which is not a literal name.
    try:
        git(cwd, "check-ref-format", f"refs/heads/{branch}")
    except WorktreeError as exc:
        raise WorktreeError(f"Invalid literal task branch: {branch!r}") from exc


def task_path(main: Path, branch: str) -> Path:
    prefix = re.sub(r"[^a-zA-Z0-9_-]", "-", branch)[:40].strip("-") or "task"
    digest = hashlib.sha256(branch.encode("utf-8", "surrogateescape")).hexdigest()
    root = main / ".worktrees"
    # Reject even inward-pointing symlinks: the binding must stay predictable.
    if root.is_symlink():
        raise WorktreeError(f"Worktree root must not be a symlink: {root}")
    target = root / f"{prefix}-{digest}"
    if target.is_symlink() or target.resolve().parent != root.resolve():
        raise WorktreeError(f"Unsafe worktree path: {target}")
    return target


class Repository:
    def __init__(self, cwd: Path):
        self.cwd = cwd.resolve()
        self.trees = worktrees(self.cwd)
        if not self.trees:
            raise WorktreeError("No worktrees found.")
        self.main = self.trees[0]
        self.current = Path(
            git(self.cwd, "rev-parse", "--show-toplevel").removesuffix("\n")
        ).resolve()

    def require_main(self) -> None:
        if self.main.branch != "main" or self.main.prunable:
            raise WorktreeError("The original worktree must have main checked out.")
        # Also verify repository identity: legacy porcelain must never make a
        # truncated or ambiguous pathname point writes at a different repo.
        main_root = git(self.main.path, "rev-parse", "--show-toplevel").removesuffix(
            "\n"
        )
        current_common = git(
            self.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"
        ).removesuffix("\n")
        main_common = git(
            self.main.path, "rev-parse", "--path-format=absolute", "--git-common-dir"
        ).removesuffix("\n")
        if Path(main_root).resolve() != self.main.path or (
            Path(current_common).resolve() != Path(main_common).resolve()
        ):
            raise WorktreeError("Original worktree identity mismatch; refusing writes.")

    def check(self, require_task: bool = False) -> None:
        self.require_main()
        tree = next((t for t in self.trees if t.path == self.current), None)
        if tree is None or tree.prunable:
            raise WorktreeError("Current directory is not a live registered worktree.")
        if tree.branch is None:
            raise WorktreeError("Detached HEAD is not a task branch.")
        if tree.branch == "main":
            if tree.path != self.main.path:
                raise WorktreeError("main must remain in the original worktree.")
            if require_task:
                raise WorktreeError(
                    "Development requires a task worktree; main is read-only."
                )
        elif tree.path != task_path(self.main.path, tree.branch):
            raise WorktreeError(
                f"Branch/worktree binding mismatch; expected "
                f"{task_path(self.main.path, tree.branch)}"
            )
        if sum(t.branch == tree.branch for t in self.trees) != 1:
            raise WorktreeError("Branch is checked out in multiple worktrees.")

    def new(self, branch: str, base: str) -> Path:
        self.require_main()
        validate_branch(self.cwd, branch)
        if any(t.branch == branch for t in self.trees):
            raise WorktreeError(f"Branch is already checked out: {branch}")
        target = task_path(self.main.path, branch)
        if os.path.lexists(target):
            raise WorktreeError(f"Target already exists: {target}")
        ref = f"refs/heads/{branch}"
        exists = bool(git(self.cwd, "rev-parse", "--verify", "--quiet", ref, ok=(0, 1)))
        base_oid = None
        if not exists:
            if base.startswith("-"):
                raise WorktreeError("Base must not start with '-'.")
            base_oid = git(
                self.cwd,
                "rev-parse",
                "--verify",
                "--end-of-options",
                f"{base}^{{commit}}",
            ).strip()
        target.parent.mkdir(parents=True, exist_ok=True)
        created = False
        try:
            if exists:
                git(self.cwd, "worktree", "add", "--", str(target), branch)
            else:
                assert base_oid is not None
                # Checkout first: failed checkout/hooks must not leave a new
                # branch. The post-checkout hook sees a detached HEAD here.
                git(
                    self.cwd, "worktree", "add", "--detach", "--", str(target), base_oid
                )
                if git(target, "symbolic-ref", "--quiet", "HEAD", ok=(0, 1)) or (
                    git(target, "rev-parse", "HEAD").strip() != base_oid
                ):
                    raise WorktreeError(
                        "Checkout hook changed HEAD; task was not created."
                    )
                # Empty old-value makes creation atomic; never overwrite a ref
                # that another process created while checkout was running.
                git(self.cwd, "update-ref", ref, base_oid, "")
                created = True
                git(target, "symbolic-ref", "HEAD", ref)
            registered = [t for t in worktrees(self.cwd) if t.path == target]
            if (
                len(registered) != 1
                or registered[0].branch != branch
                or git(target, "symbolic-ref", "--quiet", "HEAD", ok=(0, 1)).strip()
                != ref
                or sum(t.branch == branch for t in worktrees(self.cwd)) != 1
            ):
                raise WorktreeError(
                    "Checkout hook changed the requested branch/worktree binding"
                )
        except WorktreeError as exc:
            added = next((t for t in worktrees(self.cwd) if t.path == target), None)
            if added is not None:
                try:
                    self.clean(target)
                    git(self.cwd, "worktree", "remove", "--", str(target))
                except WorktreeError as cleanup:
                    raise WorktreeError(
                        f"{exc}; preserving checkout for recovery: {target}: {cleanup}"
                    ) from exc
            if created:
                assert base_oid is not None
                git(self.cwd, "update-ref", "-d", ref, base_oid)
            raise
        return target

    def task(self, branch: str) -> Worktree:
        self.require_main()
        validate_branch(self.cwd, branch)
        matches = [t for t in self.trees if t.branch == branch]
        if len(matches) != 1:
            raise WorktreeError(
                "Expected exactly one task worktree; uncheckout branches are retained."
            )
        tree = matches[0]
        if tree.path != task_path(self.main.path, branch):
            raise WorktreeError(
                "Refusing to modify a worktree outside its managed binding."
            )
        if tree.locked or tree.prunable or not tree.path.is_dir():
            raise WorktreeError("Task worktree is locked, missing, or prunable.")
        return tree

    @staticmethod
    def clean(path: Path, *, ignored: bool = True) -> None:
        # status (and worktree remove) can miss tracked changes hidden by
        # index flags. With -v, lowercase tags mean assume-unchanged; S/s
        # means skip-worktree (including both flags together). Inspect only:
        # never clear flags or refresh the user's index to prove cleanliness.
        # NUL records keep unusual filenames from masquerading as tags.
        entries = git(path, "ls-files", "--cached", "-v", "-z").split("\0")
        if any(entry and (entry[0] == "S" or entry[0].islower()) for entry in entries):
            raise WorktreeError(
                f"Index flags (assume-unchanged or skip-worktree) in {path}; "
                "review and clear them explicitly before retrying."
            )
        if git(path, "status", "--porcelain=v1", "--untracked-files=all"):
            raise WorktreeError(f"Dirty or untracked files in {path}")
        # Removing a worktree must not silently discard ignored artifacts.
        if ignored and git(
            path, "ls-files", "--others", "--ignored", "--exclude-standard"
        ):
            raise WorktreeError(f"Ignored files would be lost in {path}")

    def remove(self, branch: str) -> None:
        tree = self.task(branch)
        if tree.path == self.current:
            raise WorktreeError("Cannot remove the current worktree; run from main.")
        self.clean(tree.path)
        if (
            git(
                self.cwd, "rev-list", "--count", f"refs/heads/main..refs/heads/{branch}"
            ).strip()
            != "0"
        ):
            raise WorktreeError("Task branch has commits not merged into main.")
        git(self.cwd, "worktree", "remove", "--", str(tree.path))
        # Explicit main ancestry was checked, but branch -d may additionally
        # reject an unmerged configured upstream. Respect that extra safeguard.
        git(self.cwd, "branch", "-d", "--", branch)

    def finish(self, branch: str) -> None:
        tree = self.task(branch)
        self.clean(tree.path, ignored=False)
        self.clean(self.main.path, ignored=False)
        if self.main.locked:
            raise WorktreeError("The main worktree is locked.")
        # --ff-only never creates a merge commit; no automatic cleanup or push.
        git(
            self.main.path,
            "merge",
            "--ff-only",
            "--no-edit",
            "--no-overwrite-ignore",
            "--",
            f"refs/heads/{branch}",
        )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    new = commands.add_parser(
        "new", help="Create or check out an uncheckout task branch"
    )
    new.add_argument("branch")
    new.add_argument(
        "--base", default="main", help="Start point for a new branch (default: main)"
    )
    commands.add_parser("list", help="List all registered worktrees")
    check = commands.add_parser(
        "check", help="Validate the current branch/worktree binding"
    )
    check.add_argument("--require-task", action="store_true", help="Also reject main")
    remove = commands.add_parser(
        "remove",
        help="Delete a clean, merged task worktree and its branch (never force)",
    )
    remove.add_argument("branch")
    finish = commands.add_parser(
        "finish", help="Fast-forward main to a clean task; keep its branch and worktree"
    )
    finish.add_argument("branch")
    args = parser.parse_args(argv)
    try:
        repo = Repository(Path.cwd())
        if args.command == "new":
            print(repo.new(args.branch, args.base))
        elif args.command == "list":
            for tree in repo.trees:
                flags = (" locked" if tree.locked else "") + (
                    " prunable" if tree.prunable else ""
                )
                print(f"{tree.branch or '(detached)'}\t{tree.path}{flags}")
        elif args.command == "check":
            repo.check(args.require_task)
            print("Worktree binding OK")
        elif args.command == "remove":
            repo.remove(args.branch)
        elif args.command == "finish":
            repo.finish(args.branch)
    except (WorktreeError, OSError) as exc:
        print(f"worktree: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
