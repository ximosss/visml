<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/logo.svg" />
    <img src="assets/logo.svg" width="84" height="84" alt="Vis-ML logo" />
  </picture>

  <h1>Vis-ML</h1>

  <p><strong>Agents execute. Humans understand and decide. Vis-ML provides everything you need to understand.</strong></p>
  <p>Local-first experiment tracking, rollout inspection, and Git-backed Markdown research notes for solo ML researchers.</p>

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
    <a href="#features">Features</a> &nbsp;&middot;&nbsp;
    <a href="#log-from-python">Python SDK</a> &nbsp;&middot;&nbsp;
    <a href="#work-with-coding-agents">Agent CLI</a> &nbsp;&middot;&nbsp;
    <a href="#repository-layout">Layout</a> &nbsp;&middot;&nbsp;
    <a href="#documentation">Docs</a>
  </p>
</div>

---

<p align="center">
  <img src="assets/demo.gif" width="100%" alt="Vis-ML real-data walkthrough: Overview, grouped RL Metrics with synchronized crosshair hover, Rollouts trace inspector across 228k SQL episodes, multi-project switching, Ideas board & paper evolution lineage, and Git-backed split Markdown notes" />
</p>
<p align="center">
  <sub>Real-data walkthrough: Overview &rarr; Metrics (grouped RL curves &amp; synced crosshair) &rarr; Rollouts (228k SQL traces &amp; reward breakdown) &rarr; Project switch &rarr; Ideas (Board, paper evolution Lineage &amp; card details) &rarr; Git-backed split Markdown notes.</sub>
</p>

Vis-ML is a self-contained, local-first alternative to cloud experiment trackers:

- **Zero-infrastructure local storage.** Training scripts write scalars, configs, summaries, tables, media, and rollout episodes straight to local SQLite under `~/.vis-ml/` — no cloud account, and no background server required while training.
- **Familiar Python logging.** Built on a fork of [Trackio](https://github.com/gradio-app/trackio) (`trackio@0.45.1`), preserving `import trackio as wandb` essentials alongside local multiprocess `shared` runs and crash-durable `EpisodeWriter` logging.
- **Built for deep inspection.** Editorial notebook UI featuring grouped metric curves, exact run-to-run diffs, seed-aggregate uncertainty bands, collapsible RL/LLM rollout traces with token-level numeric heatmaps, and multimodal sample tables.
- **Agent-native by default.** Coding agents query experiments, diffs, and traces via the `vis` CLI (live HTTP or `--offline`) using [`.agents/skills/visml/SKILL.md`](.agents/skills/visml/SKILL.md), and write findings directly into plain Markdown notes and Idea cards tracked by local Git.

## Quick start

Requires Python **3.11+**, [uv](https://docs.astral.sh/uv/), and **Node 22** (or 24).

```bash
# 1. Clone and install locked Python + web dependencies
git clone https://github.com/ximosss/visml.git && cd visml
make install

# 2. Build the web UI once and start the local server (reads ~/.vis-ml/)
make build-web
.venv/bin/vis doctor
.venv/bin/vis serve     # http://127.0.0.1:7861
```

For hot-reloading UI development against an isolated `.local/data` directory, run `make dev` and `make dev-web` in separate terminals.

> On remote training machines, forward the loopback port over SSH (`ssh -L 7861:127.0.0.1:7861 ...`). See [SECURITY.md](SECURITY.md).

## Features

| Area | What you get |
|---|---|
| **Overview** | Project brief, primary metric and target, baseline run, and Run Group entrypoints |
| **Metrics** | Auto-sectioned interactive curves, 4-layer Run Explorer, custom panel editor, exact-x run diffs, range-aligned multi-seed aggregation bands, and cross-project `vis://` deep links |
| **Rollouts** | Unified `Traces` (verbatim message/tool viewer + token stream heatmaps) and `Samples` (indexed multimodal tables with side-by-side row comparison and streaming media) |
| **Artifacts** | Local model and dataset versions, aliases, sizes, and run input/output lineage |
| **Ideas & Notes** | Multi-board Idea cards (`Board` / `List` / `Lineage`) with a **Needs review** human decision loop, clickable `vis://` evidence pills, and a split Markdown reader/editor with local image assets |
| **CLI & Ops** | `vis` CLI (HTTP + `--offline`), read-only W&B import, offline whole-root backup/restore, portable single-project bundles, offline garbage collection (`vis gc`), and recoverable cross-project run moves |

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

Multiprocess local recording (`settings=wandb.Settings(mode="shared", ...)`) and console capture (`vis run --project ... -- python train.py`) are covered in [docs/USAGE.md](docs/USAGE.md).

## Work with coding agents

Point your coding agent at [`.agents/skills/visml/SKILL.md`](.agents/skills/visml/SKILL.md) (also bundled at `visml/skill/SKILL.md`), or invoke `vis` directly — add `--offline` when no server is running:

```bash
# Inspect experiments, compare runs, and search rollouts
vis overview grpo-math-7b
vis runs grpo-math-7b --sort-by summary.eval/math500 --limit 10
vis compare grpo-math-7b sft-baseline grpo-kl001-s1 --keys eval/math500,train/loss --include-code
vis episode list grpo-math-7b --search-content --search "roots-of-unity"

# Write research notes and manage Idea cards (auto-committed to local Git)
vis note write --path projects/grpo-math-7b/notes/kl-findings.md --file findings.md
vis idea list grpo-math-7b
```

## Repository layout

```text
visml/          Domain services, HTTP/WS server, vis CLI, sidecar caches, bundled Skill
trackio/        Trackio fork (Python SDK, SQLite fact tables, ASGI base, thin _spi.py hooks)
web/            Notebook Workspace SPA (Vite + React + TypeScript + Tailwind v4 + ECharts)
.agents/        Agent Skill definition (.agents/skills/visml/SKILL.md)
assets/         README demo GIF and adaptive SVG logos
scripts/        Development, worktree, Git hook, version, and doc-link tooling
tests/          Offline regression suites (visml/, infra/, unit/)
benchmarks/     Opt-in latency, memory, and k6 concurrency benchmarks
docs/           ARCHITECTURE.md · USAGE.md · DEVELOPMENT.md
```

## Documentation

- [docs/USAGE.md](docs/USAGE.md) — Server setup, Python SDK logging, rollout episodes, `vis` CLI, Notebook UI, W&B import, backups, GC, and run moves
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — System architecture, end-to-end data flow, code map, core invariants, and extension recipes
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) — `Makefile` entrypoints, worktree workflow, CI gates, packaging, and benchmarks
- [`.agents/skills/visml/SKILL.md`](.agents/skills/visml/SKILL.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [AGENTS.md](AGENTS.md) · [SECURITY.md](SECURITY.md)

## License & Acknowledgments

Built on a fork of [Trackio](https://github.com/gradio-app/trackio) (`trackio@0.45.1`), preserving the `trackio` package name and [MIT License](LICENSE).
