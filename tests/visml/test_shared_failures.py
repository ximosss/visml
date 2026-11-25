import os
import subprocess
import sys

import trackio
from visml import tracking
from visml.shared import reconcile
from visml.storage import db


def start(project, **options):
    return trackio.init(
        project=project,
        id="job",
        resume="allow",
        settings=trackio.Settings(
            mode="shared", disable_git=True, x_disable_stats=True, **options
        ),
    )


def test_two_live_primaries_are_rejected(isolated_storage):
    primary = start("duplicate-primary", x_label="first")
    code = """import trackio
trackio.init(project="duplicate-primary",id="job",resume="allow",settings=trackio.Settings(mode="shared",x_label="second",disable_git=True,x_disable_stats=True))
"""
    result = subprocess.run(
        [sys.executable, "-c", code],
        env={**os.environ, "TRACKIO_DIR": isolated_storage},
        capture_output=True,
        timeout=20,
    )
    assert result.returncode != 0 and b"live primary" in result.stderr
    assert (
        len(tracking.run_detail("duplicate-primary", "job")["shared"]["producers"]) == 1
    )
    primary.finish()


def test_crashed_producer_is_not_reported_as_success(isolated_storage):
    primary = start("crashed-shared", x_label="creator")
    code = """import trackio,os
r=trackio.init(project="crashed-shared",id="job",resume="allow",settings=trackio.Settings(mode="shared",x_label="worker",x_primary=False,x_update_finish_state=False,disable_git=True,x_disable_stats=True))
r.log({"worker/loss":1});r.flush()
os._exit(7)
"""
    result = subprocess.run(
        [sys.executable, "-c", code],
        env={**os.environ, "TRACKIO_DIR": isolated_storage},
        capture_output=True,
        timeout=20,
    )
    assert result.returncode == 7
    primary.finish()
    reconcile("crashed-shared")
    detail = tracking.run_detail("crashed-shared", "job")
    assert detail["status"] == "failed"
    assert (
        next(
            p["status"] for p in detail["shared"]["producers"] if p["label"] == "worker"
        )
        == "interrupted"
    )


def test_creator_finish_does_not_claim_success_without_finisher():
    creator = start("awaiting", x_label="creator", x_update_finish_state=False)
    creator.log({"loss": 0.5})
    creator.finish()
    detail = tracking.run_detail("awaiting", "job")
    assert detail["status"] == "stale" and not detail["shared"]["finish_requested"]
    # A late finisher may attach to the still-open job even though the creator exited.
    evaluator = start(
        "awaiting", x_label="evaluator", x_primary=False, x_update_finish_state=True
    )
    evaluator.log({"eval/score": 0.8})
    evaluator.finish()
    assert tracking.run_detail("awaiting", "job")["status"] == "finished"


def test_shared_scalar_replay_does_not_lose_origin():
    r = start("replayed")
    r.log({"loss": 0.5})
    r.flush()
    with db("replayed") as conn:
        assert (
            conn.execute("SELECT COUNT(*) FROM vis_metric_producers").fetchone()[0] == 1
        )
    r.finish()


def test_metric_pattern_fields_compose():
    r = trackio.init(project="patterns", auto_log_cpu=False, auto_log_gpu=False)
    r.define_metric("*", step_metric="step")
    r.define_metric("loss", summary="min")
    r.log({"loss": 0.3, "step": 42})
    r.finish()
    data = tracking.metric_query("patterns", [r.id], ["loss"], x_axis="defined")
    assert data["series"][0]["points"][0]["x"] == 42
