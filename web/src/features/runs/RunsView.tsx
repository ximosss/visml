import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useActivityScope } from '../../lib/useActivity';
import { useProjectResource } from '../../lib/useResourceStore';
import { buildChartData, prettyMetricTitle, type NotebookBandSeries } from '../../lib/lineChart';
import type {
  Api, GroupAggregateResult, IndexingProgress, LayoutPanel, LayoutRecord, Metric, MetricJumpIntent,
  Run, RunGroup, TableCatalogEntry, TableRowRecord, XAxis,
} from '../../lib/api';
import type { PanelGroupAggMode } from '../../lib/types';
import { groupExplorerRuns } from '../../lib/runExplorer';
import {
  buildGroupColorMap, buildRunColorMap,
  runColor, shortRunLabel, type XAxisFormatMode,
} from '../../lib/colors';
import { useI18n } from '../../lib/i18n';
import type { CustomVizPanel } from '../../lib/panelBank';
import { Dialog, DialogContent, PageSurface } from '../../components/ui/dialog';
import type { NotebookChartHandle } from '../../components/notebook/NotebookChart';
import { createCrosshairSyncBus, createHoverSyncBus } from '../../lib/chartSync';
import type { PanelChartHandle } from '../../components/notebook/PanelCharts';
import { PanelEditorDialog, type PanelEditorMode } from '../../components/notebook/PanelEditorDialog';
import { CollapsibleTableSection } from '../../components/notebook/DataTablePanel';
import { SampleRowsCompareDialog } from '../../components/notebook/RowCompareDialog';
import { metricJumpSelection, type ViewTarget } from '../../lib/liveRoute';
import { resolvePanelRuns } from '../../lib/metricScheduler';
import { indexSectionPages, planViewport, type DragItem } from '../../lib/sectionPages';
import { useSectionViewport } from './useSectionViewport';
import { RunExplorerSidebar } from './RunExplorerSidebar';
import { metricScopeKey, useWorkspaceMetrics, type MetricScope, type PanelQuery } from './useWorkspaceMetrics';
import { RunCompareDialog } from './RunCompareDialog';
import { RunsToolbar } from './RunsToolbar';
import { RunsSectionList } from './RunsSectionList';
import { ExpandedMetricPanelBody, ExpandedVizPanelBody, RunsSectionDialogs } from './RunsExpandedModals';
import { useRunsDerivedCatalog } from './useRunsDerivedCatalog';
import { useRunsLayoutState } from './useRunsLayoutState';
import { useRunsSectionActions } from './useRunsSectionActions';
import {
  DEFAULT_CUSTOM_SECTION,
  hasPanelDisplayOverride,
  type BuiltLineChartView,
  type ExpandedMetricInfo,
  type ExpandedMetricTarget,
  type PendingDelete,
  type RenameSectionState,
} from './runsViewTypes';

export interface RunsViewProps {
  api: Api;
  projectId: string;
  runs: Run[];
  groups: RunGroup[];
  catalog: Metric[];
  catalogLoading?: boolean;
  indexingProgress?: IndexingProgress | null;
  initialLayout?: LayoutRecord | null;
  initialLayoutLoading?: boolean;
  onSyncLayout?: (record: LayoutRecord) => void;
  revision: number | string;
  metricsRevision?: number;
  samplesRevision?: number | string;
  liveRunRevisions?: ReadonlyMap<string, number>;
  theme: 'light' | 'dark';
  activeGroupId: string | null;
  workingSetIds?: Set<string> | null;
  onChangeWorkingSetIds?: (next: Set<string> | null) => void;
  selectedRunIds?: Set<string>;
  onSetSelectedRunIds?: (ids: Set<string>) => void;
  onToggleRun?: (runId: string) => void;
  runColorMap?: Map<string, string>;
  groupColorMap?: Map<string, string>;
  customRunColors?: Record<string, string>;
  onSyncCustomRunColors?: (next: Record<string, string>) => void;
  onChangeRunColor?: (runId: string, color: string | null) => void;
  pinnedRunIds?: Set<string>;
  onSyncPinnedRunIds?: (next: Set<string>) => void;
  onTogglePinRun?: (runId: string) => void;
  runGroupBy?: string;
  onSyncRunGroupBy?: (field: string) => void;
  onChangeRunGroupBy?: (field: string) => void;
  sidebarWidth?: number;
  onChangeSidebarWidth?: (width: number) => void;
  onSelectGroup: (groupId: string | null) => void;
  onInspectRun: (runId: string) => void;
  onOpenRunPage?: (runId: string) => void;
  onOpenRunRollouts?: (runId: string) => void;
  onOpenRolloutsAt?: (opts: { runId?: string | null; step?: number | null; rolloutTab?: 'traces' | 'samples' | null }) => void;
  onGroupsChanged?: () => void;
  openAddPanelSignal?: number;
  openCompareSignal?: number;
  metricJump?: MetricJumpIntent | null;
  onConsumedMetricJump?: () => void;
  /** Render only this panel/table as a full page (in-app tab), sharing the live layout state. */
  focus?: Extract<ViewTarget, { kind: 'panel' | 'table' }> | null;
}

