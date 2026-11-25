import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import trackio
from visml import shared
from visml.sdk import persist_state
from visml.storage import db


def test_same_producer_concurrent_metadata_flushes_are_serialized(monkeypatch):
    r = trackio.init(
        project="shared-meta-threads",
        id="job",
        settings=trackio.Settings(
            mode="shared", disable_git=True, x_disable_stats=True
        ),
    )
    r.define_metric("loss", summary="mean")
    r.log({"loss": 1})
    original = shared._persist
    monitor = threading.Lock()
    active = 0
    max_active = 0

    def slow(run, exit_code=None):
        nonlocal active, max_active
        with monitor:
            active += 1
            max_active = max(max_active, active)
        try:
            time.sleep(0.01)
            return original(run, exit_code=exit_code)
        finally:
            with monitor:
                active -= 1

    monkeypatch.setattr(shared, "_persist", slow)
    with ThreadPoolExecutor(max_workers=6) as pool:
        list(pool.map(lambda _: persist_state(r), range(24)))
    r.log({"loss": 3})
    r.finish()
    with db("shared-meta-threads") as conn:
        state = conn.execute(
            "SELECT summary,reducer_state FROM vis_run_state WHERE run_id=?", (r.id,)
        ).fetchone()
    assert max_active == 1
    assert json.loads(state["summary"])["loss"] == 2
    assert json.loads(state["reducer_state"])["loss"] == {"count": 2, "sum": 4}


def test_shared_reconciliation_never_moves_finished_timestamp():
    r = trackio.init(
        project="shared-finish-clock",
        id="job",
        settings=trackio.Settings(
            mode="shared", disable_git=True, x_disable_stats=True
        ),
    )
    r.log({"loss": 1})
    r.finish()
    with db(r.project) as conn:
        first = conn.execute(
            "SELECT finished_at FROM vis_run_state WHERE run_id=?", (r.id,)
        ).fetchone()[0]
    time.sleep(0.01)
    shared.reconcile(r.project)
    with db(r.project) as conn:
        shared._finalize(conn, r.id)
        last = conn.execute(
            "SELECT finished_at FROM vis_run_state WHERE run_id=?", (r.id,)
        ).fetchone()[0]
    assert first == last
