const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildTableComparison,
  computeRowCompareDiffs,
  detectCompareJoinColumn,
  isMediaRef,
  isMediaRefList,
  isSummaryTableEntry,
  ROW_INDEX_JOIN_KEY,
  serializeFilterRules,
  sortTableRows,
} = require('../.test-build/lib/tables.js');
const { buildRawTraceEntries, structureRolloutConversation } = require('../.test-build/lib/rollouts.js');

test('table helpers detect media refs, sort cells, and pivot across steps and runs', () => {
  const img = { _type: 'vis.media', kind: 'image', path: 'proj/r1/10/a.png', mime: 'image/png' };
  const aud = { _type: 'vis.media', kind: 'audio', path: 'proj/r1/10/a.wav', mime: 'audio/wav' };
  assert.equal(isMediaRef(img), true);
  assert.equal(isMediaRef({ kind: 'image' }), false);
  assert.equal(isMediaRefList([img, aud]), true);
  assert.equal(isMediaRefList([]), false);

  assert.equal(detectCompareJoinColumn(['output', 'sample_id', 'score']), 'sample_id');
  assert.equal(detectCompareJoinColumn(['prompt', 'output']), 'prompt');
  assert.equal(detectCompareJoinColumn(['media', 'score']), ROW_INDEX_JOIN_KEY);

  const rows = [
    { id: 'r1:1:k:0', run_id: 'r1', step: 10, key: 'eval/gen', record_id: 1, timestamp: null, row_index: 0, cells: { sample_id: 's1', clip: 0.31, output: img } },
    { id: 'r1:2:k:0', run_id: 'r1', step: 20, key: 'eval/gen', record_id: 2, timestamp: null, row_index: 0, cells: { sample_id: 's1', clip: 0.42, output: img } },
    { id: 'r2:3:k:0', run_id: 'r2', step: 20, key: 'eval/gen', record_id: 3, timestamp: null, row_index: 0, cells: { sample_id: 's1', clip: 0.55, output: img } },
    { id: 'r1:2:k:1', run_id: 'r1', step: 20, key: 'eval/gen', record_id: 2, timestamp: null, row_index: 1, cells: { sample_id: 's2', clip: 0.25, output: aud } },
  ];

  const sorted = sortTableRows(rows, 'clip', 'desc');
  assert.deepEqual(sorted.map(r => r.cells.clip), [0.55, 0.42, 0.31, 0.25]);

  const byStep = buildTableComparison(rows.filter(r => r.run_id === 'r1'), {
    joinCol: 'sample_id',
    pivotMode: 'step',
  });
  assert.deepEqual(byStep.columns.map(c => c.label), ['step 10', 'step 20']);
  assert.equal(byStep.groups.length, 2);
  assert.equal(byStep.groups[0].sampleKey, 's1');
  assert.equal(byStep.groups[0].cellsByColumn['step:10'].length, 1);
  assert.equal(byStep.groups[0].cellsByColumn['step:20'].length, 1);

  const byRun = buildTableComparison(rows, {
    joinCol: 'sample_id',
    pivotMode: 'run',
    runLabelMap: new Map([['r1', 'baseline'], ['r2', 'v2']]),
  });
  assert.deepEqual(byRun.columns.map(c => c.label), ['baseline', 'v2']);
  assert.equal(byRun.groups[0].cellsByColumn['run:r2'].length, 1);

  const byRunStep = buildTableComparison(rows, {
    joinCol: 'sample_id',
    pivotMode: 'run_step',
    runLabelMap: new Map([['r1', 'baseline'], ['r2', 'v2']]),
  });
  assert.deepEqual(
    byRunStep.columns.map(c => `${c.label}@${c.step}`),
    ['baseline@10', 'baseline@20', 'v2@20'],
  );
});

test('rollout conversation structuring preserves multimodal VLM message and tool parts', () => {
  const structured = structureRolloutConversation({
    id: 'ep-vlm-1',
    run_id: 'r1',
    step: 20,
    split: 'val',
    sample_id: 'vlm-1',
    sampling_group: null,
    sample_index: 0,
    reward: null,
    reward_components: {},
    scores: { wer: 0.03, pass: true },
    status: 'normal',
    num_turns: 2,
    num_tokens: 0,
    created_at: 1,
    messages: [
      {
        turn: 0,
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect this image' },
          { type: 'media', kind: 'image', path: 'proj/r1/20/frame.png', caption: 'frame' },
        ],
      },
      { turn: 1, role: 'assistant', content: 'Looks clear.' },
    ],
    tool_events: [
      { turn: 1, type: 'tool_call', call_id: 't1', name: 'crop', content: '{}' },
      {
        turn: 1,
        type: 'tool_result',
        call_id: 't1',
        name: 'crop',
        content: [{ type: 'media', kind: 'image', path: 'proj/r1/20/crop.png' }],
      },
    ],
    tokens: [],
    streams: {},
  });

  assert.equal(structured.blocks.length, 4);
  assert.equal(structured.blocks[0].parts.length, 2);
  assert.equal(structured.blocks[0].parts[1].type, 'media');
  assert.match(structured.blocks[0].content, /Inspect this image/);
  assert.equal(structured.blocks[3].parts[0].type, 'media');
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
