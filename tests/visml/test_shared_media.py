"""Native rich payloads on the same-machine shared SQLite path."""

import json
import os
import subprocess
import sys

from PIL import Image

import trackio
from trackio import fragments
from trackio.sqlite_storage import SQLiteStorage
from visml import tracking
from visml.storage import db


def start(project="shared-media"):
    return trackio.init(
        project=project,
        id="job",
        name="same-name",
        settings=trackio.Settings(
            mode="shared", disable_git=True, x_disable_stats=True
        ),
    )


def payload(label):
    return {
        "value": 2,
        "html": trackio.Html(f"<b>{label}-direct</b>"),
        "table": trackio.Table(
            columns=["label", "media"],
            data=[[label, trackio.Html(f"<b>{label}-table</b>")]],
        ),
        "trace": trackio.Trace(
            messages=[
                {"role": "user", "content": trackio.Html(f"<b>{label}-message</b>")}
            ],
            metadata={"label": label},
            spans=[
                {"id": "parent", "kind": "span", "name": label},
                {
                    "id": "child",
                    "parent_id": "parent",
                    "kind": "tool",
                    "output": trackio.Html(f"<b>{label}-span</b>"),
                },
            ],
        ),
        "traces": [trackio.Trace(messages=[], metadata={"label": label})],
    }


def media_paths(value):
    if isinstance(value, dict):
        if "file_path" in value:
            yield value["file_path"]
        for item in value.values():
            yield from media_paths(item)
    elif isinstance(value, list):
        for item in value:
            yield from media_paths(item)


def assert_native_rows(project, expected_rows):
    from trackio.utils import MEDIA_DIR

    with db(project) as conn:
        metrics = conn.execute("SELECT * FROM metrics ORDER BY step").fetchall()
        traces = conn.execute("SELECT * FROM traces").fetchall()
        owners = dict(
            conn.execute("SELECT log_id,producer_id FROM vis_metric_producers")
        )
        producers = dict(conn.execute("SELECT id,label FROM vis_run_producers"))
    assert len(metrics) == expected_rows
    assert [row["step"] for row in metrics] == list(range(expected_rows))
    assert len(traces) == expected_rows * 2
    by_log = {row["log_id"]: row for row in metrics}
    paths = []
    for row in metrics:
        values = json.loads(row["metrics"])
        assert values["table"]["_type"] == "trackio.table"
        assert "trace" not in values and "traces" not in values
        paths.extend(media_paths(values))
        assert row["log_id"] in owners
    for trace in traces:
        metric = by_log[trace["log_id"]]
        assert trace["run_id"] == "job" and trace["step"] == metric["step"]
        metadata = json.loads(trace["metadata"])
        assert metadata["label"].startswith(producers[owners[trace["log_id"]]])
        spans = json.loads(trace["spans"])
        if trace["key"] == "trace":
            assert spans[1]["parent_id"] == spans[0]["id"] == "parent"
        else:
            assert trace["trace_index"] == 0
        paths.extend(media_paths(json.loads(trace["messages"])))
        paths.extend(media_paths(spans))
    assert len(paths) == len(set(paths)) == expected_rows * 4
    contents = [(MEDIA_DIR / path).read_text() for path in paths]
    assert len(set(contents)) == len(paths)
    return metrics


def test_real_processes_uuid_files_steps_producers_and_trace_tree(isolated_storage):
    primary = start()
    # All workers start their producer-local step at zero and share a display name.
    # Import the payload helper from this test file without adding a helper module.
    script = """
import runpy, sys, trackio
helpers = runpy.run_path(sys.argv[1])
label = sys.argv[2]
r = trackio.init(project='shared-media', id='job', resume='allow',
    settings=trackio.Settings(mode='shared', x_primary=False,
        x_update_finish_state=False, x_label=label,
        disable_git=True, x_disable_stats=True))
for i in range(4):
    r.log(helpers['payload'](label + '-' + str(i)), commit=False)
    r.log({'axis': i})
assert r.flush()
r.finish()
"""
    children = []
    try:
        primary.define_metric("value", summary="mean")
        for label in ("worker-a", "worker-b", "worker-c"):
            children.append(
                subprocess.Popen(
                    [sys.executable, "-c", script, __file__, label],
                    env={**os.environ, "TRACKIO_DIR": isolated_storage},
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                )
            )
        for child in children:
            _, err = child.communicate(timeout=60)
            assert child.returncode == 0, err.decode()
            assert b"failed" not in err and b"skipped metric" not in err, err.decode()
        primary.finish()
        rows = assert_native_rows("shared-media", 12)
        with db("shared-media") as conn:
            assert (
                conn.execute(
                    "SELECT COUNT(DISTINCT producer_id) FROM vis_metric_producers"
                ).fetchone()[0]
                == 3
            )
        assert {json.loads(row["metrics"])["axis"] for row in rows} == set(range(4))
        summary = tracking.run_detail("shared-media", "job")["summary"]
        assert summary == {"value": 2, "axis": 3}
    finally:
        for child in children:
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=10)


