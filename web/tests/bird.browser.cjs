// Opt-in real-data acceptance, never part of offline/default CI. See docs/guides/WEB.md.
const { chromium } = require(process.env.VISML_PLAYWRIGHT_MODULE || 'playwright');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const assert = require('node:assert/strict');

async function main() {
  const url = process.env.VISML_BROWSER_URL;
  const directory = process.env.VISML_BROWSER_DATA_DIR;
  assert.ok(url && directory, 'Set VISML_BROWSER_URL and VISML_BROWSER_DATA_DIR explicitly');
  assert.ok(['127.0.0.1', 'localhost'].includes(new URL(url).hostname), 'Use a loopback frontend');
  const token = readFileSync(resolve(directory, 'service.token'), 'utf8').trim();
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1100 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(new URL('/#/p/bird-text2sql-rl/overview', url).href);
    await page.getByLabel('Service token', { exact: true }).fill('invalid-test-token');
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await page.getByText('Live authorization failed.', { exact: false }).waitFor();
    await page.getByLabel('Service token', { exact: true }).fill(token);
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await page.locator('.live-status.live').waitFor({ timeout: 120000 });
    await page.getByRole('heading', { name: /\d+ runs ·/ }).waitFor();
    await page.getByRole('link', { name: /^Runs \(/ }).click();
    await page.getByLabel('Compare 0858bb6b0573a77a', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Clear selection', exact: true }).click();
    await page.getByLabel('Compare a23601626ef37792', { exact: true }).check();
    await page.getByRole('button').filter({ has: page.getByText('bird-revisql-qwen3-4b-promptfmt-v4-pilot40-20260913', { exact: true }) }).click();
    const key = 'eval/revisql-bird-platinum-validation/effective/agent/avg@1';
    await page.getByLabel('Search catalog', { exact: false }).fill(key);
    await page.getByLabel('Metric', { exact: true }).selectOption(key);
    await page.getByRole('cell', { name: '70 / 70 / 70', exact: true }).waitFor({ timeout: 120000 });
    assert.match(await page.locator('table').innerText(), /prime_step/);
    await page.getByText('Config', { exact: true }).click();
    await page.getByText('Summary (recorded values)', { exact: true }).click();
    await page.getByLabel('Range from', { exact: true }).fill('300');
    await page.getByLabel('Range to', { exact: true }).fill('450');
    await page.getByRole('button', { name: 'Apply range', exact: true }).click();
    await page.getByRole('cell', { name: '8 / 8 / 8', exact: true }).waitFor({ timeout: 120000 });
    await page.getByText('Exact query statistics and resolved axes', { exact: true }).click();
    assert.match(await page.locator('body').innerText(), /0\.7529987373737373/);
    if (process.env.VISML_BROWSER_SCREENSHOT) await page.screenshot({ path: process.env.VISML_BROWSER_SCREENSHOT, fullPage: true });
    await page.getByRole('button', { name: 'Clear range', exact: true }).click();
    await page.getByLabel('Compare 0858bb6b0573a77a', { exact: true }).check();
    const reward = 'train/agg/effective/agent/reward/mean';
    await page.getByLabel('Search catalog', { exact: false }).fill(reward);
    await page.getByLabel('Metric', { exact: true }).selectOption(reward);
    await page.getByRole('cell', { name: '500 / 500 / 1336', exact: true }).waitFor({ timeout: 120000 });
    await page.getByRole('cell', { name: '2 / 2 / 2', exact: true }).waitFor();
    const statistics = page.locator('.live-json').filter({ hasText: 'Exact query statistics and resolved axes' });
    if (await statistics.getAttribute('open') === null) await statistics.locator('summary').click();
    assert.match(await statistics.innerText(), /-0\.1484375/);
    assert.match(await statistics.innerText(), /0\.67270399944851/);
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
    assert.deepEqual(errors, []);
    console.log('PASS: real bird Overview, run IDs/detail, evaluation range, reward comparison/sampling, auth rejection and memory-only token');
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
