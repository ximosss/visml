import { AlertTriangle, Download, GripVertical, Maximize2, Settings2, Trash2 } from 'lucide-react';
import type { LayoutPanel, Run, XAxis } from '../../lib/api';
import type { TooltipMode } from '../../lib/extendedTypes';
import type { CrosshairSyncBus, HoverSyncBus } from '../../lib/chartSync';
import { seriesToCsv, vizPanelToCsv, type CustomVizPanel } from '../../lib/panelBank';
import type { DragItem, planDrop } from '../../lib/sectionPages';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../../components/ui/badge';
import { NotebookChart } from '../../components/notebook/NotebookChart';
import { ScalarBarChart } from '../../components/notebook/PanelCharts';
import type { PanelEditorMode } from '../../components/notebook/PanelEditorDialog';
import { OpenInTabButton } from '../../components/notebook/OpenInTabButton';
import type { PanelQuery } from './useWorkspaceMetrics';
import { RunsVizPanelBody } from './RunsVizPanel';
import {
  downloadCsvFile,
  type BuiltLineChartView,
  type ExpandedMetricTarget,
  type PendingDelete,
} from './runsViewTypes';

export interface RunsVizPanelCardProps {
  panel: CustomVizPanel;
  sectionName: string;
  runs: Run[];
  runColorMap: Map<string, string>;
  theme: 'light' | 'dark';
  showLegend: boolean;
  onSetDragItem: (item: DragItem | null) => void;
  onEndDrag: () => void;
  onDrop: (section: string, target?: Parameters<typeof planDrop>[2]) => void;
  onSetPanelEditorMode: (mode: PanelEditorMode) => void;
  onSetExpandedVizPanel: (panel: CustomVizPanel) => void;
  onSetPendingDelete: (next: PendingDelete) => void;
  onInspectRun: (runId: string) => void;
}

export function RunsVizPanelCard({
  panel: vp,
  sectionName,
  runs,
  runColorMap,
  theme,
  showLegend,
  onSetDragItem,
  onEndDrag,
  onDrop,
  onSetPanelEditorMode,
  onSetExpandedVizPanel,
  onSetPendingDelete,
  onInspectRun,
}: RunsVizPanelCardProps) {
  const { t } = useI18n();
  return (
    <div
      onDragOver={e => e.preventDefault()}
      onDrop={e => {
        e.stopPropagation();
        onDrop(sectionName, { kind: 'viz', id: vp.id });
      }}
      className="group relative flex min-w-0 flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 transition-colors hover:border-[var(--border-default)]"
      style={{ boxShadow: 'var(--shadow-card)' }}
    >
      <div
        draggable
        onDragStart={e => {
          e.stopPropagation();
          onSetDragItem({ kind: 'viz', id: vp.id, fromSection: sectionName });
        }}
        onDragEnd={onEndDrag}
        className="relative mb-1.5 flex min-h-[24px] select-none cursor-grab items-center justify-between gap-2 transition-[padding] duration-150 group-hover:pr-[152px] group-has-[:focus-visible]:pr-[152px] active:cursor-grabbing"
      >
        <div className="flex min-w-0 items-center gap-1">
          <GripVertical className="absolute -left-3 top-1/2 h-3 w-3 -translate-y-1/2 text-[var(--ink-muted)] opacity-0 transition-opacity group-hover:opacity-65" />
          <span className="truncate text-sm font-medium text-[var(--ink-primary)]" title={vp.title}>
            {vp.title}
          </span>
        </div>
      </div>
      <div className="pointer-events-none absolute right-2.5 top-2.5 z-10 flex select-none items-center gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1 py-0.5 opacity-0 shadow-xs transition-opacity duration-150 group-has-[:focus-visible]:pointer-events-auto group-has-[:focus-visible]:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
        <button
          type="button"
          onClick={() => onSetPanelEditorMode({ kind: 'edit-viz', panel: vp, section: sectionName })}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
          title={t('metrics.panelSettings')}
        >
          <Settings2 className="h-3.5 w-3.5" strokeWidth={1.6} />
        </button>
        <button
          type="button"
          onClick={() => downloadCsvFile(vp.title, vizPanelToCsv(vp, runs))}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
          title={t('metrics.exportCsv')}
        >
          <Download className="h-3.5 w-3.5" strokeWidth={1.6} />
        </button>
        <OpenInTabButton variant="icon" target={{ kind: 'panel', panel: 'viz', id: vp.id }} title={vp.title} />
        <button
          type="button"
          onClick={() => onSetExpandedVizPanel(vp)}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
          title={t('metrics.expandChart')}
        >
          <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.6} />
        </button>
        <button
          type="button"
          onClick={() => onSetPendingDelete({ kind: 'viz', id: vp.id, title: vp.title })}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-error)] cursor-pointer"
          title={t('common.delete')}
        >
          <Trash2 className="h-3.5 w-3.5" strokeWidth={1.6} />
        </button>
      </div>
      <div className="w-full min-w-0">
        <RunsVizPanelBody
          panel={vp}
          runs={runs}
          runColorMap={runColorMap}
          height={vp.kind === 'parallel' || vp.kind === 'heatmap' || vp.kind === 'radar' ? 216 : 184}
          theme={theme}
          showLegend={showLegend}
          maxLegendItems={4}
          onOverflowLegendClick={() => onSetExpandedVizPanel(vp)}
          onInspectRun={onInspectRun}
        />
      </div>
    </div>
  );
}

