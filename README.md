# Vis-ML

Local-first ML experiment tracking, multimodal rollout inspection, and Markdown research workspace—designed for solo ML researchers working alongside coding agents.

- **Local-first recording (`trackio/` fork + `visml/`)**: Log scalars, configs, summaries, tables, media, and multimodal rollout episodes directly to local SQLite (`~/.vis-ml/`) with zero cloud lock-in and W&B-compatible basics (`import trackio as wandb`). Training continues even when the UI server is offline.
- **Research Notebook UI (`web/`)**: Fast Vite + React + ECharts workspace featuring **Overview**, **Ideas & Notes** (multi-board Thought Blocks + Git-backed Markdown), **Workspace** (`Metrics`, `Rollouts [Traces & Samples]`, `Artifacts`), a 4-layer Working Set sidebar, and self-contained URL tabs.
- **External Coding Agent Native (`vis` CLI + Skill)**: Agents (Codex, Claude Code, Antigravity, etc.) query runs/metrics/rollouts/logs via `vis` (HTTP or `--offline`) using [`.agents/skills/visml/SKILL.md`](.agents/skills/visml/SKILL.md) and write conclusions directly into Git-backed Markdown notes and Idea cards.

## Quickstart

```sh
# 1. Install locked Python + web dependencies (Python 3.11+, uv, Node 22/24)
make install

# 2. Start isolated dev server & Notebook UI (separate terminals)
make dev         # backend on loopback, data isolated to .local/data
make dev-web     # Notebook UI proxying /api/vis/v1
```

For real experiments stored in `~/.vis-ml/`:

```sh
.venv/bin/vis serve     # http://127.0.0.1:7861
```

Log from any Python training script (server does not need to be running):

```python
import trackio as wandb
from visml import log_episode

with wandb.init(project="my-project", id="exp-001", config={"lr": 1e-4}) as run:
    wandb.define_metric("*", step_metric="step")
    for step in range(100):
        wandb.log({"loss": 1 / (step + 1), "step": step})
    log_episode(run=run, step=99, sample_id="q-1", reward=1.0, status="normal")
```

## Repository Map

```text
visml/          Domain services, /api/vis/v1 HTTP/WS, vis CLI, sidecar caches, Agent Skill copy
trackio/        Runtime upstream Trackio fork (SDK, SQLite fact tables, ASGI, thin _spi.py)
web/            Notebook Workspace SPA (React + TypeScript + Tailwind v4 + ECharts)
.agents/        Vis-ML Agent Skill (.agents/skills/visml/SKILL.md)
scripts/        Fixed dev, worktree, Git hook, version, and doc-link tooling
tests/          Offline Python regressions (visml/, infra/, unit/)
benchmarks/     Opt-in k6 load suite and 4-workload profiler
docs/           ARCHITECTURE.md · USAGE.md · DEVELOPMENT.md
```

## Documentation

- [Architecture & Code Map](docs/ARCHITECTURE.md) — Layer map, key engineering invariants, Trackio fork boundary, and extension recipes
- [Usage & Operations Guide](docs/USAGE.md) — SDK recording, local multiprocess `shared` mode, multimodal rollouts, `vis` CLI, W&B import, backup/restore, and offline run moves
- [Development Guide](docs/DEVELOPMENT.md) — `Makefile` workflow, isolated task worktrees, CI gates, versioning, and benchmarks
- [Vis-ML Agent Skill](.agents/skills/visml/SKILL.md) — CLI reference for coding agents
- [Contributing](CONTRIBUTING.md) · [Agent Workflow Rules](AGENTS.md) · [Security](SECURITY.md)

## Security & License

- Binds to loopback (`127.0.0.1`) by default with strict `Host`/`Origin` allowlist checks (no local token). For remote training hosts, access through an SSH tunnel or an authenticated reverse proxy—see [SECURITY.md](SECURITY.md).
- Built on a fork of [Trackio](https://github.com/gradio-app/trackio) (`trackio@0.45.1`), preserving the `trackio` Python package name and original [MIT License](LICENSE).
