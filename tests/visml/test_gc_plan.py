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


def test_gc_wraps_stat_oserror_during_scan_as_backup_error(
    isolated_storage, monkeypatch
):
    import os

    files = _files(isolated_storage)
    target_dir = Path(isolated_storage) / "media" / "sample"
    real_scandir = os.scandir

    class _VanishingEntry:
        def __init__(self, inner):
            self._inner = inner

        def __getattr__(self, name):
            return getattr(self._inner, name)

        def stat(self, *, follow_symlinks=True):
            if self._inner.name == "a.png":
                raise FileNotFoundError(self._inner.path)
            return self._inner.stat(follow_symlinks=follow_symlinks)

    class _WrappedScanDir:
        def __init__(self, ctx):
            self._ctx = ctx

        def __enter__(self):
            return [_VanishingEntry(e) for e in self._ctx.__enter__()]

        def __exit__(self, *args):
            return self._ctx.__exit__(*args)

    def scandir_wrapper(path="."):
        if isinstance(path, (str, os.PathLike)) and Path(path) == target_dir:
            return _WrappedScanDir(real_scandir(path))
        return real_scandir(path)

    monkeypatch.setattr(os, "scandir", scandir_wrapper)
    with pytest.raises(backup.BackupError, match="Cannot inspect"):
        gc.collect_garbage(dry_run=True)
    assert all(f.exists() for f in files)


@pytest.mark.parametrize("dry_run", [True, False])
@pytest.mark.parametrize("fault", ["unlink", "replace", "symlink"])
def test_gc_plan_build_converts_post_scan_drift_to_backup_error(
    isolated_storage, monkeypatch, dry_run, fault
):
    files = _files(isolated_storage)
    target = files[0]
    real_iter = gc._iter_regular_files_no_symlink

    def drifted(base):
        items = real_iter(base)
        if target in items:
            if fault == "unlink":
                target.unlink()
            elif fault == "replace":
                tmp = target.with_suffix(".new")
                tmp.write_bytes(b"file")
                tmp.replace(target)
            else:
                target.unlink()
                target.symlink_to(files[1])
        return items

    monkeypatch.setattr(gc, "_iter_regular_files_no_symlink", drifted)
    with pytest.raises(backup.BackupError) as exc_info:
        gc.collect_garbage(dry_run=dry_run)
    assert "[plan]" in str(exc_info.value) or "Symlink" in str(exc_info.value)
    # Zero deletions on other files in every pre-unlink failure mode.
    assert files[1].exists()
    assert files[2].exists()
    assert files[3].exists()


def test_gc_mid_unlink_failure_stops_and_reports_partial_progress(
    isolated_storage, monkeypatch
):
    import os

    files = _files(isolated_storage)
    extra = Path(isolated_storage) / "media" / "sample" / "c.png"
    extra.write_bytes(b"file")
    real_unlink = os.unlink

    def fail_second(path, *, dir_fd=None):
        if str(path) == "b.png":
            raise PermissionError("denied on b.png")
        return real_unlink(path, dir_fd=dir_fd)

    monkeypatch.setattr(os, "unlink", fail_second)
    with pytest.raises(backup.BackupError, match=r"\[unlink\]") as exc_info:
        gc.collect_garbage(dry_run=False)
    progress = getattr(exc_info.value, "gc_progress", None)
    assert progress == {
        "deleted": ["media/sample/a.png"],
        "failed": "media/sample/b.png",
        "remaining": ["media/sample/c.png"],
    }
    assert not files[0].exists()
    assert files[1].exists()
    assert extra.exists()


@pytest.mark.parametrize(("dry_run", "fail_at"), [(True, 1), (False, 1), (False, 2)])
def test_gc_inventory_failure_aborts_before_deletion(
    isolated_storage, monkeypatch, dry_run, fail_at
):
    files = _files(isolated_storage)
    root = Path(isolated_storage)
    original = Path.iterdir
    attempts = 0

    def interrupted(path):
        nonlocal attempts
        if path == root:
            attempts += 1
            if attempts == fail_at:
                yield root / "sample.db"
                raise PermissionError("interrupted inventory")
        yield from original(path)

    monkeypatch.setattr(Path, "iterdir", interrupted)
    with pytest.raises(backup.BackupError, match="project inventory") as exc:
        gc.collect_garbage(dry_run=dry_run)
    assert isinstance(exc.value.__cause__, PermissionError)
    assert all(f.exists() for f in files)


def test_gc_lock_permission_error_keeps_cause(isolated_storage, monkeypatch):
    import os

    files = _files(isolated_storage)
    original = os.open

    def denied(name, *args, **kwargs):
        if name == Path(isolated_storage) / "service.lock":
            raise PermissionError("cannot lock")
        return original(name, *args, **kwargs)

    monkeypatch.setattr(os, "open", denied)
    with pytest.raises(backup.BackupError, match="cannot lock") as exc:
        gc.collect_garbage()
    assert isinstance(exc.value.__cause__, PermissionError)
    assert all(f.exists() for f in files)
