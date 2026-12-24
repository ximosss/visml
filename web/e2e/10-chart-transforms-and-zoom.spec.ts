import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { trackRuntimeErrors } from './helpers';

/**
 * Ground-truth browser E2E for chart display transforms & zoom:
 * 1. Log Y scale with negative, zero, and multi-decade positive values
 * 2. Frontend smoothing (EMA, Running average, Gaussian) vs exact mathematical truth + Outlier clipping
 * 3. Client drag-zoom + server-side range zoom triggering high-resolution re-query
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const pythonBin = process.platform === 'win32'
  ? path.join(repoRoot, '.venv', 'Scripts', 'python.exe')
  : path.join(repoRoot, '.venv', 'bin', 'python');

const PROJECT_TRANSFORMS = 'ui-transforms';
const PROJECT_ZOOM = 'ui-zoom';

let dataDir = '';
let scratch = '';

function runPython(source: string) {
  const file = path.join(scratch, `w-${Date.now()}-${Math.random().toString(36).slice(2)}.py`);
  fs.writeFileSync(file, source);
  const res = spawnSync(pythonBin, [file], {
    env: { ...process.env, TRACKIO_DIR: dataDir, TRACKIO_STORAGE_MODE: 'sqlite', HF_HUB_OFFLINE: '1' },
    encoding: 'utf-8',
    timeout: 120_000,
  });
  if (res.status !== 0) throw new Error(`writer failed (${res.status}):\n${res.stderr}\n${res.stdout}`);
}

const SEED_TRANSFORMS = `
import trackio as wandb

run = wandb.init(
    project="${PROJECT_TRANSFORMS}",
    id="tf-run",
    name="tf-run",
    auto_log_cpu=False,
    auto_log_gpu=False,
    settings=wandb.Settings(disable_git=True),
)
# 1. Log scale series: includes negative, zero, and 5 orders of magnitude of positive values
log_vals = [-5.0, -0.25, 0.0, 0.001, 0.01, 0.1, 1.0, 10.0, 100.0]
for s in range(60):
    posneg = log_vals[s] if s < len(log_vals) else (10.0 ** ((s % 5) - 2))
    noisy = 3.0 if s % 2 == 0 else 1.0
    spike = 1000.0 if s == 25 else (1.0 + s * 0.01)
    wandb.log({
        "scale/posneg": posneg,
        "smooth/noisy": noisy,
        "outlier/spike": spike,
    })
run.finish()
`;

const SEED_ZOOM = `
import trackio as wandb

run = wandb.init(
    project="${PROJECT_ZOOM}",
    id="zoom-long",
    name="zoom-long",
    auto_log_cpu=False,
    auto_log_gpu=False,
    settings=wandb.Settings(disable_git=True),
)
# 4000 steps: flat baseline 0.2 except a sharp local spike at steps [2000..2020] peaking at 1.0 at step 2020
for s in range(4000):
    if 2000 <= s <= 2020:
        val = 0.2 + 0.04 * (s - 2000)
    else:
        val = 0.2
    wandb.log({"zoom/wave": round(val, 6)})
run.finish()
`;

function fmt4(v: number): string {
  return Number(v.toFixed(4)).toString();
}

/** Independent mathematical reference matching web/src/lib/panelBank.ts::applySeriesSmoothing. */
function referenceSmooth(raw: number[], amount: number, method: 'ema' | 'running_avg' | 'gaussian'): number[] {
  if (method === 'ema') {
    let acc = 0;
    let weight = 0;
    return raw.map((y, i) => {
      const decay = i === 0 ? amount : Math.pow(amount, 1);
      acc = acc * decay + y * (1 - decay);
      weight = weight * decay + (1 - decay);
      return weight > 0 ? acc / weight : y;
    });
  }
  const radius = Math.max(1, Math.round(amount * Math.min(40, Math.max(4, raw.length * 0.25))));
  if (method === 'running_avg') {
    return raw.map((_, i) => {
      const lo = Math.max(0, i - radius);
      const hi = Math.min(raw.length - 1, i + radius);
      let sum = 0;
      for (let j = lo; j <= hi; j++) sum += raw[j];
      return sum / (hi - lo + 1);
    });
  }
  const sigma = Math.max(0.5, radius / 2);
  const twoSigmaSq = 2 * sigma * sigma;
  return raw.map((_, i) => {
    const lo = Math.max(0, i - radius);
    const hi = Math.min(raw.length - 1, i + radius);
    let wSum = 0;
    let wTotal = 0;
    for (let j = lo; j <= hi; j++) {
      const d = j - i;
      const w = Math.exp(-(d * d) / twoSigmaSq);
      wSum += raw[j] * w;
      wTotal += w;
    }
    return wTotal > 0 ? wSum / wTotal : raw[i];
  });
}

