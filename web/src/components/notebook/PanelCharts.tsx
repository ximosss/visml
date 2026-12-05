import { memo, useEffect, useMemo, useRef } from 'react';
import * as echarts from 'echarts';
import type { Run, RunSystemLogItem } from '../../lib/api';
import { formatCompactNumber, shortRunLabel } from '../../lib/colors';
import { resolveRunField } from '../../lib/panelBank';
import { useI18n } from '../../lib/i18n';

function cssVar(name: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

function useNotebookEChart(
  option: echarts.EChartsOption,
  height: number,
  onClick?: (params: unknown) => void,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const clickRef = useRef(onClick);
  clickRef.current = onClick;

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const chart = echarts.init(el, undefined, { renderer: 'canvas' });
    chartRef.current = chart;
    const ro = new ResizeObserver(() => {
      if (!chart.isDisposed()) chart.resize();
    });
    ro.observe(el);
    chart.on('click', params => clickRef.current?.(params));
    return () => {
      ro.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (chartRef.current && !chartRef.current.isDisposed()) {
      chartRef.current.setOption(option, true);
    }
  }, [option]);

  return <div ref={hostRef} className="w-full select-none" style={{ height }} />;
}

/** W&B Scatter Plot: Cross-run Config/Summary X vs Y */
export const ScatterPanelChart = memo(function ScatterPanelChart({
  runs,
  colorMap,
  xPath,
  yPath,
  logX = false,
  logY = false,
  height = 200,
  theme = 'light',
  onInspectRun,
}: {
  runs: Run[];
  colorMap: Map<string, string>;
  xPath: string;
  yPath: string;
  logX?: boolean;
  logY?: boolean;
  height?: number;
  theme?: 'light' | 'dark';
  onInspectRun?: (runId: string) => void;
}) {
  const option = useMemo<echarts.EChartsOption>(() => {
    void theme;
    const inkMuted = cssVar('--ink-muted', '#8f8c84');
    const inkPrimary = cssVar('--ink-primary', '#1c1b19');
    const bgSurface = cssVar('--bg-surface', '#ffffff');
    const borderDefault = cssVar('--border-default', 'rgba(28,27,25,0.13)');
    const gridColor = cssVar('--chart-grid', 'rgba(28,27,25,0.06)');

    const data = runs
      .map(run => {
        const x = resolveRunField(run, xPath);
        const y = resolveRunField(run, yPath);
        if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return null;
        if ((logX && x <= 0) || (logY && y <= 0)) return null;
        return {
          value: [x, y],
          runId: run.id,
          runName: shortRunLabel(run.name, run.id),
          itemStyle: { color: colorMap.get(run.id) ?? '#2563eb' },
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    return {
      animation: false,
      grid: { left: 52, right: 16, top: 14, bottom: 34 },
      xAxis: {
        type: logX ? 'log' : 'value',
        scale: true,
        splitNumber: 3,
        name: xPath.replace(/^(config|summary)\./, ''),
        nameLocation: 'middle',
        nameGap: 20,
        nameTextStyle: { color: inkMuted, fontSize: 11 },
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: gridColor } },
        axisLabel: { color: inkMuted, fontSize: 10, hideOverlap: true, formatter: (v: number) => formatCompactNumber(v, 2) },
      },
      yAxis: {
        type: logY ? 'log' : 'value',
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
          const d = (params as { data?: { runName?: string; value?: [number, number] } })?.data;
          if (!d?.value) return '';
          return `<b>${echarts.format.encodeHTML(d.runName ?? '')}</b><br/>${echarts.format.encodeHTML(xPath)}: <b>${formatCompactNumber(d.value[0], 4)}</b><br/>${echarts.format.encodeHTML(yPath)}: <b>${formatCompactNumber(d.value[1], 4)}</b>`;
        },
      },
      series: [{ type: 'scatter', symbolSize: 10, data }],
    };
  }, [runs, colorMap, xPath, yPath, logX, logY, theme]);

  return useNotebookEChart(option, height, params => {
    const rid = (params as { data?: { runId?: string } })?.data?.runId;
    if (rid && onInspectRun) onInspectRun(rid);
  });
});

