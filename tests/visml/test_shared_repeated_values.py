import os
import subprocess
import sys

import trackio
from visml import tracking


def test_repeated_local_value_is_a_new_shared_summary_observation(isolated_storage):
    r = trackio.init(
        project="shared-repeat",
        id="job",
        settings=trackio.Settings(
            mode="shared", x_label="primary", disable_git=True, x_disable_stats=True
        ),
    )
    r.log({"loss": 1})
    r.flush()
    code = """import trackio
r=trackio.init(project="shared-repeat",id="job",resume="allow",settings=trackio.Settings(mode="shared",x_label="worker",x_primary=False,x_update_finish_state=False,disable_git=True,x_disable_stats=True))
r.log({"loss":2});r.finish()
"""
    child = subprocess.run(
        [sys.executable, "-c", code],
        env={**os.environ, "TRACKIO_DIR": isolated_storage},
        capture_output=True,
        timeout=20,
    )
    assert child.returncode == 0, child.stderr
    assert tracking.run_detail(r.project, r.id)["summary"]["loss"] == 2
    r.log({"loss": 1})
    r.finish()
    detail = tracking.run_detail(r.project, r.id)
    assert detail["summary"]["loss"] == 1
    assert detail["row_count"] == 3 and detail["status"] == "finished"
