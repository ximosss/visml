"""Self-contained runner for the Grafana k6 HTTP+WS concurrency benchmark."""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
K6_SCRIPT = Path(__file__).resolve().parent / "workspace_load.js"
SEED_SCRIPT = Path(__file__).resolve().parent / "seed.py"


def find_k6() -> str:
    binary = shutil.which("k6")
    if not binary:
        raise ValueError(
            "Grafana k6 is not installed. Install it first (e.g. `brew install k6` "
            "on macOS or see https://grafana.com/docs/k6/latest/set-up/install-k6/) "
            "and re-run `make benchmark-load`."
        )
    return binary


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def wait_for_health(base_url: str, *, timeout_s: float = 20.0) -> None:
    deadline = time.monotonic() + timeout_s
    health_url = f"{base_url}/api/vis/v1/health"
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(health_url, timeout=1.0) as resp:
                if resp.status == 200:
                    return
        except (OSError, urllib.error.URLError):
            time.sleep(0.1)
    raise TimeoutError(f"Vis-ML server did not become healthy at {health_url}")


def _terminate(proc: subprocess.Popen | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=5)


def run_load_benchmark(python_exe: Path) -> int:
    k6_bin = find_k6()
    port = free_port()
    base_url = f"http://127.0.0.1:{port}"
    ws_url = f"ws://127.0.0.1:{port}"
    summary_dir = ROOT / ".local/benchmarks"
    summary_dir.mkdir(parents=True, exist_ok=True)
    summary_file = summary_dir / "k6-workspace-summary.json"
    live_writer = os.environ.get("K6_LIVE_WRITER", "1") != "0"

    with tempfile.TemporaryDirectory(
        prefix="visml-k6-", dir=str(Path(tempfile.gettempdir()).resolve())
    ) as tmp:
        data_dir = Path(tmp) / "data"
        manifest_path = Path(tmp) / "manifest.json"
        env = {
            **os.environ,
            "TRACKIO_DIR": str(data_dir),
            "TRACKIO_STORAGE_MODE": "sqlite",
            "HF_HUB_OFFLINE": "1",
            "NO_PROXY": "*",
            "no_proxy": "*",
        }

        print(f"Seeding isolated k6 benchmark project in {data_dir} ...", flush=True)
        subprocess.run(
            [
                str(python_exe),
                str(SEED_SCRIPT),
                "--data-dir",
                str(data_dir),
                "--project",
                "bench-k6",
                "--manifest",
                str(manifest_path),
            ],
            cwd=ROOT,
            env=env,
            check=True,
        )
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

        server: subprocess.Popen | None = None
        writer: subprocess.Popen | None = None
        try:
            server = subprocess.Popen(
                [
                    str(python_exe),
                    "-m",
                    "visml.cli",
                    "--data-dir",
                    str(data_dir),
                    "serve",
                    "--host",
                    "127.0.0.1",
                    "--port",
                    str(port),
                ],
                cwd=ROOT,
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            wait_for_health(base_url)

            if live_writer:
                writer = subprocess.Popen(
                    [
                        str(python_exe),
                        str(SEED_SCRIPT),
                        "--data-dir",
                        str(data_dir),
                        "--project",
                        "bench-k6",
                        "--live-writer",
                        "--start-step",
                        str(manifest["next_step"]),
                    ],
                    cwd=ROOT,
                    env=env,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.PIPE,
                )

            k6_env = {
                **os.environ,
                "BASE_URL": base_url,
                "WS_URL": ws_url,
                "PROJECT": "bench-k6",
                "RUN_COUNT": str(len(manifest["run_ids"])),
                "DURATION": os.environ.get("K6_DURATION", "20s"),
                "VUS_WORKSPACE": os.environ.get("K6_VUS_WORKSPACE", "4"),
                "VUS_ROLLOUTS": os.environ.get("K6_VUS_ROLLOUTS", "2"),
                "VUS_WS": os.environ.get("K6_VUS_WS", "4"),
            }
            print(
                f"Running k6 HTTP+WS load benchmark against {base_url} "
                f"(summary -> {summary_file}) ...",
                flush=True,
            )
            result = subprocess.run(
                [
                    k6_bin,
                    "run",
                    "--summary-export",
                    str(summary_file),
                    str(K6_SCRIPT),
                ],
                cwd=ROOT,
                env=k6_env,
                check=False,
            )
            return result.returncode
        finally:
            _terminate(writer)
            _terminate(server)


if __name__ == "__main__":
    raise SystemExit(run_load_benchmark(Path(sys.executable)))
