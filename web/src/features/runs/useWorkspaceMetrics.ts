import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Api, MetricQuery, MetricQueryResult, XAxis } from '../../lib/api';
import { chunkRunIds, planMetricBatches } from '../../lib/panelBank';

export interface PanelQuery {
  keys: string[];
  axis: XAxis;
  smooth: number;
}

export interface MetricScope {
  series: Map<string, MetricQueryResult['series']>;
  axes: NonNullable<MetricQueryResult['axis_definitions']>;
}

export const metricScopeKey = (axis: XAxis, smooth: number) => JSON.stringify([axis, smooth]);

interface NormalizedScopeRequest {
  scope: string;
  axis: XAxis;
  smooth: number;
  /** Keys ordered by caller priority (expanded/viewport-visible sections first). */
  keys: string[];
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
  // Refresh LRU recency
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

function normalizePriorityPanels(panels: PanelQuery[]): NormalizedScopeRequest[] {
  const byScope = new Map<string, { axis: XAxis; smooth: number; keys: string[]; seen: Set<string> }>();
  for (const panel of panels) {
    const scope = metricScopeKey(panel.axis, panel.smooth);
    let entry = byScope.get(scope);
    if (!entry) {
      entry = { axis: panel.axis, smooth: panel.smooth, keys: [], seen: new Set() };
      byScope.set(scope, entry);
    }
    for (const k of panel.keys) {
      if (k && !entry.seen.has(k)) {
        entry.seen.add(k);
        entry.keys.push(k);
      }
    }
  }
  return [...byScope.entries()].map(([scope, v]) => ({
    scope,
    axis: v.axis,
    smooth: v.smooth,
    keys: v.keys,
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
    // Fast/medium runs paint together first so charts appear in <150ms.
    chunks.push(...chunkRunIds(fast, 10));
  }
  if (heavy.length > 0) {
    // Heavy runs (e.g. 100k–2.5M rows) stream 1-per-request, smallest first,
    // so one giant run never blocks fast runs or other heavy runs.
    heavy.sort((a, b) => a.rows - b.rows);
    for (const item of heavy) {
      chunks.push([item.id]);
    }
  }
  return chunks;
}

/**
 * Viewport-prioritized, size-aware, non-destructive metric query hook:
 * - Fast runs (<= 20k rows) batch first so charts render immediately; heavy runs stream
 *   1-per-request afterwards so one multi-million-row run never blocks fast runs.
 * - Keeps an in-memory LRU cache across tab & project switches so returning to a project
 *   paints cached curves in 0ms without re-fetching.
 * - Never aborts in-flight batches when scrolling/paging/expanding new sections;
 *   only resets/aborts when fundamental scope parameters (project, axis, range,
 *   metricsRevision, desiredMaxPoints) change.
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
  const scopesRequested = useMemo(() => normalizePriorityPanels(panels), [panels]);
  const runsKey = useMemo(() => JSON.stringify(runs), [runs]);
  const rangeKey = useMemo(() => JSON.stringify(range), [range]);
  const envKey = useMemo(
    () => JSON.stringify({ projectId, axis, rangeKey, revision, desiredMaxPoints }),
    [projectId, axis, rangeKey, revision, desiredMaxPoints],
  );
  const panelsSignature = useMemo(
    () => scopesRequested.map(s => `${s.scope}:${s.keys.join(',')}`).join('|'),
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

  // Live desired request state read by the non-destructive drain loop on every wave.
  const desiredRef = useRef<{
    projectId: string;
    runs: string[];
    axis: XAxis;
    range: [number, number] | null;
    desiredMaxPoints: number;
    envKey: string;
    scopesRequested: NormalizedScopeRequest[];
    runRowCounts?: ReadonlyMap<string, number>;
  }>({
    projectId,
    runs,
    axis,
    range,
    desiredMaxPoints,
    envKey,
    scopesRequested,
    runRowCounts,
  });
  desiredRef.current = {
    projectId,
    runs,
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

  // Reset controller & hydrate or invalidate cache ONLY when envKey changes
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
        // Keep stale scopes visually intact until new data arrives so charts never flash blank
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
      if (!target.runs.length || !target.scopesRequested.length) return [];

      const batches: { scope: string; body: MetricQuery }[] = [];
      for (const spec of target.scopesRequested) {
        if (batches.length >= 2) break;
        const missingByRunSig = new Map<string, { missingRuns: string[]; keys: string[] }>();
        for (const mk of spec.keys) {
          const sk = `${spec.scope}\u0000${mk}`;
          const loadedRuns = cacheRef.current.loadedRunsByScopeKey.get(sk);
          const missingRuns = loadedRuns
            ? target.runs.filter(rid => !loadedRuns.has(rid))
            : target.runs;
          if (missingRuns.length === 0) continue;
          const sig = missingRuns.length === target.runs.length ? '__ALL__' : missingRuns.join('\u0001');
          let group = missingByRunSig.get(sig);
          if (!group) {
            group = { missingRuns, keys: [] };
            missingByRunSig.set(sig, group);
          }
          group.keys.push(mk);
        }

        for (const { missingRuns, keys } of missingByRunSig.values()) {
          if (batches.length >= 2) break;
          const runChunks = partitionRunChunksBySize(missingRuns, target.runRowCounts);
          for (const runChunk of runChunks) {
            if (batches.length >= 2) break;
            // Batch size 8 matches one full section page (6 or 8 panels) in a single HTTP round-trip!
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
          // Commit each request in the wave as soon as it returns so fast requests
          // paint immediately without waiting for a slower sibling request.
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

  // Whenever visible panels or selected runs change, nudge the existing worker WITHOUT aborting!
  useEffect(() => {
    if (!runs.length || !scopesRequested.length) {
      return;
    }
    kickDrainRef.current?.(false);
  }, [runsKey, panelsSignature, runs.length, scopesRequested.length]);

  const refresh = useCallback(() => {
    kickDrainRef.current?.(true);
  }, []);

  const scopes = state && state.projectId === projectId ? state.scopes : undefined;
  const error = failure?.envKey === envKey ? failure.message : null;
  const hasWork = runs.length > 0 && scopesRequested.length > 0;

  return {
    scopes,
    error,
    refresh,
    loading: hasWork && (inFlight || (!scopes && !error)),
  };
}
