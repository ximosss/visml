# Vis-ML Usage & Operations Guide

## 1. Starting the Server & Notebook UI

Default real data lives in `~/.vis-ml/` (override with `TRACKIO_DIR` or `vis --data-dir PATH` **before** importing the SDK).

```sh
# Backend service (default: ~/.vis-ml, bound to 127.0.0.1:7861)
.venv/bin/vis doctor
.venv/bin/vis serve

# Development mode (isolated to current worktree's .local/data)
make dev        # backend
make dev-web    # Notebook UI (separate terminal, proxies /api/vis/v1)
```

- `vis serve` runs a single-worker Starlette ASGI server (`service.lock`), serves the built Notebook SPA directly at `http://127.0.0.1:7861/` (resolved from `VISML_WEB_DIST` when set, repo `web/dist` in source checkouts, or packaged `visml/_web_dist` in wheel installs; `make dev-web` is only needed for Vite HMR), accepts only loopback `Host`/`Origin` requests (no local token), and exposes `/api/vis/v1/health`, `/api/vis/v1/schema`, and `/api/vis/v1/diagnostics`.
- On HPC/cluster setups, place `TRACKIO_DIR` on local NVMe rather than NFS/Lustre/GPFS/FUSE; when a network filesystem is detected, Vis-ML automatically sets `PRAGMA mmap_size=0` and reports a warning in `vis doctor` (you can also set `TRACKIO_SQLITE_MMAP_SIZE=0` explicitly). Note that SQLite WAL `-shm` files still use shared memory mapping, so local NVMe remains strongly recommended for multi-process or cluster workloads.
- For remote viewing on a training server, forward the loopback port over SSH (`ssh -L 7861:127.0.0.1:7861 ...`) or put an authenticated reverse proxy in front of `/api/vis/v1` (including WebSockets). Do not expose `vis serve` directly to untrusted networks.

---

## 2. Recording Experiments from Python

Training scripts write directly to local SQLite—**`vis serve` does not need to be running**.

### Single-Process Logging

```python
import trackio as wandb

with wandb.init(
    project="llm-rl-math",
    id="exp-001",
    name="baseline",
    group="seeds",
    config={"lr": 1e-5, "seed": 42},
    settings=wandb.Settings(disable_git=False),
) as run:
    wandb.define_metric("*", step_metric="step")
    wandb.define_metric("loss", step_metric="step", summary="min")
    for step in range(100):
        wandb.log({"loss": 1 / (step + 1), "step": step})
    run.summary["checked"] = True
```

- Supports stable IDs, `resume="allow"|"must"|"never"`, config updates, summary reducers (`min`/`max`/`mean`/`last`/`none`), `commit=False` accumulation, `finish(exit_code=...)`, `disabled` mode, `trackio.Table`, `Image`/`Audio`/`Video`, and `Trace`.
- Automatic provenance captures command, Git commit, dirty flag, and bounded diff (`Settings(disable_git=True)` disables it). Do not log secrets in configs, commands, or diffs.
- `run.flush()` waits for the background writer; inspect `run.write_failures` / `run.last_persisted_step`. Failed SQLite writes fall back to the local JSONL recovery inbox and are replayed by `vis serve`.

### Process Console Capture

```sh
.venv/bin/vis run --project llm-rl-math --id exp-002 -- python train.py
.venv/bin/vis console llm-rl-math exp-002 --stream stderr --limit 65536
```

### Local Multiprocess Recording (`shared` Mode)

Multiple local POSIX processes can log into the same run ID without a running server:

```python
run = wandb.init(
    project="llm-rl-math",
    id="job-001",
    resume="allow",
    settings=wandb.Settings(
        mode="shared",
        x_label="orchestrator",
        x_primary=True,
        x_update_finish_state=False,
    ),
)
```

- Secondary processes pass the same `project`/`id` with distinct `x_label` and `x_primary=False`; designate one finisher with `x_update_finish_state=True`.
- `x_primary` owns canonical config/name; global terminal status settles only after all registered producers exit. Explicit `log(step=...)` and cross-machine SQLite WAL are not supported.

### Multimodal Rollout Episodes

Use `visml.log_episode` for synchronous writes, or `visml.EpisodeWriter` for buffered, crash-durable training loops:

```python
from visml import EpisodeWriter

# Drain EpisodeWriter before calling run.finish().
with EpisodeWriter(run=run, max_pending=4) as writer:
    for step, responses in enumerate(rollouts):
        batch = [
            dict(
                step=step,
                sample_id=r.prompt_id,
                sampling_group="batch-0",
                sample_index=i,
                reward=r.reward,
                scores={"exact": r.exact},
                messages=r.messages,       # [{"turn": 0, "role": "user"|"assistant"|..., "content": str | [...]}]
                tool_events=r.tool_events,
                tokens=r.text_tokens,
                streams={"advantage": r.advantages},
            )
            for i, r in enumerate(responses)
        ]
        writer.submit(batch)
    writer.flush()
```

- Each item in `messages` must have exact keys `{"turn", "role", "content"}` ordered by non-decreasing nonnegative integer `turn`, with `role` in `{"system", "user", "assistant", "tool"}` and `content` as either a string or a list of `{"type": "text", "text": ...}` / `{"type": "media", "kind": ..., "path"|"resource_id": ...}` parts.
- Batches are validated on the calling thread, spooled atomically under `<data_root>/inbox/episodes/` (`durable=True` by default), and replayed idempotently on restart (`visml.replay_episode_spool()`).
- Limits per batch: 256 episodes / 64 MiB encoded; per episode: 16 MB / 131,072 tokens / 64 numeric streams (streams ≥ 256 tokens are transparently compressed).
- Existing `trackio.Trace` records appear automatically alongside episodes in Rollouts → `Traces`; `trackio.Table` and standalone media appear in Rollouts → `Samples` (compact summary tables also render inline in `Metrics`).

---

## 3. CLI & External Coding Agent Integration

`vis` talks to `VISML_URL` (default `http://127.0.0.1:7861`), and core read/write commands accept `--offline` (with optional `--data-dir`) when no server is running.

```sh
# Discovery & queries
vis projects
vis overview llm-rl-math
vis search llm-rl-math "loss" --kind metric --kind table --kind note
vis runs llm-rl-math --sort-by summary.loss --limit 20
vis metrics llm-rl-math --runs exp-001 --keys loss --axis defined --max-points 200
vis compare llm-rl-math exp-001 exp-002 --keys loss,eval/acc --axis defined --range 100 500 --include-code
vis aggregate llm-rl-math GROUP_ID --keys eval/acc --axis defined --range 100 500
vis show 'vis://llm-rl-math/run/exp-001/metric/loss@100..200' --offline

# Tables, rollouts & artifacts
vis table catalog llm-rl-math
vis table query llm-rl-math --key eval/samples --sort-by step --descending --limit 50
vis episode list llm-rl-math --include-native --search-content --search timeout --live
vis artifact list llm-rl-math

# Direct Markdown Notes & Ideas (auto-committed to local Git)
vis note list --project llm-rl-math
vis note write --path projects/llm-rl-math/notes/findings.md --file findings.md
vis idea list llm-rl-math
vis idea lineage llm-rl-math
vis idea create llm-rl-math --file idea.json
vis idea update llm-rl-math --file update.json
```

External coding agents (Codex, Claude Code, Antigravity, etc.) use [`.agents/skills/visml/SKILL.md`](../.agents/skills/visml/SKILL.md) (also packaged at `visml/skill/SKILL.md`) to discover these commands and write conclusions directly back into `<data_dir>/notes/`.

---

## 4. Notebook UI Overview

- **FrontPage & Overview**: Switch recent projects, edit project name/brief/repo path, manage Run Groups, and jump straight into Workspace comparisons.
- **Ideas & Notes (`#/p/{p}/idea`)**: Multi-board Thought Blocks (**Board / List / Lineage**) persisted in `projects/{p}/.visml-boards.md`, paired with a global/project Markdown tree, split reader, and live editor.
  - **Draft recovery**: Closing a card flushes edits without discarding the session. Unacknowledged content is stored in IndexedDB for same-tab reload recovery, scoped by data root, project and card. Reopen the card after a reload. Conflicting edits remain available for review. Disjoint field or line changes merge automatically, but stale accept/drop decisions require a fresh review. If browser storage is disabled, keep the tab open until saved.
  - **Human-in-the-loop review**: Idea cards surface structured **Hypothesis** & **Conclusion** fields with clickable `vis://` evidence pills, enter **Needs review** once linked runs complete, and support one-click **Accept & conclude** / **Drop** decisions with serialized CAS saves (combined frontmatter + Markdown body commit without losing edits typed while a save is in flight).
