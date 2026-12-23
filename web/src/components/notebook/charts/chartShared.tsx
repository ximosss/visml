import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';
import { useI18n } from '../../../lib/i18n';

export function cssVar(name: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

export interface PanelChartHandle {
  exportPng: (filename?: string) => void;
}

export function useNotebookEChart(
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

export function PanelLegendStrip({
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

export function EmptyChartMessage({ text, height }: { text: string; height: number }) {
  return (
    <div
      className="flex items-center justify-center rounded-lg bg-[var(--bg-subtle)]/40 px-4 text-center text-xs text-[var(--ink-muted)]"
      style={{ height }}
    >
      {text}
    </div>
  );
}
