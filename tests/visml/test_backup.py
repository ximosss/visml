"""Offline backup tests use only explicit temporary data directories."""

import hashlib
import io
import json
import os
import sqlite3
import stat
import sys
import tarfile
from pathlib import Path

import pytest

from visml import backup


def _fd_path(fd: int) -> Path:
    if sys.platform == "darwin":
        import fcntl

        raw = fcntl.fcntl(fd, fcntl.F_GETPATH, bytes(1024))
        return Path(os.fsdecode(raw.split(b"\x00", 1)[0]))
    return Path(os.readlink(f"/proc/self/fd/{fd}"))


@pytest.fixture
def source(tmp_path):
    root = tmp_path / "source"
    root.mkdir()
    (root / "projects").mkdir()
    with sqlite3.connect(root / "projects" / "project.db") as conn:
        conn.execute("CREATE TABLE evidence(value TEXT)")
        conn.execute("INSERT INTO evidence VALUES ('metrics, cards, threads')")
        conn.execute("PRAGMA user_version=17")
    for name, content in {
        "notes/a.md": b"notes",
        "media/image.bin": bytes(range(256)),
        "registry.json": b'{"project":"project"}',
        "service.token": b"secret token",
        "agent-profiles.json": b"secret profile",
        "agent-profiles/nested": b"secret profile",
        "secrets/local.json": b"secret local",
        ".env": b"SECRET=hidden",
        "config.toml": b"token='hidden'",
        "locks/file": b"lock",
    }.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
    (root / "empty").mkdir()
    return root


def test_round_trip(source, tmp_path):
    bundle = backup.create_backup(tmp_path / "backup.tar", data_dir=source)
    destination = backup.restore_backup(bundle, tmp_path / "restored")
    assert (destination / "notes/a.md").read_bytes() == b"notes"
    assert (destination / "media/image.bin").read_bytes() == bytes(range(256))
    assert (destination / "registry.json").read_bytes() == b'{"project":"project"}'
    assert (destination / "empty").is_dir()
    assert {p.name for p in destination.iterdir()} == {
        "notes",
        "media",
        "registry.json",
        "projects",
        "empty",
    }
    with sqlite3.connect(destination / "projects/project.db") as conn:
        assert (
            conn.execute("SELECT * FROM evidence").fetchone()[0]
            == "metrics, cards, threads"
        )
        assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert conn.execute("PRAGMA user_version").fetchone()[0] == 17
    assert bundle.stat().st_mode & 0o777 == 0o600
    with pytest.raises(FileExistsError):
        backup.create_backup(bundle, data_dir=source)
    with pytest.raises(FileExistsError):
        backup.restore_backup(bundle, destination)


def test_wal_included_via_sqlite_backup(source, tmp_path):
    conn = sqlite3.connect(source / "projects/project.db")
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("INSERT INTO evidence VALUES ('wal-only')")
        conn.commit()
        bundle = backup.create_backup(tmp_path / "backup.tar", data_dir=source)
        destination = backup.restore_backup(bundle, tmp_path / "restore")
        with sqlite3.connect(destination / "projects/project.db") as restored:
            assert restored.execute("SELECT COUNT(*) FROM evidence").fetchone()[0] == 2
        assert not list(destination.rglob("*-wal"))
    finally:
        conn.close()


