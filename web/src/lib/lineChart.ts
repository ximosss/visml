import type { LayoutPanel, MetricPoint, MetricQueryResult, Run } from './api';
import type { GroupShadingMode, PointAggregationMethod, SmoothMethod } from './extendedTypes';
import { getSeriesPalette, runColor, type SeriesTheme } from './colors';
import { groupExplorerRuns } from './runExplorer';
import {
  alignMetricXYSeries, applyPointSampling, applySeriesSmoothing, computeAggregatedBandPoints,
  hasNonFinitePoints, shouldAutoBarChart, toRelativeTimePoints,
} from './panelBank';

export type LineDashKind = 'solid' | 'dashed' | 'dotted' | 'dashdot';

export interface NotebookSeries {
  runId: string;
  /** Optional raw run ID (without `:metricKey` suffix) for hover/legend synchronization */
  baseRunId?: string;
  label: string;
  color: string;
  points: MetricPoint[];
  dimmed?: boolean;
  dashed?: boolean;
  lineDash?: LineDashKind;
}

export interface NotebookBandSeries {
  label: string;
  color: string;
  points: { x: number; mean: number; std: number | null; low?: number; high?: number; n?: number }[];
}

export interface ScalarBarItem {
  id: string;
  label: string;
  value: number;
  std?: number | null;
  color: string;
  dimmed?: boolean;
  runId?: string;
}

const MULTI_METRIC_DASHES: LineDashKind[] = ['solid', 'dashed', 'dotted', 'dashdot'];

export function prettyMetricTitle(key: string): string {
  const parts = key.split('/');
  if (parts.length <= 1) return key;
  return parts.slice(1).join(' / ');
}


interface Transform {
  relative: boolean;
  sampling: PointAggregationMethod;
  smoothing: number;
  method: SmoothMethod;
}

const EMPTY_POINTS: MetricPoint[] = [];
const MAX_TRANSFORMS_PER_SERIES = 8;

type CachedTransform = Transform & { x?: MetricPoint[]; result: MetricPoint[] };

// Responses replace arrays on revision change. Retain a small bounded set of
// transformations per immutable input array, so unrelated runs, layout updates,
// and multiple panels viewing the same metric with different transforms reuse work.
const transformed = new WeakMap<MetricPoint[], CachedTransform[]>();

export function prepareLinePoints(points: MetricPoint[], x: MetricPoint[] | undefined, options: Transform) {
  const { relative, sampling, smoothing, method } = options;
  if (!x && !relative && sampling === 'full' && !smoothing) return points;
  const entries = transformed.get(points);
  if (entries) {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (
        entry.x === x
        && entry.relative === relative
        && entry.sampling === sampling
        && entry.smoothing === smoothing
        && entry.method === method
      ) {
        return entry.result;
      }
    }
  }
  let result = x ? alignMetricXYSeries(x, points) : points;
  if (relative) result = toRelativeTimePoints(result);
  result = applyPointSampling(result, sampling);
  if (smoothing > 0) result = applySeriesSmoothing(result, smoothing, method);
  const nextEntry: CachedTransform = { relative, sampling, smoothing, method, x, result };
  if (!entries) {
    transformed.set(points, [nextEntry]);
  } else {
    entries.push(nextEntry);
    if (entries.length > MAX_TRANSFORMS_PER_SERIES) entries.shift();
  }
  return result;
}

interface ChartInput {
  series?: ReadonlyMap<string, MetricQueryResult['series']>;
  keys: string[];
  panel?: LayoutPanel;
  runIds: readonly string[];
  transform: Transform;
  seedBand?: NotebookBandSeries;
  grouping: {
    runGroupBy: string; groupShading: GroupShadingMode;
    runByIdMap: ReadonlyMap<string, Run>; groupNameMap: ReadonlyMap<string, string>;
  };
  colors: {
    theme: SeriesTheme; groupColorMap: ReadonlyMap<string, string>;
    runColorMap: ReadonlyMap<string, string>; runLabelMap: ReadonlyMap<string, string>;
  };
}