- **Workspace (`#/p/{p}/workspace/{metrics|rollouts|artifacts}`)**:
  - **Shared 4-layer Run Explorer**: Group/Working Set scope → multi-rule filter/group/sort → hover Eye visibility & Solo Focus → Checkbox batch actions.
  - **Metrics**: Auto-sectioned charts with SwanLab 16-color matte palette, drag-and-drop panel/section ordering, live-preview Panel Editor, inline summary tables, Seed Aggregate bands (adaptive display sampling with exact `peak_std` computed across all common observations in the selected range), cross-project `vis://` range/single-step jumps (selectors address logged internal `step` indices), and click-step jump to Rollouts.
  - **Rollouts**: Unified `Traces` (raw verbatim collapsible Trace Viewer + token heatmaps) and `Samples` (lazy-loaded collapsible multimodal tables backed by hot/cold split `samples-v2` sidecars) with row-centric side-by-side comparison and live snapshot paging.
  - **Artifacts**: Local model/dataset versions, aliases, sizes, and run input/output lineage.
- **Open in Tab**: Panels, tables, runs, traces, samples, and side-by-side comparisons open as self-contained URL tabs (`#/p/{p}/run/{r}`, `#/p/{p}/view/{kind}?...`) that survive browser refreshes.

---

## 5. Import, Backup, Bundles & Offline Run Moves

### Read-Only W&B Export & Import (requires `--extra vis-import`)

```sh
# Small/medium runs (JSON)
vis export-wandb ENTITY/PROJECT/RUN_ID --base-url https://api.wandb.ai --output /private/run.json
vis import llm-rl-math --file /private/run.json --dry-run
vis import llm-rl-math --file /private/run.json --verify

# Large runs (resumable streaming JSONL)
vis export-wandb ENTITY/PROJECT/RUN_ID --output /private/run.jsonl --jsonl
vis import-job create llm-rl-math --file /private/run.jsonl
vis import-job run llm-rl-math --id IMPORT_ID --batch-size 1000
```

### Offline Backup, Project Bundles, Garbage Collection & Cross-Project Moves

Stop `vis serve` and all training writers before running offline storage operations:

```sh
# Full data-root backup & atomic restore to a new directory
vis --data-dir ~/.vis-ml backup --output /private/visml-backup.tar
vis restore --file /private/visml-backup.tar --destination /private/restored-data

# Single-project portable bundle
vis --data-dir ~/.vis-ml export-project llm-rl-math --output /private/project.tar
vis import-project --file /private/project.tar --destination /private/new-root

# Offline garbage collection & SQLite freelist reclamation
vis --data-dir ~/.vis-ml gc --dry-run
vis --data-dir ~/.vis-ml gc llm-rl-math
vis --data-dir ~/.vis-ml gc --full-vacuum

# Offline cross-project run move & crash recovery
vis --data-dir ~/.vis-ml move-run SOURCE_PROJECT RUN_ID TARGET_PROJECT --offline
vis --data-dir ~/.vis-ml recover-moves
vis doctor --check-storage
```

- Backups exclude `.visml-cache/` (rebuilt automatically on demand).
- `vis gc` requires an idle data root (no active `vis serve`, no active SQLite writers, no pending run moves, and no unreplayed `inbox/` JSONL or episode spool batches). It scans **every** top-level project database before sweeping orphaned `media/`, `.visml-blobs/sha256/`, `.visml-resources/sha256/`, `artifacts/<project>/blobs/sha256/` (including `.partial.` uploads), and stale `.visml-cache/` sidecars—protecting Trackio native media, `vis.media`, multimodal episode media (`{"type": "media", "path": ...}`), `pending_uploads`, and cross-project borrowed media from `move-run`—then reclaims SQLite freelist pages via `PRAGMA incremental_vacuum` (or full `VACUUM` with `--full-vacuum`, which also rotates `vis_db_instance` and clears rollout sidecars so renumbered `rowid`s rebuild cleanly).
- Preview and execution return the same per-file `plan` format with paths, categories, sizes, decisions and reasons. Only `orphan` entries are deleted. GC checks physical identities as well as logical paths and run IDs. Network and unidentified filesystems support preview only. Keep the root idle throughout, including external file writers. Changes detected at preflight abort deletion. Deletion is irreversible.
- GC keeps files written by `trackio.save(project=...)` even before a project database exists. Native console logs remain under the source project while a move redirect identifies the run.
- Standalone project bundles include media referenced by moved episodes (inline, zlib-compressed, and CAS-externalized payloads); imported bundles validate borrowed media directly against the imported database without requiring the original source database. Keep the source media directory available until export completes.
- Run moves leave multi-hop `vis://` redirects and reserve deleted destination IDs to prevent silent reuse.
