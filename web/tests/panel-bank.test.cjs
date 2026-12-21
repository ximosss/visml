const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseLiveRoute, liveHref } = require('../.test-build/lib/liveRoute.js');
const {
  planMetricBatches,
  computeOutlierYBounds,
  hasNonFinitePoints,
  resolveRunField,
  extractRunColumns,
  findDuplicateFieldKeys,
  formatDisambiguatedPath,
  runsToCsv,
  formatBytes,
  shouldAutoBarChart,
  computeGroupedBarData,
  computeHistogramBins,
  computeBoxPlotStats,
  computeHeatmapGrid,
  computeLinearCorrelation,
  computeParameterImportance,
  computePieSlices,
  parseSavedVizPanels,
  alignMetricXYSeries,
  applySeriesSmoothing,
  applyPointSampling,
  computeAggregatedBandPoints,
  toRelativeTimePoints,
  seriesToCsv,
  vizPanelToCsv,
} = require('../.test-build/lib/panelBank.js');
const {
  buildRunColorMap,
  formatAxisValue,
  formatDuration,
  formatWallTime,
} = require('../.test-build/lib/colors.js');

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

test('extractRunColumns scales linearly on wide summary runs and detects sparse differences', () => {
  const wideRuns = Array.from({ length: 60 }, (_, rIdx) => {
    const summary = { 'shared/const': 1.0 };
    for (let k = 0; k < 1000; k++) {
      // Half the keys are sparse (present only in even runs)
      if (k % 2 === 0 || rIdx % 2 === 0) {
        summary[`train/metric_${k}`] = k % 3 === 0 ? 42 : rIdx + k;
      }
    }
    return {
      id: `r${rIdx}`,
      name: `run-${rIdx}`,
      status: 'finished',
      source: 'sdk',
      row_count: 100,
      last_step: 99,
      last_timestamp: null,
      revision: 1,
      exit_code: 0,
      shared: null,
      tags: [],
      notes: '',
      groups: [],
      provenance: {},
      config: { lr: 1e-4, seed: rIdx },
      summary,
    };
  });
  const t0 = performance.now();
  const { configCols, summaryCols } = extractRunColumns(wideRuns);
  const elapsedMs = performance.now() - t0;
  assert.equal(summaryCols.length, 1001);
  assert.equal(summaryCols.find(c => c.key === 'shared/const').differs, false);
  // Sparse key with identical value when present still differs from missing runs
  assert.equal(summaryCols.find(c => c.key === 'train/metric_3').differs, true);
  assert.equal(summaryCols.find(c => c.key === 'train/metric_6').differs, false);
  assert.equal(configCols.find(c => c.key === 'lr').differs, false);
  assert.equal(configCols.find(c => c.key === 'seed').differs, true);
  assert.ok(elapsedMs < 500, `Expected linear extractRunColumns < 500ms, got ${elapsedMs.toFixed(1)}ms`);
});

test('W&B chart helpers compute auto-bar, grouped bars, histogram, boxplot, heatmap, pie, and importance', () => {
  assert.equal(
    shouldAutoBarChart([
      { points: [{ y: 12.4 }], original_count: 1 },
      { points: [{ y: 20.1 }], original_count: 1 },
    ]),
    true,
  );
  assert.equal(
    shouldAutoBarChart([
      { points: [{ y: 12.4 }, { y: 11.2 }], original_count: 2 },
    ]),
    false,
  );
  assert.equal(
    shouldAutoBarChart([], [{ points: [{ mean: 15.0 }] }]),
    true,
  );

  const mkRun = (id, method, lr, wd, acc, status = 'finished') => ({
    id,
    name: id,
    status,
    source: 'sdk',
    row_count: 10,
    last_step: 10,
    last_timestamp: null,
    revision: 1,
    exit_code: 0,
    shared: null,
    tags: [],
    notes: '',
    groups: [method],
    provenance: {},
    config: { method, lr, wd },
    summary: { 'eval/acc': acc },
  });

  const runs = [
    mkRun('r1', 'simclr', 1e-4, 0.01, 0.70, 'finished'),
    mkRun('r2', 'simclr', 2e-4, 0.02, 0.74, 'finished'),
    mkRun('r3', 'byol', 3e-4, 0.01, 0.82, 'finished'),
    mkRun('r4', 'byol', 4e-4, 0.02, 0.86, 'failed'),
  ];

  // Grouped bar with sample std
  const grouped = computeGroupedBarData(runs, 'summary.eval/acc', 'config.method', 'desc');
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].label, 'byol');
  assert.ok(Math.abs(grouped[0].value - 0.84) < 1e-9);
  assert.ok(grouped[0].std !== null && grouped[0].std > 0);

  // Histogram bins
  const hist = computeHistogramBins([1, 2, 2, 3, 4, 5, 10], 4);
  assert.ok(hist !== null);
  assert.equal(hist.bins.length, 4);
  assert.equal(hist.bins.reduce((s, b) => s + b.count, 0), 7);
  assert.equal(hist.median, 3);

  // Box plot with outlier detection
  const box = computeBoxPlotStats('byol', [10, 11, 12, 13, 14, 15, 50]);
  assert.ok(box !== null);
  assert.equal(box.outliers.length, 1);
  assert.equal(box.outliers[0], 50);
  assert.equal(box.box[2], 13);

  // 2D Heatmap grid
  const grid = computeHeatmapGrid(runs, 'config.lr', 'config.wd', 'summary.eval/acc');
  assert.ok(grid !== null);
  assert.equal(grid.xLabels.length, 4);
  assert.deepEqual(grid.yLabels, ['0.01', '0.02']);
  assert.equal(grid.cells.length, 4);

  // Correlation & parameter importance
  const corr = computeLinearCorrelation([1, 2, 3, 4], [2, 4, 6, 8]);
  assert.ok(corr !== null && Math.abs(corr.r - 1) < 1e-9 && Math.abs(corr.rho - 1) < 1e-9);
  const imp = computeParameterImportance(runs, 'summary.eval/acc', 'pearson');
  assert.ok(imp.length >= 1);
  assert.equal(imp[0].label, 'lr');
  assert.ok(imp[0].correlation > 0.95);

  // Pie breakdown
  const statusPie = computePieSlices(runs, { mode: 'count', groupBy: 'status' });
  assert.deepEqual(statusPie, [
    { name: 'finished', value: 3 },
    { name: 'failed', value: 1 },
  ]);

  // Saved viz panels parser filters invalid entries cleanly
  assert.equal(
    parseSavedVizPanels([
      { id: 'v1', kind: 'heatmap', title: 'Grid' },
      { id: 'bad', kind: 'nonexistent', title: 'Bad' },
    ]).length,
    1,
  );
});

