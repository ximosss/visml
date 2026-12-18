const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildSampleFieldLabels,
  computeRowCompareDiffs,
  formatSampleColumnDisplay,
  formatTableFieldDisplay,
  formatVisibleColumnName,
  isMediaRef,
  isMediaRefList,
  isQueryableTableColumn,
  isSummaryTableEntry,
  MAX_TABLE_FIELD_LENGTH,
  partitionTableFilters,
  resolveTableSortField,
  sampleCellField,
  serializeFilterRules,
  toTableQueryFilter,
  toTableQuerySort,
} = require('../.test-build/lib/tables.js');
const { buildRawTraceEntries } = require('../.test-build/lib/rollouts.js');

test('table helpers detect media refs cleanly', () => {
  const img = { _type: 'vis.media', kind: 'image', path: 'proj/r1/10/a.png', mime: 'image/png' };
  const aud = { _type: 'vis.media', kind: 'audio', path: 'proj/r1/10/a.wav', mime: 'audio/wav' };
  assert.equal(isMediaRef(img), true);
  assert.equal(isMediaRef({ kind: 'image' }), false);
  assert.equal(isMediaRefList([img, aud]), true);
  assert.equal(isMediaRefList([]), false);
});

test('summary table classification, filter serialization, row compare diffs, and 100% raw trace entries', () => {
  assert.equal(
    isSummaryTableEntry({
      key: 'eval/category_summary',
      section: 'eval',
      kind: 'table',
      category: 'summary',
      media_kinds: [],
      runs: ['r1'],
      count: 6,
      columns: ['category', 'f1'],
      steps_by_run: { r1: [50] },
    }),
    true,
  );
  assert.equal(
    isSummaryTableEntry({
      key: 'eval/vision_samples',
      section: 'eval',
      kind: 'table',
      category: 'sample',
      media_kinds: ['image'],
      runs: ['r1'],
      count: 18,
      columns: ['sample_id', 'output'],
      steps_by_run: { r1: [50] },
    }),
    false,
  );

  assert.deepEqual(
    serializeFilterRules([
      { id: '1', field: ' step ', op: 'gte', value: ' 40 ' },
      { id: '2', field: 'status', op: 'eq', value: '   ' },
    ]),
    [{ field: 'step', op: 'gte', value: '40' }],
  );

  const rowA = { id: 'a', run_id: 'r1', step: 10, key: 'k', record_id: 1, timestamp: null, row_index: 0, cells: { prompt: 'same', score: 0.5 } };
  const rowB = { id: 'b', run_id: 'r2', step: 10, key: 'k', record_id: 2, timestamp: null, row_index: 0, cells: { prompt: 'same', score: 0.9 } };
  const diffs = computeRowCompareDiffs([rowA, rowB], ['prompt', 'score']);
  assert.equal(diffs.has('prompt'), false);
  assert.equal(diffs.has('score'), true);

  const rawEntries = buildRawTraceEntries({
    id: 'ep-raw-1',
    run_id: 'r1',
    step: 50,
    split: 'val',
    sample_id: 'q-1',
    sampling_group: null,
    sample_index: 0,
    reward: 1,
    reward_components: {},
    status: 'normal',
    num_turns: 2,
    num_tokens: 0,
    created_at: 1,
    messages: [
      { turn: 0, role: 'system', content: 'System prompt verbatim.' },
      { turn: 0, role: 'user', content: 'Raw user text' },
      { turn: 1, role: 'assistant', content: '<think>keep raw</think>\n<solution>42</solution>' },
    ],
    tool_events: [],
    tokens: [],
    streams: {},
  });
  assert.deepEqual(rawEntries.map(e => `${e.seq}:${e.roleTag}`), ['1:SYSTEM', '2:USER', '3:ASSISTANT']);
  assert.equal(rawEntries[2].rawText, '<think>keep raw</think>\n<solution>42</solution>');

  // Multimodal VLM raw trace entries preserve ordered text + media parts verbatim
  const vlmRaw = buildRawTraceEntries({
    id: 'ep-raw-vlm',
    run_id: 'r1',
    step: 60,
    split: 'val',
    sample_id: 'vlm-raw-1',
    sampling_group: null,
    sample_index: 0,
    reward: 0.5,
    reward_components: {},
    scores: { iou: 0.88 },
    status: 'normal',
    num_turns: 1,
    num_tokens: 0,
    created_at: 1,
    messages: [
      {
        turn: 0,
        role: 'user',
        content: [
          { type: 'text', text: 'Locate object' },
          { type: 'media', kind: 'image', path: 'proj/r1/60/in.png' },
        ],
      },
    ],
    tool_events: [
      {
        turn: 0,
        type: 'tool_result',
        call_id: 'c1',
        name: 'detect',
        content: [{ type: 'media', kind: 'image', path: 'proj/r1/60/out.png' }],
      },
    ],
    tokens: [],
    streams: {},
  });
  assert.deepEqual(vlmRaw.map(e => `${e.seq}:${e.roleTag}`), ['1:USER', '2:TOOL']);
  assert.equal(vlmRaw[0].parts.length, 2);
  assert.equal(vlmRaw[0].parts[1].type, 'media');
  assert.equal(vlmRaw[1].parts[0].type, 'media');
});

