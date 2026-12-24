import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { trackRuntimeErrors } from './helpers';

/**
 * Ground-truth browser E2E for:
 * 1. X-axis switching (custom step_metric, Step, Relative time, Wall time)
 * 2. Custom analysis panels (Scatter, Bar, Heatmap, Box Plot) rendering real non-blank canvas graphics
 * 3. Real browser decoding of PNG, animated GIF, PCM WAV audio, and VP9 WebM video
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const pythonBin = process.platform === 'win32'
  ? path.join(repoRoot, '.venv', 'Scripts', 'python.exe')
  : path.join(repoRoot, '.venv', 'bin', 'python');

const PROJECT_AXES_MEDIA = 'ui-axes-media';

// Minimal valid 32x32 4-frame VP9 WebM (582 bytes) — decodes natively in Chromium without ffmpeg.
const TINY_VP9_WEBM_B64 =
  'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHLTbuMU6uEElTDZ1OsggEc7AEAAAAAAABo' +
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAV' +
  'SalmpSrXsYMPQkBNgIxMYXZmNjEuMS4xMDBXQYxMYXZmNjEuMS4xMDAWVK5rzK4BAAAAAAAAQ9eBAXPFiPNIO0wwsqzGnIEAIrWcg3VuZIiBAIaFVl9WUDmDgQEj44OEBfXhAOCUsIEg' +
  'uoEgmoECVbCIVbeBAlW4gQISVMNn2nNzn2PAgGfImUWjh0VOQ09ERVJEh4xMYXZmNjEuMS4xMDBzc7VjwItjxYjzSDtMMLKsxmfIpEWjh0VOQ09ERVJEh5dMYXZjNjEuMy4xMDAgbGli' +
  'dnB4LXZwOR9DtnVAleeBAKOsgQAAgIJJg0IAAfAB9gA4JBwYSgAAMHAAAHBwf9Hgb///4okH//+EA455pACjn4EAZACGAECS8AFAAAAMYAAAAQPLR////HS////iiACjoIEAyACGAEC' +
  'S8AE7gAAMYAAAAQP4AH//3Of////wb4AAo5+BASwAhgBAkvABQAAADGAAAAED/9ej///+bR//okAA';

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

const SEED_AXES_AND_MEDIA = `
import base64, math, shutil, tempfile, time
from pathlib import Path
import numpy as np
from PIL import Image
import trackio as wandb

tmp = Path(tempfile.mkdtemp(prefix="visml-media-"))
try:
    # 1. Valid 32x32 PNG
    png_img = Image.new("RGB", (32, 32), (37, 99, 235))

    # 2. Valid 24x24 2-frame animated GIF
    gif_path = tmp / "anim.gif"
    f1 = Image.new("RGB", (24, 24), (220, 38, 38))
    f2 = Image.new("RGB", (24, 24), (16, 185, 129))
    f1.save(gif_path, save_all=True, append_images=[f2], duration=150, loop=0)

    # 3. Valid 0.4s 440Hz PCM WAV audio (int16 to avoid conversion warning)
    sr = 16000
    t = np.linspace(0, 0.4, int(sr * 0.4), endpoint=False)
    tone = (0.3 * 32767 * np.sin(2 * math.pi * 440 * t)).astype(np.int16)

    # 4. Valid 32x32 4-frame VP9 WebM video
    webm_path = tmp / "rollout.webm"
    webm_path.write_bytes(base64.b64decode("${TINY_VP9_WEBM_B64}"))

    run = wandb.init(
        project="${PROJECT_AXES_MEDIA}",
        id="axis-media-run",
        name="axis-media-run",
        config={"lr": 0.0002, "arch": "vit"},
        auto_log_cpu=False,
        auto_log_gpu=False,
        settings=wandb.Settings(disable_git=True),
    )
    wandb.define_metric("axis/*", step_metric="tokens")
    for s in range(15):
        wandb.log({
            "tokens": (s + 1) * 1000,
            "axis/loss": round(1.5 - s * 0.05, 4),
        })
        time.sleep(0.08)

    wandb.log({
        "media_samples": wandb.Table(
            columns=["label", "png", "gif", "audio", "video"],
            data=[[
                "multimodal-row-1",
                wandb.Image(png_img, caption="Decoded PNG"),
                wandb.Image(str(gif_path), caption="Decoded GIF"),
                wandb.Audio(tone, sample_rate=sr, format="wav", caption="Decoded WAV"),
                wandb.Video(str(webm_path), caption="Decoded WebM"),
            ]],
        ),
    })
    run.finish()
finally:
    shutil.rmtree(tmp, ignore_errors=True)
`;

async function readTooltip(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const nodes = Array.from(document.body.children) as HTMLElement[];
    const tip = nodes.find(n => n.style.zIndex === '9999999' && n.style.display !== 'none' && n.innerText.includes(' · '));
    return tip ? tip.innerText : null;
  });
}

async function sweepXHeaders(page: Page, canvasIndex = 0, samples = 25): Promise<string[]> {
  const canvas = page.locator('canvas').nth(canvasIndex);
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  if (!box) throw new Error('canvas has no layout box');
  const headers = new Set<string>();
  for (let i = 0; i <= samples; i++) {
    const x = box.x + box.width * (0.1 + 0.8 * (i / samples));
    await page.mouse.move(x, box.y + box.height * 0.45);
    await page.waitForTimeout(25);
    const text = await readTooltip(page);
    if (!text) continue;
    const first = text.split('\n')[0]?.trim();
    if (first) headers.add(first);
  }
  return [...headers];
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

async function countNonEmptyCanvasPixels(page: Page, canvasIndex: number): Promise<number> {
  return page.locator('canvas').nth(canvasIndex).evaluate((el: HTMLCanvasElement) => {
    const ctx = el.getContext('2d');
    if (!ctx) return 0;
    const { data } = ctx.getImageData(0, 0, el.width, el.height);
    let count = 0;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] > 0) count++;
    }
    return count;
  });
}

test.describe('X-axis switching, custom viz panels & real browser media decoding E2E', () => {
  test.beforeAll(async ({ request }) => {
    const diag = await (await request.get('/api/vis/v1/diagnostics')).json();
    dataDir = diag.data_dir;
    expect(dataDir).toBeTruthy();
    scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'visml-e2e-ax-'));
    if ((await request.get(`/api/vis/v1/projects/${PROJECT_AXES_MEDIA}/runs/axis-media-run`)).status() !== 200) {
      runPython(SEED_AXES_AND_MEDIA);
    }
  });

  test.afterAll(() => {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  });

  test('switches X-axis across custom step_metric, Step, Relative time, and Wall time with matching backend queries and tooltip headers', async ({ page }) => {
    const errors = trackRuntimeErrors(page);
    await page.goto(`/#/p/${PROJECT_AXES_MEDIA}/workspace/metrics`);
    await page.getByPlaceholder('Filter metrics…').fill('axis/loss');
    await expect(page.locator('canvas')).toHaveCount(1);
    await page.waitForTimeout(400);

    // Default ('defined') uses custom step_metric = "tokens" (1,000 .. 15,000)
    const definedHeaders = await sweepXHeaders(page, 0);
    expect(definedHeaders.length).toBeGreaterThanOrEqual(3);
    expect(definedHeaders.some(h => /tokens/i.test(h) && /000|k/i.test(h))).toBe(true);

    // Switch to Step -> backend query sends x_axis='step' and tooltip shows step 0..14
    const popover = await openSettingsPopover(page);
    const stepQueryPromise = page.waitForResponse(resp => {
      if (!resp.url().includes(`/projects/${PROJECT_AXES_MEDIA}/metrics/query`)) return false;
      const body = resp.request().postDataJSON() as { x_axis?: string } | null;
      return body?.x_axis === 'step';
    });
    await popover.getByRole('combobox').first().click();
    await page.getByRole('option', { name: 'Step', exact: true }).click();
    expect((await stepQueryPromise).status()).toBe(200);
    await closeSettingsPopover(page);
    await page.waitForTimeout(350);

    const stepHeaders = await sweepXHeaders(page, 0);
    expect(stepHeaders.length).toBeGreaterThanOrEqual(3);
    expect(stepHeaders.some(h => /step\s*·\s*\d{1,2}$/i.test(h))).toBe(true);

    // Switch to Relative time -> backend query sends x_axis='timestamp' and tooltip shows duration units
    const relPopover = await openSettingsPopover(page);
    const tsQueryPromise = page.waitForResponse(resp => {
      if (!resp.url().includes(`/projects/${PROJECT_AXES_MEDIA}/metrics/query`)) return false;
      const body = resp.request().postDataJSON() as { x_axis?: string } | null;
      return body?.x_axis === 'timestamp';
    });
    await relPopover.getByRole('combobox').first().click();
    await page.getByRole('option', { name: 'Relative time', exact: true }).click();
    expect((await tsQueryPromise).status()).toBe(200);
    await closeSettingsPopover(page);
    await page.waitForTimeout(350);
    expect(await countNonEmptyCanvasPixels(page, 0)).toBeGreaterThan(200);
    const relHeaders = await sweepXHeaders(page, 0);
    expect(relHeaders.length).toBeGreaterThanOrEqual(2);
    expect(relHeaders.some(h => /ms|s\b/i.test(h))).toBe(true);

    // Switch to Wall time -> canvas renders cleanly with HH:MM:SS clock timestamps
    const wallPopover = await openSettingsPopover(page);
    await wallPopover.getByRole('combobox').first().click();
    await page.getByRole('option', { name: 'Wall time', exact: true }).click();
    await closeSettingsPopover(page);
    await page.waitForTimeout(350);
    expect(await countNonEmptyCanvasPixels(page, 0)).toBeGreaterThan(200);
    const wallHeaders = await sweepXHeaders(page, 0);
    expect(wallHeaders.length).toBeGreaterThanOrEqual(2);
    expect(wallHeaders.some(h => /\d{1,2}:\d{2}/.test(h))).toBe(true);

    errors.assertClean();
  });

  test('creates Scatter, Bar, Heatmap, and Box Plot custom panels and verifies real drawn canvas pixels', async ({ page }) => {
    const errors = trackRuntimeErrors(page);
    await page.goto('/#/p/demo-rl/workspace/metrics');
    await expect(page.locator('canvas').first()).toBeVisible();

    const kinds: Array<{ tab: string; title: string; needsHeatmapFields?: boolean }> = [
      { tab: 'Scatter', title: 'E2E Scatter Panel' },
      { tab: 'Bar', title: 'E2E Bar Panel' },
      { tab: 'Box Plot', title: 'E2E BoxPlot Panel' },
      { tab: 'Heatmap', title: 'E2E Heatmap Panel', needsHeatmapFields: true },
    ];

    for (const k of kinds) {
      await page.getByRole('button', { name: 'Add panel' }).first().click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      await dialog.getByRole('button', { name: k.tab, exact: true }).click();

      // Fill title input so we can locate the created card unambiguously
      const titleInput = dialog.locator('input[type="text"], input:not([type])').first();
      await titleInput.fill(k.title);

      if (k.needsHeatmapFields) {
        // Heatmap requires X, Y, and Value fields; select method, batch_size, eval/reward if Value is empty
        const combos = dialog.getByRole('combobox');
        const comboCount = await combos.count();
        for (let i = 0; i < comboCount; i++) {
          const text = (await combos.nth(i).innerText()).trim();
          if (/Select|选择/i.test(text)) {
            await combos.nth(i).click();
            const opts = page.getByRole('option');
            const optCount = await opts.count();
            // Pick the first non-placeholder option
            await opts.nth(optCount > 1 ? 1 : 0).click();
          }
        }
      }

      const addBtn = dialog.getByRole('button', { name: 'Add', exact: true });
      await expect(addBtn).toBeEnabled();
      await addBtn.click();
      await expect(dialog).toBeHidden();

      // Verify the custom panel card renders with real drawn canvas pixels
      const card = page.locator('div.rounded-xl').filter({ hasText: k.title }).first();
      await expect(card).toBeVisible();
      const cardCanvas = card.locator('canvas').first();
      await expect(cardCanvas).toBeVisible();
      await cardCanvas.scrollIntoViewIfNeeded();
      await page.waitForTimeout(250);
      const pixels = await cardCanvas.evaluate((el: HTMLCanvasElement) => {
        const ctx = el.getContext('2d');
        if (!ctx) return 0;
        const { data } = ctx.getImageData(0, 0, el.width, el.height);
        let nonEmpty = 0;
        for (let i = 3; i < data.length; i += 4) if (data[i] > 0) nonEmpty++;
        return nonEmpty;
      });
      expect(pixels, `${k.title} canvas drew too few pixels`).toBeGreaterThan(150);
    }

    errors.assertClean();
  });

  test('decodes PNG, animated GIF, PCM WAV audio, and VP9 WebM video in Chromium media pipeline', async ({ page }) => {
    const errors = trackRuntimeErrors(page);
    await page.goto(`/#/p/${PROJECT_AXES_MEDIA}/workspace/rollouts`);
    await page.getByRole('button', { name: 'Samples', exact: true }).click();
    await expect(page.getByText('multimodal-row-1').first()).toBeVisible();

    // 1. PNG decoded by Chromium <img>
    const pngImg = page.locator('img[alt="Decoded PNG"]').first();
    await expect(pngImg).toBeVisible();
    await expect.poll(async () => pngImg.evaluate((el: HTMLImageElement) => ({
      complete: el.complete,
      w: el.naturalWidth,
      h: el.naturalHeight,
    }))).toEqual({ complete: true, w: 32, h: 32 });

    // 2. Animated GIF decoded by Chromium <img>
    const gifImg = page.locator('img[alt="Decoded GIF"]').first();
    await expect(gifImg).toBeVisible();
    await expect.poll(async () => gifImg.evaluate((el: HTMLImageElement) => ({
      complete: el.complete,
      w: el.naturalWidth,
      h: el.naturalHeight,
    }))).toEqual({ complete: true, w: 24, h: 24 });

    // 3. PCM WAV audio decoded by Chromium <audio>
    const audioEl = page.locator('audio').first();
    await expect(audioEl).toBeVisible();
    await expect.poll(async () => audioEl.evaluate((el: HTMLAudioElement) => ({
      readyState: el.readyState,
      duration: el.duration,
      hasError: el.error !== null,
    }))).toMatchObject({ hasError: false });
    const audioInfo = await audioEl.evaluate((el: HTMLAudioElement) => ({
      readyState: el.readyState,
      duration: el.duration,
    }));
    expect(audioInfo.readyState).toBeGreaterThanOrEqual(1);
    expect(audioInfo.duration).toBeGreaterThan(0.2);

    // 4. VP9 WebM video decoded by Chromium <video> (click compact play poster to mount <video>)
    const playBtn = page.getByRole('button', { name: 'Play video' }).first();
    if (await playBtn.isVisible().catch(() => false)) {
      await playBtn.click();
    }
    const videoEl = page.locator('video').first();
    await expect(videoEl).toBeVisible();
    await expect.poll(async () => videoEl.evaluate((el: HTMLVideoElement) => ({
      readyState: el.readyState,
      w: el.videoWidth,
      h: el.videoHeight,
      hasError: el.error !== null,
    })), { timeout: 15_000 }).toEqual({
      readyState: expect.any(Number),
      w: 32,
      h: 32,
      hasError: false,
    });
    const videoReady = await videoEl.evaluate((el: HTMLVideoElement) => el.readyState);
    expect(videoReady).toBeGreaterThanOrEqual(1);

    errors.assertClean();
  });
});
