import { useEffect, useRef, useState } from 'react';
import type { Api, MetricQuery, MetricQueryResult, XAxis } from '../../lib/api';
import { planMetricBatches } from '../../lib/panelBank';

export interface PanelQuery {
  keys: string[];
  axis: XAxis;
  smooth: number;
}

interface MetricScope {
  series: Map<string, MetricQueryResult['series']>;
  axes: NonNullable<MetricQueryResult['axis_definitions']>;
}

export const metricScopeKey = (axis: XAxis, smooth: number) => JSON.stringify([axis, smooth]);

export function useWorkspaceMetrics(api: Api, projectId: string, runs: string[], panels: PanelQuery[], axis: XAxis,
  range: [number, number] | null, revision: number, desiredMaxPoints = 500) {
  const selected = new Map<string, PanelQuery>();
  for (const panel of panels) {
    const key = metricScopeKey(panel.axis, panel.smooth);
    const current = selected.get(key);
    if (current) current.keys.push(...panel.keys);
    else selected.set(key, { ...panel, keys: [...panel.keys] });
  }
  const scopesRequested = [...selected].sort(([a], [b]) => a.localeCompare(b))
    .map(([scope, panel]) => ({ scope, ...panel, keys: [...new Set(panel.keys)].sort() }));
  const queryKey = JSON.stringify({ runs, panels: scopesRequested, axis, range, desiredMaxPoints });
  const [response, setResponse] = useState<{ key: string; scopes: Map<string, MetricScope> }>();
  const [failure, setFailure] = useState<{ key: string; message: string }>();
  const reload = useRef<(() => void) | null>(null);

  useEffect(() => {
    const request = JSON.parse(queryKey) as { runs: string[]; panels: (PanelQuery & { scope: string })[]; axis: XAxis; range: [number, number] | null; desiredMaxPoints: number };
    if (!request.runs.length || !request.panels.length) return;
    const controller = new AbortController();
    const signal = controller.signal;
    const batches: { scope: string; body: MetricQuery }[] = [];
    for (const spec of request.panels) {
      for (const batch of planMetricBatches(request.runs.length, spec.keys, request.desiredMaxPoints, 12)) {
        batches.push({ scope: spec.scope, body: {
          run_ids: request.runs, metric_keys: batch.metricKeys, max_points: batch.maxPoints,
          x_axis: spec.axis, smooth: spec.smooth, range: spec.axis === request.axis ? request.range : null,
        } });
      }
    }
    let inFlight = false;
    let dirty = false;

    async function load() {
      if (signal.aborted) return;
      if (inFlight) { dirty = true; return; }
      inFlight = true;
      try {
        const scopes = new Map<string, MetricScope>();
        for (let index = 0; index < batches.length; index += 4) {
          const responses = await Promise.all(batches.slice(index, index + 4).map(async ({ scope, body }) =>
            ({ scope, data: await api.query(projectId, body, signal) })));
          if (signal.aborted) return;
          for (const { scope, data } of responses) {
            const entry = scopes.get(scope) ?? { series: new Map(), axes: Object.create(null) };
            for (const item of data.series) {
              const rows = entry.series.get(item.metric_key) ?? [];
              rows.push(item);
              entry.series.set(item.metric_key, rows);
            }
            for (const [id, axes] of Object.entries(data.axis_definitions ?? {})) {
              entry.axes[id] = { ...entry.axes[id], ...axes };
            }
            scopes.set(scope, entry);
          }
        }
        setResponse({ key: queryKey, scopes });
        setFailure(undefined);
      } catch (err) {
        if (!signal.aborted) setFailure({ key: queryKey, message: err instanceof Error ? err.message : '读取指标失败' });
      } finally {
        inFlight = false;
        if (dirty) { dirty = false; void load(); }
      }
    }

    reload.current = () => { void load(); };
    return () => { controller.abort(); reload.current = null; };
  }, [api, projectId, queryKey]);

  useEffect(() => { reload.current?.(); }, [api, projectId, queryKey, revision]);
  const scopes = response?.key === queryKey ? response.scopes : undefined;
  const error = failure?.key === queryKey ? failure.message : null;
  return {
    scopes, error, refresh: () => reload.current?.(),
    loading: runs.length > 0 && panels.length > 0 && !scopes && !error,
  };
}