def test_rich_values_do_not_overwrite_scalar_reducers_or_read_summary():
    run = start()
    for reducer in ("min", "max", "mean", "last"):
        run.define_metric(reducer, summary=reducer)
    run.log({key: 4 for key in ("min", "max", "mean", "last")})
    run.log(
        {
            "min": trackio.Html("<b>min</b>"),
            "max": trackio.Table(data=[[1]]),
            "mean": trackio.Trace(messages=[]),
            "last": [trackio.Trace(messages=[])],
        }
    )
    assert dict(run.summary) == {key: 4 for key in ("min", "max", "mean", "last")}
    run.log({key: 2 for key in ("min", "max", "mean", "last")})
    run.finish()
    expected = {"min": 2, "max": 4, "mean": 3, "last": 2}
    assert tracking.run_detail("shared-media", "job")["summary"] == expected
    with db("shared-media") as conn:
        state = conn.execute(
            "SELECT summary,reducer_state FROM vis_run_state"
        ).fetchone()
        assert json.loads(state[0]) == expected
        assert json.loads(state[1])["mean"]["count"] == 2
        # Simulate metadata produced by an older writer, not a metrics fallback.
        conn.execute(
            "UPDATE vis_run_state SET summary=?",
            (
                json.dumps(
                    {
                        **expected,
                        "old-media": {"_type": "trackio.html", "file_path": "old"},
                    }
                ),
            ),
        )
    assert tracking.runs("shared-media")[0]["summary"] == expected


def test_native_images_in_table_and_trace_are_readable():
    from trackio.utils import MEDIA_DIR

    run = start()

    def image():
        return trackio.Image(Image.new("RGB", (2, 3), color=(20, 40, 60)))

    run.log(
        {
            "image": image(),
            "table": trackio.Table(columns=["images"], data=[[[image(), image()]]]),
            "trace": trackio.Trace(messages=[{"role": "user", "content": image()}]),
        }
    )
    run.finish()
    with db("shared-media") as conn:
        metric = json.loads(conn.execute("SELECT metrics FROM metrics").fetchone()[0])
        messages = json.loads(conn.execute("SELECT messages FROM traces").fetchone()[0])
    paths = list(media_paths(metric)) + list(media_paths(messages))
    assert len(set(paths)) == 4
    for path in paths:
        with Image.open(MEDIA_DIR / path) as stored:
            assert stored.size == (2, 3)
            assert stored.convert("RGB").getpixel((0, 0)) == (20, 40, 60)
    assert tracking.run_detail("shared-media", "job")["summary"] == {}


def test_sqlite_outage_inbox_restores_native_payload_and_producer(monkeypatch):
    run = start()
    original = SQLiteStorage.bulk_log

    def fail(*args, **kwargs):
        raise OSError("simulated SQLite outage")

    monkeypatch.setattr(SQLiteStorage, "bulk_log", fail)
    run.log(payload("primary-recovery"))
    assert not run.flush()
    run.finish()
    assert list(fragments.local_inbox_dir().rglob("*.jsonl"))
    monkeypatch.setattr(SQLiteStorage, "bulk_log", original)
    assert fragments.import_inbox_dir() == 1
    assert fragments.import_inbox_dir() == 0
    assert_native_rows("shared-media", 1)
    assert tracking.run_detail("shared-media", "job")["summary"] == {"value": 2}
