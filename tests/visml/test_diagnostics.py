import fcntl
import json

import pytest

from visml import diagnostics
from visml.storage import data_root


def test_diagnostics_reads_counts_without_user_payload_or_credentials(experiment):
    root = data_root()
    (root / "service.token").write_text("DO_NOT_RETURN_THIS")
    inbox = root / "inbox" / "writer"
    inbox.mkdir(parents=True)
    (inbox / "one.jsonl").write_text("DO_NOT_RETURN_THIS_EITHER\n")
    result = diagnostics.report(check_storage=True)
    project = next(row for row in result["databases"] if row["id"] == "test-project")
    assert project["integrity"] == "ok"
    assert project["runs_by_status"] == {"finished": 1}
    assert result["inbox"]["files"] == 1
    assert "DO_NOT_RETURN" not in json.dumps(result)
    assert "config" not in project and "provenance" not in project
    assert result["healthy"]


def test_missing_root_is_not_created(tmp_path, monkeypatch):
    root = tmp_path / "absent"
    monkeypatch.setattr(diagnostics, "data_root", lambda: root)
    result = diagnostics.report()
    assert not result["exists"] and not root.exists()
    assert result["databases"] == [] and result["disk"]["free_bytes"] > 0


def test_corruption_and_symlinks_report_without_following(tmp_path, monkeypatch):
    monkeypatch.setattr(diagnostics, "data_root", lambda: tmp_path)
    corrupt = tmp_path / "broken.db"
    corrupt.write_bytes(b"not a SQLite database")
    secret = tmp_path / "secret.txt"
    secret.write_text("PRIVATE")
    (tmp_path / "escape.db").symlink_to(secret)
    result = diagnostics.report(check_storage=True)
    by_id = {row["id"]: row for row in result["databases"]}
    assert by_id["broken"]["status"] == "error"
    assert by_id["escape"]["status"] == "unsafe"
    assert not result["healthy"] and "PRIVATE" not in json.dumps(result)


def test_bounded_inbox_and_service_lock(tmp_path, monkeypatch):
    monkeypatch.setattr(diagnostics, "data_root", lambda: tmp_path)
    inbox = tmp_path / "inbox"
    inbox.mkdir()
    for i in range(3):
        (inbox / f"{i}.jsonl").write_text("{}\n")
    (inbox / "alias.jsonl").symlink_to(inbox / "0.jsonl")
    with (tmp_path / "service.lock").open("w") as handle:
        handle.write("node-01:4242\n")
        handle.flush()
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        result = diagnostics.report(max_inbox_files=1)
        assert result["service"] == "running"
        assert result["service_owner"] == "node-01:4242"
        assert result["inbox"]["files"] == 1 and result["inbox"]["truncated"]
    assert diagnostics.report()["service"] == "not_running"
    with pytest.raises(ValueError):
        diagnostics.report(max_inbox_files=0)


def test_network_fs_disables_sqlite_mmap_and_surfaces_diagnostic_warning(
    experiment, monkeypatch
):
    from visml import storage

    monkeypatch.setattr(
        storage,
        "detect_filesystem",
        lambda path=None: {
            "fstype": "nfs4",
            "is_network_fs": True,
            "mount_point": "/mnt/shared",
        },
    )
    monkeypatch.setattr(diagnostics, "detect_filesystem", storage.detect_filesystem)
    storage._FS_WARNED_DEVS.clear()

    with pytest.warns(RuntimeWarning, match="network filesystem"):
        with storage.db("test-project", readonly=True) as conn:
            assert conn.execute("PRAGMA mmap_size").fetchone()[0] == 0

    rep = diagnostics.report()
    assert rep["filesystem"]["is_network_fs"] is True
    assert rep["filesystem"]["fstype"] == "nfs4"
    assert any("network filesystem" in w for w in rep["warnings"])


