import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { trackRuntimeErrors } from '../helpers';

/**
 * Browser-side large-project rendering performance & memory benchmark.
 *
 * Uses Playwright + Chrome DevTools Protocol (CDP Performance & HeapProfiler) +
 * requestAnimationFrame frame-time telemetry to benchmark:
 *   - Large project cold load (default: 52 runs x 24 metric panels x 200 steps)
 *   - Real-time live metric streaming frame drops (dt > 50ms) and p95 frame time
 *   - Scroll responsiveness across metric sections
 *   - JS heap size and post-GC heap growth
 *
 * Profiles:
 *   - default / "standard": 52 runs x 24 panels x 200 steps (full workstation benchmark)
 *   - VISML_PERF_PROFILE=ci: 28 runs x 18 panels x 120 steps (fast CI regression gate)
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..');
const pythonBin = process.platform === 'win32'
  ? path.join(repoRoot, '.venv', 'Scripts', 'python.exe')
  : path.join(repoRoot, '.venv', 'bin', 'python');

const profile = (process.env.VISML_PERF_PROFILE || 'standard').toLowerCase();
const NUM_RUNS = Number(process.env.VISML_PERF_RUNS || (profile === 'ci' ? 28 : 52));
const NUM_METRICS = Number(process.env.VISML_PERF_METRICS || (profile === 'ci' ? 18 : 24));
const NUM_STEPS = Number(process.env.VISML_PERF_STEPS || (profile === 'ci' ? 120 : 200));
const LIVE_TICKS = Number(process.env.VISML_PERF_LIVE_TICKS || (profile === 'ci' ? 8 : 12));

// Generous regression budgets that catch genuine render/memory blowups without CI flake
const MAX_LOAD_MS = Number(process.env.VISML_PERF_MAX_LOAD_MS || (profile === 'ci' ? 15_000 : 12_000));
const MAX_HEAP_MB = Number(process.env.VISML_PERF_MAX_HEAP_MB || 450);
const MAX_HEAP_GROWTH_MB = Number(process.env.VISML_PERF_MAX_HEAP_GROWTH_MB || 150);
const MAX_SEVERE_JANK_PCT = Number(process.env.VISML_PERF_MAX_JANK_PCT || 35);

const PROJECT = `perf-web-${profile}`;

let dataDir = '';
let scratch = '';

function writePy(source: string): string {
  const file = path.join(scratch, `perf-${Date.now()}-${Math.random().toString(36).slice(2)}.py`);
  fs.writeFileSync(file, source);
  return file;
}

function runPython(source: string) {
  const file = writePy(source);
  const res = spawnSync(pythonBin, [file], {
    env: { ...process.env, TRACKIO_DIR: dataDir, TRACKIO_STORAGE_MODE: 'sqlite', HF_HUB_OFFLINE: '1' },
    encoding: 'utf-8',
    timeout: 180_000,
  });
  if (res.status !== 0) throw new Error(`perf seeder failed (${res.status}):\n${res.stderr}\n${res.stdout}`);
}

function spawnPython(source: string, args: string[] = []): ChildProcess {
  const file = writePy(source);
  return spawn(pythonBin, [file, ...args], {
    env: { ...process.env, TRACKIO_DIR: dataDir, TRACKIO_STORAGE_MODE: 'sqlite', HF_HUB_OFFLINE: '1' },
    stdio: 'pipe',
  });
}

const SEED_LARGE = `
import math
from trackio.sqlite_storage import SQLiteStorage
from visml import layouts, series_cache, tracking

project = "${PROJECT}"
tracking.create_project(project, name="Frontend Perf Benchmark", primary_metric="train/metric_00")

sections = ["train", "eval", "system", "grad"]
metric_keys = [f"{sections[i % len(sections)]}/metric_{i:02d}" for i in range(${NUM_METRICS})]
steps = list(range(${NUM_STEPS}))

for r in range(${NUM_RUNS}):
    rid = f"run-{r:03d}"
    rows = []
    for s in steps:
        row = {"_step": s}
        for m_idx, mk in enumerate(metric_keys):
            row[mk] = round(1.5 * math.exp(-s / 80.0) + 0.1 * math.sin((s + r + m_idx) / 7.0) + m_idx * 0.02, 4)
        rows.append(row)
    SQLiteStorage.bulk_log(
        project,
        rid,
        rows,
        steps=steps,
        config={"seed": r % 5, "lr": 1e-4 * ((r % 4) + 1), "group_tag": f"g{r % 4}"},
        run_id=rid,
    )

# Explicitly raise max_runs above DEFAULT_MAX_RUNS (10) so all seeded + live runs are plotted simultaneously.
layouts.save_layout(
    project,
    {"panels": [], "max_runs": ${NUM_RUNS} + 5, "grid_cols": 4},
    0,
    name="runs",
)
tracking.catalog(project)
series_cache.flush()
`;

const LIVE_WRITER = `
import math, sys, time
from pathlib import Path
import trackio as wandb

sentinel = Path(sys.argv[1])
sections = ["train", "eval", "system", "grad"]
metric_keys = [f"{sections[i % len(sections)]}/metric_{i:02d}" for i in range(${NUM_METRICS})]

run = wandb.init(
    project="${PROJECT}",
    id="live-stream-run",
    name="live-stream-run",
    config={"seed": 99, "lr": 2e-4},
    auto_log_cpu=False,
    auto_log_gpu=False,
    settings=wandb.Settings(disable_git=True),
)
for s in range(${Math.max(400, LIVE_TICKS * 20)}):
    if sentinel.exists():
        break
    payload = {mk: round(0.8 + 0.15 * math.sin((s + idx) / 4.0), 4) for idx, mk in enumerate(metric_keys)}
    wandb.log(payload)
    run.flush()
    time.sleep(0.18)
run.finish()
`;

async function readCdpMetrics(cdp: Awaited<ReturnType<ReturnType<import('@playwright/test').Page['context']>['newCDPSession']>>) {
  const { metrics } = await cdp.send('Performance.getMetrics');
  const map = new Map(metrics.map(m => [m.name, m.value]));
  return {
    jsHeapUsedMB: Number(((map.get('JSHeapUsedSize') ?? 0) / (1024 * 1024)).toFixed(2)),
    jsHeapTotalMB: Number(((map.get('JSHeapTotalSize') ?? 0) / (1024 * 1024)).toFixed(2)),
    domNodes: Math.round(map.get('Nodes') ?? 0),
    layouts: Math.round(map.get('LayoutCount') ?? 0),
  };
}

test.describe('Frontend large-project rendering & live-refresh performance benchmark', () => {
  test.beforeAll(async ({ request }) => {
    const diag = await (await request.get('/api/vis/v1/diagnostics')).json();
    dataDir = diag.data_dir;
    expect(dataDir).toBeTruthy();
    scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'visml-web-perf-'));
    runPython(SEED_LARGE);
  });

  test.afterAll(() => {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  });

  test('measures cold load, live WS refresh frame-drops, scroll jank, and post-GC JS heap on large multi-run workspace', async ({ page, request }) => {
    const errors = trackRuntimeErrors(page);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('HeapProfiler.enable');

    // 1. Cold load timing for large project — track max distinct runs actually queried per chart
    const queriedRunIds = new Set<string>();
    page.on('request', req => {
      if (req.url().includes(`/projects/${PROJECT}/metrics/query`) && req.method() === 'POST') {
        try {
          const body = req.postDataJSON() as { run_ids?: string[] } | null;
          for (const rid of body?.run_ids ?? []) queriedRunIds.add(rid);
        } catch {
          // ignore non-JSON
        }
      }
    });

    const t0 = Date.now();
    await page.goto(`/#/p/${PROJECT}/workspace/metrics`);
    await expect(page.locator('canvas').first()).toBeVisible({ timeout: MAX_LOAD_MS });
    // Wait until at least 6 metric canvases are painted on the first viewport (4-col layout)
    await expect.poll(async () => page.locator('canvas').count(), { timeout: MAX_LOAD_MS }).toBeGreaterThanOrEqual(6);
    await expect.poll(() => queriedRunIds.size, { timeout: MAX_LOAD_MS }).toBeGreaterThanOrEqual(NUM_RUNS);
    await page.waitForTimeout(400);
    const loadMs = Date.now() - t0;

    await cdp.send('HeapProfiler.collectGarbage');
    const baselineMem = await readCdpMetrics(cdp);

    // 2. Start live SDK writer and install rAF frame-time sampler in the browser
    const sentinel = path.join(scratch, `stop-${Date.now()}`);
    const writer = spawnPython(LIVE_WRITER, [sentinel]);
    try {
      await expect.poll(
        async () => (await request.get(`/api/vis/v1/projects/${PROJECT}/runs/live-stream-run`)).status(),
        { timeout: 20_000 },
      ).toBe(200);

      await page.evaluate(() => {
        const w = window as unknown as {
          __perfFrames?: number[];
          __perfRunning?: boolean;
        };
        w.__perfFrames = [];
        w.__perfRunning = true;
        let last = performance.now();
        const tick = (now: number) => {
          w.__perfFrames!.push(now - last);
          last = now;
          if (w.__perfRunning) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });

      // Position cursor over the metrics canvas pane so wheel events genuinely scroll the panels
      const firstCanvasBox = await page.locator('canvas').first().boundingBox();
      if (firstCanvasBox) {
        await page.mouse.move(firstCanvasBox.x + firstCanvasBox.width / 2, firstCanvasBox.y + firstCanvasBox.height / 2);
      }

      // Scroll through metric sections while live updates stream in
      for (let step = 0; step < 5; step++) {
        await page.mouse.wheel(0, 420);
        await page.waitForTimeout(350);
      }
      const maxScrolled = await page.evaluate(() => {
        const scrollers = Array.from(document.querySelectorAll<HTMLElement>('main, div')).filter(
          el => el.scrollHeight > el.clientHeight + 40 && el.scrollTop > 0,
        );
        return scrollers.reduce((best, el) => Math.max(best, el.scrollTop), 0);
      });
      for (let step = 0; step < 5; step++) {
        await page.mouse.wheel(0, -420);
        await page.waitForTimeout(350);
      }

      const frameStats = await page.evaluate(() => {
        const w = window as unknown as { __perfFrames?: number[]; __perfRunning?: boolean };
        w.__perfRunning = false;
        const deltas = (w.__perfFrames ?? []).slice(2); // skip initial warm frame
        const sorted = [...deltas].sort((a, b) => a - b);
        const pct = (p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0;
        const dropped50 = deltas.filter(d => d > 50).length;
        const severe100 = deltas.filter(d => d > 100).length;
        const totalMs = deltas.reduce((a, b) => a + b, 0);
        return {
          frames: deltas.length,
          p50Ms: Number(pct(0.5).toFixed(2)),
          p95Ms: Number(pct(0.95).toFixed(2)),
          maxMs: Number((sorted.at(-1) ?? 0).toFixed(2)),
          dropped50Pct: Number((deltas.length ? (dropped50 / deltas.length) * 100 : 0).toFixed(2)),
          severe100Pct: Number((deltas.length ? (severe100 / deltas.length) * 100 : 0).toFixed(2)),
          effectiveFps: Number((totalMs > 0 ? (deltas.length / totalMs) * 1000 : 0).toFixed(1)),
        };
      });

      fs.writeFileSync(sentinel, '1');
      if (writer.exitCode === null && writer.signalCode === null) {
        await new Promise<void>(resolve => writer.once('exit', () => resolve()));
      }
      expect(writer.exitCode, 'Live writer exited unexpectedly').toBe(0);

      await cdp.send('HeapProfiler.collectGarbage');
      const postMem = await readCdpMetrics(cdp);
      const heapGrowthMB = Number((postMem.jsHeapUsedMB - baselineMem.jsHeapUsedMB).toFixed(2));

      const report = {
        profile,
        workload: { runs: NUM_RUNS, queriedRuns: queriedRunIds.size, metrics: NUM_METRICS, steps: NUM_STEPS, liveTicks: LIVE_TICKS },
        loadMs,
        maxScrolledPx: Math.round(maxScrolled),
        baselineMem,
        postMem,
        heapGrowthMB,
        frameStats,
        budgets: { MAX_LOAD_MS, MAX_HEAP_MB, MAX_HEAP_GROWTH_MB, MAX_SEVERE_JANK_PCT },
      };
      console.log('VISML_WEB_PERF_REPORT=' + JSON.stringify(report));

      const outFile = process.env.VISML_PERF_OUT;
      if (outFile) {
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
      }

      // Enforce hard regression budgets
      expect(queriedRunIds.size, 'All seeded runs must be queried, not capped by DEFAULT_MAX_RUNS').toBeGreaterThanOrEqual(NUM_RUNS);
      expect(maxScrolled, 'Metrics pane should have scrolled during live-stream stress').toBeGreaterThan(0);
      expect(loadMs, `Cold load exceeded budget: ${loadMs}ms > ${MAX_LOAD_MS}ms`).toBeLessThan(MAX_LOAD_MS);
      expect(postMem.jsHeapUsedMB, `JS heap exceeded budget: ${postMem.jsHeapUsedMB}MB > ${MAX_HEAP_MB}MB`).toBeLessThan(MAX_HEAP_MB);
      expect(heapGrowthMB, `Post-GC heap growth exceeded budget: ${heapGrowthMB}MB > ${MAX_HEAP_GROWTH_MB}MB`).toBeLessThan(MAX_HEAP_GROWTH_MB);
      expect(frameStats.frames).toBeGreaterThan(20);
      expect(frameStats.severe100Pct, `Severe frame drops (>100ms) exceeded budget: ${frameStats.severe100Pct}%`).toBeLessThan(MAX_SEVERE_JANK_PCT);
    } finally {
      if (writer.exitCode === null && writer.signalCode === null) {
        fs.writeFileSync(sentinel, '1');
        writer.kill();
      }
    }

    errors.assertClean();
  });
});
