"""Real offline SDK roots; no service, network or external checkpoint access."""

import contextlib
import fcntl
import hashlib
import json
import os
import sqlite3
import sys
import tarfile
from pathlib import Path

import pytest

import trackio
from visml import backup, capture, episodes, fs_ops, resources, storage
from visml import project_bundle as bundles


def test_moved_native_media_is_portable_without_other_project_files(
    isolated_storage, tmp_path
):
    from PIL import Image

    from visml import run_moves, tracking

    root = Path(isolated_storage)
    run = trackio.init(
        project="media-source", id="moved", auto_log_cpu=False, auto_log_gpu=False
    )
    run.log({"image": trackio.Image(Image.new("RGB", (2, 2), "red")), "loss": 0.2})
    run.finish()
    tracking.create_project("media-target")
    run_moves.move_run("media-source", "moved", "media-target", offline=True)
    with storage.db("media-target") as conn:
        values = json.loads(
            conn.execute("SELECT metrics FROM metrics WHERE run_id='moved'").fetchone()[
                0
            ]
        )
    relative = "media/" + values["image"]["file_path"]
    original = (root / relative).read_bytes()
    unrelated = root / "media" / "media-source" / "unrelated.txt"
    unrelated.write_text("Other source project content")
    output = tmp_path / "moved-project.tar"
    report = bundles.export_project("media-target", output)
    assert any(
        item["kind"] == "borrowed-native-media"
        for item in report["external_dependencies"]
    )
    destination = tmp_path / "restored-moved"
    bundles.import_project(output, destination)
    assert (destination / relative).read_bytes() == original
    assert not (destination / "media-source.db").exists()
    assert not (destination / unrelated.relative_to(root)).exists()


def sdk_project(project):
    run = trackio.init(
        project=project,
        id="r1",
        name="run",
        config={"owner": project},
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    run.log({"loss": 0.25}, step=1)
    run.finish()
    return run


def put(root, name, content):
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)
    return path


@pytest.fixture
def source(isolated_storage):
    root = Path(isolated_storage)
    sdk_project("A")
    sdk_project("B")
    put(
        root,
        "notes/a.md",
        b"---\nproject: A\nid: idea-a\ntitle: A idea\n---\nvis://B/run/r1 [other](b.md)\n",
    )
    put(root, "notes/b.md", b"---\nproject: B\n---\nB-PRIVATE-NOTE vis://A/run/r1\n")
    put(root, "notes/shared.md", b"UNSCOPED-SECRET")
    put(root, "notes/.git/history", b"B-PRIVATE-HISTORY")
    put(root, "media/A/r1/console.log", b"A local log")
    put(root, "media/B/r1/console.log", b"B-PRIVATE-MEDIA")
    put(root, "logs/A/r1.txt", b"A associated log")
    put(root, "service.token", b"SERVICE-SECRET")
    put(root, "agent-profiles.json", b"AGENT-CREDENTIAL")
    put(root, "registry-team.db", b"REGISTRY-PRIVATE")
    with storage.db("A") as conn:
        conn.execute("INSERT INTO vis_threads VALUES('t','thread',1)")
        conn.execute(
            "INSERT INTO vis_pages(id,metric_key,identity,runs,thread_id,opened_at) VALUES('p','loss','identity','[\"r1\"]','t',1)"
        )
        conn.execute(
            "INSERT INTO vis_context_snapshots VALUES('s','p','hash','{\"prompt\":\"frozen prompt\"}',1)"
        )
        conn.execute(
            "INSERT INTO vis_analyses VALUES('analysis','p','s','{\"text\":\"analysis\"}',1)"
        )
        conn.execute(
            "INSERT INTO vis_turns VALUES('turn','t','request','s','completed','local',1,2)"
        )
        conn.execute(
            "INSERT INTO vis_thread_events VALUES('t',1,'turn','text','{\"text\":\"assistant answer\"}',1)"
        )
        conn.execute(
            "INSERT INTO vis_metric_cards VALUES('card','loss','identity','{\"text\":\"metric card\"}',1)"
        )
        conn.execute(
            'INSERT OR REPLACE INTO vis_project_info VALUES(1,\'{"repo":"/old-machine/repo"}\')'
        )
        conn.execute(
            "CREATE TABLE vis_note_changes(id TEXT PRIMARY KEY,path TEXT,after_text TEXT,status TEXT,source TEXT,created_at REAL)"
        )
        conn.execute(
            "INSERT INTO vis_note_changes(id,path,after_text,status,source,created_at) VALUES('cross','b.md','B-PROPOSAL-SECRET','proposed','test',1)"
        )
    episodes.record_episode(
        "A",
        "r1",
        step=1,
        split="test",
        sample_id="sample",
        messages=[{"turn": 0, "role": "user", "content": "episode text"}],
    )
    return root


