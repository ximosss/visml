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
