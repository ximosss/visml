# Tests

Run tests from the repository root via `Makefile` (install first with `make install`; see [docs/DEVELOPMENT.md](../docs/DEVELOPMENT.md)):

- `make test` — full offline Python regression suite (`tests/unit`, `tests/visml`, `tests/infra`)
- `make test-backend` — fast Vis-ML + infra regressions (`tests/visml`, `tests/infra`)
- `make test-web` — compiled TypeScript pure-function & architecture layer checks (`web/tests/*.test.cjs`)
- `make ci` — complete local quality gate (backend + frontend checks, tests, and web build)

### Suite Layout

- `tests/visml/`: SDK & local multiprocess `shared` recording, clean v1 SQLite storage/checksum/network-FS guard/sidecar caches, `read_guard` cancellation, `/api/vis/v1` HTTP/WS & built-in SPA serving, `vis` CLI, tables & multimodal rollouts (including >64 KiB episode CAS spill & borrowed media), Git-backed Markdown notes/ideas (racy-clean stat cache & combined CAS edits), W&B imports, backup/bundle/run-move/`vis gc` lifecycle, and DAG decoupling guards.
- `tests/infra/`: disposable Git/worktree lifecycle, hook & secret gates, version/lock checks, repository layout & Skill parity, documentation link checker, and CI workflow invariants.
- `tests/unit/`: retained upstream Trackio core regressions (SDK, SQLite, Trace, Artifact, Registry, Console, auth, media confinement, recovery fragments).

Default tests run completely offline in an isolated temporary `TRACKIO_DIR` with no GPU, real W&B credentials, or user Git config. Opt-in performance/memory/load benchmarks are documented in [docs/DEVELOPMENT.md](../docs/DEVELOPMENT.md).
