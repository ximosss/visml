# Vis-ML Architecture & Code Map

Vis-ML is a single-process, local-first ML experiment tracking and Markdown research workspace built on top of a Trackio fork (`trackio@0.45.1`). The codebase is structured to be self-explanatory; this document gives you the **code map**, the **key invariants you must preserve**, and **minimal-diff recipes** for extending the system.

## 1. System Overview

```text
Training / Evaluation Scripts               External Coding Agents (Codex, Claude Code, etc.)
  │ import trackio as wandb                   │ follow .agents/skills/visml/SKILL.md
  │ visml.log_episode / EpisodeWriter         │ call `vis` CLI (HTTP or --offline)
  ▼                                           ▼
┌────────────────────────────────────────────────────────────────────────────┐
│  Local Data Directory (~/.vis-ml/ or TRACKIO_DIR; .local/data in make dev) │
│  ├─ <project>.db (SQLite WAL)   ── Trackio fact tables + vis_* extensions  │
│  ├─ .visml-cache/               ── disposable read-side SQLite caches      │
│  ├─ .visml-blobs/               ── >64 KiB externalized episode CAS blobs  │
│  ├─ media/ · runs/ · resources/ ── native media, console logs, CAS blobs   │
│  └─ notes/ (local Git repo)     ── plain Markdown Notes & Idea cards       │
└────────────────────────────────────────────────────────────────────────────┘
                        ▲                               ▲
                        │ single worker (service.lock)  │ Vite proxy (dev) or built-in SPA
┌───────────────────────┴───────────────────────────────┴────────────────────┐
│  vis serve (Trackio Starlette ASGI + visml/app.py HTTP/WS + web/dist SPA)  │
│  ├─ Loopback-only + Host/Origin allowlist (no local token)                 │
│  ├─ read_guard concurrency bulkheads + client-disconnect SQLite cancel     │
│  └─ Background poller: Trackio JSONL inbox + Episode spool + shared state  │
└───────────────────────────────────────┬────────────────────────────────────┘
                                        │ HTTP JSON (orjson) + WS /events
┌───────────────────────────────────────┴────────────────────────────────────┐
│  web/ (Vite + React + Tailwind v4 + shadcn/ui + ECharts)                   │
│  ├─ Fixed tabs: Overview · Ideas (Thought Blocks & Notes) · Workspace      │
│  ├─ Workspace: Metrics · Rollouts (Traces / Samples) · Artifacts           │
│  └─ Dynamic URL tabs (#/p/{p}/run/{r}, #/p/{p}/view/{kind}?...)            │
└────────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Code Map

### Top-Level Layout

```text
visml/          Domain services, /api/vis/v1 HTTP/WS, vis CLI, sidecar caches, Skill copy
trackio/        Runtime upstream fork (SDK, SQLite fact tables, ASGI factory, _spi.py hooks)
web/            Notebook Workspace SPA (React + TypeScript + Tailwind v4 + ECharts)
.agents/        Repository Agent Skill (.agents/skills/visml/SKILL.md, synced with visml/skill/)
scripts/        Fixed dev, worktree, hook, version, and doc-link tooling
tests/          Offline regression suites (visml/, infra/, unit/)
benchmarks/     Opt-in k6 load suite and 4-workload profiling script
docs/           ARCHITECTURE.md · USAGE.md · DEVELOPMENT.md
```

### Backend Layers (`visml/`) — Strict Acyclic DAG

Module dependencies are enforced as a strict DAG with **zero cross-module `_private` access** (`tests/visml/test_architecture_decoupling.py`).

| Layer | Modules | Role |
|---|---|---|
| **0 · Zero-Dep Primitives** | `admission`, `projections`, `sidecar`, `contracts`, `uri`, `columnar`, `read_guard`, `indexing` | Admission/move locks, `RUN_TABLE_SPECS` manifest, `.visml-cache/` substrate, Pydantic request contracts & shared constants, `vis://` URI parser, write-time columnar chunks, read bulkheads & cancel handles |
| **1 · Storage & Cache Infra** | `storage`, `fs_ops`, `facts`, `definitions`, `import_codec`, `query_cache`, `series_cache`, `rollout_index`, `rollout_media`, `media_refs` | SQLite WAL context, clean v1 `vis_migrations` baseline (strict checksum), network-FS guard (`mmap_size=0`), atomic offline FS ops, factual identity/revisions/mutation trackers, metric definitions, disposable sidecar caches, column-aware media scanner (`media_refs`, bare media parts only in message/tool content) & >64 KiB episode CAS spill |
| **2 · Core Domain Services** | `committed_summary`, `metric_projection`, `tracking`, `tables`, `episodes`, `trace_index`, `comparison`, `layouts`, `notes`, `ideas`, `resources`, `lifecycle`, `materializer` | Committed summary reducer, streaming/cached series queries, run/catalog queries, hot/cold indexed tables & snapshot-verified borrowed media, multimodal rollouts, exact-x comparison & dispersion-preserving seed aggregation (`peak_std`), orthogonal `runs`/`explorer` layouts, racy-clean stat-cached Git Markdown notes & atomic frontmatter+body Idea cards, background columnar materialization |
| **3 · Composition & Ops** | `overview`, `address`, `context_index`, `subscriptions`, `sdk`, `shared`, `capture`, `observability`, `imports`, `import_jobs`, `backup`, `project_bundle`, `run_moves`, `gc`, `diagnostics` | Project overview, universal `vis://` resolver, causal WS change digests (with racy-stat guard & multi-hop redirect tracking), SDK hooks, local multiprocess `shared` mode, async `EpisodeWriter`, W&B import, offline backup/bundle/run-move/GC & storage diagnostics |
| **4 · Entrypoints & Bridge** | `app`, `cli`, `trackio_bridge` | Starlette ASGI `/api/vis/v1` + built-in SPA hosting (`web/dist` / `visml/_web_dist`) + single-broker WS `_ProjectEventHub`, `vis` CLI (HTTP + `--offline`), zero-in-degree SPI registration into `trackio._spi` |

