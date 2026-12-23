import { memo, useMemo } from 'react';
import * as echarts from 'echarts';
import type { Run, RunSystemLogItem } from '../../../lib/api';
import { formatCompactNumber, runColor, shortRunLabel } from '../../../lib/colors';
import {
  computeHeatmapGrid,
  computeParameterImportance,
  formatDisambiguatedPath,
  resolveRunField,
} from '../../../lib/panelBank';
import { useI18n } from '../../../lib/i18n';
import {
  EmptyChartMessage,
  cssVar,
  useNotebookEChart,
  type PanelChartHandle,
} from './chartShared';

export const HeatmapPanelChart = memo(function HeatmapPanelChart({
  runs,
  xPath,
  yPath,
  valuePath,
  height = 230,
  theme = 'light',
  handleRef,
}: {
  runs: Run[];
  xPath: string;
  yPath: string;
  valuePath: string;
  height?: number;
  theme?: 'light' | 'dark';
  handleRef?: React.MutableRefObject<PanelChartHandle | null>;
}) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';

  const grid = useMemo(
    () => computeHeatmapGrid(runs, xPath, yPath, valuePath),
    [runs, xPath, yPath, valuePath],
  );

  const option = useMemo<echarts.EChartsOption>(() => {
    void theme;
    if (!grid) return {};
    const inkMuted = cssVar('--ink-muted', '#8f8c84');
    const inkPrimary = cssVar('--ink-primary', '#1c1b19');
    const bgSurface = cssVar('--bg-surface', '#ffffff');
    const borderDefault = cssVar('--border-default', 'rgba(28,27,25,0.13)');

    const minV = grid.min;
    const maxV = grid.max > grid.min ? grid.max : grid.min + 1;

    return {
      animation: false,
      grid: { left: 10, right: 56, top: 10, bottom: 28, containLabel: true },
      xAxis: {
        type: 'category',
        data: grid.xLabels,
        name: xPath.replace(/^(config|summary)\./, ''),
        nameLocation: 'middle',
        nameGap: 18,
        nameTextStyle: { color: inkMuted, fontSize: 10 },
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: inkMuted, fontSize: 10 },
      },
      yAxis: {
        type: 'category',
        data: grid.yLabels,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: inkMuted, fontSize: 10 },
      },
      visualMap: {
        min: minV,
        max: maxV,
        calculable: false,
        orient: 'vertical',
        right: 4,
        top: 'middle',
        itemWidth: 10,
        itemHeight: Math.max(80, height - 80),
        textStyle: { color: inkMuted, fontSize: 10 },
        inRange: { color: ['#eff6ff', '#93c5fd', '#2563eb', '#1e3a8a'] },
      },
      tooltip: {
        position: 'top',
        confine: true,
        backgroundColor: bgSurface,
        borderColor: borderDefault,
        borderWidth: 1,
        textStyle: { color: inkPrimary, fontSize: 12 },
        formatter: (params: unknown) => {
          const d = (params as { data?: { value?: [number, number, number]; count?: number } })?.data;
          if (!d?.value) return '';
          const [xi, yi, v] = d.value;
          const peers = [xPath, yPath, valuePath];
          const labelOf = (p: string) => formatDisambiguatedPath(p, peers);
          return [
            `${echarts.format.encodeHTML(labelOf(xPath))}: <b>${echarts.format.encodeHTML(grid.xLabels[xi] ?? '')}</b>`,
            `${echarts.format.encodeHTML(labelOf(yPath))}: <b>${echarts.format.encodeHTML(grid.yLabels[yi] ?? '')}</b>`,
            `${echarts.format.encodeHTML(labelOf(valuePath))}: <b>${formatCompactNumber(v, 4)}</b> (n=${d.count ?? 1})`,
          ].join('<br/>');
        },
      },
      series: [
        {
          type: 'heatmap',
          data: grid.cells.map(c => ({ value: [c.xi, c.yi, c.value], count: c.count })),
          label: {
            show: grid.xLabels.length * grid.yLabels.length <= 64,
            fontSize: 10,
            formatter: (params: unknown) => {
              const v = (params as { data?: { value?: [number, number, number] } })?.data?.value?.[2];
              return typeof v === 'number' ? formatCompactNumber(v, 2) : '';
            },
          },
          itemStyle: { borderColor: bgSurface, borderWidth: 1.5, borderRadius: 3 },
        },
      ],
    };
  }, [grid, xPath, yPath, valuePath, height, theme]);

  const chartEl = useNotebookEChart(option, height, undefined, handleRef);

  if (!grid) {
    return <EmptyChartMessage text={zh ? '暂无可构建二维热力图的交叉数据' : 'No overlapping X/Y/Value data for heatmap'} height={height} />;
  }

  return chartEl;
});

