const test = require('node:test');
const assert = require('node:assert/strict');
const {
  applyColumnDragDelta,
  clampColumnWidth,
  clampPageNumber,
  computeColumnResizeStartWidth,
  computeTableMinWidth,
  pageToOffset,
  parseJumpPageInput,
  parseStoredColumnWidths,
  resolveColumnWidths,
  resolveDataTableColumnSpec,
  resolvePageJumpDraft,
} = require('../.test-build/lib/tableLayout.js');

test('column resize helpers clamp widths, respect fixed columns, and grow total table minWidth', () => {
  const specs = [
    { id: 'select', defaultWidth: 36, resizable: false },
    { id: 'sample_id', defaultWidth: 220, minWidth: 110, maxWidth: 800 },
    { id: 'run_id', defaultWidth: 190, minWidth: 100, maxWidth: 640 },
    { id: 'step', defaultWidth: 84, minWidth: 64 },
  ];

  const initial = resolveColumnWidths(specs, {});
  assert.deepEqual(initial, { select: 36, sample_id: 220, run_id: 190, step: 84 });
  assert.equal(computeTableMinWidth(specs, initial), 530);

  // Dragging sample_id wider expands totalMinWidth without shrinking run_id
  const draggedSample = applyColumnDragDelta(220, 180, specs[1]);
  assert.equal(draggedSample, 400);
  const widened = resolveColumnWidths(specs, { sample_id: draggedSample, select: 999 });
  assert.equal(widened.select, 36); // non-resizable stays fixed
  assert.equal(widened.sample_id, 400);
  assert.equal(widened.run_id, 190);
  assert.equal(computeTableMinWidth(specs, widened), 710);

  // Clamping enforces min and max bounds and handles invalid inputs
  assert.equal(applyColumnDragDelta(220, -500, specs[1]), 110);
  assert.equal(applyColumnDragDelta(220, 2000, specs[1]), 800);
  assert.equal(clampColumnWidth(Number.NaN, 80, 400), 80);

  // Stored JSON parser ignores malformed entries
  assert.deepEqual(parseStoredColumnWidths('{"sample_id": 340, "bad": -5, "str": "x"}'), { sample_id: 340 });
  assert.deepEqual(parseStoredColumnWidths('not-json'), {});
  assert.deepEqual(parseStoredColumnWidths('[]'), {});
});

test('pagination jump helpers parse, clamp, and map page numbers to offsets cleanly', () => {
  assert.equal(clampPageNumber(1, 5709), 1);
  assert.equal(clampPageNumber(0, 5709), 1);
  assert.equal(clampPageNumber(99999, 5709), 5709);

  assert.equal(parseJumpPageInput('250', 5709), 250);
  assert.equal(parseJumpPageInput('  5709 ', 5709), 5709);
  assert.equal(parseJumpPageInput('9999', 5709), 5709);
  assert.equal(parseJumpPageInput('0', 5709), 1);
  assert.equal(parseJumpPageInput('', 5709), null);
  assert.equal(parseJumpPageInput('12abc', 5709), null);

  assert.equal(pageToOffset(1, 40, 228357), 0);
  assert.equal(pageToOffset(2, 40, 228357), 40);
  assert.equal(pageToOffset(5709, 40, 228357), 5708 * 40);
  assert.equal(pageToOffset(99999, 40, 228357), 5708 * 40);
});

test('page jump draft resolution rejects decimals/garbage and clamps out-of-range integers', () => {
  assert.deepEqual(resolvePageJumpDraft('1.2', 1, 8), { targetPage: null, nextDraft: '1' });
  assert.deepEqual(resolvePageJumpDraft('12abc', 3, 8), { targetPage: null, nextDraft: '3' });
  assert.deepEqual(resolvePageJumpDraft('', 3, 8), { targetPage: null, nextDraft: '3' });
  assert.deepEqual(resolvePageJumpDraft('   ', 3, 8), { targetPage: null, nextDraft: '3' });
  assert.deepEqual(resolvePageJumpDraft('0', 3, 8), { targetPage: 1, nextDraft: '1' });
  assert.deepEqual(resolvePageJumpDraft('0', 1, 8), { targetPage: null, nextDraft: '1' });
  assert.deepEqual(resolvePageJumpDraft('99', 1, 8), { targetPage: 8, nextDraft: '8' });
  assert.deepEqual(resolvePageJumpDraft('2', 1, 8), { targetPage: 2, nextDraft: '2' });
  assert.deepEqual(resolvePageJumpDraft('2', 2, 8), { targetPage: null, nextDraft: '2' });
});

test('media-aware data table column specs protect audio/video/image controls and upgrade small saved widths', () => {
  const plain = resolveDataTableColumnSpec('score', new Set(), []);
  assert.equal(plain.minWidth, 80);
  assert.equal(plain.defaultWidth, 140);

  // Audio column gets enough default & min width for Chromium native controls + cell padding
  const audioByCell = resolveDataTableColumnSpec('output_clip', new Set(['audio']), []);
  assert.ok(audioByCell.minWidth >= 272);
  assert.ok(audioByCell.defaultWidth >= audioByCell.minWidth);

  // Fallback by table media_kinds + column name before rows load
  const audioFallback = resolveDataTableColumnSpec('audio', new Set(), ['image', 'audio']);
  assert.equal(audioFallback.minWidth, audioByCell.minWidth);

  // Previously saved narrow width (e.g. 140px) is clamped up to media minWidth on restore
  const resolved = resolveColumnWidths([audioByCell], { 'col:output_clip': 140 });
  assert.equal(resolved['col:output_clip'], audioByCell.minWidth);

  // Video and image columns also preserve control/preview widths
  const video = resolveDataTableColumnSpec('clip', new Set(['video']), []);
  assert.ok(video.minWidth >= 216);
  const image = resolveDataTableColumnSpec('img', new Set(['image']), []);
  assert.ok(image.defaultWidth >= 200);
  assert.ok(image.minWidth >= 144);

  // Mixed media column takes the largest requirement
  const mixed = resolveDataTableColumnSpec('media', new Set(['image', 'audio']), []);
  assert.equal(mixed.minWidth, audioByCell.minWidth);

  // Drag start prefers actual measured DOM width over config fallback
  assert.equal(computeColumnResizeStartWidth(327.6, 220), 328);
  assert.equal(computeColumnResizeStartWidth(0, 220), 220);
  assert.equal(computeColumnResizeStartWidth(Number.NaN, 220), 220);
});
