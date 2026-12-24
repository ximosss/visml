import type { Dispatch, SetStateAction } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  EyeOff,
  GalleryThumbnails,
  GripVertical,
  Pencil,
  Pin,
  Plus,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import type { Api, IndexingProgress, LayoutPanel, Metric, Run, TableCatalogEntry, TableRowRecord, XAxis } from '../../lib/api';
import type { TooltipMode } from '../../lib/types';
import type { CrosshairSyncBus, HoverSyncBus } from '../../lib/chartSync';
import { prettyMetricTitle } from '../../lib/lineChart';
import type { CustomVizPanel } from '../../lib/panelBank';
import type { DragItem, planDrop } from '../../lib/sectionPages';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Button } from '../../components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { cancelPageJumpBlurOnNavMouseDown, CompactPageJumper } from '../../components/ui/table';
import type { PanelEditorMode } from '../../components/notebook/PanelEditorDialog';
import { CollapsibleTableSection } from '../../components/notebook/DataTablePanel';
import type { PanelQuery } from './useWorkspaceMetrics';
import { RunsLinePanelCard, RunsVizPanelCard, type LineCardItem } from './RunsPanelCard';
import {
  prettyTableTitle,
  type BuiltLineChartView,
  type ExpandedMetricTarget,
  type PendingDelete,
  type RenameSectionState,
} from './runsViewTypes';

export interface SectionCardSliceView {
  current: {
    pageViz: CustomVizPanel[];
    pageCustomLines: LayoutPanel[];
    pageMetrics: Metric[];
    totalCards: number;
    totalPages: number;
    safePage: number;
    pageStart: number;
    pageEnd: number;
  };
}

export interface RunsSectionListProps {
  api: Api;
  projectId: string;
  runs: Run[];
  catalog: Metric[];
  catalogLoading?: boolean;
  indexingProgress?: IndexingProgress | null;
  selectedRunList: string[];
  selectedRunsObj: Run[];
  runColorMap: Map<string, string>;
  samplesRevision: number | string;
  theme: 'light' | 'dark';
  showLegend: boolean;
  syncCrosshair: boolean;
  tooltipMode: TooltipMode;
  relativeTime: boolean;
  gridClass: string;
  sectionPageSize: 6 | 8;
  loadingMetrics: boolean;
  layoutError: string | null;
  layoutConflict: boolean;
  metricError: string | null;
  queryError: string | null;
  aggregateError: string | null;
  onReloadLayout: () => void;
  onKeepLocalLayout: () => void;
  onRetryLayout: () => void;
  onRefreshMetrics: () => void;
  sections: [string, Metric[]][];
  numericMetricsCount: number;
  customPanelsCount: number;
  vizPanelsCount: number;
  summaryTableEntriesCount: number;
  sampleTableEntriesCount: number;
  customSectionNames: string[];
  naturalSectionNames: Set<string>;
  pinnedSections: string[];
  collapsedSections: Set<string>;
  hiddenMetrics: string[];
  autoPanels: Map<string, LayoutPanel>;
  sectionLinePanelsBySection: Map<string, LayoutPanel[]>;
  vizPanelsBySection: Map<string, CustomVizPanel[]>;
  summaryTablesBySection: Map<string, TableCatalogEntry[]>;
  sectionCardSlices: Map<string, SectionCardSliceView>;
  viewportActive: Set<string>;
  pickedSummaryRowIds: Set<string>;
  dragItem: DragItem | null;
  dragOverSection: string | null;
  crosshairBus: CrosshairSyncBus;
  hoverBus: HoverSyncBus;
  panelQuery: (panel: LayoutPanel | undefined, keys: string[], priority?: 0 | 1) => PanelQuery;
  panelRange: (axis: XAxis) => [number, number] | null;
  buildLineChartView: (
    panel: LayoutPanel | undefined,
    keys: string[],
    spec: PanelQuery,
    allowReplicateSeedBand?: boolean,
  ) => BuiltLineChartView;
  registerSectionNode: (sectionName: string, node: HTMLDivElement | null) => void;
  onExpandAllSections: () => void;
  onCollapseAllSections: () => void;
  onToggleSection: (sectionName: string) => void;
  onTogglePinSection: (sectionName: string) => void;
  onMoveSectionBy: (sectionName: string, delta: -1 | 1) => void;
  onOpenAddPanelDialog: (sectionName?: string) => void;
  onSetRenameSectionState: (state: RenameSectionState) => void;
  onSetPendingDelete: (next: PendingDelete) => void;
  onSetPanelEditorMode: (mode: PanelEditorMode) => void;
  onSetExpandedTarget: (target: ExpandedMetricTarget) => void;
  onSetExpandedVizPanel: (panel: CustomVizPanel) => void;
  onSetSectionPages: Dispatch<SetStateAction<Record<string, number>>>;
  onSetDragItem: (item: DragItem | null) => void;
  onSetDragOverSection: Dispatch<SetStateAction<string | null>>;
  onEndDrag: () => void;
  onDrop: (section: string, target?: Parameters<typeof planDrop>[2]) => void;
  onRestoreHiddenMetric: (metricKey: string) => void;
  onRestoreAllHiddenMetrics: () => void;
  onToggleSelectSummaryRow: (row: TableRowRecord) => void;
  onToggleSelectManySummaryRows: (rows: TableRowRecord[], select: boolean) => void;
  onCompareSummaryRows: (title: string, rows: TableRowRecord[]) => void;
  onMoveSummaryTableBy: (sectionName: string, key: string, delta: -1 | 1) => void;
  onLegendClick: (runId: string, event: React.MouseEvent) => void;
  onInspectRun: (runId: string) => void;
  onSetClickedStepJump: (jump: { step: number; runId?: string }) => void;
  onOpenRolloutsAt?: (opts: { runId?: string | null; step?: number | null; rolloutTab?: 'traces' | 'samples' | null }) => void;
}

