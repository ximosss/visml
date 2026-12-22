"""Tests for Milestone 4 storage hygiene: clean v1 schema, episode CAS spill,
sample sidecar split & borrowed move-run media, and offline `vis gc`.
"""

from __future__ import annotations

import base64
import fcntl
import hashlib
import os
import sqlite3
import stat
from pathlib import Path

import pytest

import trackio
from visml import (
    backup,
    cli,
    episodes,
    gc,
    project_bundle,
    rollout_media,
    run_moves,
    storage,
    tables,
    tracking,
)
from visml.sidecar import CACHE_DIRNAME


def _png_bytes() -> bytes:
    # Minimal valid 1x1 PNG
    return base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    )


def test_clean_v1_schema_and_strict_readonly_db(isolated_storage):
    root = Path(isolated_storage)
    tracking.create_project("ro-proj")
    db_path = storage.project_path("ro-proj")

    with sqlite3.connect(db_path) as conn:
        assert conn.execute("PRAGMA auto_vacuum").fetchone()[0] == 2
        assert conn.execute("SELECT version FROM vis_migrations").fetchall() == [(1,)]

    # Read-only connection enforces PRAGMA query_only=ON and works on chmod 0444/0555.
    with storage.db("ro-proj", readonly=True) as conn:
        assert conn.execute("PRAGMA query_only").fetchone()[0] == 1
        with pytest.raises(sqlite3.OperationalError):
            conn.execute("CREATE TABLE should_fail(id INT)")

    orig_file_mode = db_path.stat().st_mode
    orig_dir_mode = root.stat().st_mode
    try:
        os.chmod(db_path, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)
        os.chmod(
            root,
            stat.S_IRUSR
            | stat.S_IXUSR
            | stat.S_IRGRP
            | stat.S_IXGRP
            | stat.S_IROTH
            | stat.S_IXOTH,
        )
        with storage.db("ro-proj", readonly=True) as conn:
            assert (
                conn.execute("SELECT COUNT(*) FROM vis_migrations").fetchone()[0] == 1
            )
    finally:
        os.chmod(root, orig_dir_mode)
        os.chmod(db_path, orig_file_mode)


