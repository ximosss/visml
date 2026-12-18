export interface ColumnSpec {
  id: string;
  defaultWidth: number;
  minWidth?: number;
  maxWidth?: number;
  resizable?: boolean;
}

export const DEFAULT_MIN_COL_WIDTH = 56;
export const DEFAULT_MAX_COL_WIDTH = 1400;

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
