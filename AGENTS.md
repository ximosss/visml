# Vis-ML Repository Rules

Reference docs: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/USAGE.md](docs/USAGE.md) · [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md). `CLAUDE.md` and `CONTRIBUTING.md` defer to these rules.

## Workflow

- Keep `main` clean in the primary checkout. Develop every task in an isolated branch worktree: `make worktree-new BRANCH=feat/name`, then `cd <dir> && make install`.
- Commit in small, reviewed steps after `make ci` passes. Never auto-commit, force-push, or push without explicit approval.
- Integrate with `make worktree-finish BRANCH=feat/name` (clean fast-forward only). Clean up finished worktrees with `make clean` inside the worktree, then `make worktree-remove BRANCH=feat/name` from the primary checkout.

## Entrypoints

Use root `Makefile` targets exclusively (`make help` for the full list):
- `make install` · `make dev` · `make dev-web` · `make format`
- `make check` · `make check-docs` · `make test` · `make test-web` · `make test-e2e` · `make ci`

## Architectural & Safety Guardrails

- **Fork boundary**: Keep the `trackio` package name; place Vis-ML code in `visml/`. `trackio/` must have zero static `import visml` edges (extension hooks flow through `trackio/_spi.py`).
- **Schema & lifecycle**: Never edit applied migration DDL in `visml/storage.py`; append new versions. Register every `run_id`-scoped table in `visml/projections.py::RUN_TABLE_SPECS`.
- **Environments & dependencies**: Python `>=3.11` (dev/CI uses `.python-version`), Node per `.node-version`. Each worktree owns its own `.venv` and `web/node_modules`. Sync Python with `uv --frozen`; add dependencies with `--exclude-newer` / `npm add --before` at least 7 days in the past.
- **Quality & tests**: Keep mypy (`check_untyped_defs`), Ruff, ESLint (0 warnings), and TypeScript clean without blanket ignores. Default tests must run offline with no GPU, real agent credentials, or cloud tokens.
- **Data & secrets**: Real data lives in `~/.vis-ml/`; dev uses `.local/data`. Never commit databases, credentials, or exported experiment data. External W&B instances and user repos are strictly read-only.
- **Docs & Skill**: Own docs live in `docs/` (`ARCHITECTURE.md`, `USAGE.md`, `DEVELOPMENT.md`) and must pass `make check-docs`. Keep `.agents/skills/visml/SKILL.md` and `visml/skill/SKILL.md` byte-identical.
- **Versioning**: Never auto-tag or publish; bump versions via `make version-bump PART=patch|minor|major`.
