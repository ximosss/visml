import { useEffect, useRef, useState } from 'react';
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

export function useWorkspaceMetrics(
  api: Api,
  projectId: string,
  runs: string[],
  panels: PanelQuery[],
  axis: XAxis,
  range: [number, number] | null,
  revision: number,
  desiredMaxPoints = 500,
) {
  const selected = new Map<string, PanelQuery>();
  for (const panel of panels) {
    const key = metricScopeKey(panel.axis, panel.smooth);
    const current = selected.get(key);
    if (current) current.keys.push(...panel.keys);
    else selected.set(key, { ...panel, keys: [...panel.keys] });
  }
  const scopesRequested = [...selected]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([scope, panel]) => ({ scope, ...panel, keys: [...new Set(panel.keys)].sort() }));

  const baseKey = JSON.stringify({ projectId, runs, axis, range, revision, desiredMaxPoints });
  const queryKey = JSON.stringify({ baseKey, panels: scopesRequested });

  const [state, setState] = useState<{
    projectId: string;
    key: string;
    scopes: Map<string, MetricScope>;
  } | null>(null);
  const [inFlight, setInFlight] = useState(false);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);

  const cacheRef = useRef<{
    projectId: string;
    baseKey: string;
    scopes: Map<string, MetricScope>;
    loadedKeys: Map<string, Set<string>>;
  }>({ projectId: '', baseKey: '', scopes: new Map(), loadedKeys: new Map() });
  const reloadRef = useRef<((force?: boolean) => void) | null>(null);

  useEffect(() => {
    const parsed = JSON.parse(queryKey) as {
      baseKey: string;
      panels: (PanelQuery & { scope: string })[];
    };
    const base = JSON.parse(parsed.baseKey) as {
      projectId: string;
      runs: string[];
      axis: XAxis;
      range: [number, number] | null;
      revision: number;
      desiredMaxPoints: number;
    };

    if (!base.runs.length || !parsed.panels.length) {
      setInFlight(false);
      return;
    }

    const controller = new AbortController();
    const signal = controller.signal;
    let active = false;
    let dirty = false;

    async function load(force = false) {
      if (signal.aborted) return;
      if (active) {
        dirty = true;
        return;
      }
      active = true;

      const sameProject = cacheRef.current.projectId === base.projectId;
      const sameBase = !force && sameProject && cacheRef.current.baseKey === parsed.baseKey;
      // Preserve previously fetched scopes for the same project so multi-wave updates
      // (or layout-save revision bumps) never wipe visible charts mid-fetch.
      const workingScopes = sameProject ? cloneScopes(cacheRef.current.scopes) : new Map<string, MetricScope>();
      const workingLoaded = sameBase
        ? new Map([...cacheRef.current.loadedKeys.entries()].map(([k, v]) => [k, new Set(v)]))
        : new Map<string, Set<string>>();

      const runChunks = chunkRunIds(base.runs);
      const batches: { scope: string; body: MetricQuery }[] = [];
      for (const spec of parsed.panels) {
        const already = workingLoaded.get(spec.scope);
        const missingKeys = sameBase && already
          ? spec.keys.filter(k => !already.has(k))
          : spec.keys;
        if (missingKeys.length === 0) continue;
        for (const runChunk of runChunks) {
          for (const batch of planMetricBatches(runChunk.length, missingKeys, base.desiredMaxPoints, 12)) {
            batches.push({
              scope: spec.scope,
              body: {
                run_ids: runChunk,
                metric_keys: batch.metricKeys,
                max_points: batch.maxPoints,
                x_axis: spec.axis,
                smooth: spec.smooth,
                range: spec.axis === base.axis ? base.range : null,
              },
            });
          }
        }
      }

      if (batches.length === 0) {
        setState({ projectId: base.projectId, key: queryKey, scopes: workingScopes });
        setFailure(null);
        setInFlight(false);
        active = false;
        return;
      }

      setInFlight(true);
      const clearedThisLoad = new Map<string, Set<string>>();
      const remainingChunksByScopeKey = new Map<string, number>();
      for (const batch of batches) {
        for (const mk of batch.body.metric_keys) {
          const sk = `${batch.scope}\u0000${mk}`;
          remainingChunksByScopeKey.set(sk, (remainingChunksByScopeKey.get(sk) ?? 0) + 1);
        }
      }
      try {
        // Limit to 2 concurrent metric queries so Chromium's 6-connection HTTP/1.1 pool
        // always keeps sockets free for navigation, layouts, run queries, and WebSockets.
        for (let index = 0; index < batches.length; index += 2) {
          const slice = batches.slice(index, index + 2);
          const responses = await Promise.all(
            slice.map(async ({ scope, body }) => ({
              scope,
              requestedKeys: body.metric_keys,
              data: await api.query(base.projectId, body, signal),
            })),
          );
          if (signal.aborted) return;

          for (const { scope, requestedKeys, data } of responses) {
            const entry = workingScopes.get(scope) ?? { series: new Map(), axes: Object.create(null) };
            const loadedSet = workingLoaded.get(scope) ?? new Set<string>();
            const clearedSet = clearedThisLoad.get(scope) ?? new Set<string>();
            for (const mk of requestedKeys) {
              if (!clearedSet.has(mk)) {
                entry.series.set(mk, []);
                clearedSet.add(mk);
              }
              const sk = `${scope}\u0000${mk}`;
              const left = (remainingChunksByScopeKey.get(sk) ?? 1) - 1;
              remainingChunksByScopeKey.set(sk, left);
              if (left <= 0) loadedSet.add(mk);
            }
            clearedThisLoad.set(scope, clearedSet);
            for (const item of data.series) {
              const rows = entry.series.get(item.metric_key) ?? [];
              rows.push(item);
              entry.series.set(item.metric_key, rows);
            }
            for (const [id, axes] of Object.entries(data.axis_definitions ?? {})) {
              entry.axes[id] = { ...entry.axes[id], ...axes };
            }
            workingScopes.set(scope, entry);
            workingLoaded.set(scope, loadedSet);
          }

          // Stream progressive results after each wave so newly expanded sections appear immediately
          const snapshot = cloneScopes(workingScopes);
          cacheRef.current = {
            projectId: base.projectId,
            baseKey: parsed.baseKey,
            scopes: snapshot,
            loadedKeys: new Map([...workingLoaded.entries()].map(([k, v]) => [k, new Set(v)])),
          };
          setState({ projectId: base.projectId, key: queryKey, scopes: snapshot });
        }
        setFailure(null);
      } catch (err) {
        if (!signal.aborted) {
          setFailure({
            key: queryKey,
            message: err instanceof Error ? err.message : 'Failed to query metrics',
          });
        }
      } finally {
        active = false;
        if (!signal.aborted) {
          setInFlight(false);
          if (dirty) {
            dirty = false;
            void load(force);
          }
        }
      }
    }

    reloadRef.current = (force = false) => {
      void load(force);
    };
    void load(false);
    return () => {
      controller.abort();
      reloadRef.current = null;
    };
  }, [api, queryKey]);

  const scopes = state && state.projectId === projectId ? state.scopes : undefined;
  const error = failure?.key === queryKey ? failure.message : null;
  const hasWork = runs.length > 0 && panels.length > 0;
  return {
    scopes,
    error,
    refresh: () => reloadRef.current?.(true),
    loading: hasWork && (inFlight || (!scopes && !error)),
  };
}
