import os
import subprocess
import sys

import trackio
from visml import tracking


def test_crashed_primary_can_be_replaced_before_finish_intent(isolated_storage):
    code = """import os,trackio
r=trackio.init(project="restart-primary",id="job",settings=trackio.Settings(mode="shared",x_label="creator",disable_git=True,x_disable_stats=True))
r.log({"loss":3});r.flush()
os._exit(7)
"""
    first = subprocess.run(
        [sys.executable, "-c", code],
        env={**os.environ, "TRACKIO_DIR": isolated_storage},
        capture_output=True,
        timeout=20,
    )
    assert first.returncode == 7
    resumed = trackio.init(
        project="restart-primary",
        id="job",
        resume="allow",
        settings=trackio.Settings(
            mode="shared", x_label="creator", disable_git=True, x_disable_stats=True
        ),
    )
    resumed.log({"loss": 1})
    resumed.finish()
    detail = tracking.run_detail("restart-primary", "job")
    assert detail["status"] == "finished" and detail["row_count"] == 2
    assert detail["shared"]["interrupted_attempts"] == 1
    assert [p["status"] for p in detail["shared"]["producers"]] == [
        "interrupted",
        "finished",
    ]