export type LineCardItem =
  | { kind: 'custom-line'; cardKey: string; id: string; panel: LayoutPanel; keys: string[]; title: string; tooltipTitle: string; allowSeedBand: false }
  | { kind: 'logged'; cardKey: string; id: string; panel: LayoutPanel | undefined; keys: string[]; title: string; tooltipTitle: string; allowSeedBand: true };

export interface RunsLinePanelCardProps {
  card: LineCardItem;
  sectionName: string;
  spec: PanelQuery;
  view: BuiltLineChartView;
  relativeTime: boolean;
  theme: 'light' | 'dark';
  syncCrosshair: boolean;
  tooltipMode: TooltipMode;
  crosshairBus: CrosshairSyncBus;
  hoverBus: HoverSyncBus;
  panelRange: (axis: XAxis) => [number, number] | null;
  onSetDragItem: (item: DragItem | null) => void;
  onEndDrag: () => void;
  onDrop: (section: string, target?: Parameters<typeof planDrop>[2]) => void;
  onSetPanelEditorMode: (mode: PanelEditorMode) => void;
  onSetExpandedTarget: (target: ExpandedMetricTarget) => void;
  onSetPendingDelete: (next: PendingDelete) => void;
  onLegendClick: (runId: string, event: React.MouseEvent) => void;
  onInspectRun: (runId: string) => void;
  onSetClickedStepJump: (jump: { step: number; runId?: string }) => void;
  hasRolloutsAction: boolean;
}

