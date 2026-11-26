"""Single-source fork versions; bump local suffix only, never tag/push/publish."""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = ROOT / "trackio/package.json"
PATTERN = re.compile(r"^(\d+\.\d+\.\d+)\+visml\.(\d+)\.(\d+)\.(\d+)$")


def version() -> str:
    value = json.loads(PACKAGE.read_text())["version"]
    if not isinstance(value, str) or not PATTERN.fullmatch(value):
        raise ValueError(
            "Expected UPSTREAM+visml.MAJOR.MINOR.PATCH in trackio/package.json"
        )
    return value


def check(*, installed: bool = True) -> None:
    import tomllib
    from importlib.metadata import version as installed_version

    lock = tomllib.loads((ROOT / "uv.lock").read_text())
    entries = [p for p in lock["package"] if p["name"] == "trackio"]
    if len(entries) != 1 or (
        entries[0].get("version") is not None and entries[0]["version"] != version()
    ):
        raise ValueError(
            "Fork version and uv.lock disagree; refresh only the local trackio package"
        )
    if entries[0].get("source") not in (None, {"editable": "."}):
        raise ValueError("The locked trackio package must be this editable project")
    if installed and installed_version("trackio") != version():
        raise ValueError("Installed metadata is stale; run make install-backend")
    project = tomllib.loads((ROOT / "pyproject.toml").read_text())
    if project["tool"]["hatch"]["version"]["path"] != "trackio/package.json":
        raise ValueError("Python metadata must read the single version source")
    print(version())


def bump(part: str) -> None:
    from worktree import Repository, WorktreeError

    try:
        Repository(ROOT).check(require_task=True)
    except WorktreeError as error:
        raise ValueError(str(error)) from error
    # Avoid overwriting pending edits to the version or its lock snapshot.
    state = subprocess.check_output(
        [
            "git",
            "status",
            "--porcelain",
            "--",
            "trackio/package.json",
            "uv.lock",
            "pyproject.toml",
        ],
        cwd=ROOT,
    )
    if state:
        raise ValueError(
            "Commit existing package/version/lock changes before version-bump"
        )
    check(installed=False)
    original = PACKAGE.read_bytes()
    lock_path = ROOT / "uv.lock"
    original_lock = lock_path.read_bytes()
    match = PATTERN.fullmatch(version())
    assert match is not None
    numbers = [int(match[i]) for i in (2, 3, 4)]
    index = {"major": 0, "minor": 1, "patch": 2}[part]
    numbers[index] += 1
    numbers[index + 1 :] = [0] * (2 - index)
    document = json.loads(original)
    document["version"] = match[1] + "+visml." + ".".join(map(str, numbers))
    command = shutil.which("uv") or str(Path.home() / ".local/bin/uv")
    try:
        PACKAGE.write_text(json.dumps(document, ensure_ascii=False, indent=2) + "\n")
        # cache-keys includes package.json; --refresh is incompatible with --offline.
        # No --upgrade: preserve the dependency versions already locked.
        subprocess.run(
            [command, "lock", "--offline"],
            cwd=ROOT,
            env={**os.environ, "SKIP_FRONTEND_BUILD": "1"},
            check=True,
        )
        check(installed=False)
    except BaseException:
        PACKAGE.write_bytes(original)
        lock_path.write_bytes(original_lock)
        raise
    print(
        "Updated package/lock only. Run make install-backend and make ci, then commit explicitly; no tag or publication created."
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "action", choices=["show", "check", "bump"], nargs="?", default="show"
    )
    parser.add_argument(
        "part", choices=["major", "minor", "patch"], nargs="?", default="patch"
    )
    args = parser.parse_args()
    try:
        if args.action == "show":
            print(version())
        elif args.action == "check":
            check()
        else:
            bump(args.part)
        return 0
    except (ValueError, OSError, subprocess.CalledProcessError, ImportError) as error:
        print(f"version: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
