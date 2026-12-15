# Contributing to Vis-ML

Development workflow rules live in [AGENTS.md](AGENTS.md); setup, CI, and architecture details are in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

1. Create an isolated worktree from `main`: `make worktree-new BRANCH=feat/my-change`, then `cd` into the printed directory.
2. Install locked dependencies and hooks: `make install`.
3. Keep changes focused and add regression tests. Never alter already-applied SQLite migrations (`visml/storage.py`); register any new `run_id` table in `visml/projections.py::RUN_TABLE_SPECS`.
4. Run `make ci`, inspect `git diff` / `git status`, and commit explicitly in small steps.
5. Integrate cleanly via `make worktree-finish BRANCH=feat/my-change` (fast-forward only, never force-pushed).

Never commit real experiment databases, credentials, local runtime state, or dependency directories.
