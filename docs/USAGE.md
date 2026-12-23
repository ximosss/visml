# Vis-ML Usage & Operations Guide

## 1. Starting the Server & Notebook UI

Experiment data is stored in `~/.vis-ml/` by default. Override it via `TRACKIO_DIR` or `vis --data-dir PATH` **before** importing the Python SDK.

```sh
# Check local environment and start the single-process server (127.0.0.1:7861)
.venv/bin/vis doctor
.venv/bin/vis serve

# Hot-reload development mode (isolated to .local/data)
make dev        # backend
make dev-web    # Notebook UI in a separate terminal
```

- `vis serve` runs a single-worker Starlette ASGI server (`service.lock`), hosts the built Notebook UI directly at `http://127.0.0.1:7861/` (resolved from `VISML_WEB_DIST`, source `web/dist`, or packaged `visml/_web_dist`), and exposes `/api/vis/v1/health`, `/api/vis/v1/schema`, and `/api/vis/v1/diagnostics`.
- **Storage placement**: Place `TRACKIO_DIR` on local SSD/NVMe rather than NFS/Lustre/GPFS/FUSE. When a network filesystem is detected, Vis-ML automatically disables SQLite mmap (`PRAGMA mmap_size=0`, also configurable via `TRACKIO_SQLITE_MMAP_SIZE=0`) and warns in `vis doctor`, though SQLite WAL shared memory (`-shm`) still works best on local disks.
- **Remote access**: `vis serve` enforces loopback `Host`/`Origin` checks with no local token. Forward the port over SSH (`ssh -L 7861:127.0.0.1:7861 ...`) or place an authenticated reverse proxy (with WebSocket support) in front of `/api/vis/v1`.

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

- Supports stable run IDs, `resume="allow"|"must"|"never"`, config updates, summary reducers (`min`/`max`/`mean`/`last`/`none`), `commit=False` accumulation, `finish(exit_code=...)`, `disabled` mode, `trackio.Table`, `Image`/`Audio`/`Video`, and `Trace`.
- Provenance automatically records command, Git commit, dirty status, and a bounded diff (`Settings(disable_git=True)` disables it). Avoid logging secrets in configs, commands, or diffs.
- Call `run.flush()` to wait for the background writer; inspect `run.write_failures` or `run.last_persisted_step`. Transient SQLite write failures fall back to `<data_dir>/inbox/` JSONL fragments and are replayed automatically by `vis serve`.

### Process Console Capture

```sh
.venv/bin/vis run --project llm-rl-math --id exp-002 -- python train.py
.venv/bin/vis console llm-rl-math exp-002 --stream stderr --limit 65536
```

### Local Multiprocess Recording (`shared` Mode)

Multiple local POSIX processes can record into the same run ID without a running server:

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

- Secondary processes pass the same `project` and `id` with distinct `x_label` and `x_primary=False`; designate one finisher with `x_update_finish_state=True`.
- `x_primary` owns canonical config and run name; terminal status settles only once all registered producers exit. Explicit `log(step=...)` and cross-machine SQLite WAL sharing are not supported.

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

- **Message schema**: Each entry in `messages` has exact keys `{"turn", "role", "content"}` ordered by non-decreasing nonnegative integer `turn`, with `role` in `{"system", "user", "assistant", "tool"}` and `content` as either a string or a list of `{"type": "text", "text": ...}` / `{"type": "media", "kind": ..., "path"|"resource_id": ...}` parts.
- **Durability & limits**: Batches are validated on the calling thread, spooled atomically to `<data_dir>/inbox/episodes/` (`durable=True` by default), and replayed idempotently on restart (`visml.replay_episode_spool()`). Limits: 256 episodes / 64 MiB per batch; 16 MB / 131,072 tokens / 64 numeric streams per episode.
- **Unified Rollouts view**: Native `trackio.Trace` records appear alongside episodes under Rollouts → `Traces`; `trackio.Table` and media logs appear under Rollouts → `Samples` (compact summary tables also render inline in `Metrics`).

---

## 3. CLI & Coding Agent Integration

`vis` connects to `VISML_URL` (default `http://127.0.0.1:7861`), and core commands support `--offline` (with optional `--data-dir`) when no server is running.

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

