#!/usr/bin/env python3
"""Check owned Markdown's local link targets, offline (not heading anchors).

Supports inline links/images and full, collapsed and defined shortcut references.
This is deliberately not a Markdown renderer: HTML links and upstream documentation
build syntax are outside the owned-document contract. No network requests are made.
"""

from __future__ import annotations

import argparse
import re
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import unquote, urlsplit

DOCUMENTS = (
    "README.md",
    "AGENTS.md",
    "CLAUDE.md",
    "CONTRIBUTING.md",
    "SECURITY.md",
    "docs/README.md",
    "docs/assets/chat-images/README.md",
    "docs/upstream/README.md",
    "archive/upstream/README.md",
    "tests/README.md",
    ".github/workflows/upstream/README.md",
)
DOCUMENT_DIRECTORIES = tuple(
    f"docs/{name}" for name in ("product", "design", "status", "development", "guides")
)
_ESCAPE = re.compile(r"\\([!\"#$%&'()*+,\-./:;<=>?@\[\]\\^_`{|}~])")


@dataclass(frozen=True)
class Diagnostic:
    file: Path
    line: int
    reason: str

    def __str__(self) -> str:
        return f"{self.file}:{self.line}: {self.reason}"


def _mask_code(text: str) -> str:
    """Blank code while preserving offsets/newlines for accurate diagnostics."""
    lines = text.splitlines(keepends=True)
    fence_char = ""
    fence_size = 0
    for index, line in enumerate(lines):
        opening = re.match(r" {0,3}(`{3,}|~{3,})(.*)", line)
        if fence_char:
            lines[index] = re.sub(r"[^\r\n]", " ", line)
            if re.fullmatch(
                rf" {{0,3}}{re.escape(fence_char)}{{{fence_size},}}[ \t]*",
                line.strip("\r\n"),
            ):
                fence_char = ""
        elif opening and not (opening[1][0] == "`" and "`" in opening[2]):
            fence_char, fence_size = opening[1][0], len(opening[1])
            lines[index] = re.sub(r"[^\r\n]", " ", line)
    text = "".join(lines)
    # Code spans close only with a backtick run of exactly the opening length.
    runs = list(re.finditer(r"`+", text))
    chars = list(text)
    index = 0
    while index < len(runs):
        opening = runs[index]
        # An escaped backtick is not an opener.
        backslashes = len(text[: opening.start()]) - len(
            text[: opening.start()].rstrip("\\")
        )
        if backslashes % 2:
            index += 1
            continue
        closing = next(
            (j for j in range(index + 1, len(runs)) if runs[j][0] == opening[0]),
            None,
        )
        if closing is None:
            index += 1
            continue
        for pos in range(opening.start(), runs[closing].end()):
            if chars[pos] not in "\r\n":
                chars[pos] = " "
        index = closing + 1
    return "".join(chars)


def _closing(text: str, start: int, left: str, right: str) -> int | None:
    depth = 1
    pos = start + 1
    while pos < len(text):
        if text[pos] == "\\":
            pos += 2
            continue
        if text[pos] == left:
            depth += 1
        elif text[pos] == right:
            depth -= 1
            if depth == 0:
                return pos
        pos += 1
    return None


def _inline_closing(text: str, start: int) -> int | None:
    """Balance parentheses, except inside angle destinations or quoted titles."""
    depth = 1
    pos = start + 1
    while pos < len(text):
        char = text[pos]
        if char == "\\":
            pos += 2
            continue
        if char == "<" or (char in "\"'" and depth == 1 and text[pos - 1].isspace()):
            delimiter = ">" if char == "<" else char
            pos += 1
            while pos < len(text) and text[pos] != delimiter:
                pos += 2 if text[pos] == "\\" else 1
            if pos == len(text):
                return None
        elif char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
            if depth == 0:
                return pos
        pos += 1
    return None


def _destination(text: str) -> str:
    """Read a destination and optional quoted/parenthesized Markdown title."""
    text = text.strip()
    if text.startswith("<"):
        end = re.search(r"(?<!\\)>", text)
        if end is None:
            raise ValueError("unclosed angle-bracket link destination")
        target, tail = text[1 : end.start()], text[end.end() :]
    else:
        depth = 0
        pos = 0
        while pos < len(text):
            char = text[pos]
            if char == "\\" and pos + 1 < len(text):
                pos += 2
                continue
            if char.isspace() and depth == 0:
                break
            if char == "(":
                depth += 1
            elif char == ")":
                depth -= 1
            if depth < 0:
                raise ValueError("unbalanced link destination")
            pos += 1
        if depth:
            raise ValueError("unbalanced link destination")
        target, tail = text[:pos], text[pos:]
    if tail and not re.fullmatch(
        r"""\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^)\\])*\))\s*""",
        tail,
        re.DOTALL,
    ):
        raise ValueError("invalid link destination/title (encode spaces or use <...>)")
    return _ESCAPE.sub(r"\1", target)


