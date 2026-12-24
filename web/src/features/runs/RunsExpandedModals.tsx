import { useMemo, type MutableRefObject } from 'react';
import { ArrowUpRight, EyeOff, X } from 'lucide-react';
import type { Run, XAxis } from '../../lib/api';
import type { TooltipMode } from '../../lib/types';
import type { HoverSyncBus } from '../../lib/chartSync';
import { formatCompactNumber } from '../../lib/colors';
import { useI18n } from '../../lib/i18n';
import { seriesToCsv, vizPanelToCsv, type CustomVizPanel } from '../../lib/panelBank';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import {
  ResizableTableHead,
  Table,
  TableBody,
  TableCell,
  TableColGroup,
  TableHeader,
  TableRow,
  TableSpacerCell,
  TableSpacerHead,
  useResizableColumns,
  type ColumnSpec,
} from '../../components/ui/table';
import { NotebookChart, type NotebookChartHandle } from '../../components/notebook/NotebookChart';
import { ScalarBarChart, type PanelChartHandle } from '../../components/notebook/PanelCharts';
import { OpenInTabButton } from '../../components/notebook/OpenInTabButton';
import type { MetricScope } from './useWorkspaceMetrics';
import { ExportButtonGroup, RunsVizPanelBody } from './RunsVizPanel';
import {
  downloadCsvFile,
  type BuiltLineChartView,
  type ExpandedMetricInfo,
  type PendingDelete,
  type RenameSectionState,
} from './runsViewTypes';

export interface ExpandedMetricPanelBodyProps {
  evidence: boolean;
  expandedMetric: ExpandedMetricInfo;
  view: BuiltLineChartView;
  expandedScope?: MetricScope;
  focus: boolean;
  smoothing: number;
  metricError: string | null;
  loadingMetrics: boolean;
  theme: 'light' | 'dark';
  tooltipMode: TooltipMode;
  hoverBus: HoverSyncBus;
  panelRange: (axis: XAxis) => [number, number] | null;
  runColorMap: Map<string, string>;
  runLabelMap: Map<string, string>;
  clickedStepJump: { step: number; runId?: string } | null;
  hasSampleTables: boolean;
  expandedChartHandleRef: MutableRefObject<NotebookChartHandle | null>;
  expandedBarHandleRef: MutableRefObject<PanelChartHandle | null>;
  onClose: () => void;
  onClearClickedStepJump: () => void;
  onSetClickedStepJump: (jump: { step: number; runId?: string }) => void;
  onOpenRolloutsAt?: (opts: { runId?: string | null; step?: number | null; rolloutTab?: 'traces' | 'samples' | null }) => void;
  onOpenRunPage?: (runId: string) => void;
  onInspectRun: (runId: string) => void;
  onLegendClick: (runId: string, event: React.MouseEvent) => void;
}

