# Tests

From the repository root, use `make test` for the default offline regression suite, `make test-backend` for Vis-ML + infrastructure only, or `make ci` for the complete local quality gate. Install first with `make install`. See [AGENTS.md](../AGENTS.md) and [the development guide](../docs/development/DEVELOPMENT.md) for the authoritative workflow.

- `visml/`: native SDK, storage, API/WS, research/evidence, notes, and fake ACP protocol regression tests. Fake ACP tests are not proof of live-provider behavior.
- `infra/`: real disposable Git/worktree lifecycles, gate safety, version/lock behavior and CI configuration.
- `unit/`: retained upstream unit/local integration tests; the default selected list lives only in `scripts/dev.py::REGRESSION_TESTS`.
- `ui/`: retained upstream dashboard Playwright tests; not the Vis-ML web demo and not in the default gate.
- `e2e-spaces/`: external cloud deployment tests; not run automatically in this fork.

Frontend pure-function tests are separate: `make test-web`. GPU, browser and cloud/live-agent tests require explicit setup/authorization and are not silently included in default CI. Default Python tests receive a temporary data directory and cannot rely on real W&B credentials or user Git environment variables.
