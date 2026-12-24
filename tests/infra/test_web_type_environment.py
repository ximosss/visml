"""Frontend type checks must declare Node types instead of borrowing a parent install."""

import json
import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]


def read_json(name):
    return json.loads((REPO / "web" / name).read_text())


def test_node_types_are_an_explicit_frozen_development_dependency():
    package = read_json("package.json")
    lock = read_json("package-lock.json")["packages"]
    version = package["devDependencies"]["@types/node"]
    assert re.fullmatch(r"22\.\d+\.\d+", version), "Pin the supported Node 22 types"
    assert lock[""]["devDependencies"]["@types/node"] == version
    assert lock["node_modules/@types/node"]["version"] == version
    assert lock["node_modules/@types/node"]["dev"] is True


def test_browser_and_vite_node_type_checks_are_both_required():
    browser = read_json("tsconfig.json")
    node = read_json("tsconfig.node.json")
    tests_cfg = read_json("tsconfig.tests.json")
    assert browser["include"] == ["src"]
    assert browser["compilerOptions"]["types"] == ["vite/client"]
    assert node["extends"] == "./tsconfig.json"
    assert node["include"] == [
        "vite.config.ts",
        "vitest.config.ts",
        "playwright.config.ts",
        "playwright.perf.config.ts",
    ]
    assert node["compilerOptions"]["types"] == ["node"]
    # Even if an enclosing checkout has @types/node, it cannot hide a missing local one.
    assert node["compilerOptions"]["typeRoots"] == ["./node_modules/@types"]
    assert tests_cfg["extends"] == "./tsconfig.json"
    assert tests_cfg["compilerOptions"]["typeRoots"] == ["./node_modules/@types"]
    compiler = "node node_modules/typescript-compiler/bin/tsc --noEmit"
    assert read_json("package.json")["scripts"]["typecheck"] == (
        f"{compiler} && {compiler} -p tsconfig.node.json && {compiler} -p tsconfig.tests.json"
    )
    assert read_json("tsconfig.test.json")["compilerOptions"]["types"] == []