/** Radar / Spider Chart: Multi-Metric Profile Comparison across Runs */
export const RadarPanelChart = memo(function RadarPanelChart({
  runs,
  colorMap,
  metricPaths,
  normalize = true,
  height = 230,
  theme = 'light',
  handleRef,
}: {
  runs: Run[];
  colorMap: Map<string, string>;
  metricPaths: string[];
  normalize?: boolean;
  height?: number;
  theme?: 'light' | 'dark';
  handleRef?: React.MutableRefObject<PanelChartHandle | null>;
}) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';

  const radarData = useMemo(() => {
    const validMetrics = metricPaths.filter(Boolean);
    if (validMetrics.length < 3) return null;

    const bounds = validMetrics.map(path => {
      const vals: number[] = [];
      for (const r of runs) {
        const v = resolveRunField(r, path);
        if (typeof v === 'number' && Number.isFinite(v)) vals.push(v);
      }
      const min = vals.length ? Math.min(...vals) : 0;
      const max = vals.length ? Math.max(...vals) : 1;
      return { path, label: path.replace(/^(config|summary)\./, '').split('/').pop() ?? path, min, max, hasData: vals.length > 0 };
    });
    if (bounds.every(b => !b.hasData)) return null;

    const entries = runs
      .slice(0, 12)
      .map((run, idx) => {
        const rawVals = bounds.map(b => {
          const v = resolveRunField(run, b.path);
          return typeof v === 'number' && Number.isFinite(v) ? v : null;
        });
        if (rawVals.every(v => v === null)) return null;
        const plotVals = rawVals.map((v, i) => {
          if (v === null) return 0;
          if (!normalize) return v;
          const { min, max } = bounds[i];
          if (max === min) return 100;
          return Number((((v - min) / (max - min)) * 100).toFixed(2));
        });
        return {
          name: shortRunLabel(run.name, run.id),
          value: plotVals,
          rawVals,
          color: colorMap.get(run.id) ?? runColor(run.id, idx),
        };
      })
      .filter((e): e is NonNullable<typeof e> => e !== null);

    if (entries.length === 0) return null;
    return { bounds, entries };
  }, [runs, colorMap, metricPaths, normalize]);

  const option = useMemo<echarts.EChartsOption>(() => {
    void theme;
    if (!radarData) return {};
    const inkMuted = cssVar('--ink-muted', '#8f8c84');
    const inkPrimary = cssVar('--ink-primary', '#1c1b19');
    const bgSurface = cssVar('--bg-surface', '#ffffff');
    const borderDefault = cssVar('--border-default', 'rgba(28,27,25,0.13)');
    const gridColor = cssVar('--chart-grid', 'rgba(28,27,25,0.08)');

    return {
      animation: false,
      tooltip: {
        trigger: 'item',
        confine: true,
        backgroundColor: bgSurface,
        borderColor: borderDefault,
        borderWidth: 1,
        textStyle: { color: inkPrimary, fontSize: 11 },
        formatter: (params: unknown) => {
          const d = (params as { data?: { name?: string; rawVals?: (number | null)[] } })?.data;
          if (!d?.rawVals) return '';
          const lines = [`<b>${echarts.format.encodeHTML(d.name ?? '')}</b>`];
          radarData.bounds.forEach((b, idx) => {
            const rv = d.rawVals?.[idx];
            lines.push(`${echarts.format.encodeHTML(b.label)}: <b>${rv === null || rv === undefined ? '—' : formatCompactNumber(rv, 4)}</b>`);
          });
          return lines.join('<br/>');
        },
      },
      legend: {
        type: 'scroll',
        bottom: 0,
        itemWidth: 10,
        itemHeight: 8,
        textStyle: { color: inkMuted, fontSize: 10 },
      },
      radar: {
        center: ['50%', '46%'],
        radius: '62%',
        axisName: { color: inkPrimary, fontSize: 10 },
        splitLine: { lineStyle: { color: gridColor } },
        splitArea: { show: false },
        axisLine: { lineStyle: { color: borderDefault } },
        indicator: radarData.bounds.map(b =>
          normalize
            ? { name: b.label, min: 0, max: 100 }
            : { name: b.label, min: Math.min(0, b.min), max: b.max > b.min ? b.max * 1.05 : b.max + 1 },
        ),
      },
      series: [
        {
          type: 'radar',
          data: radarData.entries.map(e => ({
            name: e.name,
            value: e.value,
            rawVals: e.rawVals,
            lineStyle: { color: e.color, width: 1.8 },
            itemStyle: { color: e.color },
            areaStyle: { color: e.color, opacity: 0.1 },
          })),
        },
      ],
    };
  }, [radarData, normalize, theme]);

  const chartEl = useNotebookEChart(option, height, undefined, handleRef);

  if (!radarData) {
    return <EmptyChartMessage text={zh ? '雷达图需要至少 3 个有效数值指标' : 'Radar chart requires at least 3 numeric metrics'} height={height} />;
  }

  return chartEl;
});

