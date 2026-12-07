import type {
  MediaRef, StructuredFilterOp, StructuredFilterRule, TableCatalogEntry, TableCellValue, TableRowRecord,
} from './extendedTypes';

export const ROW_INDEX_JOIN_KEY = '__row_index__';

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

const PREFERRED_JOIN_COLUMNS = [
  'sample_id',
  'id',
  'item_id',
  'prompt',
  'question',
  'input',
  'text',
  'caption',
  'name',
];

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

export function detectCompareJoinColumn(columns: string[]): string {
  const lowerMap = new Map(columns.map(c => [c.toLowerCase(), c]));
  for (const candidate of PREFERRED_JOIN_COLUMNS) {
    const exact = lowerMap.get(candidate);
    if (exact) return exact;
  }
  return ROW_INDEX_JOIN_KEY;
}

export function cellComparableValue(value: TableCellValue | undefined): number | string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string') return value.toLowerCase();
  if (isMediaRef(value)) return (value.caption || value.path || value.kind).toLowerCase();
  if (isMediaRefList(value)) return `${value.length} ${value[0].kind}`;
  try {
    return JSON.stringify(value).toLowerCase();
  } catch {
    return String(value).toLowerCase();
  }
}

export function sortTableRows(
  rows: TableRowRecord[],
  sortCol: string,
  direction: 'asc' | 'desc',
): TableRowRecord[] {
  const factor = direction === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    let va: number | string | null;
    let vb: number | string | null;
    if (sortCol === '__step__') {
      va = a.step;
      vb = b.step;
    } else if (sortCol === '__run__') {
      va = a.run_id.toLowerCase();
      vb = b.run_id.toLowerCase();
    } else if (sortCol === '__key__') {
      va = a.key.toLowerCase();
      vb = b.key.toLowerCase();
    } else if (sortCol === '__row__') {
      va = a.row_index;
      vb = b.row_index;
    } else {
      va = cellComparableValue(a.cells[sortCol]);
      vb = cellComparableValue(b.cells[sortCol]);
    }

    if (va === null && vb === null) return a.id.localeCompare(b.id);
    if (va === null) return 1;
    if (vb === null) return -1;
    if (typeof va === 'number' && typeof vb === 'number') {
      if (va !== vb) return (va - vb) * factor;
    } else {
      const cmp = String(va).localeCompare(String(vb));
      if (cmp !== 0) return cmp * factor;
    }
    return a.id.localeCompare(b.id);
  });
}

export type TablePivotMode = 'step' | 'run' | 'run_step';

export interface TableCompareColumn {
  id: string;
  label: string;
  sublabel?: string;
  runId?: string;
  step?: number;
}

export interface TableCompareGroup {
  sampleKey: string;
  cellsByColumn: Record<string, TableRowRecord[]>;
}

export interface TableComparisonMatrix {
  columns: TableCompareColumn[];
  groups: TableCompareGroup[];
}

function joinKeyOf(row: TableRowRecord, joinCol: string): string {
  if (joinCol === ROW_INDEX_JOIN_KEY) return `#${row.row_index}`;
  const raw = row.cells[joinCol];
  if (raw === null || raw === undefined) return `#${row.row_index}`;
  if (typeof raw === 'string') return raw.trim() || `#${row.row_index}`;
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  if (isMediaRef(raw)) return raw.caption || raw.path || `#${row.row_index}`;
  return JSON.stringify(raw);
}

/**
 * Pivot rows across steps (1 run evolving over training steps), across runs
 * (multiple runs side-by-side), or across (run, step) pairs.
 */
export function buildTableComparison(
  rows: TableRowRecord[],
  opts: {
    joinCol: string;
    pivotMode: TablePivotMode;
    runLabelMap?: Map<string, string>;
  },
): TableComparisonMatrix {
  const { joinCol, pivotMode, runLabelMap } = opts;
  const colMap = new Map<string, TableCompareColumn>();
  const groupOrder: string[] = [];
  const groupMap = new Map<string, Record<string, TableRowRecord[]>>();

  for (const row of rows) {
    const runLabel = runLabelMap?.get(row.run_id) ?? row.run_id;
    let colId: string;
    let colMeta: TableCompareColumn;
    if (pivotMode === 'step') {
      colId = `step:${row.step}`;
      colMeta = { id: colId, label: `step ${row.step}`, step: row.step };
    } else if (pivotMode === 'run') {
      colId = `run:${row.run_id}`;
      colMeta = { id: colId, label: runLabel, runId: row.run_id };
    } else {
      colId = `${row.run_id}@${row.step}`;
      colMeta = {
        id: colId,
        label: runLabel,
        sublabel: `step ${row.step}`,
        runId: row.run_id,
        step: row.step,
      };
    }

    if (!colMap.has(colId)) colMap.set(colId, colMeta);

    const sampleKey = joinKeyOf(row, joinCol);
    let bucket = groupMap.get(sampleKey);
    if (!bucket) {
      bucket = {};
      groupMap.set(sampleKey, bucket);
      groupOrder.push(sampleKey);
    }
    const list = bucket[colId] ?? [];
    list.push(row);
    bucket[colId] = list;
  }

  const columns = [...colMap.values()].sort((a, b) => {
    if (pivotMode === 'step') return (a.step ?? 0) - (b.step ?? 0);
    if (pivotMode === 'run') return a.label.localeCompare(b.label);
    const rCmp = a.label.localeCompare(b.label);
    if (rCmp !== 0) return rCmp;
    return (a.step ?? 0) - (b.step ?? 0);
  });

  const groups: TableCompareGroup[] = groupOrder.map(sampleKey => ({
    sampleKey,
    cellsByColumn: groupMap.get(sampleKey) ?? {},
  }));

  return { columns, groups };
}
