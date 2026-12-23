import { expect, test } from '@playwright/test';
import { PNG_1X1_BUFFER, trackRuntimeErrors } from './helpers';

test.describe('Notes KaTeX Math, Sidebar Resize & Image Asset Manager', () => {
  test('verifies KaTeX math, TOC outline, sidebar resize, image upload below frontmatter, rename with backlinks, delete, global copy & project switch reset', async ({ page, request }, testInfo) => {
    const errors = trackRuntimeErrors(page);
    const suffix = testInfo.retry ? `-r${testInfo.retry}` : '';
    const workNoteName = `e2e-asset-lab${suffix}.md`;
    const workNotePath = `projects/demo-rl/notes/${workNoteName}`;
    const refAssetName = `lab-loss-plot${suffix}.png`;
    const refAssetPath = `projects/demo-rl/notes/assets/${refAssetName}`;
    const renamedStem = `loss curve (v2${suffix})`;
    const renamedAssetName = `${renamedStem}.png`;
    const unusedAssetName = `lab-unused${suffix}.png`;
    const unusedAssetPath = `projects/demo-rl/notes/assets/${unusedAssetName}`;
    const freshNotePath = `projects/demo-rl/notes/e2e-fresh${suffix}.md`;

    // Seed dedicated per-attempt assets & note via API so seeded analysis.md/loss-plot.png stay intact across retries
    const upRef = await request.post(
      `/api/vis/v1/notes-assets?note_path=${encodeURIComponent(workNotePath)}&filename=ref.png`,
      { data: PNG_1X1_BUFFER, headers: { 'Content-Type': 'application/octet-stream' } },
    );
    expect(upRef.status()).toBe(200);
    const upRefBody = await upRef.json() as { path: string };
    const renRef = await request.post('/api/vis/v1/notes-assets/rename', {
      data: { old_path: upRefBody.path, new_path: refAssetPath, update_references: false },
    });
    expect(renRef.status()).toBe(200);

    const upUnused = await request.post(
      `/api/vis/v1/notes-assets?note_path=${encodeURIComponent(workNotePath)}&filename=unused.png`,
      { data: PNG_1X1_BUFFER, headers: { 'Content-Type': 'application/octet-stream' } },
    );
    expect(upUnused.status()).toBe(200);
    const upUnusedBody = await upUnused.json() as { path: string };
    const renUnused = await request.post('/api/vis/v1/notes-assets/rename', {
      data: { old_path: upUnusedBody.path, new_path: unusedAssetPath, update_references: false },
    });
    expect(renUnused.status()).toBe(200);

    const putWorkNote = await request.put(`/api/vis/v1/notes/${workNotePath}`, {
      data: {
        force: true,
        text: [
          '---',
          'project: demo-rl',
          '---',
          '',
          '# Asset Lab Note',
          '',
          `![Loss curve (seed 42)](assets/${refAssetName} "PPO loss")`,
          '',
          `<img src="assets/${refAssetName}" width="120" alt="HTML Loss Preview" />`,
          '',
        ].join('\n'),
      },
    });
    expect(putWorkNote.status()).toBe(200);

    if (testInfo.retry > 0) {
      await request.delete('/api/vis/v1/notes/projects/demo-rl/notes/vit-notes.md').catch(() => {});
    }

    await page.goto('/#/p/demo-rl/idea');
    await page.getByRole('tab', { name: /^Notes/ }).click();

    // 1. Select seeded analysis.md in sidebar tree and verify KaTeX math + currency + Markdown & raw HTML images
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

    // 4. Open dedicated work note, switch to Split mode, verify frontmatter is hidden in editor, upload PNG & auto-save preserves frontmatter
    await page.getByRole('button', { name: workNoteName }).click();
    await expect(page.getByRole('heading', { name: 'Asset Lab Note' })).toBeVisible();
    await page.getByRole('button', { name: 'Split' }).click();
    const editor = page.locator('textarea').first();
    await expect(editor).toBeVisible();
    expect(await editor.inputValue()).not.toContain('project: demo-rl');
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
    // Clicking Done flushes edits silently without any Save button, preserving YAML frontmatter on disk
    await page.getByRole('button', { name: 'Done' }).click();
    await expect.poll(async () => {
      const res = await request.get(`/api/vis/v1/notes/${workNotePath}`);
      const data = await res.json() as { text: string };
      return data.text;
    }).toMatch(/^---\nproject: demo-rl\n---[\s\S]*!\[e2e-upload\]\(assets\//);

    // 5. Inspect seeded loss-plot.png in NoteAssetViewer (dimensions + backlink, read-only)
    await page.getByRole('button', { name: 'loss-plot.png', exact: true }).click();
    const previewImg = page.getByAltText('loss-plot.png');
    await expect(previewImg).toBeVisible();
    await expect.poll(async () => previewImg.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(16);
    await expect(page.getByText('16 × 16 px')).toBeVisible();
    await expect(page.getByText('1 refs')).toBeVisible();
    await expect(page.getByRole('button', { name: 'projects/demo-rl/notes/analysis.md' })).toBeVisible();

    // 6. Rename dedicated ref asset from sidebar -> spaces + parens and verify backlink auto-rewrite without corrupting alt parens
    const refAssetRow = page.locator('aside div.group').filter({ hasText: refAssetName }).first();
    await page.getByRole('button', { name: refAssetName, exact: true }).click();
    await expect(page.getByAltText(refAssetName)).toBeVisible();
    await expect(page.getByRole('button', { name: workNotePath })).toBeVisible();
    await refAssetRow.hover();
    await refAssetRow.getByRole('button', { name: 'Rename image' }).click();
    const renameInput = page.getByPlaceholder('New filename…');
    await renameInput.fill(renamedStem);
    await renameInput.press('Enter');
    await expect(page.getByAltText(renamedAssetName)).toBeVisible();
    await expect(page.getByText(/updated 1 note/i)).toBeVisible();

    // Click backlink to jump back to workNotePath and verify Markdown link preserved alt parens + still renders image
    await page.getByRole('button', { name: workNotePath }).click();
    const refreshedImgs = page.locator('.prose-notebook img');
    await expect.poll(async () => refreshedImgs.first().evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await page.getByRole('button', { name: 'Split' }).click();
    const updatedSource = await page.locator('textarea').first().inputValue();
    expect(updatedSource).toContain(`![Loss curve (seed 42)](<assets/${renamedAssetName}> "PPO loss")`);
    expect(updatedSource).toContain(`<img src="assets/${renamedAssetName}" width="120" alt="HTML Loss Preview" />`);

    // 7. Delete dedicated unused asset from sidebar -> confirm via asset viewer confirmation banner
    const unusedAssetRow = page.locator('aside div.group').filter({ hasText: unusedAssetName }).first();
    await page.getByRole('button', { name: unusedAssetName }).click();
    await expect(page.getByText('Unused').first()).toBeVisible();
    await unusedAssetRow.hover();
    await unusedAssetRow.getByRole('button', { name: 'Delete image' }).click();
    // Click Confirm Delete inside the confirmation banner
    await page.locator('section').getByRole('button', { name: 'Delete image' }).click();
    await expect(page.getByRole('button', { name: unusedAssetName })).toBeHidden();

    // 8. Creating a new note while viewing an asset exits asset viewer cleanly
    await page.getByRole('button', { name: renamedAssetName, exact: true }).click();
    await expect(page.getByAltText(renamedAssetName)).toBeVisible();
    await page.getByRole('button', { name: 'New note' }).click();
    const newNoteDialog = page.getByRole('dialog');
    await newNoteDialog.locator('input').fill(freshNotePath);
    await newNoteDialog.getByRole('button', { name: 'Create' }).click();
    await expect(newNoteDialog).toBeHidden();
    await expect(page.getByAltText(renamedAssetName)).toBeHidden();
    await expect(page.locator('textarea').first()).toContainText(`# e2e-fresh${suffix}`);

    // 9. Open a note in a standalone TopBar tab from the sidebar and verify it renders and enters Edit mode cleanly
    const analysisRow = page.locator('aside div.group').filter({ hasText: 'analysis.md' }).first();
    await analysisRow.hover();
    await analysisRow.getByRole('link', { name: 'Open in tab' }).click();
    await expect(page).toHaveURL(/#\/p\/demo-rl\/view\/note\?/);
    await expect(page.getByRole('heading', { name: 'Reward Collapse Analysis' })).toBeVisible();
    await page.getByRole('button', { name: 'Edit' }).click();
    await expect(page.locator('textarea').first()).toContainText('# Reward Collapse Analysis');
    await page.getByRole('button', { name: 'Done' }).click();
    // Return to Ideas -> Notes for remaining checks
    await page.getByRole('button', { name: 'Ideas' }).click();
    await page.getByRole('tab', { name: /^Notes/ }).click();

    // 10. Global notes scope -> copy vit-notes.md from vision-ssl into demo-rl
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
    await page.getByRole('button', { name: renamedAssetName, exact: true }).click();
    await expect(page.getByAltText(renamedAssetName)).toBeVisible();
    await page.goto('/#/p/vision-ssl/idea');
    await page.getByRole('tab', { name: /^Notes/ }).click();
    await expect(page.getByAltText(renamedAssetName)).toBeHidden();
    await expect(page.getByRole('heading', { name: 'ViT Pretraining Notes' })).toBeVisible();

    errors.assertClean();
  });
});
