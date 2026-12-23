# Vis-ML Architecture

Vis-ML is a single-process, local-first ML experiment tracking and Markdown research workspace built on top of a Trackio fork (`trackio@0.45.1`). This document explains **how data flows through the system**, **where each responsibility lives**, **the architectural invariants enforced by CI**, and **how to extend the codebase**.

---

## 1. System Overview & End-to-End Data Flow

```text
Training / Evaluation Scripts               External Coding Agents
  │ import trackio as wandb                   │ follow .agents/skills/visml/SKILL.md
  │ visml.log_episode / EpisodeWriter         │ call `vis` CLI (HTTP or --offline)
  ▼                                           ▼
┌────────────────────────────────────────────────────────────────────────────┐
│  Local Data Directory (~/.vis-ml/ or TRACKIO_DIR; .local/data in make dev) │
│  ├─ <project>.db (SQLite WAL)   ── Trackio fact tables + vis_* extensions  │
│  ├─ .visml-cache/               ── disposable read-side SQLite sidecars    │
│  ├─ .visml-blobs/               ── >64 KiB content-addressed episode blobs │
│  ├─ media/ · runs/ · resources/ ── native media, console logs, CAS blobs   │
│  └─ notes/ (local Git repo)     ── plain Markdown Notes & Idea cards       │
└────────────────────────────────────────────────────────────────────────────┘
                        ▲                               ▲
                        │ single worker (service.lock)  │ Vite proxy (dev) or built-in SPA
┌───────────────────────┴───────────────────────────────┴────────────────────┐
│  vis serve (Trackio Starlette ASGI + visml HTTP/WS + built-in SPA)         │
│  ├─ Loopback-only + Host/Origin allowlist                                  │
│  ├─ Read concurrency bulkheads + cooperative SQLite query cancellation     │
│  └─ Background poller: recovery JSONL inbox, episode spool, shared runs    │
└───────────────────────────────────────┬────────────────────────────────────┘
                                        │ HTTP JSON (orjson) + WebSocket /events
┌───────────────────────────────────────┴────────────────────────────────────┐
│  web/ (Vite + React + TypeScript + Tailwind v4 + ECharts)                  │
│  ├─ Overview · Ideas & Notes · Workspace (Metrics / Rollouts / Artifacts)  │
│  └─ Deep-linked URL tabs (#/p/{p}/run/{r}, #/p/{p}/view/{kind}?...)        │
└────────────────────────────────────────────────────────────────────────────┘
```

### How a logged point reaches the browser

1. **Write path (training process, no server required)**: `wandb.log()` writes rows into `<project>.db` inside a `BEGIN IMMEDIATE` transaction. A Trackio SPI hook (`trackio/_spi.py` → `visml/trackio_bridge.py`) appends packed binary scalar chunks to `vis_metric_chunks` and advances per-run revision counters inside the same transaction. Failed writes spill to `<data_dir>/inbox/` JSONL fragments; `EpisodeWriter` spools rollout batches to `<data_dir>/inbox/episodes/` and spills payloads over 64 KiB into `.visml-blobs/`.
2. **Read & cache path (server or `--offline` CLI)**: Readers open `<project>.db` in read-only mode (`?mode=ro`, `PRAGMA query_only=ON`). Derived read-side indexes (`query`, `series`, `samples`, `traces`) live exclusively in disposable SQLite sidecars under `.visml-cache/`, validated against factual database identity and revision counters so readers never contend on training write locks.
3. **Live invalidation path**: A single WebSocket broker per project polls lightweight file signatures and emits `metrics.changed`, `workspace.changed`, and `indexing.progress` events. On the frontend, `resourceStore` refetches only sections whose digest changed, and `metricScheduler` prioritizes visible panels (`P0`) over off-screen lookahead (`P1`).

---

## 2. Code Map

### Top-Level Layout

```text
visml/          Domain services, /api/vis/v1 HTTP/WS, vis CLI, sidecar caches, bundled Skill
trackio/        Trackio fork (Python SDK, SQLite fact tables, ASGI factory, thin _spi.py hooks)
web/            Notebook Workspace SPA (React + TypeScript + Tailwind v4 + ECharts)
.agents/        Agent Skill (.agents/skills/visml/SKILL.md, synced with visml/skill/SKILL.md)
scripts/        Makefile dev, worktree, Git hook, version, and doc-link tooling
tests/          Offline regression suites (visml/, infra/, unit/)
benchmarks/     Opt-in latency, memory, and k6 concurrency suites
docs/           ARCHITECTURE.md · USAGE.md · DEVELOPMENT.md
```

### Backend Layers (`visml/`) — Strict Acyclic DAG

Module dependencies are verified as a strict acyclic graph with zero cross-module `_private` imports (`tests/visml/test_architecture_decoupling.py`).