async function readTooltip(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const nodes = Array.from(document.body.children) as HTMLElement[];
    const tip = nodes.find(n => n.style.zIndex === '9999999' && n.style.display !== 'none' && n.innerText.includes(' · '));
    return tip ? tip.innerText : null;
  });
}

async function sweepChart(page: Page, canvasIndex = 0, samples = 45): Promise<Map<number, { value: string; rawText: string }>> {
  const canvas = page.locator('canvas').nth(canvasIndex);
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  if (!box) throw new Error('canvas has no layout box');
  const seen = new Map<number, { value: string; rawText: string }>();
  for (let i = 0; i <= samples; i++) {
    const x = box.x + box.width * (0.08 + 0.88 * (i / samples));
    await page.mouse.move(x, box.y + box.height * 0.45);
    await page.waitForTimeout(25);
    const text = await readTooltip(page);
    if (!text) continue;
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    const header = lines[0]?.match(/·\s*([\d.,]+)$/);
    if (!header) continue;
    const step = Number(header[1].replace(/,/g, ''));
    // When smoothing is active, line renders "<smoothed>(<raw>)" — strip parenthesized raw suffix
    const dataLine = lines[lines.length - 1] ?? '';
    const tokens = dataLine.replace(/\([^)]*\)/g, '').trim().split(/\s+/);
    const value = tokens[tokens.length - 1] ?? '';
    seen.set(step, { value, rawText: text });
  }
  return seen;
}

async function openSettingsPopover(page: Page) {
  const btn = page.getByRole('button', { name: 'Settings', exact: true });
  if ((await btn.getAttribute('aria-expanded')) !== 'true') {
    await btn.click();
  }
  await expect(btn).toHaveAttribute('aria-expanded', 'true');
  return page.locator('[data-radix-popper-content-wrapper]').last();
}

async function closeSettingsPopover(page: Page) {
  const btn = page.getByRole('button', { name: 'Settings', exact: true });
  if ((await btn.getAttribute('aria-expanded')) === 'true') {
    await btn.click();
    await expect(btn).toHaveAttribute('aria-expanded', 'false');
  }
}

async function canvasSnapshot(page: Page, canvasIndex = 0): Promise<{ nonEmptyPixels: number; upperPlotPixels: number; dataUrl: string }> {
  return page.locator('canvas').nth(canvasIndex).evaluate((el: HTMLCanvasElement) => {
    const ctx = el.getContext('2d');
    if (!ctx) return { nonEmptyPixels: 0, upperPlotPixels: 0, dataUrl: '' };
    const { data, width, height } = ctx.getImageData(0, 0, el.width, el.height);
    let nonEmptyPixels = 0;
    let upperPlotPixels = 0;
    const xStart = Math.floor(width * 0.15);
    const xEnd = Math.floor(width * 0.92);
    const yStart = Math.floor(height * 0.12);
    const yMid = Math.floor(height * 0.55);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        if (data[idx + 3] > 0) {
          nonEmptyPixels++;
          // Colored curve stroke pixels (not near-gray axis/grid lines) in upper plot area
          const maxC = Math.max(data[idx], data[idx + 1], data[idx + 2]);
          const minC = Math.min(data[idx], data[idx + 1], data[idx + 2]);
          if (x >= xStart && x <= xEnd && y >= yStart && y <= yMid && (maxC - minC) > 35) {
            upperPlotPixels++;
          }
        }
      }
    }
    return { nonEmptyPixels, upperPlotPixels, dataUrl: el.toDataURL('image/png') };
  });
}