test('XY alignment, multi-method smoothing, point sampling, and cross-run aggregation work accurately', () => {
  // Align metric X vs metric Y on step
  const xPts = [
    { x: 1, y: 100, step: 1, record_id: 1, timestamp: null, nonfinite: null },
    { x: 2, y: 250, step: 2, record_id: 2, timestamp: null, nonfinite: null },
    { x: 3, y: 400, step: 3, record_id: 3, timestamp: null, nonfinite: null },
  ];
  const yPts = [
    { x: 1, y: 0.9, step: 1, record_id: 1, timestamp: null, nonfinite: null },
    { x: 3, y: 0.4, step: 3, record_id: 3, timestamp: null, nonfinite: null },
  ];
  const aligned = alignMetricXYSeries(xPts, yPts);
  assert.deepEqual(
    aligned.map(p => [p.x, p.y]),
    [[100, 0.9], [400, 0.4]],
  );

  // Smoothing methods preserve raw_y and damp spikes
  const noisy = [0, 1, 2, 3, 4, 5, 6].map((i) => ({
    x: i,
    y: i === 3 ? 10 : 1,
    step: i,
    record_id: i,
    timestamp: null,
    nonfinite: null,
  }));
  for (const method of ['ema', 'running_avg', 'gaussian']) {
    const smoothed = applySeriesSmoothing(noisy, 0.7, method);
    assert.equal(smoothed.length, noisy.length);
    assert.equal(smoothed[3].raw_y, 10);
    assert.ok(smoothed[3].y < 10 && smoothed[3].y > 1);
  }

  // Point sampling caps at threshold in random mode and preserves in full mode
  const dense = Array.from({ length: 1500 }, (_, i) => ({
    x: i,
    y: i * 0.5,
    step: i,
    record_id: i,
    timestamp: null,
    nonfinite: null,
  }));
  assert.equal(applyPointSampling(dense, 'full').length, 1500);
  assert.equal(applyPointSampling(dense, 'random').length, 1000);

  // Cross-run Mean / Min / Max aggregation with [low, high] envelope
  const rA = [
    { x: 1, y: 2, step: 1, record_id: 1, timestamp: null, nonfinite: null },
    { x: 2, y: 4, step: 2, record_id: 2, timestamp: null, nonfinite: null },
  ];
  const rB = [
    { x: 1, y: 6, step: 1, record_id: 1, timestamp: null, nonfinite: null },
    { x: 2, y: 8, step: 2, record_id: 2, timestamp: null, nonfinite: null },
  ];
  const meanAgg = computeAggregatedBandPoints([rA, rB], 'mean');
  assert.equal(meanAgg[0].mean, 4);
  assert.equal(meanAgg[0].low, 2);
  assert.equal(meanAgg[0].high, 6);
  assert.equal(computeAggregatedBandPoints([rA, rB], 'min')[1].mean, 4);
  assert.equal(computeAggregatedBandPoints([rA, rB], 'max')[1].mean, 8);

  // Shading modes: sample std (ddof=1, matching backend comparison.py), stderr, none
  const stdAgg = computeAggregatedBandPoints([rA, rB], 'mean', 'std');
  const expectedSampleStd = Math.sqrt(8); // vals=[2, 6], mean=4 -> ((4 + 4) / 1)^0.5
  assert.equal(stdAgg[0].mean, 4);
  assert.ok(Math.abs(stdAgg[0].std - expectedSampleStd) < 1e-9);
  assert.ok(Math.abs(stdAgg[0].low - (4 - expectedSampleStd)) < 1e-9);
  assert.ok(Math.abs(stdAgg[0].high - (4 + expectedSampleStd)) < 1e-9);
  assert.equal(stdAgg[0].n, 2);

  const stderrAgg = computeAggregatedBandPoints([rA, rB], 'mean', 'stderr');
  assert.ok(Math.abs((stderrAgg[0].high - stderrAgg[0].mean) - (expectedSampleStd / Math.sqrt(2))) < 1e-9);

  const noneAgg = computeAggregatedBandPoints([rA, rB], 'mean', 'none');
  assert.equal(noneAgg[0].low, undefined);
  assert.equal(noneAgg[0].high, undefined);

  // Relative time shift & duration / wall-time formatting
  const rel = toRelativeTimePoints([
    { x: 1700000100, y: 1, step: 0, record_id: 1, timestamp: null },
    { x: 1700000190, y: 2, step: 1, record_id: 2, timestamp: null },
  ]);
  assert.deepEqual(rel.map(p => p.x), [0, 90]);
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(90), '1m30s');
  assert.equal(formatDuration(5400), '1.5h');
  assert.equal(formatAxisValue(90, 'relative_time'), '1m30s');
  assert.match(formatWallTime(1700000100, 300), /^\d{2}:\d{2}:\d{2}$/);
  assert.match(formatWallTime(1700000100, 100000), /^\d{2}-\d{2} \d{2}:\d{2}$/);

  // Stable run color map preserves existing colors when a new run is prepended and respects overrides
  const initialColors = buildRunColorMap([{ id: 'run-alpha' }, { id: 'run-beta' }]);
  const afterNewRun = buildRunColorMap([{ id: 'run-zzz-new' }, { id: 'run-alpha' }, { id: 'run-beta' }]);
  assert.equal(afterNewRun.get('run-alpha'), initialColors.get('run-alpha'));
  assert.equal(afterNewRun.get('run-beta'), initialColors.get('run-beta'));
  const overridden = buildRunColorMap([{ id: 'run-alpha' }], { 'run-alpha': '#123456' });
  assert.equal(overridden.get('run-alpha'), '#123456');

  // Series CSV export (regular and band series)
  const csv = seriesToCsv([
    { label: 'run-a', points: [{ x: 1, y: 0.5 }, { x: 2, y: 0.7 }] },
    { label: 'run-b', points: [{ x: 1, y: 0.4 }, { x: 3, y: 0.9 }] },
  ], [], 'step');
  assert.equal(csv, 'step,run-a,run-b\n1,0.5,0.4\n2,0.7,\n3,,0.9');

  const bandCsv = seriesToCsv([], [{ label: 'grp-1', points: [{ x: 1, mean: 4, std: 2, low: 2, high: 6 }] }], 'step');
  assert.equal(bandCsv, 'step,grp-1,grp-1 (low),grp-1 (high)\n1,4,2,6');

  const vizCsv = vizPanelToCsv(
    { id: 'v1', kind: 'scatter', title: 'loss vs bs', xPath: 'config.bs', yPath: 'summary.loss' },
    [
      { id: 'r1', name: 'run-1', status: 'finished', config: { bs: 128 }, summary: { loss: 0.25 }, groups: [] },
      { id: 'r2', name: 'run-2', status: 'finished', config: { bs: 64 }, summary: { loss: 0.31 }, groups: [] },
    ],
  );
  assert.equal(vizCsv, 'run_id,run_name,config.bs,summary.loss\nr1,run-1,128,0.25\nr2,run-2,64,0.31');
});

test('field label disambiguation preserves prefixes only on cross-namespace collisions', () => {
  const dupes = findDuplicateFieldKeys([
    { key: 'lr' },
    { key: 'epochs' },
    { key: 'lr' },
    { key: 'loss' },
  ]);
  assert.deepEqual([...dupes], ['lr']);

  // Colliding config.lr and summary.lr keep their prefixes while unique paths strip cleanly
  const peers = ['config.lr', 'summary.lr', 'summary.loss'];
  assert.equal(formatDisambiguatedPath('config.lr', peers), 'config.lr');
  assert.equal(formatDisambiguatedPath('summary.lr', peers), 'summary.lr');
  assert.equal(formatDisambiguatedPath('summary.loss', peers), 'loss');
  assert.equal(formatDisambiguatedPath('config.lr', ['config.lr', 'summary.loss']), 'lr');
  assert.equal(formatDisambiguatedPath('status', peers), 'status');
});