| Layer | Modules | Responsibility |
|---|---|---|
| **0 · Primitives** | `admission`, `projections`, `sidecar`, `contracts`, `uri`, `columnar`, `read_guard`, `indexing` | Admission/move locks, `RUN_TABLE_SPECS` manifest, `.visml-cache/` SQLite substrate, Pydantic request contracts, `vis://` URI parser, columnar scalar chunk encoding, read concurrency bulkheads & cancel handles, indexing progress |
| **1 · Storage & Cache Infra** | `storage`, `fs_ops`, `facts`, `definitions`, `import_codec`, `query_cache`, `series_cache`, `rollout_index`, `rollout_media`, `media_refs` | SQLite WAL context, schema migrations & checksum verification, network-FS detection, atomic offline file ops, factual revision/mutation trackers, metric definitions, disposable sidecar caches, media reference extraction & episode CAS blob storage |
| **2 · Core Domain Services** | `committed_summary`, `metric_projection`, `groups`, `tracking`, `media_serving`, `tables`, `episode_spool`, `episodes`, `trace_index`, `comparison`, `layouts`, `notes`, `ideas`, `resources`, `lifecycle`, `materializer` | Committed summary reduction, streaming/cached series queries, project/group CRUD, run/catalog queries, symlink-safe media serving & preview cache, indexed multimodal tables, durable episode spooling, rollout episodes & FTS5 trace search, exact-x run comparison & seed aggregation, workspace/explorer layouts, Git-backed Markdown notes & Idea cards, managed resources, background columnar materialization |
| **3 · Composition & Ops** | `overview`, `address`, `context_index`, `subscriptions`, `sdk`, `shared`, `capture`, `observability`, `imports`, `import_jobs`, `backup`, `project_bundle`, `run_moves`, `gc`, `diagnostics` | Project overview, universal `vis://` resolver, workspace search, change digests, SDK lifecycle hooks, local multiprocess `shared` mode, `EpisodeWriter`, W&B import, offline backup/bundle/run-move/GC, diagnostics |
| **4 · Entrypoints & Bridge** | `app_runtime`, `ws_hub`, `spa_serving`, `app`, `cli`, `trackio_bridge` | Security middleware, endpoint runner & inbox poller, WebSocket event hub, built-in SPA static hosting, Starlette ASGI `/api/vis/v1` route table, `vis` CLI (HTTP + `--offline`), SPI registration into `trackio._spi` |

### Upstream Fork Boundary (`trackio/`)

`trackio/` has **zero static `import visml` edges**. Extensions enter dynamically through `trackio/_spi.py`, wired by `visml/trackio_bridge.py`:

- `trackio/_spi.py` — extension hook interface
- `trackio/utils.py` — default `TRACKIO_DIR` (`~/.vis-ml/`)
- `trackio/__init__.py` & `trackio/run.py` — stable run ID/resume, W&B-compatible logging subset (`Settings`, `define_metric`, `exit_code`), SDK hooks, local `shared` mode
- `trackio/sqlite_storage.py` — `BEGIN IMMEDIATE` write transactions, schema migration hook, transactional columnar chunk append, run cleanup & move admission guards
- `trackio/remote_client.py` — split timeouts and transient HTTP retry
- `trackio/fragments.py` & `trackio/typehints.py` — producer ID propagation for the local recovery inbox
- `trackio/package.json` — single source of truth for the fork version (`UPSTREAM+visml.MAJOR.MINOR.PATCH`)

### Frontend Layers (`web/src/`) — Strict Unidirectional Stack

Enforced via TypeScript AST import checking (`web/tests/architecture-layers.test.cjs`):

```text
main.tsx
  └─ features/shell/        NotebookApp, TopBar, FrontPage, ViewTabPage, SettingsDialog
       └─ features/         overview/ · workspace/ (WorkspaceView, RolloutsView, ArtifactsView)
                            runs/ (RunsView, RunExplorerSidebar, RunTable, layout/metric hooks)
                            idea/ (IdeaView, ThoughtBlockPeek)
            └─ components/notebook/   ECharts charts, PanelEditorDialog, DataTablePanel,
                                      TraceViewer, RowCompareDialog, Markdown readers/editors
                 └─ components/ui/    Radix UI primitives styled with Tailwind v4
                      └─ lib/         types/, api, resourceStore, metricScheduler, viewActivity,
                                      liveRoute, ideaDraft, layoutCommit, panelBank, lineChart,
                                      runExplorer, tables, rollouts, colors, boards, i18n
```

---

## 3. Core Architectural Invariants

