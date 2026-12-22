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


def test_gc_protects_absolute_pending_uploads_media_and_artifact_blobs(
    isolated_storage,
):
    import hashlib

    import trackio
    from trackio.sqlite_storage import SQLiteStorage

    root = Path(isolated_storage)
    with trackio.init(project="p", id="r1") as run:
        trackio.log({"loss": 1.0})
        run.flush()

    pending_media = root / "media" / "p" / "r1" / "0" / "pending.png"
    pending_media.parent.mkdir(parents=True, exist_ok=True)
    pending_media.write_bytes(b"\x89PNG\r\n\x1a\npending")
    SQLiteStorage.add_pending_upload(
        "p", "sp/1", "r1", "r1", 0, str(pending_media), "p/r1/0/pending.png"
    )

    blob_bytes = b"pending-artifact-blob-payload"
    digest = hashlib.sha256(blob_bytes).hexdigest()
    pending_blob = root / "artifacts" / "p" / "blobs" / "sha256" / digest[:2] / digest
    pending_blob.parent.mkdir(parents=True, exist_ok=True)
    pending_blob.write_bytes(blob_bytes)
    SQLiteStorage.enqueue_artifact_blob_uploads(
        "p", "sp/1", [(digest, str(pending_blob))], "r1", "r1"
    )

    result = gc.collect_garbage(data_dir=root)
    assert result["files_reclaimed"] == 0
    assert pending_media.exists()
    assert pending_blob.exists()


def test_gc_fails_closed_on_artifacts_and_inbox_episodes_symlinks(
    isolated_storage, tmp_path
):
    import trackio

    root = Path(isolated_storage)
    with trackio.init(project="p", id="r1") as run:
        trackio.log({"loss": 1.0})
        run.flush()

    outside = tmp_path / "outside"
    outside.mkdir()

    # 1. Scoped & unscoped GC fail closed on artifacts/<project> symlink
    (root / "artifacts").mkdir(parents=True, exist_ok=True)
    art_link = root / "artifacts" / "p"
    art_link.symlink_to(outside, target_is_directory=True)
    with pytest.raises(backup.BackupError, match="Symlink path is not allowed"):
        gc.collect_garbage("p", data_dir=root, dry_run=True)
    with pytest.raises(backup.BackupError, match="Symlink path is not allowed"):
        gc.collect_garbage(data_dir=root, dry_run=True)
    art_link.unlink()

    # 2. inbox/episodes symlink fails closed instead of silently returning None
    (root / "inbox").mkdir(parents=True, exist_ok=True)
    ep_link = root / "inbox" / "episodes"
    ep_link.symlink_to(outside, target_is_directory=True)
    with pytest.raises(backup.BackupError, match="Symlink path is not allowed"):
        gc.collect_garbage(data_dir=root, dry_run=True)


def test_scoped_gc_does_not_prune_other_projects_empty_dirs(isolated_storage):
    import trackio

    root = Path(isolated_storage)
    for pid in ("proj-a", "proj-b"):
        with trackio.init(project=pid, id="r1") as run:
            trackio.log({"loss": 1.0})
            run.flush()

    other_media_dir = root / "media" / "proj-b" / "files"
    other_art_dir = root / "artifacts" / "proj-b" / "blobs" / "sha256"
    other_media_dir.mkdir(parents=True, exist_ok=True)
    other_art_dir.mkdir(parents=True, exist_ok=True)

    gc.collect_garbage("proj-a", data_dir=root)
    assert other_media_dir.exists()
    assert other_art_dir.exists()


def test_gc_preflight_detects_in_place_db_replacement(isolated_storage, monkeypatch):
    import os

    root = Path(isolated_storage)
    files = _files(isolated_storage)
    real_exec = gc._execute_plan

    def replace_db_then_exec(r, plan, databases):
        db_path = root / "sample.db"
        tmp_copy = root / "sample.db.swap"
        tmp_copy.write_bytes(db_path.read_bytes())
        os.replace(tmp_copy, db_path)
        return real_exec(r, plan, databases)

    monkeypatch.setattr(gc, "_execute_plan", replace_db_then_exec)
    with pytest.raises(backup.BackupError, match="Project DB replaced during GC"):
        gc.collect_garbage(data_dir=root)
    assert all(f.exists() for f in files)


def test_gc_wraps_corrupt_sqlite_page_and_cli_emits_gc_progress(
    isolated_storage, monkeypatch, capsys
):
    import json
    import os

    from visml import cli

    root = Path(isolated_storage)
    files = _files(isolated_storage)

    # Verify CLI surfaces structured gc_progress when unlink stops mid-plan
    real_unlink = os.unlink

    def fail_second(path, *, dir_fd=None):
        if Path(path).name == files[1].name:
            raise PermissionError("blocked second")
        return real_unlink(path, dir_fd=dir_fd)

    monkeypatch.setattr(os, "unlink", fail_second)
    rc = cli.main(["--data-dir", str(root), "gc"])
    assert rc == 1
    err_payload = json.loads(capsys.readouterr().err)["error"]
    assert err_payload["type"] == "BackupError"
    assert err_payload["gc_progress"]["deleted"] == ["media/sample/a.png"]
    assert err_payload["gc_progress"]["failed"] == "media/sample/b.png"
    assert err_payload["gc_progress"]["remaining"] == []


def test_gc_wraps_corrupt_sqlite_error_as_backup_error(isolated_storage):
    import sqlite3

    root = Path(isolated_storage)
    _files(isolated_storage)
    # Create a valid DB, then corrupt its trailing data page so BEGIN IMMEDIATE
    # succeeds while scanning metrics triggers sqlite3.DatabaseError.
    db_path = root / "sample.db"
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    conn.execute("PRAGMA journal_mode=DELETE")
    conn.close()
    raw = bytearray(db_path.read_bytes())
    assert len(raw) >= 8192
    raw[-4096:] = b"\xff" * 4096
    db_path.write_bytes(raw)
    with pytest.raises(backup.BackupError):
        gc.collect_garbage(data_dir=root, dry_run=True)


def test_media_refs_normalizes_windows_backslashes():
    from visml.media_refs import media_paths

    payload = '{"img": {"_type": "trackio.image", "file_path": "win\\\\r1\\\\a.png"}}'
    assert list(media_paths("metrics", "metrics", payload)) == ["win/r1/a.png"]
