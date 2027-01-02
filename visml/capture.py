"""Optional command wrapper: stdout/stderr and exit status, without an HTTP dependency."""

from __future__ import annotations

import os
import signal
import subprocess
import sys
import threading
import time

from visml import groups, tracking
from visml.sdk import provenance
from visml.storage import data_root, db, dumps, uid


def run_command(project, argv, run_id=None, name=None):
    if not argv:
        raise ValueError("Require a command after --")
    tracking.create_project(project)
    rid = run_id or uid("run")
    import re

    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,199}", rid):
        raise ValueError(
            "Capture run ID must contain only ASCII letters, digits, _ or -"
        )
    with db(project, readonly=True) as conn:
        if groups.run_exists(conn, rid):
            raise ValueError("Capture run ID already exists")
    directory = data_root() / "runs" / project / rid
    directory.mkdir(parents=True, exist_ok=False)
    source = provenance()
    source["command"] = __import__("shlex").join(argv)
    with db(project) as conn:
        conn.execute(
            "INSERT INTO configs(run_id,run_name,config,created_at) VALUES(?,?,?,?)",
            (
                rid,
                name or rid,
                "{}",
                __import__("datetime")
                .datetime.now(__import__("datetime").timezone.utc)
                .isoformat(),
            ),
        )
        conn.execute(
            "INSERT INTO vis_run_state(run_id,started_at,provenance) VALUES(?,?,?)",
            (rid, time.time(), dumps(source)),
        )
    env = {**os.environ, "VISML_RUN_ID": rid, "VISML_PROJECT_ID": project}
    child = None
    try:
        child = subprocess.Popen(
            argv,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            start_new_session=True,
        )

        def drain(stream, file, target):
            with file.open("wb") as handle:
                while chunk := stream.read1(8192):
                    handle.write(chunk)
                    handle.flush()
                    try:
                        target.buffer.write(chunk)
                        target.buffer.flush()
                    except (BrokenPipeError, AttributeError):
                        pass

        threads = [
            threading.Thread(
                target=drain,
                args=(child.stdout, directory / "stdout.log", sys.stdout),
                daemon=True,
            ),
            threading.Thread(
                target=drain,
                args=(child.stderr, directory / "stderr.log", sys.stderr),
                daemon=True,
            ),
        ]
        for t in threads:
            t.start()
        try:
            code = child.wait()
        except KeyboardInterrupt:
            os.killpg(child.pid, signal.SIGINT)
            try:
                code = child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                code = child.wait()
        for t in threads:
            t.join(timeout=5)
    except BaseException:
        code = 1
        if child and child.poll() is None:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
        raise
    finally:
        with db(project) as conn:
            import json

            current = conn.execute(
                "SELECT provenance FROM vis_run_state WHERE run_id=?", (rid,)
            ).fetchone()
            source = {
                **(json.loads(current[0]) if current else source),
                "command": source["command"],
            }
            conn.execute(
                "UPDATE vis_run_state SET status=?,exit_code=?,finished_at=?,provenance=? WHERE run_id=?",
                (
                    "finished" if code == 0 else "failed",
                    code,
                    time.time(),
                    dumps(source),
                    rid,
                ),
            )
    return code


def captured_logs(project, rid, stream="stderr", offset=0, limit=65536):
    tracking.run_detail(project, rid)
    if stream not in ("stdout", "stderr") or offset < 0 or not 1 <= limit <= 262144:
        raise ValueError("Invalid log request")
    path = (data_root() / "runs" / project / rid / (stream + ".log")).resolve()
    if not path.is_relative_to(data_root().resolve()):
        raise ValueError("Invalid run log path")
    if not path.is_file():
        return {"text": "", "next_offset": offset, "available": False}
    with path.open("rb") as handle:
        handle.seek(offset)
        chunk = handle.read(limit)
    return {
        "text": chunk.decode(errors="replace"),
        "next_offset": offset + len(chunk),
        "available": True,
    }
