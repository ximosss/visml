"""Regression tests for the gates themselves; never use the real data directory."""

import importlib.util
import json
import os
import subprocess
import sys
import types
from pathlib import Path

import pytest
import yaml

REPO = Path(__file__).resolve().parents[2]


def load(name):
    spec = importlib.util.spec_from_file_location(
        "infra_" + name, REPO / "scripts" / f"{name}.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize("branch", ["main", "feat/live-data"])
def test_dev_web_proxy_matches_isolated_backend(branch, monkeypatch):
    module = load("dev")
    calls = []
    monkeypatch.setattr(module, "development_branch", lambda: branch)
    monkeypatch.setattr(module, "node_check", lambda: None)
    monkeypatch.setattr(module, "python", lambda: "python")
    monkeypatch.setattr(module, "run", lambda args, **kw: calls.append((args, kw)))
    monkeypatch.delenv("VISML_API_TARGET", raising=False)
    module.dev(None, None)
    module.dev_web(None)
    assert calls[1][1]["env"]["VISML_API_TARGET"] == calls[0][1]["env"]["VISML_URL"]
    monkeypatch.setenv("VISML_API_TARGET", "http://127.0.0.1:12345")
    module.dev_web(56789)
    assert calls[2][1]["env"]["VISML_API_TARGET"] == "http://127.0.0.1:12345"
    assert "56789" in calls[2][0]


@pytest.fixture
def git_repo(tmp_path, monkeypatch):
    for key in list(os.environ):
        if key.startswith("GIT_"):
            monkeypatch.delenv(key)
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(tmp_path / "no-global-config"))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    subprocess.run(
        ["git", "init", "-q", "--initial-branch=main", str(tmp_path)], check=True
    )
    return tmp_path


@pytest.mark.parametrize(
    "path,content",
    [
        ("service.token", "local-secret"),
        ("nested/.env", "KEY=value"),
        ("private.db", "data"),
        (".local/notes.md", "state"),
        ("source.py", 'value = "sk-proj-' + ("x" * 32) + '"'),
    ],
)
def test_staged_gate_rejects_local_state_and_credentials(git_repo, path, content):
    target = git_repo / path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content)
    subprocess.run(["git", "-C", str(git_repo), "add", "-f", "--", path], check=True)
    hooks = load("hooks")
    hooks.ROOT = git_repo
    with pytest.raises(ValueError):
        hooks.validate_staged()


def test_staged_gate_reads_index_not_unstaged_replacement(git_repo):
    source = git_repo / "normal.py"
    source.write_text('key = "ghp_' + ("x" * 32) + '"')
    subprocess.run(["git", "-C", str(git_repo), "add", "normal.py"], check=True)
    source.write_text('key = "safe"')
    hooks = load("hooks")
    hooks.ROOT = git_repo
    with pytest.raises(ValueError, match="credential"):
        hooks.validate_staged()


def test_staged_gate_accepts_source(git_repo):
    (git_repo / "normal.py").write_text('print("local-first")\n')
    subprocess.run(["git", "-C", str(git_repo), "add", "normal.py"], check=True)
    hooks = load("hooks")
    hooks.ROOT = git_repo
    assert hooks.validate_staged() == ["normal.py"]


def test_runtime_env_is_isolated_for_default_tests(monkeypatch):
    dev = load("dev")
    captured = {}
    monkeypatch.setattr(dev, "python", lambda: Path(sys.executable))
    monkeypatch.setattr(dev, "run", lambda argv, **kw: captured.update(argv=argv, **kw))
    monkeypatch.setenv("TRACKIO_DIR", "/must/not/use/production")
    monkeypatch.setenv("VISML_TOKEN", "must-not-forward")
    monkeypatch.setenv("GIT_DIR", "/must/not/use/real-repository")
    dev.tests(["tests/infra"])
    assert captured["env"]["TRACKIO_DIR"] != "/must/not/use/production"
    assert captured["env"]["HF_HUB_OFFLINE"] == "1"
    assert "VISML_TOKEN" not in captured["env"]
    assert "GIT_DIR" not in captured["env"]
    assert not Path(captured["env"]["TRACKIO_DIR"]).exists()