export function RunsView({
  api,
  projectId,
  runs,
  groups,
  catalog,
  catalogLoading = false,
  indexingProgress = null,
  initialLayout = null,
  initialLayoutLoading = false,
  onSyncLayout,
  revision,
  metricsRevision = 0,
  samplesRevision = metricsRevision,
  liveRunRevisions,
  theme,
  activeGroupId,
  workingSetIds: controlledWorkingSetIds,
  onChangeWorkingSetIds: controlledSetWorkingSetIds,
  selectedRunIds: controlledSelectedRunIds,
  onSetSelectedRunIds: controlledSetSelectedRunIds,
  onToggleRun: controlledToggleRun,
  runColorMap: controlledRunColorMap,
  groupColorMap: controlledGroupColorMap,
  customRunColors: controlledCustomRunColors,
  onSyncCustomRunColors,
  onChangeRunColor: controlledChangeRunColor,
  pinnedRunIds: controlledPinnedRunIds,
  onSyncPinnedRunIds,
  onTogglePinRun: controlledTogglePinRun,
  runGroupBy: controlledRunGroupBy,
  onSyncRunGroupBy,
  onChangeRunGroupBy: controlledChangeRunGroupBy,
  sidebarWidth,
  onChangeSidebarWidth,
  onSelectGroup,
  onInspectRun,
  onOpenRunPage,
  onOpenRolloutsAt,
  onGroupsChanged,
  openAddPanelSignal,
  openCompareSignal,
  metricJump = null,
  onConsumedMetricJump,
  focus = null,
}: RunsViewProps) {
  const { locale, t } = useI18n();
  const zh = locale === 'zh-CN';
  const activityScope = useActivityScope();
  const viewModeStorageKey = `visml:runs-view-mode:${projectId}`;
  const [viewMode, setViewModeState] = useState<'explorer' | 'full-table'>(() => {
    try {
      return window.sessionStorage.getItem(`visml:runs-view-mode:${projectId}`) === 'full-table' ? 'full-table' : 'explorer';
    } catch {
      return 'explorer';
    }
  });
  const setViewMode = useCallback((next: 'explorer' | 'full-table') => {
    setViewModeState(next);
    try {
      window.sessionStorage.setItem(viewModeStorageKey, next);
    } catch { /* ignore storage errors */ }
  }, [viewModeStorageKey]);
  useEffect(() => {
    try {
      setViewModeState(window.sessionStorage.getItem(viewModeStorageKey) === 'full-table' ? 'full-table' : 'explorer');
    } catch {
      setViewModeState('explorer');
    }
  }, [viewModeStorageKey]);
  const [internalWorkingSetIds, setInternalWorkingSetIds] = useState<Set<string> | null>(null);
  const workingSetIds = controlledWorkingSetIds !== undefined ? controlledWorkingSetIds : internalWorkingSetIds;
  const setWorkingSetIds = useCallback(
    (next: Set<string> | null) => {
      if (controlledSetWorkingSetIds) controlledSetWorkingSetIds(next);
      else setInternalWorkingSetIds(next);
    },
    [controlledSetWorkingSetIds],
  );
  const [internalSelectedRunIds, setInternalSelectedRunIds] = useState<Set<string>>(() => new Set(runs.map(r => r.id)));
  const [sidebarMatchedRunIds, setSidebarMatchedRunIds] = useState<string[] | null>(null);
  const selectedRunIds = controlledSelectedRunIds ?? internalSelectedRunIds;
  const setSelectedRunIds = (next: Set<string> | ((prev: Set<string>) => Set<string>)) => {
    if (controlledSetSelectedRunIds) {
      const resolved = typeof next === 'function' ? next(selectedRunIds) : next;
      controlledSetSelectedRunIds(resolved);
    } else {
      setInternalSelectedRunIds(next);
    }
  };
  const selectionInitialized = useRef(runs.length > 0);
  const previousGroup = useRef<string | null>(null);
  const hoverBus = useMemo(() => createHoverSyncBus(), []);
  const crosshairBus = useMemo(() => createCrosshairSyncBus(), []);
  const expandedChartHandleRef = useRef<NotebookChartHandle | null>(null);
  const expandedBarHandleRef = useRef<PanelChartHandle | null>(null);
  const expandedVizHandleRef = useRef<PanelChartHandle | null>(null);

  // Persisted workspace layout state & autosave (orthogonal to explorer prefs when controlled)
  const explorerManaged = Boolean(
    controlledChangeRunColor || controlledTogglePinRun || controlledChangeRunGroupBy,
  );
  const layout = useRunsLayoutState({
    api, projectId, catalog, groupsCount: groups.length, initialLayout, initialLayoutLoading,
    onSyncLayout, controlledCustomRunColors, onSyncCustomRunColors,
    controlledPinnedRunIds, onSyncPinnedRunIds, controlledRunGroupBy, onSyncRunGroupBy,
    explorerManaged,
  });

  // Ephemeral UI interaction states
  const [rangeDraft, setRangeDraft] = useState<[string, string]>(['', '']);
  const [appliedRange, setAppliedRange] = useState<[number, number] | null>(null);
  const [hiddenUndo, setHiddenUndo] = useState<{ key: string; title: string } | null>(null);
  useEffect(() => {
    if (!hiddenUndo) return;
    const timer = window.setTimeout(() => setHiddenUndo(null), 8000);
    return () => window.clearTimeout(timer);
  }, [hiddenUndo]);
  const [newSectionOpen, setNewSectionOpen] = useState(false);
  const [newSectionDraft, setNewSectionDraft] = useState('');
  const [renameSectionState, setRenameSectionState] = useState<RenameSectionState | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [dragOverSection, setDragOverSection] = useState<string | null>(null);
  const [dragItem, setDragItem] = useState<DragItem | null>(null);
  const [sectionPages, setSectionPages] = useState<Record<string, number>>({});
  const [queryError, setQueryError] = useState<string | null>(null);
  const [expandedTarget, setExpandedTarget] = useState<ExpandedMetricTarget | null>(null);
  const [expandedVizPanel, setExpandedVizPanel] = useState<CustomVizPanel | null>(null);
  const [panelEditorMode, setPanelEditorMode] = useState<PanelEditorMode | null>(null);
  const [compareOpen, setCompareOpen] = useState(false);
  const [compareInitial, setCompareInitial] = useState<[string, string] | null>(null);
  const [catalogEnabled, setCatalogEnabled] = useState(false);
  const tableCatalogRes = useProjectResource(projectId, 'tableCatalog', { enabled: catalogEnabled });
  const tableCatalog = useMemo<TableCatalogEntry[]>(() => tableCatalogRes.data ?? [], [tableCatalogRes.data]);
  const [pickedSummaryRows, setPickedSummaryRows] = useState<Record<string, TableRowRecord>>({});
  const [summaryCompareState, setSummaryCompareState] = useState<{ title: string; rows: TableRowRecord[] } | null>(null);
  const [clickedStepJump, setClickedStepJump] = useState<{ step: number; runId?: string } | null>(null);
  const [aggregateEnabled, setAggregateEnabled] = useState(false);
  const [aggregateResult, setAggregateResult] = useState<GroupAggregateResult | null>(null);
  const [aggregateError, setAggregateError] = useState<string | null>(null);

  useEffect(() => {
    if (openCompareSignal && openCompareSignal > 0 && runs.length >= 2) {
      const ids = [...selectedRunIds];
      setCompareInitial([ids[0] ?? runs[0].id, ids[1] ?? runs[1].id]);
      setCompareOpen(true);
    }
  }, [openCompareSignal]);

  const activeGroup = useMemo(
    () => (activeGroupId ? groups.find(g => g.id === activeGroupId) ?? null : null),
    [activeGroupId, groups],
  );

  useEffect(() => {
    if (controlledSelectedRunIds) return;
    const changed = (activeGroup?.id ?? null) !== previousGroup.current;
    previousGroup.current = activeGroup?.id ?? null;
    if (activeGroup && changed) {
      selectionInitialized.current = true;
      setInternalSelectedRunIds(new Set(activeGroup.runs));
      return;
    }
    if (!runs.length) return;
    const valid = new Set(runs.map(run => run.id));
    const chooseDefaults = !selectionInitialized.current;
    selectionInitialized.current = true;
    setInternalSelectedRunIds(ids => {
      if (chooseDefaults) return new Set(runs.map(run => run.id));
      const kept = [...ids].filter(id => valid.has(id));
      return kept.length === ids.size ? ids : new Set(kept);
    });
  }, [controlledSelectedRunIds, activeGroup, runs]);

  useEffect(() => { hoverBus.emit(null); }, [selectedRunIds, hoverBus]);
  useEffect(() => {
    if (!activeGroup?.replicate_key) setAggregateEnabled(false);
  }, [activeGroup?.id, activeGroup?.replicate_key]);
  useEffect(() => { setSidebarMatchedRunIds(null); }, [projectId]);
  useEffect(() => {
    const timer = window.setTimeout(() => setCatalogEnabled(true), 220);
    return () => window.clearTimeout(timer);
  }, []);

  // Derived run & group lookups
  const runByIdMap = useMemo(() => new Map(runs.map(r => [r.id, r])), [runs]);
  const runRowCountMap = useMemo(() => new Map(runs.map(r => [r.id, r.row_count || 0])), [runs]);
  const runByteCountMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of runs) if (typeof r.total_bytes === 'number' && r.total_bytes > 0) map.set(r.id, r.total_bytes);
    return map;
  }, [runs]);
  const effectiveRunRevisions = useMemo(() => {
    const map = new Map<string, number>(runs.map(r => [r.id, r.revision || 0]));
    if (liveRunRevisions) {
      for (const [rid, rev] of liveRunRevisions.entries()) {
        if (rev > (map.get(rid) ?? 0)) map.set(rid, rev);
      }
    }
    return map;
  }, [runs, liveRunRevisions]);
  const groupNameMap = useMemo(() => new Map(groups.map(g => [g.id, g.name])), [groups]);
  const groupColorMap = useMemo(() => {
    if (controlledGroupColorMap) return controlledGroupColorMap;
    if (!layout.runGroupBy) return new Map<string, string>();
    const labels = groupExplorerRuns(runs, layout.runGroupBy, groupNameMap)
      .map(([label]) => label)
      .filter((label): label is string => label !== null);
    return buildGroupColorMap(labels, theme);
  }, [controlledGroupColorMap, runs, layout.runGroupBy, groupNameMap, theme]);
  const runLabelMap = useMemo(() => new Map(runs.map(r => [r.id, shortRunLabel(r.name, r.id)])), [runs]);

  const selectedRunList = useMemo(() => {
    if (sidebarMatchedRunIds !== null && !focus) {
      return sidebarMatchedRunIds.filter(id => selectedRunIds.has(id));
    }
    return runs
      .filter(r => (!workingSetIds || workingSetIds.has(r.id)) && selectedRunIds.has(r.id))
      .map(r => r.id);
  }, [runs, selectedRunIds, sidebarMatchedRunIds, workingSetIds, focus]);
  const effectiveRunIdSet = useMemo(() => new Set(selectedRunList), [selectedRunList]);
  const catalogRunSetByKey = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const metric of catalog) if (metric.runs.length > 0) map.set(metric.key, new Set(metric.runs));
    return map;
  }, [catalog]);
  const resolveRunsForPanel = useCallback(
    (keys: readonly string[], limit: number, all: boolean) =>
      resolvePanelRuns(selectedRunList, catalogRunSetByKey, keys, limit, all),
    [selectedRunList, catalogRunSetByKey],
  );
  const selectedRunsObj = useMemo(
    () => selectedRunList.map(rid => runByIdMap.get(rid)).filter((r): r is Run => Boolean(r)),
    [selectedRunList, runByIdMap],
  );

  // Metrics, tables & sections organization
  const {
    numericMetrics,
    summaryTableEntries,
    summaryTablesBySection,
    sampleTableEntries,
    sectionLinePanelsBySection,
    vizPanelsBySection,
    naturalSectionNames,
    sections,
    allSectionNames,
  } = useRunsDerivedCatalog({
    catalog,
    tableCatalog,
    effectiveRunIdSet,
    search: layout.search,
    hiddenMetrics: layout.hiddenMetrics,
    metricOrder: layout.metricOrder,
    autoPanels: layout.autoPanels,
    customPanels: layout.customPanels,
    vizPanels: layout.vizPanels,
    customSectionNames: layout.customSectionNames,
    sectionRenames: layout.sectionRenames,
    pinnedSections: layout.pinnedSections,
    sectionOrder: layout.sectionOrder,
    summaryTableOrder: layout.summaryTableOrder,
    tableSectionOverrides: layout.tableSectionOverrides,
  });
  const pickedSummaryRowIds = useMemo(() => new Set(Object.keys(pickedSummaryRows)), [pickedSummaryRows]);
  layout.allSectionNamesRef.current = allSectionNames;

  const needsAutoCollapse = layout.layoutLoaded && !layout.autoCollapseAppliedRef.current && allSectionNames.length > 4;
  useEffect(() => {
    if (!layout.layoutLoaded || layout.autoCollapseAppliedRef.current || allSectionNames.length === 0) return;
    layout.autoCollapseAppliedRef.current = true;
    if (allSectionNames.length > 4) {
      layout.setCollapsedSections(
        new Set(allSectionNames.slice(3)),
      );
    }
  }, [layout.layoutLoaded, allSectionNames]);

  const [evidence, setEvidence] = useState<MetricJumpIntent | null>(null);
  const consumedJumpSeqRef = useRef(0);
  useEffect(() => {
    if (!metricJump || metricJump.projectId !== projectId || focus ||
        metricJump.seq === consumedJumpSeqRef.current) return;
    consumedJumpSeqRef.current = metricJump.seq;
    setEvidence(metricJump);
    setClickedStepJump(metricJumpSelection(metricJump).clicked);
    onConsumedMetricJump?.();
  }, [metricJump, projectId, focus, onConsumedMetricJump]);
  const target = evidence?.projectId === projectId && !focus ? evidence : null;
  function closeExpanded() {
    if (target) {
      setEvidence(null);
      setClickedStepJump(null);
    } else setExpandedTarget(null);
  }

  // Panel query & viewport scheduling
  function panelQuery(panel: LayoutPanel | undefined, keys: string[], priority: 0 | 1 = 0): PanelQuery {
    const queryKeys = panel?.x_metric ? [...new Set([...keys, panel.x_metric])] : keys;
    const axis: XAxis = panel?.x_metric ? 'step' : (panel?.x_axis ?? layout.xAxis);
    const effMaxRuns = panel?.max_runs ?? layout.maxRuns;
    const effGroupAgg: PanelGroupAggMode = panel?.group_agg ?? 'none';
    const runIds = resolveRunsForPanel(queryKeys, effMaxRuns, effGroupAgg !== 'none' || aggregateEnabled);
    return { keys: queryKeys, axis, range: panelRange(axis), smooth: 0, runIds, priority };
  }
  function panelRange(axis: XAxis) {
    return axis === layout.xAxis ? appliedRange : null;
  }

  const focusPanelTarget = focus?.kind === 'panel' && focus.panel !== 'viz' ? focus : null;
  const expandedMetric: ExpandedMetricInfo | null = (() => {
    if (target) {
      const keys = [target.metricKey];
      return {
        kind: 'logged', metricKey: target.metricKey, section: '', keys, panel: undefined,
        title: target.metricKey + (target.selector ? '@' + target.selector : ''),
        spec: { keys, axis: 'step', range: target.range, smooth: 0, runIds: target.series.map(s => s.run_id) },
      };
    }
    const resolved = focusPanelTarget
      ? focusPanelTarget.panel === 'logged'
        ? { kind: 'logged' as const, metricKey: focusPanelTarget.id, section: '' }
        : { kind: 'custom' as const, panelId: focusPanelTarget.id, section: '' }
      : expandedTarget;
    if (!resolved) return null;
    if (resolved.kind === 'logged') {
      const panel = layout.autoPanels.get(resolved.metricKey);
      const keys = panel?.metric_keys?.length ? panel.metric_keys : [resolved.metricKey];
      return {
        kind: 'logged', metricKey: resolved.metricKey, section: panel?.section || resolved.section,
        panel, keys, spec: panelQuery(panel, keys), title: panel?.title || prettyMetricTitle(resolved.metricKey),
      };
    }
    const panel = layout.customPanels.find(p => p.id === resolved.panelId);
    if (!panel) return null;
    return {
      kind: 'custom', panelId: panel.id, section: panel.section || resolved.section,
      panel, keys: panel.metric_keys, spec: panelQuery(panel, panel.metric_keys),
      title: panel.title || panel.metric_keys.map(prettyMetricTitle).join(', '),
    };
  })();

  const {
    visibleSections, scrollDirection, canvasScrollRef, registerSectionNode, onScroll, prioritize,
  } = useSectionViewport(viewMode, focus);
  const sectionCardSlices = useMemo(() => indexSectionPages(
    sections, vizPanelsBySection, sectionLinePanelsBySection, layout.sectionPageSize, sectionPages,
  ), [sections, vizPanelsBySection, sectionLinePanelsBySection, layout.sectionPageSize, sectionPages]);
  const viewport = useMemo(() => planViewport(
    sectionCardSlices, layout.collapsedSections, visibleSections, scrollDirection,
  ), [sectionCardSlices, layout.collapsedSections, visibleSections, scrollDirection]);

  const chartPanels: PanelQuery[] = [];
  const eligibleSeedBandKeysSet = new Set<string>();
  const registerEligibleSeedBand = (panel: LayoutPanel | undefined, keys: string[], axis: XAxis, priority: 0 | 1) => {
    const effGroupAgg = panel?.group_agg ?? 'none';
    if (
      priority === 0
      && axis === layout.xAxis
      && keys.length === 1
      && !panel?.x_metric
      && effGroupAgg === 'none'
    ) {
      eligibleSeedBandKeysSet.add(keys[0]);
    }
  };
  if (expandedMetric && !target) {
    chartPanels.push({ ...expandedMetric.spec, priority: 0 });
    if (expandedMetric.kind === 'logged') {
      registerEligibleSeedBand(expandedMetric.panel, expandedMetric.keys, expandedMetric.spec.axis, 0);
    }
  }
  if (!focus) {
    for (const { page, priority } of viewport.requests) {
      for (const panel of page.pageCustomLines) chartPanels.push(panelQuery(panel, panel.metric_keys, priority));
      for (const metric of page.pageMetrics) {
        const panel = layout.autoPanels.get(metric.key);
        const keys = panel?.metric_keys?.length ? panel.metric_keys : [metric.key];
        const q = panelQuery(panel, keys, priority);
        chartPanels.push(q);
        registerEligibleSeedBand(panel, keys, q.axis, priority);
      }
    }
  }
  const plottedRunIdsSignature = chartPanels
    .filter(panel => panel.priority === 0)
    .flatMap(panel => panel.runIds ?? [])
    .join(',');

  const runColorMap = useMemo(() => {
    if (runs.length === 0) return controlledRunColorMap ?? new Map<string, string>();
    const plotted = plottedRunIdsSignature ? plottedRunIdsSignature.split(',') : [];
    const priorityRunIds = plotted.length > 0 ? [...plotted, ...selectedRunList] : selectedRunList;
    if (priorityRunIds.length > 0) return buildRunColorMap(runs, layout.customRunColors, { theme, priorityRunIds });
    return controlledRunColorMap ?? buildRunColorMap(runs, layout.customRunColors, { theme });
  }, [controlledRunColorMap, runs, layout.customRunColors, theme, plottedRunIdsSignature, selectedRunList]);
  const runMetaMap = useMemo(() => new Map(
    runs.map(r => [r.id, { label: shortRunLabel(r.name, r.id), color: runColorMap.get(r.id) ?? runColor(r.id, undefined, theme) }]),
  ), [runs, runColorMap, theme]);

  const allMetricKeysNeeded = [...eligibleSeedBandKeysSet];
  const aggregateKeysTruncated = allMetricKeysNeeded.length > 30;
  const aggregateKeys = JSON.stringify(allMetricKeysNeeded.slice(0, 30));
  const desiredMaxPoints = focus || (expandedMetric && !target) ? 512 : layout.pointAggregation === 'full' ? 450 : 250;
  const {
    scopes, syncing: syncingMetrics, error: metricError, refresh: refreshMetrics, isKeyPending,
  } = useWorkspaceMetrics(
    api, projectId, selectedRunList,
    viewMode === 'full-table' || !layout.layoutLoaded || needsAutoCollapse ? [] : chartPanels,
    layout.xAxis, appliedRange, metricsRevision, desiredMaxPoints,
    runRowCountMap, effectiveRunRevisions, runByteCountMap,
  );
  function metricScope(panel: PanelQuery): { scope?: MetricScope } {
    if (target && panel === expandedMetric?.spec) {
      return { scope: { series: new Map([[target.metricKey, target.series]]), axes: {} } };
    }
    return { scope: scopes?.get(metricScopeKey(panel.axis, panel.smooth, panel.range)) };
  }

  const aggByMetric = useMemo(() => {
    const map = new Map<string, GroupAggregateResult['metrics'][number]>();
    if (aggregateResult) for (const m of aggregateResult.metrics) map.set(m.metric_key, m);
    return map;
  }, [aggregateResult]);

  function resolveXAxisLabel(spec: PanelQuery, metricKey?: string): string {
    if (spec.axis === 'defined' && metricKey) {
      const { scope } = metricScope(spec);
      if (scope?.axes) {
        for (const rid of selectedRunList) {
          const defAxis = scope.axes[rid]?.[metricKey];
          if (defAxis) return defAxis === '_step' ? t('metrics.axis.step') : defAxis;
        }
      }
      return t('metrics.axis.step');
    }
    if (spec.axis === 'timestamp') return layout.relativeTime ? t('metrics.relativeTime') : t('metrics.wallTime');
    if (spec.axis === 'record') return t('metrics.axis.record');
    return t('metrics.axis.step');
  }

  function buildLineChartView(
    panel: LayoutPanel | undefined,
    keys: string[],
    spec: PanelQuery,
    allowReplicateSeedBand = false,
  ): BuiltLineChartView {
    const { scope } = metricScope(spec);
    const exact = !!target && spec === expandedMetric?.spec;
    const effSmooth = exact ? 0 : panel?.smooth ?? layout.smoothing;
    const effSmoothMethod = panel?.smooth_method ?? layout.smoothMethod;
    const effMaxRuns = panel?.max_runs ?? layout.maxRuns;
    const effGroupAgg: PanelGroupAggMode = panel?.group_agg ?? 'none';
    const panelTargetRuns = spec.runIds ?? resolveRunsForPanel(keys, effMaxRuns, effGroupAgg !== 'none' || aggregateEnabled);
    const pending = !exact && isKeyPending(metricScopeKey(spec.axis, spec.smooth, spec.range), spec.keys, panelTargetRuns);
    const isRelTime = !panel?.x_metric && spec.axis === 'timestamp' && layout.relativeTime;
    const xAxisFormat: XAxisFormatMode = !panel?.x_metric && spec.axis === 'timestamp'
      ? (layout.relativeTime ? 'relative_time' : 'wall_time')
      : 'number';

    // Relative-time timestamp brushes use elapsed seconds from each run's t0,
    // whereas backend aggregateGroup x_range filters raw UNIX epoch timestamps.
    const aggRangeIncompatible = layout.xAxis === 'timestamp' && layout.relativeTime && Boolean(appliedRange);

    let seedBand: NotebookBandSeries | undefined;
    if (
      !exact && allowReplicateSeedBand && keys.length === 1 && !panel?.x_metric
      && effGroupAgg === 'none' && aggregateEnabled && Boolean(activeGroup?.replicate_key)
      && spec.axis === layout.xAxis && layout.xAxis !== 'record' && !aggRangeIncompatible
      && aggregateResult?.group_id === activeGroup?.id
      && aggregateResult?.x_axis === layout.xAxis && aggByMetric.has(keys[0])
    ) {
      const aggMetric = aggByMetric.get(keys[0]);
      if (aggMetric) {
        const finitePts = aggMetric.points
          .filter(p => p.mean !== null)
          .map(p => ({ x: p.x, mean: p.mean as number, std: p.std, n: p.n }));
        if (finitePts.length > 0) {
          const repCount = aggregateResult?.replicates.length ?? 0;
          const summaryLabel = repCount > 1
            ? `${t('metrics.agg.mean')} ± ${t('metrics.shading.std')}, n=${repCount}`
            : `${t('metrics.agg.mean')}, n=${repCount}`;
          seedBand = {
            label: `${activeGroup?.name ?? t('runs.fieldGroup')} (${summaryLabel})`,
            color: '#2563eb',
            points: finitePts,
          };
        }
      }
    }
    const { chartSeries, bandSeries, hasNaN, isBar, barItems } = buildChartData({
      series: scope?.series, keys, panel, runIds: panelTargetRuns, seedBand,
      transform: { relative: isRelTime, sampling: exact ? 'full' : layout.pointAggregation, smoothing: effSmooth, method: effSmoothMethod },
      grouping: { runGroupBy: layout.runGroupBy, groupShading: layout.groupShading, runByIdMap, groupNameMap },
      colors: { theme, groupColorMap, runColorMap, runLabelMap },
    });
    return {
      chartSeries, bandSeries, pending, isBar, barItems, hasNaN, xAxisFormat,
      logX: panel?.log_x ?? false,
      logY: !exact && (panel?.log_y ?? layout.logY),
      xMin: panel?.x_min ?? null,
      xMax: panel?.x_max ?? null,
      yMin: panel?.y_min ?? null,
      yMax: panel?.y_max ?? null,
      xLabel: panel?.x_label || (panel?.x_metric ? prettyMetricTitle(panel.x_metric) : resolveXAxisLabel(spec, keys[0])),
      yLabel: panel?.y_label,
      chartStyle: panel?.chart_style ?? 'line',
      ignoreOutliers: !exact && (panel?.ignore_outliers ?? layout.ignoreOutliers),
      showLegend: panel?.show_legend ?? (keys.length > 1 || layout.showLegend),
      legendPosition: panel?.legend_position ?? 'south',
      fontSize: panel?.font_size ?? 'auto',
    };
  }

  useEffect(() => {
    const aggRangeIncompatible = layout.xAxis === 'timestamp' && layout.relativeTime && Boolean(appliedRange);
    if (!aggregateEnabled || !activeGroup?.replicate_key || layout.xAxis === 'record' || aggregateKeys === '[]' || aggRangeIncompatible) {
      setAggregateResult(null);
      setAggregateError(null);
      return;
    }
    // Clear stale band data from a previous x_range / axis / group before refetching.
    setAggregateResult(null);
    const aggAxis = layout.xAxis;
    let ctrl: AbortController | null = null;
    let settled = false;
    const runFetch = () => {
      if (ctrl || settled) return;
      const nextCtrl = new AbortController();
      ctrl = nextCtrl;
      setAggregateError(null);
      api
        .aggregateGroup(projectId, activeGroup.id, {
          metric_keys: JSON.parse(aggregateKeys) as string[],
          x_axis: aggAxis,
          max_points: 1000,
          partial_metrics: true,
          ...(appliedRange ? { x_range: appliedRange } : {}),
        }, nextCtrl.signal)
        .then(res => {
          if (nextCtrl.signal.aborted) return;
          settled = true;
          setAggregateResult(res);
          const notices: string[] = [];
          if (res.warnings && res.warnings.length > 0) {
            notices.push(res.warnings.join('; '));
          }
          const noOverlapKeys = res.metrics
            .filter(m => m.common_x_count === 0)
            .map(m => m.metric_key);
          if (noOverlapKeys.length > 0) {
            notices.push(
              zh
                ? `无共同横轴交集（保留单实验曲线）：${noOverlapKeys.join(', ')}`
                : `No overlapping x points (showing individual runs): ${noOverlapKeys.join(', ')}`,
            );
          }
          if (res.skipped_metrics && res.skipped_metrics.length > 0) {
            const details = res.skipped_metrics
              .map(s => (s.reason ? `${s.metric_key} (${s.reason})` : s.metric_key))
              .join(', ');
            notices.push(
              zh
                ? `已跳过 ${res.skipped_metrics.length} 个不可聚合指标：${details}`
                : `Skipped ${res.skipped_metrics.length} ineligible metric(s): ${details}`,
            );
          }
          if (aggregateKeysTruncated) {
            notices.push(
              zh
                ? '仅展示前 30 个可见指标的种子聚合带；折叠分区或筛选以查看其他指标。'
                : 'Showing seed bands for the first 30 visible metrics. Collapse sections or filter to inspect others.',
            );
          }
          setAggregateError(notices.length > 0 ? notices.join(' · ') : null);
        })
        .catch(err => {
          if (nextCtrl.signal.aborted) return;
          setAggregateResult(null);
          setAggregateError(err instanceof Error ? err.message : (zh ? '种子聚合失败' : 'Seed aggregation failed'));
        })
        .finally(() => {
          if (ctrl === nextCtrl) ctrl = null;
        });
    };
    const stopFetch = () => {
      if (ctrl) {
        ctrl.abort();
        ctrl = null;
      }
    };
    if (activityScope.isActive()) runFetch();
    const unsub = activityScope.subscribe(nextState => {
      if (nextState === 'active') runFetch();
      else stopFetch();
    });
    return () => {
      unsub();
      stopFetch();
    };
  }, [api, projectId, activityScope, aggregateEnabled, activeGroup, layout.xAxis, layout.relativeTime, appliedRange, revision, aggregateKeys, aggregateKeysTruncated]);

  function toggleRun(id: string) {
    hoverBus.emit(null);
    if (controlledToggleRun) { controlledToggleRun(id); return; }
    setSelectedRunIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function handleLegendClick(runId: string, event: React.MouseEvent) {
    hoverBus.emit(null);
    if (event.altKey || event.shiftKey) {
      const scopeIds = activeGroup ? activeGroup.runs : runs.map(r => r.id);
      setSelectedRunIds(
        selectedRunIds.size === 1 && selectedRunIds.has(runId) ? new Set(scopeIds) : new Set([runId]),
      );
      return;
    }
    toggleRun(runId);
  }
  function applyRange() {
    setQueryError(null);
    const a = rangeDraft[0].trim() === '' ? null : Number(rangeDraft[0]);
    const b = rangeDraft[1].trim() === '' ? null : Number(rangeDraft[1]);
    if (a !== null && b !== null && Number.isFinite(a) && Number.isFinite(b)) {
      setAppliedRange([Math.min(a, b), Math.max(a, b)]);
    } else if (a === null && b === null) {
      setAppliedRange(null);
    } else {
      setQueryError(locale === 'zh-CN' ? '请输入完整的起止数值，或同时清空。' : 'Enter both min and max, or leave both empty.');
    }
  }
  function openAddPanelDialog(targetSection?: string) {
    setPanelEditorMode({
      kind: 'create',
      defaultSection: targetSection ?? allSectionNames[0] ?? DEFAULT_CUSTOM_SECTION,
    });
  }
  useEffect(() => {
    if (openAddPanelSignal && openAddPanelSignal > 0) openAddPanelDialog();
  }, [openAddPanelSignal]);

  const overriddenPanelsCount = useMemo(() => {
    let count = 0;
    for (const p of layout.autoPanels.values()) if (hasPanelDisplayOverride(p)) count++;
    for (const p of layout.customPanels) if (hasPanelDisplayOverride(p)) count++;
    return count;
  }, [layout.autoPanels, layout.customPanels]);

  const visibleSectionNames = useMemo(() => sections.map(([name]) => name), [sections]);

  const actions = useRunsSectionActions({
    catalog, tableCatalog, summaryTableEntries, summaryTablesBySection,
    allSectionNames, visibleSectionNames, naturalSectionNames,
    customSectionNames: layout.customSectionNames, sectionRenames: layout.sectionRenames,
    pinnedSections: layout.pinnedSections, collapsedSections: layout.collapsedSections,
    customPanelsCount: layout.customPanels.length, editedMetricPanels: layout.editedMetricPanels,
    dragItem, pendingDelete, prioritize, markLayoutDirty: layout.markLayoutDirty,
    setCollapsedSections: layout.setCollapsedSections, setPinnedSections: layout.setPinnedSections,
    setSectionOrder: layout.setSectionOrder, setCustomSectionNames: layout.setCustomSectionNames,
    setSectionRenames: layout.setSectionRenames, setAutoPanels: layout.setAutoPanels,
    setCustomPanels: layout.setCustomPanels, setVizPanels: layout.setVizPanels,
    setMetricOrder: layout.setMetricOrder, setHiddenMetrics: layout.setHiddenMetrics,
    setHiddenUndo, setTableSectionOverrides: layout.setTableSectionOverrides,
    setSummaryTableOrder: layout.setSummaryTableOrder,
    setExpandedTarget, setExpandedVizPanel, setDragItem, setDragOverSection, setPendingDelete,
  });

  const handleToggleSelectSummaryRow = useCallback((row: TableRowRecord) => {
    setPickedSummaryRows(prev => {
      const next = { ...prev };
      if (next[row.id]) delete next[row.id];
      else next[row.id] = row;
      return next;
    });
  }, []);
  const handleToggleSelectManySummaryRows = useCallback((rowsToToggle: TableRowRecord[], select: boolean) => {
    setPickedSummaryRows(prev => {
      const next = { ...prev };
      for (const r of rowsToToggle) {
        if (select) next[r.id] = r;
        else delete next[r.id];
      }
      return next;
    });
  }, []);

  const gridClass =
    layout.gridCols === 1 ? 'grid-cols-1'
      : layout.gridCols === 2 ? 'grid-cols-1 md:grid-cols-2'
      : layout.gridCols === 4 ? 'grid-cols-1 md:grid-cols-2 xl:grid-cols-4'
      : 'grid-cols-1 md:grid-cols-2 xl:grid-cols-3';

  const expandedView = expandedMetric
    ? buildLineChartView(expandedMetric.panel, expandedMetric.keys, expandedMetric.spec, true)
    : null;
  const expandedMetricBody = expandedMetric && expandedView ? (
    <ExpandedMetricPanelBody
      expandedMetric={expandedMetric}
      view={expandedView}
      expandedScope={metricScope(expandedMetric.spec).scope}
      focus={Boolean(focus)}
      evidence={!!target}
      smoothing={target ? 0 : layout.smoothing}
      metricError={target ? null : metricError}
      loadingMetrics={!target && expandedView.pending}
      theme={theme}
      tooltipMode={layout.tooltipMode}
      hoverBus={hoverBus}
      panelRange={target ? () => target.range ?? null : panelRange}
      runColorMap={runColorMap}
      runLabelMap={runLabelMap}
      clickedStepJump={clickedStepJump}
      hasSampleTables={sampleTableEntries.length > 0}
      expandedChartHandleRef={expandedChartHandleRef}
      expandedBarHandleRef={expandedBarHandleRef}
      onClose={closeExpanded}
      onClearClickedStepJump={() => setClickedStepJump(null)}
      onSetClickedStepJump={setClickedStepJump}
      onOpenRolloutsAt={onOpenRolloutsAt}
      onOpenRunPage={onOpenRunPage}
      onInspectRun={onInspectRun}
      onLegendClick={target ? () => {} : handleLegendClick}
    />
  ) : null;

  const shownVizPanel = focus?.kind === 'panel' && focus.panel === 'viz'
    ? layout.vizPanels.find(p => p.id === focus.id) ?? null
    : expandedVizPanel;
  const expandedVizBody = shownVizPanel ? (
    <ExpandedVizPanelBody
      panel={shownVizPanel}
      runs={selectedRunsObj}
      runColorMap={runColorMap}
      focus={Boolean(focus)}
      theme={theme}
      showLegend={layout.showLegend}
      expandedVizHandleRef={expandedVizHandleRef}
      onClose={() => setExpandedVizPanel(null)}
      onInspectRun={onInspectRun}
    />
  ) : null;

  const summaryCompareDialog = (
    <SampleRowsCompareDialog
      api={api}
      projectId={projectId}
      open={summaryCompareState !== null}
      onOpenChange={open => { if (!open) setSummaryCompareState(null); }}
      title={summaryCompareState?.title ?? ''}
      rows={summaryCompareState?.rows ?? []}
      runMetaMap={runMetaMap}
      onRemoveRow={id => {
        setSummaryCompareState(prev => {
          if (!prev) return null;
          const nextRows = prev.rows.filter(r => r.id !== id);
          return nextRows.length > 0 ? { ...prev, rows: nextRows } : null;
        });
        setPickedSummaryRows(prev => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }}
    />
  );

  if (focus) {
    const focusTable = focus.kind === 'table' ? tableCatalog.find(entry => entry.key === focus.key) : undefined;
    const focusBody = focus.kind === 'table'
      ? focusTable && (
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
            <CollapsibleTableSection
              api={api} projectId={projectId} runs={runs} selectedRunIds={selectedRunList}
              runColorMap={runColorMap} hoverRunId={null} entry={focusTable} displayTitle={focusTable.key}
              revision={samplesRevision} expanded onToggleExpanded={() => {}} defaultGroupByRun
              selectedRowIds={pickedSummaryRowIds} onToggleSelectRow={handleToggleSelectSummaryRow}
              onToggleSelectMany={handleToggleSelectManySummaryRows}
              onCompareRows={(title, rowsToCompare) => setSummaryCompareState({ title, rows: rowsToCompare })}
              onInspectRun={onInspectRun}
            />
          </div>
        )
      : focus.panel === 'viz' ? expandedVizBody : expandedMetricBody;
    return (
      <PageSurface>
        {focusBody || (
          <div className="flex flex-1 items-center justify-center p-10 text-xs text-[var(--ink-muted)]">
            {layout.layoutLoaded ? t('tab.panelMissing') : t('common.loading')}
          </div>
        )}
        {summaryCompareDialog}
      </PageSurface>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      <RunExplorerSidebar
        api={api} projectId={projectId} runs={runs} groups={groups} revision={revision}
        activeGroupId={activeGroupId} workingSetIds={workingSetIds} onChangeWorkingSetIds={setWorkingSetIds}
        selectedRunIds={selectedRunIds} runColorMap={runColorMap} theme={theme}
        viewMode={viewMode} onChangeViewMode={setViewMode} onSelectGroup={onSelectGroup}
        onToggleRun={toggleRun} onSetSelectedRunIds={setSelectedRunIds} onInspectRun={onInspectRun}
        onHoverRun={rid => hoverBus.emit(rid)}
        onOpenCompare={pair => { setCompareInitial(pair); setCompareOpen(true); }}
        onGroupsChanged={onGroupsChanged} runGroupBy={layout.runGroupBy}
        onChangeRunGroupBy={
          controlledChangeRunGroupBy
            ?? (field => { layout.setRunGroupBy(field); layout.markLayoutDirty(800); })
        }
        pinnedRunIds={layout.pinnedRunIds}
        onTogglePinRun={controlledTogglePinRun ?? layout.handleTogglePinRun}
        customRunColors={layout.customRunColors}
        onChangeRunColor={controlledChangeRunColor ?? layout.handleChangeRunColor}
        groupColorMap={groupColorMap} sidebarWidth={sidebarWidth} onChangeSidebarWidth={onChangeSidebarWidth}
        onMatchedRunIdsChange={setSidebarMatchedRunIds}
      />

      {viewMode !== 'full-table' && (
        <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <RunsToolbar
            search={layout.search}
            onChangeSearch={val => layout.setSearch(val)}
            activeGroup={activeGroup} xAxis={layout.xAxis} relativeTime={layout.relativeTime}
            onChangeXAxis={(axis, nextRel) => {
              layout.setXAxis(axis);
              if (nextRel !== undefined) layout.setRelativeTime(nextRel);
              setAppliedRange(null); setRangeDraft(['', '']); layout.markLayoutDirty(800);
            }}
            aggregateEnabled={aggregateEnabled} onToggleAggregate={() => setAggregateEnabled(v => !v)}
            onOpenNewSection={() => setNewSectionOpen(true)} onOpenAddPanel={() => openAddPanelDialog()}
            showSavingIndicator={layout.showSavingIndicator} appliedRange={appliedRange}
            onClearRange={() => { setAppliedRange(null); setRangeDraft(['', '']); }}
            clickedStepJump={clickedStepJump}
            onOpenRolloutsAt={onOpenRolloutsAt} onClearClickedStepJump={() => setClickedStepJump(null)}
            smoothing={layout.smoothing}
            onChangeSmoothing={(val, delayMs = 1500) => { layout.setSmoothing(val); layout.markLayoutDirty(delayMs); }}
            smoothMethod={layout.smoothMethod}
            onChangeSmoothMethod={method => { layout.setSmoothMethod(method); layout.markLayoutDirty(1000); }}
            ignoreOutliers={layout.ignoreOutliers}
            onToggleIgnoreOutliers={() => { layout.setIgnoreOutliers(v => !v); layout.markLayoutDirty(1000); }}
            maxRuns={layout.maxRuns}
            onChangeMaxRuns={v => { layout.setMaxRuns(v); layout.markLayoutDirty(1500); }}
            overriddenPanelsCount={overriddenPanelsCount}
            onClearAllPanelOverrides={actions.handleClearAllPanelOverrides}
            hiddenMetrics={layout.hiddenMetrics}
            onRestoreAllHiddenMetrics={actions.handleRestoreAllHiddenMetrics}
            onRestoreHiddenMetric={actions.handleRestoreHiddenMetric}
            gridCols={layout.gridCols}
            onChangeGridCols={n => {
              layout.setGridCols(n);
              if (n === 4) layout.setSectionPageSize(8);
              else if (n === 3) layout.setSectionPageSize(6);
              layout.markLayoutDirty(1000);
            }}
            sectionPageSize={layout.sectionPageSize} onChangeSectionPageSize={layout.setSectionPageSize}
            logY={layout.logY} onChangeLogY={c => { layout.setLogY(c); layout.markLayoutDirty(1000); }}
            showLegend={layout.showLegend} onChangeShowLegend={c => { layout.setShowLegend(c); layout.markLayoutDirty(1000); }}
            syncCrosshair={layout.syncCrosshair} onChangeSyncCrosshair={c => { layout.setSyncCrosshair(c); layout.markLayoutDirty(1000); }}
            tooltipMode={layout.tooltipMode} onChangeTooltipMode={tm => { layout.setTooltipMode(tm); layout.markLayoutDirty(1000); }}
            rangeDraft={rangeDraft} onChangeRangeDraft={setRangeDraft} onApplyRange={applyRange}
          />

          <div ref={canvasScrollRef} onScroll={onScroll} className="flex-1 overflow-y-auto px-4 py-3">
            <RunsSectionList
              api={api} projectId={projectId} runs={runs} catalog={catalog}
              catalogLoading={catalogLoading} indexingProgress={indexingProgress}
              selectedRunList={selectedRunList} selectedRunsObj={selectedRunsObj} runColorMap={runColorMap}
              samplesRevision={samplesRevision} theme={theme} showLegend={layout.showLegend}
              syncCrosshair={layout.syncCrosshair} tooltipMode={layout.tooltipMode}
              relativeTime={layout.relativeTime} gridClass={gridClass} sectionPageSize={layout.sectionPageSize}
              loadingMetrics={syncingMetrics} layoutError={layout.layoutError}
              layoutConflict={Boolean(layout.layoutConflict)} metricError={metricError}
              queryError={queryError} aggregateError={aggregateError}
              onReloadLayout={layout.reloadLayout} onKeepLocalLayout={layout.keepLocal}
              onRetryLayout={layout.retryLayout} onRefreshMetrics={refreshMetrics}
              sections={sections} numericMetricsCount={numericMetrics.length}
              customPanelsCount={layout.customPanels.length} vizPanelsCount={layout.vizPanels.length}
              summaryTableEntriesCount={summaryTableEntries.length} sampleTableEntriesCount={sampleTableEntries.length}
              customSectionNames={layout.customSectionNames} naturalSectionNames={naturalSectionNames}
              pinnedSections={layout.pinnedSections} collapsedSections={layout.collapsedSections}
              hiddenMetrics={layout.hiddenMetrics} autoPanels={layout.autoPanels}
              sectionLinePanelsBySection={sectionLinePanelsBySection} vizPanelsBySection={vizPanelsBySection}
              summaryTablesBySection={summaryTablesBySection} sectionCardSlices={sectionCardSlices}
              viewportActive={viewport.active} pickedSummaryRowIds={pickedSummaryRowIds}
              dragItem={dragItem} dragOverSection={dragOverSection} crosshairBus={crosshairBus} hoverBus={hoverBus}
              panelQuery={panelQuery} panelRange={panelRange} buildLineChartView={buildLineChartView}
              registerSectionNode={registerSectionNode}
              onExpandAllSections={() => { layout.setCollapsedSections(new Set()); layout.markLayoutDirty(); }}
              onCollapseAllSections={() => { layout.setCollapsedSections(new Set(sections.map(([n]) => n))); layout.markLayoutDirty(); }}
              onToggleSection={actions.toggleSection} onTogglePinSection={actions.togglePinSection}
              onMoveSectionBy={actions.moveSectionBy} onOpenAddPanelDialog={openAddPanelDialog}
              onSetRenameSectionState={setRenameSectionState} onSetPendingDelete={setPendingDelete}
              onSetPanelEditorMode={setPanelEditorMode} onSetExpandedTarget={setExpandedTarget}
              onSetExpandedVizPanel={setExpandedVizPanel} onSetSectionPages={setSectionPages}
              onSetDragItem={setDragItem} onSetDragOverSection={setDragOverSection}
              onEndDrag={actions.endDrag} onDrop={actions.handleDrop}
              onRestoreHiddenMetric={actions.handleRestoreHiddenMetric}
              onRestoreAllHiddenMetrics={actions.handleRestoreAllHiddenMetrics}
              onToggleSelectSummaryRow={handleToggleSelectSummaryRow}
              onToggleSelectManySummaryRows={handleToggleSelectManySummaryRows}
              onCompareSummaryRows={(title, rowsToCompare) => setSummaryCompareState({ title, rows: rowsToCompare })}
              onMoveSummaryTableBy={actions.moveSummaryTableBy}
              onLegendClick={handleLegendClick} onInspectRun={onInspectRun}
              onSetClickedStepJump={setClickedStepJump} onOpenRolloutsAt={onOpenRolloutsAt}
            />
          </div>
        </section>
      )}

      {summaryCompareDialog}

      {compareOpen && (
        <RunCompareDialog
          api={api} projectId={projectId} open={compareOpen} onOpenChange={setCompareOpen}
          runs={runs} catalog={catalog}
          initialLeftId={compareInitial?.[0] ?? selectedRunList[0]}
          initialRightId={compareInitial?.[1] ?? selectedRunList[1]}
          theme={theme}
        />
      )}

      <RunsSectionDialogs
        renameSectionState={renameSectionState} onChangeRenameSectionState={setRenameSectionState}
        onSubmitRenameSection={actions.handleRenameSection}
        newSectionOpen={newSectionOpen} onChangeNewSectionOpen={setNewSectionOpen}
        newSectionDraft={newSectionDraft} onChangeNewSectionDraft={setNewSectionDraft}
        onSubmitNewSection={actions.handleCreateSection}
        pendingDelete={pendingDelete} onChangePendingDelete={setPendingDelete}
        onConfirmDelete={actions.handleConfirmDelete}
        hiddenUndo={hiddenUndo} onRestoreHiddenMetric={actions.handleRestoreHiddenMetric}
        onDismissHiddenUndo={() => setHiddenUndo(null)}
      />

      <Dialog open={!focus && expandedMetric !== null} onOpenChange={open => { if (!open) closeExpanded(); }}>
        <DialogContent className="max-w-5xl" onOpenAutoFocus={e => e.preventDefault()}>
          {!focus && expandedMetricBody}
        </DialogContent>
      </Dialog>

      <Dialog open={!focus && expandedVizPanel !== null} onOpenChange={open => { if (!open) setExpandedVizPanel(null); }}>
        <DialogContent className="max-w-5xl" onOpenAutoFocus={e => e.preventDefault()}>
          {!focus && expandedVizBody}
        </DialogContent>
      </Dialog>

      <PanelEditorDialog
        open={panelEditorMode !== null} mode={panelEditorMode} onClose={() => setPanelEditorMode(null)}
        api={api} projectId={projectId} runs={selectedRunsObj} catalog={catalog}
        allSectionNames={allSectionNames} defaultCustomSection={DEFAULT_CUSTOM_SECTION}
        runLabelMap={runLabelMap} runColorMap={runColorMap}
        groupNameMap={groupNameMap} groupColorMap={groupColorMap}
        cachedScopes={scopes} appliedRange={appliedRange} theme={theme}
        defaults={{
          xAxis: layout.xAxis, smoothing: layout.smoothing, smoothMethod: layout.smoothMethod,
          logY: layout.logY, ignoreOutliers: layout.ignoreOutliers, pointAggregation: layout.pointAggregation,
          maxRuns: layout.maxRuns, useGrouping: layout.useGrouping, groupBy: layout.runGroupBy,
          groupAgg: layout.groupAgg, groupShading: layout.groupShading, showLegend: layout.showLegend,
          relativeTime: layout.relativeTime,
        }}
        onSaveLinePanel={actions.handleSaveEditorLinePanel}
        onResetLoggedPanel={actions.handleResetLoggedPanel}
        onSaveVizPanel={actions.handleSaveEditorVizPanel}
      />
    </div>
  );
}