def test_active_service(source, tmp_path):
    import fcntl

    with (source / "service.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with pytest.raises(backup.BackupError, match="Service is active"):
            backup.create_backup(tmp_path / "backup.tar", data_dir=source)
    assert not (tmp_path / "backup.tar").exists()


def test_sqlite_writer(source, tmp_path):
    with sqlite3.connect(source / "projects/project.db") as conn:
        conn.execute("BEGIN IMMEDIATE")
        with pytest.raises(backup.BackupError, match="SQLite writer"):
            backup.create_backup(tmp_path / "backup.tar", data_dir=source)
    assert not (tmp_path / "backup.tar").exists()


@pytest.mark.parametrize("shared", [False, True])
def test_active_sdk_writer(source, tmp_path, shared):
    from visml.shared import identity

    with sqlite3.connect(source / "projects/project.db") as conn:
        if shared:
            conn.execute("CREATE TABLE vis_run_producers(pid,identity,status)")
            conn.execute(
                "INSERT INTO vis_run_producers VALUES (?,?,'running')",
                (os.getpid(), identity(os.getpid())),
            )
        else:
            conn.execute("CREATE TABLE vis_run_state(source,provenance,status)")
            conn.execute(
                "INSERT INTO vis_run_state VALUES ('sdk',?,'running')",
                (json.dumps({"pid": os.getpid()}),),
            )
    with pytest.raises(backup.BackupError, match="Active SDK writer"):
        backup.create_backup(tmp_path / "backup.tar", data_dir=source)
    assert not (tmp_path / "backup.tar").exists()


def test_dead_sdk_pid_and_reused_shared_identity(source, tmp_path, monkeypatch):
    from visml import shared

    with sqlite3.connect(source / "projects/project.db") as conn:
        conn.execute("CREATE TABLE vis_run_producers(pid,identity,status)")
        conn.execute(
            "INSERT INTO vis_run_producers VALUES (?,?,'running')",
            (os.getpid(), "different-start-time"),
        )
        conn.execute("CREATE TABLE vis_run_state(source,provenance,status)")
        conn.execute(
            "INSERT INTO vis_run_state VALUES ('sdk',?,'running')",
            (json.dumps({"pid": 99999999}),),
        )
    monkeypatch.setattr(shared, "identity", lambda pid: "current-start-time")
    backup.create_backup(tmp_path / "backup.tar", data_dir=source)


def test_mutation_during_copy_fails_without_bundle(source, tmp_path, monkeypatch):
    original = backup.shutil.copyfile

    def mutate(src, dst):
        result = original(src, dst)
        (source / "registry.json").write_bytes(b"mutated")
        return result

    monkeypatch.setattr(backup.shutil, "copyfile", mutate)
    with pytest.raises(backup.BackupError, match="Source tree changed"):
        backup.create_backup(tmp_path / "backup.tar", data_dir=source)
    assert not (tmp_path / "backup.tar").exists()
    assert not list(tmp_path.glob(".visml-backup-*"))


@pytest.mark.parametrize(
    "kind", ["file-symlink", "directory-symlink", "root-symlink", "hardlink"]
)
def test_source_links_rejected(source, tmp_path, kind):
    outside = tmp_path / "outside"
    outside.write_text("outside")
    root = source
    if kind == "file-symlink":
        (source / "link").symlink_to(outside)
    elif kind == "directory-symlink":
        (source / "link").symlink_to(tmp_path, target_is_directory=True)
    elif kind == "root-symlink":
        root = tmp_path / "alias"
        root.symlink_to(source, target_is_directory=True)
    else:
        os.link(outside, source / "hard")
    with pytest.raises(backup.BackupError):
        backup.create_backup(tmp_path / "backup.tar", data_dir=root)
    assert outside.read_text() == "outside"


def test_output_inside_source_and_symlink_parent(source, tmp_path):
    with pytest.raises(backup.BackupError):
        backup.create_backup(source / "backup.tar", data_dir=source)
    (tmp_path / "alias").symlink_to(tmp_path, target_is_directory=True)
    with pytest.raises(backup.BackupError):
        backup.create_backup(tmp_path / "alias/backup.tar", data_dir=source)


def make_bundle(tmp_path, *, entries=None, members=None, version=1):
    payload = b"hello"
    if entries is None:
        entries = [
            {
                "path": "hello",
                "type": "file",
                "size": len(payload),
                "sha256": hashlib.sha256(payload).hexdigest(),
            }
        ]
    if members is None:
        members = [("data/hello", payload, tarfile.REGTYPE)]
    bundle = tmp_path / "crafted.tar"
    manifest = json.dumps(
        {"format": "visml-offline-backup", "version": version, "entries": entries}
    ).encode()
    with tarfile.open(bundle, "w", format=tarfile.USTAR_FORMAT) as archive:
        for name, body, kind in [
            ("manifest.json", manifest, tarfile.REGTYPE),
            *members,
        ]:
            info = tarfile.TarInfo(name)
            info.type = kind
            info.size = len(body)
            if kind in (tarfile.LNKTYPE, tarfile.SYMTYPE):
                info.linkname = "../../outside"
            archive.addfile(info, io.BytesIO(body))
    return bundle


@pytest.mark.parametrize(
    "name",
    [
        "../outside",
        "/outside",
        "data/../outside",
        "data//hello",
        "data/./hello",
        "data/hello\\bad",
    ],
)
def test_malicious_archive_paths(tmp_path, name):
    bundle = make_bundle(tmp_path, members=[(name, b"hello", tarfile.REGTYPE)])
    with pytest.raises(backup.BackupError):
        backup.restore_backup(bundle, tmp_path / "restore")
    assert not (tmp_path / "restore").exists()
    assert not (tmp_path / "outside").exists()


@pytest.mark.parametrize(
    "kind",
    [
        tarfile.LNKTYPE,
        tarfile.SYMTYPE,
        tarfile.FIFOTYPE,
        tarfile.XHDTYPE,
        tarfile.GNUTYPE_SPARSE,
    ],
)
def test_archive_links_and_extensions_rejected(tmp_path, kind):
    bundle = make_bundle(tmp_path, members=[("data/hello", b"hello", kind)])
    with pytest.raises(backup.BackupError):
        backup.restore_backup(bundle, tmp_path / "restore")
    assert not (tmp_path / "restore").exists()


@pytest.mark.parametrize(
    "variant",
    [
        "duplicate",
        "unlisted",
        "missing",
        "hash",
        "size",
        "version",
        "manifest-duplicate",
        "secret",
        "parent",
    ],
)
def test_invalid_bundle(tmp_path, variant):
    entry = {
        "path": "hello",
        "type": "file",
        "size": 5,
        "sha256": hashlib.sha256(b"hello").hexdigest(),
    }
    entries = [entry]
    members = [("data/hello", b"hello", tarfile.REGTYPE)]
    if variant == "duplicate":
        members *= 2
    elif variant == "unlisted":
        members.append(("data/extra", b"", tarfile.REGTYPE))
    elif variant == "missing":
        members = []
    elif variant == "hash":
        entry["sha256"] = "0" * 64
    elif variant == "size":
        entry["size"] = 6
    elif variant == "manifest-duplicate":
        entries *= 2
    elif variant == "secret":
        entry["path"] = "service.token"
    elif variant == "parent":
        entry["path"] = "parent/hello"
    bundle = make_bundle(
        tmp_path,
        entries=entries,
        members=members,
        version=9 if variant == "version" else 1,
    )
    with pytest.raises(backup.BackupError):
        backup.restore_backup(bundle, tmp_path / "restore")
    assert not (tmp_path / "restore").exists()
    assert not list(tmp_path.glob(".visml-restore-*"))


@pytest.mark.parametrize(
    "path_field",
    [
        {},
        {"path": None},
        {"path": True},
        {"path": 42},
        {"path": []},
        {"path": {}},
        {"path": ""},
        {"path": "../outside"},
        {"path": "/outside"},
        {"path": "parent//hello"},
        {"path": "hello\\bad"},
        {"path": "hello\x00bad"},
    ],
)
def test_invalid_manifest_paths(tmp_path, path_field):
    entry = {
        "type": "file",
        "size": 5,
        "sha256": hashlib.sha256(b"hello").hexdigest(),
        **path_field,
    }
    bundle = make_bundle(tmp_path, entries=[entry])
    with pytest.raises(backup.BackupError, match="[Pp]ath"):
        backup.restore_backup(bundle, tmp_path / "restore")
    assert not (tmp_path / "restore").exists()
    assert not (tmp_path / "outside").exists()
    assert not list(tmp_path.glob(".visml-restore-*"))


def test_limits_and_truncation(tmp_path, monkeypatch):
    bundle = make_bundle(tmp_path)
    monkeypatch.setattr(backup, "MAX_BYTES", 4)
    with pytest.raises(backup.BackupError, match="limit"):
        backup.restore_backup(bundle, tmp_path / "restore")
    monkeypatch.setattr(backup, "MAX_BYTES", 10000)
    bundle.write_bytes(bundle.read_bytes()[:1200])
    with pytest.raises(backup.BackupError, match="Truncated"):
        backup.restore_backup(bundle, tmp_path / "restore")


@pytest.mark.parametrize("variant", ["corrupt", "version"])
def test_restore_sqlite_validation(tmp_path, variant):
    db = tmp_path / "input.db"
    with sqlite3.connect(db) as conn:
        conn.execute("CREATE TABLE data(x)")
        conn.execute("PRAGMA user_version=4")
    body = db.read_bytes() if variant == "version" else b"corrupt database"
    entry = {
        "path": "project.db",
        "type": "file",
        "size": len(body),
        "sha256": hashlib.sha256(body).hexdigest(),
        "sqlite_user_version": 99,
    }
    bundle = make_bundle(
        tmp_path, entries=[entry], members=[("data/project.db", body, tarfile.REGTYPE)]
    )
    with pytest.raises((backup.BackupError, sqlite3.DatabaseError)):
        backup.restore_backup(bundle, tmp_path / "restore")
    assert not (tmp_path / "restore").exists()


def test_file_count_limits(source, tmp_path, monkeypatch):
    bundle = make_bundle(tmp_path)
    monkeypatch.setattr(backup, "MAX_FILES", 0)
    with pytest.raises(backup.BackupError):
        backup.restore_backup(bundle, tmp_path / "restore")
    with pytest.raises(backup.BackupError):
        backup.create_backup(tmp_path / "backup.tar", data_dir=source)
    assert not (tmp_path / "backup.tar").exists()


def test_symlink_restore_paths(tmp_path):
    bundle = make_bundle(tmp_path)
    (tmp_path / "alias").symlink_to(tmp_path, target_is_directory=True)
    with pytest.raises(backup.BackupError):
        backup.restore_backup(bundle, tmp_path / "alias/restore")
    (tmp_path / "bundle-link").symlink_to(bundle)
    with pytest.raises(backup.BackupError):
        backup.restore_backup(tmp_path / "bundle-link", tmp_path / "restore")


def test_corrupt_sqlite_no_output(source, tmp_path):
    (source / "projects/project.db").write_bytes(b"not a database")
    with pytest.raises((backup.BackupError, sqlite3.DatabaseError)):
        backup.create_backup(tmp_path / "backup.tar", data_dir=source)
    assert not (tmp_path / "backup.tar").exists()


def test_destination_created_during_restore_is_not_replaced(tmp_path, monkeypatch):
    bundle = make_bundle(tmp_path)
    destination = tmp_path / "restore"
    original = backup._publish_directory
    synced = []
    original_sync = backup._fsync_directory

    def sync(path):
        synced.append(path)
        original_sync(path)

    monkeypatch.setattr(backup, "_fsync_directory", sync)

    def race(stage, dest):
        dest.mkdir()
        original(stage, dest)

    monkeypatch.setattr(backup, "_publish_directory", race)
    with pytest.raises(FileExistsError):
        backup.restore_backup(bundle, destination)
    assert destination.is_dir()
    assert not list(destination.iterdir())
    assert synced  # staging was flushed before the attempted publication
    assert destination.parent not in synced  # no post-publication flush on failure


def test_output_created_during_backup_is_not_replaced(source, tmp_path, monkeypatch):
    output = tmp_path / "backup.tar"
    original = backup.os.link
    synced = []
    monkeypatch.setattr(backup, "_fsync_directory", synced.append)

    def race(src, dst):
        Path(dst).write_bytes(b"existing")
        original(src, dst)

    monkeypatch.setattr(backup.os, "link", race)
    with pytest.raises(FileExistsError):
        backup.create_backup(output, data_dir=source)
    assert output.read_bytes() == b"existing"
    assert synced == []  # a failed link never reaches the publication fsync


def test_backup_durability_order(source, tmp_path, monkeypatch):
    events = []
    output = tmp_path / "backup.tar"
    original_fsync = backup.os.fsync
    original_link = backup.os.link

    def fsync(fd):
        kind = "directory" if stat.S_ISDIR(os.fstat(fd).st_mode) else "file"
        events.append((kind, _fd_path(fd)))
        original_fsync(fd)

    def link(src, dst):
        events.append(("publish", Path(dst)))
        original_link(src, dst)

    monkeypatch.setattr(backup.os, "fsync", fsync)
    monkeypatch.setattr(backup.os, "link", link)
    backup.create_backup(output, data_dir=source)
    assert [kind for kind, _ in events] == ["file", "publish", "directory"]
    assert events[-1] == ("directory", output.parent)
    assert output.is_file()


def test_restore_durability_order(tmp_path, monkeypatch):
    entries = [
        {"path": name, "type": "directory"}
        for name in ("nested", "nested/child", "empty")
    ]
    entries.append(
        {
            "path": "nested/child/hello",
            "type": "file",
            "size": 5,
            "sha256": hashlib.sha256(b"hello").hexdigest(),
        }
    )
    members = [
        ("data/" + name, b"", tarfile.DIRTYPE)
        for name in ("nested", "nested/child", "empty")
    ]
    members.append(("data/nested/child/hello", b"hello", tarfile.REGTYPE))
    bundle = make_bundle(tmp_path, entries=entries, members=members)
    destination = tmp_path / "restore"
    events = []
    original_fsync = backup.os.fsync
    original_publish = backup._publish_directory
    staging = []

    def fsync(fd):
        kind = "directory" if stat.S_ISDIR(os.fstat(fd).st_mode) else "file"
        events.append((kind, _fd_path(fd)))
        original_fsync(fd)

    def publish(src, dst):
        staging.append(src)
        events.append(("publish", dst))
        original_publish(src, dst)

    monkeypatch.setattr(backup.os, "fsync", fsync)
    monkeypatch.setattr(backup, "_publish_directory", publish)
    backup.restore_backup(bundle, destination)
    stage = staging[0]
    publish_index = events.index(("publish", destination))
    before = events[:publish_index]
    assert before[0] == ("file", stage / "nested/child/hello")
    directories = [path for kind, path in before if kind == "directory"]
    assert set(directories) == {
        stage,
        stage / "nested",
        stage / "nested/child",
        stage / "empty",
    }
    assert directories.index(stage / "nested/child") < directories.index(
        stage / "nested"
    )
    assert directories.index(stage / "nested") < directories.index(stage)
    assert directories.index(stage / "empty") < directories.index(stage)
    assert events[publish_index + 1 :] == [
        ("directory", stage.parent),
        ("directory", destination.parent),
    ]


@pytest.mark.parametrize("operation", ["backup", "restore-file", "restore-directory"])
def test_fsync_failure_before_publication_has_no_target(
    source, tmp_path, monkeypatch, operation
):
    bundle = make_bundle(tmp_path)
    target = tmp_path / "target"

    def fail(*args):
        raise OSError("injected fsync failure")

    def must_not_publish(*args):
        raise AssertionError("publication after failed staging fsync")

    if operation == "restore-directory":
        monkeypatch.setattr(backup, "_fsync_directory", fail)
    else:
        monkeypatch.setattr(backup.os, "fsync", fail)
    monkeypatch.setattr(backup.os, "link", must_not_publish)
    monkeypatch.setattr(backup, "_publish_directory", must_not_publish)
    with pytest.raises(OSError, match="injected fsync failure"):
        if operation == "backup":
            backup.create_backup(target, data_dir=source)
        else:
            backup.restore_backup(bundle, target)
    assert not target.exists()
    assert not list(tmp_path.glob(".visml-backup-*"))
    assert not list(tmp_path.glob(".visml-restore-*"))


@pytest.mark.parametrize(
    "operation", ["backup", "restore-parent", "restore-staging-parent"]
)
def test_fsync_failure_after_publication_keeps_target(
    source, tmp_path, monkeypatch, operation
):
    bundle = make_bundle(tmp_path)
    target = tmp_path / "target"
    original_sync = backup._fsync_directory

    def sync(path):
        if path == target.parent or (
            operation == "restore-staging-parent"
            and path.name.startswith(".visml-restore-")
        ):
            assert target.exists()  # publication must precede this flush
            raise OSError("injected post-publication fsync failure")
        original_sync(path)

    monkeypatch.setattr(backup, "_fsync_directory", sync)
    with pytest.raises(OSError, match="injected post-publication fsync failure"):
        if operation == "backup":
            backup.create_backup(target, data_dir=source)
        else:
            backup.restore_backup(bundle, target)
    if operation == "backup":
        assert tarfile.is_tarfile(target)
        with pytest.raises(FileExistsError):
            backup.create_backup(target, data_dir=source)
    else:
        assert (target / "hello").read_bytes() == b"hello"
        with pytest.raises(FileExistsError):
            backup.restore_backup(bundle, target)


def test_directory_fsync_failure_closes_fd(tmp_path, monkeypatch):
    closed = []
    original_close = backup.os.close

    def fail(fd):
        assert stat.S_ISDIR(os.fstat(fd).st_mode)
        raise OSError("injected directory fsync failure")

    def close(fd):
        closed.append(fd)
        original_close(fd)

    monkeypatch.setattr(backup.os, "fsync", fail)
    monkeypatch.setattr(backup.os, "close", close)
    with pytest.raises(OSError, match="injected directory fsync failure"):
        backup._fsync_directory(tmp_path)
    assert len(closed) == 1
    with pytest.raises(OSError):
        os.fstat(closed[0])
