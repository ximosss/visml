.DEFAULT_GOAL := help
PYTHON ?= python3
BRANCH ?=
BASE ?= main
PART ?= patch
export BRANCH BASE PART PORT DATA_DIR

.PHONY: help install install-backend install-web hooks dev dev-web check check-backend check-web test test-backend test-real-env benchmark benchmark-ci benchmark-memory benchmark-load benchmark-web test-web test-e2e build-web ci format worktree-new worktree-list worktree-check worktree-remove worktree-finish version version-bump clean check-docs

help:
	@printf '%s\n' 'make install           Locked Python + web dependencies; install Git hooks' 'make hooks             Install repository-local Git hooks only' 'make dev               Backend (PORT/DATA_DIR optional); make dev-web for web UI' 'make check             Format, lint, Python/TypeScript checkers, lock/version/doc-link checks' 'make check-docs        Offline local Markdown target check for owned docs' 'make test              Offline Python regression (Vis-ML + infra + selected upstream)' 'make test-backend      Fast Vis-ML + infra tests; make test-web for web unit+component tests' 'make test-e2e          Playwright browser E2E suite against an isolated live backend' 'make test-real-env     Opt-in real training env harness (DDP/FSDP, hardware, checkpoints, FS)' 'make benchmark         Offline SDK/query timings (BENCH_COMPARE/BENCH_FAIL/BENCH_FILTER)' 'make benchmark-ci      Fast backend latency/memory regression guard for CI' 'make benchmark-memory  Opt-in pytest-memray peak-memory bounds (Linux/macOS)' 'make benchmark-load    Opt-in Grafana k6 HTTP+WS concurrency load test (requires k6)' 'make benchmark-web     Playwright CDP large-project render FPS & JS heap benchmark' 'make build-web         TypeScript + Vite production build' 'make ci                Same checks/tests/web build as CI, after make install' 'make format            Format owned Python code (does not stage changes)' 'make clean             Remove regenerable venv/node_modules/build/caches (keeps .local)' 'make worktree-new BRANCH=feat/name [BASE=main]' 'make worktree-list | worktree-check | worktree-remove BRANCH=feat/name' 'make worktree-finish BRANCH=feat/name   Clean, fast-forward-only integration' 'make version | version-bump PART=patch   Local fork version; never publishes'

install: install-backend install-web hooks
install-backend:
	$(PYTHON) scripts/dev.py install-backend
install-web:
	$(PYTHON) scripts/dev.py install-web
hooks:
	$(PYTHON) scripts/hooks.py install

dev:
	$(PYTHON) scripts/dev.py dev
dev-web:
	$(PYTHON) scripts/dev.py dev-web

check: check-backend check-web
check-backend:
	$(PYTHON) scripts/dev.py check-backend
check-web:
	$(PYTHON) scripts/dev.py check-web
check-docs:
	$(PYTHON) scripts/check_docs.py
test:
	$(PYTHON) scripts/dev.py test
test-backend:
	$(PYTHON) scripts/dev.py test-backend
test-real-env:
	$(PYTHON) scripts/dev.py test-real-env
benchmark:
	$(PYTHON) scripts/dev.py benchmark
benchmark-ci:
	$(PYTHON) scripts/dev.py benchmark-ci
benchmark-memory:
	$(PYTHON) scripts/dev.py benchmark-memory
benchmark-load:
	$(PYTHON) scripts/dev.py benchmark-load
benchmark-web:
	$(PYTHON) scripts/dev.py benchmark-web
test-web:
	$(PYTHON) scripts/dev.py test-web
test-e2e:
	$(PYTHON) scripts/dev.py test-e2e
build-web:
	$(PYTHON) scripts/dev.py build-web
ci:
	$(PYTHON) scripts/dev.py ci
format:
	$(PYTHON) scripts/dev.py format

worktree-new:
	$(PYTHON) scripts/worktree.py new "$$BRANCH" --base "$$BASE"
worktree-list:
	$(PYTHON) scripts/worktree.py list
worktree-check:
	$(PYTHON) scripts/worktree.py check
worktree-remove:
	$(PYTHON) scripts/worktree.py remove "$$BRANCH"
worktree-finish:
	$(PYTHON) scripts/worktree.py finish "$$BRANCH"

version:
	$(PYTHON) scripts/version.py show
version-bump:
	$(PYTHON) scripts/dev.py version-bump
clean:
	$(PYTHON) scripts/dev.py clean
