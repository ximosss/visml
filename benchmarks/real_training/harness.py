#!/usr/bin/env python3
"""Opt-in real training environment harness for Vis-ML.

Validates Vis-ML against real training conditions on a workstation or GPU cluster:
  - Real PyTorch DDP (`DistributedDataParallel`) and FSDP (`FullyShardedDataParallel`)
    multi-process training loops (uses NCCL on multi-GPU CUDA, Gloo on CPU/macOS;
    falls back cleanly to multi-process Trackio `shared` trainer when PyTorch is absent).
  - Real hardware telemetry sampling (`auto_log_cpu=True`, `auto_log_gpu=True`) when
    `psutil` / `nvidia-ml-py` / Apple Silicon telemetry is available.
  - Multi-MB binary checkpoint shard artifacts + SHA-256 verification + CAS dedup.
  - Configurable `--data-dir` (e.g. pointing at an NFS/FUSE mount) with filesystem
    detection & SQLite WAL integrity validation (always refuses ~/.vis-ml).
  - Configurable `--soak-seconds` for extended stability runs.

Usage:
    make test-real-env
    .venv/bin/python benchmarks/real_training/harness.py --mode all --world-size 2 --steps 40
    .venv/bin/python benchmarks/real_training/harness.py --data-dir /mnt/nfs/visml-test --soak-seconds 60
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import importlib.util
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import textwrap
import time
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))


def _assert_safe_data_dir(path: Path) -> Path:
    resolved = path.expanduser().resolve()
    real_home = (Path.home() / ".vis-ml").resolve()
    if resolved == real_home or real_home in resolved.parents:
        raise ValueError(
            "Refusing to run real-training test harness inside ~/.vis-ml; pass an isolated --data-dir"
        )
    return resolved


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def detect_capabilities(data_dir: Path) -> dict[str, Any]:
    """Detect available ML/hardware libraries and target filesystem properties."""
    has_torch = importlib.util.find_spec("torch") is not None
    has_psutil = importlib.util.find_spec("psutil") is not None
    has_pynvml = importlib.util.find_spec("pynvml") is not None
    cuda_gpus = 0
    mps_available = False
    torch_version: str | None = None
    if has_torch:
        import torch  # type: ignore[import-not-found]

        torch_version = str(torch.__version__)
        cuda_gpus = int(torch.cuda.device_count()) if torch.cuda.is_available() else 0
        mps_available = bool(
            getattr(torch.backends, "mps", None) and torch.backends.mps.is_available()
        )

    from visml.storage import detect_filesystem

    fs_info = detect_filesystem(data_dir)
    return {
        "python": sys.version.split()[0],
        "platform": sys.platform,
        "torch": torch_version,
        "cuda_gpus": cuda_gpus,
        "mps_available": mps_available,
        "psutil": has_psutil,
        "pynvml": has_pynvml,
        "filesystem": fs_info,
    }


def _clean_env(data_dir: Path) -> dict[str, str]:
    env = {
        k: v
        for k, v in os.environ.items()
        if not k.startswith(("TRACKIO_", "WANDB_", "VISML_"))
    }
    env.update(
        TRACKIO_DIR=str(data_dir),
        TRACKIO_STORAGE_MODE="sqlite",
        HF_HUB_OFFLINE="1",
        NO_PROXY="*",
        no_proxy="*",
    )
    return env


def run_distributed_training(
    *,
    data_dir: Path,
    strategy: str,
    world_size: int,
    steps: int,
    soak_seconds: float,
    caps: dict[str, Any],
) -> dict[str, Any]:
    """Run real multi-process PyTorch DDP/FSDP (or Trackio shared fallback if torch absent)."""
    project = f"real-env-{strategy}"
    run_id = f"{strategy}-w{world_size}-{int(time.time())}"
    master_port = _free_port()
    use_torch = bool(caps["torch"])
    use_nccl = use_torch and int(caps["cuda_gpus"]) >= world_size

    scratch = Path(tempfile.mkdtemp(prefix=f"visml-real-{strategy}-"))
    try:
        worker_path = scratch / "worker.py"
        if use_torch:
            worker_path.write_text(
                textwrap.dedent(
                    """
                    import os, sys, time
                    import torch
                    import torch.distributed as dist
                    import torch.nn as nn
                    from torch.nn.parallel import DistributedDataParallel as DDP
                    import trackio

                    rank = int(sys.argv[1])
                    world_size = int(sys.argv[2])
                    strategy = sys.argv[3]
                    project = sys.argv[4]
                    run_id = sys.argv[5]
                    steps = int(sys.argv[6])
                    soak_s = float(sys.argv[7])
                    use_nccl = sys.argv[8] == "1"

                    backend = "nccl" if use_nccl else "gloo"
                    dist.init_process_group(backend=backend, rank=rank, world_size=world_size)
                    device = torch.device(f"cuda:{rank}" if use_nccl else "cpu")
                    if use_nccl:
                        torch.cuda.set_device(device)

                    torch.manual_seed(42 + rank)
                    base_model = nn.Sequential(
                        nn.Linear(64, 128), nn.GELU(), nn.Linear(128, 64), nn.GELU(), nn.Linear(64, 16)
                    ).to(device)
                    if strategy == "fsdp" and use_nccl:
                        from torch.distributed.fsdp import FullyShardedDataParallel as FSDP
                        model = FSDP(base_model)
                    else:
                        model = DDP(base_model, device_ids=[rank] if use_nccl else None)
                    opt = torch.optim.AdamW(model.parameters(), lr=1e-3)
                    loss_fn = nn.MSELoss()

                    is_primary = rank == 0
                    run = trackio.init(
                        project=project,
                        id=run_id,
                        name=run_id if is_primary else None,
                        resume="allow",
                        config={"strategy": strategy, "world_size": world_size, "backend": backend},
                        auto_log_cpu=is_primary,
                        cpu_log_interval=0.5,
                        auto_log_gpu=is_primary,
                        gpu_log_interval=0.5,
                        settings=trackio.Settings(
                            mode="shared",
                            x_primary=is_primary,
                            x_label=f"rank-{rank}",
                            disable_git=True,
                            init_timeout=60,
                        ),
                    )
                    if is_primary:
                        run.define_metric("*", step_metric="global_step")
                        run.define_metric("train/loss", summary="min")
                    dist.barrier()

                    t_start = time.monotonic()
                    step = 0
                    # Rank 0 owns loop continuation and broadcasts the decision so every rank
                    # executes the exact same number of collective backward() passes (no soak deadlock).
                    while True:
                        keep_going = (
                            step < steps
                            or (soak_s > 0 and (time.monotonic() - t_start) < soak_s)
                        ) if is_primary else False
                        flag = torch.tensor(
                            [1 if keep_going else 0], dtype=torch.int32, device=device
                        )
                        dist.broadcast(flag, src=0)
                        if int(flag.item()) == 0:
                            break
                        step += 1
                        x = torch.randn(32, 64, device=device)
                        y = torch.randn(32, 16, device=device)
                        opt.zero_grad()
                        out = model(x)
                        loss = loss_fn(out, y)
                        loss.backward()
                        opt.step()
                        payload = {
                            "global_step": step,
                            f"rank{rank}/loss": float(loss.detach().cpu().item()),
                        }
                        if is_primary:
                            payload["train/loss"] = float(loss.detach().cpu().item())
                        run.log(payload)
                        if soak_s > 0:
                            time.sleep(0.05)

                    dist.barrier()
                    run.finish()
                    dist.destroy_process_group()
                    """
                ),
                encoding="utf-8",
            )
        else:
            worker_path.write_text(
                textwrap.dedent(
                    """
                    import math, sys, time
                    from pathlib import Path
                    import numpy as np
                    import trackio

                    rank = int(sys.argv[1])
                    world_size = int(sys.argv[2])
                    strategy = sys.argv[3]
                    project = sys.argv[4]
                    run_id = sys.argv[5]
                    steps = int(sys.argv[6])
                    soak_s = float(sys.argv[7])
                    sync_dir = Path(sys.argv[9])

                    is_primary = rank == 0
                    run = trackio.init(
                        project=project,
                        id=run_id,
                        name=run_id if is_primary else None,
                        resume="allow",
                        config={"strategy": f"{strategy}-numpy-fallback", "world_size": world_size},
                        auto_log_cpu=is_primary,
                        cpu_log_interval=0.5,
                        auto_log_gpu=is_primary,
                        gpu_log_interval=0.5,
                        settings=trackio.Settings(
                            mode="shared",
                            x_primary=is_primary,
                            x_label=f"rank-{rank}",
                            disable_git=True,
                            init_timeout=60,
                        ),
                    )
                    if is_primary:
                        run.define_metric("*", step_metric="global_step")
                        run.define_metric("train/loss", summary="min")
                    (sync_dir / f"ready-{rank}").write_text("ok")
                    while len(list(sync_dir.glob("ready-*"))) < world_size:
                        time.sleep(0.02)

                    rng = np.random.default_rng(100 + rank)
                    w = rng.normal(size=(64, 16))
                    t_start = time.monotonic()
                    step = 0
                    while step < steps or (soak_s > 0 and (time.monotonic() - t_start) < soak_s):
                        step += 1
                        x = rng.normal(size=(32, 64))
                        loss = float(np.mean((x @ w) ** 2) * math.exp(-step / max(steps, 1)))
                        payload = {"global_step": step, f"rank{rank}/loss": round(loss, 5)}
                        if is_primary:
                            payload["train/loss"] = round(loss, 5)
                        run.log(payload)
                        if soak_s > 0:
                            time.sleep(0.05)

                    run.finish()
                    """
                ),
                encoding="utf-8",
            )

        env = _clean_env(data_dir)
        env["MASTER_ADDR"] = "127.0.0.1"
        env["MASTER_PORT"] = str(master_port)
        t0 = time.perf_counter()
        procs = [
            subprocess.Popen(
                [
                    sys.executable,
                    str(worker_path),
                    str(rank),
                    str(world_size),
                    strategy,
                    project,
                    run_id,
                    str(steps),
                    str(soak_seconds),
                    "1" if use_nccl else "0",
                    str(scratch),
                ],
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            for rank in range(world_size)
        ]
        try:
            for rank, proc in enumerate(procs):
                out, err = proc.communicate(timeout=max(120, int(soak_seconds) + 120))
                if proc.returncode != 0:
                    raise RuntimeError(
                        f"{strategy} rank {rank} failed ({proc.returncode}):\n{err}\n{out}"
                    )
        finally:
            for proc in procs:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=5)
                if proc.stdout:
                    proc.stdout.close()
                if proc.stderr:
                    proc.stderr.close()
        elapsed_s = round(time.perf_counter() - t0, 2)

        os.environ["TRACKIO_DIR"] = str(data_dir)
        from visml import storage, tracking

        q = tracking.metric_query(
            project, [run_id], ["train/loss"], x_axis="defined", raw=True
        )
        logged_points = len(q["series"][0]["points"]) if q["series"] else 0
        sys_logs = tracking.logs(project, run_id, after=0, limit=50)
        with contextlib.closing(sqlite3.connect(storage.project_path(project))) as conn:
            integrity = conn.execute("PRAGMA integrity_check").fetchone()[0]

        if use_nccl:
            engine = "pytorch-fsdp-nccl" if strategy == "fsdp" else "pytorch-ddp-nccl"
            actual_strategy = strategy
        elif use_torch:
            engine = (
                "pytorch-ddp-gloo-fallback"
                if strategy == "fsdp"
                else "pytorch-ddp-gloo"
            )
            actual_strategy = "ddp"
        else:
            engine = "numpy-shared-fallback"
            actual_strategy = "shared-multiprocess"

        return {
            "passed": logged_points >= steps and integrity == "ok",
            "requested_strategy": strategy,
            "actual_strategy": actual_strategy,
            "engine": engine,
            "world_size": world_size,
            "logged_points": logged_points,
            "system_telemetry_samples": len(sys_logs["items"]),
            "sqlite_integrity": integrity,
            "elapsed_s": elapsed_s,
        }
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


def run_large_checkpoint_check(data_dir: Path, checkpoint_mb: int) -> dict[str, Any]:
    """Stream multi-MB checkpoint shards and verify SHA-256 + CAS deduplication."""
    os.environ["TRACKIO_DIR"] = str(data_dir)
    os.environ["TRACKIO_STORAGE_MODE"] = "sqlite"
    import numpy as np

    import trackio

    project = "real-env-checkpoints"
    run_id = f"ckpt-{checkpoint_mb}mb-{int(time.time())}"
    size_bytes = checkpoint_mb * 1024 * 1024
    scratch = Path(tempfile.mkdtemp(prefix="visml-real-ckpt-"))
    try:
        t0 = time.perf_counter()
        payload = np.random.default_rng(7).bytes(size_bytes)
        expected_sha = hashlib.sha256(payload).hexdigest()
        shard_a = scratch / "weights-a.safetensors"
        shard_b = scratch / "weights-b.safetensors"
        shard_a.write_bytes(payload)
        shard_b.write_bytes(payload)

        with trackio.init(
            project=project,
            id=run_id,
            name=run_id,
            auto_log_cpu=False,
            auto_log_gpu=False,
            settings=trackio.Settings(disable_git=True),
        ) as run:
            a1 = trackio.Artifact(name="ckpt-shard", type="model")
            a1.add_file(str(shard_a))
            run.log_artifact(a1)
            a2 = trackio.Artifact(name="ckpt-shard-dup", type="model")
            a2.add_file(str(shard_b))
            run.log_artifact(a2)

        cas_root = data_dir / "artifacts"
        # Match blobs by exact SHA-256 digest (not just file size) so repeated runs against
        # a persistent --data-dir with unrelated same-size artifacts do not false-fail.
        matching = [
            p
            for p in cas_root.rglob("*")
            if p.is_file()
            and p.stat().st_size == size_bytes
            and hashlib.sha256(p.read_bytes()).hexdigest() == expected_sha
        ]
        sha_ok = len(matching) == 1
        return {
            "passed": sha_ok,
            "checkpoint_mb": checkpoint_mb,
            "dedup_blob_count": len(matching),
            "sha256_verified": sha_ok,
            "elapsed_s": round(time.perf_counter() - t0, 2),
        }
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--mode",
        choices=["all", "ddp", "fsdp", "checkpoints"],
        default="all",
    )
    parser.add_argument("--world-size", type=int, default=2)
    parser.add_argument("--steps", type=int, default=30)
    parser.add_argument("--soak-seconds", type=float, default=0.0)
    parser.add_argument("--checkpoint-mb", type=int, default=16)
    parser.add_argument(
        "--data-dir",
        type=Path,
        default=None,
        help="Optional target data directory (e.g. NFS/FUSE mount). Refuses ~/.vis-ml.",
    )
    parser.add_argument("--json-out", type=Path, default=None)
    args = parser.parse_args()

    cleanup_dir: Path | None = None
    if args.data_dir is None:
        data_dir = Path(
            tempfile.mkdtemp(
                prefix="visml-real-env-",
                dir=str(Path(tempfile.gettempdir()).resolve()),
            )
        ).resolve()
        cleanup_dir = data_dir
    else:
        data_dir = _assert_safe_data_dir(args.data_dir)
        data_dir.mkdir(parents=True, exist_ok=True)

    # Bind TRACKIO_DIR before importing any visml/trackio modules (trackio caches TRACKIO_DIR at import time).
    os.environ["TRACKIO_DIR"] = str(data_dir)
    os.environ["TRACKIO_STORAGE_MODE"] = "sqlite"
    os.environ["HF_HUB_OFFLINE"] = "1"

    try:
        caps = detect_capabilities(data_dir)
        results: dict[str, Any] = {}
        if args.mode in ("all", "ddp"):
            results["ddp"] = run_distributed_training(
                data_dir=data_dir,
                strategy="ddp",
                world_size=args.world_size,
                steps=args.steps,
                soak_seconds=args.soak_seconds,
                caps=caps,
            )
        if args.mode in ("all", "fsdp"):
            results["fsdp"] = run_distributed_training(
                data_dir=data_dir,
                strategy="fsdp",
                world_size=args.world_size,
                steps=args.steps,
                soak_seconds=args.soak_seconds,
                caps=caps,
            )
        if args.mode in ("all", "checkpoints"):
            results["checkpoints"] = run_large_checkpoint_check(
                data_dir=data_dir,
                checkpoint_mb=args.checkpoint_mb,
            )

        passed = all(bool(r.get("passed")) for r in results.values())
        report = {
            "capabilities": caps,
            "data_dir": str(data_dir),
            "results": results,
            "passed": passed,
        }
        if args.json_out is not None:
            args.json_out.parent.mkdir(parents=True, exist_ok=True)
            args.json_out.write_text(
                json.dumps(report, indent=2) + "\n", encoding="utf-8"
            )
        print(json.dumps(report, indent=2))
        return 0 if passed else 1
    finally:
        if cleanup_dir and cleanup_dir.exists():
            shutil.rmtree(cleanup_dir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
