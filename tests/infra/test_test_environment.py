"""Default tests cannot inherit live SDK transports, credentials or run modes."""

import importlib.util
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]


def dev_module():
    spec = importlib.util.spec_from_file_location(
        "infra_test_environment", REPO / "scripts/dev.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_default_environment_drops_all_sdk_configuration(tmp_path, monkeypatch):
    dirty = {
        "TRACKIO_SERVER_URL": "http://127.0.0.1:9",
        "TRACKIO_SPACE_ID": "must-not-contact/a-space",
        "TRACKIO_WRITE_TOKEN": "dummy-token",
        "TRACKIO_BUCKET_ID": "must-not-contact/a-bucket",
        "TRACKIO_WEBHOOK_URL": "http://127.0.0.1:9",
        "TRACKIO_MODE": "shared",
        "TRACKIO_STORAGE_MODE": "jsonl",
        "TRACKIO_FUTURE_SETTING": "must-not-be-inherited",
        "TRACKIO_DIR": "/must/not/use/real-data",
        "WANDB_MODE": "disabled",
        "WANDB_BASE_URL": "http://127.0.0.1:9",
        "WANDB_API_KEY": "dummy-token",
        "VISML_TOKEN": "dummy-token",
        "VISML_URL": "http://127.0.0.1:9",
        "VISML_RUN_ID": "inherited-run",
        "VISML_PROJECT_ID": "inherited-project",
        "SPACE_ID": "must-not-contact/a-space",
        "SPACE_HOST": "must-not-contact.invalid",
        "SYSTEM": "spaces",
        "HF_TOKEN": "dummy-token",
        "HF_TOKEN_PATH": "/must/not/use/token",
        "HF_ENDPOINT": "http://127.0.0.1:9",
        "HTTPS_PROXY": "http://127.0.0.1:9",
        "http_proxy": "http://127.0.0.1:9",
    }
    for key, value in dirty.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setenv("HF_HUB_OFFLINE", "0")
    monkeypatch.setenv("NO_PROXY", "must-not-be-inherited.invalid")
    monkeypatch.setenv("TEST_PRESERVED_SETTING", "present")
    env = dev_module().test_environment(str(tmp_path))
    for key in dirty:
        if key != "TRACKIO_DIR":
            assert key not in env, key
    assert {key for key in env if key.startswith(("TRACKIO_", "VISML_", "WANDB_"))} == {
        "TRACKIO_DIR"
    }
    assert env["TRACKIO_DIR"] == str(tmp_path.resolve())
    if os.name != "nt":
        assert not Path(env["TMPDIR"]).is_symlink()
        assert Path(env["TMPDIR"]) == Path(env["TMPDIR"]).resolve()
    assert env["HF_HUB_OFFLINE"] == "1"
    assert env["NO_PROXY"] == env["no_proxy"] == "*"
    assert env["TEST_PRESERVED_SETTING"] == "present"


def test_real_sdk_in_test_child_does_not_contact_inherited_server(
    tmp_path, monkeypatch
):
    # Even if the sanitizer regresses, only this disposable loopback canary exists
    # in the test's inherited settings; never seed a real external endpoint.
    for key in list(os.environ):
        if key.startswith(("TRACKIO_", "WANDB_", "VISML_")) or key in (
            "SPACE_ID",
            "SPACE_HOST",
            "SYSTEM",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
        ):
            monkeypatch.delenv(key)
    received = []

    class Canary(BaseHTTPRequestHandler):
        def response(self):
            received.append(self.command)
            self.send_response(500)
            self.end_headers()

        do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = response

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Canary)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    child = tmp_path / "test_local_sdk.py"
    child.write_text("""import trackio

def test_local_sdk():
    r=trackio.init(project="test-environment-canary",auto_log_cpu=False,auto_log_gpu=False,
                   settings=trackio.Settings(disable_git=True))
    try:
        assert r._is_local
        r.log({"loss":0.5})
        assert r.flush()
    finally:
        r.finish()
""")
    monkeypatch.setenv("TRACKIO_SERVER_URL", f"http://127.0.0.1:{server.server_port}")
    monkeypatch.setenv("TRACKIO_WRITE_TOKEN", "dummy-canary-token")
    module = dev_module()
    monkeypatch.setattr(module, "python", lambda: Path(sys.executable))
    try:
        module.tests([str(child), "--confcutdir", str(tmp_path)])
        assert received == []
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)
