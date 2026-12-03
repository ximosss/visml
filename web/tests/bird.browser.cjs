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
    const button = name => page.getByRole('button', { name, exact: true });
    const run = 'a23601626ef37792';
    const baseline = '0858bb6b0573a77a';
    await button('Connect').click();
    await page.getByLabel('Service token', { exact: true }).fill('invalid-test-token');
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await page.getByText('Live authorization failed.', { exact: false }).waitFor();
    await button('Connection').click();
    await page.getByLabel('Service token', { exact: true }).fill(token);
    await button('Apply').click();
    await page.getByText('Live updates', { exact: true }).waitFor({ timeout: 120000 });
    await page.getByRole('link', { name: /^Tracked runs \d+/ }).waitFor();
    await page.getByRole('link', { name: 'Open workspace', exact: true }).click();
    await page.getByLabel('Search runs', { exact: true }).fill(run);
    await page.getByLabel(`Plot ${run}`, { exact: true }).waitFor();
    await button('Clear').click();
    await page.getByLabel(`Plot ${run}`, { exact: true }).check();
    const inspect = async key => {
      await page.getByLabel('Search panels').fill(key);
      await button(`Inspect ${key}`).click();
    };
    const key = 'eval/revisql-bird-platinum-validation/effective/agent/avg@1';
    await inspect(key);
    await page.getByRole('cell', { name: '70 / 70', exact: true }).waitFor({ timeout: 120000 });
    assert.match(await page.getByRole('dialog').getByRole('table').innerText(), /prime_step/);
    await page.getByLabel('Range from', { exact: true }).fill('300');
    await page.getByLabel('Range to', { exact: true }).fill('450');
    await button('Apply range').click();
    await page.getByRole('cell', { name: '8 / 8', exact: true }).waitFor({ timeout: 120000 });
    await page.getByText('Exact query statistics and resolved axes', { exact: true }).click();
    assert.match(await page.getByRole('dialog').innerText(), /0\.7529987373737373/);
    if (process.env.VISML_BROWSER_SCREENSHOT) await page.screenshot({ path: process.env.VISML_BROWSER_SCREENSHOT, fullPage: true });
    await button('Close dialog').click();
    await page.getByLabel('Search runs', { exact: true }).fill(baseline);
    await page.getByLabel(`Plot ${baseline}`, { exact: true }).check();
    const reward = 'train/agg/effective/agent/reward/mean';
    let request;
    page.on('response', response => {
      if (response.url().endsWith('/metrics/query') && response.request().postDataJSON().metric_keys.includes(reward)
          && response.request().postDataJSON().run_ids.length === 2 && response.ok()) request = response;
    });
    await inspect(reward);
    await page.getByRole('cell', { name: '1336 / 1336', exact: true }).waitFor({ timeout: 120000 });
    await page.getByRole('cell', { name: '2 / 2', exact: true }).waitFor();
    const stats = page.getByText('Exact query statistics and resolved axes', { exact: true });
    await stats.click();
    const details = page.getByRole('dialog').getByRole('table');
    assert.match(await page.getByRole('dialog').innerText(), /-0\.1484375/);
    assert.match(await page.getByRole('dialog').innerText(), /0\.67270399944851/);
    assert.ok(await details.isVisible());
    assert.equal((await request.json()).series.find(series => series.original_count === 1336).points.length, 500);
    await button('Close dialog').click();
    await page.getByLabel('Search runs', { exact: true }).fill(run);
    await page.getByRole('link', { name: 'bird-revisql-qwen3-4b-promptfmt-v4-pilot40-20260913', exact: true }).click();
    await page.getByRole('heading', { name: /Config/ }).waitFor();
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
    assert.deepEqual(errors, []);
    console.log('PASS: real bird Overview, run IDs/detail, evaluation range, reward comparison/sampling, auth rejection and memory-only token');
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
