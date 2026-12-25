# 1-Hour Real GPU Soak Test Report

This report summarizes the final 1-hour real-GPU soak verification of Vis-ML (commit `99e0719`) and the progression across the optimization series (`3a85b3c`..`99e0719`).

> **Verdict: PASS (`passed: true`)** — All 5 concurrent GPU/DDP training workers completed cleanly (`returncode=0`), `PRAGMA integrity_check` returned `ok`, zero HTTP/WebSocket/browser errors occurred across the full hour (`69,514` stress-client requests + `34,532` browser metric queries), SQLite WAL stayed bounded at `0.29 MB` average / `3.04 MB` peak, `vis serve` RSS plateaued at `336 MB` (`351 MB` peak), and the live Chromium dashboard sustained `57.7 FPS` with `0.00%` severe frame drops (`>100 ms`).

---

## 1. Test Environment & Workload

### Hardware & Runtime

| Component | Specification |
|---|---|
| OS / Kernel | Linux `6.8.0-138-generic` |
| CPU / RAM | 12 vCPUs, 31 GiB RAM, local disk |
| GPU | NVIDIA GeForce RTX 4060 (8,188 MiB VRAM, Driver `580.173.02`) |
| Server | Deployed `vis serve --host 127.0.0.1 --port 7861` (`trackio 0.45.1+visml.1.0.0`) |
| Frontend | Production `web/dist` served via `vite preview --host 127.0.0.1 --port 5173` |

### Concurrent 1-Hour Workload (`duration = 3,609.9 s`)

The soak exercised a real project populated with 12 seeded baseline runs plus 5 concurrent training processes writing simultaneously into SQLite WAL while both an async API/WS stress client and a headless Chromium tab watched the live workspace:

1. **`gpu-transformer-bf16`** — Real PyTorch BF16 Transformer training on CUDA (`~90.7k tok/s`), logging scalars, 11 checkpoints, RL episodes, tables, PNG images, and live NVML GPU + `psutil` CPU hardware telemetry (`auto_log_gpu=True`, `auto_log_cpu=True`).
2. **`gpu-convnet-amp`** — Real PyTorch FP16 AMP ConvNet training on CUDA, logging scalars and PNG images.
3. **`ddp-shared-3r` (`r0`, `r1`, `r2`)** — 3 concurrent rank processes writing into a single shared run (`write_mode="shared"`) under multi-process SQLite WAL contention.
4. **Async HTTP + WebSocket Client** — Continuously queried 12 endpoints (`metrics_query` on 9 runs × 4 keys with `smooth=0.6`, `overview`, `runs_query`, `metrics_catalog`, `tables_catalog`, `tables_query`, `episodes_query`, `artifacts`, `logs`, `perf_metrics_query`, `health`, and concurrent reads against an existing real project) alongside 3 live WebSocket subscribers.
5. **Headless Chromium Live Monitor** — Held the live `/workspace/metrics` page open for `3,590 s` (7 ECharts canvases rendering live WebSocket-driven updates) while collecting `requestAnimationFrame` cadence, post-GC JS heap, DOM node count, console/page errors, and failed network requests via CDP.

---

## 2. Final Round Results (`99e0719`)

### 2.1 Training Workers & Persistence

| Worker | Exit Code | Logged Work |
|---|---:|---|
| `gpu-transformer-bf16` | `0` | `79,211` steps · `11` checkpoints · `5,280` episodes · `3,168` tables · `3,168` images |
| `gpu-convnet-amp` | `0` | `78,959` steps |
| `ddp-shared-3r` (`r0` / `r1` / `r2`) | `0` / `0` / `0` | `27,138` steps per rank (`81,414` rank-steps combined) |

- **GPU utilization**: `86.5%` average, `98%` peak, `2,072.9 MiB` peak VRAM, `58 °C` max temperature.
- **SQLite integrity**: `PRAGMA integrity_check = ok`, `journal_mode = wal`, final DB size `272.27 MB`, final WAL `0.0 MB` (`-shm` `0.031 MB`).
- **WAL growth across 1,799 samples (2 s cadence)**: average `0.289 MB`, median `0.153 MB`, p95 `1.057 MB`, **peak `3.041 MB`**, final `0.0 MB`.
- **Telemetry persisted**: `37` metric keys, `5,280` episodes, `20` NVML GPU keys (`515` sampled rows) + `21` `psutil` CPU keys (`485` sampled rows) verified in SQLite.