def test_vis_serve_hosts_static_spa_and_blocks_traversal(
    experiment, tmp_path, monkeypatch
):
    from starlette.testclient import TestClient

    from visml.app import create_app

    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text(
        "<!doctype html><html><body>Vis-ML SPA</body></html>", encoding="utf-8"
    )
    (dist / "assets" / "app-abc123.js").write_text(
        "console.log('ok');", encoding="utf-8"
    )
    secret = tmp_path / "secret.txt"
    secret.write_text("TOP_SECRET", encoding="utf-8")
    (dist / "assets" / "leak.js").symlink_to(secret)

    monkeypatch.setenv("VISML_WEB_DIST", str(dist))
    with TestClient(create_app(lock=False), base_url="http://localhost") as client:
        root_resp = client.get("/")
        assert root_resp.status_code == 200
        assert "Vis-ML SPA" in root_resp.text
        assert root_resp.headers["cache-control"] == "no-cache"
        assert root_resp.headers["x-content-type-options"] == "nosniff"

        asset_resp = client.get("/assets/app-abc123.js")
        assert asset_resp.status_code == 200
        assert "immutable" in asset_resp.headers["cache-control"]
        assert "javascript" in asset_resp.headers["content-type"]

        # Symlinks and path traversal are rejected; unknown API routes remain 404.
        assert client.get("/assets/leak.js").status_code == 404
        assert client.get("/assets/../secret.txt").status_code == 404
        assert client.get("/assets/%2e%2e/secret.txt").status_code == 404
        assert client.get("/api/vis/v1/does-not-exist").status_code == 404
        assert client.get("/version").status_code == 200

    # Explicit invalid VISML_WEB_DIST fails closed (503) instead of falling back.
    monkeypatch.setenv("VISML_WEB_DIST", str(tmp_path / "does-not-exist"))
    with TestClient(create_app(lock=False), base_url="http://localhost") as client:
        assert client.get("/").status_code == 503


def test_mount_parsers_shadowed_mounts_env_mmap_and_transient_cache(
    experiment, tmp_path, monkeypatch
):
    from visml import storage

    # Linux /proc/mounts: stacked autofs + nfs4 at identical mountpoint must pick nfs4,
    # and octal escapes (\040, \134) must be decoded.
    proc_mounts = (
        "rootfs / rootfs rw 0 0\n"
        "/dev/nvme0n1 / ext4 rw,relatime 0 0\n"
        "systemd-1 /mnt/shared\\040data autofs rw 0 0\n"
        "server:/export /mnt/shared\\040data nfs4 rw,vers=4.2 0 0\n"
    )
    assert storage._parse_proc_mounts(proc_mounts, "/mnt/shared data/visml") == (
        "nfs4",
        "/mnt/shared data",
    )
    assert storage._parse_proc_mounts(proc_mounts, "/tmp/local") == ("ext4", "/")

    # macOS mount output: source containing " on " must not truncate mount point.
    darwin_mounts = (
        "/dev/disk3s1 on / (apfs, sealed, local)\n"
        "//user@nas/Data on NAS on /Volumes/Data on NAS (smbfs, nodev, nosuid)\n"
    )
    assert storage._parse_darwin_mount(darwin_mounts, "/Volumes/Data on NAS/visml") == (
        "smbfs",
        "/Volumes/Data on NAS",
    )

    # Extended FUSE/cloud/VM fstypes are classified as network FS.
    for fs in (
        "fuse.juicefs",
        "fuse.mountpoint-s3",
        "fuse.blobfuse2",
        "virtiofs",
        "drvfs",
    ):
        assert storage._is_network_fstype(fs) is True
    assert storage._is_network_fstype("apfs") is False

    # Transient unknown detection must NOT be permanently cached.
    storage._FS_DETECT_CACHE.clear()
    calls = {"n": 0}

    def flaky_detect(_resolved):
        calls["n"] += 1
        return ("unknown", None) if calls["n"] == 1 else ("apfs", "/")

    monkeypatch.setattr(storage, "_detect_mount_fstype", flaky_detect)
    first = storage.detect_filesystem(tmp_path)
    second = storage.detect_filesystem(tmp_path)
    assert first["fstype"] == "unknown"
    assert second["fstype"] == "apfs"
    assert calls["n"] == 2

    # TRACKIO_SQLITE_MMAP_SIZE=0 override works even on local FS.
    monkeypatch.setenv("TRACKIO_SQLITE_MMAP_SIZE", "0")
    with storage.db("test-project", readonly=True) as conn:
        assert conn.execute("PRAGMA mmap_size").fetchone()[0] == 0


