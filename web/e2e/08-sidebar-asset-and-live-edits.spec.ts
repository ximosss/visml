import { expect, test } from '@playwright/test';
import { PNG_1X1_BUFFER, trackRuntimeErrors } from './helpers';

test.describe('Sidebar Asset Search/Inline Rename, Live Checkbox Edit & Rollout Filtering', () => {
  test('searches assets, performs sidebar inline asset rename, toggles GFM checkbox in Idea card, and filters Rollouts', async ({ page, request }, testInfo) => {
    const errors = trackRuntimeErrors(page);
    const suffix = testInfo.retry ? `-r${testInfo.retry}` : '';
    const srcAssetName = `sidebar-loss${suffix}.png`;
    const srcAssetPath = `projects/demo-rl/notes/assets/${srcAssetName}`;
    const renamedStem = `sidebar-renamed-plot${suffix}`;
    const renamedAssetName = `${renamedStem}.png`;
    const cardTitle = `E2E Checkbox Card${suffix}`;

    // Provision dedicated per-attempt asset & idea card so this spec is order-independent and retry-safe
    const up = await request.post(
      '/api/vis/v1/notes-assets?note_path=projects%2Fdemo-rl%2Fnotes%2Fanalysis.md&filename=sidebar-src.png',
      { data: PNG_1X1_BUFFER, headers: { 'Content-Type': 'application/octet-stream' } },
    );
    expect(up.status()).toBe(200);
    const upBody = await up.json() as { path: string };
    const ren = await request.post('/api/vis/v1/notes-assets/rename', {
      data: { old_path: upBody.path, new_path: srcAssetPath, update_references: false },
    });
    expect(ren.status()).toBe(200);

    const createdCard = await request.post('/api/vis/v1/projects/demo-rl/ideas', {
      data: { title: cardTitle, hypothesis: 'Verify live checkbox persistence' },
    });
    expect(createdCard.status()).toBe(200);
    const createdBody = await createdCard.json() as { path: string };
    const patchCard = await request.patch('/api/vis/v1/ideas/properties', {
      data: {
        path: createdBody.path,
        patch: { status: 'doing' },
        body: '## Notes\n\nTracking `eval/reward` for live checkbox toggle.\n',
        force: true,
      },
    });
    expect(patchCard.status()).toBe(200);

    // 1. Notes sidebar search finds both notes and image assets; sidebar inline asset rename works cleanly
    await page.goto('/#/p/demo-rl/idea');
    await page.getByRole('tab', { name: /^Notes/ }).click();

    const searchBox = page.getByPlaceholder('Search notes…');
    await searchBox.fill('sidebar-loss');
    await expect(page.getByText(/^Images \(/).first()).toBeVisible();
    await expect(page.getByText(srcAssetName).first()).toBeVisible();
    await searchBox.fill('');

    // Hover the dedicated asset row in sidebar and click its inline Rename image button
    const assetRow = page.locator('aside div.group').filter({ hasText: srcAssetName }).first();
    await assetRow.hover();
    await assetRow.getByRole('button', { name: 'Rename image' }).click();
    const inlineInput = page.locator('aside input[placeholder="New filename…"]');
    await expect(inlineInput).toBeVisible();
    await inlineInput.fill(renamedStem);
    await inlineInput.press('Enter');
    await expect(page.getByRole('button', { name: renamedAssetName })).toBeVisible();

    // 2. Open dedicated Idea card, toggle a GFM task checkbox inside LiveMarkdownEditor, and verify persistence across reload
    await page.getByRole('tab', { name: 'Cards' }).click();
    await page.getByText(cardTitle).first().click();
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
    const saveRespPromise = page.waitForResponse(
      resp =>
        (resp.url().includes('/notes/') && resp.request().method() === 'PUT') ||
        (resp.url().includes('/ideas/properties') && resp.request().method() === 'PATCH'),
    );
    await checkbox.click();
    await expect(checkbox).toBeChecked();

    // Close dialog (triggers immediate flush if not yet persisted) and wait for persistence request before reloading
    await page.keyboard.press('Escape');
    const saveResp = await saveRespPromise;
    expect(saveResp.status()).toBe(200);
    await expect(peek).toBeHidden();

    await page.reload();
    await page.getByText(cardTitle).first().click();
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