export function RunsSectionList({
  api,
  projectId,
  runs,
  catalog,
  catalogLoading = false,
  indexingProgress = null,
  selectedRunList,
  selectedRunsObj,
  runColorMap,
  samplesRevision,
  theme,
  showLegend,
  syncCrosshair,
  tooltipMode,
  relativeTime,
  gridClass,
  sectionPageSize,
  loadingMetrics,
  layoutError,
  layoutConflict,
  metricError,
  queryError,
  aggregateError,
  onReloadLayout,
  onKeepLocalLayout,
  onRetryLayout,
  onRefreshMetrics,
  sections,
  numericMetricsCount,
  customPanelsCount,
  vizPanelsCount,
  summaryTableEntriesCount,
  sampleTableEntriesCount,
  customSectionNames,
  naturalSectionNames,
  pinnedSections,
  collapsedSections,
  hiddenMetrics,
  autoPanels,
  sectionLinePanelsBySection,
  vizPanelsBySection,
  summaryTablesBySection,
  sectionCardSlices,
  viewportActive,
  pickedSummaryRowIds,
  dragItem,
  dragOverSection,
  crosshairBus,
  hoverBus,
  panelQuery,
  panelRange,
  buildLineChartView,
  registerSectionNode,
  onExpandAllSections,
  onCollapseAllSections,
  onToggleSection,
  onTogglePinSection,
  onMoveSectionBy,
  onOpenAddPanelDialog,
  onSetRenameSectionState,
  onSetPendingDelete,
  onSetPanelEditorMode,
  onSetExpandedTarget,
  onSetExpandedVizPanel,
  onSetSectionPages,
  onSetDragItem,
  onSetDragOverSection,
  onEndDrag,
  onDrop,
  onRestoreHiddenMetric,
  onRestoreAllHiddenMetrics,
  onToggleSelectSummaryRow,
  onToggleSelectManySummaryRows,
  onCompareSummaryRows,
  onMoveSummaryTableBy,
  onLegendClick,
  onInspectRun,
  onSetClickedStepJump,
  onOpenRolloutsAt,
}: RunsSectionListProps) {
  const { t } = useI18n();
  const formatCompactCount = (n: number): string => {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
    return String(n);
  };
  const isCatalogIndexing =
    catalogLoading || Boolean(indexingProgress?.active && indexingProgress.phase === 'catalog');
  const isMaterializing =
    Boolean(indexingProgress?.active && indexingProgress.phase === 'materializing');
  const progressPct = (() => {
    if (!indexingProgress?.active) return null;
    if (indexingProgress.rows_total && indexingProgress.rows_total > 0) {
      return Math.min(100, Math.round((indexingProgress.rows_scanned / indexingProgress.rows_total) * 100));
    }
    if (indexingProgress.runs_total > 0) {
      return Math.min(100, Math.round((indexingProgress.runs_done / indexingProgress.runs_total) * 100));
    }
    return null;
  })();

  return (
    <>
      {isMaterializing && indexingProgress && (
        <div
          role="status"
          className="mb-3 flex items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs text-[var(--ink-secondary)]"
        >
          <span>
            {t('metrics.materializingBackground', {
              done: indexingProgress.runs_done,
              total: indexingProgress.runs_total,
            })}
          </span>
          {progressPct !== null && (
            <span className="tabular-nums text-[11px] text-[var(--ink-muted)]">{progressPct}%</span>
          )}
        </div>
      )}
      {layoutError && (
        <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 text-xs text-[var(--status-err)]">
          <span>{layoutError}</span>
          {layoutConflict ? (
            <>
              <Button size="sm" variant="outline" onClick={onReloadLayout}>
                {t('metrics.reloadRemote')}
              </Button>
              <Button size="sm" variant="outline" onClick={onKeepLocalLayout}>
                {t('metrics.keepLocal')}
              </Button>
            </>
          ) : (
            <Button size="sm" variant="outline" onClick={onRetryLayout}>
              {t('common.retry')}
            </Button>
          )}
        </div>
      )}
      {metricError && (
        <div role="alert" className="mb-3 flex items-center gap-2 text-xs text-[var(--status-err)]">
          {metricError}
          <Button size="sm" variant="outline" onClick={onRefreshMetrics}>{t('common.retry')}</Button>
        </div>
      )}
      {queryError && (
        <div className="mb-4 rounded-xl px-4 py-2.5 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
          {queryError}
        </div>
      )}
      {aggregateError && (
        <div className="mb-4 rounded-xl px-4 py-2.5 text-xs" style={{ background: 'var(--status-warn-soft)', color: 'var(--status-warn)' }}>
          {aggregateError}
        </div>
      )}

      {selectedRunList.length === 0 ? (
        <div className="py-16 text-center text-sm text-[var(--ink-muted)]">
          {t('metrics.selectRunHint')}
        </div>
      ) : sections.length === 0 && customPanelsCount === 0 && vizPanelsCount === 0 && summaryTableEntriesCount === 0 ? (
        isCatalogIndexing ? (
          <div
            role="status"
            aria-live="polite"
            className="mx-auto my-12 max-w-md rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-5 text-center shadow-xs"
          >
            <div className="text-sm font-medium text-[var(--ink-primary)]">
              {t('metrics.indexingCatalogTitle')}
            </div>
            {indexingProgress?.active && indexingProgress.runs_total > 0 && (
              <div className="mt-1.5 flex items-center justify-center gap-2 text-xs text-[var(--ink-secondary)] tabular-nums">
                <span>
                  {t('metrics.indexingCatalogRuns', {
                    done: indexingProgress.runs_done,
                    total: indexingProgress.runs_total,
                  })}
                </span>
                {indexingProgress.rows_total !== null && indexingProgress.rows_total > 0 && (
                  <>
                    <span className="text-[var(--ink-faint)]">·</span>
                    <span>
                      {t('metrics.indexingCatalogRows', {
                        done: formatCompactCount(indexingProgress.rows_scanned),
                        total: formatCompactCount(indexingProgress.rows_total),
                      })}
                    </span>
                  </>
                )}
              </div>
            )}
            <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-subtle)]">
              {progressPct !== null ? (
                <div
                  className="h-full rounded-full bg-[var(--accent)] transition-[width] duration-300"
                  style={{ width: `${Math.max(4, progressPct)}%` }}
                />
              ) : (
                <div className="h-full w-1/3 animate-pulse rounded-full bg-[var(--accent)]/70" />
              )}
            </div>
            <div className="mt-2.5 text-[11px] leading-relaxed text-[var(--ink-muted)]">
              {t('metrics.indexingCatalogHint')}
            </div>
          </div>
        ) : (
          <div className="py-16 text-center text-sm text-[var(--ink-muted)] space-y-3">
            <div>{catalog.length === 0 && summaryTableEntriesCount === 0 ? t('metrics.noNumericMetrics') : t('metrics.noMatchingMetrics')}</div>
            {sampleTableEntriesCount > 0 && onOpenRolloutsAt && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => onOpenRolloutsAt({ rolloutTab: 'samples' })}
              >
                <GalleryThumbnails className="h-3.5 w-3.5" />
                <span>{t('metrics.samplesInRollouts', { n: sampleTableEntriesCount })}</span>
                <ArrowUpRight className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
        )
      ) : (
        <div className="flex flex-col gap-3">
          {/* Section Controls */}
          {(sections.length > 1 || hiddenMetrics.length > 0) && (
            <div className="flex items-center justify-between text-xs text-[var(--ink-muted)]">
              <div className="flex items-center gap-2">
                <span>
                  {t('metrics.summaryCount', { m: numericMetricsCount, s: sections.length })}
                </span>
                {hiddenMetrics.length > 0 && (
                  <Popover>
                    <PopoverTrigger asChild>
                      <button
                        type="button"
                        className="inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-medium text-[var(--ink-secondary)] hover:border-[var(--border-default)] hover:text-[var(--ink-primary)] cursor-pointer"
                      >
                        <EyeOff className="h-3 w-3" />
                        <span>{t('metrics.hiddenPanelsChip', { n: hiddenMetrics.length })}</span>
                      </button>
                    </PopoverTrigger>
                    <PopoverContent align="start" className="w-64 p-1.5">
                      <div className="flex items-center justify-between px-2 py-1.5">
                        <span className="text-[11px] font-medium text-[var(--ink-muted)]">
                          {t('metrics.hiddenPanelsCount', { n: hiddenMetrics.length })}
                        </span>
                        <button
                          type="button"
                          onClick={onRestoreAllHiddenMetrics}
                          className="text-[11px] font-medium text-[var(--accent)] hover:underline cursor-pointer"
                        >
                          {t('metrics.restoreAll')}
                        </button>
                      </div>
                      <div className="max-h-64 overflow-y-auto">
                        {hiddenMetrics.map(mk => (
                          <button
                            key={mk}
                            type="button"
                            onClick={() => onRestoreHiddenMetric(mk)}
                            title={mk}
                            className="group/restore flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs text-[var(--ink-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                          >
                            <span className="truncate">{prettyMetricTitle(mk)}</span>
                            <RotateCcw className="h-3 w-3 shrink-0 text-[var(--ink-muted)] group-hover/restore:text-[var(--accent)]" />
                          </button>
                        ))}
                      </div>
                    </PopoverContent>
                  </Popover>
                )}
                {loadingMetrics && (
                  <>
                    {hiddenMetrics.length === 0 && <span aria-hidden="true">·</span>}
                    <span role="status" className="text-[var(--ink-muted)]">
                      {t('metrics.syncing')}
                    </span>
                  </>
                )}
              </div>
              {sections.length > 1 && (
                <div className="flex items-center gap-2">
                  <button type="button" onClick={onExpandAllSections} className="hover:text-[var(--ink-primary)] cursor-pointer">
                    {t('metrics.expandAll')}
                  </button>
                  <span>·</span>
                  <button type="button" onClick={onCollapseAllSections} className="hover:text-[var(--ink-primary)] cursor-pointer">
                    {t('metrics.collapseAll')}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Freely Reorderable, Pinnable, Cross-Section Drag-and-Drop Sections */}
          {sections.map(([sectionName, metrics], sectionIdx) => {
            const collapsed = collapsedSections.has(sectionName);
            const isSectionPinned = pinnedSections.includes(sectionName);
            const sectionTables = summaryTablesBySection.get(sectionName) ?? [];
            const sectionCustomLines = sectionLinePanelsBySection.get(sectionName) ?? [];
            const sectionViz = vizPanelsBySection.get(sectionName) ?? [];
            const slice = sectionCardSlices.get(sectionName)!.current;
            const totalSectionItems = slice.totalCards + sectionTables.length;
            const isSectionInViewport = viewportActive.has(sectionName);
            const isCustomSec =
              customSectionNames.includes(sectionName) || !naturalSectionNames.has(sectionName);
            const isStandaloneTableSection =
              metrics.length === 0
              && sectionCustomLines.length === 0
              && sectionViz.length === 0
              && sectionTables.length === 1
              && !customSectionNames.includes(sectionName);
            const showSectionDropHighlight =
              dragOverSection === sectionName
              && dragItem !== null
              && (dragItem.kind === 'section'
                ? dragItem.name !== sectionName
                : dragItem.fromSection !== sectionName);

            const sectionActionButtons = (
              <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                <button
                  type="button"
                  onClick={() => onOpenAddPanelDialog(sectionName)}
                  title={t('metrics.addPanelInSection')}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => onSetRenameSectionState({ from: sectionName, draft: sectionName })}
                  title={t('metrics.renameSection')}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <Pencil className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => onTogglePinSection(sectionName)}
                  title={isSectionPinned ? t('metrics.unpinSection') : t('metrics.pinSection')}
                  className={cn(
                    'inline-flex h-6 w-6 items-center justify-center rounded-md hover:bg-[var(--bg-hover)] cursor-pointer',
                    isSectionPinned ? 'text-[var(--accent)]' : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  <Pin className="h-3.5 w-3.5" strokeWidth={1.65} />
                </button>
                <button
                  type="button"
                  disabled={sectionIdx === 0}
                  onClick={() => onMoveSectionBy(sectionName, -1)}
                  title={t('metrics.moveSectionUp')}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30 cursor-pointer"
                >
                  <ArrowUp className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={sectionIdx === sections.length - 1}
                  onClick={() => onMoveSectionBy(sectionName, 1)}
                  title={t('metrics.moveSectionDown')}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30 cursor-pointer"
                >
                  <ArrowDown className="h-3.5 w-3.5" />
                </button>
                {!isStandaloneTableSection && isCustomSec && (
                  <button
                    type="button"
                    onClick={() => onSetPendingDelete({ kind: 'section', name: sectionName })}
                    title={t('metrics.deleteSection')}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-error)] cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            );

            if (isStandaloneTableSection) {
              const onlyTable = sectionTables[0];
              return (
                <div
                  key={sectionName}
                  onDragOver={e => {
                    e.preventDefault();
                    if (dragOverSection !== sectionName) onSetDragOverSection(sectionName);
                  }}
                  onDragLeave={e => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      onSetDragOverSection(prev => (prev === sectionName ? null : prev));
                    }
                  }}
                  onDrop={() => onDrop(sectionName)}
                  className={cn(
                    'rounded-xl transition-colors',
                    showSectionDropHighlight && 'ring-1 ring-[var(--accent)]/60 bg-[var(--accent-soft)]/30',
                  )}
                >
                  <CollapsibleTableSection
                    api={api}
                    projectId={projectId}
                    runs={runs}
                    selectedRunIds={selectedRunList}
                    runColorMap={runColorMap}
                    hoverRunId={null}
                    entry={onlyTable}
                    displayTitle={prettyTableTitle(onlyTable.key, sectionName)}
                    revision={samplesRevision}
                    expanded={!collapsed}
                    onToggleExpanded={() => onToggleSection(sectionName)}
                    defaultGroupByRun
                    defaultExpandOnlyFirstRunGroup
                    selectedRowIds={pickedSummaryRowIds}
                    onToggleSelectRow={onToggleSelectSummaryRow}
                    onToggleSelectMany={onToggleSelectManySummaryRows}
                    onCompareRows={onCompareSummaryRows}
                    onInspectRun={onInspectRun}
                    draggableHeader
                    onHeaderDragStart={() => onSetDragItem({ kind: 'table', key: onlyTable.key, fromSection: sectionName })}
                    onHeaderDragEnd={onEndDrag}
                    onSectionDrop={() => onDrop(sectionName, { kind: 'table', id: onlyTable.key })}
                    tabTarget={{ kind: 'table', key: onlyTable.key }}
                    headerPrefixExtra={
                      isSectionPinned ? <Pin className="h-3 w-3 text-[var(--accent)]" strokeWidth={1.8} /> : undefined
                    }
                    headerActionsExtra={sectionActionButtons}
                  />
                </div>
              );
            }

            return (
              <div
                key={sectionName}
                ref={el => registerSectionNode(sectionName, el)}
                onDragOver={e => {
                  e.preventDefault();
                  if (dragOverSection !== sectionName) onSetDragOverSection(sectionName);
                }}
                onDragLeave={e => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    onSetDragOverSection(prev => (prev === sectionName ? null : prev));
                  }
                }}
                onDrop={() => onDrop(sectionName)}
                className={cn(
                  'rounded-xl transition-colors',
                  showSectionDropHighlight && 'ring-1 ring-[var(--accent)]/60 bg-[var(--accent-soft)]/30',
                )}
              >
                <div
                  draggable
                  onDragStart={() => onSetDragItem({ kind: 'section', name: sectionName })}
                  onDragEnd={onEndDrag}
                  className={cn(
                    'group flex select-none items-center justify-between gap-2',
                    !collapsed && 'mb-2',
                  )}
                >
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onToggleSection(sectionName)}
                      className="flex items-center gap-1.5 text-sm font-medium text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)] cursor-pointer"
                    >
                      {collapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                      <span>{sectionName}</span>
                      <span className="font-mono-num text-xs opacity-70">
                        {totalSectionItems}
                      </span>
                    </button>
                    <GripVertical className="h-3.5 w-3.5 cursor-grab text-[var(--ink-muted)] opacity-0 transition-opacity group-hover:opacity-75" />
                    {isSectionPinned && (
                      <Pin className="h-3 w-3 text-[var(--accent)]" strokeWidth={1.8} />
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    {sectionActionButtons}

                    {/* Always-visible Left/Right Pagination for sections with > 6/8 charts */}
                    {!collapsed && slice.totalPages > 1 && (
                      <div
                        draggable={false}
                        onDragStart={e => {
                          e.preventDefault();
                          e.stopPropagation();
                        }}
                        onMouseDown={e => e.stopPropagation()}
                        className="flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-xs text-[var(--ink-secondary)]"
                      >
                        <span className="px-1 font-mono-num text-[11px] text-[var(--ink-muted)]">
                          {t('metrics.sectionPageRange', {
                            from: slice.pageStart + 1,
                            to: slice.pageEnd,
                            total: slice.totalCards,
                          })}
                        </span>
                        <button
                          type="button"
                          data-page-nav="true"
                          disabled={slice.safePage === 0}
                          onMouseDown={cancelPageJumpBlurOnNavMouseDown}
                          onClick={() =>
                            onSetSectionPages(prev => ({
                              ...prev,
                              [sectionName]: Math.max(0, slice.safePage - 1),
                            }))
                          }
                          title={t('metrics.prevPage')}
                          aria-label={t('metrics.prevPage')}
                          className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30 cursor-pointer"
                        >
                          <ChevronLeft className="h-3.5 w-3.5" />
                        </button>
                        <CompactPageJumper
                          compact
                          showLabel={false}
                          currentPage={slice.safePage + 1}
                          pageCount={slice.totalPages}
                          onPageChange={p =>
                            onSetSectionPages(prev => ({
                              ...prev,
                              [sectionName]: p - 1,
                            }))
                          }
                        />
                        <button
                          type="button"
                          data-page-nav="true"
                          disabled={slice.safePage >= slice.totalPages - 1}
                          onMouseDown={cancelPageJumpBlurOnNavMouseDown}
                          onClick={() =>
                            onSetSectionPages(prev => ({
                              ...prev,
                              [sectionName]: Math.min(slice.totalPages - 1, slice.safePage + 1),
                            }))
                          }
                          title={t('metrics.nextPage')}
                          aria-label={t('metrics.nextPage')}
                          className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30 cursor-pointer"
                        >
                          <ChevronRight className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {!collapsed && (
                  <>
                    {slice.totalCards === 0 && sectionTables.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center text-xs text-[var(--ink-muted)]">
                        {t('metrics.dropPanelHere')}
                      </div>
                    ) : slice.totalCards > 0 && !isSectionInViewport ? (
                      <div
                        className={cn('grid gap-3', gridClass)}
                        aria-hidden="true"
                      >
                        {Array.from({ length: Math.min(sectionPageSize, slice.pageEnd - slice.pageStart) }).map((_, i) => (
                          <div
                            key={i}
                            className="h-[252px] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70"
                          />
                        ))}
                      </div>
                    ) : slice.totalCards > 0 ? (
                      <div className={cn('grid gap-3', gridClass)}>
                        {slice.pageViz.map(vp => (
                          <RunsVizPanelCard
                            key={vp.id}
                            panel={vp}
                            sectionName={sectionName}
                            runs={selectedRunsObj}
                            runColorMap={runColorMap}
                            theme={theme}
                            showLegend={showLegend}
                            onSetDragItem={onSetDragItem}
                            onEndDrag={onEndDrag}
                            onDrop={onDrop}
                            onSetPanelEditorMode={onSetPanelEditorMode}
                            onSetExpandedVizPanel={onSetExpandedVizPanel}
                            onSetPendingDelete={onSetPendingDelete}
                            onInspectRun={onInspectRun}
                          />
                        ))}

                        {([
                          ...slice.pageCustomLines.map(panel => ({
                            kind: 'custom-line' as const,
                            cardKey: `custom:${panel.id}`,
                            id: panel.id,
                            panel,
                            keys: panel.metric_keys,
                            title: panel.title || panel.metric_keys.map(prettyMetricTitle).join(', '),
                            tooltipTitle: panel.title || panel.metric_keys.join(', '),
                            allowSeedBand: false as const,
                          })),
                          ...slice.pageMetrics.map(metric => {
                            const panel = autoPanels.get(metric.key);
                            const keys = panel?.metric_keys?.length ? panel.metric_keys : [metric.key];
                            return {
                              kind: 'logged' as const,
                              cardKey: `logged:${metric.key}`,
                              id: metric.key,
                              panel,
                              keys,
                              title: panel?.title || prettyMetricTitle(metric.key),
                              tooltipTitle: metric.key,
                              allowSeedBand: true as const,
                            };
                          }),
                        ] satisfies LineCardItem[]).map(card => {
                          const spec = panelQuery(card.panel, card.keys);
                          const view = buildLineChartView(card.panel, card.keys, spec, card.allowSeedBand);
                          return (
                            <RunsLinePanelCard
                              key={card.cardKey}
                              card={card}
                              sectionName={sectionName}
                              spec={spec}
                              view={view}
                              relativeTime={relativeTime}
                              theme={theme}
                              syncCrosshair={syncCrosshair}
                              tooltipMode={tooltipMode}
                              crosshairBus={crosshairBus}
                              hoverBus={hoverBus}
                              panelRange={panelRange}
                              onSetDragItem={onSetDragItem}
                              onEndDrag={onEndDrag}
                              onDrop={onDrop}
                              onSetPanelEditorMode={onSetPanelEditorMode}
                              onSetExpandedTarget={onSetExpandedTarget}
                              onSetPendingDelete={onSetPendingDelete}
                              onLegendClick={onLegendClick}
                              onInspectRun={onInspectRun}
                              onSetClickedStepJump={onSetClickedStepJump}
                              hasRolloutsAction={Boolean(onOpenRolloutsAt)}
                            />
                          );
                        })}
                      </div>
                    ) : null}

                    {sectionTables.length > 0 && (
                      <div className={cn('space-y-3', slice.totalCards > 0 && 'mt-3')}>
                        {sectionTables.map((entry, tIdx) => (
                          <CollapsibleTableSection
                            key={entry.key}
                            api={api}
                            projectId={projectId}
                            runs={runs}
                            selectedRunIds={selectedRunList}
                            runColorMap={runColorMap}
                            hoverRunId={null}
                            entry={entry}
                            displayTitle={prettyTableTitle(entry.key, sectionName)}
                            revision={samplesRevision}
                            variant="card"
                            expanded
                            onToggleExpanded={() => {}}
                            defaultGroupByRun
                            defaultExpandOnlyFirstRunGroup
                            selectedRowIds={pickedSummaryRowIds}
                            onToggleSelectRow={onToggleSelectSummaryRow}
                            onToggleSelectMany={onToggleSelectManySummaryRows}
                            onCompareRows={onCompareSummaryRows}
                            onInspectRun={onInspectRun}
                            draggableHeader
                            onHeaderDragStart={() => onSetDragItem({ kind: 'table', key: entry.key, fromSection: sectionName })}
                            onHeaderDragEnd={onEndDrag}
                            onSectionDrop={() => onDrop(sectionName, { kind: 'table', id: entry.key })}
                            tabTarget={{ kind: 'table', key: entry.key }}
                            canMoveUp={tIdx > 0}
                            canMoveDown={tIdx < sectionTables.length - 1}
                            onMoveUp={sectionTables.length > 1 ? () => onMoveSummaryTableBy(sectionName, entry.key, -1) : undefined}
                            onMoveDown={sectionTables.length > 1 ? () => onMoveSummaryTableBy(sectionName, entry.key, 1) : undefined}
                          />
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
