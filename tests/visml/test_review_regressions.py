"""Regressions for shared ownership, late definitions and frozen chart axes."""

import json
import os
import subprocess
import sys
import time

import pytest

import trackio
from visml import research, tracking
from visml.sdk import RunModeError
from visml.storage import db, digest, dumps


def shared_settings(**kwargs):
    return trackio.Settings(
        mode="shared", disable_git=True, x_disable_stats=True, **kwargs
    )


@pytest.mark.parametrize("finished", [False, True])
def test_nonshared_resume_cannot_take_shared_ownership(isolated_storage, finished):
    primary = trackio.init(
        project="shared-ownership",
        id="job",
        name="canonical",
        settings=shared_settings(),
    )
    primary.log({"loss": 2})
    assert primary.flush()
    if finished:
        primary.finish()
    before = tracking.run_detail("shared-ownership", "job")
    # A separate process must not implicitly finish the parent's current Run.
    code = """
import trackio
from visml.sdk import RunModeError
try:
    trackio.init(project='shared-ownership', id='job', name='hijacked',
                 resume='allow', config={'bad': True},
                 auto_log_cpu=False, auto_log_gpu=False)
except RunModeError:
    pass
else:
    raise AssertionError('ordinary init took shared ownership')
"""
    result = subprocess.run(
        [sys.executable, "-c", code],
        env={**os.environ, "TRACKIO_DIR": isolated_storage},
        capture_output=True,
        timeout=20,
    )
    assert result.returncode == 0, result.stderr.decode()
    # The transactional registration check also protects direct Run construction,
    # where the normal fail-soft SDK wrapper must not swallow this error.
    with pytest.raises(RunModeError, match="non-shared mode"):
        trackio.Run(
            url=None,
            project="shared-ownership",
            client=None,
            run_id="job",
            name="hijacked",
            capture_git=False,
        )
    after = tracking.run_detail("shared-ownership", "job")
    for field in (
        "name",
        "config",
        "status",
        "exit_code",
        "summary",
        "row_count",
        "revision",
        "source",
        "attempts",
        "provenance",
    ):
        assert after[field] == before[field]
    assert after["shared"]["active_count"] == before["shared"]["active_count"]
    assert [p["id"] for p in after["shared"]["producers"]] == [
        p["id"] for p in before["shared"]["producers"]
    ]
    primary.finish()


