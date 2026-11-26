"""Real temporary SDK/SQLite and files only; no network or external W&B data."""

import base64
import hashlib
import json
import os
import sqlite3
from concurrent.futures import ThreadPoolExecutor

import pytest

import trackio
from visml import imports, resources
from visml.storage import data_root, db

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1cAAAAASUVORK5CYII="
)
PROJECT, RUN = "resources-test", "resources-run"


@pytest.fixture
def sdk_run():
    run = trackio.init(
        project=PROJECT,
        id=RUN,
        name="resource SDK test",
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    run.log({"loss": 0.5}, step=7)
    run.finish()
    return RUN


def asset(tmp_path, name="image.png", content=PNG, kind="media.image", **extra):
    path = tmp_path / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)
    return {
        "id": name,
        "type": kind,
        "path": name,
        "sha256": hashlib.sha256(content).hexdigest(),
        "size": len(content),
        "step": 7 if kind.startswith("media.") else None,
        "key": "prediction" if kind.startswith("media.") else None,
        **extra,
    }


def manifest(tmp_path, entries, *, manifest_id="local-assets", run_id=RUN):
    value = {
        "format": resources.FORMAT,
        "id": manifest_id,
        "run_id": run_id,
        "source": {"uri": "wandb://offline/project/run", "method": "manual-local"},
        "resources": entries,
    }
    path = tmp_path / "manifest.json"
    path.write_text(json.dumps(value), encoding="utf-8")
    return path


def history():
    with db(PROJECT) as conn:
        return [dict(row) for row in conn.execute("SELECT * FROM metrics ORDER BY id")]


def test_real_sdk_resources_console_and_reference_only_artifact(tmp_path, sdk_run):
    before = history()
    capture = data_root() / "runs" / PROJECT / RUN / "capture.log"
    capture.parent.mkdir(parents=True, exist_ok=True)
    capture.write_bytes(b"existing SDK capture, never replace\n")
    entries = [
        asset(tmp_path),
        asset(tmp_path, "stdout.txt", "训练 stdout\n".encode(), "console.stdout"),
        asset(tmp_path, "stderr.txt", b"stderr\n", "console.stderr"),
        {
            "id": "weights",
            "type": "artifact",
            "step": None,
            "key": None,
            "source_uri": "wandb://offline/model:v3",
            "local_ref": "/never/open/checkpoint.pt",
            "version": "v3",
            "aliases": ["best"],
            "relationship": "output",
        },
    ]
    path = manifest(tmp_path, entries)
    report = resources.import_resources(PROJECT, RUN, path)
    assert report["available"] == 3 and report["reference_only"] == 1
    assert report["unsupported"] == [] and not report["skipped"]
    assert resources.read_resource(PROJECT, RUN, "image.png") == PNG
    assert (
        resources.read_resource(PROJECT, RUN, "stdout.txt") == "训练 stdout\n".encode()
    )
    assert resources.read_resource(PROJECT, RUN, "stderr.txt") == b"stderr\n"
    with pytest.raises(ValueError, match="no verified local bytes"):
        resources.read_resource(PROJECT, RUN, "weights")
    assert capture.read_bytes() == b"existing SDK capture, never replace\n"
    assert history() == before
    catalog = resources.list_resources(PROJECT, RUN)
    assert all(r["source"]["method"] == "manual-local" for r in catalog)
    assert str(tmp_path) not in json.dumps(catalog)
    retry = resources.import_resources(PROJECT, RUN, path)
    assert retry == {**report, "skipped": True}
    assert resources.list_resources(PROJECT, RUN) == catalog
    # Source assets may disappear after migration; reads only use managed blobs.
    (tmp_path / "image.png").unlink()
    assert resources.read_resource(PROJECT, RUN, "image.png") == PNG


