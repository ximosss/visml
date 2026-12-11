import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Api, MetricQuery, MetricQueryResult, XAxis } from '../../lib/api';
import { chunkRunIds, planMetricBatches } from '../../lib/panelBank';

export interface PanelQuery {
  keys: string[];
  axis: XAxis;
  smooth: number;
  /** Optional per-panel run IDs (e.g. selected runs that actually logged these keys). */
  runIds?: string[];
}

export interface MetricScope {
  series: Map<string, MetricQueryResult['series']>;
  axes: NonNullable<MetricQueryResult['axis_definitions']>;
}

export const metricScopeKey = (axis: XAxis, smooth: number) => JSON.stringify([axis, smooth]);

interface NormalizedKeyNeed {
  key: string;
  runIds: string[];
}

interface NormalizedScopeRequest {
  scope: string;
  axis: XAxis;
  smooth: number;
  /** Keys ordered by caller priority (expanded/viewport-visible sections first), each with its target runs. */
  items: NormalizedKeyNeed[];
}

interface MetricCacheEntry {
  projectId: string;
  envKey: string;
  scopes: Map<string, MetricScope>;
  loadedRunsByScopeKey: Map<string, Set<string>>;
}

const HEAVY_RUN_ROW_THRESHOLD = 20_000;
const MAX_PROJECT_METRIC_CACHES = 3;
const PROJECT_METRIC_CACHE = new Map<string, MetricCacheEntry>();

function getProjectMetricCache(projectId: string, envKey: string): MetricCacheEntry | null {
  const hit = PROJECT_METRIC_CACHE.get(projectId);
  if (!hit || hit.envKey !== envKey) return null;
  PROJECT_METRIC_CACHE.delete(projectId);
  PROJECT_METRIC_CACHE.set(projectId, hit);
  return hit;
}

function setProjectMetricCache(entry: MetricCacheEntry): void {
  if (!entry.projectId) return;
  PROJECT_METRIC_CACHE.delete(entry.projectId);
  PROJECT_METRIC_CACHE.set(entry.projectId, entry);
  while (PROJECT_METRIC_CACHE.size > MAX_PROJECT_METRIC_CACHES) {
    const oldest = PROJECT_METRIC_CACHE.keys().next().value;
    if (oldest !== undefined) PROJECT_METRIC_CACHE.delete(oldest);
    else break;
  }
}

function normalizePriorityPanels(panels: PanelQuery[], defaultRuns: string[]): NormalizedScopeRequest[] {
  const byScope = new Map<
    string,
    {
      axis: XAxis;
      smooth: number;
      keyOrder: string[];
      runsByKey: Map<string, { list: string[]; seen: Set<string> }>;
    }
  >();

  for (const panel of panels) {
    const panelRuns = panel.runIds ?? defaultRuns;
    if (panelRuns.length === 0) continue;
    const scope = metricScopeKey(panel.axis, panel.smooth);
    let entry = byScope.get(scope);
    if (!entry) {
      entry = { axis: panel.axis, smooth: panel.smooth, keyOrder: [], runsByKey: new Map() };
      byScope.set(scope, entry);
    }
    for (const k of panel.keys) {
      if (!k) continue;
      let bucket = entry.runsByKey.get(k);
      if (!bucket) {
        bucket = { list: [], seen: new Set() };
        entry.runsByKey.set(k, bucket);
        entry.keyOrder.push(k);
      }
      for (const rid of panelRuns) {
        if (!bucket.seen.has(rid)) {
          bucket.seen.add(rid);
          bucket.list.push(rid);
        }
      }
    }
  }

  return [...byScope.entries()].map(([scope, v]) => ({
    scope,
    axis: v.axis,
    smooth: v.smooth,
    items: v.keyOrder.map(key => ({
      key,
      runIds: v.runsByKey.get(key)?.list ?? [],
    })),
  }));
}

function cloneScopes(source: Map<string, MetricScope>): Map<string, MetricScope> {
  const next = new Map<string, MetricScope>();
  for (const [scopeKey, entry] of source.entries()) {
    const series = new Map(entry.series);
    const axes: NonNullable<MetricQueryResult['axis_definitions']> = Object.create(null);
    for (const [rid, defs] of Object.entries(entry.axes)) {
      axes[rid] = { ...defs };
    }
    next.set(scopeKey, { series, axes });
  }
  return next;
}

function partitionRunChunksBySize(
  missingRuns: string[],
  rowCounts: ReadonlyMap<string, number> | undefined,
): string[][] {
  if (!rowCounts || rowCounts.size === 0 || missingRuns.length <= 1) {
    return chunkRunIds(missingRuns);
  }
  const fast: string[] = [];
  const heavy: { id: string; rows: number }[] = [];
  for (const rid of missingRuns) {
    const rows = rowCounts.get(rid) ?? 0;
    if (rows > HEAVY_RUN_ROW_THRESHOLD) {
      heavy.push({ id: rid, rows });
    } else {
      fast.push(rid);
    }
  }
  const chunks: string[][] = [];
  if (fast.length > 0) {
    chunks.push(...chunkRunIds(fast, 10));
  }
  if (heavy.length > 0) {
    heavy.sort((a, b) => a.rows - b.rows);
    for (const item of heavy) {
      chunks.push([item.id]);
    }
  }
  return chunks;
}

