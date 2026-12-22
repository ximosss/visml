import type { MetricQuery, MetricQueryResult, XAxis } from './api';
import { chunkRunIds, planMetricBatches } from './panelBank';

export type MetricPriority = 0 | 1;

export interface MetricScope {
  series: Map<string, MetricQueryResult['series']>;
  axes: NonNullable<MetricQueryResult['axis_definitions']>;
}

export interface PanelQuerySpec {
  range?: [number, number] | null;
  keys: string[];
  axis: XAxis;
  smooth: number;
  /** Optional per-panel run IDs (e.g. selected runs that actually logged these keys). */
  runIds?: string[];
  /** 0 = viewport/immediate (P0), 1 = lookahead/prefetch (P1). Defaults to 0. */
  priority?: MetricPriority;
}

export interface NormalizedKeyNeed {
  key: string;
  runIds: string[];
  priority: MetricPriority;
}

export interface NormalizedScopeRequest {
  range: [number, number] | null;
  scope: string;
  axis: XAxis;
  smooth: number;
  items: NormalizedKeyNeed[];
}

export interface PlannedMetricTask {
  taskKey: string;
  scope: string;
  priority: MetricPriority;
  body: MetricQuery;
  /** Snapshot of target run revisions when this task was planned. */
  targetRevs: Map<string, number>;
}

export const HEAVY_RUN_ROW_THRESHOLD = 20_000;
export const HEAVY_RUN_BYTES_THRESHOLD = 8 * 1024 * 1024; // 8 MB raw metrics JSON

export const metricScopeKey = (axis: XAxis, smooth: number, range: [number, number] | null = null) => JSON.stringify([axis, smooth, range]);

export const scopeMetricId = (scope: string, metricKey: string) => `${scope}\u0000${metricKey}`;

/**
 * Deduplicates and prioritizes requested panels per (axis, smooth) scope.
 * If a key appears in both P0 (visible) and P1 (lookahead), P0 always wins
 * and the key is ordered ahead of P1 items.
 */
export function normalizePriorityPanels(
  panels: readonly PanelQuerySpec[],
  defaultRuns: readonly string[],
): NormalizedScopeRequest[] {
  const byScope = new Map<
    string,
    {
      axis: XAxis;
      smooth: number;
      range: [number, number] | null;
      p0Order: string[];
      p1Order: string[];
      keyMeta: Map<string, { priority: MetricPriority; list: string[]; seen: Set<string> }>;
    }
  >();

  for (const panel of panels) {
    const panelRuns = panel.runIds ?? defaultRuns;
    if (panelRuns.length === 0) continue;
    const priority: MetricPriority = panel.priority ?? 0;
    const scope = metricScopeKey(panel.axis, panel.smooth, panel.range);
    let entry = byScope.get(scope);
    if (!entry) {
      entry = {
        axis: panel.axis,
        smooth: panel.smooth,
        range: panel.range ?? null,
        p0Order: [],
        p1Order: [],
        keyMeta: new Map(),
      };
      byScope.set(scope, entry);
    }
    for (const k of panel.keys) {
      if (!k) continue;
      let bucket = entry.keyMeta.get(k);
      if (!bucket) {
        bucket = { priority, list: [], seen: new Set() };
        entry.keyMeta.set(k, bucket);
        if (priority === 0) entry.p0Order.push(k);
        else entry.p1Order.push(k);
      } else if (priority < bucket.priority) {
        bucket.priority = priority;
        entry.p0Order.push(k);
      }
      for (const rid of panelRuns) {
        if (!bucket.seen.has(rid)) {
          bucket.seen.add(rid);
          bucket.list.push(rid);
        }
      }
    }
  }

  const out: NormalizedScopeRequest[] = [];
  for (const [scope, v] of byScope.entries()) {
    const emitted = new Set<string>();
    const items: NormalizedKeyNeed[] = [];
    for (const key of v.p0Order) {
      if (emitted.has(key)) continue;
      emitted.add(key);
      const meta = v.keyMeta.get(key);
      if (meta) items.push({ key, runIds: meta.list, priority: 0 });
    }
    for (const key of v.p1Order) {
      if (emitted.has(key)) continue;
      emitted.add(key);
      const meta = v.keyMeta.get(key);
      if (meta) items.push({ key, runIds: meta.list, priority: meta.priority });
    }
    out.push({ scope, axis: v.axis, smooth: v.smooth, range: v.range, items });
  }
  return out;
}