def test_imported_source_history_exact_binding_and_no_scalar_conversion(tmp_path):
    value = {
        "format": "visml.wandb-export.v1",
        "source": {"base_url": "http://localhost", "path": "u/p/r"},
        "run": {"id": RUN, "name": "imported", "config": {}, "summary": {}},
        "history": [{"_step": 7, "loss": 0.5}, {"_step": 7, "loss": 0.25}],
    }
    imports.import_export(PROJECT, value)
    before = history()
    entries = [
        asset(tmp_path, "exact.png", binding={"log_id": before[1]["log_id"]}),
        asset(
            tmp_path, "record.png", key="other", binding={"record_id": before[0]["id"]}
        ),
        asset(
            tmp_path, "scalar.png", key="loss", binding={"record_id": before[0]["id"]}
        ),
        asset(
            tmp_path, "wrong-step.png", step=8, binding={"record_id": before[0]["id"]}
        ),
        asset(tmp_path, "missing.png", binding={"log_id": "wandb:nonexistent"}),
        asset(tmp_path, "unbound.png"),
    ]
    report = resources.import_resources(PROJECT, RUN, manifest(tmp_path, entries))
    bindings = {r["id"]: r for r in report["bindings"]}
    assert bindings["exact.png"]["record_id"] == before[1]["id"]
    assert bindings["record.png"]["record_id"] == before[0]["id"]
    assert bindings["scalar.png"]["reason"] == "existing_history_value"
    assert bindings["wrong-step.png"]["reason"] == "step_mismatch"
    assert bindings["missing.png"]["reason"] == "record_not_found"
    assert "unbound.png" not in bindings
    assert history() == before and imports.verify_import(PROJECT, value)["ok"]


def test_unknown_and_unverifiable_resources_are_honestly_unsupported(tmp_path, sdk_run):
    entries = [
        asset(tmp_path, "fake.png", b"not actually an image"),
        {
            "id": "remote",
            "type": "media.image",
            "step": 7,
            "key": "image",
            "source_uri": "https://never-fetch.invalid/image.png",
            "binding": {"record_id": 1},
        },
        asset(tmp_path, "unknown.dat", b"opaque", "media.unknown"),
    ]
    report = resources.import_resources(PROJECT, RUN, manifest(tmp_path, entries))
    assert report["available"] == 0
    assert {r["reason"] for r in report["unsupported"]} == {
        "unrecognized_media_signature",
        "unverifiable_local_reference",
        "unknown_type",
    }
    assert report["bindings"][0]["reason"] == "resource_unsupported"
    for record in resources.list_resources(PROJECT, RUN):
        assert record["status"] == "unsupported"
        with pytest.raises(ValueError):
            resources.read_resource(PROJECT, RUN, record["id"])


@pytest.mark.parametrize(
    "bad_path",
    [
        "../outside",
        "/etc/passwd",
        "a/../image.png",
        "./image.png",
        "a//image.png",
        "a\\image.png",
        "",
        "a/./image.png",
    ],
)
def test_path_escape_rejected_before_reads(tmp_path, sdk_run, bad_path):
    entry = asset(tmp_path)
    entry["path"] = bad_path
    with pytest.raises(ValueError, match="path"):
        resources.import_resources(PROJECT, RUN, manifest(tmp_path, [entry]))
    assert resources.list_resources(PROJECT, RUN) == []


@pytest.mark.parametrize(
    "kind",
    [
        "asset",
        "asset_parent",
        "manifest",
        "manifest_parent",
        "managed",
        "managed_parent",
    ],
)
def test_symlinks_rejected_everywhere(tmp_path, sdk_run, kind):
    entry = asset(tmp_path, "nested/image.png")
    path = manifest(tmp_path, [entry])
    if kind == "asset":
        target = tmp_path / "real.png"
        (tmp_path / entry["path"]).rename(target)
        (tmp_path / entry["path"]).symlink_to(target)
    elif kind == "asset_parent":
        (tmp_path / "nested").rename(tmp_path / "real")
        (tmp_path / "nested").symlink_to(tmp_path / "real", target_is_directory=True)
    elif kind == "manifest":
        path.rename(tmp_path / "real.json")
        path.symlink_to(tmp_path / "real.json")
    elif kind == "manifest_parent":
        alias = tmp_path / "alias"
        alias.symlink_to(tmp_path, target_is_directory=True)
        path = alias / path.name
    elif kind == "managed_parent":
        outside = tmp_path / "outside"
        outside.mkdir()
        (data_root() / ".visml-resources").symlink_to(outside, target_is_directory=True)
    else:
        folder = data_root() / ".visml-resources" / "sha256" / entry["sha256"][:2]
        folder.mkdir(parents=True)
        (folder / entry["sha256"]).symlink_to(tmp_path / entry["path"])
    with pytest.raises((ValueError, OSError)):
        resources.import_resources(PROJECT, RUN, path)
    assert resources.list_resources(PROJECT, RUN) == []