/** W&B Bar Chart: Cross-run Summary Comparison */
export const BarPanelChart = memo(function BarPanelChart({
  runs,
  colorMap,
  yPath,
  height = 200,
  theme = 'light',
  onInspectRun,
}: {
  runs: Run[];
  colorMap: Map<string, string>;
  yPath: string;
  height?: number;
  theme?: 'light' | 'dark';
  onInspectRun?: (runId: string) => void;
}) {
  const option = useMemo<echarts.EChartsOption>(() => {
    void theme;
    const inkMuted = cssVar('--ink-muted', '#8f8c84');
    const inkPrimary = cssVar('--ink-primary', '#1c1b19');
    const bgSurface = cssVar('--bg-surface', '#ffffff');
    const borderDefault = cssVar('--border-default', 'rgba(28,27,25,0.13)');
    const gridColor = cssVar('--chart-grid', 'rgba(28,27,25,0.06)');

    const items = runs
      .map(run => {
        const y = resolveRunField(run, yPath);
        if (typeof y !== 'number' || !Number.isFinite(y)) return null;
        return {
          runId: run.id,
          label: shortRunLabel(run.name, run.id),
          value: y,
          color: colorMap.get(run.id) ?? '#2563eb',
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    return {
      animation: false,
      grid: { left: 50, right: 14, top: 14, bottom: 40 },
      xAxis: {
        type: 'category',
        data: items.map(i => i.label),
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: inkMuted, fontSize: 10, rotate: items.length > 5 ? 24 : 0 },
      },
      yAxis: {
        type: 'value',
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: gridColor } },
        axisLabel: { color: inkMuted, fontSize: 10, formatter: (v: number) => formatCompactNumber(v, 3) },
      },
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        confine: true,
        backgroundColor: bgSurface,
        borderColor: borderDefault,
        borderWidth: 1,
        textStyle: { color: inkPrimary, fontSize: 12 },
      },
      series: [
        {
          type: 'bar',
          barMaxWidth: 36,
          data: items.map(i => ({
            value: i.value,
            runId: i.runId,
            itemStyle: { color: i.color, borderRadius: [4, 4, 0, 0] },
          })),
        },
      ],
    };
  }, [runs, colorMap, yPath, theme]);

  return useNotebookEChart(option, height, params => {
    const rid = (params as { data?: { runId?: string } })?.data?.runId;
    if (rid && onInspectRun) onInspectRun(rid);
  });
});

/** W&B Parallel Coordinates Plot: Multi-Hyperparameter → Target Metric */
export const ParallelCoordsChart = memo(function ParallelCoordsChart({
  runs,
  dimensions,
  colorPath,
  height = 240,
  theme = 'light',
}: {
  runs: Run[];
  dimensions: string[];
  colorPath: string;
  height?: number;
  theme?: 'light' | 'dark';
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

  return useNotebookEChart(option, height);
});

/** Right − Left Metric Delta Line Chart for Run Comparer */
export const DeltaLineChart = memo(function DeltaLineChart({
  points,
  height = 170,
  theme = 'light',
}: {
  points: { x: number; left: number; right: number; delta: number }[];
  height?: number;
  theme?: 'light' | 'dark';
}) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';

  const option = useMemo<echarts.EChartsOption>(() => {
    void theme;
    const inkMuted = cssVar('--ink-muted', '#8f8c84');
    const inkPrimary = cssVar('--ink-primary', '#1c1b19');
    const bgSurface = cssVar('--bg-surface', '#ffffff');
    const borderDefault = cssVar('--border-default', 'rgba(28,27,25,0.13)');
    const gridColor = cssVar('--chart-grid', 'rgba(28,27,25,0.06)');
    const okColor = cssVar('--status-ok', '#0d9488');

    return {
      animation: false,
      grid: { left: 48, right: 14, top: 12, bottom: 24 },
      xAxis: {
        type: 'value',
        scale: true,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { show: false },
        axisLabel: { color: inkMuted, fontSize: 10, formatter: (v: number) => formatCompactNumber(v, 1) },
      },
      yAxis: {
        type: 'value',
        scale: true,
        splitNumber: 3,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: gridColor } },
        axisLabel: { color: inkMuted, fontSize: 10, formatter: (v: number) => formatCompactNumber(v, 3) },
      },
      tooltip: {
        trigger: 'axis',
        confine: true,
        backgroundColor: bgSurface,
        borderColor: borderDefault,
        borderWidth: 1,
        textStyle: { color: inkPrimary, fontSize: 11 },
        formatter: (params: unknown) => {
          const list = (Array.isArray(params) ? params : [params]) as Array<{ dataIndex?: number }>;
          const idx = list[0]?.dataIndex;
          if (idx === undefined || !points[idx]) return '';
          const pt = points[idx];
          const leftLabel = zh ? '左侧' : 'Left';
          const rightLabel = zh ? '右侧' : 'Right';
          const deltaLabel = zh ? '差值（右−左）' : 'Δ (R−L)';
          return `<b>x: ${formatCompactNumber(pt.x, 2)}</b><br/>${leftLabel}: ${formatCompactNumber(pt.left, 5)}<br/>${rightLabel}: ${formatCompactNumber(pt.right, 5)}<br/>${deltaLabel}: <b>${pt.delta >= 0 ? '+' : ''}${formatCompactNumber(pt.delta, 5)}</b>`;
        },
      },
      series: [
        {
          type: 'line',
          showSymbol: points.length <= 2,
          data: points.map(p => [p.x, p.delta]),
          lineStyle: { width: 2, color: okColor },
          itemStyle: { color: okColor },
          areaStyle: { color: okColor, opacity: 0.12 },
          markLine: {
            silent: true,
            symbol: 'none',
            lineStyle: { color: borderDefault, type: 'dashed' },
            data: [{ yAxis: 0 }],
          },
        },
      ],
    };
  }, [points, theme, zh]);

  return useNotebookEChart(option, height);
});

/** Auto-plotted Hardware System Metrics Grid (GPU/VRAM/CPU/RAM/Temp/Power) */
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
