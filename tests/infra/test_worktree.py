"""Integration tests using only disposable repositories and the real Git CLI."""

import os
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "worktree.py"


def run(cwd, *args, expected=0):
    result = subprocess.run(args, cwd=cwd, capture_output=True, text=True, check=False)
    assert result.returncode == expected, (result.stdout, result.stderr)
    return result


def git(cwd, *args, expected=0):
    return run(cwd, "git", *args, expected=expected).stdout.strip()


def cli(cwd, *args, expected=0):
    return run(cwd, sys.executable, str(SCRIPT), *args, expected=expected)


@pytest.fixture
def repo(tmp_path, monkeypatch):
    # Isolate tests from user config, signing, hooks, Git environment, etc.
    for name in tuple(os.environ):
        if name.startswith("GIT_"):
            monkeypatch.delenv(name)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(tmp_path / "no-global-config"))
    path = tmp_path / "main repo with spaces"
    path.mkdir()
    git(path, "init", "-b", "main")
    git(path, "config", "user.name", "Worktree Test")
    git(path, "config", "user.email", "worktree@example.invalid")
    (path / ".gitignore").write_text(".worktrees/\nignored\n")
    (path / "file").write_text("initial\n")
    git(path, "add", ".")
    git(path, "commit", "-m", "initial")
    return path


def new(repo, branch="feature/task", *args):
    return Path(cli(repo, "new", branch, *args).stdout.strip())


def commit(path, text="task\n"):
    (path / "file").write_text(text)
    git(path, "add", "file")
    git(path, "commit", "-m", "change")


def test_lifecycle_and_main_checks(repo):
    cli(repo, "check")
    cli(repo, "check", "--require-task", expected=1)
    task = new(repo)
    assert task.parent == repo / ".worktrees"
    assert git(task, "branch", "--show-current") == "feature/task"
    cli(task, "check", "--require-task")
    nested = task / "subdir"
    nested.mkdir()
    cli(nested, "check", "--require-task")
    listing = cli(repo, "list").stdout
    assert f"main\t{repo}" in listing
    assert f"feature/task\t{task}" in listing
    cli(repo, "remove", "feature/task")
    assert not task.exists()
    assert git(repo, "branch", "--list", "feature/task") == ""
    assert git(repo, "branch", "--show-current") == "main"


def test_existing_branch_and_uncheckout_legacy_are_preserved(repo):
    git(repo, "branch", "legacy")
    git(repo, "branch", "existing")
    task = new(repo, "existing", "--base", "does-not-exist")
    cli(repo, "new", "existing", expected=1)
    cli(repo, "check")
    cli(repo, "remove", "legacy", expected=1)
    assert git(repo, "branch", "--list", "legacy") == "legacy"
    assert git(task, "rev-parse", "HEAD") == git(repo, "rev-parse", "HEAD")


def test_existing_checkout_hook_cannot_silently_detach(repo):
    git(repo, "branch", "existing")
    hook = repo / ".git/hooks/post-checkout"
    hook.write_text(
        '#!/bin/sh\ngit update-ref --no-deref HEAD "$(git rev-parse HEAD)"\n'
    )
    hook.chmod(0o755)
    result = cli(repo, "new", "existing", expected=1)
    assert "binding" in result.stderr
    assert git(repo, "branch", "--show-current") == "main"
    assert git(repo, "branch", "--list", "existing") == "existing"
    assert len(git(repo, "worktree", "list", "--porcelain").split("worktree ")) == 2


def test_new_uses_requested_base(repo):
    git(repo, "branch", "old")
    commit(repo)
    task = new(repo, "from-old", "--base", "old")
    assert git(task, "rev-parse", "HEAD") == git(repo, "rev-parse", "old")


@pytest.mark.parametrize(
    "branch",
    [
        "main",
        "../escape",
        "/absolute",
        "a/../../escape",
        "--help",
        "@{-1}",
        "bad\nname",
    ],
)
def test_invalid_names_do_not_create_branches(repo, branch):
    before = git(repo, "for-each-ref", "refs/heads")
    cli(repo, "new", "--", branch, expected=1)
    assert git(repo, "for-each-ref", "refs/heads") == before
    assert not (repo.parent / "escape").exists()


def test_shell_metacharacters_are_literal_and_directory_names_do_not_collide(repo):
    branches = [
        "feature/a",
        "feature-a",
        "feature%2Fa",
        "task;touch${IFS}PWNED",
        "task/中文",
    ]
    paths = [new(repo, branch) for branch in branches]
    assert len(set(paths)) == len(paths)
    assert all(path.parent == repo / ".worktrees" for path in paths)
    assert not (repo / "PWNED").exists()
    for path in paths:
        cli(path, "check", "--require-task")