/**
 * Viewport-prioritized, per-panel run-scoped, size-aware, non-destructive metric query hook:
 * - Each panel can specify the exact selected runs that actually logged its metrics, avoiding
 *   wasted queries and preventing blank charts when a metric only belongs to a subset of runs.
 * - Fast runs (<= 20k rows) batch first so charts render immediately; heavy runs stream
 *   1-per-request afterwards so one multi-million-row run never blocks fast runs.
 * - Keeps an in-memory LRU cache across tab & project switches so returning to a project
 *   paints cached curves in 0ms without re-fetching.
 */
export function useWorkspaceMetrics(
  api: Api,
  projectId: string,
  runs: string[],
  panels: PanelQuery[],
  axis: XAxis,
  range: [number, number] | null,
  revision: number,
  desiredMaxPoints = 450,
  runRowCounts?: ReadonlyMap<string, number>,
) {
  const scopesRequested = useMemo(() => normalizePriorityPanels(panels, runs), [panels, runs]);
  const rangeKey = useMemo(() => JSON.stringify(range), [range]);
  const envKey = useMemo(
    () => JSON.stringify({ projectId, axis, rangeKey, revision, desiredMaxPoints }),
    [projectId, axis, rangeKey, revision, desiredMaxPoints],
  );
  const panelsSignature = useMemo(
    () =>
      scopesRequested
        .map(s => `${s.scope}:${s.items.map(it => `${it.key}=${it.runIds.join(',')}`).join(';')}`)
        .join('|'),
    [scopesRequested],
  );

  const [state, setState] = useState<{
    projectId: string;
    scopes: Map<string, MetricScope>;
  } | null>(() => {
    const cached = getProjectMetricCache(projectId, envKey);
    return cached ? { projectId: cached.projectId, scopes: cached.scopes } : null;
  });
  const [inFlight, setInFlight] = useState(false);
  const [failure, setFailure] = useState<{ envKey: string; message: string } | null>(null);

  const cacheRef = useRef<MetricCacheEntry>({
    projectId: '',
    envKey: '',
    scopes: new Map(),
    loadedRunsByScopeKey: new Map(),
  });

  const desiredRef = useRef<{
    projectId: string;
    axis: XAxis;
    range: [number, number] | null;
    desiredMaxPoints: number;
    envKey: string;
    scopesRequested: NormalizedScopeRequest[];
    runRowCounts?: ReadonlyMap<string, number>;
  }>({
    projectId,
    axis,
    range,
    desiredMaxPoints,
    envKey,
    scopesRequested,
    runRowCounts,
  });
  desiredRef.current = {
    projectId,
    axis,
    range,
    desiredMaxPoints,
    envKey,
    scopesRequested,
    runRowCounts,
  };

  const controllerRef = useRef<AbortController | null>(null);
  const drainingRef = useRef(false);
  const kickDrainRef = useRef<((force?: boolean) => void) | null>(null);

  useEffect(() => {
    controllerRef.current?.abort();
    const ctrl = new AbortController();
    controllerRef.current = ctrl;
    const signal = ctrl.signal;

    const moduleCached = getProjectMetricCache(projectId, envKey);
    if (moduleCached) {
      cacheRef.current = moduleCached;
      setState({ projectId, scopes: moduleCached.scopes });
    } else {
      const sameProject = cacheRef.current.projectId === projectId;
      if (!sameProject) {
        const nextEntry: MetricCacheEntry = {
          projectId,
          envKey,
          scopes: new Map(),
          loadedRunsByScopeKey: new Map(),
        };
        cacheRef.current = nextEntry;
        setState(null);
      } else if (cacheRef.current.envKey !== envKey) {
        cacheRef.current = {
          projectId,
          envKey,
          scopes: cloneScopes(cacheRef.current.scopes),
          loadedRunsByScopeKey: new Map(),
        };
      }
    }

    const pickNextWave = (): { scope: string; body: MetricQuery }[] => {
      const target = desiredRef.current;
      if (!target.scopesRequested.length) return [];

      const batches: { scope: string; body: MetricQuery }[] = [];
      for (const spec of target.scopesRequested) {
        if (batches.length >= 2) break;
        const missingByRunSig = new Map<string, { missingRuns: string[]; keys: string[] }>();
        for (const item of spec.items) {
          if (item.runIds.length === 0) continue;
          const sk = `${spec.scope}\u0000${item.key}`;
          const loadedRuns = cacheRef.current.loadedRunsByScopeKey.get(sk);
          const missingRuns = loadedRuns
            ? item.runIds.filter(rid => !loadedRuns.has(rid))
            : item.runIds;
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
          if (batches.length >= 2) break;
          const runChunks = partitionRunChunksBySize(missingRuns, target.runRowCounts);
          for (const runChunk of runChunks) {
            if (batches.length >= 2) break;
            const planned = planMetricBatches(runChunk.length, keys, target.desiredMaxPoints, 8);
            for (const batch of planned) {
              batches.push({
                scope: spec.scope,
                body: {
                  run_ids: runChunk,
                  metric_keys: batch.metricKeys,
                  max_points: batch.maxPoints,
                  x_axis: spec.axis,
                  smooth: spec.smooth,
                  range: spec.axis === target.axis ? target.range : null,
                },
              });
              if (batches.length >= 2) break;
            }
          }
        }
      }
      return batches;
    };

    const commitResponse = (
      activeProject: string,
      scope: string,
      requestedRuns: string[],
      requestedKeys: string[],
      data: MetricQueryResult,
    ) => {
      const workingScopes = cloneScopes(cacheRef.current.scopes);
      const entry = workingScopes.get(scope) ?? { series: new Map(), axes: Object.create(null) };
      const requestedRunSet = new Set(requestedRuns);

      const returnedByKey = new Map<string, MetricQueryResult['series']>();
      for (const item of data.series) {
        const list = returnedByKey.get(item.metric_key) ?? [];
        list.push(item);
        returnedByKey.set(item.metric_key, list);
      }

      for (const mk of requestedKeys) {
        const sk = `${scope}\u0000${mk}`;
        const loadedRuns = cacheRef.current.loadedRunsByScopeKey.get(sk) ?? new Set<string>();
        const prevRows = (entry.series.get(mk) ?? []).filter(
          (row: MetricQueryResult['series'][number]) =>
            loadedRuns.has(row.run_id) && !requestedRunSet.has(row.run_id),
        );
        const nextRows = [...prevRows, ...(returnedByKey.get(mk) ?? [])];
        entry.series.set(mk, nextRows);
        for (const rid of requestedRuns) loadedRuns.add(rid);
        cacheRef.current.loadedRunsByScopeKey.set(sk, loadedRuns);
      }

      for (const [id, axes] of Object.entries(data.axis_definitions ?? {})) {
        entry.axes[id] = { ...entry.axes[id], ...axes };
      }
      workingScopes.set(scope, entry);
      cacheRef.current.scopes = workingScopes;
      setProjectMetricCache(cacheRef.current);
      setState({ projectId: activeProject, scopes: workingScopes });
      setFailure(null);
    };

    const drain = async (force = false) => {
      if (signal.aborted) return;
      if (force) {
        cacheRef.current.loadedRunsByScopeKey = new Map();
      }
      if (drainingRef.current) return;
      drainingRef.current = true;

      try {
        while (!signal.aborted) {
          const wave = pickNextWave();
          if (wave.length === 0) break;

          setInFlight(true);
          const activeProject = desiredRef.current.projectId;
          await Promise.all(
            wave.map(async ({ scope, body }) => {
              const data = await api.query(activeProject, body, signal);
              if (signal.aborted) return;
              commitResponse(activeProject, scope, body.run_ids, body.metric_keys, data);
            }),
          );
          if (signal.aborted) return;
        }
      } catch (err) {
        if (!signal.aborted) {
          setFailure({
            envKey,
            message: err instanceof Error ? err.message : 'Failed to query metrics',
          });
        }
      } finally {
        drainingRef.current = false;
        if (!signal.aborted) {
          if (pickNextWave().length > 0) {
            void drain(false);
          } else {
            setInFlight(false);
          }
        }
      }
    };

    kickDrainRef.current = (force = false) => {
      void drain(force);
    };
    void drain(false);

    return () => {
      ctrl.abort();
      if (controllerRef.current === ctrl) controllerRef.current = null;
      kickDrainRef.current = null;
      drainingRef.current = false;
    };
  }, [api, projectId, envKey]);

  useEffect(() => {
    if (!scopesRequested.length) {
      return;
    }
    kickDrainRef.current?.(false);
  }, [panelsSignature, scopesRequested.length]);

  const refresh = useCallback(() => {
    kickDrainRef.current?.(true);
  }, []);

  const isKeyPending = useCallback(
    (scope: string, keys: readonly string[], targetRunIds: readonly string[]): boolean => {
      if (!targetRunIds.length || !keys.length) return false;
      if (!state || state.projectId !== projectId || cacheRef.current.envKey !== envKey) {
        return true;
      }
      for (const mk of keys) {
        const loaded = cacheRef.current.loadedRunsByScopeKey.get(`${scope}\u0000${mk}`);
        if (!loaded) return true;
        for (const rid of targetRunIds) {
          if (!loaded.has(rid)) return true;
        }
      }
      return false;
    },
    [projectId, envKey, state],
  );

  const scopes = state && state.projectId === projectId ? state.scopes : undefined;
  const error = failure?.envKey === envKey ? failure.message : null;
  const hasWork = scopesRequested.some(s => s.items.some(it => it.runIds.length > 0));

  return {
    scopes,
    error,
    refresh,
    loading: hasWork && (inFlight || (!scopes && !error)),
    isKeyPending,
  };
}