export function buildChartData({ series, keys, panel, runIds, transform, seedBand, grouping, colors }: ChartInput) {
  const { runGroupBy, groupShading, runByIdMap, groupNameMap } = grouping;
  const { theme, groupColorMap, runColorMap, runLabelMap } = colors;
  const metricSeriesPalette = getSeriesPalette(theme);
  const allowedRunIds = new Set(runIds);
  const effGroupAgg = panel?.group_agg ?? 'none';
  const effGroupShading = panel?.group_shading ?? groupShading;
  const effColorByMetric = panel?.color_by_metric ?? false;
  const effChartType = panel?.chart_type ?? 'auto';
  const xByRun = new Map<string, MetricPoint[]>();
  if (panel?.x_metric) {
    for (const s of series?.get(panel.x_metric) ?? []) {
      xByRun.set(s.run_id, s.points);
    }
  }


  let hasNaN = false;
  const chartSeries: NotebookSeries[] = [];
  const bandSeries: NotebookBandSeries[] = [];
  const origCounts: { points: { y: number | null }[]; original_count?: number }[] = [];


  if (seedBand) {
    bandSeries.push(seedBand);
  } else {
    keys.forEach((mk, mIdx) => {
      const rawList = (series?.get(mk) ?? []).filter(
        s => s.points.length > 0 && allowedRunIds.has(s.run_id),
      );
      if (hasNonFinitePoints(rawList.map(s => s.points))) hasNaN = true;

      const processed: { runId: string; points: MetricPoint[]; originalCount: number }[] = [];
      for (const s of rawList) {
        const pts = prepareLinePoints(
          s.points, panel?.x_metric ? xByRun.get(s.run_id) ?? EMPTY_POINTS : undefined, transform,
        );
        if (pts.length > 0) processed.push({ runId: s.run_id, points: pts, originalCount: s.original_count });
      }

      if (effGroupAgg !== 'none' && processed.length >= 2) {
        if (runGroupBy) {
          const matchedRuns = processed
            .map(p => runByIdMap.get(p.runId))
            .filter((r): r is Run => Boolean(r));
          const grouped = groupExplorerRuns(matchedRuns, runGroupBy, groupNameMap);
          const ptsByRun = new Map(processed.map(p => [p.runId, p.points]));
          grouped.forEach(([grpLabel, grpRuns]) => {
            const label = grpLabel ?? 'All';
            const grpPts = grpRuns
              .map(r => ptsByRun.get(r.id))
              .filter((p): p is MetricPoint[] => Boolean(p));
            if (grpPts.length === 0) return;
            const aggPts = computeAggregatedBandPoints(grpPts, effGroupAgg, effGroupShading);
            if (aggPts.length > 0) {
              bandSeries.push({
                label:
                  keys.length > 1
                    ? `${label} · ${prettyMetricTitle(mk)} (n=${grpPts.length})`
                    : `${label} (n=${grpPts.length})`,
                color:
                  effColorByMetric && keys.length > 1
                    ? metricSeriesPalette[mIdx % metricSeriesPalette.length]
                    : (groupColorMap.get(label) ?? runColor(`group:${label}`, undefined, theme)),
                points: aggPts,
              });
            }
          });
        } else {
          const aggPts = computeAggregatedBandPoints(
            processed.map(p => p.points),
            effGroupAgg,
            effGroupShading,
          );
          if (aggPts.length > 0) {
            bandSeries.push({
              label: `${prettyMetricTitle(mk)} (${effGroupAgg}, n=${processed.length})`,
              color: metricSeriesPalette[mIdx % metricSeriesPalette.length],
              points: aggPts,
            });
          }
        }
      } else {
        for (const item of processed) {
          const color =
            effColorByMetric && keys.length > 1
              ? metricSeriesPalette[mIdx % metricSeriesPalette.length]
              : (runColorMap.get(item.runId) ?? runColor(item.runId, undefined, theme));
          chartSeries.push({
            runId: `${item.runId}:${mk}`,
            baseRunId: item.runId,
            label:
              keys.length > 1
                ? `${runLabelMap.get(item.runId) ?? item.runId} · ${prettyMetricTitle(mk)}`
                : (runLabelMap.get(item.runId) ?? item.runId),
            color,
            points: item.points,
            dashed: !effColorByMetric && keys.length > 1 && mIdx > 0,
            lineDash: !effColorByMetric && keys.length > 1
              ? MULTI_METRIC_DASHES[mIdx % MULTI_METRIC_DASHES.length]
              : 'solid',
          });
          origCounts.push({ points: item.points, original_count: item.originalCount });
        }
      }
    });
  }

  const isBar =
    effChartType === 'bar'
    || (effChartType === 'auto' && shouldAutoBarChart(origCounts, bandSeries));

  const barItems: ScalarBarItem[] = [];
  if (isBar) {
    if (bandSeries.length > 0) {
      for (const b of bandSeries) {
        const last = b.points[b.points.length - 1];
        if (last && Number.isFinite(last.mean)) {
          barItems.push({ id: b.label, label: b.label, value: last.mean, std: last.std, color: b.color });
        }
      }
    } else {
      for (const s of chartSeries) {
        let lastVal: number | null = null;
        for (let i = s.points.length - 1; i >= 0; i--) {
          const y = s.points[i].y;
          if (y !== null && Number.isFinite(y)) {
            lastVal = y;
            break;
          }
        }
        if (lastVal !== null) {
          barItems.push({
            id: s.runId,
            label: s.label,
            value: lastVal,
            color: s.color,
            runId: s.baseRunId,
          });
        }
      }
    }
    barItems.sort((a, b) => b.value - a.value);
  }


  return { chartSeries, bandSeries, hasNaN, isBar, barItems };
}