/**
 * Separates fast runs (small row count and small JSON footprint) from heavy runs
 * so fast runs batch immediately while giant runs stream 1-per-request without
 * blocking fast curves.
 */
export function partitionRunChunksByWeight(
  missingRuns: readonly string[],
  rowCounts?: ReadonlyMap<string, number>,
  byteCounts?: ReadonlyMap<string, number>,
): string[][] {
  if (missingRuns.length <= 1 || ((!rowCounts || rowCounts.size === 0) && (!byteCounts || byteCounts.size === 0))) {
    return chunkRunIds([...missingRuns]);
  }
  const fast: string[] = [];
  const heavy: { id: string; weight: number }[] = [];
  for (const rid of missingRuns) {
    const rows = rowCounts?.get(rid) ?? 0;
    const bytes = byteCounts?.get(rid) ?? 0;
    if (rows > HEAVY_RUN_ROW_THRESHOLD || bytes > HEAVY_RUN_BYTES_THRESHOLD) {
      heavy.push({ id: rid, weight: Math.max(rows, Math.floor(bytes / 512)) });
    } else {
      fast.push(rid);
    }
  }
  const chunks: string[][] = [];
  if (fast.length > 0) {
    chunks.push(...chunkRunIds(fast, 10));
  }
  if (heavy.length > 0) {
    heavy.sort((a, b) => a.weight - b.weight);
    for (const item of heavy) {
      chunks.push([item.id]);
    }
  }
  return chunks;
}

/**
 * Plans the next highest-priority batch tasks that are neither fresh in cache
 * nor already in-flight. P0 tasks always precede P1 lookahead tasks.
 */
export const DEFAULT_MAX_AUTO_RETRIES = 3;
export const DEFAULT_RETRY_BASE_MS = 1000;
export const DEFAULT_RETRY_MAX_MS = 8000;

/**
 * Exponential backoff delay for failed metric queries (`1s -> 2s -> 4s`).
 * Returns `null` once `attempt` exceeds `maxAttempts` so callers stop retrying
 * automatically until manual refresh, reconnect, or a newer run revision arrives.
 */
export function computeRetryBackoffMs(
  attempt: number,
  maxAttempts = DEFAULT_MAX_AUTO_RETRIES,
  baseDelayMs = DEFAULT_RETRY_BASE_MS,
  maxDelayMs = DEFAULT_RETRY_MAX_MS,
): number | null {
  if (!Number.isFinite(attempt) || attempt <= 0) return baseDelayMs;
  if (attempt > maxAttempts) return null;
  return Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
}