def _label(text: str) -> str:
    return " ".join(_ESCAPE.sub(r"\1", text).split()).casefold()


def _links(text: str) -> tuple[list[tuple[int, str]], list[tuple[int, str]]]:
    """Return (line, destination) links and explicit syntax/reference errors."""
    text = _mask_code(text)
    references: dict[str, str] = {}
    links: list[tuple[int, str]] = []
    errors: list[tuple[int, str]] = []
    lines = text.splitlines(keepends=True)
    for index, source_line in enumerate(lines):
        definition = re.match(r" {0,3}\[([^\]\n]+)\]:[ \t]*(.*)", source_line)
        if definition:
            try:
                target = _destination(definition[2])
                references.setdefault(_label(definition[1]), target)
                links.append((index + 1, target))
            except ValueError as exc:
                errors.append((index + 1, str(exc)))
            lines[index] = re.sub(r"[^\r\n]", " ", source_line)
    text = "".join(lines)
    pos = 0
    while pos < len(text):
        if text[pos] == "\\":
            pos += 2
            continue
        if text[pos] != "[":
            pos += 1
            continue
        end = _closing(text, pos, "[", "]")
        if end is None:
            pos += 1
            continue
        line = text.count("\n", 0, pos) + 1
        label = _label(text[pos + 1 : end])
        after = end + 1
        if text[after : after + 1] == "(":
            close = _inline_closing(text, after)
            if close is None:
                errors.append((line, "unclosed inline link destination"))
            else:
                try:
                    links.append((line, _destination(text[after + 1 : close])))
                except ValueError as exc:
                    errors.append((line, str(exc)))
                after = close + 1
        elif text[after : after + 1] == "[":
            close = _closing(text, after, "[", "]")
            if close is None:
                errors.append((line, "unclosed reference label"))
            else:
                reference = _label(text[after + 1 : close]) or label
                if reference not in references:
                    errors.append((line, f"undefined link reference: {reference!r}"))
                # Definitions are checked once, at their own line.
                after = close + 1
        # Shortcut references, if defined, are checked at their definition too.
        pos = after
    return links, errors


def _target_error(root: Path, document: Path, target: str) -> str | None:
    try:
        url = urlsplit(target)
        if url.scheme or url.netloc or not url.path:
            return None
        decoded = unquote(url.path, errors="strict")
        resolved = (document.parent / decoded).resolve()
        if not resolved.is_relative_to(root):
            return f"link target escapes repository: {target!r}"
        if not resolved.exists():
            return f"missing local link target: {target!r}"
    except (OSError, ValueError, UnicodeError, RuntimeError) as exc:
        return f"invalid link target {target!r}: {exc}"
    return None


def check_documents(
    root: Path, documents: Iterable[str | Path] | None = None
) -> list[Diagnostic]:
    """Check selected sources; relative source paths are relative to root.

    With no explicit sources, only the owned-document allowlist is scanned.
    Missing/unreadable sources and malformed supported links are failures.
    Symlinks are resolved before enforcing repository containment.
    """
    root = Path(root).resolve()
    diagnostics: list[Diagnostic] = []
    if documents is None:
        sources = [root / name for name in DOCUMENTS]
        for name in DOCUMENT_DIRECTORIES:
            directory = root / name
            if not directory.is_dir():
                diagnostics.append(
                    Diagnostic(Path(name), 1, "missing document directory")
                )
            else:
                sources.extend(sorted(directory.rglob("*.md")))
    else:
        sources = [root / document for document in documents]
    for source in dict.fromkeys(sources):
        display = source.relative_to(root) if source.is_relative_to(root) else source
        try:
            if not source.resolve().is_relative_to(root):
                diagnostics.append(Diagnostic(display, 1, "source escapes repository"))
                continue
            text = source.read_text(encoding="utf-8")
        except (OSError, ValueError, UnicodeError, RuntimeError) as exc:
            diagnostics.append(Diagnostic(display, 1, f"cannot read source: {exc}"))
            continue
        links, errors = _links(text)
        diagnostics.extend(Diagnostic(display, line, reason) for line, reason in errors)
        for line, target in links:
            reason = _target_error(root, source, target)
            if reason:
                diagnostics.append(Diagnostic(display, line, reason))
    return diagnostics


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--root", type=Path, default=Path(__file__).resolve().parents[1]
    )
    args = parser.parse_args(argv)
    diagnostics = check_documents(args.root)
    for diagnostic in diagnostics:
        print(diagnostic)
    if diagnostics:
        print(f"Documentation check failed: {len(diagnostics)} error(s).")
        return 1
    print("Owned documentation local targets exist (anchors/network not checked).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