export function ExpandedMetricPanelBody({
  evidence,
  expandedMetric,
  view,
  expandedScope,
  focus,
  smoothing,
  metricError,
  loadingMetrics,
  theme,
  tooltipMode,
  hoverBus,
  panelRange,
  runColorMap,
  runLabelMap,
  clickedStepJump,
  hasSampleTables,
  expandedChartHandleRef,
  expandedBarHandleRef,
  onClose,
  onClearClickedStepJump,
  onSetClickedStepJump,
  onOpenRolloutsAt,
  onOpenRunPage,
  onInspectRun,
  onLegendClick,
}: ExpandedMetricPanelBodyProps) {
  const { locale, t } = useI18n();
  const zh = locale === 'zh-CN';
  const summaryColSpecs = useMemo<ColumnSpec[]>(
    () => [
      { id: 'run', defaultWidth: 240, minWidth: 110, maxWidth: 800 },
      { id: 'axis', defaultWidth: 110, minWidth: 72, maxWidth: 320 },
      { id: 'points', defaultWidth: 120, minWidth: 80, maxWidth: 320 },
      { id: 'min', defaultWidth: 110, minWidth: 76, maxWidth: 320 },
      { id: 'mean', defaultWidth: 120, minWidth: 76, maxWidth: 320 },
      { id: 'max', defaultWidth: 110, minWidth: 76, maxWidth: 320 },
    ],
    [],
  );
  const summaryResize = useResizableColumns(summaryColSpecs, 'metrics:expanded-summary');
  const chartHeight = focus ? 520 : 360;
  const hasChartData = view.isBar
    ? view.barItems.length > 0
    : view.chartSeries.length > 0 || view.bandSeries.length > 0;
  const showInitialLoading = !hasChartData && (view.pending || loadingMetrics);

  return (
    <>
      <DialogHeader className="px-6 py-3.5">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <DialogTitle className="truncate font-mono-num text-base">{expandedMetric.title}</DialogTitle>
            <DialogDescription className="mt-0.5 font-mono-num">
              {expandedMetric.panel?.x_metric || view.xLabel} · {(expandedMetric.panel?.smooth ?? smoothing).toFixed(2)} · {view.isBar ? t('metrics.chartMode.bar') : view.logY ? (zh ? '对数' : 'Log') : (zh ? '线性' : 'Linear')}
            </DialogDescription>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {clickedStepJump && onOpenRolloutsAt && (
              <Button
                size="sm"
                variant="outline"
                className="h-8"
                onClick={() => {
                  const step = clickedStepJump.step;
                  onClose();
                  onClearClickedStepJump();
                  onOpenRolloutsAt({
                    step, runId: clickedStepJump.runId,
                    rolloutTab: hasSampleTables ? 'samples' : 'traces',
                  });
                }}
              >
                <span>{t(hasSampleTables ? 'metrics.inspectSamplesAtStep' : 'metrics.inspectRolloutsAtStep', { step: clickedStepJump.step })}</span>
                <ArrowUpRight className="h-3.5 w-3.5" />
              </Button>
            )}
            <ExportButtonGroup
              pngTitle={t('metrics.exportPng')}
              csvTitle={t('metrics.exportCsv')}
              onPng={() =>
                view.isBar
                  ? expandedBarHandleRef.current?.exportPng(expandedMetric.title)
                  : expandedChartHandleRef.current?.exportPng(expandedMetric.title)
              }
              onCsv={() => downloadCsvFile(expandedMetric.title, seriesToCsv(view.chartSeries, view.bandSeries, view.xLabel))}
            />
            {!evidence && <OpenInTabButton
              separated
              target={
                expandedMetric.kind === 'logged'
                  ? { kind: 'panel', panel: 'logged', id: expandedMetric.metricKey }
                  : { kind: 'panel', panel: 'custom', id: expandedMetric.panelId }
              }
              title={expandedMetric.title}
              onOpened={onClose}
            />}
          </div>
        </div>
      </DialogHeader>
      <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
        {metricError && <p role="alert" className="text-xs text-[var(--status-err)]">{metricError}</p>}
        {showInitialLoading ? (
          <div
            role="status"
            style={{ height: chartHeight }}
            className="flex items-center justify-center rounded-lg bg-[var(--bg-subtle)]/70 text-xs text-[var(--ink-muted)]"
          >
            {t('common.loading')}
          </div>
        ) : view.isBar ? (
          <ScalarBarChart
            items={view.barItems}
            height={chartHeight}
            theme={theme}
            handleRef={expandedBarHandleRef}
            onInspectRun={rid => {
              onClose();
              if (onOpenRunPage) onOpenRunPage(rid);
              else onInspectRun(rid);
            }}
          />
        ) : (
          <NotebookChart
            series={view.chartSeries}
            bandSeries={view.bandSeries}
            height={chartHeight}
            theme={theme}
            logX={view.logX}
            logY={view.logY}
            ignoreOutliers={view.ignoreOutliers}
            xMin={view.xMin}
            xMax={view.xMax}
            yMin={view.yMin}
            yMax={view.yMax}
            chartStyle={view.chartStyle}
            showLegend
            legendPosition={view.legendPosition}
            maxLegendItems={0}
            fontSize={view.fontSize}
            enableZoom
            brushRange={expandedMetric.panel?.x_metric ? null : panelRange(expandedMetric.spec.axis)}
            hoverBus={hoverBus}
            onLegendClick={onLegendClick}
            tooltipMode={tooltipMode}
            xAxisFormat={view.xAxisFormat}
            xLabel={view.xLabel}
            yLabel={view.yLabel}
            handleRef={expandedChartHandleRef}
            onPointClick={
              onOpenRolloutsAt && !expandedMetric.panel?.x_metric && (expandedMetric.spec.axis === 'step' || expandedMetric.spec.axis === 'defined')
                ? info => {
                    const targetStep =
                      info.step !== undefined && Number.isInteger(info.step) && info.step >= 0
                        ? info.step
                        : expandedMetric.spec.axis === 'step' && Number.isInteger(info.x) && info.x >= 0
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

        <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)]">
          <Table className="table-fixed" style={summaryResize.tableStyle}>
            <TableColGroup columns={summaryColSpecs} widths={summaryResize.widths} />
            <TableHeader>
              <TableRow>
                <ResizableTableHead colId="run" resize={summaryResize}>{zh ? '实验' : 'Run'}</ResizableTableHead>
                <ResizableTableHead colId="axis" resize={summaryResize}>{zh ? '横轴' : 'Axis'}</ResizableTableHead>
                <ResizableTableHead colId="points" resize={summaryResize}>{zh ? '点数' : 'Points'}</ResizableTableHead>
                <ResizableTableHead colId="min" resize={summaryResize}>{t('metrics.agg.min')}</ResizableTableHead>
                <ResizableTableHead colId="mean" resize={summaryResize}>{t('metrics.agg.mean')}</ResizableTableHead>
                <ResizableTableHead colId="max" resize={summaryResize}>{t('metrics.agg.max')}</ResizableTableHead>
                <TableSpacerHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {expandedMetric.keys.flatMap(mk =>
                (expandedScope?.series.get(mk) ?? []).map(s => (
                  <TableRow key={`${s.run_id}:${mk}`}>
                    <TableCell className="font-medium">
                      <button
                        type="button"
                        onClick={() => {
                          onClose();
                          if (onOpenRunPage) onOpenRunPage(s.run_id);
                          else onInspectRun(s.run_id);
                        }}
                        title={runLabelMap.get(s.run_id) ?? s.run_id}
                        className="flex w-full min-w-0 items-center gap-1.5 cursor-pointer"
                      >
                        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: runColorMap.get(s.run_id) ?? '#2563eb' }} />
                        <span className="min-w-0 truncate">{runLabelMap.get(s.run_id) ?? s.run_id}</span>
                      </button>
                    </TableCell>
                    <TableCell className="truncate font-mono-num text-xs text-[var(--ink-secondary)]">
                      {expandedMetric.spec.axis === 'defined'
                        ? (expandedScope?.axes[s.run_id]?.[mk]?.replace(/^_step$/, t('metrics.axis.step')) || t('metrics.axis.step'))
                        : t(`metrics.axis.${expandedMetric.spec.axis}` as const)}
                      {evidence && s.points.length === 1 && <span title={String(s.points[0].record_id)}> {s.points[0].step}</span>}
                    </TableCell>
                    <TableCell className="truncate font-mono-num text-xs">{s.points.length} / {s.original_count}</TableCell>
                    <TableCell className="truncate font-mono-num text-xs">{formatCompactNumber(s.statistics.min, 5)}</TableCell>
                    <TableCell className="truncate font-mono-num text-xs font-medium">{formatCompactNumber(s.statistics.mean, 6)}</TableCell>
                    <TableCell className="truncate font-mono-num text-xs">{formatCompactNumber(s.statistics.max, 5)}</TableCell>
                    <TableSpacerCell />
                  </TableRow>
                )),
              )}
            </TableBody>
          </Table>
        </div>
      </div>
    </>
  );
}