export function RunsLinePanelCard({
  card,
  sectionName,
  spec,
  view,
  relativeTime,
  theme,
  syncCrosshair,
  tooltipMode,
  crosshairBus,
  hoverBus,
  panelRange,
  onSetDragItem,
  onEndDrag,
  onDrop,
  onSetPanelEditorMode,
  onSetExpandedTarget,
  onSetPendingDelete,
  onLegendClick,
  onInspectRun,
  onSetClickedStepJump,
  hasRolloutsAction,
}: RunsLinePanelCardProps) {
  const { t } = useI18n();
  const syncGrp = card.panel?.x_metric
    ? `metric:${card.panel.x_metric}`
    : `${spec.axis}:${relativeTime ? 'rel' : 'abs'}`;
  const openExpand = () =>
    onSetExpandedTarget(
      card.kind === 'custom-line'
        ? { kind: 'custom', panelId: card.id, section: sectionName }
        : { kind: 'logged', metricKey: card.id, section: sectionName },
    );

  return (
    <div
      onDragOver={e => e.preventDefault()}
      onDrop={e => {
        e.stopPropagation();
        if (card.kind === 'custom-line') onDrop(sectionName, { kind: 'custom-line', id: card.id });
        else onDrop(sectionName, { kind: 'metric', id: card.id });
      }}
      className="group relative flex min-w-0 flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 transition-colors hover:border-[var(--border-default)]"
      style={{ boxShadow: 'var(--shadow-card)' }}
    >
      <div
        draggable
        onDragStart={e => {
          e.stopPropagation();
          onSetDragItem(
            card.kind === 'custom-line'
              ? { kind: 'custom-line', id: card.id, fromSection: sectionName }
              : { kind: 'metric', key: card.id, fromSection: sectionName },
          );
        }}
        onDragEnd={onEndDrag}
        className="relative mb-1.5 flex min-h-[24px] select-none cursor-grab items-center justify-between gap-2 transition-[padding] duration-150 group-hover:pr-[152px] group-has-[:focus-visible]:pr-[152px] active:cursor-grabbing"
      >
        <div className="flex min-w-0 items-center gap-1">
          <GripVertical className="absolute -left-3 top-1/2 h-3 w-3 -translate-y-1/2 text-[var(--ink-muted)] opacity-0 transition-opacity group-hover:opacity-65" />
          <span className="truncate text-sm font-medium text-[var(--ink-primary)]" title={card.tooltipTitle}>
            {card.title}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {view.hasNaN && (
            <span
              className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 font-mono-num text-xs"
              style={{ background: 'var(--status-warn-soft)', color: 'var(--status-warn)' }}
            >
              <AlertTriangle className="h-3 w-3" />NaN
            </span>
          )}
          {view.logY && !view.isBar && <Badge variant="neutral">{t('metrics.logY')}</Badge>}
        </div>
      </div>

      <div className="pointer-events-none absolute right-2.5 top-2.5 z-10 flex select-none items-center gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1 py-0.5 opacity-0 shadow-xs transition-opacity duration-150 group-has-[:focus-visible]:pointer-events-auto group-has-[:focus-visible]:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
        <button
          type="button"
          onClick={() =>
            onSetPanelEditorMode(
              card.kind === 'custom-line'
                ? { kind: 'edit-custom-line', panel: card.panel, section: sectionName }
                : { kind: 'edit-logged', metricKey: card.id, panel: card.panel, section: sectionName },
            )
          }
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
          title={t('metrics.panelSettings')}
        >
          <Settings2 className="h-3.5 w-3.5" strokeWidth={1.6} />
        </button>
        <button
          type="button"
          onClick={() => downloadCsvFile(card.title, seriesToCsv(view.chartSeries, view.bandSeries, view.xLabel))}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
          title={t('metrics.exportCsv')}
        >
          <Download className="h-3.5 w-3.5" strokeWidth={1.6} />
        </button>
        <OpenInTabButton
          variant="icon"
          target={{ kind: 'panel', panel: card.kind === 'custom-line' ? 'custom' : 'logged', id: card.id }}
          title={card.title}
        />
        <button
          type="button"
          onClick={openExpand}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
          title={t('metrics.expandChart')}
        >
          <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.6} />
        </button>
        <button
          type="button"
          onClick={() => onSetPendingDelete({ kind: card.kind, id: card.id, title: card.title })}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-error)] cursor-pointer"
          title={card.kind === 'logged' ? t('metrics.hidePanel') : t('common.delete')}
        >
          <Trash2 className="h-3.5 w-3.5" strokeWidth={1.6} />
        </button>
      </div>

      {view.pending && view.chartSeries.length === 0 && view.bandSeries.length === 0 ? (
        <div className="h-[208px] animate-pulse rounded-lg bg-[var(--bg-subtle)]" />
      ) : view.chartSeries.length === 0 && view.bandSeries.length === 0 ? (
        <div className="flex h-[184px] items-center justify-center rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-canvas)]/40 px-3 text-center text-xs text-[var(--ink-muted)]">
          {t('metrics.noPointsInSelection')}
        </div>
      ) : view.isBar ? (
        <ScalarBarChart items={view.barItems} height={184} theme={theme} onInspectRun={onInspectRun} />
      ) : (
        <NotebookChart
          series={view.chartSeries}
          bandSeries={view.bandSeries}
          height={184}
          theme={theme}
          logX={view.logX}
          logY={view.logY}
          ignoreOutliers={view.ignoreOutliers}
          xMin={view.xMin}
          xMax={view.xMax}
          yMin={view.yMin}
          yMax={view.yMax}
          chartStyle={view.chartStyle}
          showLegend={view.showLegend}
          legendPosition={view.legendPosition}
          maxLegendItems={4}
          onOverflowLegendClick={openExpand}
          fontSize={view.fontSize}
          brushRange={card.panel?.x_metric ? null : panelRange(spec.axis)}
          syncBus={syncCrosshair ? crosshairBus : null}
          syncGroup={syncGrp}
          hoverBus={hoverBus}
          onLegendClick={onLegendClick}
          tooltipMode={tooltipMode}
          xAxisFormat={view.xAxisFormat}
          xLabel={view.xLabel}
          yLabel={view.yLabel}
          onPointClick={
            hasRolloutsAction && !card.panel?.x_metric && (spec.axis === 'step' || spec.axis === 'defined')
              ? info => {
                  const targetStep =
                    info.step !== undefined && Number.isInteger(info.step) && info.step >= 0
                      ? info.step
                      : spec.axis === 'step' && Number.isInteger(info.x) && info.x >= 0
                      ? info.x
                      : null;
                  if (targetStep !== null) {
                    onSetClickedStepJump({ step: targetStep, runId: info.runId });
                  }
                }
              : undefined
          }
        />
      )}
    </div>
  );
}