def test_clean_preserves_local_data_and_other_worktrees(tmp_path):
    dev = load("dev")
    dev.ROOT = tmp_path
    for relative in [
        ".local/data/precious.db",
        ".worktrees/task/__pycache__/other.pyc",
        ".venv/lib/__pycache__/cache.pyc",
        ".hypothesis/examples/sample",
        "web/.test-build/lib/api.js",
        "visml/__pycache__/cache.pyc",
    ]:
        p = tmp_path / relative
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("keep-or-cache")
    dev.clean()
    assert (tmp_path / ".local/data/precious.db").exists()
    assert (tmp_path / ".worktrees/task/__pycache__/other.pyc").exists()
    assert not (tmp_path / ".venv").exists()
    assert not (tmp_path / ".hypothesis").exists()
    assert not (tmp_path / "web/.test-build").exists()
    assert not (tmp_path / "visml/__pycache__").exists()


def setup_version(tmp_path, package_version="0.45.1+visml.0.1.0"):
    module = load("version")
    module.ROOT = tmp_path
    module.PACKAGE = tmp_path / "trackio/package.json"
    module.PACKAGE.parent.mkdir()
    module.PACKAGE.write_text(
        json.dumps({"version": package_version, "other": "preserved"})
    )
    (tmp_path / "uv.lock").write_text(
        '[[package]]\nname = "trackio"\nversion = ' + json.dumps(package_version) + "\n"
    )
    (tmp_path / "pyproject.toml").write_text(
        '[tool.hatch.version]\npath = "trackio/package.json"\n'
    )
    return module


@pytest.mark.parametrize(
    "package_version", ["0.45.1+visml.0.1.0", "0.45.1+visml.0.1.1"]
)
def test_version_check_rejects_stale_lock(tmp_path, package_version):
    module = setup_version(tmp_path, package_version)
    module.check(installed=False)
    (tmp_path / "uv.lock").write_text(
        '[[package]]\nname = "trackio"\nversion = "wrong"\n'
    )
    with pytest.raises(ValueError, match="disagree"):
        module.check(installed=False)


@pytest.mark.parametrize(
    "package_version", ["0.45.1+visml.0.1.0", "0.45.1+visml.0.1.1"]
)
@pytest.mark.parametrize("matches", [True, False])
def test_installed_version_metadata_is_checked_independently(
    tmp_path, monkeypatch, package_version, matches
):
    from importlib import metadata

    module = setup_version(tmp_path, package_version)
    monkeypatch.setattr(
        metadata,
        "version",
        lambda name: package_version if matches else "0.45.1+visml.9.9.9",
    )
    if matches:
        module.check()
    else:
        with pytest.raises(ValueError, match="Installed metadata is stale"):
            module.check()


def test_version_bump_rolls_back_if_lock_refresh_fails(tmp_path, monkeypatch):
    module = setup_version(tmp_path)
    fake = types.ModuleType("worktree")
    fake.WorktreeError = RuntimeError
    fake.Repository = lambda root: types.SimpleNamespace(check=lambda **kw: None)
    monkeypatch.setitem(sys.modules, "worktree", fake)
    before = module.PACKAGE.read_bytes(), (tmp_path / "uv.lock").read_bytes()
    monkeypatch.setattr(module.subprocess, "check_output", lambda *a, **kw: b"")

    def failure(*a, **kw):
        raise subprocess.CalledProcessError(1, a[0])

    monkeypatch.setattr(module.subprocess, "run", failure)
    with pytest.raises(subprocess.CalledProcessError):
        module.bump("patch")
    assert (module.PACKAGE.read_bytes(), (tmp_path / "uv.lock").read_bytes()) == before


@pytest.mark.parametrize(
    "part,suffix", [("major", "1.0.0"), ("minor", "0.2.0"), ("patch", "0.1.1")]
)
def test_version_bump_changes_only_fork_suffix(tmp_path, monkeypatch, part, suffix):
    module = setup_version(tmp_path)
    fake = types.ModuleType("worktree")
    fake.WorktreeError = RuntimeError
    fake.Repository = lambda root: types.SimpleNamespace(check=lambda **kw: None)
    monkeypatch.setitem(sys.modules, "worktree", fake)
    monkeypatch.setattr(module.subprocess, "check_output", lambda *a, **kw: b"")

    def refresh(argv, **kw):
        assert "--offline" in argv and "--upgrade" not in argv
        (tmp_path / "uv.lock").write_text(
            '[[package]]\nname = "trackio"\nversion = "' + module.version() + '"\n'
        )

    monkeypatch.setattr(module.subprocess, "run", refresh)
    module.bump(part)
    assert module.version() == "0.45.1+visml." + suffix
    assert json.loads(module.PACKAGE.read_text())["other"] == "preserved"


def test_dynamic_editable_lock_without_version_is_supported(tmp_path):
    module = setup_version(tmp_path)
    (tmp_path / "uv.lock").write_text(
        '[[package]]\nname = "trackio"\nsource = { editable = "." }\n'
    )
    module.check(installed=False)


