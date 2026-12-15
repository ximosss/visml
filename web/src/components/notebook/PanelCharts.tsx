import { memo, useEffect, useMemo, useRef } from 'react';
import * as echarts from 'echarts';
import type { Run, RunSystemLogItem } from '../../lib/api';
import { formatCompactNumber, runColor, shortRunLabel } from '../../lib/colors';
import {
  computeBoxPlotStats,
  computeGroupedBarData,
  computeHeatmapGrid,
  computeHistogramBins,
  computeLinearCorrelation,
  computeParameterImportance,
  computePieSlices,
  formatDisambiguatedPath,
  resolveRunCategory,
  resolveRunField,
} from '../../lib/panelBank';
import { useI18n } from '../../lib/i18n';

function cssVar(name: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

export interface PanelChartHandle {
  exportPng: (filename?: string) => void;
}

function useNotebookEChart(
  option: echarts.EChartsOption,
  height: number,
  onClick?: (params: unknown) => void,
  handleRef?: React.MutableRefObject<PanelChartHandle | null>,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const clickRef = useRef(onClick);
  clickRef.current = onClick;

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
    const resizeIfVisible = () => {
      if (chart.isDisposed()) return;
      const width = el.clientWidth;
      const h = el.clientHeight;
      if (width === 0 || h === 0) return;
      if (chart.getWidth() === width && chart.getHeight() === h) return;
      chart.resize();
    };
    const ro = new ResizeObserver(resizeIfVisible);
    ro.observe(el);
    const raf = requestAnimationFrame(resizeIfVisible);
    chart.on('click', params => clickRef.current?.(params));
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    const el = hostRef.current;
    if (chart && !chart.isDisposed()) {
      chart.setOption(option, true);
      if (
        el
        && el.clientWidth > 0
        && el.clientHeight > 0
        && (chart.getWidth() !== el.clientWidth || chart.getHeight() !== el.clientHeight)
      ) {
        chart.resize();
      }
    }
  }, [option, height]);

  return <div ref={hostRef} className="w-full min-w-0 shrink-0 select-none" style={{ height }} />;
}

function PanelLegendStrip({
  items,
  maxItems = 4,
  onClickItem,
  onOverflowClick,
}: {
  items: { key: string; label: string; color: string; runId?: string }[];
  maxItems?: number;
  onClickItem?: (runId: string) => void;
  onOverflowClick?: () => void;
}) {
  const { t } = useI18n();
  if (items.length === 0) return null;
  const visible = maxItems > 0 && items.length > maxItems ? items.slice(0, Math.max(1, maxItems - 1)) : items;
  const overflow = items.length - visible.length;
  return (
    <div
      className="mt-1 grid items-center gap-x-3 gap-y-1 px-1 text-[11px] leading-snug text-[var(--ink-secondary)]"
      style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 120px), 1fr))' }}
    >
      {visible.map(item => (
        <button
          key={item.key}
          type="button"
          disabled={!item.runId || !onClickItem}
          onClick={() => { if (item.runId && onClickItem) onClickItem(item.runId); }}
          title={item.label}
          className={
            item.runId && onClickItem
              ? 'inline-flex min-w-0 max-w-full justify-self-start items-center gap-1.5 rounded px-0.5 text-left cursor-pointer hover:text-[var(--ink-primary)]'
              : 'inline-flex min-w-0 max-w-full justify-self-start items-center gap-1.5 rounded px-0.5 text-left cursor-default'
          }
        >
          <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: item.color }} />
          <span className="truncate">{item.label}</span>
        </button>
      ))}
      {overflow > 0 && (
        onOverflowClick ? (
          <button
            type="button"
            onClick={onOverflowClick}
            title={t('metrics.expandLegendHint', { n: items.length })}
            className="justify-self-start rounded px-1 text-[10px] font-medium text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
          >
            {t('metrics.moreLegend', { n: overflow })}
          </button>
        ) : (
          <span className="rounded px-1 text-[10px] font-medium text-[var(--ink-muted)]">
            {t('metrics.moreLegend', { n: overflow })}
          </span>
        )
      )}
    </div>
  );
}

