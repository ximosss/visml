import { expect, test } from '@playwright/test';
import { trackRuntimeErrors } from './helpers';

test.describe('Sidebar Asset Search/Inline Rename, Live Checkbox Edit & Rollout Filtering', () => {
  test('searches assets, performs sidebar inline asset rename, toggles GFM checkbox in Idea card, and filters Rollouts', async ({ page }) => {
    const errors = trackRuntimeErrors(page);

    // 1. Notes sidebar search finds both notes and image assets; sidebar inline asset rename works cleanly
    await page.goto('/#/p/demo-rl/idea');
    await page.getByRole('tab', { name: /^Notes/ }).click();

    const searchBox = page.getByPlaceholder('Search notes…');
    await searchBox.fill('loss');
    await expect(page.getByText(/^Images \(/).first()).toBeVisible();
    await expect(page.getByText(/loss.*\.png/i).first()).toBeVisible();
    await searchBox.fill('');

    // Hover the asset row in sidebar and click its inline Rename image button
    const assetRow = page.locator('aside div.group').filter({ hasText: /loss.*\.png/i }).first();
    await assetRow.hover();
    await assetRow.getByRole('button', { name: 'Rename image' }).click();
    const inlineInput = page.locator('aside input[placeholder="New filename…"]');
    await expect(inlineInput).toBeVisible();
    await inlineInput.fill('sidebar-renamed-plot');
    await inlineInput.press('Enter');
    await expect(page.getByRole('button', { name: 'sidebar-renamed-plot.png' })).toBeVisible();

    // 2. Open an Idea card, toggle a GFM task checkbox inside LiveMarkdownEditor, and verify persistence across reload
    await page.getByRole('tab', { name: 'Cards' }).click();
    await page.getByText('PPO-KL Batch 128 Ablation').first().click();
    const peek = page.getByRole('dialog');
    await expect(peek).toBeVisible();
    // Click the markdown body block inside LiveMarkdownEditor to add a GFM checklist item
    await peek.getByText(/Tracking/).first().click();
    const blockEditor = peek.locator('textarea').last();
    await expect(blockEditor).toBeVisible();
    await expect(blockEditor).toHaveValue(/Tracking/);
    await blockEditor.fill('- [ ] Verify E2E checkbox toggle');
    await blockEditor.blur();

    // Now toggle the rendered checkbox directly in live preview (regression for disabled="" bug)
    const checkbox = peek.locator('input[type="checkbox"]').first();
    await expect(checkbox).toBeVisible();
    await expect(checkbox).not.toBeDisabled();
    await checkbox.click();
    await expect(checkbox).toBeChecked();

    // Close dialog (triggers flush) and reload to verify checked state persisted to disk
    await page.keyboard.press('Escape');
    await expect(peek).toBeHidden();
    await page.reload();
    await page.getByText('PPO-KL Batch 128 Ablation').first().click();
    await expect(page.getByRole('dialog').locator('input[type="checkbox"]').first()).toBeChecked();
    await page.keyboard.press('Escape');

    // 3. Rollouts search filters episodes cleanly
    await page.goto('/#/p/demo-rl/workspace/rollouts');
    const traceSearch = page.getByPlaceholder('Search traces…');
    await traceSearch.fill('gsm8k-002');
    await expect(page.getByText('gsm8k-002').first()).toBeVisible();
    await expect(page.getByText('gsm8k-000')).toHaveCount(0);

    errors.assertClean();
  });
});
