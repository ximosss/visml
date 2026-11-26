"""Offline tests for the owned-document link checker."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest

from scripts.check_docs import (
    DOCUMENT_DIRECTORIES,
    DOCUMENTS,
    check_documents,
    main,
)


def put(root: Path, name: str, text: str = "") -> Path:
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def owned_tree(root: Path) -> None:
    for name in DOCUMENTS:
        put(root, name)
    for name in DOCUMENT_DIRECTORIES:
        (root / name).mkdir(parents=True, exist_ok=True)


def test_relative_links_images_encoding_and_titles(tmp_path: Path) -> None:
    put(tmp_path, "assets/图 space(1).png")
    put(tmp_path, "docs/other.md")
    put(tmp_path, "assets/open(.png")
    put(
        tmp_path,
        "docs/page.md",
        "[other](other.md?view=1#not-an-anchor)\n"
        '![图](../assets/%E5%9B%BE%20space%281%29.png "caption")\n'
        "[angle](<../assets/图 space(1).png>)\n"
        '[title](other.md "caption with ) and (")\n'
        "[unbalanced angle filename](<../assets/open(.png>)\n"
        r"[escaped](../assets/图\ space\(1\).png)".replace(r"\ ", "%20")
        + "\n[directory](../assets/)\n[self]()\n",
    )
    assert check_documents(tmp_path, ["docs/page.md"]) == []


def test_missing_target_reports_source_and_line(tmp_path: Path) -> None:
    put(tmp_path, "docs/page.md", "# Heading\n\n![missing](missing.png#ignored)\n")
    errors = check_documents(tmp_path, ["docs/page.md"])
    assert len(errors) == 1
    assert str(errors[0]).startswith("docs/page.md:3: missing local link target:")
    assert "missing.png#ignored" in errors[0].reason


@pytest.mark.parametrize("target", ["../outside.md", "%2e%2e/outside.md"])
def test_escaping_repository_is_error(tmp_path: Path, target: str) -> None:
    put(tmp_path, "page.md", f"[escape]({target})")
    errors = check_documents(tmp_path, ["page.md"])
    assert len(errors) == 1
    assert "escapes repository" in errors[0].reason


def test_absolute_and_symlink_escape(tmp_path: Path) -> None:
    root = tmp_path / "repo"
    outside = put(tmp_path, "outside.md")
    put(root, "page.md", f"[absolute]({outside})\n[symlink](alias.md)")
    (root / "alias.md").symlink_to(outside)
    errors = check_documents(root, ["page.md"])
    assert len(errors) == 2
    assert all("escapes repository" in error.reason for error in errors)


def test_code_examples_are_ignored_and_line_numbers_preserved(tmp_path: Path) -> None:
    put(
        tmp_path,
        "page.md",
        "`[inline](absent)` and ``a ` [example](absent)``\n"
        "```markdown\n[example](absent)\n~~~\n```\n"
        "  ~~~~\n![example](absent)\n~~~\n  ~~~~\n"
        "`multi\n[example](absent)\nline`\n"
        r"\[escaped](absent)"
        "\n[real](absent)\n",
    )
    errors = check_documents(tmp_path, ["page.md"])
    assert len(errors) == 1
    assert errors[0].line == 14


@pytest.mark.parametrize(
    "target",
    [
        "https://example.invalid/missing",
        "http://example.invalid/",
        "//example.invalid/file",
        "mailto:someone@example.invalid",
        "vis:run/123",
        "vis://run/123",
        "mlsweep:实验/run/val_loss@20000",
        "data:image/png;base64,AAAA",
        "#missing-heading",
        "?view=1#fragment",
    ],
)
def test_external_custom_schemes_and_fragments(tmp_path: Path, target: str) -> None:
    put(tmp_path, "page.md", f"[not fetched]({target})")
    assert check_documents(tmp_path, ["page.md"]) == []


def test_reference_links_and_images(tmp_path: Path) -> None:
    put(tmp_path, "assets/space name.png")
    put(
        tmp_path,
        "page.md",
        "[full][Picture]\n![collapsed][]\n[shortcut]\n[ordinary prose]\n"
        '[picture]: assets/space%20name.png "caption"\n'
        "[collapsed]: <assets/space name.png>\n"
        "[shortcut]: assets/space%20name.png\n",
    )
    assert check_documents(tmp_path, ["page.md"]) == []


def test_broken_and_undefined_references(tmp_path: Path) -> None:
    put(tmp_path, "page.md", "[full][bad]\n![image][unknown]\n[bad]: absent.png\n")
    errors = check_documents(tmp_path, ["page.md"])
    assert {(error.line, error.reason.split(":")[0]) for error in errors} == {
        (2, "undefined link reference"),
        (3, "missing local link target"),
    }


@pytest.mark.parametrize(
    "text",
    [
        "[bad](unclosed",
        "[bad](<unclosed)",
        "[bad](has unencoded spaces.md)",
        "[bad]: <unclosed\n",
        "[bad](%FF.md)",
        "[bad](http://[malformed)",
    ],
)
def test_parse_and_url_errors_are_not_silently_passed(
    tmp_path: Path, text: str
) -> None:
    put(tmp_path, "page.md", text)
    assert check_documents(tmp_path, ["page.md"])


def test_missing_and_unreadable_source(tmp_path: Path) -> None:
    errors = check_documents(tmp_path, ["missing.md"])
    assert len(errors) == 1
    assert "cannot read source" in errors[0].reason
    path = put(tmp_path, "bad.md")
    path.write_bytes(b"\xff")
    assert "cannot read source" in check_documents(tmp_path, [path])[0].reason


def test_default_allowlist_is_recursive_but_excludes_upstream(tmp_path: Path) -> None:
    owned_tree(tmp_path)
    for name in (
        "docs/source/index.md",
        "docs/upstream/CHANGELOG.md",
        "archive/upstream/plans/old.md",
        "unowned.md",
    ):
        put(tmp_path, name, "[historical syntax](not-present)")
    put(tmp_path, "docs/guides/nested/page.md", "[broken](absent)")
    errors = check_documents(tmp_path)
    assert len(errors) == 1
    assert errors[0].file == Path("docs/guides/nested/page.md")
    (tmp_path / "README.md").unlink()
    assert any(
        error.file == Path("README.md") and "cannot read source" in error.reason
        for error in check_documents(tmp_path)
    )


def test_cli_exit_codes_and_diagnostics(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    owned_tree(tmp_path)
    assert main(["--root", str(tmp_path)]) == 0
    assert "anchors/network not checked" in capsys.readouterr().out
    put(tmp_path, "README.md", "\n[broken](absent)")
    script = Path(__file__).resolve().parents[2] / "scripts/check_docs.py"
    result = subprocess.run(
        [sys.executable, str(script), "--root", str(tmp_path)],
        cwd=tmp_path.parent,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    assert "README.md:2: missing local link target" in result.stdout
    assert not result.stderr
