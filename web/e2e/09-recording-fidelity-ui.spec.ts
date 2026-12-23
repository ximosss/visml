import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { trackRuntimeErrors } from './helpers';

/**
 * Recording fidelity as the user sees it: a real `import trackio as wandb` process writes into the
 * live E2E server's data root, and every assertion reads what the browser actually renders
 * (summary cells, chart tooltips, badges), never the API response.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const pythonBin = process.platform === 'win32'
  ? path.join(repoRoot, '.venv', 'Scripts', 'python.exe')
  : path.join(repoRoot, '.venv', 'bin', 'python');

const PROJECT = 'ui-fidelity';
const STEPS = 60;
const truthLoss = (s: number) => 0.5 + 0.4 * Math.sin(s / 5) + s * 0.003;
const truthAcc = (s: number) => ((s * 37) % 101) / 101 + 0.0005;

let dataDir = '';
let scratch = '';

function writer(source: string, args: string[] = []) {
  const file = path.join(scratch, `w-${Date.now()}-${Math.random().toString(36).slice(2)}.py`);
  fs.writeFileSync(file, source);
  return { file, env: { ...process.env, TRACKIO_DIR: dataDir, TRACKIO_STORAGE_MODE: 'sqlite', HF_HUB_OFFLINE: '1' }, args };
}

function runPython(source: string, args: string[] = []) {
  const w = writer(source, args);
  const res = spawnSync(pythonBin, [w.file, ...w.args], { env: w.env, encoding: 'utf-8', timeout: 120_000 });
  if (res.status !== 0) throw new Error(`writer failed (${res.status}):\n${res.stderr}\n${res.stdout}`);
}

function spawnPython(source: string, args: string[] = []): ChildProcess {
  const w = writer(source, args);
  return spawn(pythonBin, [w.file, ...w.args], { env: w.env, stdio: 'pipe' });
}

const GOLDEN = `
import math, trackio as wandb
run = wandb.init(project="${PROJECT}", id="golden-ui", name="golden-ui",
                 config={"lr": 0.0003, "optimizer": {"name": "adamw", "depth": 3}, "tag": "中文标签"},
                 auto_log_cpu=False, auto_log_gpu=False, settings=wandb.Settings(disable_git=True))
wandb.define_metric("ui/acc", summary="max")
wandb.define_metric("ui/loss", summary="min")
for s in range(${STEPS}):
    wandb.log({"ui/loss": 0.5 + 0.4 * math.sin(s / 5) + s * 0.003,
               "ui/acc": ((s * 37) % 101) / 101 + 0.0005,
               "ui/big": 2**53 + s})
run.finish()
`;

const NAN_SHORT = `
import trackio as wandb
run = wandb.init(project="ui-nan-short", id="short", auto_log_cpu=False, auto_log_gpu=False,
                 settings=wandb.Settings(disable_git=True))
for s in range(50):
    wandb.log({"div/loss": float("nan") if s == 30 else 1.0 / (s + 1)})
run.finish()
`;

const NAN_LONG = `
import trackio as wandb
run = wandb.init(project="ui-nan-long", id="long", auto_log_cpu=False, auto_log_gpu=False,
                 settings=wandb.Settings(disable_git=True))
for s in range(20000):
    wandb.log({"div/loss": float("nan") if s == 15000 else 1.0 / (s + 1)})
run.finish()
`;

const LIVE = `
import sys, time, trackio as wandb
from pathlib import Path
sentinel = Path(sys.argv[1])
run = wandb.init(project="${PROJECT}", id="live-ui", name="live-ui", auto_log_cpu=False, auto_log_gpu=False,
                 settings=wandb.Settings(disable_git=True))
s = 0
while not sentinel.exists() and s < 400:
    wandb.log({"live/v": s * 0.25 + 0.125})
    run.flush()
    s += 1
    time.sleep(0.25)
run.finish()
`;

function fmt4(v: number): string {
  // Independent re-statement of the tooltip contract for 0.001 <= |v| < 1e4 non-integers.
  return Number(v.toFixed(4)).toString();
}

async function readTooltip(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const nodes = Array.from(document.body.children) as HTMLElement[];
    const tip = nodes.find(n => n.style.zIndex === '9999999' && n.style.display !== 'none' && n.innerText.includes(' · '));
    return tip ? tip.innerText : null;
  });
}

/** Sweep the mouse across a chart canvas and collect {step -> displayed value text}. */
async function sweepChart(page: Page, canvasIndex = 0, samples = 50): Promise<Map<number, string>> {
  const canvas = page.locator('canvas').nth(canvasIndex);
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  if (!box) throw new Error('canvas has no layout box');
  const seen = new Map<number, string>();
  for (let i = 0; i <= samples; i++) {
    const x = box.x + box.width * (0.06 + 0.92 * (i / samples));
    await page.mouse.move(x, box.y + box.height * 0.45);
    await page.waitForTimeout(25);
    const text = await readTooltip(page);
    if (!text) continue;
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    const header = lines[0].match(/·\s*([\d.,k]+)$/);
    if (!header || header[1].includes('k')) continue;
    const step = Number(header[1].replace(/,/g, ''));
    const value = lines[lines.length - 1].split(/\s+/).pop() ?? '';
    seen.set(step, value);
  }
  return seen;
}

