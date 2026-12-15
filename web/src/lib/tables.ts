import type {
  MediaRef, StructuredFilterOp, StructuredFilterRule, TableCatalogEntry, TableCellValue, TableRowRecord,
} from './extendedTypes';

const SAMPLE_COL_HINTS = new Set([
  'sample_id',
  'prompt',
  'question',
  'input',
  'output',
  'prediction',
  'response',
  'transcript',
  'trajectory',
  'messages',
  'audio',
  'image',
  'video',
  'media',
]);

export function isSummaryTableEntry(entry: TableCatalogEntry): boolean {
  if (entry.category === 'summary') return true;
  if (entry.category === 'sample') return false;
  if (entry.kind === 'media' || entry.media_kinds.length > 0 || entry.count > 50) return false;
  return !entry.columns.some(c => SAMPLE_COL_HINTS.has(c.toLowerCase()));
}

export function formatFilterOp(op: StructuredFilterOp): string {
  if (op === 'eq') return '=';
  if (op === 'ne') return '≠';
  if (op === 'gt') return '>';
  if (op === 'gte') return '≥';
  if (op === 'lt') return '<';
  if (op === 'lte') return '≤';
  return '~';
}

export function serializeFilterRules(
  rules: readonly StructuredFilterRule[],
): Array<{ field: string; op: StructuredFilterOp; value: string }> {
  return rules
    .filter(r => r.field.trim() && r.value.trim())
    .map(r => ({ field: r.field.trim(), op: r.op, value: r.value.trim() }));
}

export function cellDiffSignature(value: TableCellValue | undefined): string {
  if (value === null || value === undefined) return '__null__';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
    return `${typeof value}:${String(value)}`;
  }
  try {
    return `json:${JSON.stringify(value)}`;
  } catch {
    return `str:${String(value)}`;
  }
}

export function computeRowCompareDiffs(
  rows: readonly TableRowRecord[],
  columns: readonly string[],
): Set<string> {
  const diffs = new Set<string>();
  if (rows.length < 2) return diffs;
  for (const col of columns) {
    const first = cellDiffSignature(rows[0].cells[col]);
    for (let i = 1; i < rows.length; i += 1) {
      if (cellDiffSignature(rows[i].cells[col]) !== first) {
        diffs.add(col);
        break;
      }
    }
  }
  return diffs;
}

export function isMediaRef(value: unknown): value is MediaRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  const isTagged = obj._type === 'vis.media' || obj.type === 'media';
  const validKind = obj.kind === 'image' || obj.kind === 'audio' || obj.kind === 'video';
  const hasLoc = typeof obj.path === 'string' || typeof obj.resource_id === 'string';
  return isTagged && validKind && hasLoc;
}

export function isMediaRefList(value: unknown): value is MediaRef[] {
  return Array.isArray(value) && value.length > 0 && value.every(isMediaRef);
}