def test_symlink_worktree_root_is_rejected(repo, tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (repo / ".worktrees").symlink_to(outside, target_is_directory=True)
    cli(repo, "new", "unsafe", expected=1)
    assert not list(outside.iterdir())
    assert git(repo, "branch", "--list", "unsafe") == ""


def test_existing_target_is_not_reused(repo):
    task = new(repo, "again")
    cli(repo, "remove", "again")
    task.mkdir()
    (task / "precious").write_text("keep")
    cli(repo, "new", "again", expected=1)
    assert (task / "precious").read_text() == "keep"
    assert git(repo, "branch", "--list", "again") == ""


def test_invalid_base_leaves_no_branch(repo):
    cli(repo, "new", "task", "--base", "missing", expected=1)
    cli(repo, "new", "task", "--base=--help", expected=1)
    assert git(repo, "branch", "--list", "task") == ""


def test_checkout_failure_rolls_back_new_branch(repo):
    hook = repo / ".git" / "hooks" / "post-checkout"
    hook.write_text("#!/bin/sh\nexit 1\n")
    hook.chmod(0o755)
    cli(repo, "new", "failed", expected=1)
    assert git(repo, "branch", "--list", "failed") == ""
    assert "failed" not in git(repo, "worktree", "list")


@pytest.mark.parametrize("kind", ["tracked", "staged", "untracked", "ignored"])
def test_remove_protects_local_files(repo, kind):
    task = new(repo)
    if kind in ("tracked", "staged"):
        (task / "file").write_text("changed")
        if kind == "staged":
            git(task, "add", "file")
    else:
        (task / ("ignored" if kind == "ignored" else "untracked")).write_text("keep")
    cli(repo, "remove", "feature/task", expected=1)
    assert task.exists()
    assert git(repo, "branch", "--list", "feature/task")


INDEX_FLAGS = [
    pytest.param(("--assume-unchanged",), "h", id="assume-unchanged"),
    pytest.param(("--skip-worktree",), "S", id="skip-worktree"),
    pytest.param(("--assume-unchanged", "--skip-worktree"), "s", id="both"),
]


def flag_file(path, flags, filename="file"):
    # Separate invocations ensure both bits really are set in the combined case.
    for flag in flags:
        git(path, "update-index", flag, "--", filename)
    return git(path, "ls-files", "-v", "-z")


@pytest.mark.parametrize("flags,tag", INDEX_FLAGS)
@pytest.mark.parametrize("modified", [False, True])
@pytest.mark.parametrize("filename", ["file", 'odd name\nS quote"\\name'])
def test_remove_refuses_hidden_index_flags(repo, flags, tag, modified, filename):
    if filename != "file":
        git(repo, "mv", "file", filename)
        git(repo, "commit", "-m", "unusual filename")
    task = new(repo)
    before = flag_file(task, flags, filename)
    assert f"{tag} {filename}\0" in before
    contents = "hidden local edit\n" if modified else "initial\n"
    (task / filename).write_text(contents)
    # Reproduce the false-clean status that previously allowed deletion.
    assert git(task, "status", "--porcelain=v1", "--untracked-files=all") == ""
    refs = git(repo, "show-ref", "--heads")
    result = cli(repo, "remove", "feature/task", expected=1)
    assert "Index flags" in result.stderr
    assert (task / filename).read_text() == contents
    assert git(task, "ls-files", "-v", "-z") == before
    assert git(repo, "show-ref", "--heads") == refs
    assert str(task) in git(repo, "worktree", "list", "--porcelain")


@pytest.mark.parametrize("flags,tag", INDEX_FLAGS)
@pytest.mark.parametrize("modified", [False, True])
@pytest.mark.parametrize("flag_main", [False, True])
def test_finish_refuses_hidden_index_flags(repo, flags, tag, modified, flag_main):
    task = new(repo)
    commit(task)
    path = repo if flag_main else task
    before = flag_file(path, flags)
    assert f"{tag} file\0" in before
    contents = "hidden local edit\n" if modified else (path / "file").read_text()
    (path / "file").write_text(contents)
    assert git(path, "status", "--porcelain=v1", "--untracked-files=all") == ""
    refs = git(repo, "show-ref", "--heads")
    result = cli(repo, "finish", "feature/task", expected=1)
    assert "Index flags" in result.stderr
    assert (path / "file").read_text() == contents
    assert git(path, "ls-files", "-v", "-z") == before
    assert git(repo, "show-ref", "--heads") == refs
    assert task.exists()
    assert not (repo / ".git" / "MERGE_HEAD").exists()


@pytest.mark.parametrize("flags,tag", INDEX_FLAGS)
@pytest.mark.parametrize("modified", [False, True])
def test_failed_hook_preserves_hidden_index_flags(repo, flags, tag, modified):
    hook = repo / ".git/hooks/post-checkout"
    hook.write_text(
        "#!/bin/sh\n"
        + "".join(f"git update-index {flag} -- file\n" for flag in flags)
        + ("printf 'hidden local edit\\n' > file\n" if modified else "")
        + "exit 1\n"
    )
    hook.chmod(0o755)
    result = cli(repo, "new", "failed-flags", expected=1)
    assert "preserving checkout" in result.stderr
    assert "Index flags" in result.stderr
    tasks = list((repo / ".worktrees").iterdir())
    assert len(tasks) == 1
    task = tasks[0]
    assert (task / "file").read_text() == (
        "hidden local edit\n" if modified else "initial\n"
    )
    assert f"{tag} file\0" in git(task, "ls-files", "-v", "-z")
    assert git(task, "status", "--porcelain=v1", "--untracked-files=all") == ""
    assert git(task, "branch", "--show-current") == ""
    assert git(repo, "branch", "--list", "failed-flags") == ""
    assert str(task) in git(repo, "worktree", "list", "--porcelain")


def test_remove_protects_main_current_and_unmerged(repo):
    task = new(repo)
    cli(repo, "remove", "main", expected=1)
    cli(task, "remove", "feature/task", expected=1)
    commit(task)
    cli(repo, "remove", "feature/task", expected=1)
    assert task.exists()


def test_remove_protects_locked_worktree(repo):
    task = new(repo)
    git(repo, "worktree", "lock", str(task))
    cli(repo, "remove", "feature/task", expected=1)
    assert task.exists()


def test_check_rejects_detached_and_incorrect_binding(repo):
    task = new(repo)
    git(task, "checkout", "--detach")
    cli(task, "check", expected=1)
    git(task, "checkout", "-b", "different")
    cli(task, "check", expected=1)
    cli(repo, "remove", "different", expected=1)
    assert task.exists()


def test_check_rejects_unmanaged_worktree(repo, tmp_path):
    external = tmp_path / "external"
    git(repo, "worktree", "add", "-b", "external", str(external))
    cli(external, "check", expected=1)
    cli(repo, "remove", "external", expected=1)
    cli(repo, "new", "external", expected=1)


def test_original_worktree_must_retain_main(repo):
    git(repo, "checkout", "-b", "wrong")
    cli(repo, "check", expected=1)
    cli(repo, "new", "task", expected=1)


def test_finish_fast_forwards_without_commit_or_cleanup(repo):
    task = new(repo)
    commit(task)
    tip = git(task, "rev-parse", "HEAD")
    cli(task, "finish", "feature/task")
    assert git(repo, "rev-parse", "HEAD") == tip
    assert git(repo, "rev-list", "--count", "HEAD") == "2"
    assert task.exists()
    cli(repo, "remove", "feature/task")


def test_finish_refuses_divergence(repo):
    task = new(repo)
    commit(task, "task\n")
    commit(repo, "main\n")
    before = git(repo, "rev-parse", "HEAD")
    cli(repo, "finish", "feature/task", expected=1)
    assert git(repo, "rev-parse", "HEAD") == before
    assert not (repo / ".git" / "MERGE_HEAD").exists()


@pytest.mark.parametrize("dirty_main", [True, False])
def test_finish_refuses_dirty_worktrees(repo, dirty_main):
    task = new(repo)
    commit(task)
    (repo if dirty_main else task).joinpath("untracked").write_text("keep")
    before = git(repo, "rev-parse", "HEAD")
    cli(repo, "finish", "feature/task", expected=1)
    assert git(repo, "rev-parse", "HEAD") == before


def test_failed_hook_preserves_artifacts_but_creates_no_branch(repo):
    hook = repo / ".git" / "hooks" / "post-checkout"
    hook.write_text("#!/bin/sh\necho keep > artifact\nexit 1\n")
    hook.chmod(0o755)
    result = cli(repo, "new", "failed-dirty", expected=1)
    assert "preserving checkout" in result.stderr
    assert git(repo, "branch", "--list", "failed-dirty") == ""
    artifacts = list((repo / ".worktrees").glob("*/artifact"))
    assert len(artifacts) == 1
    assert artifacts[0].read_text() == "keep\n"
    assert git(artifacts[0].parent, "branch", "--show-current") == ""


@pytest.mark.parametrize("suffix", ["中文", 'quote"back\\slash', "new\nline"])
def test_repository_paths_are_parsed_without_shell_or_quoting_loss(repo, suffix):
    moved = repo.with_name(repo.name + suffix)
    repo.rename(moved)
    if "\n" in suffix:
        # Older Git has no NUL format and cannot safely represent newline
        # paths. Refusal is preferable to silently using a truncated path.
        result = subprocess.run(
            ["git", "worktree", "list", "--porcelain", "-z"],
            cwd=moved,
            capture_output=True,
            check=False,
        )
        if result.returncode:
            assert "Ambiguous worktree paths" in cli(moved, "check", expected=1).stderr
            cli(moved, "new", "task", expected=1)
            assert git(moved, "branch", "--list", "task") == ""
            return
    cli(moved, "check")
    task = new(moved)
    cli(task, "check", "--require-task")
    cli(moved, "remove", "feature/task")


def test_finish_does_not_overwrite_ignored_files(repo):
    task = new(repo)
    (task / "ignored").write_text("committed")
    git(task, "add", "-f", "ignored")
    git(task, "commit", "-m", "track previously ignored file")
    (repo / "ignored").write_text("precious")
    before = git(repo, "rev-parse", "HEAD")
    cli(repo, "finish", "feature/task", expected=1)
    assert git(repo, "rev-parse", "HEAD") == before
    assert (repo / "ignored").read_text() == "precious"


def test_non_repository_has_clean_error(tmp_path):
    result = cli(tmp_path, "check", expected=1)
    assert "worktree:" in result.stderr
    assert "Traceback" not in result.stderr
