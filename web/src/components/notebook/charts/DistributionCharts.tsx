import { memo, useMemo } from 'react';
import * as echarts from 'echarts';
import type { Run } from '../../../lib/api';
import { formatCompactNumber, runColor, shortRunLabel } from '../../../lib/colors';
import {
  computeBoxPlotStats,
  computeHistogramBins,
  computePieSlices,
  resolveRunCategory,
  resolveRunField,
} from '../../../lib/panelBank';
import { useI18n } from '../../../lib/i18n';
import {
  EmptyChartMessage,
  cssVar,
  useNotebookEChart,
  type PanelChartHandle,
} from './chartShared';

export const ParallelCoordsChart = memo(function ParallelCoordsChart({
  runs,
  dimensions,
  colorPath,
  height = 240,
  theme = 'light',
  handleRef,
}: {
  runs: Run[];
  dimensions: string[];
  colorPath: string;
  height?: number;
  theme?: 'light' | 'dark';
  handleRef?: React.MutableRefObject<PanelChartHandle | null>;
}) {
  const option = useMemo<echarts.EChartsOption>(() => {
    void theme;
    const inkMuted = cssVar('--ink-muted', '#8f8c84');
    const inkPrimary = cssVar('--ink-primary', '#1c1b19');
    const borderDefault = cssVar('--border-default', 'rgba(28,27,25,0.2)');

    const activeDims = [...new Set([...dimensions, ...(colorPath ? [colorPath] : [])])];
    const colorIdx = colorPath ? activeDims.indexOf(colorPath) : activeDims.length - 1;

    const parallelAxis = activeDims.map((dim, idx) => {
      const vals = runs.map(r => resolveRunField(r, dim)).filter(v => v !== undefined && v !== null);
      const allNumeric = vals.length > 0 && vals.every(v => typeof v === 'number' && Number.isFinite(v));
      const shortName = dim.replace(/^(config|summary)\./, '').split('/').pop() ?? dim;
      if (allNumeric) {
        return {
          dim: idx,
          name: shortName,
          nameTextStyle: { color: inkPrimary, fontSize: 11 },
          axisLine: { lineStyle: { color: borderDefault } },
          axisLabel: { color: inkMuted, fontSize: 10 },
        };
      }
      const cats = [...new Set(vals.map(String))];
      return {
        dim: idx,
        name: shortName,
        type: 'category' as const,
        data: cats,
        nameTextStyle: { color: inkPrimary, fontSize: 11 },
        axisLine: { lineStyle: { color: borderDefault } },
        axisLabel: { color: inkMuted, fontSize: 10 },
      };
    });

    const rows: (number | string | null)[][] = [];
    const colorValues: number[] = [];
    for (const run of runs) {
      const row = activeDims.map(dim => {
        const v = resolveRunField(run, dim);
        if (typeof v === 'number' && Number.isFinite(v)) return v;
        if (v === undefined || v === null) return null;
        return String(v);
      });
      if (row.every(v => v === null)) continue;
      rows.push(row);
      const cv = row[colorIdx];
      if (typeof cv === 'number' && Number.isFinite(cv)) colorValues.push(cv);
    }

    const minC = colorValues.length ? Math.min(...colorValues) : 0;
    const maxC = colorValues.length ? Math.max(...colorValues) : 1;

    return {
      animation: false,
      parallel: { left: 36, right: 64, top: 34, bottom: 20 },
      parallelAxis,
      ...(colorValues.length >= 2 && minC < maxC
        ? {
            visualMap: {
              show: true,
              min: minC,
              max: maxC,
              dimension: colorIdx,
              right: 6,
              top: 30,
              bottom: 20,
              itemWidth: 10,
              textStyle: { color: inkMuted, fontSize: 10 },
              inRange: { color: ['#64748b', '#2563eb', '#0d9488', '#d97706'] },
            },
          }
        : {}),
      series: [
        {
          type: 'parallel',
          lineStyle: { width: 2, opacity: 0.78 },
          data: rows,
        },
      ],
    };
  }, [runs, dimensions, colorPath, theme]);

  return useNotebookEChart(option, height, undefined, handleRef);
});

