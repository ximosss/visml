import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';
import type { MetricPoint } from '../../lib/api';
import { formatCompactNumber } from '../../lib/colors';

export interface NotebookSeries {
  runId: string;
  label: string;
  color: string;
  points: MetricPoint[];
  dimmed?: boolean;
}

interface NotebookChartProps {
  series: NotebookSeries[];
  height?: number;
  theme?: 'light' | 'dark';
  logY?: boolean;
  brushRange?: [number, number] | null;
  highlightRange?: [number, number] | null;
  onBrush?: (range: [number, number]) => void;
  connectGroup?: string;
  xLabel?: string;
}

function cssVar(name: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

export function NotebookChart({
  series,
  height = 176,
  theme = 'light',
  logY = false,
  brushRange = null,
  highlightRange = null,
  onBrush,
  connectGroup,
  xLabel,
}: NotebookChartProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const onBrushRef = useRef(onBrush);
  onBrushRef.current = onBrush;

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const chart = echarts.init(el, undefined, { renderer: 'canvas' });
    chartRef.current = chart;
    if (connectGroup) {
      chart.group = connectGroup;
      echarts.connect(connectGroup);
    }
    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(el);
    return () => {
      observer.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, [connectGroup]);

  // Drag-to-brush support on the canvas when onBrush is supplied
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !onBrush) return;
    const zr = chart.getZr();
    let startX: number | null = null;
    const toDataX = (px: number): number | null => {
      const converted = chart.convertFromPixel({ seriesIndex: 0 }, [px, 0]);
      if (!Array.isArray(converted) || !Number.isFinite(converted[0])) return null;
      return converted[0];
    };
    const handleDown = (event: { offsetX: number; offsetY: number }) => {
      if (!chart.containPixel('grid', [event.offsetX, event.offsetY])) return;
      startX = toDataX(event.offsetX);
    };
    const handleUp = (event: { offsetX: number }) => {
      if (startX === null) return;
      const endX = toDataX(event.offsetX);
      const from = startX;
      startX = null;
      if (endX === null || Math.abs(endX - from) < 1e-6) return;
      const lo = Math.min(from, endX);
      const hi = Math.max(from, endX);
      onBrushRef.current?.([Number(lo.toFixed(4)), Number(hi.toFixed(4))]);
    };
    zr.on('mousedown', handleDown);
    zr.on('mouseup', handleUp);
    return () => {
      zr.off('mousedown', handleDown);
      zr.off('mouseup', handleUp);
    };
  }, [onBrush, series.length]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    const inkMuted = cssVar('--ink-muted', '#8f8c84');
    const inkPrimary = cssVar('--ink-primary', '#1c1b19');
    const bgSurface = cssVar('--bg-surface', '#ffffff');
    const borderDefault = cssVar('--border-default', 'rgba(28,27,25,0.13)');
    const gridColor = cssVar('--chart-grid', 'rgba(28,27,25,0.06)');
    const accent = cssVar('--accent', '#2563eb');

    const markAreas: Array<[{ xAxis: number; itemStyle: Record<string, unknown> }, { xAxis: number }]> = [];
    if (brushRange) {
      markAreas.push([
        { xAxis: brushRange[0], itemStyle: { color: accent, opacity: 0.1 } },
        { xAxis: brushRange[1] },
      ]);
    }
    if (highlightRange) {
      markAreas.push([
        { xAxis: highlightRange[0], itemStyle: { color: '#d97706', opacity: 0.18 } },
        { xAxis: highlightRange[1] },
      ]);
    }

    const echartsSeries: echarts.SeriesOption[] = [];
    series.forEach((item, idx) => {
      const validPoints = item.points.filter(
        p => p.y !== null && Number.isFinite(p.y) && (!logY || p.y > 0),
      );
      const hasRaw = validPoints.some(p => p.raw_y !== undefined && Number.isFinite(p.raw_y));
      if (hasRaw) {
        echartsSeries.push({
          name: `${item.label} (raw)`,
          type: 'line',
          showSymbol: false,
          silent: true,
          animation: false,
          lineStyle: {
            width: 1,
            color: item.color,
            opacity: item.dimmed ? 0.04 : 0.2,
          },
          data: validPoints
            .filter(p => p.raw_y !== undefined && (!logY || p.raw_y > 0))
            .map(p => [p.x, p.raw_y as number]),
        });
      }
      echartsSeries.push({
        name: item.label,
        type: 'line',
        showSymbol: validPoints.length <= 2,
        symbolSize: 5,
        smooth: false,
        animationDuration: 220,
        itemStyle: { color: item.color },
        lineStyle: {
          width: item.dimmed ? 1.25 : 2,
          color: item.color,
          opacity: item.dimmed ? 0.22 : 1,
          cap: 'round',
          join: 'round',
        },
        emphasis: {
          focus: 'none',
          lineStyle: { width: 2.5 },
        },
        data: validPoints.map(p => [p.x, p.y as number]),
        ...(idx === 0 && markAreas.length > 0
          ? { markArea: { silent: true, data: markAreas } }
          : {}),
      });
    });

    chart.setOption(
      {
        animation: true,
        grid: {
          left: 44,
          right: 12,
          top: 12,
          bottom: xLabel ? 28 : 22,
          containLabel: false,
        },
        tooltip: {
          trigger: 'axis',
          confine: true,
          backgroundColor: bgSurface,
          borderColor: borderDefault,
          borderWidth: 1,
          padding: [8, 10],
          textStyle: {
            color: inkPrimary,
            fontSize: 12,
            fontFamily: '"SF Mono", "JetBrains Mono", ui-monospace, monospace',
          },
          axisPointer: {
            type: 'line',
            lineStyle: { color: inkMuted, width: 1, type: 'dashed', opacity: 0.6 },
          },
          formatter: (params: unknown) => {
            const list = (Array.isArray(params) ? params : [params]) as Array<{
              seriesName?: string;
              color?: string;
              value?: [number, number];
            }>;
            const visible = list.filter(p => p.seriesName && !p.seriesName.endsWith('(raw)') && Array.isArray(p.value));
            if (visible.length === 0) return '';
            const step = visible[0].value?.[0];
            const header = `<div style="margin-bottom:4px;color:${inkMuted};font-size:11px;">${xLabel ?? 'step'} ${formatCompactNumber(step, 2)}</div>`;
            const rows = visible
              .map(p => {
                const dot = `<span style="display:inline-block;width:7px;height:7px;border-radius:99px;background:${p.color};margin-right:6px;"></span>`;
                return `<div style="display:flex;justify-content:space-between;gap:14px;line-height:1.6;"><span>${dot}${p.seriesName}</span><span style="font-weight:600;">${formatCompactNumber(p.value?.[1], 4)}</span></div>`;
              })
              .join('');
            return header + rows;
          },
        },
        xAxis: {
          type: 'value',
          scale: true,
          axisLine: { show: false },
          axisTick: { show: false },
          splitLine: { show: false },
          axisLabel: {
            color: inkMuted,
            fontSize: 11,
            fontFamily: '"SF Mono", "JetBrains Mono", ui-monospace, monospace',
            formatter: (v: number) => formatCompactNumber(v, 1),
          },
        },
        yAxis: {
          type: logY ? 'log' : 'value',
          scale: true,
          splitNumber: 3,
          axisLine: { show: false },
          axisTick: { show: false },
          splitLine: { lineStyle: { color: gridColor, width: 1 } },
          axisLabel: {
            color: inkMuted,
            fontSize: 11,
            fontFamily: '"SF Mono", "JetBrains Mono", ui-monospace, monospace',
            formatter: (v: number) => formatCompactNumber(v, 3),
          },
        },
        series: echartsSeries,
      },
      true,
    );
  }, [series, theme, logY, brushRange, highlightRange, xLabel]);

  return (
    <div
      ref={hostRef}
      className={onBrush ? 'w-full cursor-crosshair select-none' : 'w-full select-none'}
      style={{ height }}
    />
  );
}
