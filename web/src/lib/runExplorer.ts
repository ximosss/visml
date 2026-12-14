import type { Run } from './api';
import { resolveRunField } from './panelBank';

export type ExplorerFilterOp = 'contains' | 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte';

export interface ExplorerFilterRule {
  id: string;
  field: string; // 'name' | 'status' | 'tags' | 'groups' | 'row_count' | 'group.name' | 'group.size' | 'group.non_empty' | 'config.*' | 'summary.*'
  op: ExplorerFilterOp;
  value: string;
}

export interface ExplorerSortRule {
  field: string; // 'last_timestamp' | 'name' | 'last_step' | 'row_count' | 'status' | 'groups' | 'group.size' | 'config.*' | 'summary.*'
  dir: 'asc' | 'desc';
}

export interface ExplorerQuery {
  search: string;
  regex: boolean;
  filters: ExplorerFilterRule[];
  sortBy: string;
  sortDir: 'asc' | 'desc';
  /** Optional multi-level sort rules (takes precedence over sortBy/sortDir when non-empty). */
  sortRules?: readonly ExplorerSortRule[];
  groupBy: string; // '' | 'status' | 'groups' | 'config.*' | JSON array for multi-level grouping
  pinnedIds: ReadonlySet<string>;
  /** Optional active Working Set (or group scope) run IDs; when provided, only these runs stay in scope. */
  activeGroupRunIds?: ReadonlySet<string> | null;
  /** Optional group ID -> display name map so filtering/grouping by `groups` uses readable names. */
  groupNameMap?: ReadonlyMap<string, string>;
  /** Hide runs with 0 logged metric rows. */
  hideEmptyRuns?: boolean;
  /** Hide runs whose Eye is currently turned off (not in selectedRunIds). */
  hideManuallyHidden?: boolean;
  selectedRunIds?: ReadonlySet<string>;
}

export function isGroupFilterField(field: string): boolean {
  return field === 'group.name' || field === 'group.size' || field === 'group.non_empty';
}

export function parseGroupByFields(raw: string | readonly string[] | undefined | null): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      const s = String(item ?? '').trim();
      if (s && !out.includes(s)) out.push(s);
    }
    return out;
  }
  const text = String(raw).trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        const out: string[] = [];
        for (const item of parsed) {
          const s = String(item ?? '').trim();
          if (s && !out.includes(s)) out.push(s);
        }
        return out;
      }
    } catch {
      // Fallback to single field name
    }
  }
  return [text];
}

export function serializeGroupByFields(fields: readonly string[]): string {
  const unique: string[] = [];
  for (const raw of fields) {
    const s = raw.trim();
    if (s && !unique.includes(s)) unique.push(s);
  }
  if (unique.length === 0) return '';
  if (unique.length === 1) return unique[0];
  return JSON.stringify(unique);
}

/** W&B-style middle ellipsis so both prefix and suffix (seed/date/hash) stay readable. */
export function middleTruncate(text: string, maxLen = 24): string {
  if (text.length <= maxLen || maxLen < 8) return text;
  const keep = maxLen - 3;
  const head = Math.ceil(keep * 0.55);
  const tail = keep - head;
  return `${text.slice(0, head)}...${text.slice(text.length - tail)}`;
}

export function readExplorerField(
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
  if (field === 'last_step') return run.last_step ?? null;
  if (field === 'row_count') return run.row_count ?? 0;
  if (field === 'last_timestamp') return run.last_timestamp ? Date.parse(run.last_timestamp) : null;
  return resolveRunField(run, field);
}

export function computeGroupLabel(
  run: Run,
  fields: readonly string[],
  groupNameMap?: ReadonlyMap<string, string>,
): string {
  if (fields.length === 0) return '';
  if (fields.length === 1) {
    const val = readExplorerField(run, fields[0], groupNameMap);
    return val === null || val === undefined || val === '' ? '—' : String(val);
  }
  return fields
    .map(f => {
      const val = readExplorerField(run, f, groupNameMap);
      return val === null || val === undefined || val === '' ? '—' : String(val);
    })
    .join(' · ');
}

function isMissingSortVal(v: unknown): boolean {
  return v === null || v === undefined || v === '' || (typeof v === 'number' && !Number.isFinite(v));
}

function compareFieldValues(va: unknown, vb: unknown, dir: 1 | -1): number {
  const aMissing = isMissingSortVal(va);
  const bMissing = isMissingSortVal(vb);
  if (aMissing && bMissing) return 0;
  // Missing values always sink to the bottom regardless of asc/desc
  if (aMissing) return 1;
  if (bMissing) return -1;

  if (typeof va === 'number' && typeof vb === 'number') {
    if (va !== vb) return (va - vb) * dir;
    return 0;
  }
  const na = typeof va === 'boolean' ? (va ? 1 : 0) : Number(va);
  const nb = typeof vb === 'boolean' ? (vb ? 1 : 0) : Number(vb);
  if (
    typeof va !== 'string'
    && typeof vb !== 'string'
    && Number.isFinite(na)
    && Number.isFinite(nb)
  ) {
    if (na !== nb) return (na - nb) * dir;
    return 0;
  }
  const cmp = String(va).localeCompare(String(vb));
  return cmp !== 0 ? cmp * dir : 0;
}

