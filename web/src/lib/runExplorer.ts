import type { Run } from './api';
import { resolveRunField } from './panelBank';

export type ExplorerFilterOp = 'contains' | 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte';

export interface ExplorerFilterRule {
  id: string;
  field: string; // 'name' | 'status' | 'tags' | 'config.*' | 'summary.*'
  op: ExplorerFilterOp;
  value: string;
}

export interface ExplorerQuery {
  search: string;
  regex: boolean;
  filters: ExplorerFilterRule[];
  sortBy: string; // 'last_timestamp' | 'name' | 'last_step' | 'status' | 'config.*' | 'summary.*'
  sortDir: 'asc' | 'desc';
  groupBy: string; // '' | 'status' | 'groups' | 'config.*'
  pinnedIds: ReadonlySet<string>;
  /** Optional active group run IDs; when provided, only runs belonging to this group are shown. */
  activeGroupRunIds?: ReadonlySet<string> | null;
  /** Optional group ID -> display name map so filtering/grouping by `groups` uses readable names. */
  groupNameMap?: ReadonlyMap<string, string>;
}

/** W&B-style middle ellipsis so both prefix and suffix (seed/date/hash) stay readable. */
export function middleTruncate(text: string, maxLen = 24): string {
  if (text.length <= maxLen || maxLen < 8) return text;
  const keep = maxLen - 3;
  const head = Math.ceil(keep * 0.55);
  const tail = keep - head;
  return `${text.slice(0, head)}...${text.slice(text.length - tail)}`;
}

function readField(
  run: Run,
  field: string,
  groupNameMap?: ReadonlyMap<string, string>,
): unknown {
  if (field === 'name') return run.name || run.id;
  if (field === 'status') return run.status;
  if (field === 'groups') {
    const gids = run.groups ?? [];
    if (!gids.length) return '';
    return gids.map(gid => groupNameMap?.get(gid) ?? gid).join(', ');
  }
  if (field === 'tags') return (run.tags ?? []).join(' ');
  if (field === 'last_step') return run.last_step ?? 0;
  if (field === 'last_timestamp') return run.last_timestamp ? Date.parse(run.last_timestamp) : 0;
  return resolveRunField(run, field);
}

function matchesRule(
  run: Run,
  rule: ExplorerFilterRule,
  groupNameMap?: ReadonlyMap<string, string>,
): boolean {
  const raw = readField(run, rule.field, groupNameMap);
  const target = rule.value.trim();
  if (!target) return true;

  if (rule.op === 'contains') {
    if (raw === null || raw === undefined) return false;
    return String(raw).toLowerCase().includes(target.toLowerCase());
  }
  if (rule.op === 'eq' || rule.op === 'ne') {
    const numTarget = Number(target);
    const equal =
      typeof raw === 'number' && Number.isFinite(numTarget)
        ? raw === numTarget
        : String(raw ?? '').toLowerCase() === target.toLowerCase();
    return rule.op === 'eq' ? equal : !equal;
  }
  const numVal = typeof raw === 'number' ? raw : Number(raw);
  const numTarget = Number(target);
  if (!Number.isFinite(numVal) || !Number.isFinite(numTarget)) return false;
  if (rule.op === 'gt') return numVal > numTarget;
  if (rule.op === 'gte') return numVal >= numTarget;
  if (rule.op === 'lt') return numVal < numTarget;
  return numVal <= numTarget;
}

function buildSearchMatcher(search: string, regex: boolean): ((haystack: string) => boolean) | null {
  const q = search.trim();
  if (!q) return null;
  if (regex) {
    try {
      const re = new RegExp(q, 'i');
      return s => re.test(s);
    } catch {
      // Fallback to literal case-insensitive substring when regex is mid-typing
    }
  }
  const lower = q.toLowerCase();
  return s => s.toLowerCase().includes(lower);
}

