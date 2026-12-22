const assert = require('node:assert/strict');
const test = require('node:test');

const {
  PRIMARY_PALETTE_COUNT,
  SERIES_PALETTE_DARK,
  SERIES_PALETTE_LIGHT,
  buildGroupColorMap,
  buildRunColorMap,
  formatCompactNumber,
} = require('../.test-build/lib/colors.js');

const { extractCardFrontmatterSummary } = require('../.test-build/lib/markdownOutline.js');

const {
  HEAVY_RUN_BYTES_THRESHOLD,
  HEAVY_RUN_ROW_THRESHOLD,
  buildWantedScopeKeys,
  computeRetryBackoffMs,
  enforceSeriesLruCap,
  mergeMonotonicMetricSeries,
  metricScopeKey,
  normalizePriorityPanels,
  partitionRunChunksByWeight,
  pickNextMetricTasks,
  scopeMetricId,
  selectLookaheadSections,
} = require('../.test-build/lib/metricScheduler.js');

const {
  isSameLayoutPayload,
  reconcileLayoutConflict,
  serializeProjectLayoutWrite,
} = require('../.test-build/lib/notebookLayout.js');

test('SwanLab light and dark palettes have 16 distinct matte swatches and 10 Tier-1 hues', () => {
  assert.equal(PRIMARY_PALETTE_COUNT, 10);
  assert.equal(SERIES_PALETTE_LIGHT.length, 16);
  assert.equal(SERIES_PALETTE_DARK.length, 16);
  assert.equal(new Set(SERIES_PALETTE_LIGHT).size, 16);
  assert.equal(new Set(SERIES_PALETTE_DARK).size, 16);
});

test('formatCompactNumber scales billions, trillions, scientific notation, and tiny floats cleanly', () => {
  assert.equal(formatCompactNumber(0), '0');
  assert.equal(formatCompactNumber(Number.NaN), '—');
  assert.equal(formatCompactNumber(Number.POSITIVE_INFINITY), '—');
  assert.equal(formatCompactNumber(1.23456789e-9), '1.23e-9');
  assert.equal(formatCompactNumber(0.70617, 5), '0.70617');
  assert.equal(formatCompactNumber(49000), '49.0k');
  assert.equal(formatCompactNumber(2_500_000), '2.5M');
  assert.equal(formatCompactNumber(3_450_000_000), '3.45B');
  assert.equal(formatCompactNumber(9_876_543_210_123.5), '9.88T');
  assert.equal(formatCompactNumber(-15_000_000_000_000), '-15T');
  assert.equal(formatCompactNumber(2.5e16), '2.50e+16');
});