def test_roundtrip_single_project(source, tmp_path):
    checkpoint = put(tmp_path, "external-checkpoint.bin", b"EXTERNAL-CHECKPOINT")
    blob = b"project A artifact"
    digest = hashlib.sha256(blob).hexdigest()
    put(source, f"artifacts/A/blobs/sha256/{digest[:2]}/{digest}", blob)
    put(source, "artifacts/A/unreferenced", b"ORPHAN-SECRET")
    with storage.db("A") as conn:
        conn.execute(
            "INSERT INTO artifacts VALUES(1,'model','checkpoint',NULL,'today')"
        )
        manifest = [
            {"path": "model.bin", "digest": digest, "size": len(blob)},
            {
                "path": "external.bin",
                "ref": checkpoint.as_uri(),
                "digest": "opaque",
                "size": 19,
            },
        ]
        conn.execute(
            "INSERT INTO artifact_versions VALUES(1,1,1,?,?,'{}',?,NULL,NULL,'today')",
            ("f" * 64, json.dumps(manifest), len(blob)),
        )
        conn.execute(
            "INSERT INTO external_run_artifact_links VALUES(1,'r1','run','registry-team',1,'shared','model',1,100,'input','today')"
        )
    bundle = tmp_path / "A.tar"
    result = bundles.export_project("A", bundle, data_dir=source)
    kinds = {d["kind"] for d in result["external_dependencies"]}
    assert {
        "external-artifact",
        "artifact-reference",
        "external-note",
        "project-reference",
        "note-reference",
        "external-note-proposal",
    } <= kinds
    destination = tmp_path / "imported"
    restored = bundles.import_project(bundle, destination)
    assert restored["project"] == "A"
    assert (destination / "media/A/r1/console.log").read_bytes() == b"A local log"
    assert (destination / "logs/A/r1.txt").is_file()
    assert (destination / "notes/a.md").read_bytes() == (
        source / "notes/a.md"
    ).read_bytes()
    with sqlite3.connect(destination / "A.db") as conn:
        assert conn.execute("PRAGMA integrity_check").fetchone() == ("ok",)
        assert (
            conn.execute("SELECT payload FROM vis_context_snapshots").fetchone()[0]
            == '{"prompt":"frozen prompt"}'
        )
        assert conn.execute("SELECT COUNT(*) FROM vis_analyses").fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM vis_episodes").fetchone()[0] == 1
        assert conn.execute("SELECT status FROM vis_turns").fetchone()[0] == "completed"
        assert (
            "assistant answer"
            in conn.execute("SELECT payload FROM vis_thread_events").fetchone()[0]
        )
        assert conn.execute("SELECT id FROM vis_metric_cards").fetchone()[0] == "card"
        assert (
            "/old-machine/repo"
            in conn.execute("SELECT payload FROM vis_project_info").fetchone()[0]
        )
        assert conn.execute("SELECT COUNT(*) FROM vis_note_changes").fetchone()[0] == 0
        assert (
            conn.execute(
                "SELECT source_project FROM external_run_artifact_links"
            ).fetchone()[0]
            == "registry-team"
        )
        assert conn.execute("SELECT COUNT(*) FROM metrics").fetchone()[0] > 0
    contents = b"".join(p.read_bytes() for p in destination.rglob("*") if p.is_file())
    for secret in [
        b"B-PRIVATE",
        b"SERVICE-SECRET",
        b"AGENT-CREDENTIAL",
        b"REGISTRY-PRIVATE",
        b"ORPHAN-SECRET",
        b"UNSCOPED-SECRET",
        b"B-PROPOSAL-SECRET",
        b"EXTERNAL-CHECKPOINT",
    ]:
        assert secret not in contents
    assert not (destination / "B.db").exists()
    assert "reconfigure" in " ".join(restored["warnings"])
    with pytest.raises(FileExistsError):
        bundles.import_project(bundle, destination)
    with pytest.raises(FileExistsError):
        bundles.export_project("A", bundle, data_dir=source)


