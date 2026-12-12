// Opt-in real-data browser acceptance for the Notebook workspace (never part of offline CI).
// Requires a running loopback backend + Vite dev server pointed at an isolated bird-text2sql-rl copy.
// See docs/guides/WEB.md for setup details.
const { chromium } = require(process.env.VISML_PLAYWRIGHT_MODULE || 'playwright');
const { realpathSync } = require('node:fs');
const { homedir } = require('node:os');
const { resolve } = require('node:path');
const assert = require('node:assert/strict');

async function main() {
  const url = process.env.VISML_BROWSER_URL;
  const directory = process.env.VISML_BROWSER_DATA_DIR;
  const project = process.env.VISML_BROWSER_PROJECT || 'bird-text2sql-rl';
  assert.ok(url && directory, 'Set VISML_BROWSER_URL and VISML_BROWSER_DATA_DIR explicitly');
  assert.ok(['127.0.0.1', 'localhost'].includes(new URL(url).hostname), 'Use a loopback frontend');
  assert.notEqual(
    realpathSync(directory),
    resolve(homedir(), '.vis-ml'),
    'Use an isolated database copy, not the default real-data directory',
  );

  const origin = new URL(url).origin;
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1100 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));

    // Verify backend API is reachable without any local service token
    const overviewResp = await page.request.get(`${origin}/api/vis/v1/projects/${encodeURIComponent(project)}/overview`);
    assert.equal(overviewResp.status(), 200, 'Expected local /overview API to succeed without token');
    const overview = await overviewResp.json();
    assert.equal(overview.project.id, project);
    assert.ok(overview.counts.runs > 0, 'Expected isolated real-data project to contain runs');

    // 1. Overview route renders without token prompts or page errors
    await page.goto(`${origin}/#/p/${encodeURIComponent(project)}/overview`);
    await page.getByRole('button', { name: /Workspace/i }).waitFor({ timeout: 30000 });
    await page.getByRole('button', { name: /Ideas/i }).waitFor({ timeout: 30000 });

    // 2. Navigate to Workspace -> Metrics and wait for real runs & metric charts
    await page.goto(`${origin}/#/p/${encodeURIComponent(project)}/workspace/metrics`);
    await page.locator('canvas').first().waitFor({ timeout: 120000 });

    if (process.env.VISML_BROWSER_SCREENSHOT) {
      await page.screenshot({ path: process.env.VISML_BROWSER_SCREENSHOT, fullPage: true });
    }

    // 3. Navigate across Rollouts, Artifacts, and Ideas tabs cleanly
    for (const hash of [
      `#/p/${encodeURIComponent(project)}/workspace/rollouts`,
      `#/p/${encodeURIComponent(project)}/workspace/artifacts/model`,
      `#/p/${encodeURIComponent(project)}/idea`,
    ]) {
      await page.goto(`${origin}/${hash}`);
      await page.waitForTimeout(500);
    }

    // Verify no credentials were persisted into browser storage
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
    assert.deepEqual(errors, []);
    console.log(
      `PASS: Notebook workspace real-data check for ${project} (${overview.counts.runs} runs, ${overview.metric_keys.length} metrics, 0 page errors)`,
    );
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