# Markdown Notes & Ideas (auto-committed to local Git)
vis note list --project llm-rl-math
vis note write --path projects/llm-rl-math/notes/findings.md --file findings.md
vis idea list llm-rl-math
vis idea lineage llm-rl-math
vis idea create llm-rl-math --file idea.json
vis idea update llm-rl-math --file update.json
```

Coding agents use [`.agents/skills/visml/SKILL.md`](../.agents/skills/visml/SKILL.md) (also bundled at `visml/skill/SKILL.md`) to discover these commands and write findings directly into `<data_dir>/notes/`.

---

## 4. Notebook UI Guide

- **FrontPage & Overview**: Switch recent projects, edit project metadata (name, brief, repo path, primary metric, target, baseline), manage Run Groups, and jump straight into Workspace views.
- **Ideas & Notes (`#/p/{p}/idea`)**:
  - Multi-board Idea cards (**Board / List / Lineage**) paired with a global/project Markdown tree, image asset browser, split reader, and live KaTeX-enabled editor.
  - **Review workflow**: Cards track structured **Hypothesis** and **Conclusion** fields with clickable `vis://` evidence pills. When linked runs complete, cards enter **Needs review** so you can verify evidence and **Accept & conclude** or **Drop** in one click.
  - **Safe draft recovery**: Unsaved card edits flush automatically on close and persist in browser IndexedDB for same-tab reload recovery (scoped per data root, project, and card). Concurrent edits to disjoint fields merge automatically; conflicting changes or stale review decisions are surfaced for manual resolution rather than silently overwritten.
- **Workspace (`#/p/{p}/workspace/{metrics|rollouts|artifacts}`)**:
  - **Run Explorer**: Filter, group, sort, toggle hover visibility / solo focus, and run batch actions across runs and groups.
  - **Metrics**: Auto-sectioned curves with a 16-color matte palette, drag-and-drop layout ordering, live-preview panel editor, inline summary tables, range-aligned seed aggregation bands (exact statistics computed across all common observations in range before display downsampling), `vis://` metric evidence jumps, and click-step jumps to Rollouts.
  - **Rollouts**: Unified `Traces` (verbatim collapsible message/tool viewer + token heatmaps) and `Samples` (indexed multimodal tables) with side-by-side row comparison and append-stable live paging.
  - **Artifacts**: Local model and dataset versions, aliases, sizes, and run input/output lineage.
- **Open in Tab**: Panels, tables, runs, traces, samples, and comparisons can be opened in self-contained URL tabs (`#/p/{p}/run/{r}`, `#/p/{p}/view/{kind}?...`) that survive browser refreshes.

---

## 5. Import, Backup, Bundles, GC & Run Moves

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

### Offline Storage Operations

Stop `vis serve` and all training writers before running offline maintenance commands:

```sh
# Full data-root backup & atomic restore to a new directory
vis --data-dir ~/.vis-ml backup --output /private/visml-backup.tar
vis restore --file /private/visml-backup.tar --destination /private/restored-data

# Portable single-project bundle
vis --data-dir ~/.vis-ml export-project llm-rl-math --output /private/project.tar
vis import-project --file /private/project.tar --destination /private/new-root

# Offline garbage collection & SQLite page reclamation
vis --data-dir ~/.vis-ml gc --dry-run
vis --data-dir ~/.vis-ml gc llm-rl-math
vis --data-dir ~/.vis-ml gc --full-vacuum

# Offline cross-project run move & crash recovery
vis --data-dir ~/.vis-ml move-run SOURCE_PROJECT RUN_ID TARGET_PROJECT --offline
vis --data-dir ~/.vis-ml recover-moves
vis doctor --check-storage
```

**Operational guarantees & caveats:**

- **Backups & project bundles**: Whole-root backups exclude disposable `.visml-cache/` sidecars (rebuilt on demand). Project bundles package all project media—including media referenced by moved runs and episodes—so imported projects are self-contained without requiring the original source database. Keep source media intact until export completes.
- **Offline garbage collection (`vis gc`)**:
  - Requires an idle data root (no active `vis serve`, writers, pending run moves, or unreplayed `inbox/` items) and scans every project database before removing unreferenced media, episode blobs, resources, artifact blobs, or stale caches.
  - Protects `trackio.save()` files (even before a project DB exists), pending uploads, console logs for moved runs, and cross-project borrowed media.
  - `--dry-run` and execution return the same per-file `plan` (`keep` vs `orphan`); only `orphan` entries are deleted, and preflight change detection aborts deletion if external modifications occur. Network or unidentified filesystems support `--dry-run` preview only. Deletion is irreversible.
  - Reclaims SQLite freelist pages via incremental vacuum by default, or full `VACUUM` with `--full-vacuum` (which also invalidates rollout sidecars so they rebuild cleanly).
- **Cross-project run moves**: Leave `vis://` redirects (including multi-hop chains) and reserve moved destination IDs to prevent accidental reuse.
