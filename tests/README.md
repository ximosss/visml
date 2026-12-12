# Tests

From the repository root, use `make test` for the default offline regression suite, `make test-backend` for Vis-ML + infrastructure only, `make test-web` for frontend unit tests, or `make ci` for the complete local quality gate. Install first with `make install`. See [AGENTS.md](../AGENTS.md) and [the development guide](../docs/development/DEVELOPMENT.md) for the authoritative workflow.

- `visml/`: native SDK & shared multiprocess recording, SQLite storage/migrations/incremental caches, `read_guard` cancellation, HTTP/WS `/api/vis/v1` API, `vis` CLI, tables & multimodal rollouts/episodes, Markdown notes/ideas, W&B import jobs, backup/project-bundle/run-move lifecycle regressions.
- `infra/`: real disposable Git/worktree lifecycles, gate & hook safety, version/lock behavior, repository layout & Skill parity, documentation link checks, and CI configuration.
- `unit/`: retained upstream unit/local integration tests; the default selected list lives only in `scripts/dev.py::REGRESSION_TESTS`.
- `ui/`: retained upstream Trackio dashboard Playwright tests; not the Vis-ML `web/` Notebook workspace and not in the default gate.
- `e2e-spaces/`: external cloud deployment tests; not run automatically in this fork.

Frontend tests live in `web/tests/` and run via `make test-web` (compiled TypeScript pure-function unit tests for API/WS, routes/tabs, Working Set, SwanLab palette, on-demand `MetricScheduler`, panel bank, tables/rollouts, chart sync, boards/notes, and thought blocks). Opt-in browser acceptance (`web/tests/bird.browser.cjs`), GPU, and real-data tests require explicit setup and are never silently included in default CI. Default Python tests receive a temporary data directory and never rely on real W&B credentials or user Git environment variables.
