const test = require('node:test');
const assert = require('node:assert/strict');
const { parseLiveRoute, liveHref, viewHref, viewTabKey, isWorkspaceFocusView } = require('../.test-build/lib/liveRoute.js');

test('live hashes preserve project and run workspace identity', () => {
  for (const page of ['overview', 'runs', 'idea', 'episodes']) {
    assert.deepEqual(parseLiveRoute(liveHref('project/name', page)), { project: 'project/name', page });
  }
  assert.deepEqual(parseLiveRoute(liveHref('bird-text2sql-rl', 'run', 'run/a #1')), { project: 'bird-text2sql-rl', page: 'run', runId: 'run/a #1' });
  assert.throws(() => liveHref('p', 'run'), /run ID/);
});

test('malformed routes never fabricate live page identities', () => {
  for (const hash of ['#/', '#/p/p/unknown', '#/p/p/history', '#/p/p/page', '#/p/p/page/a', '#/p/p/run/', '#/p/%zz/runs', '#/p/p/run/%zz', '#/p/p/run/a/extra']) {
    assert.deepEqual(parseLiveRoute(hash), { project: '', page: 'overview' });
  }
});

test('view tabs round-trip every target kind with its title', () => {
  const targets = [
    { kind: 'panel', panel: 'logged', id: 'eval/pass@4' },
    { kind: 'panel', panel: 'viz', id: 'a1b2' },
    { kind: 'table', key: 'eval/summary table' },
    { kind: 'trace', episodeId: 'ep/1?x' },
    { kind: 'sample', row: { runId: 'run a', key: 'samples', step: 40, rowIndex: 0 } },
    { kind: 'sample', row: { runId: 'run a', key: 'samples', step: 7, rowIndex: 0, rowId: 'run a:12:samples:0', recordId: 12 } },
    { kind: 'compare-runs', left: 'run/1', right: 'run#2' },
    { kind: 'compare-samples', rows: [{ runId: 'r1', key: 'k', step: 1, rowIndex: 2 }, { runId: 'r2', key: 'k', step: 1, rowIndex: 3 }] },
    {
      kind: 'compare-samples',
      rows: [
        { runId: 'r1', key: 'samples', step: 7, rowIndex: 0, rowId: 'r1:10:samples:0', recordId: 10 },
        { runId: 'r1', key: 'samples', step: 7, rowIndex: 0, rowId: 'r1:11:samples:0', recordId: 11 },
      ],
    },
    { kind: 'compare-traces', episodeIds: ['e1', 'e,2'] },
  ];
  for (const view of targets) {
    assert.deepEqual(parseLiveRoute(viewHref('bird/rl', view, 'pass@4 · 中文')), {
      project: 'bird/rl',
      page: 'view',
      view,
      viewTitle: 'pass@4 · 中文',
    });
    assert.deepEqual(parseLiveRoute(viewHref('p', view)), { project: 'p', page: 'view', view });
    assert.equal(viewTabKey('p', view), viewHref('p', view));
  }
  // Duplicate-step rows with distinct rowIds produce distinct URLs and tab keys
  const origHref = viewHref('p', {
    kind: 'sample',
    row: { runId: 'r1', key: 'samples', step: 7, rowIndex: 0, rowId: 'r1:10:samples:0', recordId: 10 },
  });
  const retryHref = viewHref('p', {
    kind: 'sample',
    row: { runId: 'r1', key: 'samples', step: 7, rowIndex: 0, rowId: 'r1:11:samples:0', recordId: 11 },
  });
  assert.notEqual(origHref, retryHref);
  assert.equal(isWorkspaceFocusView({ kind: 'table', key: 'k' }), true);
  assert.equal(isWorkspaceFocusView({ kind: 'trace', episodeId: 'e' }), false);
});

test('malformed view tabs fall back to overview', () => {
  for (const hash of [
    '#/p/p/view/panel?p=other&id=x',
    '#/p/p/view/panel?p=logged',
    '#/p/p/view/unknown?id=x',
    '#/p/p/view/sample?run=r&key=k&step=1.5&row=0',
    '#/p/p/view/compare-samples?rows=not-json',
    '#/p/p/view/compare-samples?rows=%5B%5D',
    '#/p/p/view/compare-traces?eps=%5B1%5D',
    '#/p/p/view/trace',
  ]) {
    assert.deepEqual(parseLiveRoute(hash), { project: '', page: 'overview' });
  }
});

test('metric links replace both range fields and the clicked step, including zero', () => {
  const { metricJumpSelection } = require('../.test-build/lib/liveRoute.js');
  const target = { runId: 'r', projectId: 'p', metricKey: 'loss', seq: 1 };
  assert.deepEqual(metricJumpSelection({ ...target, range: [10, 20] }), {
    applied: [10, 20], draft: ['10', '20'], clicked: null,
  });
  assert.deepEqual(metricJumpSelection(target), { applied: null, draft: ['', ''], clicked: null });
  assert.deepEqual(metricJumpSelection({ ...target, step: 0 }), {
    applied: [0, 0], draft: ['0', '0'], clicked: { step: 0, runId: 'r' },
  });
});
