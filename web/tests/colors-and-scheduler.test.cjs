const assert = require('node:assert/strict');
const test = require('node:test');

const {
  PRIMARY_PALETTE_COUNT,
  SERIES_PALETTE_DARK,
  SERIES_PALETTE_LIGHT,
  buildGroupColorMap,
  buildRunColorMap,
} = require('../.test-build/lib/colors.js');

const {
  HEAVY_RUN_BYTES_THRESHOLD,
  HEAVY_RUN_ROW_THRESHOLD,
  buildWantedScopeKeys,
  computeRetryBackoffMs,
  enforceSeriesLruCap,
  metricScopeKey,
  normalizePriorityPanels,
  partitionRunChunksByWeight,
  pickNextMetricTasks,
  scopeMetricId,
  selectLookaheadSections,
} = require('../.test-build/lib/metricScheduler.js');

test('SwanLab light and dark palettes have 16 distinct matte swatches and 10 Tier-1 hues', () => {
  assert.equal(PRIMARY_PALETTE_COUNT, 10);
  assert.equal(SERIES_PALETTE_LIGHT.length, 16);
  assert.equal(SERIES_PALETTE_DARK.length, 16);
  assert.equal(new Set(SERIES_PALETTE_LIGHT).size, 16);
  assert.equal(new Set(SERIES_PALETTE_DARK).size, 16);
});

test('visible-set priority prevents collisions on large 68-run projects', () => {
  const runs = Array.from({ length: 68 }, (_, i) => ({
    id: `bird-rl-sft-v10-run-${String(i).padStart(2, '0')}`,
  }));
  // Simulate viewing 10 runs from the tail of the project (indices 50..59)
  const visible10 = runs.slice(50, 60).map(r => r.id);
  const lightMap = buildRunColorMap(runs, undefined, { theme: 'light', priorityRunIds: visible10 });
  const visibleColors = visible10.map(id => lightMap.get(id));
  assert.equal(new Set(visibleColors).size, 10);
  // All 10 visible runs must use Tier-1 high-contrast colors
  const tier1 = new Set(SERIES_PALETTE_LIGHT.slice(0, PRIMARY_PALETTE_COUNT));
  for (const hex of visibleColors) {
    assert.ok(tier1.has(hex), `expected Tier-1 color, got ${hex}`);
  }

  // Up to 16 simultaneously visible runs must all get 16 unique SwanLab colors
  const visible16 = runs.slice(30, 46).map(r => r.id);
  const darkMap = buildRunColorMap(runs, { [visible16[0]]: '#abcdef' }, { theme: 'dark', priorityRunIds: visible16 });
  assert.equal(darkMap.get(visible16[0]), '#abcdef');
  assert.equal(new Set(visible16.map(id => darkMap.get(id))).size, 16);
  assert.ok(SERIES_PALETTE_DARK.includes(darkMap.get(visible16[1])));

  // Group color map avoids collisions across groups
  const grpMap = buildGroupColorMap(['baseline', 'sft-v10', 'rl-grpo', 'rl-ppo', 'ablation'], 'light');
  assert.equal(new Set(grpMap.values()).size, 5);
});

test('metric scheduler promotes P0 over P1, tracks per-run revisions, and separates heavy runs by rows or bytes', () => {
  const normalized = normalizePriorityPanels(
    [
      { keys: ['loss/a', 'loss/b'], axis: 'step', smooth: 0, runIds: ['r1', 'r2'], priority: 1 },
      { keys: ['loss/b'], axis: 'step', smooth: 0, runIds: ['r1', 'r2'], priority: 0 },
    ],
    ['r1', 'r2'],
  );
  assert.equal(normalized.length, 1);
  assert.deepEqual(
    normalized[0].items.map(it => [it.key, it.priority]),
    [['loss/b', 0], ['loss/a', 1]],
  );

  // Per-run revision tracking: r1 is already at rev 5, r2 advanced from 3 -> 4 (live update)
  const scope = metricScopeKey('step', 0);
  const loadedRunRevs = new Map([
    [scopeMetricId(scope, 'loss/b'), new Map([['r1', 5], ['r2', 3]])],
  ]);
  const tasks = pickNextMetricTasks({
    scopesRequested: normalized,
    loadedRunRevs,
    inFlightRunKeys: new Set(),
    runRevisions: new Map([['r1', 5], ['r2', 4]]),
    primaryAxis: 'step',
    range: null,
    desiredMaxPoints: 450,
    maxTasks: 3,
    allowPriority1: false,
  });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].priority, 0);
  // Only the live updated run r2 should be queried; r1 stays cached!
  assert.deepEqual(tasks[0].body.run_ids, ['r2']);
  assert.deepEqual(tasks[0].body.metric_keys, ['loss/b']);

  // Weight partitioning isolates both tall runs (row_count) and wide runs (total_bytes)
  const chunks = partitionRunChunksByWeight(
    ['fast-1', 'wide-1', 'fast-2', 'tall-1'],
    new Map([
      ['fast-1', 200],
      ['wide-1', 500],
      ['fast-2', 300],
      ['tall-1', HEAVY_RUN_ROW_THRESHOLD + 100],
    ]),
    new Map([
      ['fast-1', 100_000],
      ['wide-1', HEAVY_RUN_BYTES_THRESHOLD + 1024],
      ['fast-2', 120_000],
      ['tall-1', 500_000],
    ]),
  );
  assert.deepEqual(chunks[0], ['fast-1', 'fast-2']);
  assert.equal(chunks.length, 3);
  assert.deepEqual(new Set([chunks[1][0], chunks[2][0]]), new Set(['wide-1', 'tall-1']));
});