/** Pie / Donut Chart: Breakdown by Run Category/Status/Config OR Metric Share across Runs */
export const PiePanelChart = memo(function PiePanelChart({
  runs,
  colorMap,
  mode,
  groupBy = 'status',
  valuePath = '',
  donut = true,
  height = 210,
  theme = 'light',
  handleRef,
  onInspectRun,
}: {
  runs: Run[];
  colorMap: Map<string, string>;
  mode: 'count' | 'metric';
  groupBy?: string;
  valuePath?: string;
  donut?: boolean;
  height?: number;
  theme?: 'light' | 'dark';
  handleRef?: React.MutableRefObject<PanelChartHandle | null>;
  onInspectRun?: (runId: string) => void;
}) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';

  const slices = useMemo(
    () =>
      computePieSlices(runs, {
        mode,
        groupBy,
        valuePath,
        labelForRun: run => shortRunLabel(run.name, run.id),
      }),
    [runs, mode, groupBy, valuePath],
  );

  const option = useMemo<echarts.EChartsOption>(() => {
    void theme;
    const inkMuted = cssVar('--ink-muted', '#8f8c84');
    const inkPrimary = cssVar('--ink-primary', '#1c1b19');
    const bgSurface = cssVar('--bg-surface', '#ffffff');
    const borderDefault = cssVar('--border-default', 'rgba(28,27,25,0.13)');

    return {
      animation: false,
      tooltip: {
        trigger: 'item',
        confine: true,
        backgroundColor: bgSurface,
        borderColor: borderDefault,
        borderWidth: 1,
        textStyle: { color: inkPrimary, fontSize: 12 },
        formatter: (params: unknown) => {
          const p = params as { name?: string; value?: number; percent?: number };
          return `<b>${echarts.format.encodeHTML(p.name ?? '')}</b><br/>${formatCompactNumber(p.value, 4)} (${p.percent ?? 0}%)`;
        },
      },
      legend: {
        type: 'scroll',
        orient: 'vertical',
        right: 6,
        top: 'middle',
        itemWidth: 10,
        itemHeight: 10,
        textStyle: { color: inkMuted, fontSize: 10 },
      },
      series: [
        {
          type: 'pie',
          radius: donut ? ['42%', '74%'] : ['0%', '74%'],
          center: ['36%', '50%'],
          avoidLabelOverlap: true,
          itemStyle: { borderColor: bgSurface, borderWidth: 2, borderRadius: donut ? 4 : 2 },
          label: { show: false },
          emphasis: {
            label: { show: true, fontSize: 11, fontWeight: 'bold', color: inkPrimary },
          },
          data: slices.map((s, idx) => ({
            name: s.name,
            value: s.value,
            runId: s.runId,
            itemStyle: {
              color: s.runId ? (colorMap.get(s.runId) ?? runColor(s.runId, idx)) : runColor(s.name, idx),
            },
          })),
        },
      ],
    };
  }, [slices, colorMap, donut, theme]);

  const chartEl = useNotebookEChart(
    option,
    height,
    params => {
      const rid = (params as { data?: { runId?: string } })?.data?.runId;
      if (rid && onInspectRun) onInspectRun(rid);
    },
    handleRef,
  );

  if (slices.length === 0) {
    return <EmptyChartMessage text={zh ? '暂无可绘制的正数占比数据' : 'No positive values available for pie chart'} height={height} />;
  }

  return chartEl;
});

