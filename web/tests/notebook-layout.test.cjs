const test = require('node:test');
const assert = require('node:assert/strict');
const { splitNotebookPanels, notebookPanelsForSave, notebookMetricSearch } = require('../.test-build/lib/notebookLayout.js');

test('layout round trip preserves a section panel and a pinned chart for the same metric', () => {
  const ordinary = { id: 'auto-accuracy', metric_keys: ['eval/accuracy'], title: 'Validation', x_axis: 'record', smooth: 0.5, log_y: false };
  const pinned = { id: 'pin-accuracy', metric_keys: ['eval/accuracy'], x_axis: 'timestamp', pinned: true };
  const record = { payload: { panels: [ordinary, pinned] } };
  const { automatic, pinned: explicit } = splitNotebookPanels(record.payload.panels);
  const panels = notebookPanelsForSave(record, [{ key: 'train/loss', numeric: true }], automatic, explicit, () => 'new-metric');
  assert.deepEqual(panels, [pinned, ordinary, { id: 'new-metric', metric_keys: ['train/loss'] }]);
});

test('saving a large generated view keeps explicit edits within the server panel limit', () => {
  const generated = Array.from({ length: 501 }, (_, index) => ({ id: `p-${index}`, metric_keys: [`key-${index}`] }));
  const record = { payload: { panels: generated } };
  const { automatic } = splitNotebookPanels(generated);
  automatic.set('key-500', { ...automatic.get('key-500'), title: 'Always keep this edit' });
  const panels = notebookPanelsForSave(record, [], automatic, [], () => 'unused');
  assert.equal(panels.length, 500);
  assert.equal(panels[0].title, 'Always keep this edit');
});

test('a literal search with unmatched punctuation can be loaded as a saved regex', () => {
  const first = notebookMetricSearch('score/[x');
  assert.equal(first.test('score/[xyz'), true);
  assert.equal(first.test('score/x'), false);
  assert.equal(notebookMetricSearch(first.source).test('score/[xyz'), true);
});