### Upstream Fork Boundary (`trackio/`)

`trackio/` has **zero static `import visml`** edges. All Vis-ML extensions enter via the thin SPI in `trackio/_spi.py`, wired dynamically by `visml/trackio_bridge.py`. Modified upstream touchpoints:

- `trackio/_spi.py` — extension hook interface
- `trackio/utils.py` — default `TRACKIO_DIR` set to `~/.vis-ml/`
- `trackio/__init__.py` & `trackio/run.py` — stable run ID/resume, W&B-compatible subset (`Settings`, `define_metric`, `exit_code`), SDK hooks, local `shared` mode, no HF `whoami` on local runs
- `trackio/sqlite_storage.py` — `BEGIN IMMEDIATE` write transactions, `vis_migrations` hook, columnar append inside fact transaction, run cleanup & move admission guards
- `trackio/remote_client.py` — split connect/read/write/pool timeouts and transient retry (`408`/`429`/`>=500`)
- `trackio/fragments.py` & `trackio/typehints.py` — producer ID propagation for recovery inbox
- `trackio/package.json` — single source of truth for fork version (`UPSTREAM+visml.MAJOR.MINOR.PATCH`)

### Frontend Layers (`web/src/`) — Strict Unidirectional Stack

Enforced by AST import graph check in `web/tests/architecture-layers.test.cjs`:

```text
main.tsx
  └─ features/shell/        NotebookApp, TopBar, FrontPage, ViewTabPage, SettingsDialog
       └─ features/         overview/ · workspace/ (WorkspaceView, RolloutsView, ArtifactsView)
                            runs/ (RunsView, RunExplorerSidebar, RunTable, layout/metric hooks)
                            idea/ (IdeaView, ThoughtBlockPeek)
            └─ components/notebook/   ECharts charts, PanelEditorDialog, DataTablePanel,
                                      TraceViewer, RowCompareDialog, Markdown readers/editors
                 └─ components/ui/    Radix UI primitives styled with Tailwind v4
                      └─ lib/         api, liveRoute, ideaDraft, viewActivity, useActivity,
                                      resourceStore, useResourceStore, metricScheduler, layoutCommit,
                                      lineChart, panelBank, runExplorer, traceCompareFetch, colors,
                                      boards, tables, rollouts, i18n
```