test('extractCardFrontmatterSummary parses title, hypothesis, and conclusion for body-less card notes', () => {
  const md = `---
id: idea-1
title: Check precision
hypothesis: Floats roundtrip cleanly
conclusion: Verified exact float64
status: done
---
`;
  assert.deepEqual(extractCardFrontmatterSummary(md), {
    title: 'Check precision',
    hypothesis: 'Floats roundtrip cleanly',
    conclusion: 'Verified exact float64',
  });
  assert.equal(extractCardFrontmatterSummary('# Plain markdown\n\nNo frontmatter'), null);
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

test('scheduler coalesces newer targets while an older revision for the same (scope, key, run) is in flight', () => {
  const scopesRequested = normalizePriorityPanels(
    [{ keys: ['loss'], axis: 'step', smooth: 0, runIds: ['r1'], priority: 0 }],
    ['r1'],
  );
  const sk = scopeMetricId(metricScopeKey('step', 0), 'loss');
  const inFlight = new Set([`${sk}\u0001r1\u0001101`]);

  // Same revision 101 in flight -> do not dispatch
  assert.equal(
    pickNextMetricTasks({
      scopesRequested,
      loadedRunRevs: new Map(),
      inFlightRunKeys: inFlight,
      runRevisions: new Map([['r1', 101]]),
      primaryAxis: 'step',
      range: null,
      desiredMaxPoints: 250,
      maxTasks: 3,
      allowPriority1: false,
    }).length,
    0,
  );

  // Newer target 102 while 101 is still in flight -> coalesce instead of launching overlapping build
  assert.equal(
    pickNextMetricTasks({
      scopesRequested,
      loadedRunRevs: new Map(),
      inFlightRunKeys: inFlight,
      runRevisions: new Map([['r1', 102]]),
      primaryAxis: 'step',
      range: null,
      desiredMaxPoints: 250,
      maxTasks: 3,
      allowPriority1: false,
    }).length,
    0,
  );
});

test('mergeMonotonicMetricSeries enforces actual server watermarks and rejects stale out-of-order responses', () => {
  const loadedRevs = new Map([['r1', 102]]);
  const existingRows = [{ run_id: 'r1', revision: 102, value: 'v102' }];

  // Stale response (rev 101) arrives after rev 102 -> MUST be discarded
  const stale = mergeMonotonicMetricSeries({
    existingRows,
    returnedRows: [{ run_id: 'r1', revision: 101, value: 'v101' }],
    requestedRunIds: ['r1'],
    targetRevs: new Map([['r1', 101]]),
    serverWatermarks: { r1: 101 },
    loadedRevs,
  });
  assert.deepEqual(stale.discardedRunIds, ['r1']);
  assert.deepEqual(stale.acceptedRunIds, []);
  assert.equal(loadedRevs.get('r1'), 102);
  assert.deepEqual(stale.nextRows, existingRows);

  // Catch-up response: target is 105, server returns actual watermark 103 -> accept 103, do NOT fabricate 105
  const catchup = mergeMonotonicMetricSeries({
    existingRows,
    returnedRows: [{ run_id: 'r1', revision: 103, value: 'v103' }],
    requestedRunIds: ['r1'],
    targetRevs: new Map([['r1', 105]]),
    serverWatermarks: { r1: 103 },
    loadedRevs,
  });
  assert.deepEqual(catchup.acceptedRunIds, ['r1']);
  assert.deepEqual(catchup.catchupRunIds, ['r1']);
  assert.equal(loadedRevs.get('r1'), 103);
  assert.equal(catchup.nextRows[0].value, 'v103');

  // Missing server watermark -> MUST NOT fabricate targetRev or overwrite verified revision 103
  const missing = mergeMonotonicMetricSeries({
    existingRows: catchup.nextRows,
    returnedRows: [{ run_id: 'r1', revision: 105, value: 'v-unverified' }],
    requestedRunIds: ['r1'],
    targetRevs: new Map([['r1', 105]]),
    serverWatermarks: {},
    loadedRevs,
  });
  assert.deepEqual(missing.acceptedRunIds, []);
  assert.deepEqual(missing.discardedRunIds, ['r1']);
  assert.deepEqual(missing.catchupRunIds, ['r1']);
  assert.equal(loadedRevs.get('r1'), 103);
  assert.equal(missing.nextRows[0].value, 'v103');
});

test('reconcileLayoutConflict handles idempotent commits, disjoint 3-way merges, and real conflicts', () => {
  const base = { panels: [], collapsed_sections: ['a'], grid_cols: 3 };
  const localSame = { panels: [], collapsed_sections: ['a'], grid_cols: 3 };
  assert.deepEqual(reconcileLayoutConflict(base, localSame, base), {
    status: 'already_committed',
  });
  assert.equal(isSameLayoutPayload(base, localSame), true);

  // Disjoint edits: local changed collapsed_sections, remote changed grid_cols -> clean merge
  const localEdit = { panels: [], collapsed_sections: ['a', 'b'], grid_cols: 3 };
  const remoteEdit = { panels: [], collapsed_sections: ['a'], grid_cols: 2 };
  const merged = reconcileLayoutConflict(base, localEdit, remoteEdit);
  assert.equal(merged.status, 'merged');
  assert.deepEqual(merged.payload, { panels: [], collapsed_sections: ['a', 'b'], grid_cols: 2 });

  // Concurrent conflicting edit on the same field -> report conflict without silent clobber
  const remoteConflict = { panels: [], collapsed_sections: ['c'], grid_cols: 3 };
  const conflict = reconcileLayoutConflict(base, localEdit, remoteConflict);
  assert.deepEqual(conflict, {
    status: 'conflict',
    conflictingFields: ['collapsed_sections'],
  });
});

test('serializeProjectLayoutWrite runs same-key mutations sequentially without races', async () => {
  const order = [];
  const p1 = serializeProjectLayoutWrite('proj:runs', async () => {
    order.push('start-1');
    await new Promise(r => setTimeout(r, 15));
    order.push('end-1');
    return 1;
  });
  const p2 = serializeProjectLayoutWrite('proj:runs', async () => {
    order.push('start-2');
    order.push('end-2');
    return 2;
  });
  assert.deepEqual(await Promise.all([p1, p2]), [1, 2]);
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);
});

test('viewport promotions preserve useful in-flight work and discard obsolete run selections', () => {
  const { requestPriority } = require('../.test-build/lib/metricScheduler.js');
  const scopes = [{ scope: 's', items: [
    { key: 'a', runIds: ['r1'], priority: 0 },
    { key: 'b', runIds: ['r2'], priority: 1 },
  ] }];
  const request = { scope: 's', keys: ['a', 'b'], runIds: ['r2'] };
  assert.equal(requestPriority(scopes, request), 1);
  scopes[0].items[1].priority = 0;
  assert.equal(requestPriority(scopes, request), 0);
  assert.equal(requestPriority(scopes, { ...request, runIds: ['r3'] }), null);
});

test('viewport plan shares mixed card boundaries and prioritizes visible pages before lookahead', () => {
  const { indexSectionPages, planViewport } = require('../.test-build/lib/sectionPages.js');
  const pages = indexSectionPages(
    [['hidden', []], ['a', [1, 2, 3, 4]], ['b', [5]], ['c', [6]], ['d', [7]]],
    new Map([['a', ['viz']]]), new Map([['a', ['panel', 'custom']]]), 2, { a: 1, b: -1 },
  );
  const collapsed = new Set(['hidden']);
  const { requests } = planViewport(pages, collapsed, new Set(['a']), 'down');
  assert.equal(requests[0].page, pages.get('a').current);
  assert.deepEqual(requests[0].page.pageCustomLines, ['custom']);
  assert.deepEqual(requests.map(r => r.page.pageMetrics), [[1], [2, 3], [], [5]]);
  assert.deepEqual(requests.map(r => r.priority), [0, 1, 1, 1]);
  assert.deepEqual([...planViewport(pages, collapsed, new Set(['deleted']), 'up').active], ['a', 'b', 'c']);
});

test('line transforms reuse unchanged point arrays and respect changed X data and smoothing', () => {
  const { prepareLinePoints } = require('../.test-build/lib/lineChart.js');
  const points = [1, 3, 5].map((y, i) => ({ x: 100 + i, y, step: i, record_id: i }));
  const opts = { relative: true, sampling: 'full', smoothing: 0.5, method: 'ema' };
  const first = prepareLinePoints(points, undefined, opts);
  assert.deepEqual(first.map(p => p.x), [0, 1, 2]);
  assert.equal(prepareLinePoints(points, undefined, { ...opts }), first);
  assert.notEqual(prepareLinePoints(points.slice(), undefined, opts), first);
  assert.notEqual(prepareLinePoints(points, undefined, { ...opts, smoothing: 0.8 }), first);
  const xy = { ...opts, relative: false, smoothing: 0 };
  const aligned = prepareLinePoints(points, points, xy);
  assert.deepEqual(aligned.map(p => p.x), [1, 3, 5]);
  const newX = points.map(p => ({ ...p, y: p.y + 2 }));
  assert.deepEqual(prepareLinePoints(points, newX, xy).map(p => p.x), [3, 5, 7]);
  assert.deepEqual(points.map(p => p.x), [100, 101, 102]);
});

test('line transforms retain multiple concurrent panel transforms and stable missing x_metric refs', () => {
  const { prepareLinePoints, buildChartData } = require('../.test-build/lib/lineChart.js');
  const points = [1, 3, 5, 7].map((y, i) => ({ x: i, y, step: i, record_id: i }));
  const smoothA = { relative: false, sampling: 'full', smoothing: 0.4, method: 'ema' };
  const smoothB = { relative: false, sampling: 'full', smoothing: 0.8, method: 'ema' };
  const outA1 = prepareLinePoints(points, undefined, smoothA);
  const outB1 = prepareLinePoints(points, undefined, smoothB);
  assert.equal(prepareLinePoints(points, undefined, { ...smoothA }), outA1);
  assert.equal(prepareLinePoints(points, undefined, { ...smoothB }), outB1);

  const input = {
    keys: ['loss'],
    panel: { x_metric: 'missing_axis' },
    runIds: ['a'],
    series: new Map([['loss', [{ run_id: 'a', original_count: 4, points }]]]),
    transform: { relative: false, sampling: 'full', smoothing: 0, method: 'ema' },
    grouping: { runGroupBy: '', groupShading: 'std', runByIdMap: new Map(), groupNameMap: new Map() },
    colors: { theme: 'light', groupColorMap: new Map(), runColorMap: new Map(), runLabelMap: new Map() },
  };
  const first = buildChartData(input);
  const second = buildChartData(input);
  assert.equal(first.chartSeries.length, 0);
  assert.equal(second.chartSeries.length, 0);
  const withX = {
    ...input,
    panel: { x_metric: 'alt_x' },
    series: new Map([
      ['loss', [{ run_id: 'a', original_count: 4, points }]],
      ['alt_x', [{ run_id: 'a', original_count: 4, points }]],
    ]),
  };
  assert.equal(buildChartData(withX).chartSeries[0].points, buildChartData(withX).chartSeries[0].points);
});

test('chart model preserves grouped bands and bar values independent of the React workspace', () => {
  const { buildChartData } = require('../.test-build/lib/lineChart.js');
  const input = {
    keys: ['loss'], runIds: ['a', 'b'],
    series: new Map([['loss', ['a', 'b', 'c'].map((run_id, i) => ({
      run_id, original_count: 1, points: [{ x: 1, step: 1, y: 1 + 2 * i }],
    }))]]),
    transform: { relative: false, sampling: 'full', smoothing: 0, method: 'ema' },
    grouping: { runGroupBy: '', groupShading: 'std' },
    colors: { theme: 'light', runColorMap: new Map(), runLabelMap: new Map() },
  };
  const chart = buildChartData(input);
  assert.deepEqual(chart.barItems.map(item => item.value), [3, 1]);
  const grouped = buildChartData({ ...input, panel: { group_agg: 'mean', chart_type: 'bar' } });
  assert.equal(grouped.bandSeries[0].points[0].mean, 2);
  assert.equal(grouped.barItems[0].value, 2);
});

test('drop intent distinguishes local reorder, cross-section move and no-op', () => {
  const { planDrop } = require('../.test-build/lib/sectionPages.js');
  const item = { kind: 'metric', key: 'loss', fromSection: 'train' };
  assert.equal(planDrop(item, 'train', { kind: 'viz', id: 'chart' }), null);
  assert.equal(planDrop(item, 'train', { kind: 'metric', id: 'acc' }).before, 'acc');
  assert.equal(planDrop(item, 'eval', { kind: 'table', id: 'acc' }).before, undefined);
  assert.equal(planDrop({ kind: 'section', name: 'train' }, 'train'), null);
});

test('run limit applies after metric membership and unknown keys keep the current selection', () => {
  const { resolvePanelRuns } = require('../.test-build/lib/metricScheduler.js');
  const selected = ['a', 'b', 'c'];
  const catalog = new Map([['acc', new Set(['c', 'b'])]]);
  assert.deepEqual(resolvePanelRuns(selected, catalog, ['acc'], 1, false), ['b']);
  assert.deepEqual(resolvePanelRuns(selected, catalog, ['acc'], 1, true), ['b', 'c']);
  assert.deepEqual(resolvePanelRuns(selected, catalog, ['acc', 'new'], 1, false), ['a']);
});
