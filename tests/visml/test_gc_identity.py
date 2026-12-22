"""File and console ownership must survive filesystem aliases."""

import hashlib
import json
import sqlite3
from pathlib import Path

import pytest
from PIL import Image

import trackio
from trackio.console import read_console_output
from trackio.sqlite_storage import SQLiteStorage
from visml import gc, tables, tracking


def _run(name, rid, **kwargs):
    return trackio.init(
        project="same",
        name=name,
        id=rid,
        auto_log_cpu=False,
        auto_log_gpu=False,
        settings=trackio.Settings(disable_git=True),
        **kwargs,
    )


@pytest.mark.parametrize("names", [("RunA", "runa"), ("café", "cafe\u0301")])
def test_sdk_directory_aliases(isolated_storage, names):
    root = Path(isolated_storage)
    for i, name in enumerate(names):
        run = _run(name, f"id{i}")
        run.log({"img": trackio.Image(Image.new("RGB", (4, 4), color=(i, 0, 0)))})
        run.finish()
    with sqlite3.connect(root / "same.db") as db:
        refs = [
            json.loads(row[0])["img"]["file_path"]
            for row in db.execute("SELECT metrics FROM metrics")
        ]
    db.close()
    before = [tables.read_media("same", path)[0] for path in refs]
    assert len(set(before)) == 2
    assert gc.collect_garbage(dry_run=True)["categories"]["media"]["files"] == 0
    gc.collect_garbage("same")
    assert [tables.read_media("same", path)[0] for path in refs] == before


@pytest.mark.parametrize("name", ["trial/", "./job", "dir//sub"])
def test_active_console_by_identity(isolated_storage, name):
    run = _run(name, "current", capture_console=True)
    print("console marker")
    run.log({"loss": 1})
    run.finish()
    assert read_console_output("same", name, "current")["enabled"]
    gc.collect_garbage()
    assert "console marker" in read_console_output("same", name, "current")["text"]


def test_console_under_reused_name_and_unknown_format(isolated_storage):
    run = _run("exp", "current")
    run.log({"loss": 1})
    run.finish()
    media = Path(isolated_storage) / "media" / "same" / "exp"
    media.mkdir(parents=True, exist_ok=True)
    dead = media / f"console-20260101-{hashlib.sha256(b'deleted').hexdigest()}-0000.log"
    unknown = media.parent / "console-legacy.log"
    for f in (dead, unknown):
        f.write_text("log")
    gc.collect_garbage()
    assert not dead.exists()
    assert unknown.exists()


def test_shared_media_identity_until_last_reference(isolated_storage):
    folder = Path(isolated_storage) / "media" / "same"
    folder.mkdir(parents=True)
    orig = folder / "orig.png"
    orig.write_bytes(b"test")
    alias = folder / "alias.png"
    alias.hardlink_to(orig)
    tracking.create_project("same")
    for rid in ["a", "b"]:
        r = trackio.init(
            project="other", name=rid, id=rid, auto_log_cpu=False, auto_log_gpu=False
        )
        r.log({"image": {"_type": "trackio.image", "file_path": "same/orig.png"}})
        r.finish()
    for rid in ["a", "b"]:
        gc.collect_garbage("same")
        assert orig.exists() and alias.exists()
        assert SQLiteStorage.delete_run("other", rid, run_id=rid)
    gc.collect_garbage("same")
    assert not orig.exists() and not alias.exists()
