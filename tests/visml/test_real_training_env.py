"""Real training environment integration tests (offline, multi-process, zero GPU required).

Covers the operational paths normally bypassed by unit tests:
1. Real hardware telemetry background threads (`auto_log_cpu=True`, `auto_log_gpu=True`,
   `CUDA_VISIBLE_DEVICES` mapping, SQLite persistence, and clean thread teardown).
2. Multi-rank DDP/FSDP distributed training (4 real OS processes in `mode="shared"`,
   barrier sync, per-rank metrics, and resilience when a secondary rank dies via SIGKILL).
3. Multi-MB checkpoint shard artifacts (SHA-256 integrity, CAS deduplication, lineage)
   and multimodal media logging (PNG, animated GIF, PCM WAV, VP9 WebM).
4. Network filesystem (NFS/FUSE) SQLite safety (`mmap_size=0`, RuntimeWarning),
   multi-process WAL read/write contention + checkpointing, and `journal_mode=DELETE`
   compatibility.
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import os
import signal
import sqlite3
import subprocess
import sys
import textwrap
import time
import warnings
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

import trackio
from trackio.sqlite_storage import SQLiteStorage
from visml import storage, tracking

# Minimal valid 32x32 4-frame VP9 WebM (582 bytes) for offline video artifact tests.
_TINY_VP9_WEBM = base64.b64decode(
    "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHLTbuMU6uEElTDZ1OsggEc7AEAAAAAAABo"
    "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAV"
    "SalmpSrXsYMPQkBNgIxMYXZmNjEuMS4xMDBXQYxMYXZmNjEuMS4xMDAWVK5rzK4BAAAAAAAAQ9eBAXPFiPNIO0wwsqzGnIEAIrWcg3VuZIiBAIaFVl9WUDmDgQEj44OEBfXhAOCUsIEg"
    "uoEgmoECVbCIVbeBAlW4gQISVMNn2nNzn2PAgGfImUWjh0VOQ09ERVJEh4xMYXZmNjEuMS4xMDBzc7VjwItjxYjzSDtMMLKsxmfIpEWjh0VOQ09ERVJEh5dMYXZjNjEuMy4xMDAgbGli"
    "dnB4LXZwOR9DtnVAleeBAKOsgQAAgIJJg0IAAfAB9gA4JBwYSgAAMHAAAHBwf9Hgb///4okH//+EA455pACjn4EAZACGAECS8AFAAAAMYAAAAQPLR////HS////iiACjoIEAyACGAEC"
    "S8AE7gAAMYAAAAQP4AH//3Of////wb4AAo5+BASwAhgBAkvABQAAADGAAAAED/9ej///+bR//okAA"
)


def _clean_env(data_dir: str, extra: dict[str, str] | None = None) -> dict[str, str]:
    env = {
        k: v
        for k, v in os.environ.items()
        if not k.startswith(("TRACKIO_", "WANDB_", "VISML_"))
    }
    env.update(
        TRACKIO_DIR=data_dir,
        TRACKIO_STORAGE_MODE="sqlite",
        HF_HUB_OFFLINE="1",
        NO_PROXY="*",
        no_proxy="*",
    )
    if extra:
        env.update(extra)
    return env


def test_real_hardware_telemetry_threads_cpu_and_gpu_e2e(tmp_path, isolated_storage):
    """Exercises real auto_log_cpu=True and auto_log_gpu=True background threads + CUDA_VISIBLE_DEVICES."""
    script = tmp_path / "hw_telemetry_train.py"
    script.write_text(
        textwrap.dedent(
            """
            import sys, time, types
            from types import SimpleNamespace

            # Provide deterministic local psutil & pynvml shims so the real Trackio
            # CpuMonitor and GpuMonitor background threads execute end-to-end offline.
            fake_psutil = types.ModuleType("psutil")
            fake_psutil.cpu_percent = lambda interval=0.1, percpu=False: [42.5, 57.5] if percpu else 50.0
            fake_psutil.cpu_freq = lambda: SimpleNamespace(current=3200.0, max=4500.0)
            fake_psutil.cpu_count = lambda logical=True: 8 if logical else 4
            fake_psutil.virtual_memory = lambda: SimpleNamespace(
                used=16 * (1024**3), total=64 * (1024**3), available=48 * (1024**3), percent=25.0
            )
            fake_psutil.swap_memory = lambda: SimpleNamespace(used=0, total=0, percent=0.0)
            fake_psutil.disk_io_counters = lambda: SimpleNamespace(read_bytes=1024 * 1024, write_bytes=2 * 1024 * 1024)
            fake_psutil.net_io_counters = lambda: SimpleNamespace(bytes_sent=512 * 1024, bytes_recv=1024 * 1024)
            sys.modules["psutil"] = fake_psutil

            fake_nvml = types.ModuleType("pynvml")
            fake_nvml.NVML_TEMPERATURE_GPU = 0
            fake_nvml.nvmlInit = lambda: None
            fake_nvml.nvmlDeviceGetCount = lambda: 4
            fake_nvml.nvmlDeviceGetHandleByIndex = lambda idx: f"handle-{idx}"
            fake_nvml.nvmlDeviceGetUtilizationRates = lambda h: SimpleNamespace(
                gpu=80 + int(h.split("-")[1]), memory=55
            )
            fake_nvml.nvmlDeviceGetMemoryInfo = lambda h: SimpleNamespace(
                used=24 * (1024**3), total=80 * (1024**3)
            )
            fake_nvml.nvmlDeviceGetTemperature = lambda h, _s: 67
            fake_nvml.nvmlDeviceGetPowerUsage = lambda h: 310000
            fake_nvml.nvmlDeviceGetTotalEnergyConsumption = lambda h: 500000
            sys.modules["pynvml"] = fake_nvml

            import trackio

            run = trackio.init(
                project="real-hw-telemetry",
                id="hw-run-1",
                name="hw-run-1",
                auto_log_cpu=True,
                cpu_log_interval=0.1,
                auto_log_gpu=True,
                gpu_log_interval=0.1,
                settings=trackio.Settings(disable_git=True),
            )
            for s in range(6):
                run.log({"train/loss": round(1.0 / (s + 1), 4)})
                time.sleep(0.08)
            run.finish()
            assert run.write_failures == 0
            """
        ),
        encoding="utf-8",
    )

    proc = subprocess.run(
        [sys.executable, str(script)],
        env=_clean_env(isolated_storage, {"CUDA_VISIBLE_DEVICES": "2,3"}),
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert proc.returncode == 0, f"stderr:\n{proc.stderr}\nstdout:\n{proc.stdout}"

    sys_logs = tracking.logs("real-hw-telemetry", "hw-run-1", after=0, limit=200)
    items = sys_logs["items"]
    assert len(items) >= 2, f"Expected real telemetry samples, got {items!r}"
    all_keys = {k for item in items for k in item["data"].keys()}
    assert "cpu/utilization" in all_keys
    assert "memory/used" in all_keys
    # CUDA_VISIBLE_DEVICES=2,3 maps physical GPUs 2 & 3 -> utilization 82 and 83
    gpu_util_keys = {k for k in all_keys if "gpu" in k and "utilization" in k}
    assert gpu_util_keys, f"Expected GPU utilization telemetry keys, got {all_keys}"
    gpu_vals = [
        item["data"][k] for item in items for k in gpu_util_keys if k in item["data"]
    ]
    assert any(v in (82, 83) for v in gpu_vals), (
        f"Expected CUDA_VISIBLE_DEVICES=2,3 metrics, got {gpu_vals}"
    )


def test_multirank_ddp_fsdp_shared_training_and_worker_sigkill_recovery(
    tmp_path, isolated_storage
):
    """4 real OS processes simulate DDP/FSDP ranks; rank 2 is SIGKILLed mid-run while others finish cleanly."""
    worker_script = tmp_path / "ddp_worker.py"
    worker_script.write_text(
        textwrap.dedent(
            """
            import sys, time
            from pathlib import Path
            import trackio

            rank = int(sys.argv[1])
            sync_dir = Path(sys.argv[2])
            is_primary = rank == 0

            run = trackio.init(
                project="ddp-fsdp-real",
                id="fsdp-4rank",
                name="fsdp-4rank" if is_primary else None,
                resume="allow",
                config={"world_size": 4, "strategy": "fsdp", "rank": rank},
                settings=trackio.Settings(
                    mode="shared",
                    x_primary=is_primary,
                    x_label=f"rank-{rank}",
                    x_disable_stats=True,
                    disable_git=True,
                    init_timeout=30,
                ),
            )
            if is_primary:
                run.define_metric("*", step_metric="global_step")
                run.define_metric("train/loss", summary="min")
            (sync_dir / f"ready-{rank}").write_text("ok")

            # Wait until all 4 ranks initialized
            deadline = time.monotonic() + 30
            while not (sync_dir / "go-phase1").exists():
                assert time.monotonic() < deadline
                time.sleep(0.02)

            # Phase 1: all 4 ranks log concurrently
            for step in range(1, 21):
                payload = {
                    "global_step": step,
                    f"rank{rank}/throughput": 1200.0 + rank * 50 + step,
                }
                if is_primary:
                    payload["train/loss"] = round(2.0 / (1.0 + step * 0.1), 4)
                run.log(payload)
            run.flush()
            (sync_dir / f"phase1-{rank}").write_text("ok")

            # Wait for phase 2 (rank 2 will be SIGKILLed by test harness here)
            while not (sync_dir / "go-phase2").exists():
                assert time.monotonic() < deadline
                time.sleep(0.02)

            # Phase 2: surviving ranks continue logging and finish cleanly
            for step in range(21, 36):
                payload = {
                    "global_step": step,
                    f"rank{rank}/throughput": 1300.0 + rank * 50 + step,
                }
                if is_primary:
                    payload["train/loss"] = round(2.0 / (1.0 + step * 0.1), 4)
                run.log(payload)
            run.finish()
            (sync_dir / f"done-{rank}").write_text("ok")
            """
        ),
        encoding="utf-8",
    )

    env = _clean_env(isolated_storage)
    procs: dict[int, subprocess.Popen[str]] = {}
    try:
        # Start rank 0 primary first, then secondary ranks 1..3
        for rank in range(4):
            procs[rank] = subprocess.Popen(
                [sys.executable, str(worker_script), str(rank), str(tmp_path)],
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )

        deadline = time.monotonic() + 45
        for rank in range(4):
            while not (tmp_path / f"ready-{rank}").exists():
                if procs[rank].poll() not in (None, 0):
                    raise AssertionError(
                        f"rank {rank} exited early:\n{procs[rank].communicate()[1]}"
                    )
                assert time.monotonic() < deadline, f"Timed out waiting for rank {rank}"
                time.sleep(0.03)

        (tmp_path / "go-phase1").write_text("1")
        for rank in range(4):
            while not (tmp_path / f"phase1-{rank}").exists():
                if procs[rank].poll() not in (None, 0):
                    raise AssertionError(
                        f"rank {rank} failed phase1:\n{procs[rank].communicate()[1]}"
                    )
                assert time.monotonic() < deadline, (
                    f"Timed out waiting for phase1-{rank}"
                )
                time.sleep(0.03)

        # Abruptly kill rank 2 (simulating OOM / NCCL crash on one GPU worker)
        os.kill(procs[2].pid, signal.SIGKILL)
        procs[2].wait(timeout=10)

        # Surviving ranks 0, 1, 3 proceed and finish cleanly
        (tmp_path / "go-phase2").write_text("1")
        for rank in (0, 1, 3):
            out, err = procs[rank].communicate(timeout=45)
            assert procs[rank].returncode == 0, f"rank {rank} failed:\n{err}\n{out}"
    finally:
        for p in procs.values():
            if p.poll() is None:
                p.kill()
                p.wait(timeout=5)
            if p.stdout:
                p.stdout.close()
            if p.stderr:
                p.stderr.close()

    detail = tracking.run_detail("ddp-fsdp-real", "fsdp-4rank")
    assert detail["config"]["strategy"] == "fsdp"
    assert detail["config"]["world_size"] == 4
    # Verify exact points from primary + surviving ranks + pre-crash rank 2 are preserved
    q = tracking.metric_query(
        "ddp-fsdp-real",
        ["fsdp-4rank"],
        [
            "train/loss",
            "rank0/throughput",
            "rank1/throughput",
            "rank2/throughput",
            "rank3/throughput",
        ],
        x_axis="defined",
        raw=True,
    )
    by_key = {s["metric_key"]: s["points"] for s in q["series"]}
    assert len(by_key["train/loss"]) == 35
    assert len(by_key["rank0/throughput"]) == 35
    assert len(by_key["rank1/throughput"]) == 35
    assert len(by_key["rank2/throughput"]) == 20  # pre-crash points intact
    assert len(by_key["rank3/throughput"]) == 35


def test_large_checkpoint_artifacts_dedup_and_multimodal_media_integrity(
    tmp_path, isolated_storage
):
    """Logs multi-MB checkpoint shards (with CAS dedup verification) plus PNG/GIF/WAV/WebM media."""
    project = "large-ckpt-media"
    shard_size = 8 * 1024 * 1024  # 8 MB deterministic binary shard
    rng = np.random.default_rng(42)
    shard_bytes = rng.bytes(shard_size)
    shard_sha = hashlib.sha256(shard_bytes).hexdigest()

    ckpt1 = tmp_path / "model-00001.safetensors"
    ckpt2 = tmp_path / "model-00001-copy.safetensors"
    ckpt1.write_bytes(shard_bytes)
    ckpt2.write_bytes(shard_bytes)  # identical bytes to test CAS deduplication

    # Multimodal media files (PNG, animated GIF, PCM WAV, VP9 WebM)
    png_img = Image.new("RGB", (128, 128), (37, 99, 235))
    gif_path = tmp_path / "anim.gif"
    Image.new("RGB", (48, 48), (220, 38, 38)).save(
        gif_path,
        save_all=True,
        append_images=[Image.new("RGB", (48, 48), (16, 185, 129))],
        duration=120,
        loop=0,
    )
    sr = 16000
    tone = (
        0.25 * 32767 * np.sin(2 * np.pi * 440 * np.linspace(0, 0.3, int(sr * 0.3)))
    ).astype(np.int16)
    webm_path = tmp_path / "clip.webm"
    webm_path.write_bytes(_TINY_VP9_WEBM)

    with trackio.init(
        project=project,
        id="ckpt-producer",
        name="ckpt-producer",
        auto_log_cpu=False,
        auto_log_gpu=False,
        settings=trackio.Settings(disable_git=True),
    ) as run:
        art1 = trackio.Artifact(name="policy-weights", type="model")
        art1.add_file(str(ckpt1))
        run.log_artifact(art1)

        art2 = trackio.Artifact(name="policy-weights-dup", type="model")
        art2.add_file(str(ckpt2))
        run.log_artifact(art2)

        run.log(
            {
                "eval/loss": 0.42,
                "media/png": trackio.Image(png_img, caption="highres"),
                "media/gif": trackio.Image(str(gif_path), caption="anim"),
                "media/wav": trackio.Audio(tone, sample_rate=sr, format="wav"),
                "media/webm": trackio.Video(str(webm_path), caption="clip"),
            },
            step=10,
        )

    # Verify CAS deduplication: storing two 8 MB identical shards stores only one ~8 MB blob on disk
    cas_root = Path(isolated_storage) / "artifacts"
    stored_files = [p for p in cas_root.rglob("*") if p.is_file()]
    large_blobs = [p for p in stored_files if p.stat().st_size == shard_size]
    assert len(large_blobs) == 1, (
        f"Expected CAS dedup to store 1 blob, found {len(large_blobs)}"
    )
    assert hashlib.sha256(large_blobs[0].read_bytes()).hexdigest() == shard_sha

    # Verify all 4 multimodal media types were persisted and are readable
    media_root = Path(isolated_storage) / "media" / project
    media_exts = {p.suffix.lower() for p in media_root.rglob("*") if p.is_file()}
    assert {".png", ".gif", ".wav", ".webm"} <= media_exts, (
        f"Missing media extensions: {media_exts}"
    )


@pytest.mark.parametrize("fstype", ["nfs4", "fuse.sshfs"])
def test_network_fs_disables_mmap_and_warns_safely(
    monkeypatch, isolated_storage, fstype
):
    """Simulates NFS/FUSE mount: storage.db must disable mmap (mmap_size=0) and emit RuntimeWarning."""
    project = f"netfs-{fstype.replace('.', '-')}"
    SQLiteStorage.bulk_log(
        project,
        "r1",
        [{"_step": s, "loss": 1.0 / (s + 1)} for s in range(10)],
        steps=list(range(10)),
        run_id="r1",
    )

    monkeypatch.setattr(
        storage,
        "detect_filesystem",
        lambda _path: {
            "fstype": fstype,
            "is_network_fs": True,
            "mount_point": f"/mnt/{fstype}",
        },
    )
    with storage._FS_DETECT_LOCK:
        storage._FS_WARNED_DEVS.clear()

    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        with storage.db(project) as conn:
            mmap_size = conn.execute("PRAGMA mmap_size").fetchone()[0]
            count = conn.execute("SELECT COUNT(*) FROM metrics").fetchone()[0]
    assert mmap_size == 0
    assert count == 10
    assert any(
        issubclass(w.category, RuntimeWarning) and fstype in str(w.message)
        for w in caught
    ), (
        f"Expected RuntimeWarning mentioning {fstype}, got {[str(w.message) for w in caught]}"
    )


def test_multiprocess_wal_contention_checkpoint_and_delete_journal_fallback(
    tmp_path, isolated_storage
):
    """Stresses concurrent multi-process WAL writers+readers, truncates WAL, and tests DELETE journal fallback."""
    project = "wal-stress"
    writer_py = tmp_path / "wal_writer.py"
    writer_py.write_text(
        textwrap.dedent(
            """
            import sys
            import trackio

            idx = int(sys.argv[1])
            with trackio.init(
                project="wal-stress",
                id=f"w-{idx}",
                name=f"w-{idx}",
                auto_log_cpu=False,
                auto_log_gpu=False,
                settings=trackio.Settings(disable_git=True),
            ) as run:
                for s in range(80):
                    run.log({"train/loss": round(1.0 / (s + 1 + idx), 5), "step_idx": s})
            """
        ),
        encoding="utf-8",
    )

    env = _clean_env(isolated_storage)
    # Launch 3 concurrent writer processes while polling reads from the parent process
    writers = [
        subprocess.Popen(
            [sys.executable, str(writer_py), str(i)],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        for i in range(3)
    ]

    try:
        while any(w.poll() is None for w in writers):
            if storage.project_path(project, must_exist=False).is_file():
                try:
                    tracking.catalog(project)
                except Exception:
                    pass
            time.sleep(0.05)

        for i, w in enumerate(writers):
            out, err = w.communicate(timeout=30)
            assert w.returncode == 0, f"writer {i} failed:\n{err}\n{out}"
    finally:
        for w in writers:
            if w.poll() is None:
                w.kill()
                w.wait(timeout=5)
            if w.stdout:
                w.stdout.close()
            if w.stderr:
                w.stderr.close()

    # Verify WAL checkpoint + SQLite integrity_check + exact row counts across all 3 runs
    db_file = storage.project_path(project)
    with contextlib.closing(sqlite3.connect(db_file)) as raw_conn:
        mode = raw_conn.execute("PRAGMA journal_mode").fetchone()[0]
        assert mode.lower() == "wal"
        ckpt = raw_conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
        assert ckpt[0] == 0, f"WAL checkpoint blocked: {ckpt}"
        integrity = raw_conn.execute("PRAGMA integrity_check").fetchone()[0]
        assert integrity == "ok"

    q = tracking.metric_query(
        project, ["w-0", "w-1", "w-2"], ["train/loss"], x_axis="step", raw=True
    )
    assert len(q["series"]) == 3
    assert all(len(s["points"]) == 80 for s in q["series"])

    # Verify compatibility when DB is switched to non-WAL journal_mode=DELETE (e.g. strict NFSv3)
    with contextlib.closing(sqlite3.connect(db_file)) as raw_conn:
        new_mode = raw_conn.execute("PRAGMA journal_mode=DELETE").fetchone()[0]
        assert new_mode.lower() == "delete"

    SQLiteStorage.bulk_log(
        project,
        "w-delete-mode",
        [{"_step": s, "train/loss": round(0.5 / (s + 1), 4)} for s in range(15)],
        steps=list(range(15)),
        run_id="w-delete-mode",
    )
    q_after = tracking.metric_query(
        project, ["w-delete-mode"], ["train/loss"], x_axis="step", raw=True
    )
    assert len(q_after["series"]) == 1
    assert len(q_after["series"][0]["points"]) == 15


def test_real_training_harness_refuses_user_home_data_dir():
    """Opt-in real-training harness must never allow seeding or writing inside ~/.vis-ml."""
    import importlib.util

    harness_path = (
        Path(__file__).resolve().parents[2] / "benchmarks/real_training/harness.py"
    )
    spec = importlib.util.spec_from_file_location("real_training_harness", harness_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    home_vis = Path.home() / ".vis-ml"
    with pytest.raises(ValueError, match="~/.vis-ml"):
        mod._assert_safe_data_dir(home_vis)
    with pytest.raises(ValueError, match="~/.vis-ml"):
        mod._assert_safe_data_dir(home_vis / "nested-run")


def test_real_training_harness_checkpoint_dedup_ignores_unrelated_same_size_blobs(
    tmp_path,
):
    """Repeated checkpoint checks on a persistent dir must match by SHA-256, not just byte size."""
    import importlib.util

    harness_path = (
        Path(__file__).resolve().parents[2] / "benchmarks/real_training/harness.py"
    )
    data_dir = (tmp_path / "persistent-real-env").resolve()
    # Pre-populate an unrelated 1 MB blob in artifacts/ to simulate prior runs.
    unrelated = data_dir / "artifacts" / "unrelated-other-run.bin"
    unrelated.parent.mkdir(parents=True, exist_ok=True)
    unrelated.write_bytes(b"\xab" * (1024 * 1024))

    proc = subprocess.run(
        [
            sys.executable,
            str(harness_path),
            "--mode",
            "checkpoints",
            "--checkpoint-mb",
            "1",
            "--data-dir",
            str(data_dir),
        ],
        env=_clean_env(str(data_dir)),
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert proc.returncode == 0, f"stderr:\n{proc.stderr}\nstdout:\n{proc.stdout}"
    assert '"passed": true' in proc.stdout

    # Also verify dev.py clamps VISML_PERF_PORT when VISML_E2E_PORT > 65525.
    dev_path = Path(__file__).resolve().parents[2] / "scripts/dev.py"
    dev_spec = importlib.util.spec_from_file_location("dev_port_test", dev_path)
    assert dev_spec is not None and dev_spec.loader is not None
    dev_mod = importlib.util.module_from_spec(dev_spec)
    dev_spec.loader.exec_module(dev_mod)
    assert dev_mod.perf_port_from_e2e(17869) == 17879
    assert dev_mod.perf_port_from_e2e(65530) == 65520
    assert 1 <= dev_mod.perf_port_from_e2e(65535) <= 65535