export interface ExpandedVizPanelBodyProps {
  panel: CustomVizPanel;
  runs: Run[];
  runColorMap: Map<string, string>;
  focus: boolean;
  theme: 'light' | 'dark';
  showLegend: boolean;
  expandedVizHandleRef: MutableRefObject<PanelChartHandle | null>;
  onClose: () => void;
  onInspectRun: (runId: string) => void;
}

export function ExpandedVizPanelBody({
  panel,
  runs,
  runColorMap,
  focus,
  theme,
  showLegend,
  expandedVizHandleRef,
  onClose,
  onInspectRun,
}: ExpandedVizPanelBodyProps) {
  const { locale, t } = useI18n();
  const zh = locale === 'zh-CN';
  const kindLabels: Record<string, string> = {
    scatter: t('metrics.tabScatter'),
    bar: t('metrics.tabBar'),
    parallel: t('metrics.tabParallel'),
    pie: t('metrics.tabPie'),
    histogram: t('metrics.tabHistogram'),
    boxplot: t('metrics.tabBoxplot'),
    heatmap: t('metrics.tabHeatmap'),
    radar: t('metrics.tabRadar'),
    importance: t('metrics.tabImportance'),
  };

  return (
    <>
      <DialogHeader className="px-6 py-3.5">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <DialogTitle className="truncate text-base">{panel.title}</DialogTitle>
            <DialogDescription className="mt-0.5">
              {kindLabels[panel.kind] ?? panel.kind} · {zh ? `${runs.length} 个实验` : `${runs.length} runs`}
            </DialogDescription>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <ExportButtonGroup
              pngTitle={t('metrics.exportPng')}
              csvTitle={t('metrics.exportCsv')}
              onPng={() => expandedVizHandleRef.current?.exportPng(panel.title)}
              onCsv={() => downloadCsvFile(panel.title, vizPanelToCsv(panel, runs))}
            />
            <OpenInTabButton
              separated
              target={{ kind: 'panel', panel: 'viz', id: panel.id }}
              title={panel.title}
              onOpened={onClose}
            />
          </div>
        </div>
      </DialogHeader>
      <div className="flex-1 overflow-y-auto px-6 py-5">
        <RunsVizPanelBody
          panel={panel}
          runs={runs}
          runColorMap={runColorMap}
          height={focus ? 560 : 420}
          theme={theme}
          showLegend={showLegend}
          maxLegendItems={0}
          handleRef={expandedVizHandleRef}
          onInspectRun={onInspectRun}
        />
      </div>
    </>
  );
}

