"""Real-index regressions for credential checks across Git type changes."""

import importlib.util
import os
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
TOKEN = "ghp_" + "x" * 32


@pytest.fixture
def staged_repo(tmp_path, monkeypatch):
    # Never inherit repository selection, injected config, or user identity/hooks.
    for key in list(os.environ):
        if key.startswith("GIT_"):
            monkeypatch.delenv(key)
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    repo = tmp_path / "repo"
    repo.mkdir()

    def git(*args):
        return subprocess.check_output(["git", *args], cwd=repo)

    git("init", "-q", "--initial-branch=main", "--template=")
    git("config", "--local", "user.name", "Gate regression")
    git("config", "--local", "user.email", "gate@example.invalid")
    git("config", "--local", "core.hooksPath", str(tmp_path / "no-hooks"))
    git("config", "--local", "commit.gpgSign", "false")
    git("config", "--local", "core.symlinks", "true")
    spec = importlib.util.spec_from_file_location(
        "type_change_hooks", REPO / "scripts" / "hooks.py"
    )
    hooks = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(hooks)
    hooks.ROOT = repo
    return repo, git, hooks


@pytest.mark.parametrize("erase_worktree_token", [False, True])
def test_symlink_to_regular_rejects_staged_credential(
    staged_repo, erase_worktree_token
):
    repo, git, hooks = staged_repo
    path = repo / "source.txt"
    path.symlink_to("missing-target")
    git("add", "--", path.name)
    git("commit", "-qm", "Baseline symlink")
    path.unlink()
    path.write_text(TOKEN)
    git("add", "--", path.name)
    assert git("diff", "--cached", "--name-status") == b"T\tsource.txt\n"
    if erase_worktree_token:
        path.write_text("safe unstaged replacement\n")
    assert git("show", ":source.txt") == TOKEN.encode()
    with pytest.raises(ValueError, match="credential.*source.txt"):
        hooks.validate_staged()


def test_symlink_to_safe_regular_is_checked_and_allowed(staged_repo):
    repo, git, hooks = staged_repo
    path = repo / "source.txt"
    path.symlink_to("missing-target")
    git("add", "--", path.name)
    git("commit", "-qm", "Baseline symlink")
    path.unlink()
    path.write_text("safe content\n")
    git("add", "--", path.name)
    assert git("diff", "--cached", "--name-status") == b"T\tsource.txt\n"
    assert hooks.validate_staged() == [path.name]


@pytest.mark.parametrize("target_kind", ["secret-file", "missing", "credential-name"])
def test_regular_to_symlink_checks_only_staged_link_blob(staged_repo, target_kind):
    repo, git, hooks = staged_repo
    path = repo / "source.txt"
    path.write_text("safe baseline\n")
    git("add", "--", path.name)
    git("commit", "-qm", "Baseline regular file")
    if target_kind == "secret-file":
        # Outside the repo: reading through the link would incorrectly reject it.
        target = repo.parent / "private-target"
        target.write_text(TOKEN)
    elif target_kind == "credential-name":
        target = repo.parent / TOKEN
    else:
        target = repo.parent / "missing-target"
    path.unlink()
    path.symlink_to(target)
    git("add", "--", path.name)
    assert git("diff", "--cached", "--name-status") == b"T\tsource.txt\n"
    assert git("show", ":source.txt") == str(target).encode()
    if target_kind == "credential-name":
        with pytest.raises(ValueError, match="credential.*source.txt"):
            hooks.validate_staged()
    else:
        assert hooks.validate_staged() == [path.name]


def test_deleted_symlink_needs_no_staged_blob(staged_repo):
    repo, git, hooks = staged_repo
    path = repo / "source.txt"
    path.symlink_to("missing-target")
    git("add", "--", path.name)
    git("commit", "-qm", "Baseline symlink")
    path.unlink()
    git("add", "--", path.name)
    assert git("diff", "--cached", "--name-status") == b"D\tsource.txt\n"
    assert hooks.validate_staged() == []
