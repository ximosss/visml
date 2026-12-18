export interface ColumnSpec {
  id: string;
  defaultWidth: number;
  minWidth?: number;
  maxWidth?: number;
  resizable?: boolean;
}

export type TableMediaKind = 'image' | 'audio' | 'video';

export const DEFAULT_MIN_COL_WIDTH = 56;
export const DEFAULT_MAX_COL_WIDTH = 1400;
export const DEFAULT_ROOT_FONT_PX = 18;

const MEDIA_CONTROL_WIDTHS: Record<TableMediaKind, { min: number; preferred: number }> = {
  // Chromium native <audio controls> needs >= 244px so play, time, scrubber, volume & overflow menu all remain usable.
  audio: { min: 248, preferred: 264 },
  // Compact video preview is 160px poster / up to 190px inline player plus top-right expand button.
  video: { min: 192, preferred: 212 },
  // Compact image thumbnail maxes at 160px and scales with max-w-full when narrowed.
  image: { min: 120, preferred: 176 },
};

const AUDIO_NAME_RE = /(?:^|[_./-])(audio|voice|speech|sound|wav|mp3|flac|ogg)(?:$|[_./-])/i;
const VIDEO_NAME_RE = /(?:^|[_./-])(video|clip|movie|mp4|webm|gif)(?:$|[_./-])/i;
const IMAGE_NAME_RE = /(?:^|[_./-])(image|img|photo|frame|figure|plot|png|jpg|jpeg|webp)(?:$|[_./-])/i;
const CJK_CHAR_RE = /[\u2e80-\u9fff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]/;
const WIDE_ASCII_RE = /[A-ZWMmw@%#&]/;

export function normalizeRootFontPx(rootFontPx?: number): number {
  return typeof rootFontPx === 'number' && Number.isFinite(rootFontPx) && rootFontPx >= 10
    ? rootFontPx
    : DEFAULT_ROOT_FONT_PX;
}

/** Compute horizontal cell padding in px from Tailwind rem padding (e.g. px-3 = 1.5rem, px-3.5 = 1.75rem). */
export function computeCellHorizontalPadding(
  rootFontPx: number = DEFAULT_ROOT_FONT_PX,
  paddingRem: number = 1.5,
  extraPx: number = 4,
): number {
  return Math.ceil(normalizeRootFontPx(rootFontPx) * paddingRem) + extraPx;
}

/** Fixed checkbox column width accounting for px-3 cell padding + native checkbox box across all font scales. */
export function resolveCheckboxColumnWidth(rootFontPx: number = DEFAULT_ROOT_FONT_PX): number {
  return Math.max(42, computeCellHorizontalPadding(rootFontPx, 1.5, 20));
}

/** Fixed icon-sm action button column width accounting for px-2 padding + w-7 button across all font scales. */
export function resolveIconActionColumnWidth(rootFontPx: number = DEFAULT_ROOT_FONT_PX): number {
  return Math.max(44, Math.ceil(normalizeRootFontPx(rootFontPx) * 2.75) + 4);
}

export function inferFallbackMediaKinds(
  colName: string,
  tableMediaKinds?: readonly string[],
): Set<TableMediaKind> {
  const kinds = new Set<TableMediaKind>();
  if (!tableMediaKinds || tableMediaKinds.length === 0) return kinds;
  const available = new Set(tableMediaKinds);
  if (available.has('audio') && AUDIO_NAME_RE.test(colName)) kinds.add('audio');
  if (available.has('video') && VIDEO_NAME_RE.test(colName)) kinds.add('video');
  if (available.has('image') && IMAGE_NAME_RE.test(colName)) kinds.add('image');
  return kinds;
}

export function resolveDataTableColumnSpec(
  colName: string,
  observedMediaKinds?: ReadonlySet<TableMediaKind>,
  tableMediaKinds?: readonly string[],
  rootFontPx: number = DEFAULT_ROOT_FONT_PX,
): ColumnSpec {
  let defaultWidth = Math.min(280, Math.max(140, colName.length * 7 + 44));
  let minWidth = 80;
  const cellHPad = Math.max(28, computeCellHorizontalPadding(rootFontPx, 1.5, 4));

  const effectiveKinds = new Set<TableMediaKind>(observedMediaKinds ?? []);
  if (effectiveKinds.size === 0) {
    for (const k of inferFallbackMediaKinds(colName, tableMediaKinds)) {
      effectiveKinds.add(k);
    }
  }

  for (const kind of effectiveKinds) {
    const req = MEDIA_CONTROL_WIDTHS[kind];
    minWidth = Math.max(minWidth, req.min + cellHPad);
    defaultWidth = Math.max(defaultWidth, req.preferred + cellHPad);
  }

  return {
    id: `col:${colName}`,
    defaultWidth,
    minWidth,
    maxWidth: 1200,
  };
}

export function resolveCompareRowColumnSpec(
  rowId: string,
  observedMediaKinds?: ReadonlySet<TableMediaKind>,
  rowCount: number = 2,
  rootFontPx: number = DEFAULT_ROOT_FONT_PX,
): ColumnSpec {
  // SampleRowsCompareDialog cells use px-3.5 (1.75rem total) + 1px border-r + rounding buffer.
  const cellHPad = computeCellHorizontalPadding(rootFontPx, 1.75, 6);
  let defaultWidth = rowCount <= 2 ? 420 : rowCount === 3 ? 340 : 300;
  let minWidth = 160;

  if (observedMediaKinds) {
    for (const kind of observedMediaKinds) {
      const req = MEDIA_CONTROL_WIDTHS[kind];
      minWidth = Math.max(minWidth, req.min + cellHPad);
      defaultWidth = Math.max(defaultWidth, req.preferred + cellHPad);
    }
  }

  return {
    id: `row:${rowId}`,
    defaultWidth,
    minWidth,
    maxWidth: 1200,
  };
}

function estimateBadgeLabelPx(label: string, fontPx: number): number {
  let units = 0;
  const capped = label.slice(0, 24);
  for (const ch of capped) {
    if (CJK_CHAR_RE.test(ch)) units += 1.05;
    else if (WIDE_ASCII_RE.test(ch)) units += 0.76;
    else if (ch === 'i' || ch === 'l' || ch === 'I' || ch === 't' || ch === 'j' || ch === 'f' || ch === 'r') units += 0.48;
    else units += 0.66;
  }
  return Math.ceil(units * fontPx);
}

/**
 * Resolve Traces Status column spec for current locale, root font scale, and observed status labels.
 * Ensures Badge labels like "Truncated", "Timeout", "Normal", "Error", and Chinese labels never clip.
 */
export function resolveTraceStatusColumnSpec(
  locale: 'en' | 'zh-CN',
  rootFontPx: number = DEFAULT_ROOT_FONT_PX,
  observedLabels?: readonly string[],
): ColumnSpec {
  const safeRoot = normalizeRootFontPx(rootFontPx);
  // Badge uses text-xs (0.75rem), px-2 (1.0rem total); td uses px-3 (1.5rem total) => 2.5rem padding total.
  const badgeFontPx = safeRoot * 0.75;
  const totalHPad = Math.ceil(safeRoot * 2.5) + 8;

  const builtInLabels = locale === 'zh-CN'
    ? ['未记录', '正常', '错误', '超时', '截断', '状态']
    : ['Truncated', 'Timeout', 'Unknown', 'Normal', 'Error', 'Status'];

  let maxLabelPx = 0;
  for (const label of builtInLabels) {
    maxLabelPx = Math.max(maxLabelPx, estimateBadgeLabelPx(label, badgeFontPx));
  }
  if (observedLabels) {
    for (const raw of observedLabels) {
      if (raw) {
        maxLabelPx = Math.max(maxLabelPx, estimateBadgeLabelPx(raw, badgeFontPx));
      }
    }
  }

  const requiredWidth = Math.max(locale === 'zh-CN' ? 84 : 96, maxLabelPx + totalHPad);
  const minWidth = Math.min(280, requiredWidth);
  const defaultWidth = Math.min(300, Math.max(96, requiredWidth + 6));

  return {
    id: 'status',
    defaultWidth,
    minWidth,
    maxWidth: 360,
  };
}

export function computeColumnResizeStartWidth(
  measuredWidth: number | null | undefined,
  fallbackWidth: number,
): number {
  if (typeof measuredWidth === 'number' && Number.isFinite(measuredWidth) && measuredWidth > 0) {
    return Math.round(measuredWidth);
  }
  return Math.max(24, Math.round(fallbackWidth));
}

export interface PageJumpCommitResult {
  targetPage: number | null;
  nextDraft: string;
}

export function resolvePageJumpDraft(
  draft: string,
  currentPage: number,
  pageCount: number,
): PageJumpCommitResult {
  const safeCount = Math.max(1, Number.isFinite(pageCount) ? Math.floor(pageCount) : 1);
  const safeCurrent = clampPageNumber(currentPage, safeCount);
  const parsed = parseJumpPageInput(draft, safeCount);
  if (parsed === null) {
    return { targetPage: null, nextDraft: String(safeCurrent) };
  }
  return {
    targetPage: parsed !== safeCurrent ? parsed : null,
    nextDraft: String(parsed),
  };
}

export function clampColumnWidth(
  width: number,
  minWidth: number = DEFAULT_MIN_COL_WIDTH,
  maxWidth: number = DEFAULT_MAX_COL_WIDTH,
): number {
  const safeMin = Number.isFinite(minWidth) && minWidth > 0 ? Math.round(minWidth) : DEFAULT_MIN_COL_WIDTH;
  const safeMax = Number.isFinite(maxWidth) && maxWidth >= safeMin ? Math.round(maxWidth) : Math.max(safeMin, DEFAULT_MAX_COL_WIDTH);
  if (!Number.isFinite(width)) return safeMin;
  return Math.min(safeMax, Math.max(safeMin, Math.round(width)));
}

export function resolveColumnWidths(
  specs: ReadonlyArray<ColumnSpec>,
  overrides?: Readonly<Record<string, number>> | null,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const spec of specs) {
    if (spec.resizable === false) {
      out[spec.id] = Math.max(24, Math.round(spec.defaultWidth));
      continue;
    }
    const minW = spec.minWidth ?? DEFAULT_MIN_COL_WIDTH;
    const maxW = spec.maxWidth ?? DEFAULT_MAX_COL_WIDTH;
    const raw = overrides && Object.hasOwn(overrides, spec.id) ? overrides[spec.id] : undefined;
    out[spec.id] = clampColumnWidth(typeof raw === 'number' && Number.isFinite(raw) ? raw : spec.defaultWidth, minW, maxW);
  }
  return out;
}