test.describe('Chart transforms, smoothing, outliers & high-res zoom E2E', () => {
  test.beforeAll(async ({ request }) => {
    const diag = await (await request.get('/api/vis/v1/diagnostics')).json();
    dataDir = diag.data_dir;
    expect(dataDir).toBeTruthy();
    scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'visml-e2e-tf-'));
    if ((await request.get(`/api/vis/v1/projects/${PROJECT_TRANSFORMS}/runs/tf-run`)).status() !== 200) {
      runPython(SEED_TRANSFORMS);
    }
    if ((await request.get(`/api/vis/v1/projects/${PROJECT_ZOOM}/runs/zoom-long`)).status() !== 200) {
      runPython(SEED_ZOOM);
    }
  });

  test.afterAll(() => {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  });

  test('Log Y axis omits <=0 points cleanly while displaying exact logged positive values', async ({ page }) => {
    const errors = trackRuntimeErrors(page);
    await page.goto(`/#/p/${PROJECT_TRANSFORMS}/workspace/metrics`);
    await page.getByPlaceholder('Filter metrics…').fill('scale/posneg');
    await expect(page.locator('canvas')).toHaveCount(1);
    await page.waitForTimeout(300);

    const beforeLog = await canvasSnapshot(page, 0);
    expect(beforeLog.nonEmptyPixels).toBeGreaterThan(200);

    // Enable Log Y axis from toolbar Settings popover
    await openSettingsPopover(page);
    await page.getByLabel('Log Y axis').check();
    await closeSettingsPopover(page);
    await page.waitForTimeout(350);

    const afterLog = await canvasSnapshot(page, 0);
    expect(afterLog.nonEmptyPixels).toBeGreaterThan(200);
    expect(afterLog.dataUrl).not.toBe(beforeLog.dataUrl);

    const logVals = [-5.0, -0.25, 0.0, 0.001, 0.01, 0.1, 1.0, 10.0, 100.0];
    const truthAt = (s: number) => (s < logVals.length ? logVals[s] : 10 ** ((s % 5) - 2));

    const seen = await sweepChart(page, 0, 50);
    expect(seen.size).toBeGreaterThanOrEqual(12);
    for (const [step, { value }] of seen) {
      // Steps 0, 1, 2 have y <= 0 and must never be plotted as negative/zero on a log axis
      expect(step).toBeGreaterThanOrEqual(3);
      expect(Number(value)).toBeCloseTo(truthAt(step), 3);
    }
    errors.assertClean();
  });

  test('Frontend smoothing (EMA / Running avg / Gaussian) renders mathematically accurate smoothed values and Outlier clipping rescales Y axis', async ({ page }) => {
    const errors = trackRuntimeErrors(page);
    await page.goto(`/#/p/${PROJECT_TRANSFORMS}/workspace/metrics`);
    await page.getByPlaceholder('Filter metrics…').fill('smooth/noisy');
    await expect(page.locator('canvas')).toHaveCount(1);
    await page.waitForTimeout(350);

    const rawSeries = Array.from({ length: 60 }, (_, s) => (s % 2 === 0 ? 3.0 : 1.0));

    // Confirm raw unsmoothed curve shows exact alternating 1 / 3 values
    const rawSeen = await sweepChart(page, 0, 40);
    expect(rawSeen.size).toBeGreaterThanOrEqual(12);
    for (const [step, { value }] of rawSeen) {
      expect(Number(value)).toBeCloseTo(rawSeries[step], 4);
    }

    // Open Settings and apply smoothing = 0.6 across EMA, Running average, and Gaussian
    const methods: Array<{ label: string; key: 'ema' | 'running_avg' | 'gaussian' }> = [
      { label: 'Time-weighted EMA', key: 'ema' },
      { label: 'Running average', key: 'running_avg' },
      { label: 'Gaussian', key: 'gaussian' },
    ];

    for (const m of methods) {
      const popover = await openSettingsPopover(page);
      const smoothNum = popover.locator('input[type="number"]').first();
      await smoothNum.fill('0.6');
      // Select smoothing method combobox (2nd combobox inside settings popover: 1st is X axis, 2nd is smoothing method)
      const methodCombo = popover.getByRole('combobox').nth(1);
      await methodCombo.click();
      await page.getByRole('option', { name: m.label, exact: true }).click();
      await closeSettingsPopover(page);
      await page.waitForTimeout(350);

      const expected = referenceSmooth(rawSeries, 0.6, m.key);
      const smoothedSeen = await sweepChart(page, 0, 40);
      expect(smoothedSeen.size).toBeGreaterThanOrEqual(10);
      const interior = [...smoothedSeen.entries()].filter(([s]) => s >= 5 && s <= 54);
      expect(interior.length).toBeGreaterThanOrEqual(6);
      for (const [step, { value }] of interior) {
        const shown = Number(value);
        expect(Math.abs(shown - expected[step]), `${m.key} step=${step} shown=${shown} expected=${expected[step]}`).toBeLessThan(0.015);
      }
    }

    // Reset smoothing to 0, then verify Ignore Outliers rescales the 1000.0 spike panel
    await openSettingsPopover(page);
    await page.getByRole('button', { name: 'Reset', exact: true }).click();
    await closeSettingsPopover(page);

    await page.getByPlaceholder('Filter metrics…').fill('outlier/spike');
    await expect(page.locator('canvas')).toHaveCount(1);
    await page.waitForTimeout(350);
    const beforeOutlier = await canvasSnapshot(page, 0);

    await openSettingsPopover(page);
    const outlierSwitch = page.getByRole('switch').first();
    await expect(outlierSwitch).toHaveAttribute('aria-checked', 'false');
    await outlierSwitch.click();
    await expect(outlierSwitch).toHaveAttribute('aria-checked', 'true');
    await closeSettingsPopover(page);
    await page.waitForTimeout(350);

    const afterOutlier = await canvasSnapshot(page, 0);
    expect(afterOutlier.nonEmptyPixels).toBeGreaterThan(200);
    // Clamping the 1000.0 spike must visually rescale the chart so the main curve rises into the upper plot area
    expect(afterOutlier.dataUrl).not.toBe(beforeOutlier.dataUrl);
    expect(afterOutlier.upperPlotPixels).toBeGreaterThan(beforeOutlier.upperPlotPixels);

    const postSeen = await sweepChart(page, 0, 35);
    const normalSamples = [...postSeen.entries()].filter(([s]) => s !== 25);
    expect(normalSamples.length).toBeGreaterThanOrEqual(8);
    for (const [step, { value }] of normalSamples) {
      expect(value).toBe(fmt4(1.0 + step * 0.01));
    }

    errors.assertClean();
  });

  test('Client drag-zoom works and X-range zoom triggers backend high-resolution re-query revealing sharp local peak', async ({ page }) => {
    const errors = trackRuntimeErrors(page);

    // Capture initial downsampled query response
    const initialQueryPromise = page.waitForResponse(
      resp => resp.url().includes(`/projects/${PROJECT_ZOOM}/metrics/query`) && resp.request().method() === 'POST',
    );
    await page.goto(`/#/p/${PROJECT_ZOOM}/workspace/metrics`);
    const initialResp = await initialQueryPromise;
    expect(initialResp.status()).toBe(200);
    const initialJson = await initialResp.json() as {
      series: Array<{ metric_key: string; points: Array<{ x: number; y: number }>; downsampled?: boolean; total_points?: number }>;
    };
    const initSeries = initialJson.series.find(s => s.metric_key === 'zoom/wave');
    expect(initSeries).toBeTruthy();
    expect(initSeries!.downsampled).toBe(true);
    expect(initSeries!.points.length).toBeLessThan(4000);

    const canvas = page.locator('canvas').first();
    await expect(canvas).toBeVisible();
    const box = await canvas.boundingBox();
    expect(box).toBeTruthy();

    // 1. Exercise client drag-zoom on the canvas -> Reset zoom button appears & hovered X span narrows -> click resets
    await page.mouse.move(box!.x + box!.width * 0.35, box!.y + box!.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(box!.x + box!.width * 0.65, box!.y + box!.height * 0.5, { steps: 8 });
    await page.mouse.up();
    const resetZoomBtn = page.getByRole('button', { name: /Reset/i }).first();
    await expect(resetZoomBtn).toBeVisible();
    const draggedSteps = [...(await sweepChart(page, 0, 20)).keys()];
    expect(draggedSteps.length).toBeGreaterThanOrEqual(3);
    expect(Math.max(...draggedSteps) - Math.min(...draggedSteps)).toBeLessThan(2600);
    await resetZoomBtn.click();
    await expect(resetZoomBtn).toBeHidden();

    // 2. Apply server-side X-range zoom [1980, 2040] and verify high-res re-query
    const popover = await openSettingsPopover(page);
    const minInput = popover.getByPlaceholder(/Min|Start/i);
    const maxInput = popover.getByPlaceholder(/Max|End/i);
    await minInput.fill('1980');
    await maxInput.fill('2040');

    const zoomedQueryPromise = page.waitForResponse(resp => {
      if (!resp.url().includes(`/projects/${PROJECT_ZOOM}/metrics/query`) || resp.request().method() !== 'POST') {
        return false;
      }
      const post = resp.request().postDataJSON() as { range?: [number, number] | null } | null;
      return Array.isArray(post?.range) && post.range[0] === 1980 && post.range[1] === 2040;
    });
    await popover.getByRole('button', { name: 'Apply', exact: true }).click();
    const zoomedResp = await zoomedQueryPromise;
    expect(zoomedResp.status()).toBe(200);
    const zoomedJson = await zoomedResp.json() as {
      series: Array<{ metric_key: string; points: Array<{ x: number; y: number }>; downsampled?: boolean }>;
    };
    const zoomedSeries = zoomedJson.series.find(s => s.metric_key === 'zoom/wave');
    expect(zoomedSeries).toBeTruthy();
    expect(zoomedSeries!.downsampled).toBe(false);
    // Every integer step from 1980 to 2040 inclusive (61 points) must be returned verbatim
    expect(zoomedSeries!.points.length).toBe(61);
    const peakPt = zoomedSeries!.points.find(p => p.x === 2020);
    expect(peakPt?.y).toBeCloseTo(1.0, 5);

    await closeSettingsPopover(page);
    await page.waitForTimeout(350);

    // Sweep the zoomed chart and confirm the local ramp inside [2000..2020] is rendered accurately
    const seen = await sweepChart(page, 0, 55);
    const rampHits = [...seen.entries()].filter(([s]) => s >= 2000 && s <= 2020);
    expect(rampHits.length).toBeGreaterThanOrEqual(5);
    for (const [step, { value }] of rampHits) {
      expect(Number(value)).toBeCloseTo(0.2 + 0.04 * (step - 2000), 3);
    }

    errors.assertClean();
  });
});
