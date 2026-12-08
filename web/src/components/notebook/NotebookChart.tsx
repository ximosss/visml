import { useEffect, useMemo, useRef } from 'react';
import * as echarts from 'echarts';
import type { MetricPoint } from '../../lib/api';
import type { ChartFontSize, ChartStyle, LegendPosition } from '../../lib/extendedTypes';
import { cn } from '../../lib/cn';
import { formatCompactNumber } from '../../lib/colors';
import { computeOutlierYBounds } from '../../lib/panelBank';

export interface NotebookSeries {
  runId: string;
  label: string;
  color: string;
  points: MetricPoint[];
  dimmed?: boolean;
  dashed?: boolean;
}

export interface NotebookBandSeries {
  label: string;
  color: string;
  points: { x: number; mean: number; std: number | null; low?: number; high?: number }[];
}

export interface ChartRangeMark {
  range: [number, number];
  label?: string;
  color?: string;
}

interface NotebookChartProps {
  series: NotebookSeries[];
  bandSeries?: NotebookBandSeries[];
  height?: number;
  theme?: 'light' | 'dark';
  logX?: boolean;
  logY?: boolean;
  ignoreOutliers?: boolean;
  xMin?: number | null;
  xMax?: number | null;
  yMin?: number | null;
  yMax?: number | null;
  chartStyle?: ChartStyle;
  showLegend?: boolean;
  legendPosition?: LegendPosition;
  fontSize?: ChartFontSize;
  enableZoom?: boolean;
  brushRange?: [number, number] | null;
  highlightRange?: [number, number] | null;
  evidenceRanges?: ChartRangeMark[];
  onBrush?: (range: [number, number]) => void;
  onPointClick?: (info: { x: number; runId?: string; label?: string }) => void;
  connectGroup?: string;
  xLabel?: string;
  yLabel?: string;
}

