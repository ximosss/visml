// Explicit, opt-in real-agent acceptance. Never discovered by the offline test runner.
const { chromium } = require(process.env.VISML_PLAYWRIGHT_MODULE || 'playwright');
const { readFileSync, realpathSync } = require('node:fs');
const { resolve } = require('node:path');
const { homedir } = require('node:os');
const assert = require('node:assert/strict');

async function main() {
  const url = process.env.VISML_BROWSER_URL;
  const directory = process.env.VISML_BROWSER_DATA_DIR;
  const agent = process.env.VISML_RESEARCH_AGENT;
  assert.equal(process.env.VISML_ALLOW_AGENT_TURN, '1', 'Explicitly set VISML_ALLOW_AGENT_TURN=1; this invokes an agent and creates a pending proposal');
  assert.ok(url && directory && agent, 'Set VISML_BROWSER_URL, VISML_BROWSER_DATA_DIR and VISML_RESEARCH_AGENT');
  assert.ok(['127.0.0.1', 'localhost'].includes(new URL(url).hostname), 'Use a loopback frontend');
  assert.notEqual(realpathSync(directory), resolve(homedir(), '.vis-ml'), 'Use an isolated database copy, not the default real-data directory');
  const token = readFileSync(resolve(directory, 'service.token'), 'utf8').trim();
  const headers = { Authorization: `Bearer ${token}` };
  const project = 'bird-text2sql-rl';
  const run = 'a23601626ef37792';
  const metric = 'eval/revisql-bird-platinum-validation/effective/agent/avg@1';
  const origin = new URL(url).origin;
  const api = `${origin}/api/vis/v1/projects/${project}`;
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1050 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    async function authenticate() {
      await page.getByRole('button', { name: 'Connect', exact: true }).click();
      await page.getByLabel('Service token', { exact: true }).fill(token);
      await page.getByRole('button', { name: 'Apply', exact: true }).click();
    }
    await page.goto(`${origin}/#/p/${project}/runs`);
    await authenticate();
    await page.getByLabel('Search runs', { exact: true }).fill(run);
    await page.getByLabel(`Plot ${run}`, { exact: true }).waitFor({ timeout: 120000 });
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await page.getByLabel(`Plot ${run}`, { exact: true }).check();
    await page.getByLabel('Search panels').fill(metric);
    await page.getByRole('button', { name: `Inspect ${metric}`, exact: true }).click();
    await page.getByLabel('Range from', { exact: true }).fill('300');
    await page.getByLabel('Range to', { exact: true }).fill('450');
    await page.getByRole('button', { name: 'Apply range', exact: true }).click();
    await page.getByRole('cell', { name: '8 / 8', exact: true }).waitFor({ timeout: 120000 });
    await page.getByRole('button', { name: 'Open research page', exact: true }).click();
    await page.waitForFunction(() => globalThis.location.hash.includes('/page/') || [...globalThis.document.querySelectorAll('dialog button')].some(button => button.textContent === 'Start a new thread'));
    const newThread = page.getByRole('button', { name: 'Start a new thread', exact: true });
    if (await newThread.isVisible()) await newThread.click();
    await page.getByRole('heading', { name: 'Ask about this metric', exact: true }).waitFor();
    const pageId = decodeURIComponent((await page.evaluate(() => globalThis.location.hash)).split('/page/')[1]);
    const getPage = () => page.request.get(`${api}/pages/${pageId}`, { headers }).then(response => response.json());
    const record = await getPage();
    assert.equal(record.view.x_axis, 'defined');
    assert.deepEqual(record.view.selection, [300, 450]);
    await page.getByLabel('Agent profile', { exact: true }).selectOption(agent);
    await page.getByLabel('Message', { exact: true }).fill('请用中文标签和阿拉伯数字，仅两行报告当前冻结选区：有限点数，以及均值。数值必须复制冻结统计的完整阿拉伯数字小数，不要四舍五入，不要使用中文数字。不要输出其他内容或其他数值，不要推导，不要使用等号。不要写文件或创建提案；现在只答复。');
    const previewResponse = page.waitForResponse(response => response.url().endsWith('/contexts/compile') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Save view & preview frozen prompt', exact: true }).click();
    const snapshot = await (await previewResponse).json();
    assert.ok(snapshot.id, 'Context compilation failed; inspect the browser error');
    assert.equal(snapshot.payload.data.series[0].statistics.count, 8);
    assert.equal(snapshot.payload.data.series[0].statistics.mean, 0.7529987373737373);
    await page.getByRole('button', { name: 'Send frozen snapshot', exact: true }).waitFor();
    const prompts = snapshot.payload.continuation_plan || { outgoing: snapshot.payload };
    for (const [branch, frozen] of Object.entries(prompts).filter(([branch]) => ['native', 'fallback', 'outgoing'].includes(branch))) {
      const label = branch === 'outgoing' ? 'Exact outgoing text' : `Exact ${branch} text`;
      const details = page.locator('details').filter({ has: page.locator('summary').filter({ hasText: label }) });
      assert.equal(await details.locator('pre').textContent(), frozen.prompt);
    }
    const startedResponse = page.waitForResponse(response => response.url().endsWith(`/threads/${record.thread_id}/turns`) && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Send frozen snapshot', exact: true }).click();
    const started = await (await startedResponse).json();
    assert.ok(started.id, 'Turn admission failed; inspect the browser error');
    const turn = page.locator('.research-turn').filter({ has: page.getByRole('heading', { name: `Turn ${started.id}`, exact: true }) });
    const terminal = turn.getByText(/^(completed|failed|cancelled|interrupted)$/);
    await terminal.waitFor({ timeout: 240000 });
    assert.equal(await terminal.innerText(), 'completed', 'Agent did not complete; inspect persisted error events');
    const events = [];
    let cursor = 0;
    while (true) {
      const batch = await page.request.get(`${api}/threads/${record.thread_id}/events?after=${cursor}&limit=1000`, { headers }).then(response => response.json());
      events.push(...batch);
      if (batch.length < 1000) break;
      const next = Math.max(...batch.map(event => event.seq));
      assert.ok(next > cursor, 'Thread cursor did not advance');
      cursor = next;
    }
    const ownEvents = events.filter(event => event.turn_id === started.id);
    const answer = ownEvents.filter(event => event.type === 'acp.agent_message_chunk').map(event => event.payload.content?.text || '').join('');
    assert.match(answer, /0\.7529987373737373/);
    const receipt = ownEvents.find(event => event.type === 'user.message');
    assert.equal(receipt.payload.snapshot_id, snapshot.id);
    const actualHash = ownEvents.find(event => event.type === 'session.started')?.payload.prompt_hash;
    const hashes = snapshot.payload.continuation_plan
      ? ['native', 'fallback'].map(branch => snapshot.payload.continuation_plan[branch].prompt_hash)
      : [snapshot.payload.prompt_hash];
    assert.ok(hashes.includes(actualHash), 'Actual outgoing text differs from both reviewed branches');
    await turn.getByRole('button', { name: 'Save as note proposal', exact: true }).click();
    await turn.getByLabel('Note path', { exact: true }).fill(`projects/${project}/notes/browser-research-${Date.now()}.md`);
    async function previewNote() {
      const response = page.waitForResponse(response => response.url().endsWith(`/turns/${started.id}/note`) && response.request().method() === 'POST');
      await turn.getByRole('button', { name: 'Preview verification', exact: true }).click();
      return (await response).json();
    }
    let verification = await previewNote();
    if (!verification.complete) {
      const bindings = verification.report.tokens.map(token => {
        assert.ok(['8', '0.7529987373737373'].includes(token.text), 'Unexpected number in answer: review its binding manually');
        return { ordinal: token.ordinal, run_id: run, metric_key: metric, statistic: token.text === '8' ? 'count' : 'mean', receipt_address: 'main' };
      });
      await turn.getByLabel('Numeric bindings', { exact: true }).fill(JSON.stringify(bindings));
      verification = await previewNote();
    }
    assert.equal(verification.complete, true, 'Strict evidence verification incomplete; inspect report');
    const savedResponse = page.waitForResponse(response => response.url().endsWith(`/turns/${started.id}/note`) && response.request().method() === 'POST');
    await turn.getByRole('button', { name: 'Create verified proposal', exact: true }).click();
    const saved = await (await savedResponse).json();
    assert.equal(saved.saved, true);
    assert.equal(saved.proposal.status, 'proposed');
    await turn.getByText('Pending review proposal created — not applied.', { exact: true }).waitFor();
    await page.reload();
    await authenticate();
    await page.getByRole('heading', { name: `Turn ${started.id}`, exact: true }).waitFor();
    assert.equal(await page.getByRole('heading', { name: `Turn ${started.id}`, exact: true }).count(), 1);
    await page.getByRole('button', { name: 'Close page', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm close', exact: true }).click();
    await page.getByRole('button', { name: 'Restore page', exact: true }).waitFor();
    await page.getByRole('link', { name: 'Research history', exact: true }).click();
    await page.locator(`[data-page-id="${pageId}"]`).getByRole('button', { name: 'Restore', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm restore', exact: true }).click();
    await page.getByRole('heading', { name: `Turn ${started.id}`, exact: true }).waitFor();
    const restored = await getPage();
    assert.equal(restored.id, pageId);
    assert.equal(restored.thread_id, record.thread_id);
    assert.deepEqual(errors, []);
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
    if (process.env.VISML_BROWSER_SCREENSHOT) await page.screenshot({ path: process.env.VISML_BROWSER_SCREENSHOT, fullPage: true });
    console.log(`PASS: configured profile ${agent}, frozen render v${snapshot.payload.render_version}, actual prompt hash, verified pending proposal, refresh/History restoration`);
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
