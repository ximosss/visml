"""Actual subprocesses, no service or W&B connection, for shared-run tests."""

import sys
import time
from pathlib import Path

import trackio

role, base = sys.argv[1], Path(sys.argv[2])
primary = role == "orch"
finisher = role == "eval"
run = trackio.init(
    project="shared-test",
    id="job",
    name="canonical" if primary else role,
    resume="allow",
    config={"owner": role},
    tags=[role],
    auto_log_cpu=False,
    auto_log_gpu=False,
    settings=trackio.Settings(
        mode="shared",
        x_label=role,
        x_primary=primary,
        x_update_finish_state=finisher,
        disable_git=True,
        init_timeout=10,
    ),
)
run.define_metric("*", step_metric="step")
run.define_metric("shared/value", summary="mean")
run.define_metric("shared/min", summary="min")
run.define_metric("shared/max", summary="max")
(base / ("ready-" + role)).touch()
while not (base / "start").exists():
    time.sleep(0.02)
index = {"orch": 0, "trainer": 1, "eval": 2}[role]
for i in range(30):
    value = index * 100 + i
    run.log(
        {
            role + "/value": value,
            "shared/value": value,
            "shared/min": value,
            "shared/max": value,
            "step": i,
        }
    )
    if i == 14:
        run.flush()
run.summary[role + "/manual"] = index + 10
run.flush()
(base / ("logged-" + role)).touch()
if role != "orch":
    while not (base / ("release-" + role)).exists():
        time.sleep(0.02)
run.finish(exit_code=0)
(base / ("done-" + role)).touch()