---

## 3. Key Invariants & Focus Areas

1. **Schema Baseline, Immutability & Read-Only Safety (`visml/storage.py`)**:
   - Project databases use the `vis_migrations` **v1** baseline (`SCHEMA`) and verify its SHA-256 checksum on every open (`storage.db()` and `migrate()`). Future schema additions must append new migration versions (`v2`, `v3`, ...) without editing applied DDL.
   - Trackio's `PRAGMA user_version` (`2`) is never altered; fresh project DBs enable `PRAGMA auto_vacuum = INCREMENTAL`; `db(..., readonly=True)` opens SQLite with `?mode=ro` + `PRAGMA query_only=ON`.
   - Network/FUSE filesystems (NFS, Lustre, SMB/CIFS, GPFS, cloud/VM FUSE mounts; stacked mountpoints handled in mount order) automatically disable SQLite mmap (`PRAGMA mmap_size=0`) and emit a `RuntimeWarning` (also overridable via `TRACKIO_SQLITE_MMAP_SIZE=0`). Because SQLite WAL `-shm` still uses shared memory mapping, production cluster storage should live on local disk/NVMe.
2. **Run Table Lifecycle Manifest (`visml/projections.py`)**: Every table containing a `run_id` column must be declared in `RUN_TABLE_SPECS` with explicit `on_delete` and `on_move` policies. Both `delete_run_extensions()` and `run_moves.py` consume this manifest, and CI fails if a migration adds an undeclared `run_id` table.
3. **Read/Write Lock Separation, Media Hygiene & Offline GC (`.visml-cache/`, `.visml-blobs/`)**:
   - Training writers write only to `<project>.db` (with write-time columnar chunks in `vis_metric_chunks` via transaction `SAVEPOINT`), spilling compressed episode payloads >64 KiB to content-addressed `.visml-blobs/sha256/<hh>/<sha256>.epz` with directory `fsync`.
   - All read-path derived caches (`query-v2-*`, `series-v4`, `samples-v2-*` with hot/cold row-cell split, `traces-v1-*`) live in disposable sidecar SQLite files under `.visml-cache/` via `visml/sidecar.py`—excluded from backups and safe to delete when stopped.
   - `visml/media_refs.py` centralizes column-aware media reference discovery (`MEDIA_COLUMNS`, `MEDIA_FIELDS`, `media_paths`, `episode_media_path`) across `gc.py`, `project_bundle.py`, `run_moves.py`, `episodes.py`, and `tables.py`, covering Trackio `file_path`, `vis.media`, and multimodal episode `{"type": "media", "path": ...}` parts in `vis_episodes`/`vis_episode_payloads` (inline, zlib, and CAS blobs).
   - Offline `vis gc` requires exclusive admission + `service.lock`, zero active writers, no pending run moves, and an empty `inbox/` (JSONL + episode spools). It scans every top-level `<project>.db`, preserves `trackio.save()` files and live/moved native console logs, sweeps orphans, and reclaims freelist pages (`--full-vacuum` rotates `vis_db_instance` and removes rollout sidecars so renumbered SQLite `rowid`s rebuild cleanly).
