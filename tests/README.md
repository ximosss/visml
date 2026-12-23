# Tests

Run tests from the repository root via `Makefile` (install dependencies first with `make install`; see [docs/DEVELOPMENT.md](../docs/DEVELOPMENT.md)):

- `make test` — full offline Python regression suite (`tests/unit`, `tests/visml`, `tests/infra`)
- `make test-backend` — Vis-ML and infrastructure Python tests (`tests/visml`, `tests/infra`)
- `make test-web` — TypeScript unit tests (`web/tests/*.test.cjs`) and Vitest React component tests (`web/tests/components/*.test.tsx`)
- `make test-e2e` — Playwright Chromium end-to-end suite (`web/e2e/*.spec.ts`) against an isolated live backend
- `make ci` — complete local quality gate (backend + frontend checks, unit/component tests, and web build)

### Suite Layout

- `tests/visml/`: SDK and multiprocess `shared` recording, SQLite storage/migrations/sidecar caches, read cancellation, `/api/vis/v1` HTTP/WS and built-in SPA serving, `vis` CLI, multimodal tables and rollout traces, Git-backed Markdown notes and ideas, W&B imports, backup/bundle/run-move/GC lifecycle, and module dependency invariants.
- `tests/infra/`: Git/worktree lifecycle, hook and secret gates, version/lock checks, repository layout and Skill parity, documentation link checker, and CI workflow invariants.
- `tests/unit/`: Retained upstream Trackio core regressions (SDK, SQLite, Trace, Artifact, Registry, Console, auth, media confinement, recovery fragments).

Default tests run completely offline in an isolated temporary `TRACKIO_DIR` with no GPU, real W&B credentials, or user Git config. Opt-in benchmarks are documented in [docs/DEVELOPMENT.md](../docs/DEVELOPMENT.md).