@pytest.mark.parametrize("port", ["0", "-1", "65536"])
def test_dev_rejects_invalid_port_before_starting_process(monkeypatch, port):
    module = load("dev")
    monkeypatch.setattr(sys, "argv", ["dev.py", "dev", "--port", port])
    assert module.main() == 1


@pytest.mark.parametrize("action", ["python", "install_backend"])
def test_shared_virtual_env_link_is_rejected(tmp_path, action):
    module = load("dev")
    module.ROOT = tmp_path
    shared = tmp_path / "other-environment"
    shared.mkdir()
    (tmp_path / ".venv").symlink_to(shared, target_is_directory=True)
    with pytest.raises(ValueError, match="symlink"):
        getattr(module, action)()
    assert shared.exists()


def test_other_checkout_editable_is_rejected(tmp_path, monkeypatch):
    module = load("dev")
    module.ROOT = tmp_path
    executable = tmp_path / ".venv/bin/python"
    executable.parent.mkdir(parents=True)
    executable.touch()
    monkeypatch.setattr(
        module.subprocess,
        "check_output",
        lambda *a, **kw: json.dumps(
            {"url": "file:///other/checkout", "dir_info": {"editable": True}}
        ),
    )
    with pytest.raises(ValueError, match="another checkout"):
        module.python()


@pytest.mark.parametrize(
    "scenario", ["other-ref", "dirty", "changed-after-ci", "clean"]
)
def test_push_gate_checks_the_pushed_snapshot(monkeypatch, scenario):
    module = load("hooks")
    calls = []
    status_calls = 0
    head = "a" * 40

    def git(*args):
        nonlocal status_calls
        if args[0] == "status":
            status_calls += 1
            return (
                b"M file"
                if scenario == "dirty"
                or (scenario == "changed-after-ci" and status_calls > 1)
                else b""
            )
        if args[1] == "HEAD":
            return head.encode()
        return ("b" * 40 if scenario == "other-ref" else head).encode()

    monkeypatch.setattr(module, "git", git)
    monkeypatch.setattr(module.subprocess, "run", lambda *a, **kw: calls.append(a))
    update = [["refs/heads/task", head, "refs/heads/task", "0" * 40]]
    if scenario == "clean":
        module.pre_push(update)
    else:
        with pytest.raises(ValueError):
            module.pre_push(update)
    assert len(calls) == (1 if scenario in ("clean", "changed-after-ci") else 0)


def test_ci_uses_shared_make_targets_and_no_upstream_jobs():
    workflows = list((REPO / ".github/workflows").glob("*.yml"))
    assert [p.name for p in workflows] == ["visml-ci.yml"]
    config = yaml.load(workflows[0].read_text(), Loader=yaml.BaseLoader)
    assert config["permissions"] == {"contents": "read"}
    commands = {
        step["run"]
        for job in config["jobs"].values()
        for step in job["steps"]
        if "run" in step
    }
    assert {
        "make install-backend",
        "make check-backend",
        "make test",
        "make install-web",
        "make check-web",
        "make test-web",
        "make build-web",
    } <= commands
    assert not (REPO / ".github/workflows/upstream").exists()


@pytest.mark.parametrize(
    "staged,expected",
    [
        ([".github/workflows/visml-ci.yml"], [["make", "check-backend"]]),
        ([".node-version"], [["make", "check-docs"], ["make", "check-web"]]),
    ],
)
def test_pre_commit_routes_workflow_and_node_version_changes(
    monkeypatch, staged, expected
):
    module = load("hooks")
    calls = []
    monkeypatch.setattr(sys, "argv", ["hooks.py", "pre-commit"])
    monkeypatch.setattr(module, "git", lambda *args: b"")
    monkeypatch.setattr(module, "validate_staged", lambda: staged)
    monkeypatch.setattr(module.subprocess, "run", lambda argv, **kw: calls.append(argv))
    assert module.main() == 0
    for command in expected:
        assert command in calls


