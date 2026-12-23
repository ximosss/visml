import { expect, test } from '@playwright/test';
import { trackRuntimeErrors } from './helpers';

test.describe('Rollouts, Multimodal Tables & Artifacts', () => {
  test('navigates Rollouts traces, Samples tables, and Artifacts models/datasets/lineage', async ({ page }) => {
    const errors = trackRuntimeErrors(page);

    // 1. Rollouts -> Traces
    await page.goto('/#/p/demo-rl/workspace/rollouts');
    await expect(page.getByText('gsm8k-000').first()).toBeVisible();

    // Click a trace row to inspect conversation messages, tool events & reward components
    await page.getByText('gsm8k-000').first().click();
    await expect(page.getByText(/Compute the sum of the first 5 integers/).first()).toBeVisible();
    await expect(page.getByText(/python_eval/).first()).toBeVisible();
    // Close trace detail dialog before switching Rollouts sub-tab
    await page.keyboard.press('Escape');

    // Switch to Samples (multimodal tables) sub-tab inside Rollouts
    await page.getByRole('button', { name: 'Samples', exact: true }).click();
    await expect(page.getByText('math-001').first()).toBeVisible();
    await expect(page.getByText('Solve x^2 - 5x + 6 = 0').first()).toBeVisible();

    // 2. Artifacts -> Models & Datasets & Lineage
    await page.goto('/#/p/demo-rl/workspace/artifacts');
    await expect(page.getByText(/policy-ckpt/i).first()).toBeVisible();

    // Click policy-ckpt to open detail inspector
    await page.getByText(/policy-ckpt/i).first().click();
    await expect(page.getByText(/policy-v2\.safetensors|v0|v1/i).first()).toBeVisible();

    // Switch to Datasets sub-tab
    await page.goto('/#/p/demo-rl/workspace/artifacts/dataset');
    await expect(page.getByText(/math-bench/i).first()).toBeVisible();

    // Switch to Lineage sub-tab
    await page.goto('/#/p/demo-rl/workspace/artifacts/lineage');
    await expect(page.getByText(/improved-s1/i).first()).toBeVisible();
    await expect(page.getByText(/policy-ckpt|math-bench/i).first()).toBeVisible();

    errors.assertClean();
  });
});