def test_episode_cas_spill_roundtrip_move_and_bundle(isolated_storage, tmp_path):
    root = Path(isolated_storage)
    run = trackio.init(
        project="ep-src",
        id="run-ep-1",
        name="ep-run",
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    run.log({"loss": 0.5}, step=0)
    run.finish()
    tracking.create_project("ep-dst")

    # Random base64 payload > 90 KiB compressed to trigger the >64 KiB CAS spill.
    sentinel = "UNIQUE_CAS_NEEDLE_42"
    incompressible = base64.b64encode(os.urandom(80_000)).decode("ascii")
    ep = episodes.record_episode(
        "ep-src",
        "run-ep-1",
        step=1,
        split="eval",
        sample_id="big-sample",
        messages=[
            {
                "turn": 0,
                "role": "user",
                "content": f"prefix {sentinel} {incompressible}",
            }
        ],
    )

    with storage.db("ep-src", readonly=True) as conn:
        raw_blob = conn.execute(
            "SELECT payload FROM vis_episode_payloads WHERE episode_id=?",
            (ep["id"],),
        ).fetchone()[0]
    ref = rollout_media.parse_episode_blob_ref(raw_blob)
    assert ref is not None
    digest, size = ref
    blob_rel = rollout_media.episode_blob_relpath(digest)
    blob_file = root / blob_rel
    assert blob_file.is_file()
    assert blob_file.stat().st_size == size

    # Direct read + content search decode CAS payload seamlessly.
    fetched = episodes.get_episode("ep-src", ep["id"])
    assert sentinel in fetched["messages"][0]["content"]
    assert incompressible in fetched["messages"][0]["content"]
    searched = episodes.list_episodes("ep-src", search=sentinel, search_content=True)
    assert searched["total"] == 1
    assert searched["items"][0]["id"] == ep["id"]

    # Export + import project bundle carries the externalized `.epz` blob.
    bundle_path = tmp_path / "ep-src.tar"
    project_bundle.export_project("ep-src", bundle_path, data_dir=root)
    imported_dir = tmp_path / "imported-ep"
    project_bundle.import_project(bundle_path, imported_dir)
    assert (imported_dir / blob_rel).is_file()
    assert (imported_dir / blob_rel).read_bytes() == blob_file.read_bytes()

    # Offline move-run preserves CAS blob reference and decodes cleanly in target.
    report = run_moves.move_run(
        "ep-src", "run-ep-1", "ep-dst", data_dir=root, offline=True
    )
    assert blob_rel in report["resource_paths"]
    moved_list = episodes.list_episodes("ep-dst", run_id="run-ep-1")
    assert moved_list["total"] == 1
    moved_ep = episodes.get_episode("ep-dst", moved_list["items"][0]["id"])
    assert sentinel in moved_ep["messages"][0]["content"]


def test_samples_sidecar_hot_cold_split_and_borrowed_move_media(isolated_storage):
    root = Path(isolated_storage)
    img_rel = "media-src/run-media/sample.png"
    img_path = root / "media" / img_rel
    img_path.parent.mkdir(parents=True, exist_ok=True)
    png = _png_bytes()
    img_path.write_bytes(png)

    run = trackio.init(
        project="media-src",
        id="run-media",
        name="media-run",
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    run.log(
        {
            "eval/samples": {
                "_type": "trackio.table",
                "_value": [
                    {
                        "prompt": "hello world",
                        "score": 0.95,
                        "img": {"_type": "trackio.image", "file_path": img_rel},
                    }
                ],
            }
        },
        step=5,
    )
    run.finish()
    tracking.create_project("media-dst")
    tracking.create_project("media-other")

    # Query builds samples-v2 sidecar with split hot/cold tables.
    res = tables.query_tables("media-src", sort_by="col:score", descending=True)
    assert res["total"] == 1
    assert res["items"][0]["cells"]["prompt"] == "hello world"
    sidecar = root / CACHE_DIRNAME / f"samples-v2-{storage.digest('media-src')}.sqlite"
    assert sidecar.is_file()
    with sqlite3.connect(sidecar) as sconn:
        hot_cols = {r[1] for r in sconn.execute("PRAGMA table_info(vis_table_rows)")}
        cold_cols = {
            r[1] for r in sconn.execute("PRAGMA table_info(vis_table_row_cells)")
        }
        assert "cells_blob" not in hot_cols
        assert {"row_id", "run_id", "cells_blob"} <= cold_cols

    # Move run from media-src -> media-dst; media file remains at media/media-src/...
    run_moves.move_run(
        "media-src", "run-media", "media-dst", data_dir=root, offline=True
    )
    # Target project can read borrowed media via redirect lineage.
    data, mime = tables.read_media("media-dst", img_rel)
    assert data == png
    assert mime == "image/png"
    # Unrelated project is still strictly blocked.
    with pytest.raises(ValueError, match="belong to the requested project"):
        tables.read_media("media-other", img_rel)


def test_offline_gc_sweeps_orphans_protects_borrows_and_reclaims_sqlite(
    isolated_storage,
):
    root = Path(isolated_storage)
    # 1. Create a run in proj-a with media and move it to proj-b (borrowed media!)
    borrowed_rel = "proj-a/r-moved/keep.png"
    (root / "media" / borrowed_rel).parent.mkdir(parents=True, exist_ok=True)
    (root / "media" / borrowed_rel).write_bytes(_png_bytes())

    r_moved = trackio.init(
        project="proj-a",
        id="r-moved",
        name="moved",
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    r_moved.log(
        {
            "img": {"_type": "trackio.image", "file_path": borrowed_rel},
        },
        step=0,
    )
    r_moved.finish()
    tracking.create_project("proj-b")
    run_moves.move_run("proj-a", "r-moved", "proj-b", data_dir=root, offline=True)

    # 2. Create a large run in proj-a with an externalized episode blob, then delete it!
    r_del = trackio.init(
        project="proj-a",
        id="r-del",
        name="deleted",
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    for step in range(40):
        r_del.log({"loss": float(step), "pad": "x" * 1024}, step=step)
    r_del.finish()
    ep_del = episodes.record_episode(
        "proj-a",
        "r-del",
        step=1,
        sample_id="del-sample",
        messages=[
            {
                "turn": 0,
                "role": "user",
                "content": base64.b64encode(os.urandom(75_000)).decode("ascii"),
            }
        ],
    )
    with storage.db("proj-a", readonly=True) as conn:
        raw_ref = conn.execute(
            "SELECT payload FROM vis_episode_payloads WHERE episode_id=?",
            (ep_del["id"],),
        ).fetchone()[0]
    ep_digest, _ = rollout_media.parse_episode_blob_ref(raw_ref)
    orphan_ep_blob = root / rollout_media.episode_blob_relpath(ep_digest)
    assert orphan_ep_blob.is_file()

    # Delete r-del so its SQLite pages become freelist and its episode CAS blob becomes orphaned.
    assert trackio.sqlite_storage.SQLiteStorage.delete_run(
        "proj-a", "deleted", run_id="r-del"
    )

    # 3. Plant additional orphans across every category.
    orphan_media = root / "media" / "proj-a" / "r-del" / "orphan.png"
    orphan_media.parent.mkdir(parents=True, exist_ok=True)
    orphan_media.write_bytes(b"orphan-media-bytes")

    orphan_res_sha = hashlib.sha256(b"orphan-res").hexdigest()
    orphan_res = (
        root / ".visml-resources" / "sha256" / orphan_res_sha[:2] / orphan_res_sha
    )
    orphan_res.parent.mkdir(parents=True, exist_ok=True)
    orphan_res.write_bytes(b"orphan-res")

    orphan_art_sha = hashlib.sha256(b"orphan-art").hexdigest()
    orphan_art = (
        root
        / "artifacts"
        / "proj-a"
        / "blobs"
        / "sha256"
        / orphan_art_sha[:2]
        / orphan_art_sha
    )
    orphan_art.parent.mkdir(parents=True, exist_ok=True)
    orphan_art.write_bytes(b"orphan-art")
    partial_art = orphan_art.parent / f"{orphan_art_sha}.partial.123"
    partial_art.write_bytes(b"partial-upload")

    cache_dir = root / CACHE_DIRNAME
    cache_dir.mkdir(parents=True, exist_ok=True)
    obsolete_sidecar = cache_dir / f"samples-v1-{storage.digest('proj-a')}.sqlite"
    obsolete_sidecar.write_bytes(b"old-sidecar")
    stale_sidecar = cache_dir / f"samples-v2-{storage.digest('deleted-proj')}.sqlite"
    stale_sidecar.write_bytes(b"stale-project-sidecar")
    live_sidecar = cache_dir / f"samples-v2-{storage.digest('proj-a')}.sqlite"
    live_sidecar.write_bytes(b"live-sidecar")

    # 4. Refuse when service.lock is held.
    lock_fd = os.open(root / "service.lock", os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with pytest.raises(backup.BackupError, match="Service is active"):
            gc.collect_garbage(data_dir=root)
    finally:
        os.close(lock_fd)

    # 5. Dry-run reports exact orphans without deleting anything.
    dry = gc.collect_garbage("proj-a", data_dir=root, dry_run=True)
    assert dry["dry_run"] is True
    assert dry["categories"]["media"]["files"] == 1
    assert dry["categories"]["episode_blobs"]["files"] == 1
    assert dry["categories"]["resources"]["files"] == 1
    assert dry["categories"]["artifacts"]["files"] == 2
    assert dry["categories"]["sidecars"]["files"] == 2
    assert dry["sqlite_freelist_pages_before"] > 0
    assert orphan_media.is_file()
    assert orphan_ep_blob.is_file()

    # 6. Real GC scoped to proj-a sweeps orphans, reclaims freelist, and PROTECTS borrowed media!
    res = gc.collect_garbage("proj-a", data_dir=root, dry_run=False)
    assert res["dry_run"] is False
    assert res["files_reclaimed"] == 7
    assert res["sqlite_freelist_pages_after"] == 0
    assert not orphan_media.exists()
    assert not orphan_ep_blob.exists()
    assert not orphan_res.exists()
    assert not orphan_art.exists()
    assert not partial_art.exists()
    assert not obsolete_sidecar.exists()
    assert not stale_sidecar.exists()
    # Borrowed media (owned by proj-b) and live sidecar MUST survive!
    assert (root / "media" / borrowed_rel).is_file()
    assert live_sidecar.is_file()

    # 7. CLI `vis gc --full-vacuum` succeeds and returns valid JSON.
    rc = cli.main(["--data-dir", str(root), "gc", "--full-vacuum"])
    assert rc == 0


def test_gc_protects_multimodal_save_console_media_project_and_rejects_inbox(
    isolated_storage,
):
    root = Path(isolated_storage).resolve()
    # Use project literally named "media" to catch prefix-stripping bugs!
    run = trackio.init(
        project="media",
        id="r-live",
        name="live-run",
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    run.log({"loss": 0.1}, step=0)
    run.finish()

    # 1. Multimodal episode media (`{"type": "media", "path": ...}`)
    ep_img_rel = "media/r-live/0/frame.png"
    ep_img = root / "media" / ep_img_rel
    ep_img.parent.mkdir(parents=True, exist_ok=True)
    ep_img.write_bytes(_png_bytes())
    episodes.record_episode(
        "media",
        "r-live",
        step=0,
        sample_id="vlm-1",
        messages=[
            {
                "turn": 0,
                "role": "user",
                "content": [
                    {"type": "text", "text": "describe"},
                    {"type": "media", "kind": "image", "path": ep_img_rel},
                ],
            }
        ],
    )

    # 2. trackio.save() project file under media/media/files/...
    saved_file = root / "media" / "media" / "files" / "config.yaml"
    saved_file.parent.mkdir(parents=True, exist_ok=True)
    saved_file.write_text("lr: 0.001\n", encoding="utf-8")

    # 3. Native Trackio console log for live run vs deleted run
    live_console = (
        root
        / "media"
        / "media"
        / "live-run"
        / f"console-20260101-{hashlib.sha256(b'r-live').hexdigest()}-0000.log"
    )
    live_console.parent.mkdir(parents=True, exist_ok=True)
    live_console.write_text("hello live\n", encoding="utf-8")
    orphan_console = (
        root
        / "media"
        / "media"
        / "deleted-run"
        / f"console-20260101-{hashlib.sha256(b'deleted-run').hexdigest()}-0000.log"
    )
    orphan_console.parent.mkdir(parents=True, exist_ok=True)
    orphan_console.write_text("hello dead\n", encoding="utf-8")

    # 4. Pending inbox JSONL blocks vis gc
    inbox_jsonl = root / "inbox" / "worker" / "pending.jsonl"
    inbox_jsonl.parent.mkdir(parents=True, exist_ok=True)
    inbox_jsonl.write_text('{"op": "log"}\n', encoding="utf-8")
    with pytest.raises(backup.BackupError, match="Pending JSONL inbox"):
        gc.collect_garbage(data_dir=root)
    inbox_jsonl.unlink()

    # 5. Pending episode spool batch blocks vis gc
    ep_batch = root / "inbox" / "episodes" / "0001.epbatch"
    ep_batch.parent.mkdir(parents=True, exist_ok=True)
    ep_batch.write_text("{}\n", encoding="utf-8")
    with pytest.raises(backup.BackupError, match="Pending episode spool"):
        gc.collect_garbage(data_dir=root)
    ep_batch.unlink()

    # 6. Running GC preserves multimodal episode media, trackio.save(), and live console,
    #    while reclaiming the deleted run's orphan console log.
    res = gc.collect_garbage(data_dir=root, dry_run=False)
    assert res["categories"]["media"]["files"] == 1
    assert ep_img.is_file()
    assert saved_file.is_file()
    assert live_console.is_file()
    assert not orphan_console.exists()


def test_full_vacuum_invalidates_traces_sidecar_after_rowid_renumbering(
    isolated_storage,
):
    root = Path(isolated_storage).resolve()
    for rid in ("r-first", "r-second"):
        run = trackio.init(
            project="vac-proj",
            id=rid,
            name=rid,
            auto_log_cpu=False,
            auto_log_gpu=False,
        )
        run.log({"loss": 1.0}, step=0)
        run.finish()
        for idx in range(5):
            episodes.record_episode(
                "vac-proj",
                rid,
                step=idx,
                sample_id=f"{rid}-s{idx}",
                messages=[
                    {"turn": 0, "role": "user", "content": f"needle-{rid}-{idx}"}
                ],
            )

    # Populate traces-v1 sidecar before deletion + VACUUM.
    before = episodes.list_episodes(
        "vac-proj", search="needle-r-second-3", search_content=True
    )
    assert before["total"] == 1

    # Delete r-first and run full VACUUM, which compacts and renumbers implicit rowids.
    assert trackio.sqlite_storage.SQLiteStorage.delete_run(
        "vac-proj", "r-first", run_id="r-first"
    )
    gc.collect_garbage("vac-proj", data_dir=root, full_vacuum=True)

    # Surviving episode search must still succeed, and newly appended episodes must NOT be skipped.
    after_surviving = episodes.list_episodes(
        "vac-proj", search="needle-r-second-3", search_content=True
    )
    assert after_surviving["total"] == 1

    episodes.record_episode(
        "vac-proj",
        "r-second",
        step=99,
        sample_id="r-second-post-vacuum",
        messages=[{"turn": 0, "role": "user", "content": "POST_VACUUM_NEEDLE"}],
    )
    after_new = episodes.list_episodes(
        "vac-proj", search="POST_VACUUM_NEEDLE", search_content=True
    )
    assert after_new["total"] == 1


def test_borrowed_media_isolation_and_imported_bundle_access(
    isolated_storage, tmp_path, monkeypatch
):
    root = Path(isolated_storage).resolve()
    moved_rel = "b-src/r-moved/moved.png"
    unmoved_rel = "b-src/r-stay/stay.png"
    png = _png_bytes()
    for rel in (moved_rel, unmoved_rel):
        p = root / "media" / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(png)

    for rid, rel in (("r-moved", moved_rel), ("r-stay", unmoved_rel)):
        run = trackio.init(
            project="b-src",
            id=rid,
            name=rid,
            auto_log_cpu=False,
            auto_log_gpu=False,
        )
        run.log({"img": {"_type": "trackio.image", "file_path": rel}}, step=0)
        run.finish()
    tracking.create_project("b-dst")
    run_moves.move_run("b-src", "r-moved", "b-dst", data_dir=root, offline=True)

    # b-dst can read the moved run's borrowed media, NEVER b-src's unmoved run's media.
    data, mime = tables.read_media("b-dst", moved_rel)
    assert data == png and mime == "image/png"
    with pytest.raises(ValueError, match="belong to the requested project"):
        tables.read_media("b-dst", unmoved_rel)

    # Standalone imported project bundle has no b-src.db, yet b-dst MUST still read its borrowed media.
    bundle = tmp_path / "b-dst.tar"
    project_bundle.export_project("b-dst", bundle, data_dir=root)
    imported = tmp_path / "standalone-root"
    project_bundle.import_project(bundle, imported)
    assert not (imported / "b-src.db").exists()
    monkeypatch.setattr("trackio.utils.TRACKIO_DIR", str(imported))
    data_imp, mime_imp = tables.read_media("b-dst", moved_rel)
    assert data_imp == png and mime_imp == "image/png"


def test_corrupt_episode_cas_blob_rejected_by_gc_and_move_and_checksum_enforced(
    isolated_storage,
):
    root = Path(isolated_storage).resolve()
    # Non-ASCII ref must fail closed instead of stripping non-ASCII bytes.
    fake_sha = "a" * 64
    with pytest.raises(ValueError, match="Corrupt episode CAS"):
        rollout_media.parse_episode_blob_ref(f"C1:{fake_sha}:10\u2603")

    # Dangling symlink at CAS target must be rejected by _write_cas_blob.
    dangling_rel = rollout_media.episode_blob_relpath(fake_sha)
    dangling_path = root / dangling_rel
    dangling_path.parent.mkdir(parents=True, exist_ok=True)
    dangling_path.symlink_to(root / "nonexistent-target")
    with pytest.raises(ValueError, match="Unsafe episode blob path"):
        rollout_media._write_cas_blob(root, fake_sha, b"payload")
    dangling_path.unlink()

    # Corrupt CAS blob causes both `vis gc` and `move_run` to abort (fail-closed).
    run = trackio.init(
        project="corrupt-src",
        id="r-c1",
        name="r-c1",
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    run.log({"loss": 0.5}, step=0)
    run.finish()
    tracking.create_project("corrupt-dst")
    ep = episodes.record_episode(
        "corrupt-src",
        "r-c1",
        step=0,
        sample_id="big",
        messages=[
            {
                "turn": 0,
                "role": "user",
                "content": base64.b64encode(os.urandom(75_000)).decode("ascii"),
            }
        ],
    )
    with storage.db("corrupt-src", readonly=True) as conn:
        raw_ref = conn.execute(
            "SELECT payload FROM vis_episode_payloads WHERE episode_id=?",
            (ep["id"],),
        ).fetchone()[0]
    ep_sha, _ = rollout_media.parse_episode_blob_ref(raw_ref)
    blob_file = root / rollout_media.episode_blob_relpath(ep_sha)
    blob_file.write_bytes(b"Z1" + b"\xff" * (blob_file.stat().st_size - 2))

    with pytest.raises(backup.BackupError, match="Corrupt or unreadable episode blob"):
        gc.collect_garbage(data_dir=root)
    with pytest.raises(run_moves.RunMoveError, match="integrity mismatch"):
        run_moves.move_run(
            "corrupt-src", "r-c1", "corrupt-dst", data_dir=root, offline=True
        )

    # Tampered vis_migrations v1 checksum must be rejected by storage.db().
    db_path = storage.project_path("corrupt-dst")
    with sqlite3.connect(db_path) as conn:
        conn.execute("UPDATE vis_migrations SET checksum='tampered' WHERE version=1")
        conn.commit()
    with storage._MIGRATED_LOCK:
        storage._MIGRATED_DBS.clear()
    with pytest.raises(RuntimeError, match="migration checksum mismatch"):
        with storage.db("corrupt-dst", readonly=True):
            pass


def _image_episode(root, project, padding=0):
    run = trackio.init(
        project=project, id="train1", name="exp", auto_log_cpu=False, auto_log_gpu=False
    )
    run.log({"loss": 1.0})
    run.finish()
    rel = f"{project}/exp/image.png"
    image = root / "media" / rel
    image.parent.mkdir(parents=True, exist_ok=True)
    image.write_bytes(_png_bytes())
    episodes.record_episode(
        project,
        "train1",
        step=0,
        sample_id="frame",
        messages=[
            {
                "turn": 0,
                "role": "user",
                "content": [
                    {
                        "type": "text",
                        "text": "frame"
                        + base64.b64encode(os.urandom(padding)).decode(),
                    },
                    {"type": "media", "kind": "image", "path": rel},
                ],
            }
        ],
    )
    return rel


def test_gc_protects_journal_named_project_sdk_save_and_moved_console(
    isolated_storage, tmp_path
):
    root = Path(isolated_storage)
    config = tmp_path / "config.yaml"
    config.write_text("lr: 0.01")
    trackio.save(config, project="configonly")
    assert not (root / "configonly.db").exists()
    saved = next(
        p for p in (root / "media" / "configonly").rglob("*.yaml") if p.is_file()
    )
    project = "vis-move-journal-demo"
    rel = _image_episode(root, project)
    report = gc.collect_garbage(dry_run=True)
    assert project in report["projects_scanned"]
    assert report["categories"]["media"]["files"] == 0
    gc.collect_garbage()
    assert (root / "media" / rel).read_bytes() == _png_bytes()
    assert saved.read_text() == "lr: 0.01"

    # The console directory is keyed by display name, its filename by run ID.
    digest = hashlib.sha256(b"train1").hexdigest()
    log = (root / "media" / rel).with_name(f"console-20260101-{digest}-0000.log")
    log.write_text("training")
    tracking.create_project("dest")
    run_moves.move_run(project, "train1", "dest", offline=True)
    gc.collect_garbage(project)
    assert log.read_text() == "training"


@pytest.mark.parametrize("padding", [0, 2048, 80000], ids=["inline", "zlib", "cas"])
def test_moved_episode_image_in_standalone_bundle(
    isolated_storage, tmp_path, monkeypatch, padding
):
    root = Path(isolated_storage)
    rel = _image_episode(root, "src", padding)
    tracking.create_project("dest")
    run_moves.move_run("src", "train1", "dest", offline=True)
    bundle = tmp_path / "dest.tar"
    project_bundle.export_project("dest", bundle, data_dir=root)
    imported = tmp_path / "imported"
    project_bundle.import_project(bundle, imported)
    assert not (imported / "src.db").exists()
    monkeypatch.setattr("trackio.utils.TRACKIO_DIR", str(imported))
    assert tables.read_media("dest", rel)[0] == _png_bytes()


def test_borrowed_media_revalidates_wal_only_changes(isolated_storage):
    from trackio.sqlite_storage import SQLiteStorage

    root = Path(isolated_storage)
    rel = _image_episode(root, "src")
    tracking.create_project("dest")
    run_moves.move_run("src", "train1", "dest", offline=True)
    db = root / "dest.db"
    with sqlite3.connect(db) as reader:
        reader.execute("PRAGMA journal_mode=WAL")
        reader.execute("BEGIN")
        assert reader.execute(
            "SELECT count(*) FROM vis_episode_payloads"
        ).fetchone() == (1,)
        assert tables.read_media("dest", rel)[0] == _png_bytes()
        before = db.stat()
        assert SQLiteStorage.delete_run("dest", "exp", run_id="train1")
        assert db.stat().st_mtime_ns == before.st_mtime_ns
        with pytest.raises(ValueError, match="belong"):
            tables.read_media("dest", rel)

        # A subsequent WAL-only insert grants access again without a checkpoint.
        run = trackio.init(
            project="dest", id="second", auto_log_cpu=False, auto_log_gpu=False
        )
        run.log({"img": {"_type": "trackio.image", "file_path": rel}})
        run.finish()
        assert db.stat().st_mtime_ns == before.st_mtime_ns
        assert tables.read_media("dest", rel)[0] == _png_bytes()


@pytest.mark.parametrize(
    "subdir", ["media", ".visml-blobs", ".visml-resources", "artifacts/p/blobs"]
)
def test_scoped_gc_rejects_symlink_ancestors_before_sweep(
    isolated_storage, tmp_path, subdir
):
    root = Path(isolated_storage)
    tracking.create_project("p")
    outside = tmp_path / "outside"
    foreign = outside / ("p" if subdir == "media" else "sha256") / "keep"
    foreign.parent.mkdir(parents=True)
    foreign.write_bytes(b"external")
    link = root / subdir
    link.parent.mkdir(parents=True, exist_ok=True)
    link.symlink_to(outside, target_is_directory=True)
    with pytest.raises(backup.BackupError, match="Symlink"):
        gc.collect_garbage("p")
    assert foreign.read_bytes() == b"external"


@pytest.mark.parametrize("field", ["config", "metric", "managed_path"])
def test_user_json_is_not_a_file_dependency(isolated_storage, tmp_path, field):
    root = Path(isolated_storage)
    rel = "other/training.png"
    sample = {"type": "media", "kind": "image", "path": rel}
    config = {"dataset": sample} if field == "config" else {}
    if field == "managed_path":
        config = {"managed_path": "custom/output"}
    run = trackio.init(
        project="src", id="a", config=config, auto_log_cpu=False, auto_log_gpu=False
    )
    run.log({"data": sample} if field == "metric" else {"loss": 1})
    run.finish()
    tracking.create_project("dest")
    assert not tables._project_references_borrowed_media("src", rel)
    project_bundle.export_project("src", tmp_path / "src.tar", data_dir=root)
    run_moves.move_run("src", "a", "dest", offline=True)
    assert tracking.run_detail("dest", "a")["row_count"] == 1


def test_tool_event_media_only_in_content(isolated_storage, tmp_path):
    root = Path(isolated_storage)
    run = trackio.init(project="src", id="a", auto_log_cpu=False, auto_log_gpu=False)
    run.log({"loss": 1})
    run.finish()
    rel = "src/plot.png"
    img = root / "media" / rel
    img.parent.mkdir(parents=True, exist_ok=True)
    img.write_bytes(_png_bytes())
    episodes.record_episode(
        "src",
        "a",
        step=1,
        sample_id="example",
        messages=[],
        tool_events=[
            {"turn": 0, "type": "tool_call", "call_id": "1", "name": "show"},
            {
                "turn": 0,
                "type": "tool_result",
                "call_id": "1",
                "content": [
                    {
                        "type": "media",
                        "kind": "image",
                        "path": rel,
                        "meta": {"type": "media", "path": "dataset/test"},
                    },
                    {"type": "media", "kind": "image", "resource_id": "ref"},
                ],
            },
        ],
    )
    tracking.create_project("dest")
    run_moves.move_run("src", "a", "dest", offline=True)
    gc.collect_garbage()
    assert tables.read_media("dest", rel)[0] == _png_bytes()
    project_bundle.export_project("dest", tmp_path / "dest.tar", data_dir=root)
    img.unlink()
    with pytest.raises(backup.BackupError, match="Missing"):
        project_bundle.export_project("dest", tmp_path / "missing.tar", data_dir=root)


def test_trace_bare_media_part_is_not_a_file_dependency(isolated_storage, tmp_path):
    root = Path(isolated_storage)
    real_rel = "src/real-trace.png"
    real_img = root / "media" / real_rel
    real_img.parent.mkdir(parents=True, exist_ok=True)
    real_img.write_bytes(_png_bytes())
    fake_rel = "other/unreferenced.png"

    run = trackio.init(project="src", id="a", auto_log_cpu=False, auto_log_gpu=False)
    run.log(
        {
            "trace": trackio.Trace(
                messages=[
                    {
                        "role": "user",
                        "content": [
                            {"type": "media", "url": "https://example.com/ext.png"},
                            {"type": "media", "kind": "image", "path": fake_rel},
                            {"_type": "trackio.image", "file_path": real_rel},
                        ],
                    }
                ]
            )
        }
    )
    run.finish()

    assert not tables._project_references_borrowed_media("src", fake_rel)
    assert tables._project_references_borrowed_media("src", real_rel)
    tracking.create_project("dest")
    run_moves.move_run("src", "a", "dest", offline=True)
    gc.collect_garbage()
    assert tables.read_media("dest", real_rel)[0] == _png_bytes()
    project_bundle.export_project("dest", tmp_path / "dest.tar", data_dir=root)
