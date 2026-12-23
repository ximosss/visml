"""Guard clean public repository layout, Skill parity, and runtime packaging."""

import importlib.util
import sys
import tomllib
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]


def test_canonical_docs_and_clean_root_layout():
    for doc in (
        "README.md",
        "README.zh-CN.md",
        "AGENTS.md",
        "CLAUDE.md",
        "CONTRIBUTING.md",
        "SECURITY.md",
        "docs/ARCHITECTURE.md",
        "docs/USAGE.md",
        "docs/DEVELOPMENT.md",
        "tests/README.md",
    ):
        assert (ROOT / doc).is_file(), doc
    for removed in (
        "PRD.md",
        "DESIGN.md",
        "BACKEND_ARCHITECTURE.md",
        "BACKEND_STATUS.md",
        "agent-profiles.example.json",
        "archive",
        "tools",
        "docs/assets",
        "docs/source",
        "docs/upstream",
        "docs/status",
        "docs/product",
        "examples",
        "contrib",
        "autonomous-experiments",
    ):
        assert not (ROOT / removed).exists(), removed


def test_agent_skill_copies_stay_in_sync_and_retired_legacy_tests_removed():
    repo_skill = ROOT / ".agents/skills/visml/SKILL.md"
    pkg_skill = ROOT / "visml/skill/SKILL.md"
    assert repo_skill.is_file() and pkg_skill.is_file()
    assert repo_skill.read_text(encoding="utf-8") == pkg_skill.read_text(
        encoding="utf-8"
    )
    for retired in (
        "web/tests/research.browser.cjs",
        "web/tests/demo.test.cjs",
        "web/tests/bird.browser.cjs",
        "tests/visml/test_research.py",
    ):
        assert not (ROOT / retired).exists(), retired


@pytest.mark.parametrize("staged", [["docs/ARCHITECTURE.md"], []])
def test_docs_only_or_deletion_only_commits_run_link_gate(monkeypatch, staged):
    spec = importlib.util.spec_from_file_location(
        "layout_hooks", ROOT / "scripts/hooks.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    calls = []
    monkeypatch.setattr(sys, "argv", ["hooks.py", "pre-commit"])
    monkeypatch.setattr(module, "git", lambda *args: b"")
    monkeypatch.setattr(module, "validate_staged", lambda: staged)
    monkeypatch.setattr(module.subprocess, "run", lambda argv, **kw: calls.append(argv))
    assert module.main() == 0
    assert ["make", "check-docs"] in calls


def test_runtime_packaging_and_license_remain_in_place():
    for name in [
        "README.md",
        "LICENSE",
        "SECURITY.md",
        "MANIFEST.in",
        "hatch_build.py",
        "trackio/__init__.py",
        "trackio/sqlite_storage.py",
        "trackio/package.json",
        "trackio/frontend/package.json",
    ]:
        assert (ROOT / name).is_file(), name
    assert (ROOT / "trackio/frontend_templates").is_dir()
    project = tomllib.loads((ROOT / "pyproject.toml").read_text())
    assert project["project"]["readme"] == "README.md"
    assert project["tool"]["hatch"]["version"]["path"] == "trackio/package.json"
    assert project["tool"]["hatch"]["build"]["targets"]["wheel"]["packages"] == [
        "trackio",
        "visml",
    ]
    assert project["project"]["urls"]["homepage"] == "https://github.com/ximosss/visml"
    assert (
        project["project"]["urls"]["repository"] == "https://github.com/ximosss/visml"
    )
