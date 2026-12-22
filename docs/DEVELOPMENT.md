# Vis-ML Development Guide

Authoritative workflow rules live in [AGENTS.md](../AGENTS.md). Use the root `Makefile` for every install, dev, check, test, and build action—do not maintain parallel scripts.

## 1. Prerequisites & Setup

- **Python**: `>=3.11` supported; development & CI pin `.python-version` (`3.13`).
- **uv**: installed on `PATH` (or `~/.local/bin/uv`).
- **Node.js**: `.node-version` (`22.23.5` in CI; supports Node `>=22.13 <23` or `24.x`) and `npm`.
- **Git** and **GNU make**.

```sh
# Always develop in an isolated task worktree; keep main clean in the primary checkout
make worktree-new BRANCH=feat/my-change
cd <printed worktree path>
make install          # frozen Python (.venv) + npm ci (web/node_modules) + repo Git hooks
make worktree-check
```

Each worktree owns its own `.venv` and `web/node_modules` (symlinked or cross-checkout editable installs are rejected).

- Adding Python dependencies: `uv add <pkg> --exclude-newer=<YYYY-MM-DD at least 7 days ago>` (default sync is always `--frozen`, skipping upstream `trackio/frontend` npm build via `SKIP_FRONTEND_BUILD=1`).
- Adding frontend dependencies: `cd web && npm add --before=<YYYY-MM-DD at least 7 days ago> <pkg>` (CI installs via `npm ci`).

---

## 2. Fixed Make Targets

| Command | Purpose |
|---|---|
| `make install` | Frozen backend (`vis-test`, `spaces` extras) + `web` `npm ci` + repo-local Git hooks |
| `make dev` | Start backend isolated to `.local/data` on a worktree-derived loopback port (`PORT` / `DATA_DIR` optional) |
| `make dev-web` | Start Vite Notebook UI proxying the same worktree's backend (`VISML_API_TARGET` overrides backend URL) |
| `make check` | `check-backend` (`uv lock --check`, Ruff format/lint, mypy, version/lock parity, local doc links) + `check-web` (ESLint 0 warnings, TypeScript browser & Node configs) |
| `make check-docs` | Offline local Markdown link target check for owned docs |
| `make test` | Full offline Python regression suite (`tests/unit`, `tests/visml`, `tests/infra`) |
| `make test-backend` | Fast Vis-ML + infra Python tests (`tests/visml`, `tests/infra`) |
| `make test-web` | Node test runner over compiled `web/src` TypeScript pure functions & architecture layer checks |
| `make build-web` | TypeScript check + Vite production build |
| `make ci` | Exact local mirror of `.github/workflows/visml-ci.yml` (`check-backend`, `test`, `check-web`, `test-web`, `build-web`) |
| `make format` | Format owned Python paths with Ruff (never stages files) |
| `make clean` | Remove regenerable `.venv`, `web/node_modules`, `web/dist`, and caches (preserves `.local/`) |

---

## 3. Worktree Integration & Git Hooks

```sh
make ci
git add <files>
git commit -m "feat: focused change"
make worktree-finish BRANCH=feat/my-change   # clean fast-forward into main (never pushes)
```

Before removing a completed worktree, run `make clean` inside the worktree, then from the primary checkout run `make worktree-remove BRANCH=feat/my-change`.

`make hooks` sets repository-local `core.hooksPath=.githooks`:
- **pre-commit**: verifies task worktree, whitespace, secret/local-state deny-list on staged blobs, and runs scoped backend/frontend/doc checks.
- **pre-push**: verifies clean `HEAD` and runs full `make ci` before pushing.

---

## 4. Schema Baseline, Versioning & Packaging

### Schema Baseline Policy

The first stable release defines a single clean `v1` baseline in `visml/storage.py::SCHEMA` validated by SHA-256 checksum in `vis_migrations`. Pre-release development databases (old v1–v7 schemas) are intentionally not migrated or supported—tests and users start from clean `v1` (or onboard raw upstream Trackio DBs). From this baseline forward:
- Never edit the applied `v1` baseline DDL; append new migration versions (`v2`, `v3`, ...) for future schema changes.
- Register every table with a `run_id` column in `visml/projections.py::RUN_TABLE_SPECS`.

### Versioning & Packaging

The single version source is `trackio/package.json` (`UPSTREAM+visml.MAJOR.MINOR.PATCH`). Hatch, SDK metadata, and `uv.lock` are validated together by `make check-backend`.

```sh
make version                        # show current version
make version-bump PART=patch        # patch | minor | major (updates package.json + uv.lock only)
make install-backend                # refresh local editable metadata
make ci
```

Packaging behavior (`hatch_build.py`):
- Editable installs (`make install`) do **not** copy a static `visml/_web_dist` snapshot into `.venv`; `vis serve` serves `web/dist` live from the checkout.
- Standard wheels and sdists bundle built `web/dist` into `visml/_web_dist` (installing frontend dev dependencies via `npm ci --include=dev` even under `NODE_ENV=production`). Building a wheel from an sdist that already contains `visml/_web_dist` works offline without Node/npm.
- To build a local wheel reusing an existing `web/dist` without running npm:

```sh
make build-web
SKIP_FRONTEND_BUILD=1 uv build --wheel
```

No automated publishing or tagging is configured; releases are always explicit and manual.

---

## 5. Performance Benchmarks (Opt-In)

Benchmarks are isolated from real data (`~/.vis-ml/` is rejected) and excluded from default `make ci`:

```sh
# Python latency suite (pytest-benchmark -> .local/benchmarks/)
make benchmark
make benchmark BENCH_COMPARE=0001 BENCH_FAIL=median:20%
make benchmark BENCH_FILTER=wide

# Heap peak-memory bounds (pytest-memray, Linux/macOS)
make benchmark-memory

# Live HTTP + WebSocket concurrency load test (requires Grafana k6)
make benchmark-load

# 4-workload profiling suite (visual_ssl, world_model, rl_rollout, live_mixed)
.venv/bin/python benchmarks/workloads.py --profile all --scale quick
```
