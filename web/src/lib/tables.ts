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

export const SAMPLE_CELL_FIELD_PREFIX = 'cell:';
export const SAMPLE_META_FIELD_PREFIX = 'meta:';

const SYSTEM_TABLE_FIELDS = new Set([
  'run',
  'run_id',
  '__run__',
  'step',
  '__step__',
  'key',
  'row_index',
  '#row',
]);

export function sampleCellField(colName: string): string {
  return `${SAMPLE_CELL_FIELD_PREFIX}${colName}`;
}

export function parseSampleCellField(field: string): string | null {
  return field.startsWith(SAMPLE_CELL_FIELD_PREFIX) && field.length > SAMPLE_CELL_FIELD_PREFIX.length
    ? field.slice(SAMPLE_CELL_FIELD_PREFIX.length)
    : null;
}

export function isSystemTableField(field: string): boolean {
  return SYSTEM_TABLE_FIELDS.has(field) || field.startsWith(SAMPLE_META_FIELD_PREFIX);
}

export function isReservedSystemColumnName(colName: string): boolean {
  return SYSTEM_TABLE_FIELDS.has(colName);
}

export function formatTableFieldDisplay(field: string, zh: boolean): string {
  const cellCol = parseSampleCellField(field);
  if (cellCol !== null) return cellCol;
  const bare = field.startsWith(SAMPLE_META_FIELD_PREFIX)
    ? field.slice(SAMPLE_META_FIELD_PREFIX.length)
    : field;
  if (bare === 'step' || bare === '__step__') return zh ? '步数' : 'Step';
  if (bare === 'run' || bare === 'run_id' || bare === '__run__') return zh ? '实验' : 'Run';
  if (bare === 'key') return zh ? '表名' : 'Table';
  if (bare === 'row_index' || bare === '#row') return zh ? '行号' : 'Row #';
  return bare;
}

export function partitionTableFilters(
  rules: readonly StructuredFilterRule[],
  tableColumns: ReadonlySet<string>,
): {
  applicable: Array<{ field: string; op: StructuredFilterOp; value: string }>;
  unapplied: Array<{ field: string; op: StructuredFilterOp; value: string }>;
} {
  const serialized = serializeFilterRules(rules);
  const applicable: Array<{ field: string; op: StructuredFilterOp; value: string }> = [];
  const unapplied: Array<{ field: string; op: StructuredFilterOp; value: string }> = [];
  for (const rule of serialized) {
    if (isSystemTableField(rule.field)) {
      applicable.push(rule);
      continue;
    }
    const cellCol = parseSampleCellField(rule.field);
    const colName = cellCol ?? rule.field;
    if (tableColumns.has(colName)) {
      applicable.push(rule);
    } else {
      unapplied.push(rule);
    }
  }
  return { applicable, unapplied };
}

export function resolveTableSortField(
  sortBy: string,
  tableColumns: ReadonlySet<string>,
): string {
  if (isSystemTableField(sortBy)) return sortBy;
  const cellCol = parseSampleCellField(sortBy);
  if (cellCol !== null) {
    return tableColumns.has(cellCol) ? sortBy : 'step';
  }
  return tableColumns.has(sortBy) ? sampleCellField(sortBy) : 'step';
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
