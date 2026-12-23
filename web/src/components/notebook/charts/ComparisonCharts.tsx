import { memo, useMemo } from 'react';
import * as echarts from 'echarts';
import type { Run } from '../../../lib/api';
import { formatCompactNumber, runColor, shortRunLabel } from '../../../lib/colors';
import type { ScalarBarItem } from '../../../lib/lineChart';
import {
  computeGroupedBarData,
  computeLinearCorrelation,
  formatDisambiguatedPath,
  resolveRunCategory,
  resolveRunField,
} from '../../../lib/panelBank';
import { useI18n } from '../../../lib/i18n';
import {
  EmptyChartMessage,
  PanelLegendStrip,
  cssVar,
  useNotebookEChart,
  type PanelChartHandle,
} from './chartShared';

export type { ScalarBarItem };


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
