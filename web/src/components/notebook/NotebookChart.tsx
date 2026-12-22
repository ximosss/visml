import { useEffect, useLayoutEffect, useId, useMemo, useRef, useState } from 'react';
import * as echarts from 'echarts';
import { RotateCcw } from 'lucide-react';
import type { ChartFontSize, ChartStyle, LegendPosition, TooltipMode } from '../../lib/extendedTypes';
import type { CrosshairSyncBus, HoverSyncBus } from '../../lib/chartSync';
import { cn } from '../../lib/cn';
import { formatAxisValue, formatCompactNumber, type XAxisFormatMode } from '../../lib/colors';
import { computeOutlierYBounds } from '../../lib/panelBank';
import { useI18n } from '../../lib/i18n';

import type { LineDashKind, NotebookSeries, NotebookBandSeries } from '../../lib/lineChart';
export type { LineDashKind, NotebookSeries, NotebookBandSeries } from '../../lib/lineChart';

export interface ChartRangeMark {
  range: [number, number];
  label?: string;
  color?: string;
}

export interface NotebookChartHandle {
  exportPng: (filename?: string) => void;
  resetZoom: () => void;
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
  maxLegendItems?: number;
  allowLegendExpand?: boolean;
  legendScrollable?: boolean;
  onOverflowLegendClick?: () => void;
  fontSize?: ChartFontSize;
  enableZoom?: boolean;
  enableDragZoom?: boolean;
  brushRange?: [number, number] | null;
  highlightRange?: [number, number] | null;
  evidenceRanges?: ChartRangeMark[];
  onBrush?: (range: [number, number]) => void;
  onPointClick?: (info: { x: number; step?: number; runId?: string; label?: string }) => void;
  connectGroup?: string;
  syncBus?: CrosshairSyncBus | null;
  syncGroup?: string;
  hoverBus?: HoverSyncBus | null;
  hoveredRunId?: string | null;
  onHoverRun?: (runId: string | null) => void;
  onLegendClick?: (runId: string, event: React.MouseEvent) => void;
  tooltipMode?: TooltipMode;
  xAxisFormat?: XAxisFormatMode;
  xLabel?: string;
  yLabel?: string;
  handleRef?: React.MutableRefObject<NotebookChartHandle | null>;
}

interface LocalZoomBounds {
  x?: [number, number];
  y?: [number, number];
}

