import { expect, test } from '@playwright/test';
import { trackRuntimeErrors } from './helpers';

test.describe('Seed Aggregation, Layout Persistence & vis:// Deep Links', () => {
  test('activates replicate seed aggregation band, persists workspace section edits, and follows vis:// links from Notes', async ({ page }, testInfo) => {
    const errors = trackRuntimeErrors(page);
    const sectionName = `E2E Custom Section${testInfo.retry ? ` r${testInfo.retry}` : ''}`;

    // 1. Open Overview and click Compare (2) on ppo-seeds specifically
    await page.goto('/#/p/demo-rl/overview');
    const ppoCard = page.locator('div.rounded-xl').filter({ hasText: 'ppo-seeds' }).filter({ hasText: 'eval/reward' }).first();
    await ppoCard.getByRole('button', { name: /Compare \(2\)/ }).click();
    await expect(page).toHaveURL(/#\/p\/demo-rl\/workspace/);
    await expect(page.locator('canvas').first()).toBeVisible();

    // Activate Seed aggregate band toggle (must appear when replicate_key group is active)
    const aggToggle = page.getByRole('button', { name: 'Seed aggregate' });
    await expect(aggToggle).toBeVisible();
    const aggRespPromise = page.waitForResponse(
      resp => resp.url().includes('/aggregate') && resp.request().method() === 'POST',
    );
    await aggToggle.click();
    const aggResp = await aggRespPromise;
    expect(aggResp.status()).toBe(200);
    const aggBody = await aggResp.json() as {
      metrics?: Array<{ metric_key: string; points?: unknown[] }>;
      skipped_metrics?: unknown[];
    };
    expect((aggBody.metrics ?? []).length).toBeGreaterThanOrEqual(3);
    expect(aggBody.skipped_metrics ?? []).toHaveLength(0);
    await expect(page.getByText(/Skipped \d+ ineligible metric/i)).toHaveCount(0);

    // 2. Add a custom section in Metrics workspace and verify layout persists after PUT completes
    await page.getByRole('button', { name: 'New section' }).click();
    const sectionDialog = page.getByRole('dialog', { name: 'New Section' });
    await expect(sectionDialog).toBeVisible();
    await sectionDialog.locator('input').first().fill(sectionName);
    const layoutPutPromise = page.waitForResponse(
      resp => resp.url().includes('/layouts/runs') && resp.request().method() === 'PUT',
    );
    await sectionDialog.getByRole('button', { name: 'Create' }).click();
    await expect(sectionDialog).toBeHidden();
    const layoutPutResp = await layoutPutPromise;
    expect(layoutPutResp.status()).toBe(200);
    await expect(page.getByText(sectionName).first()).toBeVisible();

    await page.reload();
    await expect(page.getByText(sectionName).first()).toBeVisible();

    // 3. Follow a vis:// run link from Notes directly into the Run workspace
    await page.goto('/#/p/demo-rl/idea');
    await page.getByRole('tab', { name: /^Notes/ }).click();
    await page.getByRole('button', { name: 'analysis.md' }).click();
    await expect(page.getByRole('link', { name: 'improved-s1' })).toBeVisible();
    await page.getByRole('link', { name: 'improved-s1' }).click();
    await expect(page.getByRole('heading', { name: 'improved-s1' }).first()).toBeVisible();

    errors.assertClean();
  });
});