def test_benchmark_is_opt_in_and_uses_isolated_runner(monkeypatch):
    dev = load("dev")
    calls = []
    monkeypatch.setattr(dev, "tests", calls.append)
    monkeypatch.setattr(sys, "argv", ["dev.py", "benchmark"])
    monkeypatch.delenv("BENCH_COMPARE", raising=False)
    monkeypatch.delenv("BENCH_FILTER", raising=False)
    monkeypatch.setenv("BENCH_FAIL", "median:20%")
    assert dev.main() == 1 and not calls
    monkeypatch.setenv("BENCH_COMPARE", "0001")
    assert dev.main() == 0
    assert "--benchmark-save=tracking-v3" in calls[0]
    assert "--benchmark-compare=0001" in calls[0]
    assert "--benchmark-compare-fail=median:20%" in calls[0]
    assert "--benchmark-only" in calls[0]
    assert (REPO / calls[0][0]).is_file()
    assert not Path(calls[0][0]).name.startswith("test_")
    monkeypatch.setenv("BENCH_FILTER", "rollout")
    assert dev.main() == 0
    assert "-k" in calls[1] and "rollout" in calls[1]
    assert not any(arg.startswith("--benchmark-save") for arg in calls[1])

    # Memory benchmarks use pytest-memray on a separate opt-in bench_ file.
    monkeypatch.setattr(sys, "argv", ["dev.py", "benchmark-memory"])
    monkeypatch.delenv("BENCH_FILTER", raising=False)
    assert dev.main() == 0
    assert "--memray" in calls[2]
    assert (REPO / calls[2][0]).is_file()
    assert not Path(calls[2][0]).name.startswith("test_")


def test_k6_load_suite_contracts_and_safety(tmp_path, monkeypatch):
    """Verify k6 seeder refuses ~/.vis-ml, seeds valid data for all k6 endpoints, and runner checks k6."""
    seed_spec = importlib.util.spec_from_file_location(
        "k6_seed", REPO / "benchmarks/k6/seed.py"
    )
    seed_mod = importlib.util.module_from_spec(seed_spec)
    assert seed_spec.loader is not None
    seed_spec.loader.exec_module(seed_mod)

    run_spec = importlib.util.spec_from_file_location(
        "k6_run", REPO / "benchmarks/k6/run.py"
    )
    run_mod = importlib.util.module_from_spec(run_spec)
    assert run_spec.loader is not None
    run_spec.loader.exec_module(run_mod)

    assert (REPO / "benchmarks/k6/workspace_load.js").is_file()
    with pytest.raises(ValueError, match="~/.vis-ml"):
        seed_mod._assert_isolated_dir(Path.home() / ".vis-ml")

    monkeypatch.setattr(run_mod.shutil, "which", lambda _name: None)
    with pytest.raises(ValueError, match="Grafana k6 is not installed"):
        run_mod.find_k6()

    # Seed a miniature k6 dataset and verify every HTTP & WS endpoint used by workspace_load.js.
    data_dir = (tmp_path / "k6-data").resolve()
    monkeypatch.setenv("TRACKIO_DIR", str(data_dir))
    manifest = seed_mod.seed_project(
        data_dir,
        project="bench-k6",
        runs=3,
        steps=20,
        metrics=6,
        rollout_rows=50,
        episode_rows=20,
    )
    assert len(manifest["run_ids"]) == 3

    from starlette.testclient import TestClient

    from visml.app import API, create_app

    with TestClient(create_app(lock=False, allowed_hosts=["testserver"])) as client:
        assert client.get(f"{API}/projects/bench-k6/overview").status_code == 200
        runs_resp = client.post(
            f"{API}/projects/bench-k6/runs/query", json={"limit": 50, "offset": 0}
        )
        assert runs_resp.status_code == 200 and runs_resp.json()["total"] == 3
        assert client.get(f"{API}/projects/bench-k6/metrics/catalog").status_code == 200
        assert client.get(f"{API}/projects/bench-k6/layouts/runs").status_code == 200
        assert client.get(f"{API}/projects/bench-k6/groups").status_code == 200
        m_resp = client.post(
            f"{API}/projects/bench-k6/metrics/query",
            json={
                "run_ids": manifest["run_ids"],
                "metric_keys": ["loss", "reward"],
                "max_points": 256,
            },
        )
        assert m_resp.status_code == 200 and len(m_resp.json()["series"]) == 6
        t_resp = client.post(
            f"{API}/projects/bench-k6/tables/query",
            json={
                "keys": ["rollouts"],
                "search": "cohort retention",
                "sort_by": "step",
                "descending": True,
                "limit": 10,
                "offset": 0,
            },
        )
        assert t_resp.status_code == 200 and t_resp.json()["total"] == 50
        e_resp = client.post(
            f"{API}/projects/bench-k6/episodes/query",
            json={"search": "sql", "limit": 10, "offset": 0},
        )
        assert e_resp.status_code == 200 and e_resp.json()["total"] > 0
        with client.websocket_connect(f"{API}/events") as ws:
            ws.send_json({"project": "bench-k6"})
            first = ws.receive_json()
            assert first["type"] in ("metrics.changed", "workspace.changed")
