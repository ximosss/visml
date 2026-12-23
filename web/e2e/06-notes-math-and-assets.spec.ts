import { expect, test } from '@playwright/test';
import { PNG_1X1_BUFFER, trackRuntimeErrors } from './helpers';

test.describe('Notes KaTeX Math, Sidebar Resize & Image Asset Manager', () => {
  test('verifies KaTeX math, TOC outline, sidebar resize, image upload below frontmatter, rename with backlinks, delete, global copy & project switch reset', async ({ page }) => {
    const errors = trackRuntimeErrors(page);

    await page.goto('/#/p/demo-rl/idea');
    await page.getByRole('tab', { name: /^Notes/ }).click();

    // 1. Select analysis.md in sidebar tree and verify KaTeX math + currency + Markdown & raw HTML images
    await page.getByRole('button', { name: 'analysis.md' }).click();
    await expect(page.getByRole('heading', { name: 'Reward Collapse Analysis' })).toBeVisible();
    expect(await page.locator('.katex').count()).toBeGreaterThanOrEqual(3);
    expect(await page.locator('.nb-math-block').count()).toBe(1);
    expect(await page.locator('.katex-error').count()).toBe(0);
    await expect(page.locator('.prose-notebook')).toContainText('$100-$200');
    await expect(page.locator('.prose-notebook')).not.toContainText('$Z^J_V$');

    // Both Markdown ![](assets/loss-plot.png) AND raw HTML <img src="assets/loss-plot.png"> load real pixels
    const imgs = page.locator('.prose-notebook img');
    await expect(imgs).toHaveCount(2);
    for (let i = 0; i < 2; i += 1) {
      await expect.poll(async () => imgs.nth(i).evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    }

    // 2. Floating TOC outline exists and clicking a heading works
    const outlineNav = page.getByRole('navigation', { name: 'Outline' });
    await expect(outlineNav).toBeVisible();
    await outlineNav.hover();
    await page.getByRole('button', { name: 'Next Iterations' }).last().click();

    // 3. Resize notes sidebar via separator drag and verify persistence in localStorage
    const sidebar = page.locator('aside').first();
    const initialBox = await sidebar.boundingBox();
    expect(initialBox).not.toBeNull();
    const separator = page.getByRole('separator', { name: /Resize sidebar/i });
    const sepBox = await separator.boundingBox();
    expect(sepBox).not.toBeNull();
    await page.mouse.move(sepBox!.x + sepBox!.width / 2, sepBox!.y + 120);
    await page.mouse.down();
    await page.mouse.move(sepBox!.x + 80, sepBox!.y + 120, { steps: 6 });
    await page.mouse.up();
    const resizedBox = await sidebar.boundingBox();
    expect(resizedBox!.width).toBeGreaterThan(initialBox!.width + 40);
    const savedWidth = await page.evaluate(() => Number(window.localStorage.getItem('visml:notes-sidebar-width')));
    expect(savedWidth).toBeGreaterThan(initialBox!.width + 40);

    // 4. Switch to Split mode and upload a PNG while cursor is at 0 -> must insert BELOW YAML frontmatter
    await page.getByRole('button', { name: 'Split' }).click();
    const editor = page.locator('textarea').first();
    await expect(editor).toBeVisible();
    await editor.evaluate((el: HTMLTextAreaElement) => {
      el.focus();
      el.setSelectionRange(0, 0);
    });
    const fileInput = page.locator('input[type="file"]');
    await fileInput.setInputFiles({
      name: 'e2e-upload.png',
      mimeType: 'image/png',
      buffer: PNG_1X1_BUFFER,
    });
    await expect.poll(async () => editor.inputValue()).toContain('![e2e-upload](assets/');
    const afterUpload = await editor.inputValue();
    expect(afterUpload.startsWith('---\nproject: demo-rl\n')).toBe(true);
    // Save explicitly if still dirty (or allow 1s autosave to finish cleanly)
    const saveBtn = page.getByRole('button', { name: 'Save changes' });
    if (await saveBtn.isVisible().catch(() => false)) {
      await saveBtn.click();
    }
    await expect(saveBtn).toBeHidden();

    // 5. Inspect loss-plot.png in NoteAssetViewer (dimensions + backlink)
    await page.getByRole('button', { name: 'loss-plot.png' }).click();
    const previewImg = page.getByAltText('loss-plot.png');
    await expect(previewImg).toBeVisible();
    await expect.poll(async () => previewImg.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(16);
    await expect(page.getByText('16 × 16 px')).toBeVisible();
    await expect(page.getByText('1 refs')).toBeVisible();
    await expect(page.getByRole('button', { name: 'projects/demo-rl/notes/analysis.md' })).toBeVisible();

    // 6. Rename loss-plot.png -> "loss curve (v2)" (spaces + parens!) and verify backlink auto-rewrite without corrupting alt parens
    await page.getByRole('button', { name: 'Rename image' }).last().click();
    const renameInput = page.getByPlaceholder('New filename…');
    await renameInput.fill('loss curve (v2)');
    await renameInput.press('Enter');
    await expect(page.getByAltText('loss curve (v2).png')).toBeVisible();
    await expect(page.getByText(/updated 1 note/i)).toBeVisible();

    // Click backlink to jump back to analysis.md and verify Markdown link preserved alt parens + still renders image
    await page.getByRole('button', { name: 'projects/demo-rl/notes/analysis.md' }).click();
    const updatedSource = await page.locator('textarea').first().inputValue();
    expect(updatedSource).toContain('![Loss curve (seed 42)](<assets/loss curve (v2).png> "PPO loss")');
    expect(updatedSource).toContain('<img src="assets/loss curve (v2).png" width="120" alt="HTML Loss Preview" />');
    const refreshedImgs = page.locator('.prose-notebook img');
    await expect.poll(async () => refreshedImgs.first().evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(16);

    // 7. Delete unused-fig.png via asset viewer confirmation banner
    await page.getByRole('button', { name: 'unused-fig.png' }).click();
    await expect(page.getByText('Unused').first()).toBeVisible();
    await page.getByRole('button', { name: 'Delete image' }).last().click();
    // Click Confirm Delete inside the confirmation banner
    await page.getByRole('button', { name: 'Delete image' }).last().click();
    await expect(page.getByRole('button', { name: 'unused-fig.png' })).toBeHidden();

    // 8. Creating a new note while viewing an asset exits asset viewer cleanly
    await page.getByRole('button', { name: 'loss curve (v2).png' }).click();
    await expect(page.getByAltText('loss curve (v2).png')).toBeVisible();
    await page.getByRole('button', { name: 'New note' }).click();
    const newNoteDialog = page.getByRole('dialog');
    await newNoteDialog.locator('input').fill('projects/demo-rl/notes/e2e-fresh.md');
    await newNoteDialog.getByRole('button', { name: 'Create' }).click();
    await expect(newNoteDialog).toBeHidden();
    await expect(page.getByAltText('loss curve (v2).png')).toBeHidden();
    await expect(page.locator('textarea').first()).toContainText('# e2e-fresh');

    // 9. Global notes scope -> copy vit-notes.md from vision-ssl into demo-rl
    await page.getByRole('button', { name: /All projects|Global/i }).first().click();
    await expect(page.getByText('vit-notes.md')).toBeVisible();
    await page.getByText('vit-notes.md').click();
    await expect(page.getByRole('heading', { name: 'ViT Pretraining Notes' })).toBeVisible();
    await page.getByRole('button', { name: /Copy to demo-rl/i }).first().click();
    const copyDialog = page.getByRole('dialog');
    await expect(copyDialog).toBeVisible();
    await copyDialog.getByRole('button', { name: /Copy note/i }).click();
    await expect(copyDialog).toBeHidden();
    await expect(page.getByText(/copied_from/i).first()).toBeVisible();

    // 10. Switching projects while viewing an image asset resets asset viewer instead of leaking previous project's image
    await page.getByRole('button', { name: 'loss curve (v2).png' }).click();
    await expect(page.getByAltText('loss curve (v2).png')).toBeVisible();
    await page.goto('/#/p/vision-ssl/idea');
    await page.getByRole('tab', { name: /^Notes/ }).click();
    await expect(page.getByAltText('loss curve (v2).png')).toBeHidden();
    await expect(page.getByRole('heading', { name: 'ViT Pretraining Notes' })).toBeVisible();

    errors.assertClean();
  });
});
