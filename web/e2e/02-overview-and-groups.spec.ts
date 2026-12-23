import { expect, test } from '@playwright/test';
import { trackRuntimeErrors } from './helpers';

test.describe('Overview & Group Management', () => {
  test('displays project KPIs, manages groups, persists across reload, and jumps to Workspace', async ({ page }, testInfo) => {
    const errors = trackRuntimeErrors(page);
    const groupName = `e2e-ablation${testInfo.retry ? `-r${testInfo.retry}` : ''}`;

    await page.goto('/#/p/demo-rl/overview');
    await expect(page.getByText('Demo RL Benchmark').first()).toBeVisible();
    await expect(page.getByText('ppo-seeds').first()).toBeVisible();
    await expect(page.getByText('improved-s1').first()).toBeVisible();
    await expect(page.getByText('1 models · 1 datasets')).toBeVisible();

    // Create a new group from Overview
    await page.getByRole('button', { name: 'New group' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByPlaceholder(/LR ablation/i).fill(groupName);
    await dialog.getByPlaceholder('e.g. seed').fill('seed');
    // Select two runs as initial members
    await dialog.getByRole('checkbox', { name: 'baseline-s1' }).check();
    await dialog.getByRole('checkbox', { name: 'improved-s1' }).check();
    await dialog.getByRole('button', { name: 'Create group' }).click();
    await expect(dialog).toBeHidden();

    // New group appears and survives a full page reload
    await expect(page.getByText(groupName).first()).toBeVisible();
    await page.reload();
    await expect(page.getByText(groupName).first()).toBeVisible();

    // Jump from Overview's ppo-seeds group into Runs workspace
    const ppoGroupCard = page.locator('div').filter({ hasText: /^ppo-seeds/ }).first();
    await ppoGroupCard.getByRole('button').first().click();
    await expect(page).toHaveURL(/#\/p\/demo-rl\/workspace/);

    errors.assertClean();
  });
});
