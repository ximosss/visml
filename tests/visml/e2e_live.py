"""Out-of-process E2E harness: a real `vis serve` over TCP, SDK writers and `vis` CLI in subprocesses.

Unlike the in-process `TestClient` suites, nothing here shares Python state with the
server: training scripts, coding-agent CLI calls, and HTTP readers each run in their
own process against one isolated data directory, exactly like a real deployment.
"""

from __future__ import annotations

import json
import os
import signal
import socket
import subprocess
import sys
import textwrap
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.error import HTTPError
from urllib.request import Request, urlopen

_SCRUBBED_PREFIXES = ("TRACKIO_", "WANDB_", "VISML_")


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def base_env(data_dir: Path) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if not k.startswith(_SCRUBBED_PREFIXES)}
    env.update(
        TRACKIO_DIR=str(data_dir),
        TRACKIO_STORAGE_MODE="sqlite",
        HF_HUB_OFFLINE="1",
        NO_PROXY="*",
        no_proxy="*",
        PYTHONWARNINGS="default",
    )
    return env


@dataclass
class CliResult:
    returncode: int
    stdout: str
    stderr: str

    @property
    def json(self) -> Any:
        return json.loads(self.stdout)

    @property
    def error(self) -> dict[str, Any]:
        return json.loads(self.stderr.strip().splitlines()[-1])["error"]


@dataclass
class HttpResult:
    status: int
    body: Any
    raw: bytes = b""


@dataclass
class LiveStack:
    data_dir: Path
    port: int = field(default_factory=free_port)
    proc: subprocess.Popen | None = None
    log_path: Path | None = None

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    @property
    def env(self) -> dict[str, str]:
        env = base_env(self.data_dir)
        env["VISML_URL"] = self.url
        return env

    # -- lifecycle -----------------------------------------------------------------
    def start(self, timeout: float = 60.0) -> LiveStack:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.log_path = self.data_dir.parent / f"serve-{self.port}.log"
        log = self.log_path.open("wb")
        self.proc = subprocess.Popen(
            [sys.executable, "-m", "visml.cli", "serve", "--port", str(self.port)],
            env=self.env,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(f"vis serve exited early:\n{self.server_log()}")
            try:
                if self.get("/health").status == 200:
                    return self
            except OSError:
                pass
            time.sleep(0.15)
        raise TimeoutError(f"vis serve did not become healthy:\n{self.server_log()}")

    def stop(self) -> None:
        if self.proc is None or self.proc.poll() is not None:
            return
        os.killpg(self.proc.pid, signal.SIGTERM)
        try:
            self.proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            os.killpg(self.proc.pid, signal.SIGKILL)
            self.proc.wait(timeout=5)

    def server_log(self) -> str:
        return self.log_path.read_text(errors="replace") if self.log_path else ""

    # -- HTTP ----------------------------------------------------------------------
    def request(
        self,
        method: str,
        path: str,
        body: Any = None,
        *,
        raw_body: bytes | None = None,
        content_type: str = "application/json",
        timeout: float = 60.0,
    ) -> HttpResult:
        data = (
            raw_body
            if raw_body is not None
            else (json.dumps(body).encode() if body is not None else None)
        )
        req = Request(
            self.url + "/api/vis/v1" + path,
            data=data,
            method=method,
            headers={"Content-Type": content_type},
        )
        try:
            with urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
                status = resp.status
        except HTTPError as exc:
            raw = exc.read()
            status = exc.code
        try:
            parsed = json.loads(raw) if raw else None
        except ValueError:
            parsed = None
        return HttpResult(status, parsed, raw)

    def get(self, path: str, **kw: Any) -> HttpResult:
        return self.request("GET", path, **kw)

    def ok(self, method: str, path: str, body: Any = None, **kw: Any) -> Any:
        res = self.request(method, path, body, **kw)
        assert 200 <= res.status < 300, (
            f"{method} {path} -> {res.status}: {res.raw[:2000]!r}"
        )
        return res.body

    # -- subprocess actors -----------------------------------------------------------
    def vis(
        self,
        *args: str,
        offline: bool = False,
        stdin: str | None = None,
        url: str | None = None,
        timeout: float = 120.0,
    ) -> CliResult:
        env = self.env
        if url is not None:
            env["VISML_URL"] = url
        argv = [sys.executable, "-m", "visml.cli", *args]
        if offline:
            argv.append("--offline")
        proc = subprocess.run(
            argv,
            env=env,
            input=stdin,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        return CliResult(proc.returncode, proc.stdout, proc.stderr)

    def vis_ok(self, *args: str, **kw: Any) -> Any:
        res = self.vis(*args, **kw)
        assert res.returncode == 0, (
            f"vis {' '.join(args)} failed:\n{res.stderr}\n{res.stdout}"
        )
        assert "Traceback" not in res.stderr, res.stderr
        return res.json

    def python(
        self,
        source: str,
        *args: str,
        timeout: float = 300.0,
        check: bool = True,
        cwd: Path | None = None,
    ) -> subprocess.CompletedProcess:
        script = self.data_dir.parent / f"script-{time.monotonic_ns()}.py"
        script.write_text(textwrap.dedent(source), encoding="utf-8")
        proc = subprocess.run(
            [sys.executable, str(script), *args],
            env=self.env,
            capture_output=True,
            text=True,
            timeout=timeout,
            cwd=str(cwd or self.data_dir.parent),
        )
        if check:
            assert proc.returncode == 0, (
                f"script failed ({proc.returncode}):\n{proc.stderr}\n{proc.stdout}"
            )
        return proc

    def spawn_python(self, source: str, *args: str) -> subprocess.Popen:
        script = self.data_dir.parent / f"script-{time.monotonic_ns()}.py"
        script.write_text(textwrap.dedent(source), encoding="utf-8")
        return subprocess.Popen(
            [sys.executable, str(script), *args],
            env=self.env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            cwd=str(self.data_dir.parent),
        )

    # -- convenience readers -------------------------------------------------------
    def run_detail(self, project: str, run_id: str) -> dict[str, Any]:
        return self.ok("GET", f"/projects/{project}/runs/{run_id}")

    def metric_series(
        self, project: str, run_id: str, keys: list[str], **kw: Any
    ) -> dict[str, dict[str, Any]]:
        body = {"run_ids": [run_id], "metric_keys": keys, "raw": True, **kw}
        res = self.ok("POST", f"/projects/{project}/metrics/query", body)
        return {s["metric_key"]: s for s in res["series"]}


def wait_until(
    predicate, *, timeout: float = 20.0, interval: float = 0.2, message: str = ""
):
    deadline = time.monotonic() + timeout
    last: Any = None
    while time.monotonic() < deadline:
        last = predicate()
        if last:
            return last
        time.sleep(interval)
    raise AssertionError(f"Timed out waiting for condition: {message} (last={last!r})")


def point_value(point: dict[str, Any]) -> Any:
    """Map an API point back to the Python value the SDK logged (NaN/±Inf restored)."""
    label = point.get("nonfinite")
    if label is not None:
        return {
            "NaN": float("nan"),
            "Infinity": float("inf"),
            "-Infinity": float("-inf"),
        }[label]
    return point["y"]


def same_value(a: Any, b: Any) -> bool:
    if isinstance(a, float) and isinstance(b, float) and a != a and b != b:
        return True
    if type(a) is bool or type(b) is bool:
        return a is b
    return a == b and (
        not isinstance(a, float) or not isinstance(b, float) or str(a) == str(b)
    )
