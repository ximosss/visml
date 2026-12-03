import { memo, useEffect, useRef } from 'react';
import * as echarts from '../lib/charts';
import type { Pt } from '../data/sample';
import { ema } from '../lib/stats';
import type { Selection } from '../types';

export interface ChartSeries {
  id: string;
  name: string;
  color: string;
  data: Pt[];
  /** Optional raw unsmoothed observations returned by the server when server EMA is active. */
  rawData?: Pt[];
  dashed?: boolean;
}

export interface Mark {
  from: number;
  to: number;
  color: string;
  label?: string;
}

interface Props {
  series: ChartSeries[];
  smooth: number;
  height: number;
  digits?: number;
  marks?: Mark[];
  selection?: Selection | null;
  onSelect?: (from: number, to: number) => void;
  logY?: boolean;
  yMin?: number | null;
  yMax?: number | null;
  enableZoom?: boolean;
  theme?: 'dark' | 'light';
  xLabel?: string;
}

const RAW = ' ·raw';

function axisLabel(v: number): string {
  const a = Math.abs(v);
  if (a === 0) return '0';
  if (a >= 1e6) return (v / 1e6).toFixed(1) + 'M';
  if (a >= 10000) return (v / 1000).toFixed(0) + 'k';
  if (a >= 1000) return v.toLocaleString('en-US', { maximumFractionDigits: 1 });
  if (a < 1e-3) return v.toExponential(1);
  return String(+v.toPrecision(4));
}

function chartPalette(theme: 'dark' | 'light' = 'dark') {
  if (theme === 'light') {
    return {
      axis: '#c6ccd6',
      label: '#666e7a',
      grid: '#eceff4',
      tooltipBg: '#ffffff',
      tooltipBorder: '#d2d2d2',
      tooltipText: '#212529',
      pointer: '#757575',
      selectionFill: 'rgba(46,120,199,0.14)',
      selectionBorder: '#2e78c7',
    };
  }
  return {
    axis: '#364054',
    label: '#8a94a8',
    grid: '#222836',
    tooltipBg: '#181d27',
    tooltipBorder: '#364054',
    tooltipText: '#e6eaf2',
    pointer: '#566074',
    selectionFill: 'rgba(46,120,199,0.18)',
    selectionBorder: '#2e78c7',
  };
}

function buildOption(p: Props) {
  const pal = chartPalette(p.theme);
  const digits = p.digits ?? 4;
  const fmt = (v: number) => {
    if (!Number.isFinite(v)) return String(v);
    if (digits === 0) return Math.round(v).toLocaleString('en-US');
    const a = Math.abs(v);
    if (a > 0 && (a < 1e-4 || a >= 1e7)) return v.toExponential(3);
    return v.toFixed(digits);
  };

  const areas: unknown[] = [];
  for (const m of p.marks ?? []) {
    areas.push([
      {
        xAxis: m.from,
        name: m.label ?? '',
        itemStyle: { color: m.color },
        label: { color: '#ffc933', fontSize: 10, position: 'insideTopLeft' },
      },
      { xAxis: m.to },
    ]);
  }
  if (p.selection) {
    areas.push([
      {
        xAxis: p.selection.from,
        itemStyle: { color: pal.selectionFill, borderColor: pal.selectionBorder, borderWidth: 1 },
      },
      { xAxis: p.selection.to },
    ]);
  }

  const filterLog = (pts: Pt[]): Pt[] => (p.logY ? pts.filter(d => d[1] > 0) : pts);
  const out: unknown[] = [];
  const clientSmoothing = p.smooth > 0;

  // Render translucent raw backdrop lines either from server-returned rawData or client EMA
  for (const s of p.series) {
    const rawPts = s.rawData?.length ? filterLog(s.rawData) : clientSmoothing ? filterLog(s.data) : null;
    if (rawPts && rawPts.length) {
      out.push({
        name: s.name + RAW,
        type: 'line',
        data: rawPts,
        showSymbol: false,
        silent: true,
        sampling: 'lttb',
        lineStyle: { width: 1, color: s.color, opacity: 0.24 },
        z: 1,
      });
    }
  }

  p.series.forEach((s, i) => {
    const pts = filterLog(s.data);
    const vals = clientSmoothing && !s.rawData?.length ? ema(pts.map(d => d[1]), p.smooth) : null;
    const plotted = vals ? pts.map((d, j) => [d[0], vals[j]]) : pts;
    out.push({
      name: s.name,
      type: 'line',
      data: plotted,
      showSymbol: plotted.length === 1,
      symbolSize: 5,
      lineStyle: {
        width: 1.9,
        color: s.color,
        type: s.dashed ? 'dashed' : 'solid',
      },
      itemStyle: { color: s.color },
      emphasis: { focus: 'series', lineStyle: { width: 2.6 } },
      z: 2,
      markArea: i === 0 && areas.length ? { silent: true, data: areas } : undefined,
    });
  });

  const yAxis: Record<string, unknown> = {
    type: p.logY ? 'log' : 'value',
    scale: true,
    axisLabel: { color: pal.label, fontSize: 10, formatter: axisLabel },
    splitLine: { lineStyle: { color: pal.grid } },
  };
  if (typeof p.yMin === 'number' && Number.isFinite(p.yMin) && (!p.logY || p.yMin > 0)) {
    yAxis.min = p.yMin;
  }
  if (typeof p.yMax === 'number' && Number.isFinite(p.yMax) && (!p.logY || p.yMax > 0)) {
    yAxis.max = p.yMax;
  }

  return {
    animation: false,
    grid: { left: 50, right: 14, top: 14, bottom: p.xLabel ? 30 : 24 },
    xAxis: {
      type: 'value',
      min: 'dataMin',
      max: 'dataMax',
      name: p.xLabel || undefined,
      nameLocation: 'middle',
      nameGap: 18,
      nameTextStyle: { color: pal.label, fontSize: 10 },
      axisLine: { lineStyle: { color: pal.axis } },
      axisLabel: { color: pal.label, fontSize: 10, formatter: axisLabel },
      splitLine: { show: false },
    },
    yAxis,
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: pal.tooltipBg,
      borderColor: pal.tooltipBorder,
      borderWidth: 1,
      textStyle: { color: pal.tooltipText, fontSize: 11 },
      axisPointer: { lineStyle: { color: pal.pointer } },
      formatter: (items: { seriesName: string; value: [number, number]; color: string }[]) => {
        const rows = items.filter(it => !it.seriesName.endsWith(RAW));
        if (!rows.length) return '';
        const xHead = `<div style="font-weight:600;margin-bottom:3px;font-variant-numeric:tabular-nums">x: ${rows[0].value[0]}</div>`;
        return (
          xHead +
          rows
            .map(
              it =>
                `<div style="display:flex;justify-content:space-between;gap:12px;font-variant-numeric:tabular-nums"><span><span style="color:${it.color}">●</span> ${echarts.format.encodeHTML(it.seriesName)}</span><b>${fmt(it.value[1])}</b></div>`,
            )
            .join('')
        );
      },
    },
    dataZoom: p.enableZoom && !p.onSelect
      ? [
          { type: 'inside', xAxisIndex: 0, filterMode: 'none' },
        ]
      : undefined,
    brush: p.onSelect
      ? {
          xAxisIndex: 0,
          brushType: 'lineX',
          brushMode: 'single',
          transformable: false,
          brushStyle: { color: pal.selectionFill, borderColor: pal.selectionBorder },
        }
      : undefined,
    series: out,
  };
}

