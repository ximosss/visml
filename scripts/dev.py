"""Fixed local/CI entry points. Bootstrap commands need only Python's stdlib."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parents[1]
BACKEND_PATHS = [
    "visml",
    "tests/visml",
    "tests/infra",
    "benchmarks/ci_perf_guard.py",
    "benchmarks/real_training/harness.py",
    "benchmarks/k6/seed.py",
    "benchmarks/k6/run.py",
    "web/e2e/server.py",
    "scripts/dev.py",
    "scripts/worktree.py",
    "scripts/hooks.py",
    "scripts/version.py",
    "scripts/check_docs.py",
]
REGRESSION_TESTS = [
    "tests/unit",
    "tests/visml",
    "tests/infra",
]


def run(
    argv: list[str | Path], *, env: dict[str, str] | None = None, cwd: Path = ROOT
) -> None:
    subprocess.run([str(x) for x in argv], cwd=cwd, env=env, check=True)


def uv() -> str:
    command = shutil.which("uv") or str(Path.home() / ".local/bin/uv")
    if not Path(command).is_file():
        raise ValueError("Install uv and add it to PATH (or ~/.local/bin/uv) first")
    return command


def python() -> Path:
    if (ROOT / ".venv").is_symlink():
        raise ValueError("A worktree must not share a symlinked .venv")
    path = ROOT / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if not path.is_file():
        raise ValueError(
            "This worktree has no usable Python environment; run make install-backend"
        )
    metadata = subprocess.check_output(
        [
            path,
            "-c",
            "from importlib.metadata import distribution, PackageNotFoundError\n"
            'try: print(distribution("trackio").read_text("direct_url.json") or "{}")\n'
            'except PackageNotFoundError: print("{}")',
        ],
        cwd=ROOT,
        text=True,
    )
    direct = json.loads(metadata)
    location = urlparse(direct.get("url", ""))
    if not (
        location.scheme == "file"
        and location.netloc in ("", "localhost")
        and direct.get("dir_info", {}).get("editable")
        and Path(unquote(location.path)).resolve() == ROOT
    ):
        raise ValueError(
            "Editable install belongs to another checkout or is missing; run make install-backend here"
        )
    return path


def backend(*args: str) -> None:
    run([python(), "-m", *args])


def node_check() -> None:
    if not shutil.which("npm") or not shutil.which("node"):
        raise ValueError(
            "Install Node.js from .node-version (or supported Node 24) and npm first"
        )
    value = subprocess.check_output(
        ["node", "-p", "process.versions.node"], text=True
    ).strip()
    parts = tuple(int(v) for v in value.split(".")[:2])
    if not ((parts[0] == 22 and parts[1] >= 13) or parts[0] == 24):
        raise ValueError(f"Unsupported Node {value}; use .node-version or Node 24.x")


def web(command: str) -> None:
    node_check()
    run(["npm", "run", command], cwd=ROOT / "web")


def install_backend() -> None:
    if (ROOT / ".venv").is_symlink():
        raise ValueError(
            "Refusing to replace a shared/symlinked .venv; give this worktree its own environment"
        )
    env = {**os.environ, "SKIP_FRONTEND_BUILD": "1"}
    # Each worktree owns its editable install. Never reuse another checkout's .venv.
    env.pop("UV_PROJECT_ENVIRONMENT", None)
    run(
        [
            uv(),
            "sync",
            "--frozen",
            "--reinstall-package",
            "trackio",
            "--python",
            (ROOT / ".python-version").read_text().strip(),
            "--extra",
            "vis-test",
            "--extra",
            "spaces",
        ],
        env=env,
    )


def check_backend() -> None:
    run([uv(), "lock", "--check", "--offline"])
    backend("ruff", "format", "--check", *BACKEND_PATHS)
    backend("ruff", "check", *BACKEND_PATHS)
    backend("mypy")
    run([python(), "scripts/version.py", "check"])
    run([python(), "scripts/check_docs.py"])


def test_environment(directory: str) -> dict[str, str]:
    # Do not forward SDK endpoints, credentials, mode overrides or future SDK knobs.
    # HF_HUB_OFFLINE alone does not block Trackio's self-hosted HTTP transport.
    prefixes = ("TRACKIO_", "VISML_", "WANDB_", "GIT_")
    blocked = {
        "SPACE_ID",
        "SPACE_HOST",
        "SYSTEM",
        "HF_TOKEN",
        "HF_TOKEN_PATH",
        "HF_ENDPOINT",
        "HUGGING_FACE_HUB_TOKEN",
        "HUGGINGFACE_HUB_TOKEN",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    }
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith(prefixes) and key not in blocked
    }
    env.update(
        TRACKIO_DIR=str(Path(directory).resolve()),
        HF_HUB_OFFLINE="1",
        NO_PROXY="*",
        no_proxy="*",
    )
    if os.name != "nt":
        # Resolve OS temp symlinks (e.g. macOS /var -> /private/var) so strict
        # symlink-free data-directory checks pass in local test runs.
        env["TMPDIR"] = str(Path(tempfile.gettempdir()).resolve())
    return env


def perf_port_from_e2e(e2e_port: int) -> int:
    return e2e_port + 10 if e2e_port <= 65525 else e2e_port - 10


def e2e_environment() -> dict[str, str]:
    """Sanitized environment for Playwright E2E runs with worktree-isolated default port."""
    import hashlib

    blocked_prefixes = ("TRACKIO_", "WANDB_", "GIT_")
    blocked = {
        "SPACE_ID",
        "SPACE_HOST",
        "SYSTEM",
        "HF_TOKEN",
        "HF_TOKEN_PATH",
        "HF_ENDPOINT",
        "HUGGING_FACE_HUB_TOKEN",
        "HUGGINGFACE_HUB_TOKEN",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    }
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith(blocked_prefixes)
        and not (
            key.startswith("VISML_")
            and not key.startswith(("VISML_E2E_", "VISML_PERF_"))
        )
        and key not in blocked
    }
    env.update(
        HF_HUB_OFFLINE="1",
        NO_PROXY="*",
        no_proxy="*",
    )
    if os.name != "nt":
        env["TMPDIR"] = str(Path(tempfile.gettempdir()).resolve())
    if not env.get("VISML_E2E_PORT"):
        branch = subprocess.check_output(
            ["git", "branch", "--show-current"], cwd=ROOT, text=True
        ).strip()
        default_port = (
            17869
            if branch == "main"
            else 28000
            + int(hashlib.sha256(str(ROOT).encode()).hexdigest()[:8], 16) % 10000
        )
        env["VISML_E2E_PORT"] = str(default_port)
    return env


def tests(paths: list[str]) -> None:
    with tempfile.TemporaryDirectory(
        prefix="visml-test-", dir=str(Path(tempfile.gettempdir()).resolve())
    ) as directory:
        run([python(), "-m", "pytest", *paths, "-q"], env=test_environment(directory))


def clean() -> None:
    for relative in (
        ".venv",
        "web/node_modules",
        "web/dist",
        "web/.test-build",
        "web/playwright-report",
        "web/test-results",
        ".hypothesis",
        ".pytest_cache",
        ".ruff_cache",
        ".mypy_cache",
    ):
        path = ROOT / relative
        if path.is_symlink():
            path.unlink()
        elif path.is_dir():
            shutil.rmtree(path)
    for directory, children, _ in os.walk(ROOT, followlinks=False):
        children[:] = [
            name
            for name in children
            if name not in (".git", ".worktrees", ".local", ".venv", "node_modules")
        ]
        if "__pycache__" in children:
            path = Path(directory) / "__pycache__"
            if path.is_symlink():
                path.unlink()
            else:
                shutil.rmtree(path)
            children.remove("__pycache__")
    print(
        "Removed regenerable environments/build/cache only; .local data was preserved"
    )


def development_branch() -> str:
    from worktree import Repository, WorktreeError

    try:
        repo = Repository(ROOT)
        repo.check()
    except WorktreeError as error:
        raise ValueError(str(error)) from error
    return subprocess.check_output(
        ["git", "branch", "--show-current"], cwd=ROOT, text=True
    ).strip()


def dev_web(port: int | None) -> None:
    node_check()
    import hashlib

    branch = development_branch()
    default = (
        5173
        if branch == "main"
        else 38000 + int(hashlib.sha256(str(ROOT).encode()).hexdigest()[:8], 16) % 20000
    )
    run(
        [
            "npm",
            "run",
            "dev",
            "--",
            "--host",
            "127.0.0.1",
            "--port",
            str(port or default),
            "--strictPort",
        ],
        cwd=ROOT / "web",
        env={
            **os.environ,
            "VISML_API_TARGET": os.environ.get("VISML_API_TARGET")
            or f"http://127.0.0.1:{7861 if branch == 'main' else 18000 + int(hashlib.sha256(str(ROOT).encode()).hexdigest()[:8], 16) % 20000}",
        },
    )


def dev(port: int | None, data_dir: str | None) -> None:
    import hashlib

    branch = development_branch()
    # Main retains the documented default; task worktrees get stable, isolated defaults.
    default_port = (
        7861
        if branch == "main"
        else 18000 + int(hashlib.sha256(str(ROOT).encode()).hexdigest()[:8], 16) % 20000
    )
    directory = Path(data_dir).expanduser() if data_dir else ROOT / ".local/data"
    env = {**os.environ, "VISML_URL": f"http://127.0.0.1:{port or default_port}"}
    print(
        f"Development data: {directory.resolve()} | port: {port or default_port}",
        flush=True,
    )
    run(
        [
            python(),
            "-m",
            "visml.cli",
            "--data-dir",
            directory,
            "serve",
            "--port",
            str(port or default_port),
        ],
        env=env,
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "command",
        choices=[
            "install-backend",
            "install-web",
            "check-backend",
            "check-web",
            "test",
            "test-backend",
            "test-real-env",
            "benchmark",
            "benchmark-ci",
            "benchmark-memory",
            "benchmark-load",
            "benchmark-web",
            "test-web",
            "test-e2e",
            "build-web",
            "format",
            "dev",
            "dev-web",
            "ci",
            "clean",
            "version-bump",
        ],
    )
    parser.add_argument("--port", type=int, default=os.environ.get("PORT") or None)
    parser.add_argument("--data-dir", default=os.environ.get("DATA_DIR") or None)
    args = parser.parse_args()
    try:
        if args.port is not None and not 1 <= args.port <= 65535:
            raise ValueError("PORT must be an integer from 1 to 65535")
        if args.command == "install-backend":
            install_backend()
        elif args.command == "install-web":
            node_check()
            run(["npm", "ci", "--include=dev"], cwd=ROOT / "web")
        elif args.command == "check-backend":
            check_backend()
        elif args.command == "check-web":
            web("lint")
            web("typecheck")
        elif args.command == "test":
            tests(REGRESSION_TESTS)
        elif args.command == "test-backend":
            tests(["tests/visml", "tests/infra"])
        elif args.command == "test-real-env":
            run([python(), "benchmarks/real_training/harness.py"])
        elif args.command == "benchmark":
            options = [
                "tests/visml/bench_tracking.py",
                "--benchmark-only",
                "--benchmark-storage=.local/benchmarks",
            ]
            bench_filter = os.environ.get("BENCH_FILTER")
            if bench_filter:
                options.extend(["-k", bench_filter])
            else:
                options.extend(
                    [
                        "--benchmark-save=tracking-v3",
                        "--benchmark-save-data",
                    ]
                )
            baseline = os.environ.get("BENCH_COMPARE")
            if baseline:
                options.append(f"--benchmark-compare={baseline}")
            if limit := os.environ.get("BENCH_FAIL"):
                if not baseline:
                    raise ValueError("BENCH_FAIL requires BENCH_COMPARE")
                options.append(f"--benchmark-compare-fail={limit}")
            tests(options)
        elif args.command == "benchmark-ci":
            run([python(), "benchmarks/ci_perf_guard.py"])
        elif args.command == "benchmark-memory":
            if os.name == "nt":
                raise ValueError(
                    "pytest-memray memory benchmarks require Linux or macOS"
                )
            options = ["tests/visml/bench_memory.py", "--memray"]
            if bench_filter := os.environ.get("BENCH_FILTER"):
                options.extend(["-k", bench_filter])
            tests(options)
        elif args.command == "benchmark-load":
            run([python(), "benchmarks/k6/run.py"])
        elif args.command == "benchmark-web":
            python()
            web("build")
            node_check()
            env = e2e_environment()
            if not env.get("VISML_PERF_PORT"):
                env["VISML_PERF_PORT"] = str(
                    perf_port_from_e2e(int(env["VISML_E2E_PORT"]))
                )
            run(["npm", "run", "test:perf"], cwd=ROOT / "web", env=env)
        elif args.command == "test-web":
            web("test")
        elif args.command == "test-e2e":
            python()
            web("build")
            node_check()
            run(["npm", "run", "test:e2e"], cwd=ROOT / "web", env=e2e_environment())
        elif args.command == "build-web":
            web("build")
        elif args.command == "format":
            backend("ruff", "format", *BACKEND_PATHS)
        elif args.command == "dev":
            dev(args.port, args.data_dir)
        elif args.command == "dev-web":
            dev_web(args.port)
        elif args.command == "clean":
            clean()
        elif args.command == "version-bump":
            run(
                [
                    python(),
                    "scripts/version.py",
                    "bump",
                    os.environ.get("PART", "patch"),
                ]
            )
        elif args.command == "ci":
            check_backend()
            tests(REGRESSION_TESTS)
            web("lint")
            web("typecheck")
            web("test")
            web("build")
        return 0
    except KeyboardInterrupt:
        return 130
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        print(f"visml: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
