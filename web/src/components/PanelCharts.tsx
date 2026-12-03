import { memo, useEffect, useRef } from 'react';
import * as echarts from '../lib/charts';
import type { GroupAggregatePoint } from '../lib/api';

function palette(theme: 'dark' | 'light' = 'dark') {
  return theme === 'light'
    ? { axis: '#c6ccd6', label: '#666e7a', grid: '#eceff4', bg: '#ffffff', border: '#d2d2d2', text: '#212529' }
    : { axis: '#364054', label: '#8a94a8', grid: '#222836', bg: '#181d27', border: '#364054', text: '#e6eaf2' };
}

function useEChart(option: Record<string, unknown>, height: number, onClick?: (params: unknown) => void) {
  const el = useRef<HTMLDivElement>(null);
  const inst = useRef<echarts.ECharts | null>(null);
  const clickRef = useRef(onClick);
  clickRef.current = onClick;

  useEffect(() => {
    const node = el.current!;
    const c = echarts.init(node, undefined, { renderer: 'canvas' });
    inst.current = c;
    const ro = new ResizeObserver(() => {
      if (!c.isDisposed()) c.resize();
    });
    ro.observe(node);
    c.on('click', params => clickRef.current?.(params));
    return () => {
      ro.disconnect();
      c.dispose();
      inst.current = null;
    };
  }, []);

  useEffect(() => {
    if (inst.current && !inst.current.isDisposed()) {
      inst.current.setOption(option as echarts.EChartsOption, { notMerge: true });
    }
  }, [option]);

  return <div ref={el} style={{ height, width: '100%' }} />;
}

/** Group Replicate Mean ± Std Band Chart (using exact backend GroupAggregatePoints). */
export const BandChart = memo(function BandChart({
  points,
  color = '#2e78c7',
  height = 240,
  theme = 'dark',
  label = 'mean',
}: {
  points: GroupAggregatePoint[];
  color?: string;
  height?: number;
  theme?: 'dark' | 'light';
  label?: string;
}) {
  const pal = palette(theme);
  const valid = points.filter(p => typeof p.mean === 'number' && Number.isFinite(p.mean));
  const meanPts = valid.map(p => [p.x, p.mean as number]);
  const upperPts = valid.map(p => [p.x, (p.mean as number) + (p.std ?? 0)]);
  const lowerPts = valid.map(p => [p.x, (p.mean as number) - (p.std ?? 0)]);
  const bandPts = valid.map(p => [p.x, (p.std ?? 0) * 2]);

  const option = {
    animation: false,
    grid: { left: 52, right: 16, top: 14, bottom: 26 },
    xAxis: { type: 'value', min: 'dataMin', max: 'dataMax', axisLine: { lineStyle: { color: pal.axis } }, axisLabel: { color: pal.label, fontSize: 10 }, splitLine: { show: false } },
    yAxis: { type: 'value', scale: true, axisLabel: { color: pal.label, fontSize: 10 }, splitLine: { lineStyle: { color: pal.grid } } },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: pal.bg,
      borderColor: pal.border,
      textStyle: { color: pal.text, fontSize: 11 },
      formatter: (items: { dataIndex?: number }[]) => {
        const idx = items[0]?.dataIndex;
        if (idx === undefined || !valid[idx]) return '';
        const pt = valid[idx];
        return `<b>x: ${pt.x}</b> (n=${pt.n})<br/>mean: <b>${pt.mean?.toPrecision(5)}</b>${pt.std != null ? ` ± ${pt.std.toPrecision(4)}` : ''}<br/>min / max: ${pt.min?.toPrecision(4)} / ${pt.max?.toPrecision(4)}`;
      },
    },
    series: [
      { name: 'lower', type: 'line', data: lowerPts, lineStyle: { opacity: 0 }, stack: 'spread', symbol: 'none', silent: true },
      { name: '±1 std', type: 'line', data: bandPts, lineStyle: { opacity: 0 }, areaStyle: { color, opacity: 0.2 }, stack: 'spread', symbol: 'none', silent: true },
      { name: 'upper', type: 'line', data: upperPts, lineStyle: { width: 1, type: 'dashed', color, opacity: 0.45 }, symbol: 'none', silent: true },
      { name: label, type: 'line', data: meanPts, lineStyle: { width: 2.2, color }, itemStyle: { color }, showSymbol: meanPts.length === 1, z: 3 },
    ],
  };
  return useEChart(option, height);
});

/** Summary/Config Scatter Plot across runs. */
export interface ScatterPoint {
  runId: string;
  runName: string;
  x: number;
  y: number;
  color: string;
}