test('lookahead section selection and bounded series LRU eviction protect visible panels', () => {
  const expanded = ['eval', 'train', 'loss', 'grad', 'system'];
  const visible = new Set(['train', 'loss']);
  assert.deepEqual(selectLookaheadSections(expanded, visible, 'down', 1, 1), ['grad', 'eval']);
  assert.deepEqual(selectLookaheadSections(expanded, visible, 'up', 1, 1), ['eval', 'grad']);

  const lru = new Set(['k1', 'k2', 'k3', 'k4', 'k5']);
  const protectedKeys = new Set(['k1', 'k5']);
  const evicted = enforceSeriesLruCap(lru, 3, protectedKeys);
  assert.deepEqual(evicted, ['k2', 'k3']);
  assert.deepEqual([...lru], ['k1', 'k4', 'k5']);

  const wanted = buildWantedScopeKeys(
    normalizePriorityPanels(
      [
        { keys: ['a'], axis: 'step', smooth: 0, runIds: ['r1'], priority: 0 },
        { keys: ['b'], axis: 'step', smooth: 0, runIds: ['r1'], priority: 1 },
      ],
      ['r1'],
    ),
  );
  const scope = metricScopeKey('step', 0);
  assert.ok(wanted.wantedP0.has(scopeMetricId(scope, 'a')));
  assert.ok(!wanted.wantedP0.has(scopeMetricId(scope, 'b')));
  assert.ok(wanted.wantedAll.has(scopeMetricId(scope, 'b')));
});

test('scheduler accepts newer server revisions (>=) and enforces retry backoff', () => {
  const scopesRequested = normalizePriorityPanels(
    [{ keys: ['train/loss'], axis: 'step', smooth: 0, runIds: ['r1'], priority: 0 }],
    ['r1'],
  );
  const sk = scopeMetricId(metricScopeKey('step', 0), 'train/loss');

  // Client target revision is 10, server already returned watermark 11 -> must NOT refetch.
  const aheadTasks = pickNextMetricTasks({
    scopesRequested,
    loadedRunRevs: new Map([[sk, new Map([['r1', 11]])]]),
    inFlightRunKeys: new Set(),
    runRevisions: new Map([['r1', 10]]),
    primaryAxis: 'step',
    range: null,
    desiredMaxPoints: 450,
    maxTasks: 3,
    allowPriority1: false,
  });
  assert.equal(aheadTasks.length, 0);

  // Backoff cooldown prevents immediate spin-retry after failure.
  const token = `${sk}\u0001r1\u000110`;
  const cooledTasks = pickNextMetricTasks({
    scopesRequested,
    loadedRunRevs: new Map(),
    inFlightRunKeys: new Set(),
    backoffUntil: new Map([[token, 5000]]),
    nowMs: 4500,
    runRevisions: new Map([['r1', 10]]),
    primaryAxis: 'step',
    range: null,
    desiredMaxPoints: 450,
    maxTasks: 3,
    allowPriority1: false,
  });
  assert.equal(cooledTasks.length, 0);

  // Once backoff expires, the task becomes eligible again.
  const retryTasks = pickNextMetricTasks({
    scopesRequested,
    loadedRunRevs: new Map(),
    inFlightRunKeys: new Set(),
    backoffUntil: new Map([[token, 5000]]),
    nowMs: 5000,
    runRevisions: new Map([['r1', 10]]),
    primaryAxis: 'step',
    range: null,
    desiredMaxPoints: 450,
    maxTasks: 3,
    allowPriority1: false,
  });
  assert.equal(retryTasks.length, 1);

  assert.deepEqual(
    [1, 2, 3, 4].map(attempt => computeRetryBackoffMs(attempt)),
    [1000, 2000, 4000, null],
  );
});
