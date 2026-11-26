"""Real SQLite/SDK offline move, process-death recovery and admission tests."""

import contextlib
import json
import os
import sqlite3
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier

import pytest

import trackio
from trackio.sqlite_storage import SQLiteStorage
from visml import episodes, research
from visml import run_moves as m
from visml.storage import db, project_path

SOURCE = "move-source"
TARGET = "move-target"
RID = "stable"


def rows(project, table, where="", args=()):
    with db(project) as conn:
        return [dict(r) for r in conn.execute(f'SELECT * FROM "{table}" {where}', args)]


@pytest.fixture
def sdk_root(isolated_storage):
    root = Path(isolated_storage)
    run = trackio.init(
        project=SOURCE,
        id=RID,
        name="display",
        group="seeds",
        notes="vis://move-source/run/stable human text",
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    run.log({"loss": 1})
    weights = root / "weights.bin"
    weights.write_bytes(b"real SDK artifact bytes")
    artifact = trackio.Artifact(name="weights", type="model")
    artifact.add_file(str(weights))
    run.log_artifact(artifact)
    run.finish()
    other = trackio.init(
        project=TARGET, id="other", name="other", auto_log_cpu=False, auto_log_gpu=False
    )
    other.log({"loss": 2})
    other.finish()
    logs = root / f"runs/{SOURCE}/{RID}"
    logs.mkdir(parents=True)
    (logs / "stdout.log").write_bytes(b"immutable stdout\n")
    (logs / "stderr.log").write_bytes(b"immutable stderr\n")
    media = root / f"media/{SOURCE}/display/a.png"
    media.parent.mkdir(parents=True)
    media.write_bytes(b"managed image bytes")
    with db(SOURCE) as conn:
        metric = conn.execute(
            "SELECT id,metrics FROM metrics WHERE run_id=?", (RID,)
        ).fetchone()
        values = json.loads(metric["metrics"])
        values["image"] = {
            "_type": "trackio.image",
            "file_path": f"{SOURCE}/display/a.png",
        }
        conn.execute(
            "UPDATE metrics SET metrics=? WHERE id=?",
            (json.dumps(values), metric["id"]),
        )
        conn.execute(
            "INSERT INTO vis_resource_imports VALUES(?,?,?,?,?,?)",
            (RID, "assets", "a" * 64, "{}", "{}", 1),
        )
        payload = {"binding_result": {"status": "bound", "record_id": metric["id"]}}
        conn.execute(
            "INSERT INTO vis_resources VALUES(?,?,?,?,?,?)",
            (RID, "image", "assets", json.dumps(payload), metric["id"], "image"),
        )
    episodes.record_episode(SOURCE, RID, step=0, sample_id="q1", reward=1)
    page = research.open_page(SOURCE, "loss", [RID])
    research.compile_context(SOURCE, page["id"], "frozen evidence")
    # WAL-only committed rows must survive snapshotting/normalization.
    with contextlib.closing(
        sqlite3.connect(SQLiteStorage.get_project_db_path(SOURCE))
    ) as conn:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("UPDATE vis_run_state SET summary=summary WHERE run_id=?", (RID,))
        conn.commit()
    return root


def move(root):
    return m.move_run(SOURCE, RID, TARGET, data_dir=root, offline=True)


def assert_moved(root):
    assert not rows(SOURCE, "vis_run_state", "WHERE run_id=?", (RID,))
    assert (
        rows(TARGET, "vis_run_state", "WHERE run_id=?", (RID,))[0]["notes"]
        == "vis://move-source/run/stable human text"
    )
    moved = rows(TARGET, "metrics", "WHERE run_id=?", (RID,))
    assert len(moved) == 1 and json.loads(moved[0]["metrics"])["loss"] == 1
    bound = rows(TARGET, "vis_resources", "WHERE run_id=?", (RID,))[0]
    assert bound["bound_record_id"] == moved[0]["id"]
    assert json.loads(bound["payload"])["binding_result"]["record_id"] == moved[0]["id"]
    episode = rows(TARGET, "vis_episodes", "WHERE run_id=?", (RID,))[0]
    redirect = m.resolve_object_redirect(
        SOURCE, "episode", episode["id"], data_dir=root
    )
    assert redirect["target_project"] == TARGET
    assert redirect["target_id"] == episode["id"]
    assert redirect["address"] == f"vis://{TARGET}/episode/{episode['id']}"
    assert (
        m.resolve_object_redirect(TARGET, "episode", episode["id"], data_dir=root)
        is None
    )
    assert rows(TARGET, "vis_group_runs", "WHERE run_id=?", (RID,))
    assert not rows(SOURCE, "vis_group_runs", "WHERE run_id=?", (RID,))
    assert (
        rows(TARGET, "external_run_artifact_links", "WHERE run_id=?", (RID,))[0][
            "source_project"
        ]
        == SOURCE
    )
    versions = rows(SOURCE, "artifact_versions")
    assert versions and all(version["producer_run_id"] is None for version in versions)
    producer_redirects = rows(SOURCE, "vis_artifact_producer_redirects")
    assert len(producer_redirects) == 1
    assert producer_redirects[0]["artifact_version_id"] == versions[0]["id"]
    assert producer_redirects[0]["target_project"] == TARGET
    assert producer_redirects[0]["target_run_id"] == RID
    assert producer_redirects[0]["source_run_id"] == RID
    assert rows(SOURCE, "vis_pages")[0]["status"] == "closed"
    for stream in ("stdout", "stderr"):
        assert (root / f"runs/{TARGET}/{RID}/{stream}.log").read_bytes() == (
            root / f"runs/{SOURCE}/{RID}/{stream}.log"
        ).read_bytes()
    redirect = m.resolve_run_redirect(SOURCE, RID, data_dir=root)
    assert redirect["target_project"] == TARGET
    assert redirect["target_run_id"] == RID
    assert m.resolve_run_redirect(TARGET, RID, data_dir=root) is None
    for project in (SOURCE, TARGET):
        with db(project) as conn:
            assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
            assert not conn.execute("PRAGMA foreign_key_check").fetchall()


def test_move_preserves_facts_evidence_resources_and_redirect(sdk_root):
    frozen = rows(SOURCE, "vis_context_snapshots")
    attempts = rows(SOURCE, "vis_run_attempts", "WHERE run_id=? ORDER BY id", (RID,))
    report = move(sdk_root)
    assert_moved(sdk_root)
    assert rows(SOURCE, "vis_context_snapshots") == frozen
    moved_attempts = rows(
        TARGET, "vis_run_attempts", "WHERE run_id=? ORDER BY id", (RID,)
    )
    assert [{k: v for k, v in row.items() if k != "id"} for row in moved_attempts] == [
        {k: v for k, v in row.items() if k != "id"} for row in attempts
    ]
    assert report["retained_source_logs"] == [
        f"runs/{SOURCE}/{RID}/{stream}.log" for stream in ("stdout", "stderr")
    ]
    assert f"media/{SOURCE}/display/a.png" in report["resource_paths"]
    assert report["retained_source_pages"][0]["kind"] == "singleton"
    assert m.recover_run_moves(data_dir=sdk_root) is None
    with pytest.raises(m.RunMoveError, match="moved"):
        trackio.init(
            project=SOURCE,
            id=RID,
            resume="allow",
            auto_log_cpu=False,
            auto_log_gpu=False,
        )
    from visml.shared import preflight

    with pytest.raises(m.RunMoveError, match="moved"):
        preflight(SOURCE, RID, trackio.Settings(mode="shared"))


# Terminate an actual process, not merely raise an exception (which unwinds locks).
FAULTS = (
    ["prepared:before_publish", "prepared:durable", "committing:durable"]
    + [
        f"publish:{i}:{phase}"
        for i in range(4)
        for phase in ("before_replace", "after_replace", "after_fsync")
    ]
    + ["complete:before_archive", "complete:after_archive"]
)


@pytest.mark.parametrize("fault", FAULTS)
def test_process_death_at_each_publish_boundary(sdk_root, fault):
    code = """
import os,sys
from visml import run_moves as m
m._checkpoint=lambda label: os._exit(73) if label==sys.argv[2] else None
m.move_run('move-source','stable','move-target',data_dir=sys.argv[1],offline=True)
"""
    result = subprocess.run(
        [sys.executable, "-c", code, str(sdk_root), fault],
        capture_output=True,
        timeout=45,
    )
    assert result.returncode == 73, result.stderr.decode()
    if fault == "prepared:before_publish":
        m.assert_no_pending_run_moves(data_dir=sdk_root)
        assert rows(SOURCE, "vis_run_state", "WHERE run_id=?", (RID,))
        move(sdk_root)
    elif fault != "complete:after_archive":
        for operation in (
            lambda: project_path(SOURCE),
            lambda: project_path(TARGET),
            lambda: SQLiteStorage.init_db(SOURCE),
            lambda: SQLiteStorage.init_db(TARGET),
            lambda: m.resolve_run_redirect(SOURCE, RID, data_dir=sdk_root),
        ):
            with pytest.raises(m.PendingRunMove):
                operation()
        with pytest.raises(m.PendingRunMove):
            with SQLiteStorage._get_connection(sdk_root / f"{SOURCE}.db"):
                pass
        m.recover_run_moves(data_dir=sdk_root)
    assert_moved(sdk_root)
    assert m.recover_run_moves(data_dir=sdk_root) is None


def test_recovery_can_itself_be_interrupted(sdk_root, monkeypatch):
    def stop(label):
        if label == "publish:0:after_replace":
            raise RuntimeError("cut")

    monkeypatch.setattr(m, "_checkpoint", stop)
    with pytest.raises(RuntimeError):
        move(sdk_root)
    monkeypatch.setattr(
        m,
        "_checkpoint",
        lambda label: (_ for _ in ()).throw(RuntimeError("retry cut"))
        if label == "publish:1:after_replace"
        else None,
    )
    with pytest.raises(RuntimeError):
        m.recover_run_moves(data_dir=sdk_root)
    monkeypatch.setattr(m, "_checkpoint", lambda _: None)
    m.recover_run_moves(data_dir=sdk_root)
    assert_moved(sdk_root)


@pytest.mark.parametrize("conflict", ["run", "name", "group", "log", "unknown-table"])
def test_conflicts_refused_before_publication(sdk_root, conflict):
    before = rows(SOURCE, "metrics")
    if conflict in ("run", "name"):
        with db(TARGET) as conn:
            conn.execute(
                "UPDATE configs SET run_id=?,run_name=?",
                (
                    RID if conflict == "run" else "other",
                    "display" if conflict == "name" else "other",
                ),
            )
    elif conflict == "group":
        with db(TARGET) as target, db(SOURCE) as source:
            group = dict(source.execute("SELECT * FROM vis_groups").fetchone())
            m._insert(target, "vis_groups", group)
    elif conflict == "log":
        path = sdk_root / f"runs/{TARGET}/{RID}/stdout.log"
        path.parent.mkdir(parents=True)
        path.write_bytes(b"never overwrite")
    else:
        with db(SOURCE) as conn:
            conn.execute("CREATE TABLE future_run_data(run_id TEXT,payload TEXT)")
            conn.execute("INSERT INTO future_run_data VALUES(?, 'keep')", (RID,))
    with pytest.raises(m.RunMoveError):
        move(sdk_root)
    assert not (sdk_root / m.JOURNAL).exists()
    assert rows(SOURCE, "metrics") == before
    assert m.resolve_run_redirect(SOURCE, RID, data_dir=sdk_root) is None


def test_live_sdk_service_and_sqlite_writer_refused(sdk_root):
    import fcntl

    with (sdk_root / "service.lock").open("a") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with pytest.raises(m.RunMoveError, match="Service"):
            move(sdk_root)
    with sqlite3.connect(sdk_root / f"{SOURCE}.db") as conn:
        conn.execute("BEGIN IMMEDIATE")
        with pytest.raises(m.RunMoveError, match="writer"):
            move(sdk_root)
    run = trackio.init(
        project="live-project", id="live", auto_log_cpu=False, auto_log_gpu=False
    )
    try:
        with pytest.raises(ValueError, match="Active SDK"):
            move(sdk_root)
    finally:
        run.finish()


def test_registration_rechecks_identity_after_offline_subprocess_move(sdk_root):
    from types import SimpleNamespace

    from visml import sdk

    # The SDK's early precheck succeeds, but cannot reserve the identity until
    # registration. Force an offline move into exactly that gap in another PID.
    with db(SOURCE) as conn:
        m.check_run_not_redirected(conn, RID)
    code = """
import sys
from visml import run_moves
run_moves.move_run('move-source', 'stable', 'move-target', data_dir=sys.argv[1], offline=True)
"""
    result = subprocess.run(
        [sys.executable, "-c", code, str(sdk_root)], capture_output=True, timeout=45
    )
    assert result.returncode == 0, result.stderr.decode()
    candidate = SimpleNamespace(
        _is_local=True,
        _storage_mode="sqlite",
        _vis_capture_git=False,
        _vis_shared=False,
        project=SOURCE,
        id=RID,
    )
    with pytest.raises(m.RunIdentityMoved, match="old ID is reserved"):
        sdk.register_run(candidate)
    assert not rows(SOURCE, "vis_run_attempts", "WHERE run_id=?", (RID,))
    assert not rows(SOURCE, "vis_run_state", "WHERE run_id=?", (RID,))
    assert_moved(sdk_root)


def test_connection_lifetime_blocks_thread_move(sdk_root):
    with db(SOURCE):
        with ThreadPoolExecutor(1) as pool:
            with pytest.raises(m.RunMoveBusy):
                pool.submit(move, sdk_root).result(timeout=10)
    move(sdk_root)
    assert_moved(sdk_root)


def test_thread_move_competition(sdk_root):
    barrier = Barrier(4)

    def attempt(_):
        barrier.wait(timeout=10)
        try:
            move(sdk_root)
            return "moved"
        except m.RunMoveError:
            return "refused"

    with ThreadPoolExecutor(4) as pool:
        results = list(pool.map(attempt, range(4)))
    assert results.count("moved") == 1
    assert_moved(sdk_root)


def test_process_competition_and_sdk_admission(sdk_root):
    # Hold the winning mover just after durable committing to overlap processes.
    ready = sdk_root / "ready"
    release = sdk_root / "release"
    code = """
import sys,time
from pathlib import Path
from visml import run_moves as m
root=Path(sys.argv[1])
def cut(label):
    if label=='committing:durable':
        (root/'ready').touch()
        while not (root/'release').exists(): time.sleep(.01)
m._checkpoint=cut
m.move_run('move-source','stable','move-target',data_dir=root,offline=True)
"""
    child = subprocess.Popen(
        [sys.executable, "-c", code, str(sdk_root)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        import time

        deadline = time.monotonic() + 30
        while not ready.exists() and time.monotonic() < deadline:
            if child.poll() is not None:
                break
            time.sleep(0.01)
        assert ready.exists()
        competitor = """
import sys,trackio
from visml import run_moves as m
for call in (
 lambda:m.move_run('move-source','stable','move-target',data_dir=sys.argv[1],offline=True),
 lambda:m.recover_run_moves(data_dir=sys.argv[1]),
 lambda:trackio.init(project='move-source',id='stable',auto_log_cpu=False,auto_log_gpu=False),
):
 try: call()
 except m.PendingRunMove: pass
 else: raise AssertionError('concurrent admission')
"""
        result = subprocess.run(
            [sys.executable, "-c", competitor, str(sdk_root)],
            capture_output=True,
            timeout=30,
        )
        assert result.returncode == 0, result.stderr.decode()
        release.touch()
        _, err = child.communicate(timeout=30)
        assert child.returncode == 0, err.decode()
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()
    assert_moved(sdk_root)


@pytest.mark.parametrize(
    "bad", ["escape", "symlink", "image", "unexpected-live-change"]
)
def test_malicious_or_damaged_journal_fails_closed(sdk_root, monkeypatch, bad):
    def stop(label):
        if label == "committing:durable":
            raise RuntimeError("cut")

    monkeypatch.setattr(m, "_checkpoint", stop)
    with pytest.raises(RuntimeError):
        move(sdk_root)
    marker = sdk_root / m.JOURNAL
    manifest = marker / "manifest.json"
    if bad == "escape":
        doc = json.loads(manifest.read_text())
        doc["entries"][0]["path"] = "../outside.db"
        manifest.write_text(json.dumps(doc))
    elif bad == "symlink":
        image = marker / "0.post"
        image.unlink()
        image.symlink_to(sdk_root / f"{TARGET}.db")
    elif bad == "image":
        (marker / "0.post").write_bytes(b"corrupt")
    else:
        with sqlite3.connect(sdk_root / f"{TARGET}.db") as conn:
            conn.execute("UPDATE configs SET run_name='unexpected edit'")
    monkeypatch.setattr(m, "_checkpoint", lambda _: None)
    with pytest.raises((m.RunMoveError, ValueError)):
        m.recover_run_moves(data_dir=sdk_root)
    assert marker.is_dir()
    with pytest.raises(m.PendingRunMove):
        m.assert_no_pending_run_moves(data_dir=sdk_root)


def test_links_and_online_request_refused(sdk_root, tmp_path):
    with pytest.raises(m.RunMoveError, match="offline=True"):
        m.move_run(SOURCE, RID, TARGET, data_dir=sdk_root)
    outside = tmp_path / "outside"
    outside.write_bytes(b"outside")
    (sdk_root / "evil").symlink_to(outside)
    with pytest.raises(ValueError, match="Symlink"):
        move(sdk_root)
    assert outside.read_bytes() == b"outside"


def test_first_sdk_init_in_subprocess_with_nonexistent_root(tmp_path):
    root = tmp_path / "not-created" / "trackio"
    code = """
import os
from pathlib import Path
import trackio
from visml import run_moves
from visml.storage import db, project_path
root = Path(os.environ['TRACKIO_DIR'])
assert not root.exists()
run_moves.assert_no_pending_run_moves()
assert not root.exists(), 'probe must not create storage'
for read in (lambda: project_path('missing'), lambda: db('missing').__enter__()):
    try:
        read()
    except FileNotFoundError:
        pass
    else:
        raise AssertionError('missing project should not exist')
assert not root.exists()
r = trackio.init(project='first', id='first', auto_log_cpu=False, auto_log_gpu=False)
r.log({'value': 1})
r.finish()
with db('first') as conn:
    assert conn.execute('SELECT COUNT(*) FROM metrics').fetchone()[0] == 1
"""
    result = subprocess.run(
        [sys.executable, "-c", code],
        env={**os.environ, "TRACKIO_DIR": str(root)},
        capture_output=True,
        timeout=45,
    )
    assert result.returncode == 0, result.stderr.decode()


def test_shared_sdk_trace_summary_episode_and_cas_record_remap(
    isolated_storage, tmp_path
):
    import hashlib

    from PIL import Image

    from visml import resources

    root = Path(isolated_storage)
    other = trackio.init(
        project=TARGET, id="other", auto_log_cpu=False, auto_log_gpu=False
    )
    for step in range(5):
        other.log({"other": step}, step=step)
    other.finish()
    run = trackio.init(
        project=SOURCE,
        id=RID,
        name="shared display",
        settings=trackio.Settings(
            mode="shared", x_label="primary", disable_git=True, x_disable_stats=True
        ),
    )
    for step in range(3):
        run.log(
            {
                "loss": step + 0.5,
                "trace": trackio.Trace(
                    messages=[
                        {
                            "role": "user",
                            "content": trackio.Image(
                                Image.new("RGB", (2, 2), (0, step * 60, 0))
                            ),
                        }
                    ],
                    metadata={"step": step},
                    spans=[{"id": f"span-{step}", "kind": "tool", "name": "eval"}],
                ),
            },
        )
    run.summary["custom"] = {"source": "SDK", "score": 42}
    weights = tmp_path / "real-weights.bin"
    weights.write_bytes(b"SDK shared artifact")
    artifact = trackio.Artifact(name="shared-weights", type="model")
    artifact.add_file(str(weights))
    run.log_artifact(artifact)
    run.finish()
    episodes.record_episode(SOURCE, RID, step=1, sample_id="shared-q", reward=0.75)
    with db(SOURCE) as conn:
        # Match SDK versions that serialize rich Trace JSON with bytes/orjson.
        conn.execute(
            "UPDATE traces SET messages=CAST(messages AS BLOB), spans=CAST(spans AS BLOB)"
        )
    trace_media = []
    for trace in rows(SOURCE, "traces", "WHERE run_id=?", (RID,)):
        assert isinstance(trace["messages"], bytes)
        for message in json.loads(trace["messages"]):
            trace_media.append("media/" + message["content"]["file_path"])
    assert len(trace_media) == 3
    metrics = rows(SOURCE, "metrics", "WHERE run_id=? ORDER BY id", (RID,))
    assert len(metrics) == 3
    entries = []
    for index, metric in enumerate(metrics):
        path = tmp_path / f"image-{index}.png"
        Image.new("RGB", (2, 2), (index * 60, 0, 0)).save(path)
        content = path.read_bytes()
        entries.append(
            {
                "id": path.name,
                "type": "media.image",
                "path": path.name,
                "sha256": hashlib.sha256(content).hexdigest(),
                "size": len(content),
                "step": metric["step"],
                "key": "prediction",
                "binding": {"record_id": metric["id"]},
            }
        )
    manifest = tmp_path / "resources.json"
    manifest.write_text(
        json.dumps(
            {
                "format": resources.FORMAT,
                "id": "shared-assets",
                "run_id": RID,
                "source": {"uri": "local://shared-assets", "method": "manual-local"},
                "resources": entries,
            }
        )
    )
    imported = resources.import_resources(SOURCE, RID, manifest)
    assert len(imported["bindings"]) == 3
    assert all(binding["status"] == "bound" for binding in imported["bindings"])
    preserved = {
        table: rows(SOURCE, table, "WHERE run_id=?", (RID,))
        for table in (
            "traces",
            "vis_run_state",
            "vis_shared_state",
            "vis_run_producers",
            "vis_metric_producers",
            "vis_episodes",
            "vis_run_attempts",
            "vis_resource_imports",
        )
    }
    versions = rows(SOURCE, "artifact_versions")
    assert json.loads(versions[0]["manifest"])
    assert len(preserved["traces"]) == 3
    assert preserved["vis_metric_producers"]
    report = move(root)
    for table, expected in preserved.items():
        actual = rows(TARGET, table, "WHERE run_id=?", (RID,))
        if table == "vis_run_attempts":
            actual = [{k: v for k, v in row.items() if k != "id"} for row in actual]
            expected = [{k: v for k, v in row.items() if k != "id"} for row in expected]
        assert actual == expected, table
        assert not rows(SOURCE, table, "WHERE run_id=?", (RID,)), table
    moved = rows(TARGET, "metrics", "WHERE run_id=? ORDER BY id", (RID,))
    expected_map = {
        old["id"]: new["id"] for old, new in zip(metrics, moved, strict=True)
    }
    assert report["record_id_map"] == {
        str(old): new for old, new in expected_map.items()
    }
    for path in trace_media:
        assert path in report["resource_paths"]
        assert (
            report["dependency_hashes"][path]
            == hashlib.sha256((root / path).read_bytes()).hexdigest()
        )
    assert all(old != new for old, new in expected_map.items())
    bound = rows(TARGET, "vis_resources", "WHERE run_id=?", (RID,))
    assert len(bound) == 3
    for index, resource in enumerate(bound):
        new_id = expected_map[metrics[index]["id"]]
        assert resource["bound_record_id"] == new_id
        assert json.loads(resource["payload"])["binding_result"]["record_id"] == new_id
        assert (
            resources.read_resource(TARGET, RID, resource["id"])
            == (tmp_path / entries[index]["path"]).read_bytes()
        )
    assert any(
        path.startswith(".visml-resources/sha256/") for path in report["resource_paths"]
    )
    assert rows(SOURCE, "artifact_versions")[0]["manifest"] == versions[0]["manifest"]
    link = rows(TARGET, "external_run_artifact_links", "WHERE run_id=?", (RID,))[0]
    assert link["source_version_id"] == versions[0]["id"]
    assert link["source_project"] == SOURCE
    version = rows(SOURCE, "artifact_versions")[0]
    assert version["producer_run_id"] is None
    assert version["producer_run_name"] is None
    producer_redirect = rows(SOURCE, "vis_artifact_producer_redirects")[0]
    assert producer_redirect == {
        "artifact_version_id": version["id"],
        "source_run_id": RID,
        "source_run_name": "shared display",
        "target_project": TARGET,
        "target_run_id": RID,
        "move_id": report["move_id"],
    }
    assert report["artifact_producer_redirects"] == [
        {**producer_redirect, "source_project": SOURCE}
    ]
    with db(SOURCE) as conn:
        with pytest.raises(m.RunIdentityMoved, match="old ID is reserved"):
            m.check_run_not_redirected(conn, RID)
    for project in (SOURCE, TARGET):
        with db(project) as conn:
            assert not conn.execute("PRAGMA foreign_key_check").fetchall()