test.describe('Recording fidelity in the UI (real SDK writer → browser)', () => {
  test.beforeAll(async ({ request }) => {
    const diag = await (await request.get('/api/vis/v1/diagnostics')).json();
    dataDir = diag.data_dir;
    expect(dataDir).toBeTruthy();
    scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'visml-ui-fid-'));
    runPython(GOLDEN);
    runPython(NAN_SHORT);
    runPython(NAN_LONG);
  });

  test.afterAll(() => {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  });

  test('run page Summary and Config show exactly what the script logged', async ({ page }) => {
    const errors = trackRuntimeErrors(page);
    await page.goto(`/#/p/${PROJECT}/run/golden-ui`);
    await expect(page.getByText('Finished').first()).toBeVisible();
    await expect(page.getByText(`${STEPS} records`)).toBeVisible();

    await page.getByRole('tab', { name: /^Summary/ }).click();
    const panel = page.locator('[role=tabpanel][data-state=active]');
    const accs = Array.from({ length: STEPS }, (_, s) => truthAcc(s));
    const losses = Array.from({ length: STEPS }, (_, s) => truthLoss(s));
    // Exact value lives in the cell's title; the visible text is the compact rendering.
    await expect(panel.locator(`span[title="${String(Math.max(...accs))}"]`)).toBeVisible();
    await expect(panel.locator(`span[title="${String(Math.min(...losses))}"]`)).toBeVisible();

    await page.getByRole('tab', { name: /^Config/ }).click();
    const cfg = page.locator('[role=tabpanel][data-state=active]');
    await expect(cfg.getByText('中文标签')).toBeVisible();
    await expect(cfg.getByText('adamw')).toBeVisible();
    await expect(cfg.getByText(/0\.0003|3e-4|3\.00e-4/).first()).toBeVisible();
    errors.assertClean();
  });

  test('chart tooltips display the logged value at every hovered step', async ({ page }) => {
    const errors = trackRuntimeErrors(page);
    await page.goto(`/#/p/${PROJECT}/run/golden-ui`);
    await page.getByPlaceholder('Filter metrics…').fill('ui/loss');
    await expect(page.locator('canvas')).toHaveCount(1);
    await page.waitForTimeout(500);
    const seen = await sweepChart(page, 0, 60);
    expect(seen.size, `too few tooltip samples: ${[...seen.keys()]}`).toBeGreaterThanOrEqual(15);
    const wrong = [...seen].filter(([step, shown]) => shown !== fmt4(truthLoss(step)));
    expect(wrong, `displayed != logged (step, shown, expected): ${JSON.stringify(wrong.map(([s, v]) => [s, v, fmt4(truthLoss(s))]))}`).toEqual([]);
    errors.assertClean();
  });

  test('NaN in a short run is flagged on the workspace panel', async ({ page }) => {
    await page.goto('/#/p/ui-nan-short/workspace/metrics');
    const title = page.locator('span[title]').filter({ hasText: /^loss$|^div\/loss$/ }).first();
    await expect(title).toBeVisible();
    await expect(page.getByText('NaN', { exact: true })).toBeVisible();
  });

  test('NaN in a long run is flagged on the workspace panel', async ({ page }) => {
    test.fail(true, 'BUG: minmax downsampling drops nonfinite markers, so the NaN badge never appears for runs longer than the point budget');
    await page.goto('/#/p/ui-nan-long/workspace/metrics');
    await expect(page.locator('canvas').first()).toBeVisible();
    await page.waitForTimeout(1500);
    await expect(page.getByText('NaN', { exact: true })).toBeVisible({ timeout: 5000 });
  });

  test('integers beyond 2^53 keep their exact value in the Summary tooltip', async ({ page }) => {
    test.fail(true, 'BUG (minor): summary cells round ints > 2^53 through JS Number (2**53+59 shows 9007199254741050)');
    await page.goto(`/#/p/${PROJECT}/run/golden-ui`);
    await page.getByRole('tab', { name: /^Summary/ }).click();
    const exact = (2n ** 53n + BigInt(STEPS - 1)).toString();
    await expect(page.locator(`[role=tabpanel][data-state=active] span[title="${exact}"]`)).toBeVisible({ timeout: 5000 });
  });

  test('live run: chart grows, status flips Running → Finished, and a linked idea enters Needs review — all without reload', async ({ page, request }) => {
    test.setTimeout(120_000);
    const errors = trackRuntimeErrors(page);
    const sentinel = path.join(scratch, `finish-${Date.now()}`);
    const proc = spawnPython(LIVE, [sentinel]);
    try {
      await expect.poll(async () => (await request.get(`/api/vis/v1/projects/${PROJECT}/runs/live-ui`)).status(), { timeout: 30_000 }).toBe(200);

      const card = await (await request.post(`/api/vis/v1/projects/${PROJECT}/ideas`, {
        data: { title: 'Live review card', hypothesis: 'live run converges', runs: [`vis://${PROJECT}/run/live-ui`] },
      })).json();
      const doing = await request.patch('/api/vis/v1/ideas/properties', {
        data: { path: card.path, expected_hash: card.hash, patch: { status: 'doing' } },
      });
      expect(doing.status()).toBe(200);

      await page.goto(`/#/p/${PROJECT}/run/live-ui`);
      await expect(page.getByText('Running').first()).toBeVisible();
      await page.getByPlaceholder('Filter metrics…').fill('live/v');
      await expect(page.locator('canvas')).toHaveCount(1);

      const maxStep = async () => Math.max(-1, ...(await sweepChart(page, 0, 20)).keys());
      const first = await maxStep();
      await expect.poll(maxStep, { timeout: 30_000, intervals: [1000] }).toBeGreaterThan(first + 4);
      const sample = await sweepChart(page, 0, 30);
      for (const [step, shown] of sample) expect(shown).toBe(fmt4(step * 0.25 + 0.125));

      await page.goto(`/#/p/${PROJECT}/idea`);
      const cardEl = page.getByText('Live review card').first();
      await expect(cardEl).toBeVisible();
      await page.waitForTimeout(1500);
      await expect(page.getByText('Needs review')).toHaveCount(0);

      fs.writeFileSync(sentinel, '1');
      await new Promise<void>(resolve => proc.on('exit', () => resolve()));
      expect(proc.exitCode).toBe(0);

      await expect(page.getByText('Needs review').first()).toBeVisible({ timeout: 30_000 });
      await page.goto(`/#/p/${PROJECT}/run/live-ui`);
      await expect(page.getByText('Finished').first()).toBeVisible({ timeout: 15_000 });
    } finally {
      if (proc.exitCode === null) {
        fs.writeFileSync(sentinel, '1');
        proc.kill();
      }
    }
    errors.assertClean();
  });
});