export interface RunsSectionDialogsProps {
  renameSectionState: RenameSectionState | null;
  onChangeRenameSectionState: (next: RenameSectionState | null) => void;
  onSubmitRenameSection: (oldName: string, newName: string) => void;
  newSectionOpen: boolean;
  onChangeNewSectionOpen: (open: boolean) => void;
  newSectionDraft: string;
  onChangeNewSectionDraft: (value: string) => void;
  onSubmitNewSection: (name: string) => void;
  pendingDelete: PendingDelete | null;
  onChangePendingDelete: (next: PendingDelete | null) => void;
  onConfirmDelete: () => void;
  hiddenUndo: { key: string; title: string } | null;
  onRestoreHiddenMetric: (key: string) => void;
  onDismissHiddenUndo: () => void;
}

export function RunsSectionDialogs({
  renameSectionState,
  onChangeRenameSectionState,
  onSubmitRenameSection,
  newSectionOpen,
  onChangeNewSectionOpen,
  newSectionDraft,
  onChangeNewSectionDraft,
  onSubmitNewSection,
  pendingDelete,
  onChangePendingDelete,
  onConfirmDelete,
  hiddenUndo,
  onRestoreHiddenMetric,
  onDismissHiddenUndo,
}: RunsSectionDialogsProps) {
  const { t } = useI18n();

  return (
    <>
      {/* Rename Custom Metric Section Dialog */}
      <Dialog open={renameSectionState !== null} onOpenChange={open => { if (!open) onChangeRenameSectionState(null); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t('metrics.renameSection')}</DialogTitle>
          </DialogHeader>
          {renameSectionState && (
            <form
              onSubmit={e => {
                e.preventDefault();
                onSubmitRenameSection(renameSectionState.from, renameSectionState.draft);
                onChangeRenameSectionState(null);
              }}
              className="space-y-4 p-6"
            >
              <Input
                value={renameSectionState.draft}
                onChange={e => onChangeRenameSectionState({ ...renameSectionState, draft: e.target.value })}
                placeholder={t('metrics.newSectionPlaceholder')}
                required
                autoFocus
              />
              <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" onClick={() => onChangeRenameSectionState(null)}>{t('common.cancel')}</Button>
                <Button
                  type="submit"
                  disabled={!renameSectionState.draft.trim() || renameSectionState.draft.trim() === renameSectionState.from}
                >
                  {t('common.save')}
                </Button>
              </div>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* New Custom Metric Section Dialog */}
      <Dialog open={newSectionOpen} onOpenChange={onChangeNewSectionOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t('metrics.newSectionTitle')}</DialogTitle>
          </DialogHeader>
          <form
            onSubmit={e => {
              e.preventDefault();
              const name = newSectionDraft.trim();
              if (!name) return;
              onSubmitNewSection(name);
              onChangeNewSectionDraft('');
              onChangeNewSectionOpen(false);
            }}
            className="space-y-4 p-6"
          >
            <Input
              value={newSectionDraft}
              onChange={e => onChangeNewSectionDraft(e.target.value)}
              placeholder={t('metrics.newSectionPlaceholder')}
              required
              autoFocus
            />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => onChangeNewSectionOpen(false)}>{t('common.cancel')}</Button>
              <Button type="submit" disabled={!newSectionDraft.trim()}>{t('common.create')}</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Dialog (prevents accidental 1-click loss) */}
      <Dialog open={pendingDelete !== null} onOpenChange={open => { if (!open) onChangePendingDelete(null); }}>
        <DialogContent className="max-w-sm" onOpenAutoFocus={e => e.preventDefault()}>
          <DialogHeader>
            <DialogTitle>
              {pendingDelete?.kind === 'section'
                ? t('metrics.confirmDeleteSectionTitle')
                : pendingDelete?.kind === 'logged'
                ? t('metrics.confirmHidePanelTitle')
                : t('metrics.confirmDeletePanelTitle')}
            </DialogTitle>
          </DialogHeader>
          {pendingDelete && (
            <div className="space-y-4 p-6">
              <p className="text-sm leading-relaxed text-[var(--ink-secondary)]">
                {pendingDelete.kind === 'section'
                  ? t('metrics.confirmDeleteSectionBody', { name: pendingDelete.name })
                  : pendingDelete.kind === 'logged'
                  ? t('metrics.confirmHideLoggedBody', { title: pendingDelete.title })
                  : t('metrics.confirmDeletePanelBody', { title: pendingDelete.title })}
              </p>
              <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" onClick={() => onChangePendingDelete(null)}>
                  {t('common.cancel')}
                </Button>
                <Button
                  type="button"
                  onClick={onConfirmDelete}
                  className={
                    pendingDelete.kind === 'logged'
                      ? undefined
                      : 'bg-[var(--status-error,#dc2626)] text-white hover:opacity-90'
                  }
                >
                  {pendingDelete.kind === 'logged' ? t('metrics.hide') : t('common.delete')}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {hiddenUndo && (
        <div
          role="status"
          className="fixed bottom-5 left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-2 pl-3.5 pr-2 text-xs text-[var(--ink-primary)] nb-animate-pop"
          style={{ boxShadow: 'var(--shadow-popover)' }}
        >
          <EyeOff className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          <span className="max-w-[260px] truncate">{t('metrics.panelHiddenToast', { title: hiddenUndo.title })}</span>
          <button
            type="button"
            onClick={() => onRestoreHiddenMetric(hiddenUndo.key)}
            className="rounded-md px-2 py-1 font-medium text-[var(--accent)] hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            {t('common.undo')}
          </button>
          <button
            type="button"
            onClick={onDismissHiddenUndo}
            aria-label={t('common.close')}
            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}
    </>
  );
}