function EmptyChartMessage({ text, height }: { text: string; height: number }) {
  return (
    <div
      className="flex items-center justify-center rounded-lg bg-[var(--bg-subtle)]/40 px-4 text-center text-xs text-[var(--ink-muted)]"
      style={{ height }}
    >
      {text}
    </div>
  );
}

import type { ScalarBarItem } from '../../lib/lineChart';
export type { ScalarBarItem } from '../../lib/lineChart';

/**
 * W&B-style Horizontal Scalar Bar Chart:
 * Auto-selected for single-step / summary metrics (e.g. Test_RMSE, Test_MAE) or when user toggles Bar mode.
 */
export const ScalarBarChart = memo(function ScalarBarChart({
  items,
  height = 184,
  theme = 'light',
  handleRef,
  onInspectRun,
}: {
  items: ScalarBarItem[];
  height?: number;
  theme?: 'light' | 'dark';
  handleRef?: React.MutableRefObject<PanelChartHandle | null>;
  onInspectRun?: (runId: string) => void;
}) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';

  const finiteItems = useMemo(
    () => items.filter(i => Number.isFinite(i.value)),
    [items],
  );

  const option = useMemo<echarts.EChartsOption>(() => {
    void theme;
    const inkMuted = cssVar('--ink-muted', '#8f8c84');
    const inkPrimary = cssVar('--ink-primary', '#1c1b19');
    const bgSurface = cssVar('--bg-surface', '#ffffff');
    const borderDefault = cssVar('--border-default', 'rgba(28,27,25,0.13)');
    const gridColor = cssVar('--chart-grid', 'rgba(28,27,25,0.06)');

    const ordered = [...finiteItems].reverse();
    const hasErrorBars = ordered.some(i => i.std !== null && i.std !== undefined && Number.isFinite(i.std) && i.std > 0);

    const series: echarts.SeriesOption[] = [
      {
        type: 'bar',
        barMaxWidth: 22,
        data: ordered.map(i => ({
          value: i.value,
          runId: i.runId,
          std: i.std ?? null,
          itemStyle: {
            color: i.color,
            opacity: i.dimmed ? 0.25 : 0.92,
            borderRadius: [0, 4, 4, 0],
          },
        })),
        label: {
          show: ordered.length <= 14,
          position: 'right',
          color: inkMuted,
          fontSize: 10,
          formatter: (params: unknown) => {
            const p = params as { data?: { value?: number; std?: number | null } };
            const v = p.data?.value;
            if (typeof v !== 'number') return '';
            const std = p.data?.std;
            return typeof std === 'number' && std > 0
              ? `${formatCompactNumber(v, 3)} ± ${formatCompactNumber(std, 2)}`
              : formatCompactNumber(v, 3);
          },
        },
      },
    ];

    if (hasErrorBars) {
      series.push({
        type: 'custom',
        silent: true,
        renderItem: (_params, api) => {
          const yIdx = api.value(0) as number;
          const lo = api.value(1) as number;
          const hi = api.value(2) as number;
          if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo === hi) return null;
          const pLo = api.coord([lo, yIdx]);
          const pHi = api.coord([hi, yIdx]);
          const cap = 4;
          return {
            type: 'group',
            children: [
              { type: 'line', shape: { x1: pLo[0], y1: pLo[1], x2: pHi[0], y2: pHi[1] }, style: { stroke: inkPrimary, lineWidth: 1.4, opacity: 0.7 } },
              { type: 'line', shape: { x1: pLo[0], y1: pLo[1] - cap, x2: pLo[0], y2: pLo[1] + cap }, style: { stroke: inkPrimary, lineWidth: 1.4, opacity: 0.7 } },
              { type: 'line', shape: { x1: pHi[0], y1: pHi[1] - cap, x2: pHi[0], y2: pHi[1] + cap }, style: { stroke: inkPrimary, lineWidth: 1.4, opacity: 0.7 } },
            ],
          };
        },
        data: ordered.map((item, idx) => [
          idx,
          item.value - (item.std ?? 0),
          item.value + (item.std ?? 0),
        ]),
      });
    }

    return {
      animation: false,
      grid: { left: 8, right: 64, top: 8, bottom: 22, containLabel: true },
      xAxis: {
        type: 'value',
        splitNumber: 3,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: gridColor } },
        axisLabel: { color: inkMuted, fontSize: 10, formatter: (v: number) => formatCompactNumber(v, 2) },
      },
      yAxis: {
        type: 'category',
        data: ordered.map(i => i.label),
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: inkPrimary,
          fontSize: 10,
          width: 112,
          overflow: 'truncate',
        },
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
          const first = list[0] as { name?: string; data?: { value?: number; std?: number | null } } | undefined;
          if (!first?.data || typeof first.data.value !== 'number') return '';
          const stdPart =
            typeof first.data.std === 'number' && first.data.std > 0
              ? ` ± ${formatCompactNumber(first.data.std, 4)}`
              : '';
          return `<b>${echarts.format.encodeHTML(first.name ?? '')}</b><br/><b>${formatCompactNumber(first.data.value, 5)}${stdPart}</b>`;
        },
      },
      series,
    };
  }, [finiteItems, theme]);

  const chartEl = useNotebookEChart(
    option,
    height,
    params => {
      const rid = (params as { data?: { runId?: string } })?.data?.runId;
      if (rid && onInspectRun) onInspectRun(rid);
    },
    handleRef,
  );

  if (finiteItems.length === 0) {
    return <EmptyChartMessage text={zh ? '暂无可绘制的数值点' : 'No numeric values'} height={height} />;
  }

  return chartEl;
});

