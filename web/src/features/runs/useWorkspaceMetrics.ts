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

/**
 * Viewport-prioritized, non-destructive metric query hook:
 * - Never aborts in-flight batches when scrolling/paging/expanding new sections;
 *   newly visible keys jump straight to the front of the queue while completing
 *   batches write their results into the persistent per-(run, metric) cache.
 * - Per-run delta fetching: hiding a run requires 0 network requests; adding a
 *   run only fetches the newly added run IDs and merges them into cached series.
 * - Only resets/aborts when fundamental scope parameters (project, axis, range,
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
  } | null>(null);
  const [inFlight, setInFlight] = useState(false);
  const [failure, setFailure] = useState<{ envKey: string; message: string } | null>(null);

  // Per-(scope, metricKey) set of runIds already loaded for the current envKey.
  const cacheRef = useRef<{
    projectId: string;
    envKey: string;
    scopes: Map<string, MetricScope>;
    loadedRunsByScopeKey: Map<string, Set<string>>;
  }>({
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
  }>({
    projectId,
    runs,
    axis,
    range,
    desiredMaxPoints,
    envKey,
    scopesRequested,
  });
  desiredRef.current = {
    projectId,
    runs,
    axis,
    range,
    desiredMaxPoints,
    envKey,
    scopesRequested,
  };

  const controllerRef = useRef<AbortController | null>(null);
  const drainingRef = useRef(false);
  const kickDrainRef = useRef<((force?: boolean) => void) | null>(null);

  // Reset controller & invalidate loaded-run index ONLY when envKey changes
  useEffect(() => {
    controllerRef.current?.abort();
    const ctrl = new AbortController();
    controllerRef.current = ctrl;
    const signal = ctrl.signal;

    const sameProject = cacheRef.current.projectId === projectId;
    if (!sameProject) {
      cacheRef.current = {
        projectId,
        envKey,
        scopes: new Map(),
        loadedRunsByScopeKey: new Map(),
      };
    } else if (cacheRef.current.envKey !== envKey) {
      // Keep stale scopes visually intact until new data arrives so charts never flash blank
      cacheRef.current = {
        projectId,
        envKey,
        scopes: cloneScopes(cacheRef.current.scopes),
        loadedRunsByScopeKey: new Map(),
      };
    }

    const pickNextWave = (): { scope: string; body: MetricQuery }[] => {
      const target = desiredRef.current;
      if (!target.runs.length || !target.scopesRequested.length) return [];

      const batches: { scope: string; body: MetricQuery }[] = [];
      // Pick up to 2 priority batches from the front of the live desired queue
      for (const spec of target.scopesRequested) {
        if (batches.length >= 2) break;
        // Group missing keys by the exact set of missing runIds so we batch efficiently
        // while preserving caller priority order.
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
          const runChunks = chunkRunIds(missingRuns);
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
          const responses = await Promise.all(
            wave.map(async ({ scope, body }) => ({
              scope,
              requestedRuns: body.run_ids,
              requestedKeys: body.metric_keys,
              data: await api.query(activeProject, body, signal),
            })),
          );
          if (signal.aborted) return;

          const workingScopes = cloneScopes(cacheRef.current.scopes);
          for (const { scope, requestedRuns, requestedKeys, data } of responses) {
            const entry = workingScopes.get(scope) ?? { series: new Map(), axes: Object.create(null) };
            const requestedRunSet = new Set(requestedRuns);

            // Group returned series by metric_key
            const returnedByKey = new Map<string, MetricQueryResult['series']>();
            for (const item of data.series) {
              const list = returnedByKey.get(item.metric_key) ?? [];
              list.push(item);
              returnedByKey.set(item.metric_key, list);
            }

            for (const mk of requestedKeys) {
              const sk = `${scope}\u0000${mk}`;
              const loadedRuns = cacheRef.current.loadedRunsByScopeKey.get(sk) ?? new Set<string>();
              // Keep previously cached runs that were NOT in this request, and replace/add the requested runs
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
          }

          cacheRef.current.scopes = workingScopes;
          setState({ projectId: activeProject, scopes: workingScopes });
          setFailure(null);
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
          // If new panels arrived right as the last wave finished, immediately continue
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
