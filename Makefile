.DEFAULT_GOAL := help
PYTHON ?= python3
BRANCH ?=
BASE ?= main
PART ?= patch
export BRANCH BASE PART PORT DATA_DIR

.PHONY: help install install-backend install-web hooks dev dev-web check check-backend check-web test test-backend test-web build-web ci format worktree-new worktree-list worktree-check worktree-remove worktree-finish version version-bump clean check-docs

help:
	@printf '%s\n' 'make install       Locked Python + web dependencies; install Git hooks' 'make dev           Backend (PORT/DATA_DIR optional); make dev-web for demo' 'make check         Format, lint, Python/TypeScript checkers, lock/version/doc-link checks' 'make test          Offline backend + selected upstream + infrastructure regression' 'make ci            Same checks/tests/web build as CI, after make install' 'make format        Format owned Python code (does not stage changes)' 'make worktree-new BRANCH=feat/name [BASE=main]' 'make worktree-list | worktree-check | worktree-remove BRANCH=feat/name' 'make worktree-finish BRANCH=feat/name   Clean, fast-forward-only integration' 'make version | version-bump PART=patch   Local fork version; never publishes'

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
test-web:
	$(PYTHON) scripts/dev.py test-web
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
