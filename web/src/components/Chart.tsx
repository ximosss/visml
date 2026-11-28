import { memo, useEffect, useRef } from 'react';
import * as echarts from 'echarts';
import type { Pt } from '../data/sample';
import { ema } from '../lib/stats';
import type { Selection } from '../types';

export interface ChartSeries {
  id: string;
  name: string;
  color: string;
  data: Pt[];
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
}

const RAW = ' ·raw';

function axisLabel(v: number): string {
  const a = Math.abs(v);
  if (a >= 10000) return (v / 1000).toFixed(0) + 'k';
  if (a >= 1000) return (v / 1000).toFixed(1) + 'k';
  return String(+v.toPrecision(3));
}

function buildOption(p: Props) {
  const digits = p.digits ?? 3;
  const fmt = (v: number) => (digits === 0 ? Math.round(v).toLocaleString('en-US') : v.toFixed(digits));
  const areas: unknown[] = [];
  for (const m of p.marks ?? [])
    areas.push([
      { xAxis: m.from, name: m.label ?? '', itemStyle: { color: m.color }, label: { color: '#d9a441', fontSize: 10, position: 'insideTopLeft' } },
      { xAxis: m.to },
    ]);
  if (p.selection)
    areas.push([
      { xAxis: p.selection.from, itemStyle: { color: 'rgba(91,141,239,0.16)', borderColor: '#5b8def', borderWidth: 1 } },
      { xAxis: p.selection.to },
    ]);

  const out: unknown[] = [];
  const smoothing = p.smooth > 0;
  if (smoothing)
    for (const s of p.series)
      out.push({ name: s.name + RAW, type: 'line', data: s.data, showSymbol: false, silent: true, sampling: 'lttb', lineStyle: { width: 1, color: s.color, opacity: 0.22 }, z: 1 });
  p.series.forEach((s, i) => {
    const vals = smoothing ? ema(s.data.map(d => d[1]), p.smooth) : null;
    out.push({
      name: s.name,
      type: 'line',
      data: vals ? s.data.map((d, j) => [d[0], vals[j]]) : s.data,
      showSymbol: false,
      lineStyle: { width: 1.8, color: s.color },
      itemStyle: { color: s.color },
      z: 2,
      markArea: i === 0 && areas.length ? { silent: true, data: areas } : undefined,
    });
  });

  return {
    animation: false,
    grid: { left: 46, right: 14, top: 12, bottom: 24 },
    xAxis: { type: 'value', min: 'dataMin', max: 'dataMax', axisLine: { lineStyle: { color: '#39404f' } }, axisLabel: { color: '#8a93a6', fontSize: 10 }, splitLine: { show: false } },
    yAxis: { type: 'value', scale: true, axisLabel: { color: '#8a93a6', fontSize: 10, formatter: axisLabel }, splitLine: { lineStyle: { color: '#232834' } } },
    tooltip: {
      trigger: 'axis',
      backgroundColor: '#1c2029',
      borderColor: '#39404f',
      textStyle: { color: '#e4e7ee', fontSize: 11 },
      axisPointer: { lineStyle: { color: '#566074' } },
      formatter: (items: { seriesName: string; value: [number, number]; color: string }[]) => {
        const rows = items.filter(it => !it.seriesName.endsWith(RAW));
        if (!rows.length) return '';
        return `x ${rows[0].value[0]}<br/>` + rows.map(it => `<span style="color:${it.color}">●</span> ${echarts.format.encodeHTML(it.seriesName)}&nbsp;&nbsp;<b>${fmt(it.value[1])}</b>`).join('<br/>');
      },
    },
    brush: p.onSelect ? { xAxisIndex: 0, brushType: 'lineX', brushMode: 'single', transformable: false, brushStyle: { color: 'rgba(91,141,239,0.2)', borderColor: '#5b8def' } } : undefined,
    toolbox: { show: false },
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
    const ro = new ResizeObserver(() => c.resize());
    ro.observe(node);
    c.on('brushEnd', (e: unknown) => {
      const area = (e as { areas?: { coordRange?: number[]; range?: number[] }[] }).areas?.[0];
      let r = area?.coordRange;
      if (!r && area?.range) r = area.range.map(px => c.convertFromPixel({ xAxisIndex: 0 }, px) as unknown as number);
      if (r?.length === 2 && r.every(Number.isFinite) && onSelect.current) {
        const a = Math.min(r[0], r[1]);
        const b = Math.max(r[0], r[1]);
        // These are values of the selected axis, not integer logging steps.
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
      if (selectable) c.dispatchAction({ type: 'takeGlobalCursor', key: 'brush', brushOption: { brushType: 'lineX', brushMode: 'single' } });
    };
    if (dragging.current) pending.current = apply;
    else apply();
  }, [props.series, props.smooth, props.marks, props.selection, props.digits, selectable]);

  return <div ref={el} style={{ height: props.height }} />;
});