/** W&B Scatter / Bubble Plot: Cross-run Config/Summary X vs Y (+ optional Color, Size, Trendline) */
export const ScatterPanelChart = memo(function ScatterPanelChart({
  runs,
  colorMap,
  xPath,
  yPath,
  colorPath = '',
  sizePath = '',
  logX = false,
  logY = false,
  showTrendline = false,
  height = 210,
  theme = 'light',
  showLegend = true,
  maxLegendItems = 4,
  onOverflowLegendClick,
  handleRef,
  onInspectRun,
}: {
  runs: Run[];
  colorMap: Map<string, string>;
  xPath: string;
  yPath: string;
  colorPath?: string;
  sizePath?: string;
  logX?: boolean;
  logY?: boolean;
  showTrendline?: boolean;
  height?: number;
  theme?: 'light' | 'dark';
  showLegend?: boolean;
  maxLegendItems?: number;
  onOverflowLegendClick?: () => void;
  handleRef?: React.MutableRefObject<PanelChartHandle | null>;
  onInspectRun?: (runId: string) => void;
}) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';

  const { points, correlation, hasNumericColor, minColor, maxColor } = useMemo(() => {
    const pts: {
      x: number;
      y: number;
      colorVal?: number;
      colorCat?: string;
      sizeVal?: number;
      runId: string;
      runName: string;
      defaultColor: string;
    }[] = [];
    const colorNums: number[] = [];
    const sizeNums: number[] = [];
    let anyNonNumColor = false;

    for (const run of runs) {
      const x = resolveRunField(run, xPath);
      const y = resolveRunField(run, yPath);
      if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) continue;
      if ((logX && x <= 0) || (logY && y <= 0)) continue;

      let colorVal: number | undefined;
      let colorCat: string | undefined;
      if (colorPath) {
        const rawC = colorPath === 'status' || colorPath === 'groups' ? resolveRunCategory(run, colorPath) : resolveRunField(run, colorPath);
        if (typeof rawC === 'number' && Number.isFinite(rawC)) {
          colorVal = rawC;
          colorNums.push(rawC);
        } else if (rawC !== undefined && rawC !== null) {
          anyNonNumColor = true;
          colorCat = typeof rawC === 'object' ? JSON.stringify(rawC) : String(rawC);
        }
      }

      let sizeVal: number | undefined;
      if (sizePath) {
        const rawS = resolveRunField(run, sizePath);
        if (typeof rawS === 'number' && Number.isFinite(rawS)) {
          sizeVal = rawS;
          sizeNums.push(rawS);
        }
      }

      pts.push({
        x,
        y,
        colorVal,
        colorCat,
        sizeVal,
        runId: run.id,
        runName: shortRunLabel(run.name, run.id),
        defaultColor: colorMap.get(run.id) ?? '#2563eb',
      });
    }

    const corr = showTrendline && !logX && !logY
      ? computeLinearCorrelation(pts.map(p => p.x), pts.map(p => p.y))
      : null;

    const minS = sizeNums.length ? Math.min(...sizeNums) : 0;
    const maxS = sizeNums.length ? Math.max(...sizeNums) : 0;

    return {
      points: pts.map(p => ({
        ...p,
        symbolSize:
          sizePath && p.sizeVal !== undefined && maxS > minS
            ? 7 + ((p.sizeVal - minS) / (maxS - minS)) * 16
            : 10,
      })),
      correlation: corr,
      hasNumericColor: Boolean(colorPath) && !anyNonNumColor && colorNums.length >= 2 && Math.min(...colorNums) < Math.max(...colorNums),
      minColor: colorNums.length ? Math.min(...colorNums) : 0,
      maxColor: colorNums.length ? Math.max(...colorNums) : 1,
    };
  }, [runs, colorMap, xPath, yPath, colorPath, sizePath, logX, logY, showTrendline]);

  const option = useMemo<echarts.EChartsOption>(() => {
    void theme;
    const inkMuted = cssVar('--ink-muted', '#8f8c84');
    const inkPrimary = cssVar('--ink-primary', '#1c1b19');
    const bgSurface = cssVar('--bg-surface', '#ffffff');
    const borderDefault = cssVar('--border-default', 'rgba(28,27,25,0.13)');
    const gridColor = cssVar('--chart-grid', 'rgba(28,27,25,0.06)');

    const catColors = new Map<string, string>();
    let catIdx = 0;
    const seriesData = points.map(p => {
      let color = p.defaultColor;
      if (colorPath && !hasNumericColor && p.colorCat !== undefined) {
        if (!catColors.has(p.colorCat)) catColors.set(p.colorCat, runColor(p.colorCat, catIdx++));
        color = catColors.get(p.colorCat)!;
      }
      return {
        value: hasNumericColor ? [p.x, p.y, p.colorVal ?? minColor] : [p.x, p.y],
        symbolSize: p.symbolSize,
        runId: p.runId,
        runName: p.runName,
        colorCat: p.colorCat,
        colorVal: p.colorVal,
        sizeVal: p.sizeVal,
        ...(hasNumericColor ? {} : { itemStyle: { color } }),
      };
    });

    const series: echarts.SeriesOption[] = [
      {
        type: 'scatter',
        data: seriesData,
      },
    ];

    if (correlation && points.length >= 3) {
      const xs = points.map(p => p.x);
      const minX = Math.min(...xs);
      const maxX = Math.max(...xs);
      if (maxX > minX) {
        series.push({
          type: 'line',
          silent: true,
          showSymbol: false,
          lineStyle: { color: inkMuted, width: 1.5, type: 'dashed' },
          data: [
            [minX, correlation.slope * minX + correlation.intercept],
            [maxX, correlation.slope * maxX + correlation.intercept],
          ],
        });
      }
    }

    return {
      animation: false,
      grid: { left: 52, right: hasNumericColor ? 58 : 16, top: correlation ? 24 : 14, bottom: 34 },
      ...(correlation
        ? {
            title: {
              text: `r = ${correlation.r.toFixed(3)} · ρ = ${correlation.rho.toFixed(3)} (n=${correlation.n})`,
              right: hasNumericColor ? 60 : 12,
              top: 2,
              textStyle: { color: inkMuted, fontSize: 10, fontWeight: 'normal' },
            },
          }
        : {}),
      ...(hasNumericColor
        ? {
            visualMap: {
              show: true,
              min: minColor,
              max: maxColor,
              dimension: 2,
              right: 4,
              top: 20,
              bottom: 24,
              itemWidth: 10,
              textStyle: { color: inkMuted, fontSize: 10 },
              inRange: { color: ['#64748b', '#2563eb', '#0d9488', '#d97706'] },
            },
          }
        : {}),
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
          const d = (params as {
            data?: { runName?: string; value?: number[]; colorVal?: number; colorCat?: string; sizeVal?: number };
          })?.data;
          if (!d?.value || d.value.length < 2) return '';
          const peers = [xPath, yPath, colorPath, sizePath];
          const labelOf = (p: string) => formatDisambiguatedPath(p, peers);
          const lines = [
            `<b>${echarts.format.encodeHTML(d.runName ?? '')}</b>`,
            `${echarts.format.encodeHTML(labelOf(xPath))}: <b>${formatCompactNumber(d.value[0], 4)}</b>`,
            `${echarts.format.encodeHTML(labelOf(yPath))}: <b>${formatCompactNumber(d.value[1], 4)}</b>`,
          ];
          if (colorPath && d.colorVal !== undefined) {
            lines.push(`${echarts.format.encodeHTML(labelOf(colorPath))}: <b>${formatCompactNumber(d.colorVal, 4)}</b>`);
          } else if (colorPath && d.colorCat !== undefined) {
            lines.push(`${echarts.format.encodeHTML(labelOf(colorPath))}: <b>${echarts.format.encodeHTML(d.colorCat)}</b>`);
          }
          if (sizePath && d.sizeVal !== undefined) {
            lines.push(`${echarts.format.encodeHTML(labelOf(sizePath))}: <b>${formatCompactNumber(d.sizeVal, 4)}</b>`);
          }
          return lines.join('<br/>');
        },
      },
      series,
    };
  }, [points, correlation, hasNumericColor, minColor, maxColor, xPath, yPath, colorPath, sizePath, logX, logY, theme]);

  const legendItems = useMemo(() => {
    if (!showLegend || hasNumericColor || points.length === 0) return [];
    if (colorPath) {
      const catColors = new Map<string, string>();
      let catIdx = 0;
      for (const p of points) {
        if (p.colorCat !== undefined && !catColors.has(p.colorCat)) {
          catColors.set(p.colorCat, runColor(p.colorCat, catIdx++));
        }
      }
      return [...catColors.entries()].map(([cat, color]) => ({
        key: `cat:${cat}`,
        label: cat,
        color,
      }));
    }
    return points.map(p => ({
      key: `run:${p.runId}`,
      label: p.runName,
      color: p.defaultColor,
      runId: p.runId,
    }));
  }, [showLegend, hasNumericColor, points, colorPath]);

  const chartEl = useNotebookEChart(
    option,
    height,
    params => {
      const rid = (params as { data?: { runId?: string } })?.data?.runId;
      if (rid && onInspectRun) onInspectRun(rid);
    },
    handleRef,
  );

  if (points.length === 0) {
    return <EmptyChartMessage text={zh ? '所选字段在当前实验中没有可用数值' : 'No matching numeric points in selected runs'} height={height} />;
  }

  return (
    <div className="flex w-full min-w-0 flex-col">
      {chartEl}
      {legendItems.length > 0 && (
        <PanelLegendStrip
          items={legendItems}
          maxItems={maxLegendItems}
          onClickItem={onInspectRun}
          onOverflowClick={onOverflowLegendClick}
        />
      )}
    </div>
  );
});