/** Histogram Distribution Chart across Runs with Mean / Median Reference Markers */
export const HistogramPanelChart = memo(function HistogramPanelChart({
  runs,
  valuePath,
  bins,
  height = 210,
  theme = 'light',
  handleRef,
}: {
  runs: Run[];
  valuePath: string;
  bins?: number;
  height?: number;
  theme?: 'light' | 'dark';
  handleRef?: React.MutableRefObject<PanelChartHandle | null>;
}) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';

  const hist = useMemo(() => {
    const vals: number[] = [];
    for (const run of runs) {
      const v = resolveRunField(run, valuePath);
      if (typeof v === 'number' && Number.isFinite(v)) vals.push(v);
    }
    return computeHistogramBins(vals, bins);
  }, [runs, valuePath, bins]);

  const option = useMemo<echarts.EChartsOption>(() => {
    void theme;
    if (!hist) return {};
    const inkMuted = cssVar('--ink-muted', '#8f8c84');
    const inkPrimary = cssVar('--ink-primary', '#1c1b19');
    const bgSurface = cssVar('--bg-surface', '#ffffff');
    const borderDefault = cssVar('--border-default', 'rgba(28,27,25,0.13)');
    const gridColor = cssVar('--chart-grid', 'rgba(28,27,25,0.06)');
    const accent = cssVar('--accent', '#2563eb');

    return {
      animation: false,
      title: {
        text: `${zh ? '均值' : 'mean'} ${formatCompactNumber(hist.mean, 3)} · ${zh ? '中位' : 'med'} ${formatCompactNumber(hist.median, 3)} (n=${hist.count})`,
        right: 12,
        top: 2,
        textStyle: { color: inkMuted, fontSize: 10, fontWeight: 'normal' },
      },
      grid: { left: 42, right: 14, top: 24, bottom: 32 },
      xAxis: {
        type: 'category',
        data: hist.bins.map(b => `${formatCompactNumber(b.x0, 2)}–${formatCompactNumber(b.x1, 2)}`),
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: inkMuted, fontSize: 9, rotate: hist.bins.length > 6 ? 24 : 0 },
      },
      yAxis: {
        type: 'value',
        minInterval: 1,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: gridColor } },
        axisLabel: { color: inkMuted, fontSize: 10 },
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
          const first = list[0] as { dataIndex?: number } | undefined;
          const idx = first?.dataIndex;
          if (idx === undefined || !hist.bins[idx]) return '';
          const b = hist.bins[idx];
          return `<b>[${formatCompactNumber(b.x0, 4)}, ${formatCompactNumber(b.x1, 4)}]</b><br/>${zh ? '数量' : 'Count'}: <b>${b.count}</b>`;
        },
      },
      series: [
        {
          type: 'bar',
          barCategoryGap: '12%',
          itemStyle: { color: accent, opacity: 0.85, borderRadius: [3, 3, 0, 0] },
          data: hist.bins.map(b => b.count),
        },
      ],
    };
  }, [hist, theme, zh]);

  const chartEl = useNotebookEChart(option, height, undefined, handleRef);

  if (!hist) {
    return <EmptyChartMessage text={zh ? '暂无可用数值分布' : 'No numeric values for histogram'} height={height} />;
  }

  return chartEl;
});