export function pickNextMetricTasks(opts: {
  scopesRequested: readonly NormalizedScopeRequest[];
  loadedRunRevs: ReadonlyMap<string, ReadonlyMap<string, number>>;
  inFlightRunKeys: ReadonlySet<string>;
  backoffUntil?: ReadonlyMap<string, number>;
  nowMs?: number;
  runRevisions?: ReadonlyMap<string, number>;
  desiredMaxPoints: number;
  rowCounts?: ReadonlyMap<string, number>;
  byteCounts?: ReadonlyMap<string, number>;
  maxTasks: number;
  allowPriority1: boolean;
}): PlannedMetricTask[] {
  const {
    scopesRequested,
    loadedRunRevs,
    inFlightRunKeys,
    backoffUntil,
    nowMs = Date.now(),
    runRevisions,
    desiredMaxPoints,
    rowCounts,
    byteCounts,
    maxTasks,
    allowPriority1,
  } = opts;
  if (maxTasks <= 0 || scopesRequested.length === 0) return [];

  const revOf = (rid: string) => runRevisions?.get(rid) ?? 0;
  // Coalesce concurrent requests for the same (scope, metricKey, runId) so a newer
  // target revision waits for the active in-flight build instead of thrashing the backend.
  const inFlightScopeRuns = new Set<string>();
  for (const tok of inFlightRunKeys) {
    const lastSep = tok.lastIndexOf('\u0001');
    if (lastSep > 0) {
      inFlightScopeRuns.add(tok.slice(0, lastSep));
    }
  }
  const tasks: PlannedMetricTask[] = [];
  const priorities: MetricPriority[] = allowPriority1 ? [0, 1] : [0];

  for (const prio of priorities) {
    if (tasks.length >= maxTasks) break;
    for (const spec of scopesRequested) {
      if (tasks.length >= maxTasks) break;
      const missingByRunSig = new Map<string, { missingRuns: string[]; keys: string[] }>();

      for (const item of spec.items) {
        if (item.priority !== prio || item.runIds.length === 0) continue;
        const sk = scopeMetricId(spec.scope, item.key);
        const loadedMap = loadedRunRevs.get(sk);
        const missingRuns: string[] = [];
        for (const rid of item.runIds) {
          const targetRev = revOf(rid);
          const loadedRev = loadedMap?.get(rid);
          if (loadedRev !== undefined && loadedRev >= targetRev) continue;
          const token = `${sk}\u0001${rid}\u0001${targetRev}`;
          if (inFlightRunKeys.has(token) || inFlightScopeRuns.has(`${sk}\u0001${rid}`)) continue;
          if (backoffUntil) {
            const until = backoffUntil.get(token);
            if (until !== undefined && until > nowMs) continue;
          }
          missingRuns.push(rid);
        }
        if (missingRuns.length === 0) continue;
        const sig = missingRuns.join('\u0001');
        let group = missingByRunSig.get(sig);
        if (!group) {
          group = { missingRuns, keys: [] };
          missingByRunSig.set(sig, group);
        }
        group.keys.push(item.key);
      }

      for (const { missingRuns, keys } of missingByRunSig.values()) {
        if (tasks.length >= maxTasks) break;
        const runChunks = partitionRunChunksByWeight(missingRuns, rowCounts, byteCounts);
        for (const runChunk of runChunks) {
          if (tasks.length >= maxTasks) break;
          const planned = planMetricBatches(runChunk.length, keys, desiredMaxPoints, 8);
          for (const batch of planned) {
            const targetRevs = new Map<string, number>();
            for (const rid of runChunk) targetRevs.set(rid, revOf(rid));
            const taskKey = `${spec.scope}|${prio}|${runChunk.join(',')}|${batch.metricKeys.join(',')}`;
            tasks.push({
              taskKey,
              scope: spec.scope,
              priority: prio,
              body: {
                run_ids: runChunk,
                metric_keys: batch.metricKeys,
                max_points: batch.maxPoints,
                x_axis: spec.axis,
                smooth: spec.smooth,
                range: spec.range,
              },
              targetRevs,
            });
            if (tasks.length >= maxTasks) break;
          }
        }
      }
    }
  }
  return tasks;
}

/**
 * Computes the set of scope-metric IDs (`scope\0metricKey`) currently wanted by P0 or P1.
 */
export function buildWantedScopeKeys(
  scopesRequested: readonly NormalizedScopeRequest[],
): { wantedP0: Set<string>; wantedAll: Set<string> } {
  const wantedP0 = new Set<string>();
  const wantedAll = new Set<string>();
  for (const spec of scopesRequested) {
    for (const item of spec.items) {
      if (item.runIds.length === 0) continue;
      const sk = scopeMetricId(spec.scope, item.key);
      wantedAll.add(sk);
      if (item.priority === 0) wantedP0.add(sk);
    }
  }
  return { wantedP0, wantedAll };
}

/**
 * Selects the lookahead expanded sections adjacent to currently visible sections,
 * biased toward the user's scroll direction.
 */
