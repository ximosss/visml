"""Exercise the actual uv/Git version command on a disposable miniature project."""

import json
import os
import shutil
import subprocess
import sys
import tomllib
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]


def test_version_cli_updates_only_the_task_project(tmp_path, monkeypatch):
    for key in list(os.environ):
        if key.startswith("GIT_"):
            monkeypatch.delenv(key)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(tmp_path / "no-global-config"))
    uv = shutil.which("uv") or str(Path.home() / ".local/bin/uv")
    root = tmp_path / "mini"
    root.mkdir()
    (root / "scripts").mkdir()
    (root / "trackio").mkdir()
    for name in ["version.py", "worktree.py"]:
        shutil.copyfile(REPO / "scripts" / name, root / "scripts" / name)
    (root / "trackio/__init__.py").write_text("")
    (root / "trackio/package.json").write_text(
        json.dumps({"version": "0.45.1+visml.0.1.0"})
    )
    (root / ".gitignore").write_text(".worktrees/\n")
    source = tomllib.loads((REPO / "pyproject.toml").read_text())
    pattern = source["tool"]["hatch"]["version"]["pattern"]
    cutoff = source["tool"]["uv"]["exclude-newer"]
    (root / "pyproject.toml").write_text(
        '[build-system]\nrequires=["hatchling>=1.27"]\nbuild-backend="hatchling.build"\n'
        '[project]\nname="trackio"\ndynamic=["version"]\nrequires-python=">=3.11"\n'
        '[tool.hatch.version]\npath="trackio/package.json"\npattern='
        + json.dumps(pattern)
        + "\n"
        '[tool.hatch.build.targets.wheel]\npackages=["trackio"]\n'
        "[tool.uv]\nexclude-newer=" + json.dumps(cutoff) + "\n"
        'cache-keys=[{file="pyproject.toml"},{file="trackio/package.json"}]\n'
    )

    def run(cwd, *args):
        result = subprocess.run(args, cwd=cwd, capture_output=True, text=True)
        assert result.returncode == 0, (result.stdout, result.stderr)
        return result.stdout

    run(root, uv, "lock", "--offline", "--python", "3.13")
    run(root, "git", "init", "-q", "-b", "main")
    for key, value in [
        ("user.name", "Infra Test"),
        ("user.email", "infra@example.invalid"),
        ("commit.gpgsign", "false"),
    ]:
        run(root, "git", "config", key, value)
    run(root, "git", "add", ".")
    run(root, "git", "commit", "-qm", "fixture")
    task = Path(
        run(
            root, sys.executable, "scripts/worktree.py", "new", "chore/version-test"
        ).strip()
    )
    run(task, sys.executable, "scripts/version.py", "bump", "patch")
    assert (
        json.loads((task / "trackio/package.json").read_text())["version"]
        == "0.45.1+visml.0.1.1"
    )
    assert (
        json.loads((root / "trackio/package.json").read_text())["version"]
        == "0.45.1+visml.0.1.0"
    )
    run(task, uv, "lock", "--check", "--offline")