export function filterAndSortRuns(runs: Run[], query: ExplorerQuery): Run[] {
  const matchSearch = buildSearchMatcher(query.search, query.regex);
  const groupScope = query.activeGroupRunIds;
  const groupNameMap = query.groupNameMap;

  const filtered = runs.filter(run => {
    if (groupScope && !groupScope.has(run.id)) return false;
    if (matchSearch) {
      const matched =
        matchSearch(run.name || '') ||
        matchSearch(run.id) ||
        matchSearch(run.status) ||
        (run.tags ?? []).some(tag => matchSearch(tag)) ||
        (run.groups ?? []).some(gid => matchSearch(groupNameMap?.get(gid) ?? gid));
      if (!matched) return false;
    }
    for (const rule of query.filters) {
      if (!matchesRule(run, rule, groupNameMap)) return false;
    }
    return true;
  });

  const dir = query.sortDir === 'asc' ? 1 : -1;
  return [...filtered].sort((a, b) => {
    const aPin = query.pinnedIds.has(a.id) ? 1 : 0;
    const bPin = query.pinnedIds.has(b.id) ? 1 : 0;
    if (aPin !== bPin) return bPin - aPin;

    const va = readField(a, query.sortBy, groupNameMap);
    const vb = readField(b, query.sortBy, groupNameMap);
    if (typeof va === 'number' && typeof vb === 'number') {
      if (va !== vb) return (va - vb) * dir;
    } else {
      const sa = String(va ?? '');
      const sb = String(vb ?? '');
      const cmp = sa.localeCompare(sb);
      if (cmp !== 0) return cmp * dir;
    }
    return (a.name || a.id).localeCompare(b.name || b.id);
  });
}

export function groupExplorerRuns(
  runs: Run[],
  groupBy: string,
  groupNameMap?: ReadonlyMap<string, string>,
): Array<[string | null, Run[]]> {
  if (!groupBy) return [[null, runs]];
  const map = new Map<string, Run[]>();
  for (const run of runs) {
    const val = readField(run, groupBy, groupNameMap);
    const key = val === null || val === undefined || val === '' ? '—' : String(val);
    const list = map.get(key) ?? [];
    list.push(run);
    map.set(key, list);
  }
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
}

const DEFAULT_SECTION_PRIORITY: Record<string, number> = {
  eval: 1,
  val: 2,
  train: 3,
  loss: 4,
  perf: 5,
  system: 6,
};

export function orderMetricSections(
  sectionNames: string[],
  pinnedSections: readonly string[],
  sectionOrder: readonly string[],
): string[] {
  const pinnedSet = new Set(pinnedSections);
  const pinnedRank = new Map(pinnedSections.map((s, i) => [s, i]));
  const orderRank = new Map(sectionOrder.map((s, i) => [s, i]));

  return [...sectionNames].sort((a, b) => {
    const aPin = pinnedSet.has(a);
    const bPin = pinnedSet.has(b);
    if (aPin !== bPin) return aPin ? -1 : 1;
    if (aPin && bPin) return (pinnedRank.get(a) ?? 0) - (pinnedRank.get(b) ?? 0);

    const aOrd = orderRank.get(a);
    const bOrd = orderRank.get(b);
    if (aOrd !== undefined && bOrd !== undefined) return aOrd - bOrd;
    if (aOrd !== undefined) return -1;
    if (bOrd !== undefined) return 1;

    const pa = DEFAULT_SECTION_PRIORITY[a] ?? (a.startsWith('_') ? 999 : 50);
    const pb = DEFAULT_SECTION_PRIORITY[b] ?? (b.startsWith('_') ? 999 : 50);
    return pa !== pb ? pa - pb : a.localeCompare(b);
  });
}

export function reorderItems<T>(list: readonly T[], fromItem: T, toItem: T): T[] {
  const fromIdx = list.indexOf(fromItem);
  const toIdx = list.indexOf(toItem);
  if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return [...list];
  const next = [...list];
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved);
  return next;
}
