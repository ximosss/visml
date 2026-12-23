"""Isolated full-stack Vis-ML server with rich deterministic seed data for Playwright E2E tests."""

from __future__ import annotations

import argparse
import atexit
import hashlib
import io
import json
import os
import shutil
import signal
import sys
import tempfile
import time
from pathlib import Path

from PIL import Image


def _make_png(width: int, height: int, rgb: tuple[int, int, int]) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (width, height), rgb).save(buf, format="PNG")
    return buf.getvalue()


def seed_e2e_workspace(data_dir: Path) -> None:
    """Populate an isolated Vis-ML data dir covering every core feature and recent change."""
    for key in (
        "TRACKIO_MODE",
        "WANDB_MODE",
        "TRACKIO_SERVER_URL",
        "TRACKIO_SPACE_ID",
    ):
        os.environ.pop(key, None)
    os.environ["TRACKIO_DIR"] = str(data_dir)
    os.environ["TRACKIO_STORAGE_MODE"] = "sqlite"
    os.environ["HF_HUB_OFFLINE"] = "1"

    import trackio
    from trackio.sqlite_storage import SQLiteStorage
    from visml import (
        episodes,
        ideas,
        notes,
        resources,
        series_cache,
        storage,
        tables,
        tracking,
    )

    # --- Project 1: demo-rl ---
    project = "demo-rl"
    tracking.create_project(
        project,
        name="Demo RL Benchmark",
        brief="End-to-end RL post-training benchmark with math, rollouts, tables, artifacts, and notes.",
        primary_metric="eval/reward",
        target=0.9,
    )

    run_specs = [
        ("baseline-s1", 1, 3e-4, "grpo", 0.0),
        ("baseline-s2", 2, 3e-4, "grpo", 0.02),
        ("improved-s1", 3, 1e-4, "ppo-kl", 0.14),
        ("improved-s2", 4, 1e-4, "ppo-kl", 0.16),
        ("improved-s3", 5, 1e-4, "ppo-kl", 0.18),
    ]
    steps = list(range(1, 26))
    for rid, seed, lr, method, bonus in run_specs:
        rows = [
            {
                "_step": s,
                "train/loss": round(max(0.05, 2.2 - 0.065 * s - bonus), 4),
                "eval/reward": round(min(0.98, 0.25 + 0.024 * s + bonus), 4),
                "eval/accuracy": round(min(0.99, 0.30 + 0.022 * s + bonus), 4),
                "system/gpu_util": round(72.0 + ((s + seed) % 15), 2),
            }
            for s in steps
        ]
        SQLiteStorage.bulk_log(
            project,
            rid,
            rows,
            steps=steps,
            config={
                "seed": seed,
                "lr": lr,
                "method": method,
                "model": "qwen2.5-7b",
                "batch_size": 64 if method == "grpo" else 128,
            },
            run_id=rid,
        )

    # Declare explicit metric definitions on seeded runs so replicate seed aggregation
    # computes real mean/std bands instead of skipping metrics as undefined.
    seeded_metric_defs = json.dumps(
        {
            "*": {"step_metric": "_step", "summary": "last"},
            "eval/reward": {"step_metric": "_step", "summary": "max"},
            "eval/accuracy": {"step_metric": "_step", "summary": "max"},
            "train/loss": {"step_metric": "_step", "summary": "min"},
            "system/gpu_util": {"step_metric": "_step", "summary": "mean"},
        },
        sort_keys=True,
    )
    now = time.time()
    with storage.db(project) as conn:
        for rid, *_ in run_specs:
            conn.execute(
                "INSERT INTO vis_run_state(run_id, status, metric_defs, started_at, finished_at) "
                "VALUES(?, 'finished', ?, ?, ?) "
                "ON CONFLICT(run_id) DO UPDATE SET metric_defs=excluded.metric_defs",
                (rid, seeded_metric_defs, now - 60.0, now),
            )

    tracking.update_project(project, {"baseline_run": "baseline-s1"})

    # Seed a true replicate group (identical hyperparams, differing only by seed) for seed-band aggregation
    group = tracking.save_group(
        project,
        "ppo-seeds",
        replicate_key="seed",
        objective_metric="eval/reward",
        goal="max",
    )
    for rid in ("improved-s2", "improved-s3"):
        tracking.group_member(project, group["id"], rid)

    # Seed native Trackio Artifacts (dataset input + model output) + multimodal table + image media
    art_tmp = Path(
        tempfile.mkdtemp(
            prefix="visml-e2e-art-", dir=str(Path(tempfile.gettempdir()).resolve())
        )
    ).resolve()
    try:
        ds_file = art_tmp / "math-bench.jsonl"
        ds_file.write_text('{"q": "x^2-5x+6=0", "a": "2,3"}\n', encoding="utf-8")
        model_file = art_tmp / "policy-v2.safetensors"
        model_file.write_bytes(b"visml-e2e-model-weights-v2")

        with trackio.init(
            project=project,
            id="baseline-s1",
            name="baseline-s1",
            resume="allow",
            auto_log_cpu=False,
            auto_log_gpu=False,
            settings=trackio.Settings(disable_git=True),
        ) as base_run:
            ds_art = trackio.Artifact(name="math-bench", type="dataset")
            ds_art.add_file(str(ds_file))
            base_run.log_artifact(ds_art)

        sample_img = Image.new("RGB", (24, 24), (42, 130, 218))
        with trackio.init(
            project=project,
            id="improved-s1",
            name="improved-s1",
            resume="allow",
            auto_log_cpu=False,
            auto_log_gpu=False,
            settings=trackio.Settings(disable_git=True),
        ) as run:
            run.use_artifact("math-bench:latest")
            model_art = trackio.Artifact(name="policy-ckpt", type="model")
            model_art.add_file(str(model_file))
            run.log_artifact(model_art)
            run.log(
                {
                    "media/sample_plot": trackio.Image(
                        sample_img, caption="Step 25 reward map"
                    ),
                    "rollouts": trackio.Table(
                        columns=["sample_id", "prompt", "answer", "score", "status"],
                        data=[
                            [
                                "math-001",
                                "Solve x^2 - 5x + 6 = 0",
                                "x = 2 or x = 3",
                                0.95,
                                "pass",
                            ],
                            [
                                "math-002",
                                "Compute integral of sin(x) from 0 to pi",
                                "2",
                                1.0,
                                "pass",
                            ],
                            [
                                "math-003",
                                "Find determinant of [[1,2],[3,4]]",
                                "-2",
                                0.88,
                                "pass",
                            ],
                            [
                                "math-004",
                                "Prove sqrt(2) is irrational",
                                "Assume p/q in lowest terms...",
                                0.42,
                                "fail",
                            ],
                        ],
                    ),
                },
                step=26,
            )
    finally:
        shutil.rmtree(art_tmp, ignore_errors=True)

    # Seed RL rollout episodes / traces with tool events, reward components & token streams
    for idx in range(10):
        rid = "improved-s1" if idx % 2 == 0 else "baseline-s1"
        status = "error" if idx in (2, 7) else ("truncated" if idx == 5 else "normal")
        episodes.record_episode(
            project,
            rid,
            step=10 + idx,
            sample_id=f"gsm8k-{idx:03d}",
            split="eval" if idx % 2 == 0 else "train",
            reward=round(0.15 + 0.08 * idx, 3) if status == "normal" else 0.0,
            reward_components={
                "format": 0.2 if status != "error" else 0.0,
                "correctness": round(0.05 + 0.07 * idx, 3)
                if status == "normal"
                else 0.0,
            },
            scores={"pass@1": 1.0 if status == "normal" and idx >= 4 else 0.0},
            status=status,
            num_turns=2,
            num_tokens=6,
            messages=[
                {
                    "turn": 0,
                    "role": "user",
                    "content": f"Problem {idx}: Compute the sum of the first {idx + 5} integers.",
                },
                {
                    "turn": 1,
                    "role": "assistant",
                    "content": f"Using n(n+1)/2 for n={idx + 5}, the answer is {(idx + 5) * (idx + 6) // 2}.",
                },
            ],
            tool_events=[
                {
                    "turn": 1,
                    "type": "tool_call",
                    "call_id": f"call-{idx}",
                    "name": "python_eval",
                    "content": f"sum(range(1, {idx + 6}))",
                },
                {
                    "turn": 1,
                    "type": "tool_result",
                    "call_id": f"call-{idx}",
                    "name": "python_eval",
                    "content": str((idx + 5) * (idx + 6) // 2)
                    if status != "error"
                    else "ZeroDivisionError",
                },
            ],
            tokens=[
                "Using",
                " n",
                "(n+1)",
                "/2",
                " gives",
                f" {(idx + 5) * (idx + 6) // 2}",
            ],
            streams={
                "logprob": [-0.12, -0.08, -0.25, -0.05, -0.18, -0.04],
                "entropy": [0.31, 0.22, 0.64, 0.14, 0.42, 0.09],
            },
        )

    # Seed native captured console logs under <data_dir>/runs/<project>/<run_id>/
    logs_dir = data_dir / "runs" / project / "improved-s1"
    logs_dir.mkdir(parents=True, exist_ok=True)
    (logs_dir / "stdout.log").write_text(
        "[step 1] loss=2.10 reward=0.27\n[step 25] loss=0.45 reward=0.96\n",
        encoding="utf-8",
    )
    (logs_dir / "stderr.log").write_text(
        "[warn] warmup learning rate active\n",
        encoding="utf-8",
    )

    # Seed Artifacts (model + dataset with lineage) & Console stdout via import_resources
    manifest_dir = Path(
        tempfile.mkdtemp(
            prefix="visml-e2e-res-", dir=str(Path(tempfile.gettempdir()).resolve())
        )
    ).resolve()
    try:
        stdout_bytes = (
            b"[step 1] loss=2.10 reward=0.27\n[step 25] loss=0.45 reward=0.96\n"
        )
        stdout_file = manifest_dir / "stdout.txt"
        stdout_file.write_bytes(stdout_bytes)
        stdout_sha = hashlib.sha256(stdout_bytes).hexdigest()

        manifest = {
            "format": "visml.resources.v1",
            "id": "e2e-res-v1",
            "run_id": "improved-s1",
            "source": {
                "uri": "local://e2e/demo-rl/improved-s1",
                "method": "manual-local",
            },
            "resources": [
                {
                    "id": "stdout",
                    "type": "console.stdout",
                    "path": "stdout.txt",
                    "sha256": stdout_sha,
                    "size": len(stdout_bytes),
                    "step": None,
                    "key": None,
                },
                {
                    "id": "dataset-math",
                    "type": "artifact",
                    "step": None,
                    "key": None,
                    "source_uri": "local://datasets/math-bench:v1",
                    "local_ref": "data/math-bench.parquet",
                    "aliases": ["latest"],
                    "version": "v1",
                    "relationship": "input",
                },
                {
                    "id": "model-policy",
                    "type": "artifact",
                    "step": None,
                    "key": None,
                    "source_uri": "local://models/policy-ckpt:v2",
                    "local_ref": "checkpoints/policy-v2.safetensors",
                    "aliases": ["best", "latest"],
                    "version": "v2",
                    "relationship": "output",
                },
            ],
        }
        manifest_path = manifest_dir / "manifest.json"
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        resources.import_resources(project, "improved-s1", manifest_path)
    finally:
        shutil.rmtree(manifest_dir, ignore_errors=True)

    # Seed Markdown notes + KaTeX math + image assets (referenced & unused)
    png_ref = _make_png(16, 16, (37, 99, 235))
    png_unused = _make_png(12, 12, (234, 88, 12))
    saved_ref = notes.save_note_asset(
        png_ref, note_path=f"projects/{project}/notes/analysis.md"
    )
    notes.rename_note_asset(
        saved_ref["path"],
        f"projects/{project}/notes/assets/loss-plot.png",
        update_references=False,
    )
    saved_unused = notes.save_note_asset(
        png_unused, note_path=f"projects/{project}/notes/analysis.md"
    )
    notes.rename_note_asset(
        saved_unused["path"],
        f"projects/{project}/notes/assets/unused-fig.png",
        update_references=False,
    )

    analysis_md = "\n".join(
        [
            "---",
            f"project: {project}",
            "status: doing",
            "tags: rl, katex, assets",
            "---",
            "",
            "# Reward Collapse Analysis",
            "",
            "Inline math $Z^J_V$ and paren math \\(\\alpha + \\beta_i\\), while budget stays $100-$200.",
            "",
            "$$",
            "\\mathcal{L}_{\\text{PPO}}(\\theta) = \\mathbb{E}[\\min(r_t A_t, \\text{clip}(r_t, 1-\\epsilon, 1+\\epsilon) A_t)]",
            "$$",
            "",
            '![Loss curve (seed 42)](assets/loss-plot.png "PPO loss")',
            "",
            '<img src="assets/loss-plot.png" width="120" alt="HTML Loss Preview" />',
            "",
            "## Experiment Links",
            "",
            f"Compare [improved-s1](vis://{project}/run/improved-s1) against baseline.",
            "",
            "## Next Iterations",
            "",
            "Tune KL coefficient and verify seed stability across all runs.",
        ]
    )
    notes.write_note(f"projects/{project}/notes/analysis.md", analysis_md, force=True)

    # Seed Idea cards (root idea -> child doing -> done card)
    root_card = ideas.create_card(
        project,
        "KL Penalty Stabilization",
        hypothesis="Lower learning rate with KL regularization stabilizes post-training reward.",
        groups=[f"vis://{project}/group/{group['id']}"],
        runs=[f"vis://{project}/run/baseline-s1"],
        related_notes=[f"projects/{project}/notes/analysis.md"],
    )
    root_id = root_card["frontmatter"]["id"]
    child_card = ideas.create_card(
        project,
        "PPO-KL Batch 128 Ablation",
        hypothesis="Doubling batch size to 128 reduces variance across seeds.",
        parent=root_id,
        runs=[f"vis://{project}/run/improved-s1"],
        related_notes=[f"projects/{project}/notes/analysis.md"],
    )
    ideas.update_card(
        child_card["path"],
        {"status": "doing"},
        body="## Notes\n\nTracking `eval/reward` across seeds 1 and 2.\n",
        force=True,
    )
    done_card = ideas.create_card(
        project,
        "Baseline Calibration",
        hypothesis="Establish reproducible GRPO baseline across 2 seeds.",
        runs=[f"vis://{project}/run/baseline-s1", f"vis://{project}/run/baseline-s2"],
    )
    ideas.update_card(
        done_card["path"],
        {
            "status": "done",
            "conclusion": "Baseline converged cleanly to 0.85 reward.",
        },
        force=True,
    )

    # --- Project 2: vision-ssl (for cross-project & global notes testing) ---
    other_project = "vision-ssl"
    tracking.create_project(
        other_project,
        name="Vision SSL",
        brief="Self-supervised ViT pretraining notes for cross-project testing.",
    )
    SQLiteStorage.bulk_log(
        other_project,
        "ssl-base",
        [{"train/loss": round(1.5 - 0.1 * s, 3)} for s in range(1, 6)],
        steps=list(range(1, 6)),
        config={"arch": "vit-b"},
        run_id="ssl-base",
    )
    notes.write_note(
        f"projects/{other_project}/notes/vit-notes.md",
        "---\nproject: vision-ssl\n---\n\n# ViT Pretraining Notes\n\nCosine schedule with warmup.\n",
        force=True,
    )

    # Warm caches so first E2E page load is instant
    tracking.catalog(project)
    tables.query_tables(project, keys=["rollouts"], limit=10, offset=0)
    series_cache.flush()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=17869)
    parser.add_argument(
        "--data-dir",
        type=Path,
        default=None,
        help="Optional persistent data dir (if omitted, uses a temp dir removed on exit)",
    )
    parser.add_argument(
        "--reseed",
        action="store_true",
        help="Wipe and re-seed an existing persistent --data-dir",
    )
    args = parser.parse_args()

    cleanup_dir: Path | None = None
    if args.data_dir is None:
        data_dir = Path(
            tempfile.mkdtemp(
                prefix="visml-e2e-", dir=str(Path(tempfile.gettempdir()).resolve())
            )
        ).resolve()
        cleanup_dir = data_dir
    else:
        data_dir = args.data_dir.expanduser().resolve()
        default_real = (Path.home() / ".vis-ml").resolve()
        if data_dir == default_real or default_real in data_dir.parents:
            raise ValueError(
                "Refusing to seed ~/.vis-ml (or a subdirectory inside it) for E2E tests"
            )
        if args.reseed and data_dir.exists():
            shutil.rmtree(data_dir)
        data_dir.mkdir(parents=True, exist_ok=True)

    def _cleanup() -> None:
        if cleanup_dir and cleanup_dir.exists():
            shutil.rmtree(cleanup_dir, ignore_errors=True)

    atexit.register(_cleanup)
    signal.signal(signal.SIGTERM, lambda *_a: sys.exit(0))
    signal.signal(signal.SIGINT, lambda *_a: sys.exit(0))

    sentinel = data_dir / ".visml-e2e-seeded"
    if not sentinel.is_file():
        seed_e2e_workspace(data_dir)
        sentinel.write_text("v1\n", encoding="utf-8")
    else:
        os.environ["TRACKIO_DIR"] = str(data_dir)
        os.environ["TRACKIO_STORAGE_MODE"] = "sqlite"
        os.environ["HF_HUB_OFFLINE"] = "1"

    import uvicorn

    from visml.app import create_app

    allowed_hosts = list(dict.fromkeys(["127.0.0.1", "localhost", "::1", args.host]))
    app = create_app(lock=False, allowed_hosts=allowed_hosts)
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
