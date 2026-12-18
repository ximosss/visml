const test = require('node:test');
const assert = require('node:assert/strict');
const { buildTraceFields } = require('../.test-build/lib/traceFields.js');
const { serializeFilterRules } = require('../.test-build/lib/rolloutFields.js');
const { isQueryableTableColumn } = require('../.test-build/lib/tables.js');

test('query limits count code points and include trace paths only for traces', () => {
  assert.equal(isQueryableTableColumn('🌳'.repeat(256)), true);
  assert.equal(isQueryableTableColumn('🌳'.repeat(257)), false);
  const { traceFilterFields, traceAllColumns } = buildTraceFields({
    rc: ['a'.repeat(238), 'b'.repeat(239)], sc: ['c'.repeat(249), 'd'.repeat(250)],
  }, [], false);
  for (const { id, disabled } of traceAllColumns.slice(-4)) {
    assert.equal(!!disabled, id.length > 256);
    assert.equal(traceFilterFields.find(f => f.value === id).disabled, disabled);
  }
});

test('trace menus and headers disambiguate system, component and score names without changing field IDs', () => {
  const known = {
    rc: ['accuracy'], sc: ['accuracy', 'Step', 'scores.Step', '步数', 'Sample / Task', 'metric', 'metric '],
  };
  for (const zh of [false, true]) {
    const { traceFilterFields, traceAllColumns } = buildTraceFields(known, ['scores.pending'], zh);
    for (const fields of [traceFilterFields, traceAllColumns]) {
      assert.equal(new Set(fields.map(f => f.label)).size, fields.length);
    }
    for (const { id, label } of traceAllColumns.filter(c => c.id.includes('.'))) {
      assert.equal(traceFilterFields.find(f => f.value === id).label, label);
    }
    assert.equal(traceAllColumns.find(c => c.id === 'scores.pending').label, 'pending');
  }
  for (const prefix of ['scores.', 'reward_components.']) {
    const field = prefix + 'metric ';
    assert.deepEqual(serializeFilterRules([{ id: '1', field, op: 'eq', value: ' 2 ' }]),
      [{ field, op: 'eq', value: '2' }]);
  }
});