export function selectLookaheadSections(
  expandedSections: readonly string[],
  visibleSections: ReadonlySet<string>,
  scrollDirection: 'down' | 'up',
  aheadCount = 1,
  behindCount = 1,
): string[] {
  if (expandedSections.length === 0 || visibleSections.size === 0) return [];
  let minIdx = Infinity;
  let maxIdx = -1;
  for (let i = 0; i < expandedSections.length; i++) {
    if (visibleSections.has(expandedSections[i])) {
      if (i < minIdx) minIdx = i;
      if (i > maxIdx) maxIdx = i;
    }
  }
  if (maxIdx < 0) return [];

  const result: string[] = [];
  const addRange = (indices: number[]) => {
    for (const idx of indices) {
      if (idx < 0 || idx >= expandedSections.length) continue;
      const name = expandedSections[idx];
      if (!visibleSections.has(name) && !result.includes(name)) {
        result.push(name);
      }
    }
  };

  const downIndices: number[] = [];
  for (let d = 1; d <= (scrollDirection === 'down' ? aheadCount : behindCount); d++) {
    downIndices.push(maxIdx + d);
  }
  const upIndices: number[] = [];
  for (let d = 1; d <= (scrollDirection === 'up' ? aheadCount : behindCount); d++) {
    upIndices.push(minIdx - d);
  }

  if (scrollDirection === 'down') {
    addRange(downIndices);
    addRange(upIndices);
  } else {
    addRange(upIndices);
    addRange(downIndices);
  }
  return result;
}

/**
 * Bounded LRU tracker for cached `(scope, metricKey)` entries inside one project.
 * Evicts the least-recently-used keys outside `protectedKeys` whenever capacity is exceeded.
 */
export function enforceSeriesLruCap(
  lruOrder: Set<string>,
  maxEntries: number,
  protectedKeys: ReadonlySet<string>,
): string[] {
  if (lruOrder.size <= maxEntries) return [];
  const evicted: string[] = [];
  for (const sk of lruOrder) {
    if (lruOrder.size - evicted.length <= maxEntries) break;
    if (protectedKeys.has(sk)) continue;
    evicted.push(sk);
  }
  for (const sk of evicted) {
    lruOrder.delete(sk);
  }
  return evicted;
}

export interface MonotonicMergeResult<TSeries extends { run_id: string }> {
  nextRows: TSeries[];
  acceptedRunIds: string[];
  discardedRunIds: string[];
  catchupRunIds: string[];
}

/**
 * Merge a server metric response monotonically per run using the server's ACTUAL
 * watermark (never fabricating `max(serverRev, targetRev)`).
 *
 * - Discards stale out-of-order responses where `actualRev < prevLoadedRev`.
 * - Records `actualRev` in `loadedRevs` for accepted runs.
 * - Flags runs where `actualRev < targetRev` as `catchupRunIds` so the caller can
 *   re-schedule a catch-up fetch without pretending `targetRev` was already loaded.
 */
export function mergeMonotonicMetricSeries<TSeries extends { run_id: string }>(opts: {
  existingRows: readonly TSeries[];
  returnedRows: readonly TSeries[];
  requestedRunIds: readonly string[];
  targetRevs: ReadonlyMap<string, number>;
  serverWatermarks: Readonly<Record<string, number>> | undefined;
  loadedRevs: Map<string, number>;
}): MonotonicMergeResult<TSeries> {
  const {
    existingRows,
    returnedRows,
    requestedRunIds,
    targetRevs,
    serverWatermarks,
    loadedRevs,
  } = opts;
  const acceptedRunSet = new Set<string>();
  const acceptedRunIds: string[] = [];
  const discardedRunIds: string[] = [];
  const catchupRunIds: string[] = [];

  for (const rid of requestedRunIds) {
    const targetRev = targetRevs.get(rid) ?? 0;
    const serverRev = serverWatermarks?.[rid];
    const prevLoadedRev = loadedRevs.get(rid);
    if (typeof serverRev !== 'number' || !Number.isFinite(serverRev)) {
      // Missing server watermark: never fabricate `targetRev` or overwrite a verified revision.
      discardedRunIds.push(rid);
      if (prevLoadedRev === undefined || targetRev > prevLoadedRev) {
        catchupRunIds.push(rid);
      }
      continue;
    }
    const actualRev = serverRev;
    if (prevLoadedRev !== undefined && actualRev < prevLoadedRev) {
      discardedRunIds.push(rid);
      continue;
    }
    acceptedRunSet.add(rid);
    acceptedRunIds.push(rid);
    loadedRevs.set(rid, actualRev);
    if (actualRev < targetRev) {
      catchupRunIds.push(rid);
    }
  }

  const keptExisting = existingRows.filter(
    row => loadedRevs.has(row.run_id) && !acceptedRunSet.has(row.run_id),
  );
  const acceptedReturned = returnedRows.filter(row => acceptedRunSet.has(row.run_id));
  return {
    nextRows: [...keptExisting, ...acceptedReturned],
    acceptedRunIds,
    discardedRunIds,
    catchupRunIds,
  };
}