@pytest.mark.parametrize("kind", ["id", "path", "hardlink", "binding", "json_key"])
def test_duplicates_are_rejected(tmp_path, sdk_run, kind):
    first = asset(tmp_path)
    second = asset(tmp_path, "second.png", key="second")
    if kind == "id":
        second["id"] = first["id"]
    elif kind == "path":
        second["path"] = first["path"]
    elif kind == "hardlink":
        (tmp_path / "second.png").unlink()
        os.link(tmp_path / "image.png", tmp_path / "second.png")
    else:
        first["binding"] = second["binding"] = {"record_id": 1}
        second["key"] = first["key"]
    path = manifest(tmp_path, [first, second])
    if kind == "json_key":
        path.write_text(
            path.read_text().replace(
                '"id": "local-assets"', '"id": "x", "id": "local-assets"'
            )
        )
    with pytest.raises(ValueError, match="Duplicate"):
        resources.import_resources(PROJECT, RUN, path)
    assert resources.list_resources(PROJECT, RUN) == []


@pytest.mark.parametrize(
    "mutation",
    [
        "hash",
        "size",
        "file",
        "total",
        "manifest",
        "count",
        "step",
        "key",
        "artifact_file",
        "console_utf8",
        "field",
        "nan",
    ],
)
def test_limits_and_invalid_input_roll_back(tmp_path, sdk_run, monkeypatch, mutation):
    entry = asset(tmp_path)
    if mutation == "hash":
        entry["sha256"] = "0" * 64
    elif mutation == "size":
        entry["size"] += 1
    elif mutation == "file":
        monkeypatch.setattr(resources, "MAX_FILE_BYTES", 10)
    elif mutation == "total":
        monkeypatch.setattr(resources, "MAX_TOTAL_BYTES", 10)
    elif mutation == "manifest":
        monkeypatch.setattr(resources, "MAX_MANIFEST_BYTES", 10)
    elif mutation == "count":
        monkeypatch.setattr(resources, "MAX_RESOURCES", 0)
    elif mutation == "step":
        entry["step"] = True
    elif mutation == "key":
        entry["key"] = None
    elif mutation == "artifact_file":
        entry.update(type="artifact", step=None, key=None)
    elif mutation == "console_utf8":
        entry = asset(tmp_path, "stdout.txt", b"\xff", "console.stdout")
    elif mutation == "field":
        entry["unrecognized"] = 1
    elif mutation == "nan":
        entry["step"] = float("nan")
    with pytest.raises((ValueError, UnicodeError)):
        resources.import_resources(PROJECT, RUN, manifest(tmp_path, [entry]))
    assert resources.list_resources(PROJECT, RUN) == []


@pytest.mark.parametrize("mutation", ["asset", "manifest", "replace", "directory"])
def test_input_changes_during_copy_are_rejected(
    tmp_path, sdk_run, monkeypatch, mutation
):
    selected = tmp_path / "selected"
    selected.mkdir()
    entry = asset(selected)
    path = manifest(selected, [entry])
    original = resources._publish_blob

    def changed(handle, item):
        result = original(handle, item)
        if mutation == "asset":
            (selected / "image.png").write_bytes(PNG + b"changed")
        elif mutation == "manifest":
            path.write_text(path.read_text() + " ")
        elif mutation == "replace":
            other = selected / "replacement.png"
            other.write_bytes(PNG)
            other.replace(selected / "image.png")
        else:
            selected.rename(tmp_path / "moved")
            selected.mkdir()
        return result

    monkeypatch.setattr(resources, "_publish_blob", changed)
    with pytest.raises((ValueError, OSError)):
        resources.import_resources(PROJECT, RUN, path)
    assert resources.list_resources(PROJECT, RUN) == []


def test_atomic_failure_retry_and_immutable_ids(tmp_path, sdk_run):
    first = asset(tmp_path)
    second = asset(tmp_path, "second.png")
    path = manifest(tmp_path, [first, second])
    (tmp_path / "second.png").unlink()
    with pytest.raises(FileNotFoundError):
        resources.import_resources(PROJECT, RUN, path)
    assert resources.list_resources(PROJECT, RUN) == []
    asset(tmp_path, "second.png")
    report = resources.import_resources(PROJECT, RUN, path)
    assert report["available"] == 2 and not report["skipped"]
    catalog = resources.list_resources(PROJECT, RUN)
    # Changing a manifest with an existing ID never overwrites metadata.
    path.write_text(path.read_text() + " ")
    with pytest.raises(ValueError, match="Manifest ID conflict"):
        resources.import_resources(PROJECT, RUN, path)
    path = manifest(tmp_path, [first], manifest_id="different")
    with pytest.raises(ValueError, match="Resource ID conflict"):
        resources.import_resources(PROJECT, RUN, path)
    assert resources.list_resources(PROJECT, RUN) == catalog


