"""Keep documentation ownership clear without relocating runtime dependencies."""

import importlib.util
import sys
import tomllib
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]


def test_owned_documents_have_one_canonical_classified_location():
    moved = {
        "PRD.md": "docs/product/PRD.md",
        "DESIGN.md": "docs/design/DESIGN.md",
        "BACKEND_ARCHITECTURE.md": "docs/design/BACKEND_ARCHITECTURE.md",
        "BACKEND_STATUS.md": "docs/status/BACKEND_STATUS.md",
        "DEVELOPMENT.md": "docs/development/DEVELOPMENT.md",
        "RELEASE.md": "docs/development/RELEASE.md",
        "UPSTREAM.md": "docs/development/UPSTREAM.md",
        "README_VISML.md": "docs/guides/BACKEND.md",
        "CHANGELOG.md": "docs/upstream/CHANGELOG.md",
    }
    for old, new in moved.items():
        assert not (ROOT / old).exists(), old
        assert (ROOT / new).is_file(), new
    assert not (ROOT / "chat-images").exists()
    assert (ROOT / "docs/assets/chat-images/chip-impatiens/pasted").is_dir()
    assert (ROOT / "docs/design/ARCHITECTURE.md").is_file()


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
        "tests/visml/test_research.py",
    ):
        assert not (ROOT / retired).exists(), retired


def test_retired_release_tooling_is_grouped_and_not_an_active_root_project():
    base = ROOT / "archive/upstream/release-tooling"
    for name in [
        ".changeset",
        "package.json",
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
        "build_pypi.sh",
    ]:
        assert not (ROOT / name).exists(), name
        assert (base / name).exists(), name
    assert not (base / "build_pypi.sh").stat().st_mode & 0o111
    assert not (ROOT / "plans").exists()
    assert (
        ROOT / "archive/upstream/plans/issue-491-custom-frontends-plan.md"
    ).is_file()
    assert not (ROOT / ".cursor/commands/validate-examples.md").exists()
    assert (ROOT / "archive/upstream/cursor-commands/validate-examples.md").is_file()


@pytest.mark.parametrize("staged", [["docs/product/PRD.md"], []])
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


def test_runtime_packaging_license_and_upstream_references_remain_in_place():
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
        "docs/source/storage_schema.md",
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
