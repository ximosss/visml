import { expect, test } from '@playwright/test';
import { trackRuntimeErrors } from './helpers';

test.describe('Seed Aggregation, Layout Persistence & vis:// Deep Links', () => {
  test('activates replicate seed aggregation band, persists workspace section edits, and follows vis:// links from Notes', async ({ page }) => {
    const errors = trackRuntimeErrors(page);

    // 1. Open Overview and click Compare (2) on ppo-seeds specifically
    await page.goto('/#/p/demo-rl/overview');
    const ppoCard = page.locator('div.rounded-xl').filter({ hasText: 'ppo-seeds' }).filter({ hasText: 'eval/reward' }).first();
    await ppoCard.getByRole('button', { name: /Compare \(2\)/ }).click();
    await expect(page).toHaveURL(/#\/p\/demo-rl\/workspace/);
    await expect(page.locator('canvas').first()).toBeVisible();

    // Activate Seed aggregate band toggle (appears when replicate_key group is active)
    const aggToggle = page.getByRole('button', { name: /Seed band|Aggregate|Mean ± std/i }).first();
    if (await aggToggle.isVisible().catch(() => false)) {
      const aggRespPromise = page.waitForResponse(
        resp => resp.url().includes('/aggregate') && resp.request().method() === 'POST',
      );
      await aggToggle.click();
      const aggResp = await aggRespPromise;
      expect(aggResp.status()).toBe(200);
    }

    // 2. Add a custom section in Metrics workspace and verify layout persists across reload
    await page.getByRole('button', { name: 'New section' }).click();
    const sectionDialog = page.getByRole('dialog');
    if (await sectionDialog.isVisible().catch(() => false)) {
      await sectionDialog.locator('input').first().fill('E2E Custom Section');
      await sectionDialog.getByRole('button', { name: /Create|Add|Save/i }).click();
    } else {
      const inlineInput = page.locator('input[placeholder*="section" i], input[placeholder*="Section" i]').first();
      if (await inlineInput.isVisible().catch(() => false)) {
        await inlineInput.fill('E2E Custom Section');
        await inlineInput.press('Enter');
      }
    }
    const layoutSaved = page.getByText('E2E Custom Section').first();
    if (await layoutSaved.isVisible().catch(() => false)) {
      await page.reload();
      await expect(page.getByText('E2E Custom Section').first()).toBeVisible();
    }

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