### 2.2 Backend HTTP & WebSocket Performance

Stress-client totals: **`69,514` requests, `0` errors (`0` 4xx, `0` 5xx, `0` timeouts)**.

| Endpoint | Count | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|---:|
| `metrics_query` (9 runs × 4 keys, `smooth=0.6`) | 6,741 | 347.18 | 750.40 | 1,008.50 | 1,453.82 |
| `overview` | 6,741 | 351.68 | 824.35 | 1,064.88 | 1,897.28 |
| `real_project_overview` | 1,058 | 328.35 | 882.65 | 1,085.75 | 1,277.57 |
| `tables_catalog` | 6,739 | 57.61 | 331.13 | 509.91 | 1,161.01 |
| `tables_query` | 6,739 | 44.80 | 245.55 | 394.59 | 807.65 |
| `metrics_catalog` | 6,741 | 51.30 | 300.73 | 486.88 | 1,140.44 |
| `logs` | 6,739 | 54.91 | 232.54 | 341.18 | 821.25 |
| `episodes_query` | 6,739 | 41.97 | 279.52 | 388.02 | 980.46 |
| `runs_query` | 6,741 | 37.86 | 200.24 | 293.34 | 728.77 |
| `perf_metrics_query` | 6,739 | 36.56 | 123.67 | 167.35 | 283.72 |
| `artifacts` | 6,739 | 15.84 | 89.69 | 128.92 | 230.46 |
| `health` | 1,058 | 4.67 | 23.05 | 41.94 | 65.58 |

- **WebSocket (`3` concurrent connections)**: `36,525` `metrics_changed` events, `6,552` `workspace_changed` events, first-event latency p95 `67.46 ms`, **`0` WS errors**.

### 2.3 Server Resource Stability

| Process | Metric | Baseline | Average | Peak | Final |
|---|---|---:|---:|---:|---:|
| `vis serve` | RSS (MB) | 113.90 | 292.30 | 351.46 | 336.35 |
| `vis serve` | Open FDs | 17 | — | 75 | 18 |
| `vis serve` | Threads | 21 | — | — | 32 |
| `vite preview` | RSS (MB) | 129.26 | — | — | 143.57 |
| `vite preview` | Open FDs | 22 | — | — | 24 |

### 2.4 Live Browser Rendering & Memory (`3,590 s`)

| Browser Metric | Result |
|---|---|
| Cold load time | `2,335 ms` (`7` live canvases) |
| Live traffic handled | `34,532` `metrics/query` requests · `14,513` WebSocket frames |
| Frame rate (`207,369` frames) | **`57.7 FPS`** (`p50 = 16.7 ms`, `p95 = 16.8 ms`, `max = 116.7 ms`) |
| Frame drops | `0.39%` `>50 ms` · **`0.00%` severe (`>100 ms`)** |
| Post-GC JS Heap Used | `16.68 MB` → `28.41 MB` (`+11.73 MB` over 1 hour, stable sawtooth) |
| DOM Nodes | `1,614` → `1,616` (`+2` nodes, no leak) |
| Console / Page / Failed Requests | `0` / `0` / `0` |

---

## 3. Optimization Progression Across Soak Rounds

| Metric | Round 2 (`3a85b3c` + UI) | Round 3 (`a5fdfdb`) | Round 4 (`99e0719`) | Improvement (R2 → R4) |
|---|---:|---:|---:|---:|
| Soak Result | Fail (timeouts) | Fail (late timeouts) | **PASS** | — |
| Stress Client Requests | 16,743 | 25,380 | **69,514** | **4.15× throughput** |
| HTTP Timeouts / Errors | 275 | 84 | **0** | **100% eliminated** |
| `metrics_query` p50 | 1,528.64 ms | 1,120.80 ms | **347.18 ms** | **4.4× faster** |
| `metrics_query` p95 | 11,827.16 ms | 11,603.10 ms | **750.40 ms** | **15.8× faster** |
| `metrics_query` max | 14,980.89 ms | 14,940.13 ms | **1,453.82 ms** | **10.3× lower** |
| SQLite WAL Avg / Peak | 105.86 / 1,045.96 MB | 92.56 / 1,045.94 MB | **0.29 / 3.04 MB** | **344× lower peak** |
| `vis serve` RSS Peak / Final | 809.40 / 772.62 MB | 734.55 / 654.57 MB | **351.46 / 336.35 MB** | **2.3× lower RSS** |
| Browser FPS / `>100 ms` Drops | 54.5 FPS / 0.15% | 57.3 FPS / 0.00% | **57.7 FPS / 0.00%** | Smooth 60 Hz pacing |