test('scoped cell field helpers disambiguate reserved column names and report unapplied cross-table filters', () => {
  const tableWithKeyCol = new Set(['uid', 'key', 'step']);
  const tableWithoutKeyCol = new Set(['uid', 'text']);

  const rules = [
    { id: '1', field: sampleCellField('key'), op: 'eq', value: 'blue' },
    { id: '2', field: 'step', op: 'gte', value: '7' },
    { id: '3', field: 'key', op: 'eq', value: 'samples' },
  ];

  const p1 = partitionTableFilters(rules, tableWithKeyCol);
  assert.equal(p1.applicable.length, 3);
  assert.equal(p1.unapplied.length, 0);
  assert.equal(p1.applicable[0].field, 'cell:key');

  const p2 = partitionTableFilters(rules, tableWithoutKeyCol);
  assert.deepEqual(p2.applicable.map(r => r.field), ['step', 'key']);
  assert.deepEqual(p2.unapplied.map(r => r.field), ['cell:key']);

  assert.equal(resolveTableSortField(sampleCellField('key'), tableWithKeyCol), 'cell:key');
  assert.equal(resolveTableSortField(sampleCellField('key'), tableWithoutKeyCol), 'step');
  assert.equal(resolveTableSortField('step', tableWithoutKeyCol), 'step');
  assert.equal(formatTableFieldDisplay('cell:key', false), 'key (col)');
  assert.equal(formatTableFieldDisplay('cell:key', true), 'key（列）');
  assert.equal(formatTableFieldDisplay('key', false), 'Table');
  assert.equal(formatTableFieldDisplay('key', true), '表名');
});

test('trailing whitespace, localized system display collisions, and explicit scope query payloads', () => {
  // Trailing/leading spaces remain intact through serializeFilterRules, partitionTableFilters, and API payloads
  const cols = new Set(['category ', 'category', 'cell:price', 'meta:step', 'Step', 'Run', 'Table', '步数', '实验', '表名']);
  const rules = [
    { id: '1', field: sampleCellField('category '), op: 'eq', value: 'A' },
    { id: '2', field: sampleCellField('category'), op: 'eq', value: 'B' },
    { id: '3', field: sampleCellField('cell:price'), op: 'eq', value: '2' },
    { id: '4', field: sampleCellField('meta:step'), op: 'eq', value: '2' },
    { id: '5', field: 'step', op: 'eq', value: '8' },
  ];
  const partitioned = partitionTableFilters(rules, cols);
  assert.equal(partitioned.unapplied.length, 0);
  assert.deepEqual(
    partitioned.applicable.map(toTableQueryFilter),
    [
      { field: 'category ', scope: 'cell', op: 'eq', value: 'A' },
      { field: 'category', scope: 'cell', op: 'eq', value: 'B' },
      { field: 'cell:price', scope: 'cell', op: 'eq', value: '2' },
      { field: 'meta:step', scope: 'cell', op: 'eq', value: '2' },
      { field: 'step', scope: 'meta', op: 'eq', value: '8' },
    ],
  );
  assert.deepEqual(toTableQuerySort(sampleCellField('category ')), { sort_by: 'category ', sort_scope: 'cell' });
  assert.deepEqual(toTableQuerySort(sampleCellField('meta:step')), { sort_by: 'meta:step', sort_scope: 'cell' });
  assert.deepEqual(toTableQuerySort('step'), { sort_by: 'step', sort_scope: 'meta' });

  // Visible whitespace markers distinguish `category ` from `category`
  assert.equal(formatVisibleColumnName('category '), 'category␣');
  assert.equal(formatVisibleColumnName(' category'), '␣category');
  assert.equal(formatVisibleColumnName('category'), 'category');
  assert.equal(formatTableFieldDisplay(sampleCellField('category '), false), 'category␣');

  // Localized system display name collisions (EN & ZH)
  assert.equal(formatSampleColumnDisplay('Step', false), 'Step (col)');
  assert.equal(formatSampleColumnDisplay('Run', false), 'Run (col)');
  assert.equal(formatSampleColumnDisplay('Table', false), 'Table (col)');
  assert.equal(formatSampleColumnDisplay('Row #', false), 'Row # (col)');
  assert.equal(formatSampleColumnDisplay('步数', true), '步数（列）');
  assert.equal(formatSampleColumnDisplay('实验', true), '实验（列）');
  assert.equal(formatSampleColumnDisplay('表名', true), '表名（列）');
  assert.equal(formatSampleColumnDisplay('行号', true), '行号（列）');
  assert.equal(formatSampleColumnDisplay('prompt', false), 'prompt');
  assert.equal(formatTableFieldDisplay(sampleCellField('Step'), false), 'Step (col)');
  assert.equal(formatTableFieldDisplay(sampleCellField('步数'), true), '步数（列）');
});

