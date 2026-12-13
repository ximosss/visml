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
