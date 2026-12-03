const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseLiveRoute, liveHref } = require('../.test-build/lib/liveRoute.js');
const {
  planMetricBatches,
  computeOutlierYBounds,
  hasNonFinitePoints,
  resolveRunField,
  extractRunColumns,
  runsToCsv,
  formatBytes,
} = require('../.test-build/lib/panelBank.js');

test('single-run full-page route round-trips encoded run IDs cleanly', () => {
  assert.deepEqual(
    parseLiveRoute(liveHref('bird/rl', 'run', 'run/001')),
    { project: 'bird/rl', page: 'run', runId: 'run/001' },
  );
  assert.throws(() => liveHref('bird', 'run'), /run ID/);
});

test('planMetricBatches enforces the 200,000 returned point budget for large selections', () => {
  const keys = Array.from({ length: 50 }, (_, i) => `train/m_${i}`);
  const batches = planMetricBatches(25, keys, 500, 12);
  assert.ok(batches.length > 0);
  let total = 0;
  for (const b of batches) {
    assert.ok(b.metricKeys.length >= 1 && b.metricKeys.length <= 200);
    assert.ok(b.maxPoints >= 2 && b.maxPoints <= 10000);
    assert.ok(25 * b.metricKeys.length * b.maxPoints <= 200000);
    total += b.metricKeys.length;
  }
  assert.equal(total, 50);
  assert.deepEqual(planMetricBatches(0, keys), []);
});

test('computeOutlierYBounds clips single-step extreme spikes while preserving normal spread', () => {
  const values = [1.0, 1.05, 1.1, 1.12, 1.15, 1.18, 1.2, 1.25, 1.28, 1.3, 999.0];
  const bounds = computeOutlierYBounds(values, false);
  assert.ok(bounds !== null);
  assert.ok(bounds.max < 50, `Expected spike 999 to be clipped, got max=${bounds.max}`);
  assert.ok(bounds.min <= 1.0);

  // Constant or tiny arrays return null so ECharts auto-scales
  assert.equal(computeOutlierYBounds([1, 2, 3], false), null);
  assert.equal(computeOutlierYBounds([5, 5, 5, 5, 5, 5, 5, 5, 5], false), null);
});

test('hasNonFinitePoints detects backend NaN / Infinity tags accurately', () => {
  assert.equal(hasNonFinitePoints([[{ x: 0, y: 1, step: 0, record_id: 1, timestamp: '' }]]), false);
  assert.equal(
    hasNonFinitePoints([[{ x: 0, y: null, step: 0, record_id: 1, timestamp: '', nonfinite: 'NaN' }]]),
    true,
  );
});

test('extractRunColumns flattens nested configs, detects differing keys, and exports RFC 4180 CSV', () => {
  const mk = (id, name, lr, model, acc, nested = {}) => ({
    id,
    name,
    status: 'finished',
    source: 'sdk',
    row_count: 40,
    last_step: 39,
    last_timestamp: null,
    revision: 1,
    exit_code: 0,
    shared: null,
    tags: [],
    notes: '',
    groups: [],
    provenance: {},
    config: { lr, model, _Created: 'ignored', ...nested },
    summary: { 'eval/acc': acc },
  });
  const runs = [
    mk('r1', 'run-a', 1e-5, 'qwen3', 0.71, { 'opt.json': { wd: 0.01 } }),
    mk('r2', 'run, "b"', 3e-5, 'qwen3', 0.84, { 'opt.json': { wd: 0.05 } }),
  ];

  assert.equal(resolveRunField(runs[0], 'config.opt.json.wd'), 0.01);
  const { configCols, summaryCols } = extractRunColumns(runs);
  assert.equal(configCols.find(c => c.key === 'model').differs, false);
  assert.equal(configCols.find(c => c.key === 'lr').differs, true);
  assert.equal(configCols.find(c => c.key === 'opt.json.wd').differs, true);
  assert.equal(summaryCols.find(c => c.key === 'eval/acc').numeric, true);

  const csv = runsToCsv(runs, [
    { path: 'name', label: 'name' },
    { path: 'config.lr', label: 'lr' },
    { path: 'summary.eval/acc', label: 'acc' },
  ]);
  assert.equal(csv, 'name,lr,acc\nrun-a,0.00001,0.71\n"run, ""b""",0.00003,0.84');
  assert.equal(formatBytes(2048), '2.00 KB');
});