export function applyColumnDragDelta(
  startWidth: number,
  deltaX: number,
  spec?: Pick<ColumnSpec, 'minWidth' | 'maxWidth'>,
): number {
  const dx = Number.isFinite(deltaX) ? deltaX : 0;
  return clampColumnWidth(startWidth + dx, spec?.minWidth ?? DEFAULT_MIN_COL_WIDTH, spec?.maxWidth ?? DEFAULT_MAX_COL_WIDTH);
}

export function computeTableMinWidth(
  specs: ReadonlyArray<ColumnSpec>,
  widths: Readonly<Record<string, number>>,
): number {
  let total = 0;
  for (const spec of specs) {
    const w = widths[spec.id];
    total += typeof w === 'number' && Number.isFinite(w) ? w : spec.defaultWidth;
  }
  return Math.max(0, Math.round(total));
}

export function parseStoredColumnWidths(raw: string | null): Record<string, number> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        out[k] = Math.round(v);
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function clampPageNumber(page: number, pageCount: number): number {
  const safeCount = Number.isFinite(pageCount) && pageCount >= 1 ? Math.floor(pageCount) : 1;
  if (!Number.isFinite(page)) return 1;
  return Math.min(safeCount, Math.max(1, Math.floor(page)));
}

export function parseJumpPageInput(raw: string, pageCount: number): number | null {
  const trimmed = raw.trim();
  if (!trimmed || !/^[+-]?\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed)) return null;
  return clampPageNumber(parsed, pageCount);
}

