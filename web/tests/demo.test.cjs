const { test } = require('node:test');
const assert = require('node:assert/strict');
const { metricAddr, runMetricAddr, noteAddr, parseAddress } = require('../.test-build/lib/address.js');
const { ema, mean, std, inRange, analyze, findDip } = require('../.test-build/lib/stats.js');

test('metric addresses preserve slash-separated keys and literal @ suffixes', () => {
  const key = 'eval/bird-validation/avg@1';
  assert.deepEqual(parseAddress(metricAddr(key)), { kind: 'metric', key });
  assert.deepEqual(parseAddress(runMetricAddr('v3', key)), { kind: 'runMetric', runId: 'v3', key, sel: null });
  assert.deepEqual(parseAddress(runMetricAddr('v3', key, { from: 0, to: 120 })), {
    kind: 'runMetric', runId: 'v3', key, sel: { from: 0, to: 120 },
  });
});

test('URI-encoded notes decode unicode and spaces without losing nested paths', () => {
  const path = '实验/训练 notes.md';
  assert.deepEqual(parseAddress(encodeURI(noteAddr(path))), { kind: 'note', path });
  assert.deepEqual(parseAddress(noteAddr('notes/100%done.md')), { kind: 'note', path: 'notes/100%done.md' });
});

test('group metric links parse and unsupported addresses return null', () => {
  assert.deepEqual(parseAddress('vis://demo/group/baseline/metric/eval/avg@1'), {
    kind: 'groupMetric', groupId: 'baseline', key: 'eval/avg@1',
  });
  for (const raw of ['', 'https://example.com/metric/x', 'vis://demo/run/v3', 'vis://demo/metric/']) {
    assert.equal(parseAddress(raw), null);
  }
});

test('mean and population deviation handle empty and constant samples', () => {
  assert.equal(mean([1, 2, 3, 4]), 2.5);
  assert.equal(std([2, 2, 2]), 0);
  assert.equal(std([1, 3]), 1);
  assert.ok(Number.isNaN(mean([])));
  assert.ok(Number.isNaN(std([])));
});

test('EMA is bias-corrected and disabled smoothing returns a copy', () => {
  const values = [2, 4, 8];
  const copy = ema(values, 0);
  assert.deepEqual(copy, values);
  assert.notEqual(copy, values);
  assert.deepEqual(ema([], 0.9), []);
  const smoothed = ema(values, 0.5);
  [2, 10 / 3, 6].forEach((expected, i) => assert.ok(Math.abs(smoothed[i] - expected) < 1e-12));
  assert.deepEqual(values, [2, 4, 8]);
});

test('range selection includes endpoints and does not mutate input', () => {
  const points = [[0, 1], [10, 2], [20, 3], [30, 4]];
  assert.deepEqual(inRange(points, 10, 20), [2, 3]);
  assert.deepEqual(inRange(points, 20, 10), []);
  assert.deepEqual(points, [[0, 1], [10, 2], [20, 3], [30, 4]]);
});

test('analysis requires ten points and compares first/last windows', () => {
  assert.equal(analyze(Array.from({ length: 9 }, (_, i) => [i, i])), null);
  const result = analyze(Array.from({ length: 10 }, (_, i) => [i * 10, i]));
  assert.equal(result.n, 10);
  assert.equal(result.nw, 5);
  assert.equal(result.first, 2);
  assert.equal(result.last, 7);
  assert.equal(result.delta, 5);
  assert.deepEqual(result.min, [0, 0]);
  assert.deepEqual(result.max, [90, 9]);
  assert.ok(result.noise > 0);
  assert.ok(Number.isFinite(result.z) && result.z > 0);
});

test('constant analysis has finite zero significance', () => {
  const result = analyze(Array.from({ length: 100 }, (_, i) => [i, 4]));
  assert.equal(result.nw, 10);
  assert.equal(result.delta, 0);
  assert.equal(result.z, 0);
});

test('dip detection rejects short, flat, noisy and unrecovered series', () => {
  assert.equal(findDip([[0, 1]], 0), null);
  assert.equal(findDip(Array.from({ length: 300 }, (_, i) => [i, 1]), 1), null);
  assert.equal(findDip(Array.from({ length: 500 }, (_, i) => [i, i < 150 ? 10 : 0]), 0.1), null);
  const recovered = Array.from({ length: 600 }, (_, i) => [i * 2, i < 150 || i >= 300 ? 10 : 0]);
  assert.equal(findDip(recovered, 100), null);
  const dip = findDip(recovered, 0.1);
  assert.ok(dip && dip.from < dip.to);
  assert.ok(dip.from >= 298 && dip.from < 600);
  assert.ok(dip.to > 600 && dip.to < 1198);
  assert.ok(dip.depth > 9 && dip.depth < 10);
});
