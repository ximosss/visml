<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/logo.svg" />
    <img src="assets/logo.svg" width="84" height="84" alt="Vis-ML logo" />
  </picture>

  <h1>Vis-ML</h1>

  <p><strong>Humans understand and decide. Agents execute. Vis-ML provides everything you need to understand.</strong></p>
  <p>Local-first experiment tracking, rollout inspection, and Markdown research notes — built on Trackio for solo ML researchers.</p>

  <p>
    <a href="https://github.com/ximosss/visml/actions/workflows/visml-ci.yml"><img src="https://github.com/ximosss/visml/actions/workflows/visml-ci.yml/badge.svg" alt="VisML CI" /></a>
    <img src="https://img.shields.io/badge/python-3.11%2B-3776AB?style=flat-square" alt="Python 3.11+" />
    <img src="https://img.shields.io/badge/trackio-0.45.1-248F7D?style=flat-square" alt="Trackio 0.45.1 fork" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-52525B?style=flat-square" alt="License: MIT" /></a>
  </p>

  <p>
    <strong>English</strong> &nbsp;&middot;&nbsp; <a href="README.zh-CN.md">简体中文</a>
  </p>

  <p>
    <a href="#quick-start">Quick start</a> &nbsp;&middot;&nbsp;
    <a href="#what-it-includes">What it includes</a> &nbsp;&middot;&nbsp;
    <a href="#log-from-python">Python SDK</a> &nbsp;&middot;&nbsp;
    <a href="#work-with-coding-agents">Agent CLI</a> &nbsp;&middot;&nbsp;
    <a href="#layout">Layout</a> &nbsp;&middot;&nbsp;
    <a href="#documentation">Docs</a>
  </p>
</div>

---

<p align="center">
  <img src="assets/demo.gif" width="100%" alt="Vis-ML walkthrough: Overview, Metrics curves with crosshair hover, Rollouts trace viewer with token-level advantage heatmap, and Ideas board with Git-backed Markdown notes" />
</p>
<p align="center">
  <sub>Overview &rarr; Metrics (grouped runs &amp; interactive hover) &rarr; Rollouts (trace viewer &amp; token heatmap) &rarr; Ideas board &amp; Git-backed Markdown notes.</sub>
</p>

Vis-ML is a small, self-contained alternative to cloud experiment trackers for personal research workflows:

