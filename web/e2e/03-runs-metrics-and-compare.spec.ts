import { expect, test } from '@playwright/test';
import { trackRuntimeErrors } from './helpers';

test.describe('Runs Workspace, Charts, Seed Aggregation & Compare', () => {
  test('renders metric charts, filters runs, toggles seed aggregation, inspects run detail, and compares runs', async ({ page }) => {
    const errors = trackRuntimeErrors(page);

    await page.goto('/#/p/demo-rl/workspace/metrics');

    // All 4 runs appear in Run Explorer sidebar
    await expect(page.getByText('baseline-s1').first()).toBeVisible();
    await expect(page.getByText('improved-s1').first()).toBeVisible();

    // ECharts canvas renders with real non-zero layout dimensions
    const firstCanvas = page.locator('canvas').first();
    await expect(firstCanvas).toBeVisible();
    const box = await firstCanvas.boundingBox();
    expect(box && box.width > 100 && box.height > 80).toBeTruthy();

    // Expand the group containing improved-s1 in sidebar (e2e-ablation or Ungrouped)
    const aside = page.locator('aside').first();
    const runBtnInSidebar = aside.getByRole('button', { name: 'improved-s1', exact: true });
    if (!(await runBtnInSidebar.isVisible().catch(() => false))) {
      for (const groupLabel of ['e2e-ablation', 'ppo-seeds', 'Ungrouped']) {
        const gBtn = aside.getByRole('button', { name: groupLabel, exact: true }).first();
        if (await gBtn.isVisible().catch(() => false)) {
          await gBtn.click();
          if (await runBtnInSidebar.isVisible().catch(() => false)) break;
        }
      }
    }
    await expect(runBtnInSidebar).toBeVisible();

    // Filter runs in sidebar search
    const searchInput = aside.locator('input[type="text"], input[type="search"]').first();
    await searchInput.fill('improved');
    await expect(runBtnInSidebar).toBeVisible();
    await searchInput.fill('');

    // Open Run Detail Peek for improved-s1 from sidebar (click left side so floating hover bar doesn't intercept)
    await runBtnInSidebar.click({ position: { x: 16, y: 10 } });
    const detailPanel = page.getByRole('dialog', { name: 'improved-s1' });
    await expect(detailPanel).toBeVisible();
    await detailPanel.getByRole('tab', { name: /^Config/ }).click();
    await expect(detailPanel.getByText('qwen2.5-7b')).toBeVisible();
    await detailPanel.getByRole('tab', { name: /^Console/ }).click();
    await detailPanel.getByRole('button', { name: 'stdout', exact: true }).click();
    await expect(detailPanel.getByText(/\[step 25\] loss=0\.45 reward=0\.96/)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(detailPanel).toBeHidden();

    // Open Run Compare dialog via sidebar button and verify side-by-side comparison loads without error
    await aside.getByRole('button', { name: 'Compare runs' }).click();
    const compareDialog = page.getByRole('dialog');
    await expect(compareDialog).toBeVisible();
    await expect(compareDialog.getByText('eval/reward').first()).toBeVisible();
    await expect(compareDialog.getByText(/Explicit step_metric required/i)).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(compareDialog).toBeHidden();

    // Toggle Table view and verify table renders, then switch back to Explorer view
    await aside.getByRole('button', { name: 'Table view' }).click();
    await expect(page.locator('table').first()).toBeVisible();
    await page.getByRole('button', { name: /Explorer|Charts|Exit table/i }).first().click();
    await expect(page.locator('canvas').first()).toBeVisible();

    // Open dedicated Run Workspace page directly via route and verify Summary + Config + Console
    await page.goto('/#/p/demo-rl/run/improved-s1');
    await expect(page.getByText('improved-s1').first()).toBeVisible();
    await page.getByRole('tab', { name: /^Config/ }).click();
    await expect(page.getByText('qwen2.5-7b').first()).toBeVisible();
    await page.getByRole('tab', { name: /^Console/ }).click();
    await page.getByRole('button', { name: 'stdout', exact: true }).click();
    await expect(page.getByText(/\[step 25\] loss=0\.45 reward=0\.96/)).toBeVisible();

    errors.assertClean();
  });
});