function cssVar(name: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

const AXIS_FONT_FAMILY = '"SF Mono", "JetBrains Mono", ui-monospace, monospace';
const GRID_RIGHT = 12;
const Y_LABEL_MARGIN = 8;
let measureCtx: CanvasRenderingContext2D | null | undefined;

function measureText(text: string, fontPx: number): number {
  if (measureCtx === undefined) {
    measureCtx = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
  }
  if (!measureCtx) return text.length * fontPx * 0.62;
  measureCtx.font = `${fontPx}px ${AXIS_FONT_FAMILY}`;
  return measureCtx.measureText(text).width;
}

/** Tight left gutter: widest rendered Y tick label + label margin (no fixed 52px dead zone). */
function fitYAxisGutter(chart: echarts.ECharts, fontPx: number): number | null {
  try {
    const model = (chart as unknown as { getModel: () => { getComponent: (t: string, i: number) => unknown } }).getModel();
    const axisModel = model.getComponent('yAxis', 0) as { axis?: { scale?: { getTicks: () => Array<{ value: number }> } } } | undefined;
    const ticks = axisModel?.axis?.scale?.getTicks();
    if (!ticks || ticks.length === 0) return null;
    let widest = 0;
    for (const tick of ticks) {
      widest = Math.max(widest, measureText(formatCompactNumber(tick.value, 3), fontPx));
    }
    return Math.max(22, Math.min(88, Math.ceil(widest) + Y_LABEL_MARGIN + 1));
  } catch {
    return null;
  }
}

function seriesHasFiniteData(item: NotebookSeries): boolean {
  return item.points.some(p => p.y !== null && Number.isFinite(p.y));
}

function extractBaseRunId(item: NotebookSeries): string {
  if (item.baseRunId) return item.baseRunId;
  const colon = item.runId.indexOf(':');
  return colon > 0 ? item.runId.slice(0, colon) : item.runId;
}

/** Adaptive stroke weight & opacity so multi-curve overlays stay crisp and perceptually distinct. */
function curveVisualStyle(seriesCount: number): { width: number; opacity: number; rawOpacity: number } {
  if (seriesCount <= 3) return { width: 1.8, opacity: 0.96, rawOpacity: 0.2 };
  if (seriesCount <= 7) return { width: 1.5, opacity: 0.88, rawOpacity: 0.14 };
  return { width: 1.3, opacity: 0.78, rawOpacity: 0.1 };
}

const NO_BANDS: NotebookBandSeries[] = [];
const NO_MARKS: ChartRangeMark[] = [];

// The parent creates lightweight display descriptors on every render. Preserve
// the committed array when the point arrays and every display field are unchanged.
function useStableSeries<T extends NotebookSeries | NotebookBandSeries>(input: T[]): T[] {
  const previous = useRef(input);
  const prior = previous.current;
  const unchanged = input === prior || (input.length === prior.length && input.every((item, i) => {
    const last = prior[i];
    if (item === last) return true;
    if (item.points !== last.points) return false;
    const keys = Object.keys(item) as (keyof T)[];
    return keys.length === Object.keys(last).length && keys.every(key => Object.is(item[key], last[key]));
  }));
  const stable = unchanged ? prior : input;
  useLayoutEffect(() => { previous.current = stable; }, [stable]);
  return stable;
}

export function NotebookChart({
  series: inputSeries,
  bandSeries: inputBands = NO_BANDS,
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
  maxLegendItems = 4,
  allowLegendExpand = false,
  legendScrollable = false,
  onOverflowLegendClick,
  fontSize = 'auto',
  enableZoom = false,
  enableDragZoom = true,
  brushRange = null,
  highlightRange = null,
  evidenceRanges = NO_MARKS,
  onBrush,
  onPointClick,
  connectGroup,
  syncBus = null,
  syncGroup,
  hoverBus = null,
  hoveredRunId = null,
  onHoverRun,
  onLegendClick,
  tooltipMode = 'all',
  xAxisFormat = 'number',
  xLabel,
  yLabel,
  handleRef,
}: NotebookChartProps) {
  const series = useStableSeries(inputSeries);
  const bandSeries = useStableSeries(inputBands);
  const { t } = useI18n();
  const chartId = useId();
  const hostRef = useRef<HTMLDivElement>(null);
  const syncLineRef = useRef<HTMLDivElement>(null);
  const dragBoxRef = useRef<HTMLDivElement>(null);
  const legendHostRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);

  const onBrushRef = useRef(onBrush);
  onBrushRef.current = onBrush;
  const onPointClickRef = useRef(onPointClick);
  onPointClickRef.current = onPointClick;
  const seriesRef = useRef(series);
  seriesRef.current = series;
  const tooltipModeRef = useRef(tooltipMode);
  tooltipModeRef.current = tooltipMode;
  const chartStyleRef = useRef(chartStyle);
  chartStyleRef.current = chartStyle;
  const hoverIdRef = useRef<string | null>(hoverBus ? hoverBus.getCurrent() : hoveredRunId);
  const mouseYRef = useRef<number | null>(null);
  const didDragRef = useRef(false);
  const seriesMetaRef = useRef<Array<{ id: string; baseRunId: string; isRaw: boolean; baseDimmed: boolean }>>([]);

  const [localZoom, setLocalZoom] = useState<LocalZoomBounds | null>(null);
  const [legendExpanded, setLegendExpanded] = useState(false);
  const gridLeftRef = useRef(yLabel ? 64 : 40);

  // Reset local zoom if explicit external axis bounds or axis mode changes
  useEffect(() => {
    setLocalZoom(null);
  }, [xMin, xMax, yMin, yMax, logX, logY, xAxisFormat]);

  // Helper to apply hover highlight with ZERO React re-renders and ZERO full chart rebuilds
  const applyHoverHighlight = useRef((targetRunId: string | null) => {
    hoverIdRef.current = targetRunId;
    // Update legend chip opacities directly via DOM
    const legendEl = legendHostRef.current;
    if (legendEl) {
      const buttons = legendEl.querySelectorAll<HTMLElement>('[data-run-id]');
      buttons.forEach(btn => {
        const rid = btn.dataset.runId ?? '';
        const baseDim = btn.dataset.baseDimmed === '1';
        const dim = baseDim || (targetRunId !== null && rid !== targetRunId);
        btn.style.opacity = dim ? '0.3' : '';
      });
    }
    const chart = chartRef.current;
    if (!chart || chart.isDisposed() || seriesMetaRef.current.length === 0) return;
    const style = chartStyleRef.current;
    const lineCount = seriesMetaRef.current.filter(m => !m.isRaw).length;
    const vis = curveVisualStyle(lineCount);
    const patch: echarts.SeriesOption[] = seriesMetaRef.current.map(meta => {
      const dimmed = meta.baseDimmed || (targetRunId !== null && targetRunId !== meta.baseRunId);
      const focused = targetRunId !== null && targetRunId === meta.baseRunId;
      if (meta.isRaw) {
        return { id: meta.id, lineStyle: { opacity: dimmed ? 0.03 : focused ? 0.24 : vis.rawOpacity } };
      }
      return {
        id: meta.id,
        z: focused ? 10 : dimmed ? 1 : 3,
        lineStyle: {
          width: dimmed ? 1.0 : focused ? 2.2 : vis.width,
          opacity: dimmed ? 0.14 : focused ? 1 : vis.opacity,
        },
        ...(style === 'area' || style === 'stacked_area'
          ? { areaStyle: { opacity: dimmed ? 0.03 : focused ? 0.2 : 0.12 } }
          : {}),
      };
    });
    chart.setOption({ series: patch }, false, true);
  });

  // Subscribe to HoverSyncBus (zero RunsView re-render!)
  useEffect(() => {
    if (!hoverBus) return;
    applyHoverHighlight.current(hoverBus.getCurrent());
    return hoverBus.subscribe(rid => applyHoverHighlight.current(rid));
  }, [hoverBus]);

  // Fallback for controlled hoveredRunId prop when hoverBus isn't used
  useEffect(() => {
    if (hoverBus) return;
    applyHoverHighlight.current(hoveredRunId);
  }, [hoverBus, hoveredRunId]);

  // Expose imperative handle (PNG export & zoom reset)
  useEffect(() => {
    if (!handleRef) return;
    handleRef.current = {
      exportPng: (filename = 'chart.png') => {
        const chart = chartRef.current;
        if (!chart || chart.isDisposed()) return;
        const bg = cssVar('--bg-surface', '#ffffff');
        const url = chart.getDataURL({ type: 'png', pixelRatio: 2, backgroundColor: bg });
        const link = document.createElement('a');
        link.href = url;
        link.download = filename.endsWith('.png') ? filename : `${filename}.png`;
        link.click();
      },
      resetZoom: () => setLocalZoom(null),
    };
    return () => {
      if (handleRef) handleRef.current = null;
    };
  }, [handleRef]);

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
      if (chart.isDisposed()) return;
      const width = el.clientWidth;
      const height = el.clientHeight;
      if (width === 0 || height === 0) return;
      if (chart.getWidth() === width && chart.getHeight() === height) return;
      chart.resize();
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, [connectGroup]);

  // Synchronized vertical hairline crosshair via pure DOM overlay (zero ECharts setOption, 60fps!)
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    const lineEl = syncLineRef.current;
    const hideLine = () => {
      if (lineEl) lineEl.style.display = 'none';
    };

    const drawSyncedLine = (dataX: number | null) => {
      if (!lineEl || chart.isDisposed()) return;
      if (dataX === null || !Number.isFinite(dataX) || seriesMetaRef.current.length === 0) {
        hideLine();
        return;
      }
      try {
        const px = chart.convertToPixel({ xAxisIndex: 0 }, dataX);
        if (typeof px !== 'number' || !Number.isFinite(px)) {
          hideLine();
          return;
        }
        const w = chart.getWidth();
        const h = chart.getHeight();
        const top = 12;
        const bottom = Math.max(top + 10, h - (xLabel ? 36 : 22));
        const left = gridLeftRef.current;
        const right = w - GRID_RIGHT;
        if (px < left || px > right) {
          hideLine();
          return;
        }
        lineEl.style.display = 'block';
        lineEl.style.transform = `translateX(${Math.round(px)}px)`;
        lineEl.style.top = `${top}px`;
        lineEl.style.height = `${bottom - top}px`;
      } catch {
        hideLine();
      }
    };

    const unsubscribe =
      syncBus && syncGroup
        ? syncBus.subscribe(syncGroup, (sourceId, x) => {
            if (sourceId === chartId) return;
            drawSyncedLine(x);
          })
        : null;

    const zr = chart.getZr();
    let emitRaf = 0;
    let emitValue: number | null = null;
    const scheduleEmit = (val: number | null) => {
      if (!syncBus || !syncGroup) return;
      emitValue = val;
      if (!emitRaf) {
        emitRaf = requestAnimationFrame(() => {
          emitRaf = 0;
          syncBus.emit(syncGroup, chartId, emitValue);
        });
      }
    };

    const handleMove = (event: { offsetX: number; offsetY: number }) => {
      mouseYRef.current = event.offsetY;
      if (!syncBus || !syncGroup) return;
      try {
        if (!chart.containPixel('grid', [event.offsetX, event.offsetY])) {
          scheduleEmit(null);
          return;
        }
        const converted = chart.convertFromPixel({ xAxisIndex: 0, yAxisIndex: 0 }, [event.offsetX, event.offsetY]);
        if (Array.isArray(converted) && Number.isFinite(converted[0])) {
          scheduleEmit(converted[0]);
        }
      } catch {
        scheduleEmit(null);
      }
    };
    const handleOut = () => {
      mouseYRef.current = null;
      scheduleEmit(null);
    };

    zr.on('mousemove', handleMove);
    zr.on('globalout', handleOut);
    return () => {
      unsubscribe?.();
      cancelAnimationFrame(emitRaf);
      hideLine();
      zr.off('mousemove', handleMove);
      zr.off('globalout', handleOut);
    };
  }, [syncBus, syncGroup, chartId, xLabel, yLabel]);

  // Drag-to-brush OR W&B-style drag-to-zoom (pure DOM box, window mouseup cleanup, never gets stuck!)
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || (!onBrush && !enableDragZoom)) return;
    const zr = chart.getZr();
    let startPx: [number, number] | null = null;
    let startData: [number, number] | null = null;
    let lastPx: [number, number] | null = null;

    const hideBox = () => {
      const box = dragBoxRef.current;
      if (box) box.style.display = 'none';
    };

    const clearDrag = () => {
      startPx = null;
      startData = null;
      lastPx = null;
      hideBox();
    };

    const toData = (px: number, py: number): [number, number] | null => {
      try {
        const converted = chart.convertFromPixel({ xAxisIndex: 0, yAxisIndex: 0 }, [px, py]);
        if (!Array.isArray(converted) || !Number.isFinite(converted[0]) || !Number.isFinite(converted[1])) {
          return null;
        }
        return [converted[0], converted[1]];
      } catch {
        return null;
      }
    };

    const handleDown = (event: { offsetX: number; offsetY: number; event?: MouseEvent }) => {
      if (event.event && event.event.button !== 0) return;
      try {
        if (!chart.containPixel('grid', [event.offsetX, event.offsetY])) return;
      } catch {
        return;
      }
      const d = toData(event.offsetX, event.offsetY);
      if (!d) return;
      event.event?.preventDefault();
      startPx = [event.offsetX, event.offsetY];
      lastPx = [event.offsetX, event.offsetY];
      startData = d;
      didDragRef.current = false;
    };

    const handleMove = (event: { offsetX: number; offsetY: number }) => {
      if (!startPx) return;
      lastPx = [event.offsetX, event.offsetY];
      const dx = Math.abs(event.offsetX - startPx[0]);
      const dy = Math.abs(event.offsetY - startPx[1]);
      if (dx < 14 && dy < 14) {
        hideBox();
        return;
      }
      didDragRef.current = true;
      const box = dragBoxRef.current;
      if (!box) return;
      const is2D = !onBrushRef.current && dy >= 22 && dx >= 16;
      const gridTop = 12;
      const gridBottom = Math.max(gridTop + 10, chart.getHeight() - (xLabel ? 36 : 22));
      box.style.display = 'block';
      box.style.left = `${Math.min(startPx[0], event.offsetX)}px`;
      box.style.top = `${is2D ? Math.min(startPx[1], event.offsetY) : gridTop}px`;
      box.style.width = `${Math.max(1, dx)}px`;
      box.style.height = `${is2D ? Math.max(1, dy) : Math.max(1, gridBottom - gridTop)}px`;
    };

    const finishDrag = (endPx: [number, number]) => {
      if (!startPx || !startData) {
        clearDrag();
        return;
      }
      const dx = Math.abs(endPx[0] - startPx[0]);
      const dy = Math.abs(endPx[1] - startPx[1]);
      const fromData = startData;
      clearDrag();

      if (dx < 14) return;
      const endData = toData(endPx[0], endPx[1]);
      if (!endData) return;

      const xLo = Math.min(fromData[0], endData[0]);
      const xHi = Math.max(fromData[0], endData[0]);
      if (Math.abs(xHi - xLo) < 1e-9) return;

      if (onBrushRef.current) {
        onBrushRef.current([Number(xLo.toFixed(4)), Number(xHi.toFixed(4))]);
        return;
      }

      if (enableDragZoom) {
        const is2D = dy >= 22 && dx >= 16;
        if (is2D) {
          const yLo = Math.min(fromData[1], endData[1]);
          const yHi = Math.max(fromData[1], endData[1]);
          if (Math.abs(yHi - yLo) > 1e-9) {
            setLocalZoom({ x: [xLo, xHi], y: [yLo, yHi] });
            return;
          }
        }
        setLocalZoom(prev => ({ ...(prev?.y ? { y: prev.y } : {}), x: [xLo, xHi] }));
      }
    };

    const handleUp = (event: { offsetX: number; offsetY: number }) => {
      finishDrag([event.offsetX, event.offsetY]);
    };

    const handleWindowUp = () => {
      if (!startPx) return;
      if (lastPx) finishDrag(lastPx);
      else clearDrag();
    };

    const handleDblClick = () => {
      if (enableDragZoom) setLocalZoom(null);
    };

    zr.on('mousedown', handleDown);
    zr.on('mousemove', handleMove);
    zr.on('mouseup', handleUp);
    zr.on('dblclick', handleDblClick);
    window.addEventListener('mouseup', handleWindowUp);
    window.addEventListener('blur', clearDrag);
    return () => {
      clearDrag();
      zr.off('mousedown', handleDown);
      zr.off('mousemove', handleMove);
      zr.off('mouseup', handleUp);
      zr.off('dblclick', handleDblClick);
      window.removeEventListener('mouseup', handleWindowUp);
      window.removeEventListener('blur', clearDrag);
    };
  }, [Boolean(onBrush), enableDragZoom, xLabel]);

  // Point/step click support for lightweight jump to Rollouts @ step N
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !onPointClick) return;
    const handleClick = (params: { data?: unknown; seriesName?: string }) => {
      if (didDragRef.current) {
        didDragRef.current = false;
        return;
      }
      const data = params.data;
      let clickedX: number | null = null;
      if (Array.isArray(data) && typeof data[0] === 'number' && Number.isFinite(data[0])) {
        clickedX = data[0];
      }
      if (clickedX === null) return;
      const matched = seriesRef.current.find(s => s.label === params.seriesName);
      let matchedStep: number | undefined;
      if (matched) {
        let bestDist = Infinity;
        for (const p of matched.points) {
          if (!Number.isFinite(p.x)) continue;
          const dist = Math.abs(p.x - clickedX);
          if (dist < bestDist) {
            bestDist = dist;
            matchedStep = p.step;
            if (dist === 0) break;
          }
        }
      }
      onPointClickRef.current?.({
        x: clickedX,
        step: matchedStep,
        runId: matched ? extractBaseRunId(matched) : undefined,
        label: matched?.label ?? params.seriesName,
      });
    };
    const zr = chart.getZr();
    const handleZrClick = (event: { offsetX: number; offsetY: number; target?: unknown }) => {
      if (didDragRef.current) {
        didDragRef.current = false;
        return;
      }
      if (event.target) return;
      try {
        if (!chart.containPixel('grid', [event.offsetX, event.offsetY])) return;
        const converted = chart.convertFromPixel({ xAxisIndex: 0, yAxisIndex: 0 }, [event.offsetX, event.offsetY]);
        if (!Array.isArray(converted) || !Number.isFinite(converted[0])) return;
        const targetX = converted[0];
        let nearestX: number | null = null;
        let nearestStep: number | undefined;
        let bestDist = Infinity;
        let nearestRunId: string | undefined;
        for (const s of seriesRef.current) {
          for (const p of s.points) {
            if (p.y === null || !Number.isFinite(p.x)) continue;
            const dist = Math.abs(p.x - targetX);
            if (dist < bestDist) {
              bestDist = dist;
              nearestX = p.x;
              nearestStep = p.step;
              nearestRunId = extractBaseRunId(s);
            }
          }
        }
        if (nearestX !== null) {
          onPointClickRef.current?.({ x: nearestX, step: nearestStep, runId: nearestRunId });
        }
      } catch {
        // Ignore click when coordinate system isn't initialized yet
      }
    };
    chart.on('click', handleClick);
    zr.on('click', handleZrClick);
    return () => {
      chart.off('click', handleClick);
      zr.off('click', handleZrClick);
    };
  }, [Boolean(onPointClick)]);

  // Main structural chart render (instant, no janky re-animation, does NOT depend on hover!)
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
    const metaList: Array<{ id: string; baseRunId: string; isRaw: boolean; baseDimmed: boolean }> = [];
    const allYValues: number[] = [];
    const allXValues: number[] = [];
    const rawLookup = new Map<string, Map<number, number>>();
    const bandLookup = new Map<string, Map<number, NotebookBandSeries['points'][number]>>();
    const axisFontPx = fontSize === 'small' ? 10 : fontSize === 'medium' ? 11.5 : fontSize === 'large' ? 13 : 11;
    const currentHover = hoverIdRef.current;
    const vis = curveVisualStyle(series.length);

    series.forEach((item, idx) => {
      const baseRunId = extractBaseRunId(item);
      const isDimmed = Boolean(item.dimmed) || (currentHover !== null && currentHover !== baseRunId);
      const isFocused = currentHover !== null && currentHover === baseRunId;

      // Preserve NaN / invalid-for-log positions as [x, null] so lines show genuine gaps
      const plotData: Array<[number, number | null]> = [];
      const rawData: Array<[number, number | null]> = [];
      let finiteCount = 0;
      let hasRaw = false;
      const rawMap = new Map<number, number>();

      for (const p of item.points) {
        if (!Number.isFinite(p.x) || (logX && p.x <= 0)) continue;
        allXValues.push(p.x);
        const yOk = p.y !== null && Number.isFinite(p.y) && (!logY || p.y > 0);
        if (yOk) {
          finiteCount++;
          allYValues.push(p.y as number);
          plotData.push([p.x, p.y as number]);
        } else {
          plotData.push([p.x, null]);
        }
        if (chartStyle === 'line' && p.raw_y !== undefined && Number.isFinite(p.raw_y)) {
          hasRaw = true;
          rawMap.set(p.x, p.raw_y);
          rawData.push([p.x, !logY || p.raw_y > 0 ? p.raw_y : null]);
        } else if (chartStyle === 'line') {
          rawData.push([p.x, null]);
        }
      }
      if (hasRaw) rawLookup.set(item.label, rawMap);

      if (hasRaw) {
        const rawId = `raw:${idx}:${item.runId}`;
        metaList.push({ id: rawId, baseRunId, isRaw: true, baseDimmed: Boolean(item.dimmed) });
        echartsSeries.push({
          id: rawId,
          name: `${item.label} (raw)`,
          type: 'line',
          showSymbol: false,
          connectNulls: false,
          silent: true,
          animation: false,
          lineStyle: {
            width: 0.9,
            color: item.color,
            opacity: isDimmed ? 0.03 : isFocused ? 0.24 : vis.rawOpacity,
          },
          data: rawData,
        });
      }

      const lineId = `line:${idx}:${item.runId}`;
      const dashKind: LineDashKind = item.lineDash ?? (item.dashed ? 'dashed' : 'solid');
      const echartsLineType: 'solid' | 'dashed' | 'dotted' | number[] =
        dashKind === 'dashed'
          ? [6, 4]
          : dashKind === 'dotted'
          ? [2, 3]
          : dashKind === 'dashdot'
          ? [8, 3, 2, 3]
          : 'solid';
      metaList.push({ id: lineId, baseRunId, isRaw: false, baseDimmed: Boolean(item.dimmed) });
      echartsSeries.push({
        id: lineId,
        name: item.label,
        type: 'line',
        z: isFocused ? 10 : isDimmed ? 1 : 3,
        connectNulls: false,
        ...(chartStyle === 'stacked_area' ? { stack: 'stacked-area' } : {}),
        ...(chartStyle === 'area' || chartStyle === 'stacked_area'
          ? { areaStyle: { color: item.color, opacity: isDimmed ? 0.03 : isFocused ? 0.2 : 0.12 } }
          : {}),
        showSymbol: finiteCount <= 2,
        symbolSize: 4.5,
        smooth: false,
        animation: false,
        itemStyle: { color: item.color },
        lineStyle: {
          width: isDimmed ? 1.0 : isFocused ? 2.2 : vis.width,
          color: item.color,
          type: echartsLineType,
          opacity: isDimmed ? 0.14 : isFocused ? 1 : vis.opacity,
          cap: 'round',
          join: 'round',
        },
        emphasis: {
          focus: 'none',
          lineStyle: { width: 2.2, opacity: 1 },
        },
        data: plotData,
        ...(idx === 0 && markAreas.length > 0
          ? { markArea: { silent: true, label: { show: false }, data: markAreas } }
          : {}),
      });
    });

    // Group / Seed aggregated band series: clipped custom polygon + invisible unstacked bound lines
    bandSeries.forEach((band, bIdx) => {
      const valid = band.points.filter(
        p => Number.isFinite(p.mean) && Number.isFinite(p.x) && (!logX || p.x > 0) && (!logY || p.mean > 0),
      );
      if (valid.length === 0) return;

      const bMap = new Map<number, NotebookBandSeries['points'][number]>();
      for (const p of valid) {
        allXValues.push(p.x);
        allYValues.push(p.mean);
        bMap.set(p.x, p);
      }
      bandLookup.set(band.label, bMap);

      const envelopePts: Array<[number, number, number]> = [];
      for (const p of valid) {
        const rawLo =
          p.low !== undefined && Number.isFinite(p.low)
            ? p.low
            : p.std !== null && Number.isFinite(p.std)
            ? p.mean - p.std
            : p.mean;
        const rawHi =
          p.high !== undefined && Number.isFinite(p.high)
            ? p.high
            : p.std !== null && Number.isFinite(p.std)
            ? p.mean + p.std
            : p.mean;
        if (rawHi <= rawLo) continue;
        const lo = logY ? Math.max(1e-12, rawLo) : rawLo;
        const hi = logY ? Math.max(lo, rawHi) : rawHi;
        if (Number.isFinite(lo) && Number.isFinite(hi)) {
          envelopePts.push([p.x, lo, hi]);
        }
      }

      if (envelopePts.length >= 2) {
        // Silent unstacked bound lines let ECharts auto-scale Y accurately (works with negatives & logY)
        echartsSeries.push({
          id: `band-lo:${bIdx}:${band.label}`,
          name: `${band.label} (band)`,
          type: 'line',
          showSymbol: false,
          silent: true,
          animation: false,
          lineStyle: { opacity: 0 },
          data: envelopePts.map(([x, lo]) => [x, lo]),
        });
        echartsSeries.push({
          id: `band-hi:${bIdx}:${band.label}`,
          name: `${band.label} (band)`,
          type: 'line',
          showSymbol: false,
          silent: true,
          animation: false,
          lineStyle: { opacity: 0 },
          data: envelopePts.map(([x, , hi]) => [x, hi]),
        });
        // Single-item custom polygon with clip:true stays visible under any zoom and never overflows axes
        echartsSeries.push({
          id: `band-poly:${bIdx}:${band.label}`,
          name: `${band.label} (band)`,
          type: 'custom',
          clip: true,
          silent: true,
          animation: false,
          z: 1,
          renderItem: (_params, api) => {
            const upper: number[][] = [];
            const lower: number[][] = [];
            for (const [x, lo, hi] of envelopePts) {
              const pHi = api.coord([x, hi]);
              const pLo = api.coord([x, lo]);
              if (Number.isFinite(pHi[0]) && Number.isFinite(pHi[1]) && Number.isFinite(pLo[0]) && Number.isFinite(pLo[1])) {
                upper.push(pHi);
                lower.push(pLo);
              }
            }
            if (upper.length < 2) return null;
            return {
              type: 'polygon',
              shape: { points: [...upper, ...lower.reverse()] },
              style: { fill: band.color, opacity: 0.13 },
            };
          },
          data: [0],
        });
      }

      echartsSeries.push({
        id: `band-line:${bIdx}:${band.label}`,
        name: band.label,
        type: 'line',
        z: 3,
        animation: false,
        ...(chartStyle === 'area' || chartStyle === 'stacked_area'
          ? { areaStyle: { color: band.color, opacity: 0.15 } }
          : {}),
        showSymbol: valid.length <= 2,
        symbolSize: 5,
        itemStyle: { color: band.color },
        lineStyle: { width: 1.75, color: band.color },
        data: valid.map(p => [p.x, p.mean]),
        ...(series.length === 0 && bIdx === 0 && markAreas.length > 0
          ? { markArea: { silent: true, label: { show: false }, data: markAreas } }
          : {}),
      });
    });

    seriesMetaRef.current = metaList;

    const xSpan =
      allXValues.length >= 2 ? Math.max(...allXValues) - Math.min(...allXValues) : undefined;

    const outlierBounds =
      ignoreOutliers && yMin === null && yMax === null && !localZoom?.y
        ? computeOutlierYBounds(allYValues, logY)
        : null;

    const resolvedXMin =
      localZoom?.x
        ? (!logX || localZoom.x[0] > 0 ? localZoom.x[0] : undefined)
        : xMin !== null && Number.isFinite(xMin) && (!logX || xMin > 0)
        ? xMin
        : undefined;
    const resolvedXMax =
      localZoom?.x
        ? (!logX || localZoom.x[1] > 0 ? localZoom.x[1] : undefined)
        : xMax !== null && Number.isFinite(xMax) && (!logX || xMax > 0)
        ? xMax
        : undefined;
    const resolvedYMin =
      localZoom?.y
        ? (!logY || localZoom.y[0] > 0 ? localZoom.y[0] : undefined)
        : yMin !== null && Number.isFinite(yMin) && (!logY || yMin > 0)
        ? yMin
        : outlierBounds?.min;
    const resolvedYMax =
      localZoom?.y
        ? (!logY || localZoom.y[1] > 0 ? localZoom.y[1] : undefined)
        : yMax !== null && Number.isFinite(yMax) && (!logY || yMax > 0)
        ? yMax
        : outlierBounds?.max;

    const bottomPad = xLabel ? 36 : 22;
    const leftPad = gridLeftRef.current;

    chart.setOption(
      {
        animation: false,
        grid: {
          left: leftPad,
          right: GRID_RIGHT,
          top: 12,
          bottom: bottomPad,
          containLabel: false,
        },
        legend: { show: false },
        ...(enableZoom && !enableDragZoom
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
          appendToBody: true,
          confine: true,
          backgroundColor: bgSurface,
          borderColor: borderDefault,
          borderWidth: 1,
          padding: [8, 10],
          textStyle: {
            color: inkPrimary,
            fontSize: 11.5,
            fontFamily: '"SF Mono", "JetBrains Mono", ui-monospace, monospace',
          },
          axisPointer: {
            type: 'line',
            lineStyle: { color: inkMuted, width: 1, type: 'dashed', opacity: 0.65 },
          },
          formatter: (params: unknown) => {
            const list = (Array.isArray(params) ? params : [params]) as Array<{
              seriesName?: string;
              color?: string;
              value?: [number, number | null];
            }>;
            const visible = list.filter(
              p =>
                p.seriesName
                && !p.seriesName.endsWith('(raw)')
                && !p.seriesName.endsWith('(band)')
                && Array.isArray(p.value)
                && typeof p.value[1] === 'number'
                && Number.isFinite(p.value[1]),
            );
            if (visible.length === 0) return '';

            let selectedRows: typeof visible;
            if (tooltipModeRef.current === 'closest' && visible.length > 1 && mouseYRef.current !== null) {
              const my = mouseYRef.current;
              let best = visible[0];
              let bestDist = Infinity;
              for (const item of visible) {
                try {
                  const py = chart.convertToPixel({ yAxisIndex: 0 }, item.value![1] as number);
                  if (typeof py === 'number' && Number.isFinite(py)) {
                    const dist = Math.abs(py - my);
                    if (dist < bestDist) {
                      bestDist = dist;
                      best = item;
                    }
                  }
                } catch {
                  // ignore
                }
              }
              selectedRows = [best];
            } else {
              selectedRows = [...visible].sort((a, b) => (b.value![1] as number) - (a.value![1] as number));
            }

            const maxRows = 10;
            const hiddenCount = Math.max(0, selectedRows.length - maxRows);
            const shownRows = selectedRows.slice(0, maxRows);
            const xVal = shownRows[0].value?.[0];
            const formattedX = formatAxisValue(xVal, xAxisFormat, 2, xSpan);
            const header = `<div style="margin-bottom:4px;color:${inkMuted};font-size:10.5px;">${echarts.format.encodeHTML(xLabel ?? 'x')} · ${echarts.format.encodeHTML(formattedX)}</div>`;

            const rows = shownRows
              .map(p => {
                const name = p.seriesName ?? '';
                const xv = p.value![0];
                const yv = p.value![1] as number;
                const dot = `<span style="display:inline-block;width:7px;height:7px;border-radius:99px;background:${p.color};margin-right:6px;flex-shrink:0;"></span>`;
                let valueHtml = `<span style="font-weight:600;">${formatCompactNumber(yv, 4)}</span>`;

                const rawVal = rawLookup.get(name)?.get(xv);
                if (rawVal !== undefined && Math.abs(rawVal - yv) > 1e-9) {
                  valueHtml += `<span style="color:${inkMuted};font-size:10px;margin-left:4px;">(${formatCompactNumber(rawVal, 3)})</span>`;
                } else {
                  const bPt = bandLookup.get(name)?.get(xv);
                  if (bPt) {
                    if (bPt.low !== undefined && bPt.high !== undefined && bPt.high > bPt.low) {
                      valueHtml += `<span style="color:${inkMuted};font-size:10px;margin-left:4px;">[${formatCompactNumber(bPt.low, 3)}..${formatCompactNumber(bPt.high, 3)}]</span>`;
                    } else if (bPt.std !== null && bPt.std > 0) {
                      valueHtml += `<span style="color:${inkMuted};font-size:10px;margin-left:4px;">±${formatCompactNumber(bPt.std, 3)}</span>`;
                    }
                  }
                }
                return `<div style="display:flex;align-items:center;justify-content:space-between;gap:14px;line-height:1.55;"><span style="display:inline-flex;align-items:center;max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${dot}${echarts.format.encodeHTML(name)}</span><span style="white-space:nowrap;">${valueHtml}</span></div>`;
              })
              .join('');

            const footer = hiddenCount > 0
              ? `<div style="margin-top:3px;color:${inkMuted};font-size:10px;">${echarts.format.encodeHTML(t('metrics.moreLegend', { n: hiddenCount }))}</div>`
              : '';
            return header + rows + footer;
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
            hideOverlap: true,
            fontFamily: '"SF Mono", "JetBrains Mono", ui-monospace, monospace',
            formatter: (v: number) => formatAxisValue(v, xAxisFormat, 1, xSpan),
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
    // Shrink/grow the left gutter to the real tick-label width so the plot uses the card's full width.
    const labelGutter = fitYAxisGutter(chart, axisFontPx);
    if (labelGutter !== null) {
      const nextLeft = yLabel ? labelGutter + axisFontPx + 10 : labelGutter;
      if (Math.abs(nextLeft - gridLeftRef.current) > 1 || yLabel) {
        gridLeftRef.current = nextLeft;
        chart.setOption({
          grid: { left: nextLeft },
          ...(yLabel ? { yAxis: { nameGap: labelGutter } } : {}),
        });
      }
    }
    // ResizeObserver handles actual container size changes.
  }, [
    connectGroup,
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
    localZoom,
    chartStyle,
    showLegend,
    legendPosition,
    fontSize,
    enableZoom,
    enableDragZoom,
    brushRange,
    highlightRange,
    evidenceRanges,
    xAxisFormat,
    xLabel,
    yLabel,
    Boolean(onBrush),
  ]);

  const legendItems = useMemo(() => {
    const items: {
      key: string;
      baseRunId?: string;
      label: string;
      color: string;
      dimmed?: boolean;
      lineDash?: LineDashKind;
    }[] = [];
    series.forEach(item => {
      // Runs that never logged this metric draw nothing; listing them only adds legend noise.
      if (!seriesHasFiniteData(item)) return;
      items.push({
        key: `s:${item.runId}`,
        baseRunId: extractBaseRunId(item),
        label: item.label,
        color: item.color,
        dimmed: item.dimmed,
        lineDash: item.lineDash ?? (item.dashed ? 'dashed' : 'solid'),
      });
    });
    bandSeries.forEach((band, idx) => {
      if (!band.points.some(p => Number.isFinite(p.x) && Number.isFinite(p.mean))) return;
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

  const isSideLegendPos = legendPosition === 'east' || legendPosition === 'west';
  // In the grid layout the "+N more" chip takes one cell, so the block keeps a tidy N-cell footprint.
  const visibleLegendItems =
    (allowLegendExpand && legendExpanded) || maxLegendItems <= 0 || legendItems.length <= maxLegendItems
      ? legendItems
      : legendItems.slice(0, Math.max(1, isSideLegendPos ? maxLegendItems : maxLegendItems - 1));
  const overflowLegendCount = legendItems.length - visibleLegendItems.length;

  const emitHover = (rid: string | null) => {
    if (hoverBus) hoverBus.emit(rid);
    else onHoverRun?.(rid);
  };

  const legendNode =
    showLegend && legendItems.length > 0 ? (
      <div
        ref={legendHostRef}
        className={cn(
          'leading-snug text-[var(--ink-secondary)]',
          legendTextClass,
          isSideLegendPos
            ? 'flex max-w-[34%] shrink-0 flex-col justify-center gap-1 overflow-y-auto px-1.5'
            : 'grid items-center gap-x-3 gap-y-1',
          legendScrollable && !isSideLegendPos && 'max-h-20 overflow-y-auto py-0.5',
          legendPosition === 'north' && 'mb-1.5',
          legendPosition === 'south' && 'mt-1',
        )}
        style={
          isSideLegendPos
            ? { maxHeight: height }
            : {
                // Columns line up under the plot area instead of a ragged centered wrap.
                gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 120px), 1fr))',
                paddingRight: GRID_RIGHT - 4,
              }
        }
      >
        {visibleLegendItems.map(item => {
          const interactive = Boolean(item.baseRunId && (hoverBus || onHoverRun || onLegendClick));
          const dash = item.lineDash ?? 'solid';
          return (
            <button
              key={item.key}
              type="button"
              disabled={!interactive}
              data-run-id={item.baseRunId ?? ''}
              data-base-dimmed={item.dimmed ? '1' : '0'}
              onMouseEnter={() => { if (item.baseRunId) emitHover(item.baseRunId); }}
              onMouseLeave={() => { if (item.baseRunId) emitHover(null); }}
              onClick={e => {
                if (item.baseRunId && onLegendClick) {
                  emitHover(null);
                  onLegendClick(item.baseRunId, e);
                }
              }}
              title={item.label}
              className={cn(
                'inline-flex min-w-0 items-center gap-1.5 rounded px-0.5 text-left transition-opacity',
                isSideLegendPos ? 'max-w-[160px]' : 'max-w-full justify-self-start',
                interactive ? 'cursor-pointer hover:text-[var(--ink-primary)]' : 'cursor-default',
                item.dimmed && 'opacity-30',
              )}
            >
              {dash === 'dashed' ? (
                <span
                  className="inline-block h-0 w-3 shrink-0 border-t-2 border-dashed"
                  style={{ borderColor: item.color }}
                />
              ) : dash === 'dotted' ? (
                <span
                  className="inline-block h-0 w-3 shrink-0 border-t-2 border-dotted"
                  style={{ borderColor: item.color }}
                />
              ) : dash === 'dashdot' ? (
                <span className="inline-flex w-3 shrink-0 items-center gap-0.5">
                  <span className="h-0.5 w-1.5 rounded-full" style={{ background: item.color }} />
                  <span className="h-1 w-1 rounded-full" style={{ background: item.color }} />
                </span>
              ) : (
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ background: item.color }}
                />
              )}
              <span className="truncate">{item.label}</span>
            </button>
          );
        })}
        {overflowLegendCount > 0 && (
          allowLegendExpand ? (
            <button
              type="button"
              onClick={() => setLegendExpanded(true)}
              className="justify-self-start rounded px-1 text-[10px] font-medium text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
            >
              {t('metrics.moreLegend', { n: overflowLegendCount })}
            </button>
          ) : onOverflowLegendClick ? (
            <button
              type="button"
              onClick={onOverflowLegendClick}
              title={t('metrics.expandLegendHint', { n: legendItems.length })}
              className="justify-self-start rounded px-1 text-[10px] font-medium text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
            >
              {t('metrics.moreLegend', { n: overflowLegendCount })}
            </button>
          ) : (
            <span className="justify-self-start rounded px-1 text-[10px] font-medium text-[var(--ink-muted)]">
              {t('metrics.moreLegend', { n: overflowLegendCount })}
            </span>
          )
        )}
        {allowLegendExpand && legendExpanded && maxLegendItems > 0 && legendItems.length > maxLegendItems && (
          <button
            type="button"
            onClick={() => setLegendExpanded(false)}
            className="justify-self-start rounded px-1 text-[10px] font-medium text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
          >
            {t('metrics.lessLegend')}
          </button>
        )}
      </div>
    ) : null;

  const isSideLegend = (legendPosition === 'east' || legendPosition === 'west') && legendNode !== null;

  return (
    <div className={cn('w-full min-w-0 select-none', isSideLegend ? 'flex items-center gap-1' : 'flex flex-col')}>
      {(legendPosition === 'north' || legendPosition === 'west') && legendNode}
      <div
        className={cn('relative overflow-hidden', isSideLegend ? 'min-w-0 flex-1' : 'w-full shrink-0')}
        style={{ height }}
      >
        <div
          ref={hostRef}
          className={cn('w-full', onBrush || enableDragZoom ? 'cursor-crosshair' : '')}
          style={{ height }}
        />
        <div
          ref={syncLineRef}
          className="pointer-events-none absolute left-0 top-3 z-20 hidden border-l border-dashed border-[var(--ink-muted)]/70"
        />
        <div
          ref={dragBoxRef}
          className="pointer-events-none absolute z-20 hidden rounded-xs border border-[var(--accent)] bg-[var(--accent)]/12"
        />
        {localZoom && (
          <button
            type="button"
            onClick={() => setLocalZoom(null)}
            className="absolute right-2 top-1.5 z-30 inline-flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--ink-secondary)] shadow-xs hover:text-[var(--ink-primary)] cursor-pointer"
          >
            <RotateCcw className="h-2.5 w-2.5" />
            <span>{t('metrics.resetZoom')}</span>
          </button>
        )}
      </div>
      {(legendPosition === 'south' || legendPosition === 'east') && legendNode}
    </div>
  );
}