1. **Immutable Schema & Trackio Isolation (`visml/storage.py`)**:
   - Project databases initialize from `SCHEMA` (version 1) in `vis_migrations` and verify its SHA-256 checksum on open. Never edit applied migration DDL; append new versions (`v2`, `v3`, ...) for future schema changes.
   - Trackio's `PRAGMA user_version` is never altered. Read paths open SQLite with `?mode=ro` and `PRAGMA query_only=ON`.
   - On network/FUSE filesystems, SQLite mmap is disabled automatically (`PRAGMA mmap_size=0`, also configurable via `TRACKIO_SQLITE_MMAP_SIZE=0`). Local NVMe/SSD is still recommended for SQLite WAL workloads.
2. **Run-Table Lifecycle Manifest (`visml/projections.py`)**:
   - Every SQLite table with a `run_id` column must be declared in `RUN_TABLE_SPECS` with explicit `on_delete` and `on_move` policies. Both `delete_run_extensions()` and `run_moves.py` consume this manifest, and CI fails if any `run_id` table is undeclared.
3. **Read/Write Lock Separation & Disposable Sidecars (`.visml-cache/`, `.visml-blobs/`)**:
   - Writers touch only `<project>.db` and content-addressed `.visml-blobs/`.
   - All read-side derived caches live under `.visml-cache/` via `visml/sidecar.py`—excluded from backups and safe to delete when stopped. Every cache entry validates factual identity `(db_path, inode, db_instance, run_generation, mutation_seq)` before use.
   - `visml/media_refs.py` is the single reference extractor shared by `gc.py`, `project_bundle.py`, `run_moves.py`, `episodes.py`, and `tables.py` so media retention and offline GC agree on every referenced file.
4. **Authoritative Facts vs. Display Sampling**:
   - Exact run comparisons and multi-seed aggregations (`comparison.py`) always compute statistics (`delta_summary`, `mean_summary`, `peak_std`) over raw observations before applying display downsampling (`adaptive_band_v1`), never from downsampled chart caches.
5. **Plain Markdown Notes Isolation (`visml/notes.py`, `visml/ideas.py`)**:
   - Notes and Idea cards are plain Markdown files under `<data_dir>/notes/` versioned by local Git with `expected_hash` compare-and-swap (CAS) writes.
   - `visml/notes.py` has zero SQLite or `trackio` imports; note/idea polling relies on stat-cached signatures without re-reading unchanged files.
6. **Concurrency Bulkheads & Security Boundary (`visml/read_guard.py`, `visml/app.py`)**:
   - Single-worker server (`service.lock`), loopback-only (`127.0.0.1`) with strict `Host`/`Origin` allowlist, symlink-safe (`O_NOFOLLOW`) media/resource reads, and a 2 MB JSON request body cap (see [SECURITY.md](../SECURITY.md)).
   - Expensive reads run inside separate concurrency bulkheads (`metric_read_slots`, `heavy_read_slots`) and abort in-flight SQLite scans on HTTP client disconnect via `set_progress_handler`.
   - WebSocket `/api/vis/v1/events` multiplexes subscribers through one `_ProjectEventHub` channel per project with periodic `ping` heartbeats.
7. **Frontend Lifecycle & Scheduling (`web/src/lib/`)**:
   - `viewActivity.ts` / `useActivity.tsx` suspend polling and abort in-flight fetches for hidden tabs and views.
   - `resourceStore.ts` / `useResourceStore.tsx` drive refetches from backend WebSocket section digests.
   - `metricScheduler.ts` schedules visible panels ahead of lookahead panels with bounded LRU caches and per-run incremental fetches.
   - `layoutCommit.ts` and `ideaDraft.ts` serialize CAS writes and preserve local edits typed while a save is in flight.

---

## 4. Extension Recipes

1. **Add a project-level async resource (Frontend)**: Register the key and WebSocket section mapping in `web/src/lib/resourceStore.ts`, add its fetcher in `web/src/lib/useResourceStore.tsx`, and consume via `useProjectResource(projectId, key)`. Verify with `make test-web`.
2. **Add a keep-alive view or Workspace tab (Frontend)**: Wrap the boundary in `<ActivityScopeProvider active={...}>` and clean up transient popovers with `useOnDeactivate(...)`. Verify with `make check-web && make test-web`.
3. **Add a custom chart/panel type (Frontend)**: Put pure data transforms in `web/src/lib/panelBank.ts`, ECharts rendering in `web/src/components/notebook/PanelCharts.tsx`, and form controls in `PanelEditorDialog.tsx` (never import `features/` from `components/`). Verify with `make check-web && make test-web`.
4. **Add a run-scoped SQLite table (Backend)**: Append a new migration in `visml/storage.py` and register its `RunTableSpec` in `visml/projections.py::RUN_TABLE_SPECS`. Verify with `make test-backend`.
5. **Add a sidecar cache or offline maintenance tool (Backend)**: Use `visml/sidecar.py` for `.visml-cache/` SQLite files, `visml/fs_ops.py` for atomic file/archive operations, and `visml/facts.py` for factual versions—never import another module's `_private` symbols. Verify with `make check-backend && make test-backend`.