function cssVar(name: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

export function NotebookChart({
  series,
  bandSeries = [],
  height = 176,
  theme = 'light',
  logX = false,
  logY = false,
  ignoreOutliers = false,
  xMin = null,
  xMax = null,
  yMin = null,
  yMax = null,
  chartStyle = 'line',
  showLegend = false,
  legendPosition = 'south',
  fontSize = 'auto',
  enableZoom = false,
  brushRange = null,
  highlightRange = null,
  evidenceRanges = [],
  onBrush,
  onPointClick,
  connectGroup,
  xLabel,
  yLabel,
}: NotebookChartProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const onBrushRef = useRef(onBrush);
  onBrushRef.current = onBrush;
  const onPointClickRef = useRef(onPointClick);
  onPointClickRef.current = onPointClick;
  const seriesRef = useRef(series);
  seriesRef.current = series;

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const chart = echarts.init(el, undefined, { renderer: 'canvas' });
    chartRef.current = chart;
    if (connectGroup) {
      chart.group = connectGroup;
      echarts.connect(connectGroup);
    }
    const observer = new ResizeObserver(() => {
      if (!chart.isDisposed()) chart.resize();
    });
    observer.observe(el);
    const raf = requestAnimationFrame(() => {
      if (!chart.isDisposed()) chart.resize();
    });
    return () => {
      cancelAnimationFrame(raf);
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
  }, [onBrush, series.length, bandSeries.length]);

  // Point/step click support for lightweight jump to Rollouts @ step N
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !onPointClick) return;
    const handleClick = (params: { data?: unknown; seriesName?: string }) => {
      const data = params.data;
      let clickedX: number | null = null;
      if (Array.isArray(data) && typeof data[0] === 'number' && Number.isFinite(data[0])) {
        clickedX = data[0];
      }
      if (clickedX === null) return;
      const matched = seriesRef.current.find(s => s.label === params.seriesName);
      onPointClickRef.current?.({
        x: clickedX,
        runId: matched?.runId,
        label: matched?.label ?? params.seriesName,
      });
    };
    const zr = chart.getZr();
    const handleZrClick = (event: { offsetX: number; offsetY: number; target?: unknown }) => {
      if (event.target) return;
      if (!chart.containPixel('grid', [event.offsetX, event.offsetY])) return;
      const converted = chart.convertFromPixel({ seriesIndex: 0 }, [event.offsetX, event.offsetY]);
      if (!Array.isArray(converted) || !Number.isFinite(converted[0])) return;
      // Snap to nearest actual logged X point across visible series
      const targetX = converted[0];
      let nearestX: number | null = null;
      let bestDist = Infinity;
      let nearestRunId: string | undefined;
      for (const s of seriesRef.current) {
        for (const p of s.points) {
          const dist = Math.abs(p.x - targetX);
          if (dist < bestDist) {
            bestDist = dist;
            nearestX = p.x;
            nearestRunId = s.runId;
          }
        }
      }
      if (nearestX !== null) {
        onPointClickRef.current?.({ x: nearestX, runId: nearestRunId });
      }
    };
    chart.on('click', handleClick);
    zr.on('click', handleZrClick);
    return () => {
      chart.off('click', handleClick);
      zr.off('click', handleZrClick);
    };
  }, [onPointClick, series.length]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || chart.isDisposed()) return;

    const inkMuted = cssVar('--ink-muted', '#8f8c84');
    const inkPrimary = cssVar('--ink-primary', '#1c1b19');
    const bgSurface = cssVar('--bg-surface', '#ffffff');
    const borderDefault = cssVar('--border-default', 'rgba(28,27,25,0.13)');
    const gridColor = cssVar('--chart-grid', 'rgba(28,27,25,0.06)');
    const accent = cssVar('--accent', '#2563eb');

    const markAreas: Array<[{ xAxis: number; name?: string; itemStyle: Record<string, unknown> }, { xAxis: number }]> = [];
    if (brushRange) {
      markAreas.push([
        { xAxis: brushRange[0], itemStyle: { color: accent, opacity: 0.12 } },
        { xAxis: brushRange[1] },
      ]);
    }
    for (const item of evidenceRanges) {
      markAreas.push([
        {
          xAxis: item.range[0],
          ...(item.label ? { name: item.label } : {}),
          itemStyle: { color: item.color ?? '#0f766e', opacity: 0.1 },
        },
        { xAxis: item.range[1] },
      ]);
    }
    if (highlightRange) {
      markAreas.push([
        { xAxis: highlightRange[0], itemStyle: { color: '#d97706', opacity: 0.22 } },
        { xAxis: highlightRange[1] },
      ]);
    }

    const echartsSeries: echarts.SeriesOption[] = [];
    const allYValues: number[] = [];
    const axisFontPx = fontSize === 'small' ? 10 : fontSize === 'medium' ? 11.5 : fontSize === 'large' ? 13 : 11;

    series.forEach((item, idx) => {
      const validPoints = item.points.filter(
        p =>
          p.y !== null
          && Number.isFinite(p.y)
          && Number.isFinite(p.x)
          && (!logX || p.x > 0)
          && (!logY || p.y > 0),
      );
      for (const p of validPoints) allYValues.push(p.y as number);

      const hasRaw = chartStyle === 'line' && validPoints.some(p => p.raw_y !== undefined && Number.isFinite(p.raw_y));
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
        ...(chartStyle === 'stacked_area' ? { stack: 'stacked-area' } : {}),
        ...(chartStyle === 'area' || chartStyle === 'stacked_area'
          ? { areaStyle: { color: item.color, opacity: item.dimmed ? 0.05 : 0.18 } }
          : {}),
        showSymbol: validPoints.length <= 2,
        symbolSize: 5,
        smooth: false,
        animationDuration: 180,
        itemStyle: { color: item.color },
        lineStyle: {
          width: item.dimmed ? 1.25 : 2,
          color: item.color,
          type: item.dashed ? 'dashed' : 'solid',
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
          ? { markArea: { silent: true, label: { show: false }, data: markAreas } }
          : {}),
      });
    });

    // Optional group replicate mean ± std or [low, high] shaded band series
    bandSeries.forEach((band, bIdx) => {
      const valid = band.points.filter(
        p => Number.isFinite(p.mean) && Number.isFinite(p.x) && (!logX || p.x > 0) && (!logY || p.mean > 0),
      );
      if (valid.length === 0) return;
      for (const p of valid) allYValues.push(p.mean);
      const hasEnvelope = valid.some(
        p =>
          (p.low !== undefined && p.high !== undefined && Number.isFinite(p.low) && Number.isFinite(p.high) && p.high > p.low)
          || (p.std !== null && Number.isFinite(p.std) && p.std > 0),
      );
      if (hasEnvelope && !logY) {
        const stackKey = `band-${bIdx}`;
        const loOf = (p: NotebookBandSeries['points'][number]) =>
          p.low !== undefined && Number.isFinite(p.low) ? p.low : p.mean - (p.std ?? 0);
        const hiOf = (p: NotebookBandSeries['points'][number]) =>
          p.high !== undefined && Number.isFinite(p.high) ? p.high : p.mean + (p.std ?? 0);
        echartsSeries.push({
          name: `${band.label} (band-base)`,
          type: 'line',
          stack: stackKey,
          showSymbol: false,
          silent: true,
          animation: false,
          lineStyle: { opacity: 0 },
          data: valid.map(p => [p.x, loOf(p)]),
        });
        echartsSeries.push({
          name: `${band.label} (±1 std)`,
          type: 'line',
          stack: stackKey,
          showSymbol: false,
          silent: true,
          animation: false,
          lineStyle: { opacity: 0 },
          areaStyle: { color: band.color, opacity: 0.16 },
          data: valid.map(p => [p.x, Math.max(0, hiOf(p) - loOf(p))]),
        });
        echartsSeries.push({
          name: `${band.label} (+std)`,
          type: 'line',
          showSymbol: false,
          silent: true,
          animation: false,
          lineStyle: { width: 1, type: 'dashed', color: band.color, opacity: 0.4 },
          data: valid.map(p => [p.x, hiOf(p)]),
        });
      }
      echartsSeries.push({
        name: band.label,
        type: 'line',
        ...(chartStyle === 'area' || chartStyle === 'stacked_area'
          ? { areaStyle: { color: band.color, opacity: 0.15 } }
          : {}),
        showSymbol: valid.length <= 2,
        symbolSize: 5,
        itemStyle: { color: band.color },
        lineStyle: { width: 2.3, color: band.color },
        data: valid.map(p => [p.x, p.mean]),
        ...(series.length === 0 && bIdx === 0 && markAreas.length > 0
          ? { markArea: { silent: true, label: { show: false }, data: markAreas } }
          : {}),
      });
    });

    const outlierBounds = ignoreOutliers && yMin === null && yMax === null
      ? computeOutlierYBounds(allYValues, logY)
      : null;

    const resolvedXMin = xMin !== null && Number.isFinite(xMin) && (!logX || xMin > 0) ? xMin : undefined;
    const resolvedXMax = xMax !== null && Number.isFinite(xMax) && (!logX || xMax > 0) ? xMax : undefined;
    const resolvedYMin =
      yMin !== null && Number.isFinite(yMin) && (!logY || yMin > 0)
        ? yMin
        : outlierBounds?.min;
    const resolvedYMax =
      yMax !== null && Number.isFinite(yMax) && (!logY || yMax > 0)
        ? yMax
        : outlierBounds?.max;

    const bottomPad = xLabel ? 36 : 22;
    const leftPad = yLabel ? 64 : 52;

    chart.setOption(
      {
        animation: true,
        grid: {
          left: leftPad,
          right: 14,
          top: 12,
          bottom: bottomPad,
          containLabel: false,
        },
        legend: { show: false },
        ...(enableZoom
          ? {
              dataZoom: [
                {
                  type: 'inside',
                  xAxisIndex: 0,
                  filterMode: 'none',
                  zoomOnMouseWheel: true,
                  moveOnMouseMove: !onBrush,
                  moveOnMouseWheel: false,
                },
              ],
            }
          : {}),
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
            const visible = list.filter(
              p =>
                p.seriesName &&
                !p.seriesName.endsWith('(raw)') &&
                !p.seriesName.endsWith('(band-base)') &&
                !p.seriesName.endsWith('(±1 std)') &&
                !p.seriesName.endsWith('(+std)') &&
                Array.isArray(p.value),
            );
            if (visible.length === 0) return '';
            const step = visible[0].value?.[0];
            const header = `<div style="margin-bottom:4px;color:${inkMuted};font-size:11px;">${xLabel ?? 'x'} ${formatCompactNumber(step, 2)}</div>`;
            const rows = visible
              .map(p => {
                const dot = `<span style="display:inline-block;width:7px;height:7px;border-radius:99px;background:${p.color};margin-right:6px;"></span>`;
                return `<div style="display:flex;justify-content:space-between;gap:14px;line-height:1.6;"><span>${dot}${echarts.format.encodeHTML(p.seriesName ?? '')}</span><span style="font-weight:600;">${formatCompactNumber(p.value?.[1], 4)}</span></div>`;
              })
              .join('');
            return header + rows;
          },
        },
        xAxis: {
          type: logX ? 'log' : 'value',
          scale: true,
          ...(resolvedXMin !== undefined ? { min: resolvedXMin } : {}),
          ...(resolvedXMax !== undefined ? { max: resolvedXMax } : {}),
          ...(xLabel
            ? {
                name: xLabel,
                nameLocation: 'middle',
                nameGap: 20,
                nameTextStyle: {
                  color: inkMuted,
                  fontSize: axisFontPx,
                  fontWeight: 500,
                },
              }
            : {}),
          axisLine: { show: false },
          axisTick: { show: false },
          splitLine: { show: false },
          axisLabel: {
            color: inkMuted,
            fontSize: axisFontPx,
            fontFamily: '"SF Mono", "JetBrains Mono", ui-monospace, monospace',
            formatter: (v: number) => formatCompactNumber(v, 1),
          },
        },
        yAxis: {
          type: logY ? 'log' : 'value',
          scale: true,
          splitNumber: 3,
          ...(resolvedYMin !== undefined ? { min: resolvedYMin } : {}),
          ...(resolvedYMax !== undefined ? { max: resolvedYMax } : {}),
          ...(yLabel
            ? {
                name: yLabel,
                nameLocation: 'middle',
                nameGap: 44,
                nameTextStyle: {
                  color: inkMuted,
                  fontSize: axisFontPx,
                  fontWeight: 500,
                },
              }
            : {}),
          axisLine: { show: false },
          axisTick: { show: false },
          splitLine: { lineStyle: { color: gridColor, width: 1 } },
          axisLabel: {
            color: inkMuted,
            fontSize: axisFontPx,
            fontFamily: '"SF Mono", "JetBrains Mono", ui-monospace, monospace',
            formatter: (v: number) => formatCompactNumber(v, 3),
          },
        },
        series: echartsSeries,
      },
      true,
    );
    chart.resize();
  }, [
    series,
    bandSeries,
    height,
    theme,
    logX,
    logY,
    ignoreOutliers,
    xMin,
    xMax,
    yMin,
    yMax,
    chartStyle,
    showLegend,
    legendPosition,
    fontSize,
    enableZoom,
    brushRange,
    highlightRange,
    evidenceRanges,
    xLabel,
    yLabel,
    onBrush,
  ]);

  const legendItems = useMemo(() => {
    const items: { key: string; label: string; color: string; dimmed?: boolean; dashed?: boolean }[] = [];
    series.forEach(item => {
      items.push({
        key: `s:${item.runId}`,
        label: item.label,
        color: item.color,
        dimmed: item.dimmed,
        dashed: item.dashed,
      });
    });
    bandSeries.forEach((band, idx) => {
      items.push({
        key: `b:${idx}:${band.label}`,
        label: band.label,
        color: band.color,
      });
    });
    return items;
  }, [series, bandSeries]);

  const legendTextClass =
    fontSize === 'small'
      ? 'text-[10px]'
      : fontSize === 'large'
      ? 'text-xs'
      : 'text-[11px]';

  const legendNode =
    showLegend && legendItems.length > 0 ? (
      <div
        className={cn(
          'flex leading-snug text-[var(--ink-secondary)]',
          legendTextClass,
          legendPosition === 'east' || legendPosition === 'west'
            ? 'max-w-[34%] shrink-0 flex-col justify-center gap-1 overflow-y-auto px-1.5'
            : 'flex-wrap items-center justify-center gap-x-3 gap-y-1 px-1',
          legendPosition === 'north' && 'mb-1',
          legendPosition === 'south' && 'mt-1.5',
        )}
        style={legendPosition === 'east' || legendPosition === 'west' ? { maxHeight: height } : undefined}
      >
        {legendItems.map(item => (
          <span
            key={item.key}
            className={cn(
              'inline-flex items-center gap-1.5 break-all transition-opacity',
              item.dimmed && 'opacity-35',
            )}
          >
            <span
              className="h-2 w-2 shrink-0 rounded-full"
              style={{ background: item.color }}
            />
            <span className="truncate">{item.label}</span>
          </span>
        ))}
      </div>
    ) : null;

  const isSideLegend = (legendPosition === 'east' || legendPosition === 'west') && legendNode !== null;

  return (
    <div className={cn('w-full min-w-0 select-none', isSideLegend ? 'flex items-center gap-1' : 'flex flex-col')}>
      {(legendPosition === 'north' || legendPosition === 'west') && legendNode}
      <div
        ref={hostRef}
        className={cn('min-w-0 flex-1', onBrush ? 'cursor-crosshair' : '')}
        style={{ height }}
      />
      {(legendPosition === 'south' || legendPosition === 'east') && legendNode}
    </div>
  );
}