/** Reclassify in-flight work by current viewport and exact run membership.
 * A live revision bump alone must never cancel a useful response. */
export function requestPriority(
  requested: readonly NormalizedScopeRequest[],
  request: { scope: string; keys: string[]; runIds: string[] },
): MetricPriority | null {
  const spec = requested.find(item => item.scope === request.scope);
  if (!spec) return null;
  const runs = new Set(request.runIds);
  let priority: MetricPriority | null = null;
  for (const need of spec.items) {
    if (!request.keys.includes(need.key) || !need.runIds.some(id => runs.has(id))) continue;
    if (!need.priority) return 0;
    priority = 1;
  }
  return priority;
}

/** Preserve selection order. An incomplete catalog cannot exclude runs. */
export function resolvePanelRuns(
  selected: string[], catalog: ReadonlyMap<string, ReadonlySet<string>>,
  keys: readonly string[], limit: number, all: boolean,
): string[] {
  const sets = keys.map(k => catalog.get(k));
  if (!sets.length || sets.some(set => !set)) return all ? selected : selected.slice(0, limit);
  const runs: string[] = [];
  for (const id of selected) {
    if (sets.some(set => set?.has(id))) runs.push(id);
    if (!all && runs.length >= limit) break;
  }
  return runs;
}

/**
 * Compute the earliest remaining backoff delay (ms) for any currently needed,
 * non-in-flight `(scope, key, runId)` token whose retry deadline is still in the future.
 * Returns `null` when no pending needed token is waiting on a finite backoff timer.
 */
export function nextPendingBackoffDelayMs(opts: {
  scopesRequested: readonly NormalizedScopeRequest[];
  loadedRunRevs: ReadonlyMap<string, ReadonlyMap<string, number>>;
  inFlightRunKeys: ReadonlySet<string>;
  backoffUntil: ReadonlyMap<string, number>;
  runRevisions?: ReadonlyMap<string, number>;
  nowMs: number;
  minDelayMs?: number;
}): number | null {
  const {
    scopesRequested,
    loadedRunRevs,
    inFlightRunKeys,
    backoffUntil,
    runRevisions,
    nowMs,
    minDelayMs = 20,
  } = opts;
  if (backoffUntil.size === 0) return null;

  let earliest = Number.POSITIVE_INFINITY;
  for (const spec of scopesRequested) {
    for (const item of spec.items) {
      const sk = scopeMetricId(spec.scope, item.key);
      const loaded = loadedRunRevs.get(sk);
      for (const rid of item.runIds) {
        const wantRev = runRevisions?.get(rid) ?? 0;
        const loadedRev = loaded?.get(rid);
        if (loadedRev !== undefined && loadedRev >= wantRev) continue;
        const tok = `${sk}\u0001${rid}\u0001${wantRev}`;
        if (inFlightRunKeys.has(tok)) continue;
        const until = backoffUntil.get(tok);
        if (until !== undefined && Number.isFinite(until) && until > nowMs && until < earliest) {
          earliest = until;
        }
      }
    }
  }
  if (!Number.isFinite(earliest)) return null;
  return Math.max(minDelayMs, earliest - nowMs);
}