export const Chart = memo(function Chart(props: Props) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<echarts.ECharts | null>(null);
  const onSelect = useRef(props.onSelect);
  onSelect.current = props.onSelect;
  const dragging = useRef(false);
  const pending = useRef<(() => void) | null>(null);

  useEffect(() => {
    const node = el.current!;
    const c = echarts.init(node, undefined, { renderer: 'canvas' });
    chart.current = c;
    const ro = new ResizeObserver(() => {
      if (!c.isDisposed()) c.resize();
    });
    ro.observe(node);
    c.on('brushEnd', (e: unknown) => {
      const area = (e as { areas?: { coordRange?: number[]; range?: number[] }[] }).areas?.[0];
      let r = area?.coordRange;
      if (!r && area?.range) r = area.range.map(px => c.convertFromPixel({ xAxisIndex: 0 }, px) as unknown as number);
      if (r?.length === 2 && r.every(Number.isFinite) && onSelect.current) {
        const a = Math.min(r[0], r[1]);
        const b = Math.max(r[0], r[1]);
        if (a < b) onSelect.current(a, b);
      }
      setTimeout(() => !c.isDisposed() && c.dispatchAction({ type: 'brush', areas: [] }), 0);
    });
    const down = () => {
      dragging.current = true;
    };
    const up = () => {
      dragging.current = false;
      const f = pending.current;
      pending.current = null;
      if (f) setTimeout(f, 0);
    };
    node.addEventListener('mousedown', down);
    window.addEventListener('mouseup', up);
    return () => {
      ro.disconnect();
      node.removeEventListener('mousedown', down);
      window.removeEventListener('mouseup', up);
      c.dispose();
      chart.current = null;
    };
  }, []);

  const selectable = !!props.onSelect;
  useEffect(() => {
    const apply = () => {
      const c = chart.current;
      if (!c || c.isDisposed()) return;
      c.setOption(buildOption(props) as unknown as echarts.EChartsOption, { notMerge: true });
      if (selectable) {
        c.dispatchAction({
          type: 'takeGlobalCursor',
          key: 'brush',
          brushOption: { brushType: 'lineX', brushMode: 'single' },
        });
      }
    };
    if (dragging.current) pending.current = apply;
    else apply();
  }, [
    props.series,
    props.smooth,
    props.marks,
    props.selection,
    props.digits,
    props.logY,
    props.yMin,
    props.yMax,
    props.enableZoom,
    props.theme,
    props.xLabel,
    selectable,
  ]);

  return <div ref={el} style={{ height: props.height, width: '100%' }} />;
});