def test_corrupt_managed_blob_cannot_be_overwritten_or_read(tmp_path, sdk_run):
    entry = asset(tmp_path)
    path = manifest(tmp_path, [entry])
    resources.import_resources(PROJECT, RUN, path)
    record = resources.list_resources(PROJECT, RUN)[0]
    blob = data_root() / record["managed_path"]
    blob.write_bytes(b"tampered")
    with pytest.raises(ValueError, match="hash/size conflict"):
        resources.import_resources(PROJECT, RUN, path)
    assert blob.read_bytes() == b"tampered"
    with pytest.raises(ValueError, match="hash/size conflict"):
        resources.read_resource(PROJECT, RUN, entry["id"])


def test_binding_conflict_rolls_back_entire_new_manifest(tmp_path, sdk_run):
    row = history()[0]
    first = asset(tmp_path, binding={"record_id": row["id"]})
    resources.import_resources(PROJECT, RUN, manifest(tmp_path, [first]))
    second = asset(tmp_path, "second.png", binding={"log_id": row["log_id"]})
    with pytest.raises(ValueError, match="binding conflict"):
        resources.import_resources(
            PROJECT, RUN, manifest(tmp_path, [second], manifest_id="second")
        )
    assert len(resources.list_resources(PROJECT, RUN)) == 1
    with db(PROJECT) as conn:
        assert (
            conn.execute("SELECT COUNT(*) FROM vis_resource_imports").fetchone()[0] == 1
        )


def test_concurrent_identical_retries_and_current_data_root(tmp_path, sdk_run):
    entry = asset(tmp_path)
    path = manifest(tmp_path, [entry])
    with ThreadPoolExecutor(max_workers=2) as pool:
        reports = list(
            pool.map(lambda _: resources.import_resources(PROJECT, RUN, path), range(2))
        )
    assert sorted(r["skipped"] for r in reports) == [False, True]
    records = resources.list_resources(PROJECT, RUN)
    assert len(records) == 1
    blob = data_root() / records[0]["managed_path"]
    assert blob.is_file() and blob.read_bytes() == PNG
    assert not list(blob.parent.glob(".tmp-*"))


def test_missing_run_readonly_list_and_metadata_cleanup(tmp_path, sdk_run):
    with db(PROJECT) as conn:
        schema_before = conn.execute("PRAGMA schema_version").fetchone()[0]
    assert resources.list_resources(PROJECT, RUN) == []
    with db(PROJECT) as conn:
        # Migration 7 now owns the tables; a read must not change schema/data.
        assert conn.execute("PRAGMA schema_version").fetchone()[0] == schema_before
        assert conn.execute("SELECT COUNT(*) FROM vis_resources").fetchone()[0] == 0
        assert (
            conn.execute("SELECT COUNT(*) FROM vis_resource_imports").fetchone()[0] == 0
        )
    entry = asset(tmp_path)
    path = manifest(tmp_path, [entry], run_id="nonexistent")
    with pytest.raises(FileNotFoundError, match="Run not found"):
        resources.import_resources(PROJECT, "nonexistent", path)
    resources.import_resources(PROJECT, RUN, manifest(tmp_path, [entry]))
    blob = data_root() / resources.list_resources(PROJECT, RUN)[0]["managed_path"]
    # Main agent's deletion integration only needs to delete the parent ledger.
    with db(PROJECT) as conn:
        conn.execute("DELETE FROM vis_resource_imports WHERE run_id=?", (RUN,))
    assert resources.list_resources(PROJECT, RUN) == []
    assert blob.is_file()  # Intentionally retained for content-addressed GC.
    with pytest.raises(FileNotFoundError):
        resources.list_resources(PROJECT, "nonexistent")
    with pytest.raises(FileNotFoundError):
        resources.read_resource(PROJECT, RUN, "nonexistent")


