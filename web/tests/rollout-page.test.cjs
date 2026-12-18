const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveRolloutPage } = require('../.test-build/lib/rolloutPage.js');
const { resolveSamplePageRows } = require('../.test-build/lib/tables.js');

const target = { identity: 'query', revision: 1, offset: 0, searchPending: false, noRuns: false };
const loaded = { identity: 'query', revision: 1, result: { offset: 0, total: 126, items: ['a'] } };

test('pagination keeps totals only within a query and never exposes rows from another page', () => {
  for (const change of [{ identity: 'another' }, { searchPending: true }, { offset: 50 }]) {
    const state = resolveRolloutPage({ ...target, ...change }, loaded);
    assert.equal(state.total, change.offset ? 126 : null);
    assert.equal(state.result, null);
    assert.equal(state.isCurrent, false);
    assert.equal(state.isStale, true);
  }
  assert.deepEqual(resolveRolloutPage({ ...target, noRuns: true }, loaded), {
    total: 0, result: null, isCurrent: false, isStale: false,
  });
  assert.equal(resolveRolloutPage(target, null).isStale, true);
});

test('live revision changes invalidate comparison snapshots but leave pinned pages current', () => {
  assert.equal(resolveRolloutPage(target, loaded).isCurrent, true);
  const refresh = resolveRolloutPage({ ...target, revision: 2 }, loaded);
  assert.equal(refresh.result, loaded.result);
  assert.equal(refresh.isCurrent, false);
  const pinned = resolveRolloutPage({ ...target, offset: 50, revision: 2 }, {
    ...loaded, result: { ...loaded.result, offset: 50 },
  });
  assert.equal(pinned.isCurrent, true);
});

test('bulk selection and filtered comparison use expanded groups in display order', () => {
  const rows = ['b1', 'b2', 'a1', 'a2'];
  const groups = [['alpha', ['a1', 'a2']], ['beta', ['b1', 'b2']]];
  const grouped = resolveSamplePageRows(rows, groups, { beta: false });
  assert.deepEqual(grouped.pageRowsInRenderOrder, ['a1', 'a2', 'b1', 'b2']);
  assert.deepEqual(grouped.visibleSelectableRows, ['a1', 'a2']);
  assert.deepEqual(resolveSamplePageRows(rows, groups, {}).visibleSelectableRows, grouped.pageRowsInRenderOrder);
  assert.deepEqual(resolveSamplePageRows(rows, groups, {}, true).visibleSelectableRows, ['a1', 'a2']);
  assert.deepEqual(resolveSamplePageRows(rows, groups, { beta: true }, true).visibleSelectableRows, ['a1', 'a2', 'b1', 'b2']);
  assert.deepEqual(resolveSamplePageRows(rows, groups, { alpha: false }, true).visibleSelectableRows, []);
  assert.deepEqual(resolveSamplePageRows(rows, groups, { alpha: false, beta: false }).visibleSelectableRows, []);
  assert.equal(resolveSamplePageRows(rows, null, { beta: false }).visibleSelectableRows, rows);
});
