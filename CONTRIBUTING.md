# Contributing to Vis-ML

See [AGENTS.md](AGENTS.md) for hard repository guardrails, [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for tooling and CI commands, and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for module boundaries.

1. Create an isolated task worktree from `main`: `make worktree-new BRANCH=feat/my-change`, then `cd` into the printed directory.
2. Install locked dependencies and repository Git hooks: `make install`.
3. Keep changes focused and add regression tests. Append new SQLite migrations in `visml/storage.py` rather than editing applied DDL, and register every table containing a `run_id` column in `visml/projections.py::RUN_TABLE_SPECS`.
4. Run `make ci`, inspect `git diff` and `git status`, and commit explicitly in small steps.
5. Integrate cleanly via `make worktree-finish BRANCH=feat/my-change` (fast-forward only).

Never commit experiment databases, credentials, local runtime state, or dependency directories.