def test_real_native_sdk_media_is_never_replaced_by_resources(tmp_path):
    from PIL import Image

    run_id = "native-sdk"
    run = trackio.init(
        project=PROJECT, id=run_id, auto_log_cpu=False, auto_log_gpu=False
    )
    run.log({"native": trackio.Image(Image.new("RGB", (2, 2), "red"))}, step=7)
    run.finish()
    before = history()
    entry = asset(tmp_path, key="native", binding={"record_id": before[0]["id"]})
    report = resources.import_resources(
        PROJECT, run_id, manifest(tmp_path, [entry], run_id=run_id)
    )
    assert report["bindings"][0]["reason"] == "existing_history_value"
    assert report["available"] == 1
    assert history() == before
    assert resources.read_resource(PROJECT, run_id, entry["id"]) == PNG


def test_sqlite_failure_after_ledger_insert_rolls_back_and_retries(tmp_path, sdk_run):
    path = manifest(tmp_path, [asset(tmp_path)])
    with db(PROJECT) as conn:
        resources.ensure_schema(conn)
        conn.execute(
            "CREATE TRIGGER fail_resource_insert BEFORE INSERT ON vis_resources BEGIN SELECT RAISE(ABORT,'injected transaction failure'); END"
        )
    with pytest.raises(sqlite3.IntegrityError, match="injected transaction failure"):
        resources.import_resources(PROJECT, RUN, path)
    with db(PROJECT) as conn:
        assert (
            conn.execute("SELECT COUNT(*) FROM vis_resource_imports").fetchone()[0] == 0
        )
        assert conn.execute("SELECT COUNT(*) FROM vis_resources").fetchone()[0] == 0
        conn.execute("DROP TRIGGER fail_resource_insert")
    assert resources.import_resources(PROJECT, RUN, path)["available"] == 1
    assert resources.read_resource(PROJECT, RUN, "image.png") == PNG


@pytest.mark.parametrize("attack", ["corrupt", "symlink"])
def test_managed_blob_changes_before_commit_are_rejected(
    tmp_path, sdk_run, monkeypatch, attack
):
    path = manifest(tmp_path, [asset(tmp_path)])
    publish = resources._publish_blob

    def changed(*args):
        relative, scanned = publish(*args)
        blob = data_root() / relative
        if attack == "corrupt":
            blob.write_bytes(b"tampered")
        else:
            blob.unlink()
            blob.symlink_to(tmp_path / "image.png")
        return relative, scanned

    monkeypatch.setattr(resources, "_publish_blob", changed)
    with pytest.raises((ValueError, OSError)):
        resources.import_resources(PROJECT, RUN, path)
    assert resources.list_resources(PROJECT, RUN) == []


@pytest.mark.parametrize("kind", ["directory", "fifo"])
def test_nonregular_asset_never_blocks_or_commits(tmp_path, sdk_run, kind):
    entry = asset(tmp_path)
    selected = tmp_path / entry["path"]
    selected.unlink()
    if kind == "directory":
        selected.mkdir()
    else:
        os.mkfifo(selected)
    with pytest.raises(ValueError, match="regular file"):
        resources.import_resources(PROJECT, RUN, manifest(tmp_path, [entry]))
    assert resources.list_resources(PROJECT, RUN) == []


def test_preexisting_managed_hardlink_never_aliases_source(tmp_path, sdk_run):
    entry = asset(tmp_path)
    folder = data_root() / ".visml-resources" / "sha256" / entry["sha256"][:2]
    folder.mkdir(parents=True)
    os.link(tmp_path / entry["path"], folder / entry["sha256"])
    with pytest.raises(ValueError, match="external hardlinks"):
        resources.import_resources(PROJECT, RUN, manifest(tmp_path, [entry]))
    assert resources.list_resources(PROJECT, RUN) == []
    assert (tmp_path / entry["path"]).read_bytes() == PNG


def test_verified_local_wav_resource(tmp_path, sdk_run):
    import io
    import wave

    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(8000)
        audio.writeframes(b"\x00\x00" * 80)
    content = buffer.getvalue()
    entry = asset(tmp_path, "sample.wav", content, "media.audio", key="audio")
    assert (
        resources.import_resources(PROJECT, RUN, manifest(tmp_path, [entry]))[
            "available"
        ]
        == 1
    )
    assert resources.list_resources(PROJECT, RUN)[0]["mime_type"] == "audio/wav"
    assert resources.read_resource(PROJECT, RUN, entry["id"]) == content