- **Local-first SQLite storage.** Training scripts write scalars, configs, summaries, tables, media, and rollout episodes straight to `~/.vis-ml/` — no cloud account, and no running server required during training.
- **Familiar Python logging.** Built on a fork of [Trackio](https://github.com/gradio-app/trackio) (`trackio@0.45.1`), preserving `import trackio as wandb` basics alongside local multiprocess `shared` mode and crash-durable `EpisodeWriter` spooling.
- **Built for inspection, not dashboards.** Warm-paper / quiet-ink notebook UI with grouped curves, interactive run comparison, collapsible RL/LLM rollout traces with token-level numeric heatmaps, and multimodal sample tables.
- **Agent-native by default.** Coding agents (Codex, Claude Code, Antigravity, etc.) query metrics, traces, and diffs through the `vis` CLI (live HTTP or `--offline`) using [`.agents/skills/visml/SKILL.md`](.agents/skills/visml/SKILL.md) and write conclusions directly into Git-backed Markdown notes and Idea cards.

## Quick start

Requires Python **3.11+**, [uv](https://docs.astral.sh/uv/), and **Node 22** (or 24).

```bash
# 1. Clone and install locked Python + web dependencies
git clone https://github.com/ximosss/visml.git && cd visml
make install

# 2. Run in isolated dev mode (two terminals; data stays in .local/data)
make dev         # backend on 127.0.0.1
make dev-web     # Notebook UI proxying /api/vis/v1
```

To serve real experiments from `~/.vis-ml/` (override via `TRACKIO_DIR` or `--data-dir`), build the SPA once and run `vis serve` directly (single process, built-in UI at `http://127.0.0.1:7861`):

```bash
make build-web
.venv/bin/vis doctor
.venv/bin/vis serve     # http://127.0.0.1:7861
```

> **Schema baseline**: This release uses a clean **v1** SQLite schema baseline with strict checksum verification (new projects and raw upstream Trackio DBs work out of the box; pre-release development v1–v7 DBs are not supported). For remote training machines, forward the loopback port over SSH (`ssh -L 7861:127.0.0.1:7861 ...`). See [SECURITY.md](SECURITY.md).

## What it includes

| Area | Highlights | Backing layer |
|---|---|---|
| **Overview** | Project brief, primary metric & target, baseline run, and Run Group entrypoints | `<project>.db` (`vis_project_info`, `vis_groups`) |
| **Metrics** | Auto-sectioned ECharts curves, 16-color matte palette, 4-layer Run Explorer, custom Panel Editor, exact-x diff, range-aligned seed aggregation (`peak_std`), and cross-project `vis://` jumps | Write-time columnar chunks + disposable `.visml-cache/` sidecars |
| **Rollouts** | Unified `Traces` (verbatim message/tool viewer + token stream heatmaps) and `Samples` (indexed multimodal tables, side-by-side row compare) | `vis_episodes` + >64 KiB CAS `.visml-blobs/`, hot/cold `samples-v2`, FTS5 & range-streamed media |
| **Artifacts** | Local model/dataset versions, aliases, sizes, and run input/output lineage | Trackio registry + `vis_resources` |
| **Ideas & Notes** | Multi-board Idea cards (`Board` / `List` / `Lineage`) with **Needs review** human decision loop, `vis://` evidence pills, and split Markdown reader/editor | Plain Markdown files under `<data_dir>/notes/` with stat cache, CAS saves & auto-Git commits |
| **CLI & Ops** | `vis` CLI (HTTP + `--offline`), built-in SPA hosting, read-only W&B export/import, offline backups, portable project bundles, `vis gc`, network-FS guard, and crash-recoverable run moves | `visml/cli.py`, `visml/imports.py`, `visml/backup.py`, `visml/gc.py`, `visml/run_moves.py` |

## Log from Python

Training writes directly to local SQLite — `vis serve` does not need to be running:

```python
import trackio as wandb
from visml import EpisodeWriter

with wandb.init(
    project="grpo-math-7b",
    id="grpo-kl001-s1",
    config={"lr": 1e-6, "kl_coef": 0.01, "seed": 42},
) as run:
    wandb.define_metric("*", step_metric="step")
    wandb.define_metric("eval/math500", step_metric="step", summary="max")

    with EpisodeWriter(run=run, max_pending=4) as writer:
        for step in range(200):
            wandb.log({"step": step, "train/loss": 1 / (step + 1), "eval/math500": 0.78})
            if step % 20 == 0:
                writer.submit([{
                    "step": step,
                    "sample_id": "aime24-p07",
                    "reward": 1.0,
                    "status": "normal",
                    "messages": [
                        {"turn": 0, "role": "user", "content": "Find subsets of {1..12} with sum divisible by 3."},
                        {"turn": 1, "role": "assistant", "content": "By roots-of-unity filter: \\boxed{1376}."},
                    ],
                    "tokens": ["By", " roots-of-unity", " filter:", " \\boxed{1376}"],
                    "streams": {"advantage": [0.22, 0.68, 0.31, 0.89]},
                }])
        writer.flush()
```

Multiprocess local recording (`settings=wandb.Settings(mode="shared", ...)`) and console capture (`vis run --project ... -- python train.py`) are documented in [docs/USAGE.md](docs/USAGE.md).

## Work with coding agents

Point your coding agent at [`.agents/skills/visml/SKILL.md`](.agents/skills/visml/SKILL.md) (also bundled at `visml/skill/SKILL.md`), or call `vis` directly — add `--offline` when no server is running:

```bash
# Inspect experiments, compare runs, and search rollouts
vis overview grpo-math-7b
vis runs grpo-math-7b --sort-by summary.eval/math500 --limit 10
vis compare grpo-math-7b sft-baseline grpo-kl001-s1 --keys eval/math500,train/loss --include-code
vis episode list grpo-math-7b --search-content --search "roots-of-unity"

# Write research notes and update Idea cards (auto-committed to local Git)
vis note write --path projects/grpo-math-7b/notes/kl-findings.md --file findings.md
vis idea list grpo-math-7b
```

## Layout

```text
visml/          Domain services, /api/vis/v1 HTTP/WS, vis CLI, sidecar caches, Skill copy
trackio/        Runtime Trackio fork (SDK, SQLite fact tables, ASGI, thin _spi.py hooks)
web/            Notebook Workspace SPA (Vite + React + TypeScript + Tailwind v4 + ECharts)
.agents/        Vis-ML Agent Skill (.agents/skills/visml/SKILL.md)
assets/         README showcase media (demo GIF and light/dark SVG logo)
scripts/        Makefile dev, worktree, Git hook, version, and doc-link tooling
tests/          Offline regression suites (visml/, infra/, unit/)
benchmarks/     Opt-in k6 concurrency load suite and 4-workload profiler
docs/           ARCHITECTURE.md · USAGE.md · DEVELOPMENT.md
```

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Code map, strict backend/frontend layer boundaries, clean v1 storage invariants, and extension recipes
- [docs/USAGE.md](docs/USAGE.md) — SDK recording, `shared` mode, multimodal rollouts, `vis` CLI, W&B import, backups, `vis gc`, and offline run moves
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) — `Makefile` entrypoints, isolated worktree workflow, CI gates, packaging, and benchmarks
- [`.agents/skills/visml/SKILL.md`](.agents/skills/visml/SKILL.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [AGENTS.md](AGENTS.md) · [SECURITY.md](SECURITY.md)

## License & Acknowledgments

Built on a fork of [Trackio](https://github.com/gradio-app/trackio) (`trackio@0.45.1`), preserving the `trackio` package name and [MIT License](LICENSE).