function matchesValue(raw: unknown, op: ExplorerFilterOp, rawTarget: string): boolean {
  const target = rawTarget.trim();
  if (!target) return true;

  if (op === 'contains') {
    if (raw === null || raw === undefined) return false;
    return String(raw).toLowerCase().includes(target.toLowerCase());
  }
  if (op === 'eq' || op === 'ne') {
    const numTarget = Number(target);
    const equal =
      typeof raw === 'number' && Number.isFinite(numTarget)
        ? raw === numTarget
        : String(raw ?? '').toLowerCase() === target.toLowerCase();
    return op === 'eq' ? equal : !equal;
  }
  const numVal = typeof raw === 'number' ? raw : Number(raw);
  const numTarget = Number(target);
  if (!Number.isFinite(numVal) || !Number.isFinite(numTarget)) return false;
  if (op === 'gt') return numVal > numTarget;
  if (op === 'gte') return numVal >= numTarget;
  if (op === 'lt') return numVal < numTarget;
  return numVal <= numTarget;
}

function matchesRule(
  run: Run,
  rule: ExplorerFilterRule,
  groupNameMap?: ReadonlyMap<string, string>,
): boolean {
  const raw = readExplorerField(run, rule.field, groupNameMap);
  return matchesValue(raw, rule.op, rule.value);
}

function matchesGroupRule(label: string, members: Run[], rule: ExplorerFilterRule): boolean {
  if (rule.field === 'group.name') {
    return matchesValue(label, rule.op, rule.value);
  }
  if (rule.field === 'group.size') {
    return matchesValue(members.length, rule.op, rule.value);
  }
  if (rule.field === 'group.non_empty') {
    const nonEmpty = members.reduce((acc, r) => acc + ((r.row_count ?? 0) > 0 ? 1 : 0), 0);
    return matchesValue(nonEmpty, rule.op, rule.value);
  }
  return true;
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
  const hideEmpty = Boolean(query.hideEmptyRuns);
  const hideHidden = Boolean(query.hideManuallyHidden && query.selectedRunIds);
  const selectedIds = query.selectedRunIds;
  const groupFields = parseGroupByFields(query.groupBy);
  const runFilters = query.filters.filter(rule => !isGroupFilterField(rule.field));

  const filtered = runs.filter(run => {
    if (groupScope && !groupScope.has(run.id)) return false;
    if (hideEmpty && (run.row_count ?? 0) === 0) return false;
    if (hideHidden && selectedIds && !selectedIds.has(run.id)) return false;
    if (matchSearch) {
      const dynamicGroupLabel = groupFields.length > 0
        ? computeGroupLabel(run, groupFields, groupNameMap)
        : '';
      const matched =
        matchSearch(run.name || '') ||
        matchSearch(run.id) ||
        matchSearch(run.status) ||
        (run.tags ?? []).some(tag => matchSearch(tag)) ||
        (run.groups ?? []).some(gid => matchSearch(groupNameMap?.get(gid) ?? gid)) ||
        (dynamicGroupLabel !== '' && matchSearch(dynamicGroupLabel));
      if (!matched) return false;
    }
    for (const rule of runFilters) {
      if (!matchesRule(run, rule, groupNameMap)) return false;
    }
    return true;
  });

  const activeRules: readonly ExplorerSortRule[] =
    query.sortRules && query.sortRules.length > 0
      ? query.sortRules
      : [{ field: query.sortBy, dir: query.sortDir }];

  return [...filtered].sort((a, b) => {
    const aPin = query.pinnedIds.has(a.id) ? 1 : 0;
    const bPin = query.pinnedIds.has(b.id) ? 1 : 0;
    if (aPin !== bPin) return bPin - aPin;

    for (const rule of activeRules) {
      if (rule.field === 'group.size') continue;
      const dir: 1 | -1 = rule.dir === 'asc' ? 1 : -1;
      const va = readExplorerField(a, rule.field, groupNameMap);
      const vb = readExplorerField(b, rule.field, groupNameMap);
      const cmp = compareFieldValues(va, vb, dir);
      if (cmp !== 0) return cmp;
    }
    return (a.name || a.id).localeCompare(b.name || b.id);
  });
}

function groupRepresentativeValue(
  runs: Run[],
  field: string,
  dir: 'asc' | 'desc',
  groupNameMap?: ReadonlyMap<string, string>,
): unknown {
  let best: unknown = null;
  const stepDir: 1 | -1 = dir === 'asc' ? 1 : -1;
  for (const run of runs) {
    const v = readExplorerField(run, field, groupNameMap);
    if (isMissingSortVal(v)) continue;
    if (best === null || compareFieldValues(v, best, stepDir) < 0) {
      best = v;
    }
  }
  return best;
}

export interface GroupExplorerOptions {
  groupFilters?: readonly ExplorerFilterRule[];
  pinnedIds?: ReadonlySet<string>;
}