def test_hatch_build_hook_skips_editable_and_reuses_sdist_prebuilt_dist(
    tmp_path, monkeypatch
):
    import sys
    import types

    if "hatchling.builders.hooks.plugin.interface" not in sys.modules:
        pkg = types.ModuleType("hatchling")
        builders = types.ModuleType("hatchling.builders")
        hooks = types.ModuleType("hatchling.builders.hooks")
        plugin = types.ModuleType("hatchling.builders.hooks.plugin")
        iface = types.ModuleType("hatchling.builders.hooks.plugin.interface")

        class _BuildHookInterface:
            root: str = ""

        iface.BuildHookInterface = _BuildHookInterface  # type: ignore[attr-defined]
        for mod_name, mod in (
            ("hatchling", pkg),
            ("hatchling.builders", builders),
            ("hatchling.builders.hooks", hooks),
            ("hatchling.builders.hooks.plugin", plugin),
            ("hatchling.builders.hooks.plugin.interface", iface),
        ):
            monkeypatch.setitem(sys.modules, mod_name, mod)
        monkeypatch.delitem(sys.modules, "hatch_build", raising=False)

    from hatch_build import CustomBuildHook

    hook = CustomBuildHook.__new__(CustomBuildHook)
    hook.root = str(tmp_path)
    (tmp_path / "web").mkdir()
    (tmp_path / "web" / "package.json").write_text('{"name":"web"}', encoding="utf-8")
    (tmp_path / "web" / "dist").mkdir()
    (tmp_path / "web" / "dist" / "index.html").write_text(
        "<html></html>", encoding="utf-8"
    )

    # Editable installs must NOT force_include a stale static snapshot.
    editable_data: dict = {}
    hook.initialize("editable", editable_data)
    assert "force_include" not in editable_data

    # Standard wheel build includes web/dist -> visml/_web_dist.
    wheel_data: dict = {}
    hook.initialize("standard", wheel_data)
    assert (
        wheel_data["force_include"][str(tmp_path / "web" / "dist")] == "visml/_web_dist"
    )

    # sdist-to-wheel offline build: prebuilt visml/_web_dist already present without web/dist.
    (tmp_path / "web" / "dist" / "index.html").unlink()
    (tmp_path / "visml" / "_web_dist").mkdir(parents=True)
    (tmp_path / "visml" / "_web_dist" / "index.html").write_text(
        "<html>prebuilt</html>", encoding="utf-8"
    )
    sdist_wheel_data: dict = {}
    hook.initialize("standard", sdist_wheel_data)
    assert "force_include" not in sdist_wheel_data

    # VISML_WEB_FORCE_REBUILD=1 must override a stale prebuilt visml/_web_dist.
    (tmp_path / "web" / "dist" / "index.html").write_text(
        "<html>rebuilt</html>", encoding="utf-8"
    )
    monkeypatch.setenv("VISML_WEB_FORCE_REBUILD", "1")
    monkeypatch.setenv("SKIP_FRONTEND_BUILD", "1")
    rebuilt_wheel_data: dict = {}
    hook.initialize("standard", rebuilt_wheel_data)
    assert (
        rebuilt_wheel_data["force_include"][str(tmp_path / "web" / "dist")]
        == "visml/_web_dist"
    )
    monkeypatch.delenv("VISML_WEB_FORCE_REBUILD", raising=False)
    monkeypatch.delenv("SKIP_FRONTEND_BUILD", raising=False)

    # Upstream trackio/frontend is skipped by default and built only with BUILD_TRACKIO_FRONTEND=1.
    (tmp_path / "trackio" / "frontend").mkdir(parents=True)
    (tmp_path / "trackio" / "frontend" / "package.json").write_text(
        '{"name":"trackio-frontend"}', encoding="utf-8"
    )
    built_dirs: list[str] = []
    monkeypatch.setattr(
        hook,
        "_build_frontend_dir",
        lambda frontend, **kw: (built_dirs.append(frontend.name), None)[1],
    )
    monkeypatch.delenv("BUILD_TRACKIO_FRONTEND", raising=False)
    monkeypatch.delenv("TRACKIO_FRONTEND_FORCE_REBUILD", raising=False)
    hook.initialize("standard", {})
    assert built_dirs == ["web"]

    built_dirs.clear()
    monkeypatch.setenv("BUILD_TRACKIO_FRONTEND", "1")
    hook.initialize("standard", {})
    assert built_dirs == ["frontend", "web"]