/** Box Plot: Min / Q1 / Median / Q3 / Max + Outliers (Overall or Grouped by Config/Status/Group) */
export const BoxPlotPanelChart = memo(function BoxPlotPanelChart({
  runs,
  valuePath,
  groupBy = '',
  height = 210,
  theme = 'light',
  handleRef,
}: {
  runs: Run[];
  valuePath: string;
  groupBy?: string;
  height?: number;
  theme?: 'light' | 'dark';
  handleRef?: React.MutableRefObject<PanelChartHandle | null>;
}) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';

  const groups = useMemo(() => {
    const buckets = new Map<string, number[]>();
    for (const run of runs) {
      const v = resolveRunField(run, valuePath);
      if (typeof v !== 'number' || !Number.isFinite(v)) continue;
      const cat = groupBy ? resolveRunCategory(run, groupBy) : (zh ? '全部实验' : 'All runs');
      const list = buckets.get(cat) ?? [];
      list.push(v);
      buckets.set(cat, list);
    }
    return [...buckets.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([label, vals]) => computeBoxPlotStats(label, vals))
      .filter((g): g is NonNullable<typeof g> => g !== null);
  }, [runs, valuePath, groupBy, zh]);

  const option = useMemo<echarts.EChartsOption>(() => {
    void theme;
    const inkMuted = cssVar('--ink-muted', '#8f8c84');
    const inkPrimary = cssVar('--ink-primary', '#1c1b19');
    const bgSurface = cssVar('--bg-surface', '#ffffff');
    const borderDefault = cssVar('--border-default', 'rgba(28,27,25,0.13)');
    const gridColor = cssVar('--chart-grid', 'rgba(28,27,25,0.06)');
    const accent = cssVar('--accent', '#2563eb');

    const outlierPoints: [number, number][] = [];
    groups.forEach((g, idx) => {
      for (const o of g.outliers) outlierPoints.push([idx, o]);
    });

    return {
      animation: false,
      grid: { left: 52, right: 16, top: 14, bottom: 36 },
      xAxis: {
        type: 'category',
        data: groups.map(g => `${g.label} (n=${g.count})`),
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: inkMuted, fontSize: 10, rotate: groups.length > 5 ? 20 : 0 },
      },
      yAxis: {
        type: 'value',
        scale: true,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: gridColor } },
        axisLabel: { color: inkMuted, fontSize: 10, formatter: (v: number) => formatCompactNumber(v, 3) },
      },
      tooltip: {
        trigger: 'item',
        confine: true,
        backgroundColor: bgSurface,
        borderColor: borderDefault,
        borderWidth: 1,
        textStyle: { color: inkPrimary, fontSize: 12 },
        formatter: (params: unknown) => {
          const p = params as { seriesType?: string; dataIndex?: number; value?: number[] };
          if (p.seriesType === 'scatter' && Array.isArray(p.value)) {
            return `<b>${zh ? '离群点' : 'Outlier'}</b>: ${formatCompactNumber(p.value[1], 4)}`;
          }
          const g = p.dataIndex !== undefined ? groups[p.dataIndex] : undefined;
          if (!g) return '';
          const [min, q1, med, q3, max] = g.box;
          return [
            `<b>${echarts.format.encodeHTML(g.label)}</b> (n=${g.count})`,
            `${zh ? '最大' : 'Max'}: ${formatCompactNumber(max, 4)}`,
            `Q3: ${formatCompactNumber(q3, 4)}`,
            `${zh ? '中位' : 'Median'}: <b>${formatCompactNumber(med, 4)}</b>`,
            `${zh ? '均值' : 'Mean'}: ${formatCompactNumber(g.mean, 4)}`,
            `Q1: ${formatCompactNumber(q1, 4)}`,
            `${zh ? '最小' : 'Min'}: ${formatCompactNumber(min, 4)}`,
          ].join('<br/>');
        },
      },
      series: [
        {
          type: 'boxplot',
          itemStyle: {
            color: `${accent}26`,
            borderColor: accent,
            borderWidth: 1.6,
          },
          data: groups.map(g => g.box),
        },
        ...(outlierPoints.length > 0
          ? [{
              type: 'scatter' as const,
              symbolSize: 6,
              itemStyle: { color: '#dc2626', opacity: 0.85 },
              data: outlierPoints,
            }]
          : []),
      ],
    };
  }, [groups, theme, zh]);

  const chartEl = useNotebookEChart(option, height, undefined, handleRef);

  if (groups.length === 0) {
    return <EmptyChartMessage text={zh ? '暂无可用于箱线图的数值数据' : 'No numeric values for box plot'} height={height} />;
  }

  return chartEl;
});

/** 2D Heatmap Matrix: X Field × Y Field → Mean(Value Metric) */