export const ScatterChart = memo(function ScatterChart({
  points,
  xLabel,
  yLabel,
  logX = false,
  logY = false,
  height = 240,
  theme = 'dark',
  onRunClick,
}: {
  points: ScatterPoint[];
  xLabel: string;
  yLabel: string;
  logX?: boolean;
  logY?: boolean;
  height?: number;
  theme?: 'dark' | 'light';
  onRunClick?: (runId: string) => void;
}) {
  const pal = palette(theme);
  const filtered = points.filter(p => (!logX || p.x > 0) && (!logY || p.y > 0));
  const option = {
    animation: false,
    grid: { left: 56, right: 18, top: 16, bottom: 36 },
    xAxis: {
      type: logX ? 'log' : 'value',
      scale: true,
      name: xLabel,
      nameLocation: 'middle',
      nameGap: 22,
      nameTextStyle: { color: pal.label, fontSize: 10 },
      axisLine: { lineStyle: { color: pal.axis } },
      axisLabel: { color: pal.label, fontSize: 10 },
      splitLine: { lineStyle: { color: pal.grid } },
    },
    yAxis: {
      type: logY ? 'log' : 'value',
      scale: true,
      name: yLabel,
      nameTextStyle: { color: pal.label, fontSize: 10 },
      axisLabel: { color: pal.label, fontSize: 10 },
      splitLine: { lineStyle: { color: pal.grid } },
    },
    tooltip: {
      trigger: 'item',
      confine: true,
      backgroundColor: pal.bg,
      borderColor: pal.border,
      textStyle: { color: pal.text, fontSize: 11 },
      formatter: (item: { data?: { runName?: string; runId?: string; value?: [number, number] } }) => {
        const d = item.data;
        if (!d?.value) return '';
        return `<b>${echarts.format.encodeHTML(d.runName || d.runId || '')}</b><br/>${echarts.format.encodeHTML(xLabel)}: <b>${d.value[0]}</b><br/>${echarts.format.encodeHTML(yLabel)}: <b>${d.value[1]}</b>`;
      },
    },
    series: [
      {
        type: 'scatter',
        symbolSize: 10,
        data: filtered.map(p => ({
          value: [p.x, p.y],
          runId: p.runId,
          runName: p.runName,
          itemStyle: { color: p.color },
        })),
      },
    ],
  };

  return useEChart(option, height, params => {
    const rid = (params as { data?: { runId?: string } })?.data?.runId;
    if (rid && onRunClick) onRunClick(rid);
  });
});

/** Summary Bar Comparison Chart across runs. */
export interface BarItem {
  runId: string;
  runName: string;
  value: number;
  color: string;
}

export const BarChart = memo(function BarChart({
  items,
  yLabel,
  height = 240,
  theme = 'dark',
  onRunClick,
}: {
  items: BarItem[];
  yLabel: string;
  height?: number;
  theme?: 'dark' | 'light';
  onRunClick?: (runId: string) => void;
}) {
  const pal = palette(theme);
  const option = {
    animation: false,
    grid: { left: 54, right: 16, top: 14, bottom: 44 },
    xAxis: {
      type: 'category',
      data: items.map(it => it.runName.slice(0, 20)),
      axisLine: { lineStyle: { color: pal.axis } },
      axisLabel: { color: pal.label, fontSize: 10, rotate: items.length > 5 ? 25 : 0 },
    },
    yAxis: {
      type: 'value',
      name: yLabel,
      nameTextStyle: { color: pal.label, fontSize: 10 },
      axisLabel: { color: pal.label, fontSize: 10 },
      splitLine: { lineStyle: { color: pal.grid } },
    },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      confine: true,
      backgroundColor: pal.bg,
      borderColor: pal.border,
      textStyle: { color: pal.text, fontSize: 11 },
    },
    series: [
      {
        type: 'bar',
        barMaxWidth: 38,
        data: items.map(it => ({
          value: it.value,
          runId: it.runId,
          itemStyle: { color: it.color, borderRadius: [3, 3, 0, 0] },
        })),
      },
    ],
  };

  return useEChart(option, height, params => {
    const rid = (params as { data?: { runId?: string } })?.data?.runId;
    if (rid && onRunClick) onRunClick(rid);
  });
});

/** Metric Delta Chart (right - left) for Run Comparer. */
export const DeltaChart = memo(function DeltaChart({
  points,
  height = 200,
  theme = 'dark',
}: {
  points: { x: number; left: number; right: number; delta: number }[];
  height?: number;
  theme?: 'dark' | 'light';
}) {
  const pal = palette(theme);
  const option = {
    animation: false,
    grid: { left: 52, right: 16, top: 12, bottom: 24 },
    xAxis: { type: 'value', min: 'dataMin', max: 'dataMax', axisLine: { lineStyle: { color: pal.axis } }, axisLabel: { color: pal.label, fontSize: 10 }, splitLine: { show: false } },
    yAxis: { type: 'value', scale: true, axisLabel: { color: pal.label, fontSize: 10 }, splitLine: { lineStyle: { color: pal.grid } } },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: pal.bg,
      borderColor: pal.border,
      textStyle: { color: pal.text, fontSize: 11 },
      formatter: (items: { dataIndex?: number }[]) => {
        const idx = items[0]?.dataIndex;
        if (idx === undefined || !points[idx]) return '';
        const pt = points[idx];
        return `<b>x: ${pt.x}</b><br/>Left: ${pt.left.toPrecision(5)}<br/>Right: ${pt.right.toPrecision(5)}<br/>Delta (R − L): <b>${pt.delta >= 0 ? '+' : ''}${pt.delta.toPrecision(5)}</b>`;
      },
    },
    series: [
      {
        name: 'Right − Left',
        type: 'line',
        data: points.map(p => [p.x, p.delta]),
        showSymbol: points.length === 1,
        lineStyle: { width: 2, color: '#00b5a0' },
        itemStyle: { color: '#00b5a0' },
        areaStyle: { color: 'rgba(0, 181, 160, 0.14)' },
        markLine: { silent: true, symbol: 'none', lineStyle: { color: pal.axis, type: 'dashed' }, data: [{ yAxis: 0 }] },
      },
    ],
  };
  return useEChart(option, height);
});