4. **Factual Truth vs. Derived Projections**: `comparison.py` (two-run diff & exact-x replicate aggregation) always reads authoritative raw points—never downsampled chart caches—computes exact `peak_std` and summaries before sampling, and supports explicit `x_range` zooming. The chart sampler (`adaptive_band_v1`) keeps the first point, then the last and peak dispersion as budget allows. It reserves mean and band extrema, then refines intervals using normalized deviation of mean, spread and both edges at the observed x coordinates. Sampling metadata reports the original and returned counts. A limited chart cannot guarantee every local extremum. All caches validate `(db_path, inode, db_instance, run_generation, mutation_seq)`, and `tables.py` revalidates cross-project borrowed media references inside the current SQLite read snapshot (WAL-safe and independent of source DB presence for standalone imported bundles).
5. **Notes Isolation & Idea Review Loop (`visml/notes.py`, `visml/ideas.py`, `visml/subscriptions.py`)**: Plain Markdown files under `<data_dir>/notes/` with auto-Git commit and `expected_hash` CAS (`PATCH /ideas/properties` commits frontmatter patches and optional Markdown `body` in one CAS write). `notes.py` has zero SQLite or `trackio` imports; stat caches sample timestamps *before* reads to guard coarse-tick filesystems (racy-clean across `notes`, `ideas`, and `subscriptions`), isolate non-string `project` frontmatter, and track multi-hop `vis_run_redirects` dependencies.
6. **Concurrency Bulkheads & WS Fanout (`visml/read_guard.py`, `visml/app.py`)**: Single-worker server (`service.lock`, probed with `LOCK_SH` in diagnostics for NFS compatibility) hosts the built SPA (`VISML_WEB_DIST`, source `web/dist`, or wheel `visml/_web_dist`), isolates reads into `metric_read_slots=4` and `heavy_read_slots=2`, interrupts SQLite queries via `set_progress_handler` on HTTP client disconnect (`499`), and multiplexes WebSocket `/api/vis/v1/events` through one `_ProjectEventHub` channel per project (with 15s `ping` heartbeats for SSH tunnels).
7. **Frontend Lifecycle & Scheduling (`web/src/lib/`)**:
   - `viewActivity.ts` / `useActivity.tsx`: hierarchical `active | suspended | disposed` scopes pause polling and abort inflight fetches when tabs or views are hidden.
   - `resourceStore.ts` / `useResourceStore.tsx`: version-driven store keyed by backend WS section digests (`observedVersion !== loadedVersion`).
   - `metricScheduler.ts` + `useWorkspaceMetrics.ts`: preemptive `P0` (visible) / `P1` (lookahead) work-stealing scheduler with bounded LRU caches and per-run incremental revision fetches.
   - `layoutCommit.ts` & `ideaDraft.ts`: serialize orthogonal `explorer`/`runs` layout commits and Idea card draft saves (preserving edits typed while a PATCH is in flight).
   - `liveRoute.ts`: project-scoped `vis://` metric evidence (`metricEvidence` + `metricJumpSelection`) that renders resolved step/range/extrema observations independently of workspace panels and layout state.
8. **Security Boundary**: Loopback-only (`127.0.0.1`) with strict `Host`/`Origin` allowlist (`localhost`, `127.0.0.1`, `::1`), `O_NOFOLLOW` symlink-safe media/resource access, and 2 MB JSON request body limit. See [SECURITY.md](../SECURITY.md).

---

## 4. Extension Recipes

1. **Add a project-level async resource (Frontend)**: Register the key and WS section version mapping in `web/src/lib/resourceStore.ts`, add its fetcher in `web/src/lib/useResourceStore.tsx`, and consume via `useProjectResource(projectId, key)`. Verify with `make test-web`.
2. **Add a keep-alive view or Workspace tab (Frontend)**: Wrap the route boundary in `<ActivityScopeProvider active={...}>` and close transient popovers with `useOnDeactivate(...)`. Verify with `make check-web && make test-web`.
3. **Add a custom chart/panel type (Frontend)**: Implement pure data transforms in `web/src/lib/panelBank.ts`, ECharts rendering in `web/src/components/notebook/PanelCharts.tsx`, and controls in `PanelEditorDialog.tsx` (never import `features/` from `components/`). Verify with `make check-web && make test-web`.
4. **Add a run-scoped SQLite table (Backend)**: Add a new migration in `visml/storage.py` and register a `RunTableSpec` entry in `visml/projections.py::RUN_TABLE_SPECS`. Verify with `make test-backend`.
5. **Add a sidecar cache or offline maintenance tool (Backend)**: Use `visml/sidecar.py` for `.visml-cache/` SQLite files, `visml/fs_ops.py` for atomic snapshots/hashing/publishing, and `visml/facts.py` for factual versions—never import another module's `_private` symbols. Verify with `make check-backend && make test-backend`.
