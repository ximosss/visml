const test = require('node:test');
const assert = require('node:assert/strict');
const {
  applyColumnDragDelta,
  clampColumnWidth,
  clampPageNumber,
  computeTableMinWidth,
  pageToOffset,
  parseJumpPageInput,
  parseStoredColumnWidths,
  resolveColumnWidths,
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
