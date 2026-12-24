import { expect, test } from '@playwright/test';
import { trackRuntimeErrors } from './helpers';

test.describe('Ideas Board, List, Lineage & Persistence', () => {
  test('renders seeded cards across layouts, creates cards/columns/boards, and persists edits across reload', async ({ page }, testInfo) => {
    const errors = trackRuntimeErrors(page);
    const suffix = testInfo.retry ? ` r${testInfo.retry}` : '';
    const cardTitle = `E2E Cosine Warmup Idea${suffix}`;
    const columnName = `Verified${suffix}`;

    await page.goto('/#/p/demo-rl/idea');
    await expect(page.getByText('KL Penalty Stabilization')).toBeVisible();
    await expect(page.getByText('PPO-KL Batch 128 Ablation')).toBeVisible();
    await expect(page.getByText('Baseline Calibration')).toBeVisible();

    // Switch to List and Lineage layouts
    await page.getByRole('button', { name: 'List' }).click();
    await expect(page.getByText('KL Penalty Stabilization')).toBeVisible();

    await page.getByRole('button', { name: 'Lineage' }).click();
    await expect(page.getByText('KL Penalty Stabilization')).toBeVisible();
    await expect(page.getByText('PPO-KL Batch 128 Ablation')).toBeVisible();

    // Return to Board layout
    await page.getByRole('button', { name: 'Board' }).click();

    // Create a new card via top-right "New card" button
    await page.getByRole('button', { name: 'New card' }).click();
    const createDialog = page.getByRole('dialog');
    await createDialog.getByPlaceholder('Card title…').fill(cardTitle);
    await createDialog.getByRole('button', { name: 'Create' }).click();
    await expect(page.getByRole('heading', { name: 'New Card' })).toBeHidden();

    // Creating a card opens ThoughtBlockPeek modal; verify title, hidden filepath, freeform body (no Hypothesis/Conclusion boxes), and Open in tab
    const peekDialog = page.getByRole('dialog');
    await expect(peekDialog).toBeVisible();
    await expect(peekDialog.locator('input[type="text"], input:not([type])').first()).toHaveValue(cardTitle);
    await expect(peekDialog).not.toContainText('projects/demo-rl/cards/');
    await expect(peekDialog.getByText(/Hypothesis & Conclusion/)).toHaveCount(0);
    await expect(peekDialog.getByPlaceholder('What hypothesis is this experiment testing?')).toHaveCount(0);

    // Open card in standalone tab (identical to Notes sidebar card new-tab)
    await peekDialog.getByRole('link', { name: 'Open in tab' }).click();
    await expect(page).toHaveURL(/#\/p\/demo-rl\/view\/note\?/);
    await expect(peekDialog).toBeHidden();
    await page.getByRole('button', { name: 'Ideas', exact: true }).click();

    // Add a custom column and verify it persists after reload
    await page.getByRole('button', { name: 'Add column' }).click();
    await page.getByPlaceholder('Column name…').fill(columnName);
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByRole('button', { name: new RegExp(columnName) })).toBeVisible();

    // Reload and verify both new card and custom column persisted on disk
    await page.reload();
    await expect(page.getByText(cardTitle)).toBeVisible();
    await expect(page.getByRole('button', { name: new RegExp(columnName) })).toBeVisible();

    errors.assertClean();
  });
});