/** W&B Bar Chart: Horizontal or Vertical, Per-Run or Grouped Mean ± Std with Error Whiskers */
export const BarPanelChart = memo(function BarPanelChart({
  runs,
  colorMap,
  yPath,
  orientation = 'horizontal',
  groupBy = '',
  sort = 'desc',
  height = 210,
  theme = 'light',
  handleRef,
  onInspectRun,
}: {
  runs: Run[];
  colorMap: Map<string, string>;
  yPath: string;
  orientation?: 'horizontal' | 'vertical';
  groupBy?: string;
  sort?: 'desc' | 'asc' | 'none';
  height?: number;
  theme?: 'light' | 'dark';
  handleRef?: React.MutableRefObject<PanelChartHandle | null>;
  onInspectRun?: (runId: string) => void;
}) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';

  const items = useMemo(
    () => computeGroupedBarData(runs, yPath, groupBy, sort, run => shortRunLabel(run.name, run.id)),
    [runs, yPath, groupBy, sort],
  );

  const option = useMemo<echarts.EChartsOption>(() => {
    void theme;
    const inkMuted = cssVar('--ink-muted', '#8f8c84');
    const inkPrimary = cssVar('--ink-primary', '#1c1b19');
    const bgSurface = cssVar('--bg-surface', '#ffffff');
    const borderDefault = cssVar('--border-default', 'rgba(28,27,25,0.13)');
    const gridColor = cssVar('--chart-grid', 'rgba(28,27,25,0.06)');

    const horizontal = orientation === 'horizontal';
    const ordered = horizontal ? [...items].reverse() : items;
    const hasErr = ordered.some(i => i.std !== null && i.std > 0);

    const series: echarts.SeriesOption[] = [
      {
        type: 'bar',
        barMaxWidth: horizontal ? 24 : 36,
        data: ordered.map((item, idx) => ({
          value: item.value,
          runId: item.runIds.length === 1 ? item.runIds[0] : undefined,
          std: item.std,
          count: item.count,
          itemStyle: {
            color: !groupBy ? (colorMap.get(item.key) ?? runColor(item.key, idx)) : runColor(item.key, idx),
            borderRadius: horizontal ? [0, 4, 4, 0] : [4, 4, 0, 0],
          },
        })),
        label: horizontal
          ? {
              show: ordered.length <= 16,
              position: 'right',
              color: inkMuted,
              fontSize: 10,
              formatter: (params: unknown) => {
                const d = (params as { data?: { value?: number; std?: number | null } })?.data;
                if (typeof d?.value !== 'number') return '';
                return typeof d.std === 'number' && d.std > 0
                  ? `${formatCompactNumber(d.value, 3)} ± ${formatCompactNumber(d.std, 2)}`
                  : formatCompactNumber(d.value, 3);
              },
            }
          : { show: false },
      },
    ];

    if (hasErr) {
      series.push({
        type: 'custom',
        silent: true,
        renderItem: (_params, api) => {
          const idx = api.value(0) as number;
          const lo = api.value(1) as number;
          const hi = api.value(2) as number;
          if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo === hi) return null;
          const pLo = horizontal ? api.coord([lo, idx]) : api.coord([idx, lo]);
          const pHi = horizontal ? api.coord([hi, idx]) : api.coord([idx, hi]);
          const cap = 4;
          return {
            type: 'group',
            children: horizontal
              ? [
                  { type: 'line', shape: { x1: pLo[0], y1: pLo[1], x2: pHi[0], y2: pHi[1] }, style: { stroke: inkPrimary, lineWidth: 1.4, opacity: 0.7 } },
                  { type: 'line', shape: { x1: pLo[0], y1: pLo[1] - cap, x2: pLo[0], y2: pLo[1] + cap }, style: { stroke: inkPrimary, lineWidth: 1.4, opacity: 0.7 } },
                  { type: 'line', shape: { x1: pHi[0], y1: pHi[1] - cap, x2: pHi[0], y2: pHi[1] + cap }, style: { stroke: inkPrimary, lineWidth: 1.4, opacity: 0.7 } },
                ]
              : [
                  { type: 'line', shape: { x1: pLo[0], y1: pLo[1], x2: pHi[0], y2: pHi[1] }, style: { stroke: inkPrimary, lineWidth: 1.4, opacity: 0.7 } },
                  { type: 'line', shape: { x1: pLo[0] - cap, y1: pLo[1], x2: pLo[0] + cap, y2: pLo[1] }, style: { stroke: inkPrimary, lineWidth: 1.4, opacity: 0.7 } },
                  { type: 'line', shape: { x1: pHi[0] - cap, y1: pHi[1], x2: pHi[0] + cap, y2: pHi[1] }, style: { stroke: inkPrimary, lineWidth: 1.4, opacity: 0.7 } },
                ],
          };
        },
        data: ordered.map((item, idx) => [
          idx,
          item.value - (item.std ?? 0),
          item.value + (item.std ?? 0),
        ]),
      });
    }

    const catAxis: echarts.YAXisComponentOption | echarts.XAXisComponentOption = {
      type: 'category',
      data: ordered.map(i => (groupBy ? `${i.label} (n=${i.count})` : i.label)),
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        color: horizontal ? inkPrimary : inkMuted,
        fontSize: 10,
        ...(horizontal ? { width: 120, overflow: 'truncate' } : { rotate: ordered.length > 5 ? 24 : 0 }),
      },
    };

    const valAxis: echarts.XAXisComponentOption | echarts.YAXisComponentOption = {
      type: 'value',
      axisLine: { show: false },
      axisTick: { show: false },
      splitLine: { lineStyle: { color: gridColor } },
      axisLabel: { color: inkMuted, fontSize: 10, formatter: (v: number) => formatCompactNumber(v, 3) },
    };

    return {
      animation: false,
      grid: horizontal
        ? { left: 8, right: 64, top: 10, bottom: 24, containLabel: true }
        : { left: 50, right: 14, top: 14, bottom: 40 },
      xAxis: horizontal ? (valAxis as echarts.XAXisComponentOption) : (catAxis as echarts.XAXisComponentOption),
      yAxis: horizontal ? (catAxis as echarts.YAXisComponentOption) : (valAxis as echarts.YAXisComponentOption),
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
          const first = list[0] as { name?: string; data?: { value?: number; std?: number | null; count?: number } } | undefined;
          if (!first?.data || typeof first.data.value !== 'number') return '';
          const stdStr = typeof first.data.std === 'number' ? ` ± ${formatCompactNumber(first.data.std, 4)}` : '';
          const nStr = first.data.count && first.data.count > 1 ? ` (n=${first.data.count})` : '';
          return `<b>${echarts.format.encodeHTML(first.name ?? '')}</b><br/>${echarts.format.encodeHTML(yPath.replace(/^(config|summary)\./, ''))}: <b>${formatCompactNumber(first.data.value, 5)}${stdStr}</b>${nStr}`;
        },
      },
      series,
    };
  }, [items, colorMap, yPath, orientation, groupBy, theme]);

  const chartEl = useNotebookEChart(
    option,
    height,
    params => {
      const rid = (params as { data?: { runId?: string } })?.data?.runId;
      if (rid && onInspectRun) onInspectRun(rid);
    },
    handleRef,
  );

  if (items.length === 0) {
    return <EmptyChartMessage text={zh ? '所选字段在当前实验中没有可用数值' : 'No numeric values found for this field'} height={height} />;
  }

  return chartEl;
});

/** W&B Parallel Coordinates Plot: Multi-Hyperparameter → Target Metric */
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
