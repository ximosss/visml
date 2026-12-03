import type { JsonObject, JsonValue, Run, RunFilterSpec } from './api';

export interface TableColumn {
  id: string;
  label: string;
  group: 'core' | 'config' | 'summary';
  numeric: boolean;
  differs: boolean;
}

/**
 * Resolves a dotted path (`config.*`, `summary.*`, or top-level Run field),
 * matching visml/tracking.py `field()` semantics (exact key preferred, then longest dotted prefix).
 */
export function resolveRunField(run: Run, path: string): unknown {
  let value: unknown;
  let rest = path;
  if (path.startsWith('config.')) {
    value = run.config;
    rest = path.slice(7);
  } else if (path.startsWith('summary.')) {
    value = run.summary;
    rest = path.slice(8);
  } else {
    return (run as unknown as Record<string, unknown>)[path];
  }
  while (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as JsonObject;
    if (Object.hasOwn(obj, rest)) return obj[rest];
    const matches = Object.keys(obj).filter(k => rest.startsWith(`${k}.`));
    if (!matches.length) return undefined;
    const best = matches.reduce((a, b) => (b.length > a.length ? b : a));
    value = obj[best];
    rest = rest.slice(best.length + 1);
  }
  return undefined;
}

function flattenLeafKeys(obj: JsonObject | undefined, prefix: string, out: Set<string>, depth = 0): void {
  if (!obj || depth > 4) return;
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const inner = v as JsonObject;
      if ('nonfinite' in inner && Object.keys(inner).length === 1) {
        out.add(full);
      } else if (Object.keys(inner).length === 0) {
        out.add(full);
      } else {
        flattenLeafKeys(inner, full, out, depth + 1);
      }
    } else {
      out.add(full);
    }
  }
}

export function extractDynamicColumns(runs: Run[]): { configCols: TableColumn[]; summaryCols: TableColumn[] } {
  const cfgKeys = new Set<string>();
  const sumKeys = new Set<string>();
  for (const run of runs) {
    flattenLeafKeys(run.config, '', cfgKeys);
    flattenLeafKeys(run.summary, '', sumKeys);
  }

  const build = (keys: Set<string>, group: 'config' | 'summary'): TableColumn[] => {
    const result: TableColumn[] = [];
    for (const key of [...keys].sort()) {
      const fullId = `${group}.${key}`;
      const serialized = new Set<string>();
      let hasNumber = false;
      let hasNonNumber = false;
      for (const run of runs) {
        const val = resolveRunField(run, fullId);
        serialized.add(val === undefined ? '__MISSING__' : JSON.stringify(val));
        if (typeof val === 'number' && Number.isFinite(val)) hasNumber = true;
        else if (val !== undefined && val !== null) hasNonNumber = true;
      }
      result.push({
        id: fullId,
        label: key,
        group,
        numeric: hasNumber && !hasNonNumber,
        differs: serialized.size > 1,
      });
    }
    return result;
  };

  return {
    configCols: build(cfgKeys, 'config'),
    summaryCols: build(sumKeys, 'summary'),
  };
}

function parseFilterComparable(raw: string): JsonValue {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null') return null;
  if (trimmed !== '' && Number.isFinite(Number(trimmed))) return Number(trimmed);
  return raw;
}

export function matchesRunFilter(run: Run, filter: RunFilterSpec): boolean {
  const got = resolveRunField(run, filter.field);
  const want = filter.value;
  switch (filter.op) {
    case 'exists':
      return (got !== undefined && got !== null) === Boolean(want ?? true);
    case 'eq':
      return got === want || String(got ?? '') === String(want ?? '');
    case 'ne':
      return got !== want && String(got ?? '') !== String(want ?? '');
    case 'contains':
      if (got === undefined || got === null) return false;
      if (Array.isArray(got)) return got.some(item => String(item).toLowerCase().includes(String(want ?? '').toLowerCase()));
      return String(got).toLowerCase().includes(String(want ?? '').toLowerCase());
    case 'in':
      if (!Array.isArray(want)) return false;
      return want.includes(got as JsonValue);
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      if (typeof got !== 'number' || typeof want !== 'number' || !Number.isFinite(got) || !Number.isFinite(want)) {
        return false;
      }
      if (filter.op === 'gt') return got > want;
      if (filter.op === 'gte') return got >= want;
      if (filter.op === 'lt') return got < want;
      return got <= want;
    }
    default:
      return true;
  }
}

export function makeFilterSpec(field: string, op: RunFilterSpec['op'], rawValue: string): RunFilterSpec {
  if (op === 'exists') return { field, op, value: rawValue !== 'false' };
  if (op === 'contains') return { field, op, value: rawValue };
  return { field, op, value: parseFilterComparable(rawValue) };
}

export function filterAndSortRuns(
  runs: Run[],
  options: {
    search?: string;
    statusFilter?: string;
    groupId?: string;
    filters?: RunFilterSpec[];
    sortBy?: string;
    descending?: boolean;
  },
): Run[] {
  const query = (options.search ?? '').trim().toLowerCase();
  const filtered = runs.filter(run => {
    if (options.statusFilter && options.statusFilter !== 'all' && run.status !== options.statusFilter) {
      return false;
    }
    if (options.groupId && !run.groups.includes(options.groupId)) {
      return false;
    }
    if (query) {
      const hay = `${run.name} ${run.id} ${run.status} ${run.source} ${run.tags.join(' ')} ${run.groups.join(' ')}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    for (const f of options.filters ?? []) {
      if (f.field && !matchesRunFilter(run, f)) return false;
    }
    return true;
  });

  const sortBy = options.sortBy || 'name';
  const desc = Boolean(options.descending);
  const nonNull: Run[] = [];
  const nulls: Run[] = [];
  for (const run of filtered) {
    const val = resolveRunField(run, sortBy);
    if (val === undefined || val === null) nulls.push(run);
    else nonNull.push(run);
  }
  nonNull.sort((a, b) => {
    const va = resolveRunField(a, sortBy);
    const vb = resolveRunField(b, sortBy);
    let cmp = typeof va === 'number' && typeof vb === 'number'
      ? va - vb
      : String(va).localeCompare(String(vb), undefined, { numeric: true });
    if (cmp === 0) cmp = a.id.localeCompare(b.id);
    return desc ? -cmp : cmp;
  });
  return [...nonNull, ...nulls];
}

export function groupRunsByField(runs: Run[], groupBy: string): { label: string; runs: Run[] }[] {
  if (!groupBy) return [{ label: 'All Runs', runs }];
  const buckets = new Map<string, Run[]>();
  for (const run of runs) {
    let key: string;
    if (groupBy === 'groups') {
      key = run.groups.length ? run.groups.join(', ') : '(ungrouped)';
    } else {
      const val = resolveRunField(run, groupBy);
      key = val === undefined || val === null ? '(none)' : typeof val === 'object' ? JSON.stringify(val) : String(val);
    }
    const list = buckets.get(key);
    if (list) list.push(run);
    else buckets.set(key, [run]);
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
    .map(([label, items]) => ({ label, runs: items }));
}

function escapeCsvCell(value: unknown): string {
  const raw = value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  const str = typeof value === 'string' && /^\s*[=+@-]/.test(raw) ? "'" + raw : raw;
  if (/[",\n\r]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
  return str;
}

export function runsToCsv(runs: Run[], columns: { id: string; label: string }[]): string {
  const header = columns.map(c => escapeCsvCell(c.label)).join(',');
  const lines = runs.map(run => columns.map(c => escapeCsvCell(resolveRunField(run, c.id))).join(','));
  return [header, ...lines].join('\n');
}
