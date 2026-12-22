from pathlib import Path

import pytest

from visml import backup, gc, tracking


def _files(root):
    tracking.create_project("sample")
    folder = Path(root) / "media" / "sample"
    folder.mkdir(parents=True, exist_ok=True)
    files = [
        folder / n for n in ("a.png", "b.png", "console-legacy.log", "files/config.txt")
    ]
    for path in files:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"file")
    return files


def test_gc_dry_run_and_actual_decisions(isolated_storage):
    files = _files(isolated_storage)
    preview = gc.collect_garbage(dry_run=True)
    assert all(f.exists() for f in files)
    actual = gc.collect_garbage()
    assert preview["plan"] == actual["plan"]
    assert {item["path"]: item["decision"] for item in preview["plan"]} == {
        "media/sample/a.png": "orphan",
        "media/sample/b.png": "orphan",
        "media/sample/console-legacy.log": "unknown",
        "media/sample/files/config.txt": "protected",
    }
    assert all(item["reason"] for item in preview["plan"])
    assert [f.exists() for f in files] == [False, False, True, True]


@pytest.mark.parametrize("change", ["replace", "pending", "symlink"])
def test_gc_plan_preflight_keeps_all_files_on_drift(
    isolated_storage, monkeypatch, change
):
    files = _files(isolated_storage)
    execute = gc._execute_plan

    def changed(*args, **kwargs):
        if change == "pending":
            inbox = Path(isolated_storage) / "inbox"
            inbox.mkdir(exist_ok=True)
            (inbox / "pending.jsonl").write_text("{}")
        elif change == "symlink":
            files[1].unlink()
            files[1].symlink_to(files[0])
        else:
            temp = files[1].with_suffix(".tmp")
            temp.write_bytes(b"file")
            temp.replace(files[1])
        return execute(*args, **kwargs)

    monkeypatch.setattr(gc, "_execute_plan", changed)
    with pytest.raises(backup.BackupError):
        gc.collect_garbage()
    assert all(f.exists() for f in files)


def test_gc_rejects_incomplete_mark_before_deletion(isolated_storage):
    import sqlite3
    from contextlib import closing

    files = _files(isolated_storage)
    with closing(sqlite3.connect(Path(isolated_storage) / "sample.db")) as conn:
        conn.execute("PRAGMA foreign_keys=OFF")

        conn.execute(
            "INSERT INTO vis_resources(run_id,id,manifest_id,payload) VALUES ('a','b','c','broken')"
        )
        conn.commit()
    with pytest.raises(backup.BackupError, match="resource"):
        gc.collect_garbage()
    assert all(f.exists() for f in files)


def test_gc_network_preview_only(isolated_storage, monkeypatch):
    files = _files(isolated_storage)
    monkeypatch.setattr(
        gc, "detect_filesystem", lambda _: {"fstype": "nfs", "is_network_fs": True}
    )
    assert gc.collect_garbage(dry_run=True)["plan"]
    with pytest.raises(backup.BackupError, match="preview"):
        gc.collect_garbage()
    assert all(f.exists() for f in files)
