const test = require('node:test');
const assert = require('node:assert/strict');
const {
  applyColumnDragDelta,
  clampColumnWidth,
  clampPageNumber,
  clampSplitPaneHeight,
  computeCellHorizontalPadding,
  computeColumnResizeStartWidth,
  computeMaxSplitPaneHeight,
  computeTableMinWidth,
  DEFAULT_TRACE_METRICS_PANE_HEIGHT,
  MIN_OPEN_SPLIT_PANE_HEIGHT,
  pageToOffset,
  parseJumpPageInput,
  parseStoredColumnWidths,
  parseStoredPaneHeight,
  resolveCheckboxColumnWidth,
  resolveColumnWidths,
  resolveCompareRowColumnSpec,
  resolveDataTableColumnSpec,
  resolveIconActionColumnWidth,
  resolvePageJumpDraft,
  resolveTraceStatusColumnSpec,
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

test('fixed checkbox, icon action, and XL media columns scale cleanly across all four font sizes', () => {
  for (const rootPx of [15, 18, 21, 24]) {
    const px3 = rootPx * 1.5;
    const px2 = rootPx * 1.0;
    const iconBtnW = rootPx * 1.75;

    // Checkbox column never clips a 16px native checkbox
    assert.ok(resolveCheckboxColumnWidth(rootPx) >= px3 + 16, `checkbox clipped at ${rootPx}px`);
    // Action column never clips icon-sm (w-7) button
    assert.ok(resolveIconActionColumnWidth(rootPx) >= px2 + iconBtnW, `action button clipped at ${rootPx}px`);
    // Audio column always leaves >= 244px content box even at XL (24px)
    const audioCol = resolveDataTableColumnSpec('audio', new Set(['audio']), ['audio'], rootPx);
    assert.ok(audioCol.minWidth - px3 >= 244, `audio player clipped at ${rootPx}px`);
    assert.ok(audioCol.defaultWidth >= audioCol.minWidth);
  }
});

test('compare dialog row specs protect audio/video controls when narrowed and scale with font size', () => {
  for (const rootPx of [15, 18, 21, 24]) {
    const comparePaddingAndBorder = rootPx * 1.75 + 1;
    const audioRow = resolveCompareRowColumnSpec('r1', new Set(['audio']), 2, rootPx);
    assert.equal(audioRow.id, 'row:r1');
    assert.ok(audioRow.defaultWidth >= 420);
    assert.ok(audioRow.minWidth - comparePaddingAndBorder >= 244, `compare audio clipped at ${rootPx}px`);

    // Dragging -200px from defaultWidth stays clamped above full audio player requirement
    const narrowed = applyColumnDragDelta(audioRow.defaultWidth, -200, audioRow);
    assert.equal(narrowed, audioRow.minWidth);
    assert.ok(narrowed - comparePaddingAndBorder >= 244);

    // Video row also protects compact video player width
    const videoRow = resolveCompareRowColumnSpec('r2', new Set(['video']), 3, rootPx);
    assert.equal(videoRow.defaultWidth, 340);
    assert.ok(videoRow.minWidth - comparePaddingAndBorder >= 192);
  }

  // Plain text rows keep 160px minWidth and adapt defaultWidth to row count
  assert.equal(resolveCompareRowColumnSpec('plain2', new Set(), 2, 18).defaultWidth, 420);
  assert.equal(resolveCompareRowColumnSpec('plain3', new Set(), 3, 18).defaultWidth, 340);
  assert.equal(resolveCompareRowColumnSpec('plain4', new Set(), 4, 18).defaultWidth, 300);
  assert.equal(resolveCompareRowColumnSpec('plain4', new Set(), 4, 18).minWidth, 160);
  assert.ok(computeCellHorizontalPadding(24, 1.75, 6) > computeCellHorizontalPadding(18, 1.75, 6));
});

test('trace status column scales with locale and font size so Truncated never clips at XL', () => {
  const enSm = resolveTraceStatusColumnSpec('en', 15, ['Normal', 'Truncated']);
  const enMd = resolveTraceStatusColumnSpec('en', 18, ['Normal', 'Truncated']);
  const enLg = resolveTraceStatusColumnSpec('en', 21, ['Normal', 'Truncated']);
  const enXl = resolveTraceStatusColumnSpec('en', 24, ['Normal', 'Truncated']);

  assert.equal(enXl.id, 'status');
  assert.ok(enSm.minWidth < enMd.minWidth && enMd.minWidth < enLg.minWidth && enLg.minWidth < enXl.minWidth);
  // XL English must comfortably clear observed ~143px requirement for "Truncated" badge + cell padding
  assert.ok(enXl.minWidth >= 156, `expected enXl.minWidth >= 156, got ${enXl.minWidth}`);
  assert.ok(enXl.defaultWidth >= enXl.minWidth);

  const zhMd = resolveTraceStatusColumnSpec('zh-CN', 18, ['正常', '截断', '未记录']);
  const zhXl = resolveTraceStatusColumnSpec('zh-CN', 24, ['正常', '截断', '未记录']);
  assert.ok(zhXl.minWidth > zhMd.minWidth);
  assert.ok(zhXl.defaultWidth >= zhXl.minWidth);

  // Custom longer status text expands column within sane upper bound
  const custom = resolveTraceStatusColumnSpec('en', 18, ['rate_limit_exceeded']);
  assert.ok(custom.defaultWidth > enMd.defaultWidth);
  assert.ok(custom.defaultWidth <= 300);
});

test('vertical split pane helpers clamp, snap-close to 0, reserve lower content height, and parse stored heights', () => {
  // Reserves enough space for lower trace stream content after accounting for identity header + separator
  const maxFor700 = computeMaxSplitPaneHeight(700, 180, 0.65);
  assert.equal(maxFor700, 455); // min(455, 520)
  const maxFor300 = computeMaxSplitPaneHeight(300, 180, 0.65);
  assert.equal(maxFor300, 120); // min(195, 120)
  assert.equal(computeMaxSplitPaneHeight(0), 160);

  // Compact resized trace compare window (368px column container, 82px XL header, 8px separator)
  // keeps separator and >=140px of trace content inside viewport even if user saved 360px
  const maxCompact = computeMaxSplitPaneHeight(368, 140, 0.6, 82, 8);
  assert.equal(maxCompact, 138);
  assert.equal(clampSplitPaneHeight(360, maxCompact), 138);
  assert.ok(368 - 82 - 8 - clampSplitPaneHeight(360, maxCompact) >= 140);

  // Extremely short window collapses metrics pane cleanly rather than pushing trace body offscreen
  assert.equal(computeMaxSplitPaneHeight(120, 140, 0.6, 82, 8), 0);
  assert.equal(clampSplitPaneHeight(360, 0), 0);

  // Snap-close below 20px allows dragging all the way shut; above threshold clamps to [MIN_OPEN, max]
  assert.equal(clampSplitPaneHeight(-10, 400), 0);
  assert.equal(clampSplitPaneHeight(0, 400), 0);
  assert.equal(clampSplitPaneHeight(19, 400), 0);
  assert.equal(clampSplitPaneHeight(20, 400), MIN_OPEN_SPLIT_PANE_HEIGHT);
  assert.equal(clampSplitPaneHeight(DEFAULT_TRACE_METRICS_PANE_HEIGHT, 400), DEFAULT_TRACE_METRICS_PANE_HEIGHT);
  assert.equal(clampSplitPaneHeight(999, 400), 400);

  // Stored height parser accepts 0 (collapsed) and valid integers, rejects malformed values
  assert.equal(parseStoredPaneHeight('0'), 0);
  assert.equal(parseStoredPaneHeight('140'), 140);
  assert.equal(parseStoredPaneHeight('  80 '), 80);
  assert.equal(parseStoredPaneHeight('-5'), null);
  assert.equal(parseStoredPaneHeight('abc'), null);
  assert.equal(parseStoredPaneHeight(null), null);
});