def test_existing_shared_worker_reads_late_run_wide_definitions(
    isolated_storage, tmp_path
):
    primary = trackio.init(
        project="late-definitions", id="job", settings=shared_settings()
    )
    ready, release = tmp_path / "ready", tmp_path / "release"
    code = """
import sys, time
from pathlib import Path
import trackio
r = trackio.init(project='late-definitions', id='job', resume='allow',
    settings=trackio.Settings(mode='shared', x_primary=False,
        x_update_finish_state=False, x_label='worker',
        disable_git=True, x_disable_stats=True))
r.log({'loss': 8, 'low': 8, 'high': 8, 'hidden': 8}, commit=False)
Path(sys.argv[1]).touch()
deadline = time.monotonic() + 15
while not Path(sys.argv[2]).exists():
    if time.monotonic() > deadline:
        raise AssertionError('definition setup timed out')
    time.sleep(0.02)
r.log({'step': 6})
# An unrelated local declaration must not discard the other producer's fields.
r.define_metric('worker/extra', summary='last')
r.log({'loss': 8, 'low': 8, 'high': 8, 'hidden': 8, 'step': 7})
assert r.flush()
r.finish()
"""
    child = subprocess.Popen(
        [sys.executable, "-c", code, str(ready), str(release)],
        env={**os.environ, "TRACKIO_DIR": isolated_storage},
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        deadline = time.monotonic() + 15
        while not ready.exists():
            if child.poll() is not None:
                raise AssertionError(child.communicate()[1].decode())
            if time.monotonic() > deadline:
                raise AssertionError("Worker did not attach")
            time.sleep(0.02)
        primary.define_metric("*", step_metric="step")
        for key, reducer in (
            ("loss", "mean"),
            ("low", "min"),
            ("high", "max"),
            ("hidden", "none"),
        ):
            primary.define_metric(key, summary=reducer)
        primary.log({"loss": 2, "low": 2, "high": 2, "hidden": 2, "step": 5})
        assert primary.flush()
        release.touch()
        _, err = child.communicate(timeout=20)
        assert child.returncode == 0, err.decode()
        primary.finish()
        detail = tracking.run_detail("late-definitions", "job")
        assert detail["status"] == "finished"
        assert detail["summary"]["loss"] == pytest.approx(6)
        assert detail["summary"]["low"] == 2
        assert detail["summary"]["high"] == 8
        assert "hidden" not in detail["summary"]
        query = tracking.metric_query(
            "late-definitions", ["job"], ["loss"], x_axis="defined"
        )
        assert [p["x"] for p in query["series"][0]["points"]] == [5, 6, 7]
        assert query["axis_definitions"] == {"job": {"loss": "step"}}
    finally:
        if child.poll() is None:
            child.kill()
            child.communicate(timeout=5)
        primary.finish()


def test_shared_definition_read_failure_is_nonfatal(monkeypatch):
    from visml import shared

    run = trackio.init(
        project="definition-read-failure", id="job", settings=shared_settings()
    )
    run.define_metric("loss", summary="mean")

    def unavailable(_run):
        raise OSError("definition read unavailable")

    monkeypatch.setattr(shared, "refresh_metric_definitions", unavailable)
    with pytest.warns(RuntimeWarning, match="definition read unavailable"):
        run.log({"loss": 2})
    assert run.flush()
    run.finish()
    detail = tracking.run_detail("definition-read-failure", "job")
    assert detail["row_count"] == 1 and detail["summary"]["loss"] == 2


def make_axis_analysis():
    run = trackio.init(
        project="axis-change", id="job", auto_log_cpu=False, auto_log_gpu=False
    )
    run.define_metric("*", step_metric="axis_a")
    run.log({"loss": 1, "axis_a": 10, "axis_b": 100})
    assert run.flush()
    page = research.open_page(
        "axis-change",
        "loss",
        ["job"],
        view={"x_axis": "defined", "selection": [5, 15]},
    )
    snap = research.compile_context("axis-change", page["id"], "analyze")
    analysis = research.analysis_propose(
        "axis-change",
        {
            "page_id": page["id"],
            "snapshot_id": snap["id"],
            "conclusion": "checked",
            "evidence": [
                {"run_id": "job", "metric_key": "loss", "statistic": "mean", "value": 1}
            ],
            "uncertainty": ["one sample"],
            "next": ["repeat"],
        },
    )
    return run, snap, analysis


def test_axis_definition_changes_invalidate_analysis_without_new_points():
    run, snap, analysis = make_axis_analysis()
    assert snap["payload"]["data"]["axis_definitions"] == {"job": {"loss": "axis_a"}}
    assert not research.analysis_status("axis-change", analysis["id"])["stale"]
    # Changes outside the analyzed metric do not invalidate its effective axis.
    run.define_metric("unrelated", step_metric="axis_b")
    assert run.flush()
    assert not research.analysis_status("axis-change", analysis["id"])["stale"]
    # An exact definition now overrides the original wildcard.
    run.define_metric("loss", step_metric="axis_b")
    assert run.flush()
    current = tracking.metric_query(
        "axis-change",
        ["job"],
        ["loss"],
        x_axis="defined",
        range=[5, 15],
        max_points=200,
    )
    assert current["watermark"] == snap["payload"]["data"]["watermark"]
    assert current["series"][0]["original_count"] == 0
    assert current["axis_definitions"] == {"job": {"loss": "axis_b"}}
    assert (
        tracking.metric_query(
            "axis-change",
            ["job"],
            ["loss"],
            x_axis="defined",
            range=[5, 15],
            max_points=200,
        )
        == current
    )  # Cached receipts carry the same frozen definition.
    status = research.analysis_status("axis-change", analysis["id"])
    assert status["stale"]
    assert any("axis definition changed" in reason for reason in status["reasons"])
    assert research.snapshot("axis-change", snap["id"])["payload"] == snap["payload"]
    run.finish()


def test_legacy_defined_axis_snapshot_is_conservatively_stale():
    run, snap, analysis = make_axis_analysis()
    payload = json.loads(dumps(snap["payload"]))
    del payload["data"]["axis_definitions"]
    with db("axis-change") as conn:
        conn.execute(
            "UPDATE vis_context_snapshots SET payload=?,hash=? WHERE id=?",
            (dumps(payload), digest(payload), snap["id"]),
        )
    status = research.analysis_status("axis-change", analysis["id"])
    assert status["stale"]
    assert any(
        "axis definitions were not captured" in reason for reason in status["reasons"]
    )
    run.finish()