/** W&B Parameter Importance Chart: Hyperparameter Correlation & Normalized Impact on Target Metric */
export const ImportancePanelChart = memo(function ImportancePanelChart({
  runs,
  targetPath,
  method = 'pearson',
  height = 220,
  theme = 'light',
  handleRef,
}: {
  runs: Run[];
  targetPath: string;
  method?: 'pearson' | 'spearman';
  height?: number;
  theme?: 'light' | 'dark';
  handleRef?: React.MutableRefObject<PanelChartHandle | null>;
}) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';

  const items = useMemo(
    () => computeParameterImportance(runs, targetPath, method).slice(0, 12),
    [runs, targetPath, method],
  );

  const option = useMemo<echarts.EChartsOption>(() => {
    void theme;
    const inkMuted = cssVar('--ink-muted', '#8f8c84');
    const inkPrimary = cssVar('--ink-primary', '#1c1b19');
    const bgSurface = cssVar('--bg-surface', '#ffffff');
    const borderDefault = cssVar('--border-default', 'rgba(28,27,25,0.13)');
    const gridColor = cssVar('--chart-grid', 'rgba(28,27,25,0.06)');

    const ordered = [...items].reverse();
    const sym = method === 'spearman' ? 'ρ' : 'r';

    return {
      animation: false,
      grid: { left: 8, right: 78, top: 10, bottom: 24, containLabel: true },
      xAxis: {
        type: 'value',
        min: 0,
        max: 1,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: gridColor } },
        axisLabel: { color: inkMuted, fontSize: 10, formatter: (v: number) => `${Math.round(v * 100)}%` },
      },
      yAxis: {
        type: 'category',
        data: ordered.map(i => i.label),
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: inkPrimary, fontSize: 10, width: 120, overflow: 'truncate' },
      },
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        confine: true,
        backgroundColor: bgSurface,
        borderColor: borderDefault,
        borderWidth: 1,
        textStyle: { color: inkPrimary, fontSize: 12 },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [params];
          const d = (list[0] as { data?: { paramName?: string; correlation?: number; importance?: number; n?: number } })?.data;
          if (!d || typeof d.correlation !== 'number') return '';
          const sign = d.correlation >= 0 ? '+' : '';
          return [
            `<b>${echarts.format.encodeHTML(d.paramName ?? '')}</b>`,
            `${zh ? '相对重要性' : 'Importance'}: <b>${((d.importance ?? 0) * 100).toFixed(1)}%</b>`,
            `${zh ? '相关系数' : 'Correlation'} (${sym}): <b>${sign}${d.correlation.toFixed(3)}</b> (n=${d.n ?? 0})`,
          ].join('<br/>');
        },
      },
      series: [
        {
          type: 'bar',
          barMaxWidth: 20,
          data: ordered.map(i => ({
            value: Number(i.importance.toFixed(4)),
            paramName: i.label,
            correlation: i.correlation,
            importance: i.importance,
            n: i.n,
            itemStyle: {
              color: i.correlation >= 0 ? '#0d9488' : '#dc2626',
              opacity: 0.88,
              borderRadius: [0, 4, 4, 0],
            },
          })),
          label: {
            show: true,
            position: 'right',
            color: inkMuted,
            fontSize: 10,
            formatter: (params: unknown) => {
              const d = (params as { data?: { correlation?: number } })?.data;
              if (typeof d?.correlation !== 'number') return '';
              return `${sym}=${d.correlation >= 0 ? '+' : ''}${d.correlation.toFixed(2)}`;
            },
          },
        },
      ],
    };
  }, [items, method, theme, zh]);

  const chartEl = useNotebookEChart(option, height, undefined, handleRef);

  if (items.length === 0) {
    return (
      <EmptyChartMessage
        text={zh ? '需要至少 3 个含不同数值超参的实验才能计算重要性' : 'Requires at least 3 runs with varying numeric hyperparameters'}
        height={height}
      />
    );
  }

  return chartEl;
});