export function groupExplorerRuns(
  runs: Run[],
  groupBy: string | readonly string[],
  groupNameMap?: ReadonlyMap<string, string>,
  sortRules?: readonly ExplorerSortRule[],
  options?: GroupExplorerOptions,
): Array<[string | null, Run[]]> {
  const fields = parseGroupByFields(groupBy);
  if (fields.length === 0) return [[null, runs]];

  const map = new Map<string, Run[]>();
  for (const run of runs) {
    const key = computeGroupLabel(run, fields, groupNameMap);
    const list = map.get(key) ?? [];
    list.push(run);
    map.set(key, list);
  }

  const groupFilters = (options?.groupFilters ?? []).filter(r => isGroupFilterField(r.field));
  let entries = [...map.entries()];
  if (groupFilters.length > 0) {
    entries = entries.filter(([label, members]) =>
      groupFilters.every(rule => matchesGroupRule(label, members, rule)),
    );
  }

  const pinnedIds = options?.pinnedIds;
  const hasPinnedInGroup = (list: Run[]) =>
    pinnedIds && pinnedIds.size > 0 ? list.some(r => pinnedIds.has(r.id)) : false;

  if (!sortRules || sortRules.length === 0) {
    return entries.sort(([a, listA], [b, listB]) => {
      const aPin = hasPinnedInGroup(listA) ? 1 : 0;
      const bPin = hasPinnedInGroup(listB) ? 1 : 0;
      if (aPin !== bPin) return bPin - aPin;
      return a.localeCompare(b);
    });
  }

  return entries.sort(([labelA, listA], [labelB, listB]) => {
    const aPin = hasPinnedInGroup(listA) ? 1 : 0;
    const bPin = hasPinnedInGroup(listB) ? 1 : 0;
    if (aPin !== bPin) return bPin - aPin;

    for (const rule of sortRules) {
      const dir: 1 | -1 = rule.dir === 'asc' ? 1 : -1;
      if (rule.field === 'group.size') {
        const cmp = compareFieldValues(listA.length, listB.length, dir);
        if (cmp !== 0) return cmp;
        continue;
      }
      if (rule.field === 'name' || rule.field === 'groups') {
        if (labelA === '—' && labelB !== '—') return 1;
        if (labelB === '—' && labelA !== '—') return -1;
        const cmp = labelA.localeCompare(labelB);
        if (cmp !== 0) return cmp * dir;
        continue;
      }
      const va = groupRepresentativeValue(listA, rule.field, rule.dir, groupNameMap);
      const vb = groupRepresentativeValue(listB, rule.field, rule.dir, groupNameMap);
      const cmp = compareFieldValues(va, vb, dir);
      if (cmp !== 0) return cmp;
    }
    return labelA.localeCompare(labelB);
  });
}

/**
 * Execute the unified deterministic pipeline:
 *   Working Set -> Run Search/Filter -> Group -> Group Filter -> Sort (Run & Group)
 * Returns the exact matched runs and ordered IDs that drive right-hand Sections & Charts in real time.
 */
export function resolveExplorerPipeline(runs: Run[], query: ExplorerQuery): {
  groupedRuns: Array<[string | null, Run[]]>;
  matchedRuns: Run[];
  orderedMatchedIds: string[];
} {
  const runFiltered = filterAndSortRuns(runs, query);
  const groupFields = parseGroupByFields(query.groupBy);
  if (groupFields.length === 0) {
    return {
      groupedRuns: [[null, runFiltered]],
      matchedRuns: runFiltered,
      orderedMatchedIds: runFiltered.map(r => r.id),
    };
  }
  const activeSortRules: readonly ExplorerSortRule[] =
    query.sortRules && query.sortRules.length > 0
      ? query.sortRules
      : [{ field: query.sortBy, dir: query.sortDir }];
  const groupedRuns = groupExplorerRuns(runFiltered, groupFields, query.groupNameMap, activeSortRules, {
    groupFilters: query.filters,
    pinnedIds: query.pinnedIds,
  });
  const matchedRuns: Run[] = [];
  const orderedMatchedIds: string[] = [];
  for (const [, list] of groupedRuns) {
    for (const r of list) {
      matchedRuns.push(r);
      orderedMatchedIds.push(r.id);
    }
  }
  return { groupedRuns, matchedRuns, orderedMatchedIds };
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

/**
 * Reorder `fromItem` relative to `toItem` strictly within the slots occupied by
 * `visibleSubset`, leaving all filtered-out/hidden items pinned to their exact
 * original indices in `fullList`.
 */
export function reorderVisibleSubset<T>(
  fullList: readonly T[],
  visibleSubset: readonly T[],
  fromItem: T,
  toItem: T,
): T[] {
  const visibleSet = new Set(visibleSubset);
  if (!visibleSet.has(fromItem) || !visibleSet.has(toItem) || fromItem === toItem) {
    return [...fullList];
  }
  const currentVisible = fullList.filter(item => visibleSet.has(item));
  const reorderedVisible = reorderItems(currentVisible, fromItem, toItem);
  let cursor = 0;
  return fullList.map(item => (visibleSet.has(item) ? reorderedVisible[cursor++] : item));
}
