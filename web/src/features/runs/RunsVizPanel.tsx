import type { MutableRefObject } from 'react';
import { Download } from 'lucide-react';
import type { Run } from '../../lib/api';
import type { CustomVizPanel } from '../../lib/panelBank';
import {
  BarPanelChart,
  BoxPlotPanelChart,
  HeatmapPanelChart,
  HistogramPanelChart,
  ImportancePanelChart,
  ParallelCoordsChart,
  PiePanelChart,
  RadarPanelChart,
  ScatterPanelChart,
  type PanelChartHandle,
} from '../../components/notebook/PanelCharts';

export interface RunsVizPanelBodyProps {
  panel: CustomVizPanel;
  runs: Run[];
  runColorMap: Map<string, string>;
  height: number;
  theme: 'light' | 'dark';
  showLegend: boolean;
  maxLegendItems?: number;
  onOverflowLegendClick?: () => void;
  handleRef?: MutableRefObject<PanelChartHandle | null>;
  onInspectRun: (runId: string) => void;
}

export function RunsVizPanelBody({
  panel: vp,
  runs,
  runColorMap,
  height,
  theme,
  showLegend,
  maxLegendItems = 4,
  onOverflowLegendClick,
  handleRef,
  onInspectRun,
}: RunsVizPanelBodyProps) {
  switch (vp.kind) {
    case 'scatter':
      return (
        <ScatterPanelChart
          runs={runs}
          colorMap={runColorMap}
          xPath={vp.xPath}
          yPath={vp.yPath}
          colorPath={vp.colorPath}
          sizePath={vp.sizePath}
          logX={vp.logX}
          logY={vp.logY}
          showTrendline={vp.showTrendline}
          height={height}
          theme={theme}
          showLegend={showLegend}
          maxLegendItems={maxLegendItems}
          onOverflowLegendClick={onOverflowLegendClick}
          handleRef={handleRef}
          onInspectRun={onInspectRun}
        />
      );
    case 'bar':
      return (
        <BarPanelChart
          runs={runs}
          colorMap={runColorMap}
          yPath={vp.yPath}
          orientation={vp.orientation ?? 'horizontal'}
          groupBy={vp.groupBy}
          sort={vp.sort ?? 'desc'}
          height={height}
          theme={theme}
          handleRef={handleRef}
          onInspectRun={onInspectRun}
        />
      );
    case 'parallel':
      return (
        <ParallelCoordsChart
          runs={runs}
          dimensions={vp.dimensions}
          colorPath={vp.colorPath}
          height={height}
          theme={theme}
          handleRef={handleRef}
        />
      );
    case 'pie':
      return (
        <PiePanelChart
          runs={runs}
          colorMap={runColorMap}
          mode={vp.mode}
          groupBy={vp.groupBy}
          valuePath={vp.valuePath}
          donut={vp.donut ?? true}
          height={height}
          theme={theme}
          handleRef={handleRef}
          onInspectRun={onInspectRun}
        />
      );
    case 'histogram':
      return (
        <HistogramPanelChart
          runs={runs}
          valuePath={vp.valuePath}
          bins={vp.bins}
          height={height}
          theme={theme}
          handleRef={handleRef}
        />
      );
    case 'boxplot':
      return (
        <BoxPlotPanelChart
          runs={runs}
          valuePath={vp.valuePath}
          groupBy={vp.groupBy}
          height={height}
          theme={theme}
          handleRef={handleRef}
        />
      );
    case 'heatmap':
      return (
        <HeatmapPanelChart
          runs={runs}
          xPath={vp.xPath}
          yPath={vp.yPath}
          valuePath={vp.valuePath}
          height={height}
          theme={theme}
          handleRef={handleRef}
        />
      );
    case 'radar':
      return (
        <RadarPanelChart
          runs={runs}
          colorMap={runColorMap}
          metricPaths={vp.metricPaths}
          normalize={vp.normalize ?? true}
          height={height}
          theme={theme}
          handleRef={handleRef}
        />
      );
    case 'importance':
      return (
        <ImportancePanelChart
          runs={runs}
          targetPath={vp.targetPath}
          method={vp.method ?? 'pearson'}
          height={height}
          theme={theme}
          handleRef={handleRef}
        />
      );
  }
}

/** Compact segmented export control used in expanded-panel popups (no close/settings chrome). */
export function ExportButtonGroup({
  onPng,
  onCsv,
  pngTitle,
  csvTitle,
}: {
  onPng: () => void;
  onCsv: () => void;
  pngTitle: string;
  csvTitle: string;
}) {
  const segment =
    'inline-flex h-full items-center px-2.5 transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer';
  return (
    <div className="inline-flex h-8 items-center overflow-hidden rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] text-xs font-medium text-[var(--ink-secondary)] shadow-xs">
      <span className="inline-flex h-full items-center pl-2.5 pr-0.5 text-[var(--ink-muted)]" aria-hidden>
        <Download className="h-3.5 w-3.5" />
      </span>
      <button type="button" onClick={onPng} title={pngTitle} className={segment}>
        PNG
      </button>
      <span className="h-4 w-px bg-[var(--border-subtle)]" aria-hidden />
      <button type="button" onClick={onCsv} title={csvTitle} className={segment}>
        CSV
      </button>
    </div>
  );
}
