import { expect, test } from '@playwright/test';
import { trackRuntimeErrors } from './helpers';

test.describe('Shell, Projects, Theme & Localization', () => {
  test('renders front page, opens all projects, creates a project, and toggles theme/locale/settings', async ({ page }, testInfo) => {
    const errors = trackRuntimeErrors(page);
    const projectId = `e2e-smoke-proj${testInfo.retry ? `-r${testInfo.retry}` : ''}`;

    await page.goto('/');
    // Seeded projects appear on front page
    await expect(page.getByRole('button', { name: /Demo RL Benchmark/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /Vision SSL/i })).toBeVisible();

    // Navigate to All projects page
    await page.getByRole('button', { name: 'All projects' }).click();
    await expect(page).toHaveURL(/#\/projects$/);
    await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
    await expect(page.getByText('Demo RL Benchmark')).toBeVisible();
    await expect(page.getByText('Vision SSL')).toBeVisible();

    // Return home via Vis-ML brand menu -> Home
    await page.getByRole('button', { name: 'Vis-ML' }).click();
    await page.getByRole('menuitem', { name: 'Home' }).click();
    await expect(page.getByRole('button', { name: 'New project' })).toBeVisible();

    // Create a new project via dialog
    await page.getByRole('button', { name: 'New project' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByPlaceholder('e.g. llm-rl-math').fill(projectId);
    await dialog.getByPlaceholder(/Task, model/i).fill('Created from Playwright E2E');
    await dialog.getByRole('button', { name: 'Create' }).click();
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`#/p/${projectId}/`));
    await expect(page.getByText('Created from Playwright E2E')).toBeVisible();

    // Open Settings via More actions dropdown -> toggle Dark theme, switch to zh-CN, run storage quick check
    await page.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'Settings' }).click();
    const settingsDialog = page.getByRole('dialog');
    await expect(settingsDialog).toBeVisible();

    await settingsDialog.getByRole('button', { name: 'Dark' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    await settingsDialog.getByRole('button', { name: '中文' }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
    await expect(settingsDialog.getByRole('heading', { name: '设置' })).toBeVisible();

    // Switch back to English + Light so subsequent checks verify round-trip
    await settingsDialog.getByRole('button', { name: 'English' }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await settingsDialog.getByRole('button', { name: 'Light' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    // Storage diagnostics tab works
    await settingsDialog.getByRole('tab', { name: 'Storage' }).click();
    await settingsDialog.getByRole('button', { name: 'Quick check' }).click();
    await expect(settingsDialog.getByText(/Healthy/i)).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(settingsDialog).toBeHidden();

    errors.assertClean();
  });
});