export function pageToOffset(page: number, pageSize: number, total: number): number {
  const safeSize = Number.isFinite(pageSize) && pageSize >= 1 ? Math.floor(pageSize) : 1;
  const safeTotal = Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
  const pageCount = Math.max(1, Math.ceil(safeTotal / safeSize));
  return (clampPageNumber(page, pageCount) - 1) * safeSize;
}

export const DEFAULT_TRACE_METRICS_PANE_HEIGHT = 80;
export const MIN_OPEN_SPLIT_PANE_HEIGHT = 36;

export function computeMaxSplitPaneHeight(
  containerHeight: number,
  reservedBottomPx: number = 180,
  maxRatio: number = 0.65,
  headerHeightPx: number = 0,
  separatorHeightPx: number = 0,
): number {
  if (!Number.isFinite(containerHeight) || containerHeight <= 0) return 160;
  const safeHeader = Number.isFinite(headerHeightPx) && headerHeightPx > 0 ? headerHeightPx : 0;
  const safeSeparator = Number.isFinite(separatorHeightPx) && separatorHeightPx > 0 ? separatorHeightPx : 0;
  const available = Math.max(0, Math.floor(containerHeight - safeHeader - safeSeparator));
  if (available === 0) return 0;
  const byRatio = Math.floor(available * maxRatio);
  const byReserve = Math.floor(available - reservedBottomPx);
  const rawMax = Math.min(byRatio, byReserve);
  if (rawMax >= MIN_OPEN_SPLIT_PANE_HEIGHT) return rawMax;
  // On very short viewports, shrink smoothly while keeping at least half the body for trace content
  const emergencyMax = Math.floor(available * 0.45);
  return emergencyMax >= MIN_OPEN_SPLIT_PANE_HEIGHT ? emergencyMax : 0;
}

export function clampSplitPaneHeight(
  height: number,
  maxHeight: number,
  snapCloseThreshold: number = 20,
): number {
  if (!Number.isFinite(height) || height < snapCloseThreshold) return 0;
  if (!Number.isFinite(maxHeight) || maxHeight < MIN_OPEN_SPLIT_PANE_HEIGHT) return 0;
  const safeMax = Math.floor(maxHeight);
  return Math.min(safeMax, Math.max(MIN_OPEN_SPLIT_PANE_HEIGHT, Math.round(height)));
}

export function parseStoredPaneHeight(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 2000) return null;
  return parsed;
}