test('bijective field label resolver guarantees zero collisions and enforces 256-char queryability guard', () => {
  // Adversarial collision set: Step vs literal `Step (col)`, `foo ` vs literal `foo␣` vs literal `"foo "`
  const cols = ['Step', 'Step (col)', 'Run', 'foo ', 'foo␣', '"foo "', 'prompt'];
  const enLabels = buildSampleFieldLabels(cols, false);
  const allEn = [
    enLabels.byField.get('step'),
    enLabels.byField.get('run_id'),
    enLabels.byField.get('key'),
    ...cols.map(c => enLabels.byColumn.get(c)),
  ];
  assert.equal(new Set(allEn).size, allEn.length, `Expected all EN labels unique, got ${JSON.stringify(allEn)}`);
  assert.equal(enLabels.byColumn.get('prompt'), 'prompt');
  assert.equal(enLabels.byColumn.get('Run'), 'Run (col)');
  assert.notEqual(enLabels.byColumn.get('Step'), enLabels.byColumn.get('Step (col)'));
  assert.notEqual(enLabels.byColumn.get('foo '), enLabels.byColumn.get('foo␣'));
  assert.notEqual(enLabels.byColumn.get('foo '), enLabels.byColumn.get('"foo "'));

  // Chinese collision set: 步数 vs 步数（列）, 实验 vs 实验（列）
  const zhCols = ['步数', '步数（列）', '实验', 'category ', 'category'];
  const zhLabels = buildSampleFieldLabels(zhCols, true);
  const allZh = [
    zhLabels.byField.get('step'),
    zhLabels.byField.get('run_id'),
    zhLabels.byField.get('key'),
    ...zhCols.map(c => zhLabels.byColumn.get(c)),
  ];
  assert.equal(new Set(allZh).size, allZh.length, `Expected all ZH labels unique, got ${JSON.stringify(allZh)}`);
  assert.equal(zhLabels.byColumn.get('category '), 'category␣');
  assert.equal(zhLabels.byColumn.get('category'), 'category');
  assert.notEqual(zhLabels.byColumn.get('步数'), zhLabels.byColumn.get('步数（列）'));

  // Queryability boundary: <= 256 ok, 257 disabled / falls back to step
  const col256 = 'a'.repeat(MAX_TABLE_FIELD_LENGTH);
  const col257 = 'a'.repeat(MAX_TABLE_FIELD_LENGTH + 1);
  assert.equal(isQueryableTableColumn(col256), true);
  assert.equal(isQueryableTableColumn(col257), false);
  const colSet = new Set([col256, col257]);
  assert.equal(resolveTableSortField(sampleCellField(col256), colSet), sampleCellField(col256));
  assert.equal(resolveTableSortField(sampleCellField(col257), colSet), 'step');
  const part = partitionTableFilters(
    [
      { id: '1', field: sampleCellField(col256), op: 'eq', value: 'x' },
      { id: '2', field: sampleCellField(col257), op: 'eq', value: 'x' },
    ],
    colSet,
  );
  assert.equal(part.applicable.length, 1);
  assert.equal(part.unapplied.length, 1);
});
