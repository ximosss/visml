import warnings
from pathlib import Path

import huggingface_hub
import pytest

import trackio
from visml import tracking


def test_local_init_never_calls_huggingface_whoami(monkeypatch):
    calls = []

    def forbidden(*args, **kwargs):
        calls.append(True)
        raise AssertionError("Local logging attempted external identity lookup")

    monkeypatch.setattr(huggingface_hub, "whoami", forbidden)
    r = trackio.init(project="offline-identity", auto_log_cpu=False, auto_log_gpu=False)
    r.log({"loss": 0.5})
    r.finish()
    assert tracking.run_detail("offline-identity", r.id)["row_count"] == 1
    assert not calls


def test_origin_capture_does_not_skip_user_code_because_repo_is_named_visml():
    r = trackio.init(project="origin-user", auto_log_cpu=False, auto_log_gpu=False)
    r.log({"loss": 0.5})
    r.finish()
    origin = tracking.run_detail("origin-user", r.id)["origins"][0]
    assert origin["file"] == str(Path(__file__).resolve())


@pytest.mark.parametrize("warnings_are_errors", [False, True])
def test_failed_origin_metadata_cannot_break_metric_logging(
    monkeypatch, warnings_are_errors
):
    from visml import sdk

    r = trackio.init(project="origin-failure", auto_log_cpu=False, auto_log_gpu=False)

    def unavailable(*args, **kwargs):
        raise OSError("source lookup failed")

    monkeypatch.setattr(sdk, "record_origins", unavailable)
    if warnings_are_errors:
        with warnings.catch_warnings():
            warnings.simplefilter("error")
            r.log({"loss": 0.2})
    else:
        with pytest.warns(RuntimeWarning, match="source lookup failed"):
            r.log({"loss": 0.2})
    r.finish()
    assert tracking.run_detail("origin-failure", r.id)["row_count"] == 1