def test_health_version_and_internal_error_mapping(isolated_storage, monkeypatch):
    import json
    from pathlib import Path

    from starlette.testclient import TestClient

    from visml import tracking
    from visml.app import API, create_app

    pkg_version = json.loads(
        (Path(__file__).resolve().parents[2] / "trackio" / "package.json").read_text(
            encoding="utf-8"
        )
    )["version"]
    with TestClient(create_app(lock=False), base_url="http://localhost") as client:
        health = client.get(f"{API}/health")
        assert health.status_code == 200
        body = health.json()
        assert body["version"] == pkg_version
        assert body["backend"] == f"trackio-{pkg_version.split('+', 1)[0]}"

        # Unexpected internal KeyError / TypeError must return 500, never 400.
        for exc in (KeyError("bug"), TypeError("bad internal type")):
            monkeypatch.setattr(
                tracking, "projects", lambda _e=exc: (_ for _ in ()).throw(_e)
            )
            resp = client.get(f"{API}/projects")
            assert resp.status_code == 500
            err = resp.json()["error"]
            assert err["code"] == "internal_error"
            assert err["request_id"]


def test_readonly_db_onboard_false_never_writes(isolated_storage):
    import sqlite3

    from visml import storage, tracking

    tracking.create_project("strict-ro")
    with storage.db("strict-ro") as conn:
        conn.execute("DROP TABLE vis_migrations")
    with storage._MIGRATED_LOCK:
        storage._MIGRATED_DBS.clear()

    with storage.db("strict-ro", readonly=True, onboard=False) as conn:
        assert conn.execute("PRAGMA query_only").fetchone()[0] == 1
        assert (
            conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_migrations'"
            ).fetchone()
            is None
        )
        with pytest.raises(sqlite3.OperationalError):
            conn.execute("CREATE TABLE nope(x INT)")


def test_ws_metrics_producer_recovers_from_transient_sqlite_lock(
    isolated_storage, monkeypatch
):
    import sqlite3

    from starlette.testclient import TestClient

    from visml import subscriptions, tracking
    from visml.app import API, create_app

    tracking.create_project("ws-transient")
    orig_poll = subscriptions.MetricWatch.poll
    calls = {"n": 0}

    def flaky_poll(self):
        calls["n"] += 1
        if calls["n"] == 1:
            raise sqlite3.OperationalError("database is locked")
        return orig_poll(self)

    monkeypatch.setattr(subscriptions.MetricWatch, "poll", flaky_poll)
    with TestClient(create_app(lock=False), base_url="http://localhost") as client:
        with client.websocket_connect(f"ws://localhost{API}/events") as ws:
            ws.send_json({"project": "ws-transient"})
            msg = ws.receive_json()
            assert msg["type"] in ("metrics.changed", "workspace.changed")
            assert calls["n"] >= 2


def test_runs_query_malformed_filters_return_400_and_episode_conflict_hierarchy(
    isolated_storage,
):
    from starlette.testclient import TestClient

    from trackio.sqlite_storage import SQLiteStorage
    from visml import admission, episodes, tracking
    from visml.app import API, create_app

    assert issubclass(episodes.Conflict, admission.Conflict)

    tracking.create_project("filter-guard")
    SQLiteStorage.bulk_log(
        "filter-guard",
        "r1",
        [{"loss": 0.5}],
        steps=[1],
        config={"seed": 42, "nested": {"k": "v"}, "flag": True},
        run_id="r1",
    )

    with TestClient(create_app(lock=False), base_url="http://localhost") as client:
        for bad_filters in (
            [{"field": "name"}],
            [{"op": "eq", "value": "r1"}],
            [{"field": "", "op": "eq", "value": "r1"}],
            [{"field": "name", "op": "in", "value": 123}],
            [{"field": "name", "op": "bogus", "value": "r1"}],
        ):
            resp = client.post(
                f"{API}/projects/filter-guard/runs/query",
                json={"filters": bad_filters},
            )
            assert resp.status_code == 400
            assert resp.json()["error"]["code"] == "invalid_request"

        # Valid filter shapes against incompatible field types must return 200 (non-match), never 500.
        for safe_filters in (
            [{"field": "config.seed", "op": "contains", "value": "4"}],
            [{"field": "config.nested", "op": "gt", "value": {"k": "a"}}],
            [{"field": "config.flag", "op": "gt", "value": 0}],
            [{"field": "config.seed", "op": "in", "value": "42"}],
        ):
            resp = client.post(
                f"{API}/projects/filter-guard/runs/query",
                json={"filters": safe_filters},
            )
            assert resp.status_code == 200
            assert resp.json()["total"] == 0
