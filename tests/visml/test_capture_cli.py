import sys
import time

import pytest
from starlette.testclient import TestClient

import trackio
from visml import tracking
from visml.app import create_app
from visml.capture import captured_logs, run_command
from visml.cli import main, parser


def test_native_command_parser_keeps_child_arguments():
    args = parser().parse_args(
        ["run", "--project", "native", "--", "python", "train.py"]
    )
    assert args.command == "run" and args.project == "native"
    assert args.argv == ["--", "python", "train.py"]


def test_command_capture_attaches_child_sdk(isolated_storage):
    code = """import trackio,sys
r=trackio.init(project="captured",auto_log_cpu=False,auto_log_gpu=False)
r.log({"loss":0.25},step=7)
r.finish()
print("child stdout")
print("child failure details",file=sys.stderr)
sys.exit(3)
"""
    result = run_command(
        "captured", [sys.executable, "-c", code], run_id="captured-run", name="training"
    )
    assert result == 3
    run = tracking.run_detail("captured", "captured-run")
    assert run["status"] == "failed" and run["exit_code"] == 3 and run["row_count"] == 1
    assert "child failure details" in captured_logs("captured", "captured-run")["text"]
    assert "child stdout" in captured_logs("captured", "captured-run", "stdout")["text"]
    assert run["name"] == "training"


def test_command_without_sdk_still_has_logs():
    assert (
        run_command("nosdk", [sys.executable, "-c", 'print("hello")'], run_id="plain")
        == 0
    )
    assert tracking.run_detail("nosdk", "plain")["status"] == "finished"
    assert captured_logs("nosdk", "plain", "stdout")["text"] == "hello\n"
    with pytest.raises(ValueError):
        run_command("nosdk", ["true"], run_id="../escape")


def test_service_is_single_owner():
    with TestClient(create_app(token="one", lock=True)):
        with pytest.raises(RuntimeError, match="Another Vis-ML"):
            with TestClient(create_app(token="two", lock=True)):
                pass


def test_metrics_ws_detects_sdk_commit_without_service_write():
    run = trackio.init(project="live", auto_log_cpu=False, auto_log_gpu=False)
    with TestClient(
        create_app(token="test", lock=False, allowed_hosts=["testserver"])
    ) as client:
        with client.websocket_connect("/api/vis/v1/events") as websocket:
            websocket.send_json({"token": "test", "project": "live"})
            assert websocket.receive_json()["type"] == "metrics.changed"
            before = time.monotonic()
            run.log({"loss": 1}, step=0)
            assert run.flush()
            event = websocket.receive_json()
            # The stream also carries workspace invalidations; dispatch by type.
            if event["type"] == "workspace.changed":
                assert "revision" in event
                event = websocket.receive_json()
            assert event["type"] == "metrics.changed"
            assert event["revisions"][run.id] == 1
            assert time.monotonic() - before < 5
    run.finish()


def test_cli_offline_read(experiment, capsys):
    assert main(["show", "vis://test-project/run/r1", "--offline", "--json"]) == 0
    assert "first" in capsys.readouterr().out
    assert main(["show", "vis://test-project/run/missing", "--offline"]) == 1


def test_disabled_git_settings():
    run = trackio.init(
        project="private",
        settings=trackio.Settings(disable_git=True, x_disable_stats=True),
    )
    run.config.lr = 0.25
    run.log({"loss": 1})
    run.finish()
    detail = tracking.run_detail("private", run.id)
    assert detail["config"]["lr"] == 0.25
    assert detail["provenance"]["capture_status"] == "disabled"
    assert "diff" not in detail["provenance"] and "commit" not in detail["provenance"]