@pytest.mark.parametrize("kind", ["symlink", "hardlink"])
def test_links_rejected(source, tmp_path, kind):
    original = source / "notes/a.md"
    link = source / "notes/link.md"
    if kind == "symlink":
        link.symlink_to(original)
    else:
        os.link(original, link)
    with pytest.raises(backup.BackupError):
        bundles.export_project("A", tmp_path / "out.tar", data_dir=source)
    assert not (tmp_path / "out.tar").exists()


def test_offline_service_and_writer(source, tmp_path):
    with (source / "service.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with pytest.raises(backup.BackupError, match="Service is active"):
            bundles.export_project("A", tmp_path / "out.tar", data_dir=source)
    with sqlite3.connect(source / "A.db") as conn:
        conn.execute("BEGIN IMMEDIATE")
        with pytest.raises(backup.BackupError, match="writer is active"):
            bundles.export_project("A", tmp_path / "out.tar", data_dir=source)


def test_live_sdk_writer_rejected(isolated_storage, tmp_path):
    sdk_project("A")
    with storage.db("A") as conn:
        conn.execute(
            "UPDATE vis_run_state SET status='running',provenance=?",
            (json.dumps({"pid": os.getpid()}),),
        )
    with pytest.raises(backup.BackupError, match="Active SDK writer"):
        bundles.export_project("A", tmp_path / "out.tar")


def test_changed_source_no_publication(source, tmp_path, monkeypatch):
    original = backup.create_backup

    def mutate(*args, **kwargs):
        result = original(*args, **kwargs)
        (source / "notes/a.md").write_text("changed")
        return result

    monkeypatch.setattr(backup, "create_backup", mutate)
    with pytest.raises(backup.BackupError, match="Source changed"):
        bundles.export_project("A", tmp_path / "out.tar", data_dir=source)
    assert not (tmp_path / "out.tar").exists()


def test_import_rejects_whole_backup(source, tmp_path):
    # A valid backup archive is still not a single-project portable bundle.
    bundle = tmp_path / "whole.tar"
    clean = tmp_path / "clean"
    clean.mkdir()
    put(clean, "unrelated", b"data")
    backup.create_backup(bundle, data_dir=clean)
    with pytest.raises(backup.BackupError, match="metadata"):
        bundles.import_project(bundle, tmp_path / "dest")
    assert not (tmp_path / "dest").exists()


def test_corrupt_hash_atomic(source, tmp_path):
    bundle = tmp_path / "A.tar"
    bundles.export_project("A", bundle, data_dir=source)
    with tarfile.open(bundle) as archive:
        offset = archive.getmember("data/notes/a.md").offset_data
    with bundle.open("r+b") as stream:
        stream.seek(offset)
        stream.write(b"!")
    with pytest.raises(backup.BackupError, match="hash"):
        bundles.import_project(bundle, tmp_path / "dest")
    assert not (tmp_path / "dest").exists()


def test_limits_and_path_validation(source, tmp_path, monkeypatch):
    with pytest.raises(ValueError):
        bundles.export_project("../A", tmp_path / "out.tar", data_dir=source)
    with pytest.raises(backup.BackupError, match="outside"):
        bundles.export_project("A", source / "out.tar", data_dir=source)
    monkeypatch.setattr(fs_ops, "MAX_FILES", 1)
    with pytest.raises(backup.BackupError, match="Too many"):
        bundles.export_project("A", tmp_path / "out.tar", data_dir=source)


@pytest.mark.parametrize("name", ["../escape", "/absolute", "data/../../escape"])
def test_import_unsafe_tar_paths(tmp_path, name):
    bundle = tmp_path / "unsafe.tar"
    with tarfile.open(bundle, "w", format=tarfile.USTAR_FORMAT) as archive:
        archive.addfile(tarfile.TarInfo(name))
    with pytest.raises(backup.BackupError):
        bundles.import_project(bundle, tmp_path / "dest")
    assert not (tmp_path / "dest").exists()
    assert not (tmp_path / "escape").exists()


def test_structured_frozen_note_dependencies(source, tmp_path):
    with storage.db("A") as conn:
        conn.execute(
            "UPDATE vis_context_snapshots SET payload=?",
            (
                json.dumps(
                    {
                        "prompt": "frozen",
                        "related_notes": [{"path": "b.md", "hash": "historical"}],
                    }
                ),
            ),
        )
    result = bundles.export_project("A", tmp_path / "out.tar", data_dir=source)
    assert {
        "kind": "external-note-reference",
        "source": "vis_context_snapshots",
        "target": "b.md",
    } in result["external_dependencies"]
    assert any(d["kind"] == "source-repo" for d in result["external_dependencies"])


def test_corrupt_artifact_blob_no_output(source, tmp_path):
    digest = "a" * 64
    put(source, f"artifacts/A/blobs/sha256/{digest[:2]}/{digest}", b"wrong bytes")
    with storage.db("A") as conn:
        conn.execute(
            "INSERT INTO artifacts VALUES(1,'model','checkpoint',NULL,'today')"
        )
        manifest = [{"path": "weights", "digest": digest, "size": 11}]
        conn.execute(
            "INSERT INTO artifact_versions VALUES(1,1,1,?,?,'{}',11,NULL,NULL,'today')",
            ("f" * 64, json.dumps(manifest)),
        )
    with pytest.raises(backup.BackupError, match="manifest|integrity"):
        bundles.export_project("A", tmp_path / "out.tar", data_dir=source)
    assert not (tmp_path / "out.tar").exists()


def test_real_capture_sdk_logs_roundtrip(isolated_storage, tmp_path, monkeypatch):
    root = Path(isolated_storage)
    code = """import trackio, sys
r = trackio.init(project="A", auto_log_cpu=False, auto_log_gpu=False)
r.log({"loss": 0.75}, step=7)
r.finish()
print("A SDK stdout")
print("A SDK stderr", file=sys.stderr)
"""
    assert (
        capture.run_command("A", [sys.executable, "-c", code], run_id="captured") == 0
    )
    assert (
        capture.run_command(
            "B", [sys.executable, "-c", 'print("B-CAPTURE-SECRET")'], run_id="captured"
        )
        == 0
    )
    bundle = tmp_path / "capture.tar"
    bundles.export_project("A", bundle, data_dir=root)
    destination = tmp_path / "imported"
    bundles.import_project(bundle, destination)
    for stream in ("stdout", "stderr"):
        relative = f"runs/A/captured/{stream}.log"
        assert (destination / relative).read_bytes() == (root / relative).read_bytes()
        assert f"A SDK {stream}" in (destination / relative).read_text()
    assert not (destination / "runs/B").exists()
    with sqlite3.connect(destination / "A.db") as conn:
        assert (
            conn.execute("SELECT step FROM metrics WHERE run_id='captured'").fetchone()[
                0
            ]
            == 7
        )
    monkeypatch.setattr(capture, "data_root", lambda: destination)
    monkeypatch.setattr("trackio.sqlite_storage.TRACKIO_DIR", destination)
    assert "A SDK stdout" in capture.captured_logs("A", "captured", "stdout")["text"]


@pytest.fixture
def resource_source(source, tmp_path):
    for project in ("A", "B"):
        directory = tmp_path / (project + "-inputs")
        directory.mkdir()
        console = f"{project}-RESOURCE-CONSOLE".encode()
        image = b"\x89PNG\r\n\x1a\n" + project.encode() + b"-RESOURCE-IMAGE"
        entries = []
        for identity, payload, kind in (
            ("stdout", console, "console.stdout"),
            ("image", image, "media.image"),
        ):
            put(directory, identity, payload)
            entries.append(
                {
                    "id": identity,
                    "type": kind,
                    "path": identity,
                    "sha256": hashlib.sha256(payload).hexdigest(),
                    "size": len(payload),
                    "step": 1 if identity == "image" else None,
                    "key": "prediction" if identity == "image" else None,
                }
            )
        checkpoint = put(
            directory, "checkpoint.pt", f"{project}-CHECKPOINT-SECRET".encode()
        )
        entries.append(
            {
                "id": "model",
                "type": "artifact",
                "step": None,
                "key": None,
                "local_ref": str(checkpoint),
                "source_uri": f"wandb://entity/{project}/model:v1",
                "aliases": ["best"],
                "version": "v1",
                "relationship": "output",
            }
        )
        manifest = {
            "format": resources.FORMAT,
            "id": "assets",
            "run_id": "r1",
            "source": {"uri": f"wandb://entity/{project}/r1", "method": "manual-local"},
            "resources": entries,
        }
        manifest_path = put(directory, "resources.json", json.dumps(manifest).encode())
        report = resources.import_resources(project, "r1", manifest_path)
        assert report["available"] == 2 and report["reference_only"] == 1
    put(
        source,
        ".visml-resources/sha256/ff/" + "f" * 64,
        b"UNREFERENCED-RESOURCE-SECRET",
    )
    return source


def test_resources_roundtrip_only_referenced_project_blobs(
    resource_source, tmp_path, monkeypatch
):
    expected = resources.list_resources("A", "r1")
    paths = {r["managed_path"] for r in expected if r["status"] == "available"}
    bundle = tmp_path / "resources.tar"
    exported = bundles.export_project("A", bundle, data_dir=resource_source)
    assert any(
        d["kind"] == "resource-artifact-reference" and "checkpoint.pt" in d["target"]
        for d in exported["external_dependencies"]
    )
    destination = tmp_path / "imported"
    bundles.import_project(bundle, destination)
    actual = {
        p.relative_to(destination).as_posix()
        for p in (destination / ".visml-resources").rglob("*")
        if p.is_file()
    }
    assert actual == paths
    contents = b"".join(p.read_bytes() for p in destination.rglob("*") if p.is_file())
    for secret in (
        b"B-RESOURCE-CONSOLE",
        b"B-RESOURCE-IMAGE",
        b"UNREFERENCED-RESOURCE-SECRET",
        b"A-CHECKPOINT-SECRET",
        b"B-CHECKPOINT-SECRET",
    ):
        assert secret not in contents
    monkeypatch.setattr(resources, "data_root", lambda: destination)
    monkeypatch.setattr("trackio.sqlite_storage.TRACKIO_DIR", destination)
    assert resources.list_resources("A", "r1") == expected
    assert resources.read_resource("A", "r1", "stdout") == b"A-RESOURCE-CONSOLE"
    assert resources.read_resource("A", "r1", "image").startswith(b"\x89PNG")
    with pytest.raises(ValueError, match="no verified local bytes"):
        resources.read_resource("A", "r1", "model")


@pytest.mark.parametrize("fault", ["missing", "corrupt", "traversal", "other_blob"])
def test_resource_export_rejects_invalid_managed_bytes(
    resource_source, tmp_path, fault
):
    record = next(r for r in resources.list_resources("A", "r1") if r["id"] == "stdout")
    path = resource_source / record["managed_path"]
    if fault == "missing":
        path.unlink()
    elif fault == "corrupt":
        path.write_bytes(b"corruption")
    else:
        record["managed_path"] = (
            "../external"
            if fault == "traversal"
            else next(
                r["managed_path"]
                for r in resources.list_resources("B", "r1")
                if r["id"] == "stdout"
            )
        )
        with storage.db("A") as conn:
            conn.execute(
                "UPDATE vis_resources SET payload=? WHERE id='stdout'",
                (json.dumps(record),),
            )
    with pytest.raises(backup.BackupError, match="Invalid managed resource"):
        bundles.export_project("A", tmp_path / "out.tar", data_dir=resource_source)
    assert not (tmp_path / "out.tar").exists()


def test_import_rejects_unreferenced_resource_blob(resource_source, tmp_path):
    bundle = tmp_path / "good.tar"
    bundles.export_project("A", bundle, data_dir=resource_source)
    stage = tmp_path / "stage"
    backup.restore_backup(bundle, stage)
    put(stage, ".visml-resources/sha256/ff/" + "f" * 64, b"OTHER-PROJECT-RESOURCE")
    tampered = tmp_path / "tampered.tar"
    backup.create_backup(tampered, data_dir=stage)
    with pytest.raises(backup.BackupError, match="unreferenced resource"):
        bundles.import_project(tampered, tmp_path / "dest")
    assert not (tmp_path / "dest").exists()


def test_frozen_history_external_data_warning(source, tmp_path):
    with storage.db("A") as conn:
        payload = {
            "prompt": "historical quoted cross-project raw data",
            "related_notes": [{"path": "b.md", "hash": "old"}],
        }
        conn.execute(
            "UPDATE vis_context_snapshots SET payload=?", (json.dumps(payload),)
        )
    bundle = tmp_path / "frozen.tar"
    exported = bundles.export_project("A", bundle, data_dir=source)
    imported = bundles.import_project(bundle, tmp_path / "dest")
    for result in (exported, imported):
        assert any(
            "raw data" in w and "other projects" in w for w in result["warnings"]
        )
    with sqlite3.connect(tmp_path / "dest/A.db") as conn:
        assert (
            json.loads(
                conn.execute("SELECT payload FROM vis_context_snapshots").fetchone()[0]
            )
            == payload
        )


def test_legacy_workspace_db_not_exported_and_strictly_validated_on_v1_import(
    source, tmp_path
):
    # Even if a legacy global vis-workspace.db exists on disk, project export ignores it
    # (notes are pure Markdown + Git; legacy proposal DB is decoupled from single-project bundles).
    with sqlite3.connect(source / "vis-workspace.db") as conn:
        conn.execute(
            "CREATE TABLE vis_threads(id TEXT PRIMARY KEY, title TEXT, created_at REAL)"
        )
        conn.execute("INSERT INTO vis_threads VALUES('private','B-WORKSPACE-SECRET',1)")
    bundle = tmp_path / "workspace.tar"
    bundles.export_project("A", bundle, data_dir=source)
    destination = tmp_path / "imported"
    bundles.import_project(bundle, destination)
    assert not (destination / "vis-workspace.db").exists()

    # 1. Legacy v1 bundle with owned `vis_note_changes` imports cleanly, strips deprecated DB, and warns.
    valid_stage = tmp_path / "legacy-valid-stage"
    bundles.import_project(bundle, valid_stage)
    with sqlite3.connect(valid_stage / "vis-workspace.db") as conn:
        conn.execute("CREATE TABLE vis_note_changes(id TEXT PRIMARY KEY, path TEXT)")
        conn.execute("INSERT INTO vis_note_changes VALUES('ok','a.md')")
    legacy_ok = tmp_path / "legacy-ok.tar"
    backup.create_backup(legacy_ok, data_dir=valid_stage)
    restored = tmp_path / "restored-legacy"
    res = bundles.import_project(legacy_ok, restored)
    assert res["project"] == "A"
    assert res["ignored_legacy_proposals"] == 1
    assert any("vis-workspace.db" in w for w in res["warnings"])
    assert not (restored / "vis-workspace.db").exists()

    # 2. Legacy v1 bundle with non-project proposal (`b.md`) MUST be rejected.
    with sqlite3.connect(destination / "vis-workspace.db") as conn:
        conn.execute("CREATE TABLE vis_note_changes(id TEXT PRIMARY KEY, path TEXT)")
        conn.execute("INSERT INTO vis_note_changes VALUES('x','b.md')")
    tampered = tmp_path / "tampered-workspace.tar"
    backup.create_backup(tampered, data_dir=destination)
    with pytest.raises(backup.BackupError, match="non-project workspace proposals"):
        bundles.import_project(tampered, tmp_path / "rejected")
    assert not (tmp_path / "rejected").exists()

    # 3. Legacy v1 bundle with extra tables in `vis-workspace.db` MUST be rejected.
    extra_stage = tmp_path / "legacy-extra-stage"
    bundles.import_project(bundle, extra_stage)
    with sqlite3.connect(extra_stage / "vis-workspace.db") as conn:
        conn.execute("CREATE TABLE vis_note_changes(id TEXT PRIMARY KEY, path TEXT)")
        conn.execute("CREATE TABLE vis_threads(id TEXT PRIMARY KEY)")
    tampered_extra = tmp_path / "tampered-extra.tar"
    backup.create_backup(tampered_extra, data_dir=extra_stage)
    with pytest.raises(backup.BackupError, match="non-project workspace data"):
        bundles.import_project(tampered_extra, tmp_path / "rejected-extra")
    assert not (tmp_path / "rejected-extra").exists()


def test_import_rejects_other_project_payload(source, tmp_path):
    stage = tmp_path / "staging"
    stage.mkdir()
    put(
        stage,
        "project-bundle.json",
        json.dumps(
            {
                "format": "visml-project-bundle",
                "version": 1,
                "project": "A",
                "external_dependencies": [],
            }
        ).encode(),
    )
    # Use a valid SQLite image, so rejection is scope rather than tar/hash failure.
    with contextlib.closing(sqlite3.connect(source / "A.db")) as src:
        with contextlib.closing(sqlite3.connect(stage / "A.db")) as dst:
            src.backup(dst)
    put(stage, "media/B/secret", b"secret")
    bundle = tmp_path / "bad.tar"
    backup.create_backup(bundle, data_dir=stage)
    with pytest.raises(backup.BackupError, match="Unexpected"):
        bundles.import_project(bundle, tmp_path / "dest")
    assert not (tmp_path / "dest").exists()