/** Right − Left Metric Delta Line Chart for Run Comparer */

export const SystemMetricsGrid = memo(function SystemMetricsGrid({
  items,
  theme = 'light',
}: {
  items: RunSystemLogItem[];
  theme?: 'light' | 'dark';
}) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';

  const seriesEntries = useMemo(() => {
    const byKey = new Map<string, [number, number][]>();
    items.forEach((entry, idx) => {
      const parsed = entry.timestamp ? Date.parse(entry.timestamp) / 1000 : idx;
      const x = Number.isFinite(parsed) ? parsed : idx;
      for (const [k, v] of Object.entries(entry.data)) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          const list = byKey.get(k);
          if (list) list.push([x, v]);
          else byKey.set(k, [[x, v]]);
        }
      }
    });
    const baseTime = items.length > 0 && items[0].timestamp && Number.isFinite(Date.parse(items[0].timestamp))
      ? Date.parse(items[0].timestamp) / 1000
      : 0;
    return [...byKey.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, pts]) => ({
        key,
        latest: pts[pts.length - 1]?.[1] ?? null,
        points: pts.map(([x, y]) => [baseTime > 0 ? Math.max(0, x - baseTime) : x, y] as [number, number]),
      }));
  }, [items]);

  if (seriesEntries.length === 0) {
    return (
      <p className="py-4 text-xs text-[var(--ink-muted)]">
        {zh ? '暂无数值型系统指标采样。' : 'No numeric system metric samples yet.'}
      </p>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
      {seriesEntries.map(entry => (
        <SystemMiniCard
          key={entry.key}
          title={entry.key}
          latest={entry.latest}
          points={entry.points}
          theme={theme}
        />
      ))}
    </div>
  );
});

function SystemMiniCard({
  title,
  latest,
  points,
  theme,
}: {
  title: string;
  latest: number | null;
  points: [number, number][];
  theme: 'light' | 'dark';
}) {
  const option = useMemo<echarts.EChartsOption>(() => {
    void theme;
    const inkMuted = cssVar('--ink-muted', '#8f8c84');
    const inkPrimary = cssVar('--ink-primary', '#1c1b19');
    const bgSurface = cssVar('--bg-surface', '#ffffff');
    const borderDefault = cssVar('--border-default', 'rgba(28,27,25,0.13)');
    const gridColor = cssVar('--chart-grid', 'rgba(28,27,25,0.06)');
    const color = cssVar('--series-4', '#0d9488');

    return {
      animation: false,
      grid: { left: 42, right: 10, top: 8, bottom: 20 },
      xAxis: {
        type: 'value',
        scale: true,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { show: false },
        axisLabel: { color: inkMuted, fontSize: 10, formatter: (v: number) => `${Math.round(v)}s` },
      },
      yAxis: {
        type: 'value',
        scale: true,
        splitNumber: 2,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: gridColor } },
        axisLabel: { color: inkMuted, fontSize: 10, formatter: (v: number) => formatCompactNumber(v, 2) },
      },
      tooltip: {
        trigger: 'axis',
        confine: true,
        backgroundColor: bgSurface,
        borderColor: borderDefault,
        borderWidth: 1,
        textStyle: { color: inkPrimary, fontSize: 11 },
      },
      series: [
        {
          name: title,
          type: 'line',
          showSymbol: points.length <= 2,
          data: points,
          lineStyle: { width: 1.8, color },
          itemStyle: { color },
          areaStyle: { color, opacity: 0.1 },
        },
      ],
    };
  }, [title, points, theme]);

  return (
    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
      <div className="mb-1 flex items-center justify-between gap-2 text-xs">
        <span className="truncate font-mono-num font-medium text-[var(--ink-primary)]" title={title}>{title}</span>
        <span className="shrink-0 font-mono-num text-[var(--ink-muted)]">{formatCompactNumber(latest, 3)}</span>
      </div>
      {useNotebookEChart(option, 128)}
    </div>
  );
}