### Root Causes Fixed in This Series

1. **`3a85b3c` — WAL Checkpoint Starvation & Active-WAL Read Safety** ([storage.py](../visml/storage.py), [app_runtime.py](../visml/app_runtime.py), [query_cache.py](../visml/query_cache.py))
   - Added `_WalReadGate` + periodic `maybe_checkpoint_wal()` inside `poll_inbox_once()`, guarded by `admission()` and `?mode=rw` URI so continuous concurrent readers no longer starve `TRUNCATE` checkpoints.
   - Defaulted SQLite `PRAGMA mmap_size=0` (opt-in via `TRACKIO_SQLITE_MMAP_SIZE`) to prevent transient `SQLITE_CORRUPT` reads under multi-process active WAL writes, and switched sidecar change detection to `stat`-only to preserve POSIX `fcntl` locks.
2. **`7b69a96` & `6d5baef` — Live-Refresh UI Flicker Elimination** ([useWorkspaceMetrics.ts](../web/src/features/runs/useWorkspaceMetrics.ts), [RunsExpandedModals.tsx](../web/src/features/runs/RunsExpandedModals.tsx), [RunsSectionList.tsx](../web/src/features/runs/RunsSectionList.tsx))
   - Separated cold initial loading from live background refreshes (`envSettled` + debounced `Syncing…` indicator: `400 ms` cold / `2,500 ms` live stall / `500 ms` minimum visibility) and fixed modal/focus-tab height placeholders so live updates cause zero layout shift or `Loading…` flicker.
3. **`a5fdfdb` — Vectorized Columnar Query Hot Path & Singleflight Coalescing** ([metric_projection.py](../visml/metric_projection.py), [tracking.py](../visml/tracking.py), [columnar.py](../visml/columnar.py))
   - Replaced scalar Python EMA/min-max downsampling with exact 2-level NumPy chunked EMA (`<1e-14` parity) and vectorized min-max bucketing.
   - Enabled columnar reads for `shared` multi-producer runs (`has_producers=True`) with lazy indexed `lookup_producers()` for only the downsampled output points, moved chunk decompression/smoothing outside the readonly SQLite lease, and added per-snapshot singleflight coalescing (`_METRIC_QUERY_INFLIGHT`).
4. **`99e0719` — Bounded Live Tails Past Batch 256** ([columnar.py](../visml/columnar.py))
   - Fixed a live-training cliff where small (`<16`-row) flushes past `chunk_batches == 256` permanently bypassed write-time chunking while `BackgroundMaterializer` yielded to foreground readers, allowing unchunked tails to grow to tens of thousands of rows.
   - `append_batch()` now coalesces deferred tails into dense `256..2048`-row chunks every 256 rows via an index-only `OFFSET 255` check, bounding unchunked tails to `<256` rows indefinitely.

---

## 4. Scope & Operational Notes

- This validation targets Vis-ML's supported deployment model: a single-user local workstation on local disk (`127.0.0.1`). Multi-host NFS/FUSE shared SQLite WAL mounts remain unsupported.
- For daily live monitoring with many runs, keeping the default `Max runs` cap (or grouping runs) keeps Canvas frame budgets comfortably inside 60 FPS; manually raising `Max runs` to `100–200` ungrouped concurrent live curves remains browser Canvas-bound.
- See [DEVELOPMENT.md](DEVELOPMENT.md) for the offline CI performance guards (`make benchmark-ci`, `make benchmark-web`) and the opt-in real-training harness (`make test-real-env`).
