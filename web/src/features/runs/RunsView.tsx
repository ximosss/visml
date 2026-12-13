import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowDown, ArrowUp, ArrowUpRight,
  ChevronDown, ChevronLeft, ChevronRight, Download, EyeOff, FolderPlus, GalleryThumbnails,
  GripVertical, Layers, LayoutGrid, Maximize2,
  MoreHorizontal, Pencil, Pin, Plus, RotateCcw,
  Search, Settings2, Trash2, X,
} from 'lucide-react';
import type {
  Api, GroupAggregateResult, JsonObject, LayoutPanel, LayoutRecord, Metric,
  MetricPoint, Run, RunGroup, TableCatalogEntry, TableRowRecord, XAxis,
} from '../../lib/api';
import { ApiError } from '../../lib/api';
import type {
  GroupAggMode, GroupShadingMode, PanelGroupAggMode, PointAggregationMethod, SmoothMethod, TooltipMode,
} from '../../lib/extendedTypes';
import {
  hasExplicitPanelEdits, isSameLayoutPayload, notebookMetricSearch, notebookPanelsForSave,
  reconcileLayoutConflict, serializeProjectLayoutWrite, splitNotebookPanels,
  type LayoutConflictState,
} from '../../lib/notebookLayout';
import { groupExplorerRuns, orderMetricSections, reorderItems } from '../../lib/runExplorer';
import { isSummaryTableEntry } from '../../lib/tables';
import {
  buildGroupColorMap, buildRunColorMap, formatCompactNumber, getSeriesPalette,
  runColor, shortRunLabel, type XAxisFormatMode,
} from '../../lib/colors';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import {
  alignMetricXYSeries, applyPointSampling, applySeriesSmoothing, computeAggregatedBandPoints,
  hasNonFinitePoints, parseSavedVizPanels, seriesToCsv, shouldAutoBarChart, toRelativeTimePoints,
  vizPanelToCsv, type CustomVizPanel,
} from '../../lib/panelBank';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, PageSurface } from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { Select } from '../../components/ui/select';
import { Slider } from '../../components/ui/slider';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table';
import {
  NotebookChart,
  type LineDashKind, type NotebookBandSeries, type NotebookChartHandle, type NotebookSeries,
} from '../../components/notebook/NotebookChart';
import { createCrosshairSyncBus, createHoverSyncBus } from '../../lib/chartSync';
import {
  BarPanelChart, BoxPlotPanelChart, HeatmapPanelChart, HistogramPanelChart,
  ImportancePanelChart, ParallelCoordsChart, PiePanelChart, RadarPanelChart,
  ScalarBarChart, ScatterPanelChart, type PanelChartHandle, type ScalarBarItem,
} from '../../components/notebook/PanelCharts';
import { PanelEditorDialog, type PanelEditorMode } from '../../components/notebook/PanelEditorDialog';
import { CollapsibleTableSection } from '../../components/notebook/DataTablePanel';
import { SampleRowsCompareDialog } from '../../components/notebook/RowCompareDialog';
import { OpenInTabButton } from '../../components/notebook/OpenInTabButton';
import type { ViewTarget } from '../../lib/liveRoute';
import { selectLookaheadSections } from '../../lib/metricScheduler';
import { RunExplorerSidebar } from './RunExplorerSidebar';
import { metricScopeKey, useWorkspaceMetrics, type PanelQuery } from './useWorkspaceMetrics';
import { RunCompareDialog } from './RunCompareDialog';

interface RunsViewProps {
  api: Api;
  projectId: string;
  runs: Run[];
  groups: RunGroup[];
  catalog: Metric[];
  initialLayout?: LayoutRecord | null;
  initialLayoutLoading?: boolean;
  onSyncLayout?: (record: LayoutRecord) => void;
  revision: number;
  metricsRevision?: number;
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
  pinnedRunIds?: Set<string>;
  onSyncPinnedRunIds?: (next: Set<string>) => void;
  runGroupBy?: string;
  onSyncRunGroupBy?: (field: string) => void;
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
  /** Render only this panel/table as a full page (in-app tab), sharing the live layout state. */
  focus?: Extract<ViewTarget, { kind: 'panel' | 'table' }> | null;
}

const DEFAULT_SECTION_PAGE_SIZE = 6;
const DEFAULT_MAX_RUNS = 10;
const DEFAULT_CUSTOM_SECTION = 'Custom';
const TABLE_CATALOG_CACHE = new Map<string, TableCatalogEntry[]>();
const MULTI_METRIC_DASHES: LineDashKind[] = ['solid', 'dashed', 'dotted', 'dashdot'];

function downloadCsvFile(filename: string, csvText: string) {
  const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename.endsWith('.csv') ? filename : `${filename}.csv`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function prettyMetricTitle(key: string): string {
  const parts = key.split('/');
  if (parts.length <= 1) return key;
  return parts.slice(1).join(' / ');
}

function prettyTableTitle(key: string, sectionName: string): string {
  if (key.startsWith(`${sectionName}/`)) {
    return key.slice(sectionName.length + 1);
  }
  return key;
}

export function RunsView({
  api,
  projectId,
  runs,
  groups,
  catalog,
  initialLayout = null,
  initialLayoutLoading = false,
  onSyncLayout,
  revision,
  metricsRevision = 0,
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
  pinnedRunIds: controlledPinnedRunIds,
  onSyncPinnedRunIds,
  runGroupBy: controlledRunGroupBy,
  onSyncRunGroupBy,
  sidebarWidth,
  onChangeSidebarWidth,
  onSelectGroup,
  onInspectRun,
  onOpenRunPage,
  onOpenRolloutsAt,
  onGroupsChanged,
  openAddPanelSignal,
  openCompareSignal,
  focus = null,
}: RunsViewProps) {
  const { t } = useI18n();
  // Only Explorer + Charts (default) or Full-Width Table (no split-table mode!)
  const [viewMode, setViewMode] = useState<'explorer' | 'full-table'>('explorer');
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
  // Real-time ordered run IDs matching Layer 1 (Working Set) + Layer 2 (Search/Filter/Group/Sort) from the sidebar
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

  // Synchronously parse initialLayout on mount so returning from Ideas/Overview
  // or switching back to a cached project renders on frame 1 with zero layout flicker.
  const initialSplitRef = useRef<ReturnType<typeof splitNotebookPanels> | null | undefined>(undefined);
  if (initialSplitRef.current === undefined) {
    initialSplitRef.current = initialLayout ? splitNotebookPanels(initialLayout.payload.panels) : null;
  }
  const initLayoutPayload = initialLayout?.payload;
  const initGridCols = initLayoutPayload?.grid_cols ?? 3;

  // Global chart controls (persisted in workspace layout)
  const [search, setSearch] = useState(() => initLayoutPayload?.filter_regex ?? '');
  const [smoothing, setSmoothing] = useState(() => initLayoutPayload?.global_smooth ?? 0);
  const [smoothMethod, setSmoothMethod] = useState<SmoothMethod>(() => initLayoutPayload?.global_smooth_method ?? 'ema');
  const [xAxis, setXAxis] = useState<XAxis>(() => initLayoutPayload?.x_axis ?? 'defined');
  const [logY, setLogY] = useState(() => initLayoutPayload?.global_log_y ?? false);
  const [ignoreOutliers, setIgnoreOutliers] = useState(() => initLayoutPayload?.ignore_outliers ?? false);
  const [pointAggregation, setPointAggregation] = useState<PointAggregationMethod>('full');
  const [maxRuns, setMaxRuns] = useState(() => initLayoutPayload?.max_runs ?? DEFAULT_MAX_RUNS);
  const [sectionPageSize, setSectionPageSize] = useState<6 | 8>(() => (initGridCols === 4 ? 8 : DEFAULT_SECTION_PAGE_SIZE));
  const [useGrouping, setUseGrouping] = useState(false);
  const [internalRunGroupBy, setInternalRunGroupBy] = useState(() =>
    initialLayout
      ? (initialLayout.generated && initialLayout.payload.group_by === undefined && groups.length > 0
          ? 'groups'
          : (initialLayout.payload.group_by ?? ''))
      : '',
  );
  const runGroupBy = controlledRunGroupBy !== undefined ? controlledRunGroupBy : internalRunGroupBy;
  const setRunGroupBy = (field: string) => {
    setInternalRunGroupBy(field);
    onSyncRunGroupBy?.(field);
  };
  const [groupAgg, setGroupAgg] = useState<GroupAggMode>(() => initLayoutPayload?.group_agg ?? 'mean');
  const [groupShading, setGroupShading] = useState<GroupShadingMode>(() => initLayoutPayload?.group_shading ?? 'minmax');
  const [showLegend, setShowLegend] = useState(() => initLayoutPayload?.show_legend ?? true);
  const [syncCrosshair, setSyncCrosshair] = useState(() => initLayoutPayload?.sync_crosshair ?? false);
  const [tooltipMode, setTooltipMode] = useState<TooltipMode>(() => initLayoutPayload?.tooltip_mode ?? 'all');
  const [relativeTime, setRelativeTime] = useState(() => initLayoutPayload?.relative_time ?? true);
  const [gridCols, setGridCols] = useState<1 | 2 | 3 | 4>(() => initGridCols);
  const [internalCustomRunColors, setInternalCustomRunColors] = useState<Record<string, string>>(
    () => initLayoutPayload?.run_colors ?? {},
  );
  const customRunColors = controlledCustomRunColors ?? internalCustomRunColors;
  const [internalPinnedRunIds, setInternalPinnedRunIds] = useState<Set<string>>(
    () => new Set(initLayoutPayload?.pinned_runs ?? []),
  );
  const pinnedRunIds = controlledPinnedRunIds ?? internalPinnedRunIds;
  const [rangeDraft, setRangeDraft] = useState<[string, string]>(['', '']);
  const [appliedRange, setAppliedRange] = useState<[number, number] | null>(null);
  const crosshairBus = useMemo(() => createCrosshairSyncBus(), []);
  const expandedChartHandleRef = useRef<NotebookChartHandle | null>(null);
  const expandedBarHandleRef = useRef<PanelChartHandle | null>(null);
  const expandedVizHandleRef = useRef<PanelChartHandle | null>(null);

  // Free section & panel organization state (drag-and-drop + custom sections + section renames + hidden logged metrics)
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(
    () => new Set(initLayoutPayload?.collapsed_sections ?? []),
  );
  const autoCollapseAppliedRef = useRef(Boolean(initialLayout && !initialLayout.generated && initialLayout.revision > 0));
  const [sectionOrder, setSectionOrder] = useState<string[]>(() => initLayoutPayload?.section_order ?? []);
  const [pinnedSections, setPinnedSections] = useState<string[]>(() => initLayoutPayload?.pinned_sections ?? []);
  const [customSectionNames, setCustomSectionNames] = useState<string[]>(() => initLayoutPayload?.custom_sections ?? []);
  const [sectionRenames, setSectionRenames] = useState<Record<string, string>>(() => initLayoutPayload?.section_renames ?? {});
  const [hiddenMetrics, setHiddenMetrics] = useState<string[]>(() => initLayoutPayload?.hidden_metrics ?? []);
  const [hiddenUndo, setHiddenUndo] = useState<{ key: string; title: string } | null>(null);
  useEffect(() => {
    if (!hiddenUndo) return;
    const timer = window.setTimeout(() => setHiddenUndo(null), 8000);
    return () => window.clearTimeout(timer);
  }, [hiddenUndo]);
  const [newSectionOpen, setNewSectionOpen] = useState(false);
  const [newSectionDraft, setNewSectionDraft] = useState('');
  const [renameSectionState, setRenameSectionState] = useState<{ from: string; draft: string } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<
    | { kind: 'logged' | 'custom-line' | 'viz'; id: string; title: string }
    | { kind: 'section'; name: string }
    | null
  >(null);
  const [metricOrder, setMetricOrder] = useState<string[]>(() =>
    initialSplitRef.current ? [...initialSplitRef.current.automatic.keys()] : [],
  );
  const [dragOverSection, setDragOverSection] = useState<string | null>(null);
  const [dragItem, setDragItem] = useState<
    | { kind: 'section'; name: string }
    | { kind: 'metric'; key: string; fromSection: string }
    | { kind: 'viz'; id: string; fromSection: string }
    | { kind: 'custom-line'; id: string; fromSection: string }
    | { kind: 'table'; key: string; fromSection: string }
    | null
  >(null);

  const [sectionPages, setSectionPages] = useState<Record<string, number>>({});
  const [visibleSections, setVisibleSections] = useState<Set<string>>(() => new Set());
  const [scrollDirection, setScrollDirection] = useState<'down' | 'up'>('down');
  const lastScrollTopRef = useRef(0);
  const canvasScrollRef = useRef<HTMLDivElement | null>(null);
  const sectionNodesRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const sectionObserverRef = useRef<IntersectionObserver | null>(null);
  const [queryError, setQueryError] = useState<string | null>(null);

  // Fullscreen expand & unified W&B-style Panel Editor Modal
  const [expandedTarget, setExpandedTarget] = useState<
    | { kind: 'logged'; metricKey: string; section: string }
    | { kind: 'custom'; panelId: string; section: string }
    | null
  >(null);
  const [expandedVizPanel, setExpandedVizPanel] = useState<CustomVizPanel | null>(null);
  const [panelEditorMode, setPanelEditorMode] = useState<PanelEditorMode | null>(null);

  // Run Compare dialog
  const [compareOpen, setCompareOpen] = useState(false);
  const [compareInitial, setCompareInitial] = useState<[string, string] | null>(null);

  // Logged Tables & Media catalog: Plan A keeps summary small tables inside matching metric sections, sample/media tables in Rollouts
  const [tableCatalog, setTableCatalog] = useState<TableCatalogEntry[]>(
    () => TABLE_CATALOG_CACHE.get(`${projectId}:${metricsRevision}`) ?? [],
  );
  const [summaryTableOrder, setSummaryTableOrder] = useState<string[]>(() => initLayoutPayload?.summary_table_order ?? []);
  const [tableSectionOverrides, setTableSectionOverrides] = useState<Record<string, string>>(
    () => initLayoutPayload?.table_section_overrides ?? {},
  );
  const [pickedSummaryRows, setPickedSummaryRows] = useState<Record<string, TableRowRecord>>({});
  const [summaryCompareState, setSummaryCompareState] = useState<{ title: string; rows: TableRowRecord[] } | null>(null);
  const [clickedStepJump, setClickedStepJump] = useState<{ step: number; runId?: string } | null>(null);

  // Group Seed Aggregation
  const [aggregateEnabled, setAggregateEnabled] = useState(false);
  const [aggregateResult, setAggregateResult] = useState<GroupAggregateResult | null>(null);
  const [aggregateError, setAggregateError] = useState<string | null>(null);

  // Saved Layout (GET/PUT /layouts/runs — standard debounced auto-save without flicker/loop)
  const [layoutRecord, setLayoutRecord] = useState<LayoutRecord | null>(() => initialLayout);
  const [layoutLoaded, setLayoutLoaded] = useState(() => Boolean(initialLayout));
  const [autoPanels, setAutoPanels] = useState<Map<string, LayoutPanel>>(
    () => initialSplitRef.current?.automatic ?? new Map(),
  );
  const [reloadLayout, setReloadLayout] = useState(0);
  const [layoutError, setLayoutError] = useState<string | null>(null);
  const [layoutConflict, setLayoutConflict] = useState<LayoutConflictState | null>(null);
  const layoutConflictRef = useRef<LayoutConflictState | null>(null);
  const editRevision = useRef(0);
  const savedEditRevision = useRef(0);
  const saveDelayRef = useRef(1000);
  const [saveSeq, setSaveSeq] = useState(0);
  const layoutWrite = useRef<AbortController | null>(null);
  const layoutSavingRef = useRef(false);
  const layoutRevisionRef = useRef(initialLayout?.revision ?? 0);
  const committedLayoutPayloadRef = useRef<LayoutRecord['payload'] | null>(
    initialLayout?.payload ?? null,
  );
  useEffect(() => () => layoutWrite.current?.abort(), []);
  const [customPanels, setCustomPanels] = useState<LayoutPanel[]>(() =>
    initialSplitRef.current
      ? initialSplitRef.current.pinned
          .filter(p => p.custom || p.metric_keys.length !== 1)
          .map(p => ({ ...p, custom: true, pinned: false }))
      : [],
  );
  const [vizPanels, setVizPanels] = useState<CustomVizPanel[]>(
    () => (initLayoutPayload ? parseSavedVizPanels(initLayoutPayload.viz_panels) : []),
  );
  const [showSavingIndicator, setShowSavingIndicator] = useState(false);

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
  const groupsCountRef = useRef(groups.length);
  groupsCountRef.current = groups.length;

  // Hydrate saved layout from preloaded initialLayout when available (avoids redundant GET /layouts/runs)
  const applyLayoutRecord = useCallback((record: LayoutRecord) => {
    const { automatic, pinned } = splitNotebookPanels(record.payload.panels);
    setLayoutRecord(record);
    layoutRevisionRef.current = record.revision;
    committedLayoutPayloadRef.current = record.payload;
    layoutConflictRef.current = null;
    setLayoutConflict(null);
    setLayoutError(null);
    editRevision.current = 0;
    savedEditRevision.current = 0;
    setSaveSeq(0);
    setAutoPanels(automatic);
    setMetricOrder([...automatic.keys()]);
    setCustomPanels(
      pinned
        .filter(p => p.custom || p.metric_keys.length !== 1)
        .map(p => ({ ...p, custom: true, pinned: false })),
    );
    setVizPanels(parseSavedVizPanels(record.payload.viz_panels));
    setCustomSectionNames(record.payload.custom_sections ?? []);
    setSectionRenames(record.payload.section_renames ?? {});
    setHiddenMetrics(record.payload.hidden_metrics ?? []);
    setSmoothing(record.payload.global_smooth ?? 0);
    setSmoothMethod(record.payload.global_smooth_method ?? 'ema');
    setLogY(record.payload.global_log_y ?? false);
    setIgnoreOutliers(record.payload.ignore_outliers ?? false);
    setPointAggregation('full');
    setMaxRuns(record.payload.max_runs ?? DEFAULT_MAX_RUNS);
    setUseGrouping(false);
    const loadedGroupBy = record.generated && record.payload.group_by === undefined && groupsCountRef.current > 0
      ? 'groups'
      : (record.payload.group_by ?? '');
    setInternalRunGroupBy(loadedGroupBy);
    if (record.payload.group_by !== undefined || !record.generated) {
      onSyncRunGroupBy?.(loadedGroupBy);
    }
    setGroupAgg(record.payload.group_agg ?? 'mean');
    setGroupShading(record.payload.group_shading ?? 'minmax');
    setShowLegend(record.payload.show_legend ?? true);
    setSyncCrosshair(record.payload.sync_crosshair ?? false);
    setTooltipMode(record.payload.tooltip_mode ?? 'all');
    setRelativeTime(record.payload.relative_time ?? true);
    const loadedCols = record.payload.grid_cols ?? 3;
    setGridCols(loadedCols);
    setSectionPageSize(loadedCols === 4 ? 8 : 6);
    const loadedColors = record.payload.run_colors ?? {};
    setInternalCustomRunColors(loadedColors);
    onSyncCustomRunColors?.(loadedColors);
    const loadedPinned = new Set(record.payload.pinned_runs ?? []);
    setInternalPinnedRunIds(loadedPinned);
    onSyncPinnedRunIds?.(loadedPinned);
    setTableSectionOverrides(record.payload.table_section_overrides ?? {});
    setSummaryTableOrder(record.payload.summary_table_order ?? []);
    if (record.payload.x_axis) setXAxis(record.payload.x_axis);
    setSearch(record.payload.filter_regex ?? '');
    setCollapsedSections(new Set(record.payload.collapsed_sections ?? []));
    autoCollapseAppliedRef.current = !record.generated && record.revision > 0;
    setSectionOrder(record.payload.section_order ?? []);
    setPinnedSections(record.payload.pinned_sections ?? []);
    setLayoutLoaded(true);
  }, [onSyncRunGroupBy, onSyncCustomRunColors, onSyncPinnedRunIds]);

  const hydratedProjectRef = useRef<string>(initialLayout ? projectId : '');
  useEffect(() => {
    if (reloadLayout === 0 && initialLayout && hydratedProjectRef.current !== projectId) {
      hydratedProjectRef.current = projectId;
      setLayoutError(null);
      applyLayoutRecord(initialLayout);
      return;
    }
    if (reloadLayout === 0 && hydratedProjectRef.current === projectId) return;
    // Wait for NotebookApp's in-flight layout request instead of firing a duplicate GET /layouts/runs.
    if (reloadLayout === 0 && !initialLayout && initialLayoutLoading) {
      setLayoutLoaded(false);
      return;
    }
    const ctrl = new AbortController();
    setLayoutError(null);
    setLayoutLoaded(false);
    api.getLayout(projectId, 'runs', ctrl.signal).then(record => {
      if (ctrl.signal.aborted) return;
      hydratedProjectRef.current = projectId;
      applyLayoutRecord(record);
      onSyncLayout?.(record);
    }).catch(error => {
      if (!ctrl.signal.aborted) setLayoutError(error instanceof Error ? error.message : 'Failed to load layout');
    });
    return () => ctrl.abort();
  }, [api, projectId, reloadLayout, initialLayout, initialLayoutLoading, applyLayoutRecord, onSyncLayout]);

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

  useEffect(() => {
    hoverBus.emit(null);
  }, [selectedRunIds, hoverBus]);

  useEffect(() => {
    if (!activeGroupId) setAggregateEnabled(false);
  }, [activeGroupId]);

  useEffect(() => {
    const cacheKey = `${projectId}:${metricsRevision}`;
    const cached = TABLE_CATALOG_CACHE.get(cacheKey);
    if (cached) {
      setTableCatalog(cached);
      return;
    }
    const ctrl = new AbortController();
    // Defer table catalog lookup slightly so initial metric charts never compete with it.
    const timer = window.setTimeout(() => {
      api
        .tableCatalog(projectId, ctrl.signal)
        .then(list => {
          if (ctrl.signal.aborted) return;
          if (TABLE_CATALOG_CACHE.size > 12) TABLE_CATALOG_CACHE.clear();
          TABLE_CATALOG_CACHE.set(cacheKey, list);
          setTableCatalog(list);
        })
        .catch(() => {
          if (!ctrl.signal.aborted) setTableCatalog([]);
        });
    }, 220);
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [api, projectId, metricsRevision]);

  function markLayoutDirty(delayMs = 1000) {
    editRevision.current++;
    saveDelayRef.current = delayMs;
    setSaveSeq(v => v + 1);
  }

  const metricSeriesPalette = useMemo(() => getSeriesPalette(theme), [theme]);

  const runByIdMap = useMemo(() => {
    const map = new Map<string, Run>();
    runs.forEach(r => map.set(r.id, r));
    return map;
  }, [runs]);

  const runRowCountMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of runs) map.set(r.id, r.row_count || 0);
    return map;
  }, [runs]);

  const runByteCountMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of runs) {
      if (typeof r.total_bytes === 'number' && r.total_bytes > 0) {
        map.set(r.id, r.total_bytes);
      }
    }
    return map;
  }, [runs]);

  const effectiveRunRevisions = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of runs) map.set(r.id, r.revision || 0);
    if (liveRunRevisions) {
      for (const [rid, rev] of liveRunRevisions.entries()) {
        const prev = map.get(rid) ?? 0;
        if (rev > prev) map.set(rid, rev);
      }
    }
    return map;
  }, [runs, liveRunRevisions]);

  const groupNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of groups) map.set(g.id, g.name);
    return map;
  }, [groups]);

  const groupColorMap = useMemo(() => {
    if (controlledGroupColorMap) return controlledGroupColorMap;
    if (!runGroupBy) return new Map<string, string>();
    const labels = groupExplorerRuns(runs, runGroupBy, groupNameMap)
      .map(([label]) => label)
      .filter((label): label is string => label !== null);
    return buildGroupColorMap(labels, theme);
  }, [controlledGroupColorMap, runs, runGroupBy, groupNameMap, theme]);

  const runLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    runs.forEach(r => map.set(r.id, shortRunLabel(r.name, r.id)));
    return map;
  }, [runs]);

  function handleChangeRunColor(runId: string, color: string | null) {
    const next = { ...customRunColors };
    if (!color) delete next[runId];
    else next[runId] = color;
    setInternalCustomRunColors(next);
    onSyncCustomRunColors?.(next);
    markLayoutDirty(800);
  }

  function handleTogglePinRun(runId: string) {
    const next = new Set(pinnedRunIds);
    if (next.has(runId)) next.delete(runId);
    else next.add(runId);
    setInternalPinnedRunIds(next);
    onSyncPinnedRunIds?.(next);
    markLayoutDirty(800);
  }

  function renderVizPanel(
    vp: CustomVizPanel,
    height: number,
    opts?: {
      maxLegendItems?: number;
      onOverflowLegendClick?: () => void;
      handleRef?: React.MutableRefObject<PanelChartHandle | null>;
    },
  ) {
    switch (vp.kind) {
      case 'scatter':
        return (
          <ScatterPanelChart
            runs={selectedRunsObj}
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
            maxLegendItems={opts?.maxLegendItems ?? 4}
            onOverflowLegendClick={opts?.onOverflowLegendClick}
            handleRef={opts?.handleRef}
            onInspectRun={onInspectRun}
          />
        );
      case 'bar':
        return (
          <BarPanelChart
            runs={selectedRunsObj}
            colorMap={runColorMap}
            yPath={vp.yPath}
            orientation={vp.orientation ?? 'horizontal'}
            groupBy={vp.groupBy}
            sort={vp.sort ?? 'desc'}
            height={height}
            theme={theme}
            handleRef={opts?.handleRef}
            onInspectRun={onInspectRun}
          />
        );
      case 'parallel':
        return (
          <ParallelCoordsChart
            runs={selectedRunsObj}
            dimensions={vp.dimensions}
            colorPath={vp.colorPath}
            height={height}
            theme={theme}
            handleRef={opts?.handleRef}
          />
        );
      case 'pie':
        return (
          <PiePanelChart
            runs={selectedRunsObj}
            colorMap={runColorMap}
            mode={vp.mode}
            groupBy={vp.groupBy}
            valuePath={vp.valuePath}
            donut={vp.donut ?? true}
            height={height}
            theme={theme}
            handleRef={opts?.handleRef}
            onInspectRun={onInspectRun}
          />
        );
      case 'histogram':
        return (
          <HistogramPanelChart
            runs={selectedRunsObj}
            valuePath={vp.valuePath}
            bins={vp.bins}
            height={height}
            theme={theme}
            handleRef={opts?.handleRef}
          />
        );
      case 'boxplot':
        return (
          <BoxPlotPanelChart
            runs={selectedRunsObj}
            valuePath={vp.valuePath}
            groupBy={vp.groupBy}
            height={height}
            theme={theme}
            handleRef={opts?.handleRef}
          />
        );
      case 'heatmap':
        return (
          <HeatmapPanelChart
            runs={selectedRunsObj}
            xPath={vp.xPath}
            yPath={vp.yPath}
            valuePath={vp.valuePath}
            height={height}
            theme={theme}
            handleRef={opts?.handleRef}
          />
        );
      case 'radar':
        return (
          <RadarPanelChart
            runs={selectedRunsObj}
            colorMap={runColorMap}
            metricPaths={vp.metricPaths}
            normalize={vp.normalize ?? true}
            height={height}
            theme={theme}
            handleRef={opts?.handleRef}
          />
        );
      case 'importance':
        return (
          <ImportancePanelChart
            runs={selectedRunsObj}
            targetPath={vp.targetPath}
            method={vp.method ?? 'pearson'}
            height={height}
            theme={theme}
            handleRef={opts?.handleRef}
          />
        );
    }
  }

  // Reset sidebar-matched runs cleanly when switching projects
  useEffect(() => {
    setSidebarMatchedRunIds(null);
  }, [projectId]);

  // Layer 3 Effective Runs = (Working Set ∩ Search/Filter/Group Matched) ∩ Eye-On, in exact sidebar order!
  // Drives right-hand Sections & Charts in real time (WYSIWYG).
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
    for (const metric of catalog) {
      if (metric.runs.length > 0) {
        map.set(metric.key, new Set(metric.runs));
      }
    }
    return map;
  }, [catalog]);

  // Resolve the exact selected runs that actually logged a panel's metrics before applying maxRuns.
  // Prevents blank charts when a metric section (e.g. run_16) is owned by runs outside the first 10 runs.
  const resolveRunsForPanel = useCallback(
    (keys: readonly string[], effMaxRuns: number, needsAllRuns: boolean): string[] => {
      if (selectedRunList.length === 0) return [];
      let union: Set<string> | null = null;
      let allKnown = keys.length > 0;
      for (const k of keys) {
        const set = catalogRunSetByKey.get(k);
        if (!set) {
          allKnown = false;
          break;
        }
        if (!union) union = new Set(set);
        else for (const rid of set) union.add(rid);
      }
      const candidates = allKnown && union
        ? selectedRunList.filter(rid => union.has(rid))
        : selectedRunList;
      return needsAllRuns ? candidates : candidates.slice(0, effMaxRuns);
    },
    [selectedRunList, catalogRunSetByKey],
  );
  const selectedRunsObj = useMemo(() => {
    const out: Run[] = [];
    for (const rid of selectedRunList) {
      const r = runByIdMap.get(rid);
      if (r) out.push(r);
    }
    return out;
  }, [selectedRunList, runByIdMap]);

  const hiddenMetricSet = useMemo(() => new Set(hiddenMetrics), [hiddenMetrics]);
  const resolveNaturalSection = (raw: string | undefined) => {
    const base = raw || 'Metrics';
    return sectionRenames[base] || base;
  };

  // Metrics filtered by hidden list, selected runs & search, sorted by drag-and-drop metricOrder
  const numericMetrics = useMemo(() => {
    const filter = notebookMetricSearch(search);
    const orderRank = new Map(metricOrder.map((key, idx) => [key, idx]));
    return catalog
      .filter(metric => {
        if (!metric.numeric) return false;
        if (hiddenMetricSet.has(metric.key)) return false;
        if (effectiveRunIdSet.size === 0) return false;
        if (metric.runs.length > 0 && !metric.runs.some(r => effectiveRunIdSet.has(r))) {
          return false;
        }
        if (!filter) return true;
        const effectiveSec = autoPanels.get(metric.key)?.section || resolveNaturalSection(metric.section);
        const effectiveTitle = autoPanels.get(metric.key)?.title || '';
        return filter.test(metric.key) || filter.test(effectiveSec) || (effectiveTitle ? filter.test(effectiveTitle) : false);
      })
      .sort((a, b) => (orderRank.get(a.key) ?? Infinity) - (orderRank.get(b.key) ?? Infinity));
  }, [catalog, hiddenMetricSet, effectiveRunIdSet, search, metricOrder, autoPanels, sectionRenames]);

  const matchingTableEntries = useMemo(() => {
    const filter = notebookMetricSearch(search);
    return tableCatalog.filter(entry => {
      if (effectiveRunIdSet.size === 0) return false;
      const hasSelectedRun = entry.runs.some(r => effectiveRunIdSet.has(r));
      if (!hasSelectedRun) return false;
      if (!filter) return true;
      return filter.test(entry.key) || filter.test(entry.section);
    });
  }, [tableCatalog, effectiveRunIdSet, search]);

  const summaryTableEntries = useMemo(() => {
    const list = matchingTableEntries.filter(isSummaryTableEntry);
    const rank = new Map(summaryTableOrder.map((k, idx) => [k, idx]));
    return [...list].sort((a, b) => {
      const ra = rank.get(a.key);
      const rb = rank.get(b.key);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return a.key.localeCompare(b.key);
    });
  }, [matchingTableEntries, summaryTableOrder]);

  const summaryTablesBySection = useMemo(() => {
    const map = new Map<string, TableCatalogEntry[]>();
    for (const entry of summaryTableEntries) {
      const sec = tableSectionOverrides[entry.key] || resolveNaturalSection(entry.section);
      const arr = map.get(sec) ?? [];
      arr.push(entry);
      map.set(sec, arr);
    }
    return map;
  }, [summaryTableEntries, tableSectionOverrides, sectionRenames]);

  const sampleTableEntries = useMemo(
    () => matchingTableEntries.filter(entry => !isSummaryTableEntry(entry)),
    [matchingTableEntries],
  );
  const pickedSummaryRowIds = useMemo(() => new Set(Object.keys(pickedSummaryRows)), [pickedSummaryRows]);

  function moveSummaryTableBy(sectionName: string, key: string, delta: -1 | 1) {
    const list = summaryTablesBySection.get(sectionName) ?? [];
    const keys = list.map(e => e.key);
    const idx = keys.indexOf(key);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= keys.length) return;
    const allKeys = summaryTableEntries.map(e => e.key);
    setSummaryTableOrder(reorderItems(allKeys, keys[idx], keys[target]));
    markLayoutDirty();
  }

  const sectionLinePanelsBySection = useMemo(() => {
    const map = new Map<string, LayoutPanel[]>();
    for (const panel of customPanels) {
      const sec = panel.section || DEFAULT_CUSTOM_SECTION;
      const arr = map.get(sec) ?? [];
      arr.push(panel);
      map.set(sec, arr);
    }
    return map;
  }, [customPanels]);

  const vizPanelsBySection = useMemo(() => {
    const map = new Map<string, CustomVizPanel[]>();
    for (const vp of vizPanels) {
      const sec = vp.section || DEFAULT_CUSTOM_SECTION;
      const arr = map.get(sec) ?? [];
      arr.push(vp);
      map.set(sec, arr);
    }
    return map;
  }, [vizPanels]);

  const naturalSectionNames = useMemo(() => {
    const set = new Set<string>();
    for (const m of catalog) {
      if (m.numeric) set.add(resolveNaturalSection(m.section));
    }
    for (const entry of summaryTableEntries) {
      set.add(resolveNaturalSection(entry.section));
    }
    return set;
  }, [catalog, summaryTableEntries, sectionRenames]);

  // Sections ordered freely by pinnedSections + sectionOrder (curves + custom panels + summary tables share sections)
  const sections = useMemo(() => {
    const map = new Map<string, Metric[]>();
    for (const customSec of customSectionNames) {
      map.set(customSec, []);
    }
    for (const metric of numericMetrics) {
      const overrideSec = autoPanels.get(metric.key)?.section;
      const sec = overrideSec || resolveNaturalSection(metric.section);
      const arr = map.get(sec) ?? [];
      arr.push(metric);
      map.set(sec, arr);
    }
    for (const sec of sectionLinePanelsBySection.keys()) {
      if (!map.has(sec)) map.set(sec, []);
    }
    for (const sec of vizPanelsBySection.keys()) {
      if (!map.has(sec)) map.set(sec, []);
    }
    for (const sec of summaryTablesBySection.keys()) {
      if (!map.has(sec)) map.set(sec, []);
    }
    const orderedNames = orderMetricSections([...map.keys()], pinnedSections, sectionOrder);
    return orderedNames.map(name => [name, map.get(name) ?? []] as [string, Metric[]]);
  }, [
    numericMetrics,
    autoPanels,
    pinnedSections,
    sectionOrder,
    customSectionNames,
    sectionRenames,
    sectionLinePanelsBySection,
    vizPanelsBySection,
    summaryTablesBySection,
  ]);

  const allSectionNames = useMemo(() => sections.map(([n]) => n), [sections]);

  // On large projects (>4 sections) without a saved collapsed_sections layout, keep only
  // the top 3 sections expanded initially so opening the workspace doesn't flood hundreds of queries.
  const needsAutoCollapse = layoutLoaded && !autoCollapseAppliedRef.current && allSectionNames.length > 4;
  useEffect(() => {
    if (!layoutLoaded || autoCollapseAppliedRef.current || allSectionNames.length === 0) return;
    autoCollapseAppliedRef.current = true;
    if (allSectionNames.length > 4) {
      setCollapsedSections(new Set(allSectionNames.slice(3)));
    }
  }, [layoutLoaded, allSectionNames]);

  function panelQuery(panel: LayoutPanel | undefined, keys: string[], priority: 0 | 1 = 0): PanelQuery {
    const queryKeys = panel?.x_metric ? [...new Set([...keys, panel.x_metric])] : keys;
    const axis: XAxis = panel?.x_metric ? 'step' : (panel?.x_axis ?? xAxis);
    const effMaxRuns = panel?.max_runs ?? maxRuns;
    const effGroupAgg: PanelGroupAggMode = panel?.group_agg ?? 'none';
    const needsAllRuns = effGroupAgg !== 'none' || aggregateEnabled;
    const runIds = resolveRunsForPanel(queryKeys, effMaxRuns, needsAllRuns);
    // Always fetch unsmoothed series from the compact server series cache (smooth: 0)
    // and apply EMA / running average / Gaussian smoothing client-side at 60fps with 0 rescans.
    return { keys: queryKeys, axis, smooth: 0, runIds, priority };
  }
  function panelRange(axis: XAxis) {
    return axis === xAxis ? appliedRange : null;
  }

  const focusPanelTarget = focus?.kind === 'panel' && focus.panel !== 'viz' ? focus : null;
  const expandedMetric = useMemo(() => {
    const resolved = focusPanelTarget
      ? focusPanelTarget.panel === 'logged'
        ? { kind: 'logged' as const, metricKey: focusPanelTarget.id, section: '' }
        : { kind: 'custom' as const, panelId: focusPanelTarget.id, section: '' }
      : expandedTarget;
    if (!resolved) return null;
    if (resolved.kind === 'logged') {
      const panel = autoPanels.get(resolved.metricKey);
      const keys = panel?.metric_keys?.length ? panel.metric_keys : [resolved.metricKey];
      const spec = panelQuery(panel, keys);
      const title = panel?.title || prettyMetricTitle(resolved.metricKey);
      return {
        kind: 'logged' as const,
        metricKey: resolved.metricKey,
        section: panel?.section || resolved.section,
        panel,
        keys,
        spec,
        title,
      };
    }
    const panel = customPanels.find(p => p.id === resolved.panelId);
    if (!panel) return null;
    const spec = panelQuery(panel, panel.metric_keys);
    const title = panel.title || panel.metric_keys.map(prettyMetricTitle).join(', ');
    return {
      kind: 'custom' as const,
      panelId: panel.id,
      section: panel.section || resolved.section,
      panel,
      keys: panel.metric_keys,
      spec,
      title,
    };
  }, [expandedTarget, focusPanelTarget?.panel, focusPanelTarget?.id, autoPanels, customPanels, smoothMethod, smoothing, xAxis]);

  // Track which expanded sections are currently in (or within 140px of) the scroll viewport so
  // P0 fetches strictly target what the user sees, while adjacent sections/pages prefetch as P1.
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const rootEl = canvasScrollRef.current;
    const observer = new IntersectionObserver(
      entries => {
        setVisibleSections(prev => {
          let changed = false;
          const next = new Set(prev);
          for (const entry of entries) {
            const name = (entry.target as HTMLElement).dataset.sectionName;
            if (!name) continue;
            if (entry.isIntersecting) {
              if (!next.has(name)) {
                next.add(name);
                changed = true;
              }
            } else if (next.has(name)) {
              next.delete(name);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      },
      { root: rootEl, rootMargin: '140px 0px', threshold: 0 },
    );
    sectionObserverRef.current = observer;
    for (const node of sectionNodesRef.current.values()) {
      observer.observe(node);
    }
    return () => {
      observer.disconnect();
      if (sectionObserverRef.current === observer) sectionObserverRef.current = null;
    };
  }, [viewMode, focus]);

  const registerSectionNode = useCallback((sectionName: string, el: HTMLDivElement | null) => {
    const prev = sectionNodesRef.current.get(sectionName);
    if (prev && prev !== el) {
      sectionObserverRef.current?.unobserve(prev);
      sectionNodesRef.current.delete(sectionName);
    }
    if (el) {
      el.dataset.sectionName = sectionName;
      sectionNodesRef.current.set(sectionName, el);
      sectionObserverRef.current?.observe(el);
    }
  }, []);

  // Build section pagination slices once so both metric queries and DOM render use the exact same 6/8 cards.
  const sectionCardSlices = useMemo(() => {
    const map = new Map<
      string,
      {
        totalCards: number;
        totalPages: number;
        safePage: number;
        pageStart: number;
        pageEnd: number;
        pageViz: CustomVizPanel[];
        pageCustomLines: LayoutPanel[];
        pageMetrics: Metric[];
      }
    >();
    for (const [sectionName, metrics] of sections) {
      const sViz = vizPanelsBySection.get(sectionName) ?? [];
      const sCustom = sectionLinePanelsBySection.get(sectionName) ?? [];
      const totalCards = sViz.length + sCustom.length + metrics.length;
      const totalPages = Math.max(1, Math.ceil(totalCards / sectionPageSize));
      const safePage = Math.min(sectionPages[sectionName] ?? 0, totalPages - 1);
      const pageStart = safePage * sectionPageSize;
      const pageEnd = Math.min(totalCards, pageStart + sectionPageSize);

      const vizEnd = sViz.length;
      const customEnd = vizEnd + sCustom.length;
      const sliceRange = <T,>(arr: T[], offset: number): T[] => {
        const lo = Math.max(0, pageStart - offset);
        const hi = Math.min(arr.length, pageEnd - offset);
        return hi > lo ? arr.slice(lo, hi) : [];
      };

      map.set(sectionName, {
        totalCards,
        totalPages,
        safePage,
        pageStart,
        pageEnd,
        pageViz: sliceRange(sViz, 0),
        pageCustomLines: sliceRange(sCustom, vizEnd),
        pageMetrics: sliceRange(metrics, customEnd),
      });
    }
    return map;
  }, [sections, vizPanelsBySection, sectionLinePanelsBySection, sectionPageSize, sectionPages]);

  // Prioritize P0 (expanded modal/focus + viewport-visible expanded sections' current page),
  // followed by P1 lookahead (next/prev page of visible sections + adjacent expanded section in scroll direction).
  const chartPanels: PanelQuery[] = [];
  if (expandedMetric) chartPanels.push({ ...expandedMetric.spec, priority: 0 });
  const pushSectionPage = (sectionName: string, pageIdx: number, priority: 0 | 1) => {
    const metrics = sections.find(([n]) => n === sectionName)?.[1] ?? [];
    const sViz = vizPanelsBySection.get(sectionName) ?? [];
    const sCustom = sectionLinePanelsBySection.get(sectionName) ?? [];
    const totalCards = sViz.length + sCustom.length + metrics.length;
    if (totalCards === 0) return;
    const totalPages = Math.max(1, Math.ceil(totalCards / sectionPageSize));
    if (pageIdx < 0 || pageIdx >= totalPages) return;
    const pageStart = pageIdx * sectionPageSize;
    const pageEnd = Math.min(totalCards, pageStart + sectionPageSize);
    const vizEnd = sViz.length;
    const customEnd = vizEnd + sCustom.length;
    const loCustom = Math.max(0, pageStart - vizEnd);
    const hiCustom = Math.min(sCustom.length, pageEnd - vizEnd);
    for (let i = loCustom; i < hiCustom; i++) {
      const panel = sCustom[i];
      chartPanels.push(panelQuery(panel, panel.metric_keys, priority));
    }
    const loMet = Math.max(0, pageStart - customEnd);
    const hiMet = Math.min(metrics.length, pageEnd - customEnd);
    for (let i = loMet; i < hiMet; i++) {
      const metric = metrics[i];
      const ap = autoPanels.get(metric.key);
      const keys = ap?.metric_keys?.length ? ap.metric_keys : [metric.key];
      chartPanels.push(panelQuery(ap, keys, priority));
    }
  };
  if (!focus) {
    const expandedNames: string[] = [];
    const activeVisible = new Set<string>();
    let fallbackExpandedBudget = visibleSections.size === 0 ? 3 : 0;
    for (const [section] of sections) {
      if (collapsedSections.has(section)) continue;
      expandedNames.push(section);
      const isVisible = visibleSections.has(section) || fallbackExpandedBudget > 0;
      if (!isVisible) continue;
      if (!visibleSections.has(section)) fallbackExpandedBudget--;
      activeVisible.add(section);
      const slice = sectionCardSlices.get(section);
      if (!slice) continue;
      for (const panel of slice.pageCustomLines) {
        chartPanels.push(panelQuery(panel, panel.metric_keys, 0));
      }
      for (const metric of slice.pageMetrics) {
        const ap = autoPanels.get(metric.key);
        const keys = ap?.metric_keys?.length ? ap.metric_keys : [metric.key];
        chartPanels.push(panelQuery(ap, keys, 0));
      }
    }
    // P1 horizontal lookahead: next page (and previous page) of currently visible sections
    for (const section of activeVisible) {
      const slice = sectionCardSlices.get(section);
      if (!slice || slice.totalPages <= 1) continue;
      if (slice.safePage + 1 < slice.totalPages) {
        pushSectionPage(section, slice.safePage + 1, 1);
      }
      if (slice.safePage > 0) {
        pushSectionPage(section, slice.safePage - 1, 1);
      }
    }
    // P1 vertical lookahead: adjacent expanded sections biased toward scroll direction
    const lookaheadSections = selectLookaheadSections(expandedNames, activeVisible, scrollDirection, 1, 1);
    for (const section of lookaheadSections) {
      const slice = sectionCardSlices.get(section);
      if (!slice) continue;
      pushSectionPage(section, slice.safePage, 1);
    }
  }
  const plottedRunIdsSignature = chartPanels
    .filter(panel => panel.priority === 0)
    .flatMap(panel => panel.runIds ?? [])
    .join(',');

  // Prioritize runs that are ACTUALLY plotted in the visible/expanded charts ahead of
  // non-plotting runs in the sidebar so up to 16 curves on screen never share a color.
  const runColorMap = useMemo(() => {
    if (runs.length === 0) return controlledRunColorMap ?? new Map<string, string>();
    const plotted = plottedRunIdsSignature ? plottedRunIdsSignature.split(',') : [];
    const priorityRunIds = plotted.length > 0 ? [...plotted, ...selectedRunList] : selectedRunList;
    if (priorityRunIds.length > 0) {
      return buildRunColorMap(runs, customRunColors, { theme, priorityRunIds });
    }
    return controlledRunColorMap ?? buildRunColorMap(runs, customRunColors, { theme });
  }, [controlledRunColorMap, runs, customRunColors, theme, plottedRunIdsSignature, selectedRunList]);

  const runMetaMap = useMemo(() => {
    const map = new Map<string, { label: string; color: string }>();
    runs.forEach(r => {
      map.set(r.id, {
        label: shortRunLabel(r.name, r.id),
        color: runColorMap.get(r.id) ?? runColor(r.id, undefined, theme),
      });
    });
    return map;
  }, [runs, runColorMap, theme]);

  const allMetricKeysNeeded = [...new Set(chartPanels.filter(panel => panel.priority === 0 && panel.axis === xAxis).flatMap(panel => panel.keys))];
  const aggregateKeys = JSON.stringify(allMetricKeysNeeded.slice(0, 30));
  // Keep expanded/focus max_points <= 512 so every chart hits backend vis_series_cache (<3ms).
  const desiredMaxPoints =
    focus || expandedMetric
      ? 512
      : pointAggregation === 'full'
      ? 450
      : 250;
  const {
    scopes,
    loading: loadingMetrics,
    error: metricError,
    refresh: refreshMetrics,
    isKeyPending,
  } = useWorkspaceMetrics(
    api,
    projectId,
    selectedRunList,
    viewMode === 'full-table' || !layoutLoaded || needsAutoCollapse ? [] : chartPanels,
    xAxis,
    appliedRange,
    metricsRevision,
    desiredMaxPoints,
    runRowCountMap,
    effectiveRunRevisions,
    runByteCountMap,
  );
  function metricScope(panel: PanelQuery) {
    const exact = scopes?.get(metricScopeKey(panel.axis, panel.smooth));
    if (exact) return { scope: exact, usedRawFallback: false };
    return { scope: undefined, usedRawFallback: false };
  }

  function buildLineChartView(
    panel: LayoutPanel | undefined,
    keys: string[],
    spec: PanelQuery,
    allowReplicateSeedBand = false,
  ) {
    const { scope } = metricScope(spec);
    const effSmooth = panel?.smooth ?? smoothing;
    const effSmoothMethod = panel?.smooth_method ?? smoothMethod;
    const clientSmooth = effSmooth > 0;
    const effMaxRuns = panel?.max_runs ?? maxRuns;
    const effGroupAgg: PanelGroupAggMode = panel?.group_agg ?? 'none';
    const panelTargetRuns = spec.runIds ?? resolveRunsForPanel(keys, effMaxRuns, effGroupAgg !== 'none' || aggregateEnabled);
    const allowedRunIds = new Set(panelTargetRuns);
    const pending = isKeyPending(metricScopeKey(spec.axis, spec.smooth), spec.keys, panelTargetRuns);
    const effGroupShading: GroupShadingMode = panel?.group_shading ?? groupShading;
    const effColorByMetric = panel?.color_by_metric ?? false;
    const effChartType = panel?.chart_type ?? 'auto';
    const isRelTime = !panel?.x_metric && spec.axis === 'timestamp' && relativeTime;
    const xAxisFormat: XAxisFormatMode =
      !panel?.x_metric && spec.axis === 'timestamp'
        ? (relativeTime ? 'relative_time' : 'wall_time')
        : 'number';

    const xByRun = new Map<string, MetricPoint[]>();
    if (panel?.x_metric) {
      for (const s of scope?.series.get(panel.x_metric) ?? []) {
        xByRun.set(s.run_id, s.points);
      }
    }

    const useBackendSeedBand =
      allowReplicateSeedBand
      && keys.length === 1
      && !panel?.x_metric
      && effGroupAgg === 'none'
      && aggregateEnabled
      && spec.axis === xAxis
      && xAxis !== 'record'
      && !appliedRange
      && aggregateResult?.x_axis === xAxis
      && aggByMetric.has(keys[0]);

    let hasNaN = false;
    const chartSeries: NotebookSeries[] = [];
    const bandSeries: NotebookBandSeries[] = [];
    const origCounts: { points: { y: number | null }[]; original_count?: number }[] = [];

    if (useBackendSeedBand) {
      const aggMetric = aggByMetric.get(keys[0]);
      if (aggMetric) {
        bandSeries.push({
          label: `${activeGroup?.name ?? 'Group'} mean±std (n=${aggregateResult?.replicates.length ?? 0})`,
          color: '#2563eb',
          points: aggMetric.points
            .filter(p => p.mean !== null)
            .map(p => ({ x: p.x, mean: p.mean as number, std: p.std, n: p.n })),
        });
      }
    } else {
      keys.forEach((mk, mIdx) => {
        const rawList = (scope?.series.get(mk) ?? []).filter(
          s => s.points.length > 0 && allowedRunIds.has(s.run_id),
        );
        if (hasNonFinitePoints(rawList.map(s => s.points))) hasNaN = true;

        const processed: { runId: string; points: MetricPoint[]; originalCount: number }[] = [];
        for (const s of rawList) {
          let pts = panel?.x_metric
            ? alignMetricXYSeries(xByRun.get(s.run_id) ?? [], s.points)
            : s.points;
          if (isRelTime) {
            pts = toRelativeTimePoints(pts);
          }
          pts = applyPointSampling(pts, pointAggregation);
          if (clientSmooth && effSmooth > 0) {
            pts = applySeriesSmoothing(pts, effSmooth, effSmoothMethod);
          }
          if (pts.length > 0) processed.push({ runId: s.run_id, points: pts, originalCount: s.original_count });
        }

        if (effGroupAgg !== 'none' && processed.length >= 2) {
          if (runGroupBy) {
            const matchedRuns = processed
              .map(p => runByIdMap.get(p.runId))
              .filter((r): r is Run => Boolean(r));
            const grouped = groupExplorerRuns(matchedRuns, runGroupBy, groupNameMap);
            const ptsByRun = new Map(processed.map(p => [p.runId, p.points]));
            grouped.forEach(([grpLabel, grpRuns]) => {
              const label = grpLabel ?? 'All';
              const grpPts = grpRuns
                .map(r => ptsByRun.get(r.id))
                .filter((p): p is MetricPoint[] => Boolean(p));
              if (grpPts.length === 0) return;
              const aggPts = computeAggregatedBandPoints(grpPts, effGroupAgg, effGroupShading);
              if (aggPts.length > 0) {
                bandSeries.push({
                  label:
                    keys.length > 1
                      ? `${label} · ${prettyMetricTitle(mk)} (n=${grpPts.length})`
                      : `${label} (n=${grpPts.length})`,
                  color:
                    effColorByMetric && keys.length > 1
                      ? metricSeriesPalette[mIdx % metricSeriesPalette.length]
                      : (groupColorMap.get(label) ?? runColor(`group:${label}`, undefined, theme)),
                  points: aggPts,
                });
              }
            });
          } else {
            const aggPts = computeAggregatedBandPoints(
              processed.map(p => p.points),
              effGroupAgg,
              effGroupShading,
            );
            if (aggPts.length > 0) {
              bandSeries.push({
                label: `${prettyMetricTitle(mk)} (${effGroupAgg}, n=${processed.length})`,
                color: metricSeriesPalette[mIdx % metricSeriesPalette.length],
                points: aggPts,
              });
            }
          }
        } else {
          for (const item of processed) {
            const color =
              effColorByMetric && keys.length > 1
                ? metricSeriesPalette[mIdx % metricSeriesPalette.length]
                : (runColorMap.get(item.runId) ?? runColor(item.runId, undefined, theme));
            chartSeries.push({
              runId: `${item.runId}:${mk}`,
              baseRunId: item.runId,
              label:
                keys.length > 1
                  ? `${runLabelMap.get(item.runId) ?? item.runId} · ${prettyMetricTitle(mk)}`
                  : (runLabelMap.get(item.runId) ?? item.runId),
              color,
              points: item.points,
              dashed: !effColorByMetric && keys.length > 1 && mIdx > 0,
              lineDash: !effColorByMetric && keys.length > 1
                ? MULTI_METRIC_DASHES[mIdx % MULTI_METRIC_DASHES.length]
                : 'solid',
            });
            origCounts.push({ points: item.points, original_count: item.originalCount });
          }
        }
      });
    }

    const isBar =
      effChartType === 'bar'
      || (effChartType === 'auto' && shouldAutoBarChart(origCounts, bandSeries));

    const barItems: ScalarBarItem[] = [];
    if (isBar) {
      if (bandSeries.length > 0) {
        for (const b of bandSeries) {
          const last = b.points[b.points.length - 1];
          if (last && Number.isFinite(last.mean)) {
            barItems.push({ id: b.label, label: b.label, value: last.mean, std: last.std, color: b.color });
          }
        }
      } else {
        for (const s of chartSeries) {
          let lastVal: number | null = null;
          for (let i = s.points.length - 1; i >= 0; i--) {
            const y = s.points[i].y;
            if (y !== null && Number.isFinite(y)) {
              lastVal = y;
              break;
            }
          }
          if (lastVal !== null) {
            barItems.push({
              id: s.runId,
              label: s.label,
              value: lastVal,
              color: s.color,
              runId: s.baseRunId,
            });
          }
        }
      }
      barItems.sort((a, b) => b.value - a.value);
    }

    const effXLabel =
      panel?.x_label
      || (panel?.x_metric ? prettyMetricTitle(panel.x_metric) : resolveXAxisLabel(spec, keys[0]));

    return {
      chartSeries,
      bandSeries,
      pending,
      isBar,
      barItems,
      hasNaN,
      xAxisFormat,
      logX: panel?.log_x ?? false,
      logY: panel?.log_y ?? logY,
      xMin: panel?.x_min ?? null,
      xMax: panel?.x_max ?? null,
      yMin: panel?.y_min ?? null,
      yMax: panel?.y_max ?? null,
      xLabel: effXLabel,
      yLabel: panel?.y_label,
      chartStyle: panel?.chart_style ?? 'line',
      ignoreOutliers: panel?.ignore_outliers ?? ignoreOutliers,
      showLegend: panel?.show_legend ?? (keys.length > 1 || showLegend),
      legendPosition: panel?.legend_position ?? 'south',
      fontSize: panel?.font_size ?? 'auto',
    };
  }

  function resolveXAxisLabel(spec: PanelQuery, metricKey?: string): string {
    if (spec.axis === 'defined' && metricKey) {
      const { scope } = metricScope(spec);
      if (scope?.axes) {
        for (const rid of selectedRunList) {
          const defAxis = scope.axes[rid]?.[metricKey];
          if (defAxis) return defAxis === '_step' ? 'step' : defAxis;
        }
      }
      return 'step';
    }
    if (spec.axis === 'timestamp') return relativeTime ? t('metrics.relativeTime') : t('metrics.wallTime');
    if (spec.axis === 'record') return t('metrics.axis.record');
    return 'step';
  }

  // Group Seed Aggregation
  useEffect(() => {
    if (!aggregateEnabled || !activeGroup || xAxis === 'record' || aggregateKeys === '[]') {
      setAggregateResult(null);
      setAggregateError(null);
      return;
    }
    const aggAxis = xAxis;
    const ctrl = new AbortController();
    setAggregateError(null);
    api
      .aggregateGroup(
        projectId,
        activeGroup.id,
        {
          metric_keys: JSON.parse(aggregateKeys) as string[],
          x_axis: aggAxis,
          max_points: 500,
        },
        ctrl.signal,
      )
      .then(res => { if (!ctrl.signal.aborted) setAggregateResult(res); })
      .catch(err => {
        if (ctrl.signal.aborted) return;
        setAggregateResult(null);
        setAggregateError(err instanceof Error ? err.message : 'Seed aggregation failed');
      });
    return () => ctrl.abort();
  }, [api, projectId, aggregateEnabled, activeGroup, xAxis, revision, aggregateKeys]);

  function toggleRun(id: string) {
    hoverBus.emit(null);
    if (controlledToggleRun) {
      controlledToggleRun(id);
      return;
    }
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
      if (selectedRunIds.size === 1 && selectedRunIds.has(runId)) {
        setSelectedRunIds(new Set(scopeIds));
      } else {
        setSelectedRunIds(new Set([runId]));
      }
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
      setQueryError('Enter two finite bounds or clear both.');
    }
  }

  function toggleSection(sec: string) {
    const wasCollapsed = collapsedSections.has(sec);
    setCollapsedSections(prev => {
      const next = new Set(prev);
      if (next.has(sec)) next.delete(sec);
      else next.add(sec);
      return next;
    });
    if (wasCollapsed) {
      // Immediately prioritize newly expanded section without waiting for next observer tick
      setVisibleSections(prev => {
        if (prev.has(sec)) return prev;
        const next = new Set(prev);
        next.add(sec);
        return next;
      });
    }
    markLayoutDirty();
  }

  function togglePinSection(sec: string) {
    setPinnedSections(prev =>
      prev.includes(sec) ? prev.filter(s => s !== sec) : [sec, ...prev],
    );
    markLayoutDirty();
  }

  function moveSectionBy(sec: string, delta: -1 | 1) {
    const base = [...allSectionNames];
    const idx = base.indexOf(sec);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= base.length) return;
    [base[idx], base[target]] = [base[target], base[idx]];
    setSectionOrder(base);
    if (pinnedSections.includes(sec) && pinnedSections.includes(base[idx])) {
      setPinnedSections(base.filter(s => pinnedSections.includes(s)));
    }
    markLayoutDirty();
  }

  function ensureCustomSectionExists(name: string) {
    const clean = name.trim();
    if (!clean) return;
    if (!naturalSectionNames.has(clean)) {
      setCustomSectionNames(prev => (prev.includes(clean) ? prev : [...prev, clean]));
    }
    setSectionOrder(prev => (prev.includes(clean) ? prev : [...prev, clean]));
  }

  function handleRenameSection(oldName: string, rawNewName: string) {
    const newName = rawNewName.trim();
    if (!newName || newName === oldName || allSectionNames.includes(newName)) return;

    // Collect all raw natural section keys that currently resolve to oldName
    const rawNaturalKeys = new Set<string>();
    for (const m of catalog) {
      if (m.numeric) {
        const raw = m.section || 'Metrics';
        if ((sectionRenames[raw] || raw) === oldName) rawNaturalKeys.add(raw);
      }
    }
    for (const entry of tableCatalog) {
      const raw = entry.section || 'Metrics';
      if ((sectionRenames[raw] || raw) === oldName) rawNaturalKeys.add(raw);
    }
    for (const [raw, mapped] of Object.entries(sectionRenames)) {
      if (mapped === oldName) rawNaturalKeys.add(raw);
    }

    if (rawNaturalKeys.size > 0) {
      setSectionRenames(prev => {
        const next = { ...prev };
        for (const raw of rawNaturalKeys) {
          if (newName === raw) delete next[raw];
          else next[raw] = newName;
        }
        return next;
      });
    }

    setCustomSectionNames(prev => {
      if (!prev.includes(oldName)) return prev;
      return prev.map(s => (s === oldName ? newName : s));
    });
    setSectionOrder(prev => {
      const base = prev.length > 0 ? prev : allSectionNames;
      return base.map(s => (s === oldName ? newName : s));
    });
    setPinnedSections(prev => prev.map(s => (s === oldName ? newName : s)));
    setCollapsedSections(prev => {
      if (!prev.has(oldName)) return prev;
      const next = new Set(prev);
      next.delete(oldName);
      next.add(newName);
      return next;
    });
    setAutoPanels(prev => {
      let changed = false;
      const next = new Map(prev);
      for (const [k, p] of next.entries()) {
        if (p.section === oldName) {
          next.set(k, { ...p, section: newName });
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setCustomPanels(prev =>
      prev.map(p => (p.section === oldName ? { ...p, section: newName } : p)),
    );
    setVizPanels(prev =>
      prev.map(vp => ((vp.section || DEFAULT_CUSTOM_SECTION) === oldName ? { ...vp, section: newName } : vp)),
    );
    setTableSectionOverrides(prev => {
      let changed = false;
      const next = { ...prev };
      for (const [k, v] of Object.entries(next)) {
        if (v === oldName) {
          next[k] = newName;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setExpandedTarget(prev => (prev && prev.section === oldName ? { ...prev, section: newName } : prev));
    markLayoutDirty();
  }

  function handleDeleteSection(sectionName: string) {
    const fallbackSection = allSectionNames.find(s => s !== sectionName) ?? null;
    setCustomSectionNames(prev => prev.filter(s => s !== sectionName));
    setSectionOrder(prev => prev.filter(s => s !== sectionName));
    setPinnedSections(prev => prev.filter(s => s !== sectionName));
    setCollapsedSections(prev => {
      if (!prev.has(sectionName)) return prev;
      const next = new Set(prev);
      next.delete(sectionName);
      return next;
    });
    setAutoPanels(prev => {
      let changed = false;
      const next = new Map(prev);
      for (const [k, p] of next.entries()) {
        if (p.section === sectionName) {
          const rest = { ...p };
          delete rest.section;
          next.set(k, rest);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setTableSectionOverrides(prev => {
      let changed = false;
      const next = { ...prev };
      for (const [k, v] of Object.entries(next)) {
        if (v === sectionName) {
          delete next[k];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setCustomPanels(prev => {
      if (fallbackSection) {
        return prev.map(p => (p.pinned === false && (p.section || DEFAULT_CUSTOM_SECTION) === sectionName ? { ...p, section: fallbackSection } : p));
      }
      return prev.filter(p => !(p.pinned === false && (p.section || DEFAULT_CUSTOM_SECTION) === sectionName));
    });
    setVizPanels(prev => {
      if (fallbackSection) {
        return prev.map(vp => ((vp.section || DEFAULT_CUSTOM_SECTION) === sectionName ? { ...vp, section: fallbackSection } : vp));
      }
      return prev.filter(vp => (vp.section || DEFAULT_CUSTOM_SECTION) !== sectionName);
    });
    markLayoutDirty();
  }

  function moveMetricToSection(metricKey: string, targetSection: string, beforeKey?: string) {
    setAutoPanels(prev => {
      const next = new Map(prev);
      const existing = next.get(metricKey);
      next.set(metricKey, {
        ...(existing ?? { id: crypto.randomUUID(), metric_keys: [metricKey] }),
        section: targetSection,
      });
      return next;
    });
    setMetricOrder(prev => {
      const base = prev.length > 0 ? [...prev] : catalog.filter(m => m.numeric).map(m => m.key);
      if (!base.includes(metricKey)) base.push(metricKey);
      if (beforeKey && beforeKey !== metricKey && base.includes(beforeKey)) {
        return reorderItems(base, metricKey, beforeKey);
      }
      return base;
    });
    markLayoutDirty();
  }

  function moveVizPanelToSection(vizId: string, targetSection: string, beforeVizId?: string) {
    setVizPanels(prev => {
      const updated = prev.map(vp => (vp.id === vizId ? { ...vp, section: targetSection } : vp));
      if (beforeVizId && beforeVizId !== vizId) {
        const from = updated.find(p => p.id === vizId);
        const to = updated.find(p => p.id === beforeVizId);
        if (from && to) return reorderItems(updated, from, to);
      }
      return updated;
    });
    markLayoutDirty();
  }

  function moveCustomLinePanelToSection(panelId: string, targetSection: string, beforePanelId?: string) {
    setCustomPanels(prev => {
      const updated = prev.map(p => (p.id === panelId ? { ...p, section: targetSection, pinned: false } : p));
      if (beforePanelId && beforePanelId !== panelId) {
        const from = updated.find(p => p.id === panelId);
        const to = updated.find(p => p.id === beforePanelId);
        if (from && to) return reorderItems(updated, from, to);
      }
      return updated;
    });
    markLayoutDirty();
  }

  function moveTableToSection(tableKey: string, targetSection: string, beforeKey?: string) {
    setTableSectionOverrides(prev => ({ ...prev, [tableKey]: targetSection }));
    setSummaryTableOrder(prev => {
      const base = prev.length > 0 ? [...prev] : summaryTableEntries.map(e => e.key);
      if (!base.includes(tableKey)) base.push(tableKey);
      if (beforeKey && beforeKey !== tableKey && base.includes(beforeKey)) {
        return reorderItems(base, tableKey, beforeKey);
      }
      return base;
    });
    markLayoutDirty();
  }

  function handleDropOnSection(targetSection: string) {
    if (!dragItem) return;
    if (dragItem.kind === 'section' && dragItem.name !== targetSection) {
      const nextOrder = reorderItems(allSectionNames, dragItem.name, targetSection);
      setSectionOrder(nextOrder);
      if (pinnedSections.includes(dragItem.name) && pinnedSections.includes(targetSection)) {
        setPinnedSections(reorderItems(pinnedSections, dragItem.name, targetSection));
      }
      markLayoutDirty();
    } else if (dragItem.kind === 'metric' && dragItem.fromSection !== targetSection) {
      moveMetricToSection(dragItem.key, targetSection);
    } else if (dragItem.kind === 'viz' && dragItem.fromSection !== targetSection) {
      moveVizPanelToSection(dragItem.id, targetSection);
    } else if (dragItem.kind === 'custom-line' && dragItem.fromSection !== targetSection) {
      moveCustomLinePanelToSection(dragItem.id, targetSection);
    } else if (dragItem.kind === 'table' && dragItem.fromSection !== targetSection) {
      moveTableToSection(dragItem.key, targetSection);
    }
    setDragItem(null);
    setDragOverSection(null);
  }

  function handleDropOnTable(targetKey: string, targetSection: string) {
    if (!dragItem) return;
    if (dragItem.kind === 'table' && dragItem.key !== targetKey) {
      moveTableToSection(dragItem.key, targetSection, targetKey);
    } else if (dragItem.kind === 'metric' && dragItem.fromSection !== targetSection) {
      moveMetricToSection(dragItem.key, targetSection);
    } else if (dragItem.kind === 'viz' && dragItem.fromSection !== targetSection) {
      moveVizPanelToSection(dragItem.id, targetSection);
    } else if (dragItem.kind === 'custom-line' && dragItem.fromSection !== targetSection) {
      moveCustomLinePanelToSection(dragItem.id, targetSection);
    } else if (dragItem.kind === 'section' && dragItem.name !== targetSection) {
      const nextOrder = reorderItems(allSectionNames, dragItem.name, targetSection);
      setSectionOrder(nextOrder);
      markLayoutDirty();
    }
    setDragItem(null);
    setDragOverSection(null);
  }

  function handleDropOnMetric(targetKey: string, targetSection: string) {
    if (!dragItem) return;
    if (dragItem.kind === 'metric' && dragItem.key !== targetKey) {
      moveMetricToSection(dragItem.key, targetSection, targetKey);
    } else if (dragItem.kind === 'viz') {
      moveVizPanelToSection(dragItem.id, targetSection);
    } else if (dragItem.kind === 'custom-line') {
      moveCustomLinePanelToSection(dragItem.id, targetSection);
    } else if (dragItem.kind === 'table' && dragItem.fromSection !== targetSection) {
      moveTableToSection(dragItem.key, targetSection);
    } else if (dragItem.kind === 'section' && dragItem.name !== targetSection) {
      const nextOrder = reorderItems(allSectionNames, dragItem.name, targetSection);
      setSectionOrder(nextOrder);
      if (pinnedSections.includes(dragItem.name) && pinnedSections.includes(targetSection)) {
        setPinnedSections(reorderItems(pinnedSections, dragItem.name, targetSection));
      }
      markLayoutDirty();
    }
    setDragItem(null);
    setDragOverSection(null);
  }

  function handleDropOnViz(targetId: string, targetSection: string) {
    if (!dragItem) return;
    if (dragItem.kind === 'viz' && dragItem.id !== targetId) {
      moveVizPanelToSection(dragItem.id, targetSection, targetId);
    } else if (dragItem.kind === 'metric' && dragItem.fromSection !== targetSection) {
      moveMetricToSection(dragItem.key, targetSection);
    } else if (dragItem.kind === 'custom-line' && dragItem.fromSection !== targetSection) {
      moveCustomLinePanelToSection(dragItem.id, targetSection);
    } else if (dragItem.kind === 'table' && dragItem.fromSection !== targetSection) {
      moveTableToSection(dragItem.key, targetSection);
    } else if (dragItem.kind === 'section' && dragItem.name !== targetSection) {
      const nextOrder = reorderItems(allSectionNames, dragItem.name, targetSection);
      setSectionOrder(nextOrder);
      if (pinnedSections.includes(dragItem.name) && pinnedSections.includes(targetSection)) {
        setPinnedSections(reorderItems(pinnedSections, dragItem.name, targetSection));
      }
      markLayoutDirty();
    }
    setDragItem(null);
    setDragOverSection(null);
  }

  function handleDropOnCustomLine(targetId: string, targetSection: string) {
    if (!dragItem) return;
    if (dragItem.kind === 'custom-line' && dragItem.id !== targetId) {
      moveCustomLinePanelToSection(dragItem.id, targetSection, targetId);
    } else if (dragItem.kind === 'viz') {
      moveVizPanelToSection(dragItem.id, targetSection);
    } else if (dragItem.kind === 'metric' && dragItem.fromSection !== targetSection) {
      moveMetricToSection(dragItem.key, targetSection);
    } else if (dragItem.kind === 'table' && dragItem.fromSection !== targetSection) {
      moveTableToSection(dragItem.key, targetSection);
    } else if (dragItem.kind === 'section' && dragItem.name !== targetSection) {
      const nextOrder = reorderItems(allSectionNames, dragItem.name, targetSection);
      setSectionOrder(nextOrder);
      if (pinnedSections.includes(dragItem.name) && pinnedSections.includes(targetSection)) {
        setPinnedSections(reorderItems(pinnedSections, dragItem.name, targetSection));
      }
      markLayoutDirty();
    }
    setDragItem(null);
    setDragOverSection(null);
  }

  function openAddPanelDialog(targetSection?: string) {
    setPanelEditorMode({
      kind: 'create',
      defaultSection: targetSection ?? allSectionNames[0] ?? DEFAULT_CUSTOM_SECTION,
    });
  }

  useEffect(() => {
    if (openAddPanelSignal && openAddPanelSignal > 0) {
      openAddPanelDialog();
    }
  }, [openAddPanelSignal]);

  function handleSaveEditorLinePanel(result: {
    mode: 'create' | 'edit-logged' | 'edit-custom-line';
    originalKey?: string;
    panel: LayoutPanel;
    section: string;
  }) {
    ensureCustomSectionExists(result.section);
    if (result.mode === 'create') {
      if (customPanels.length + editedMetricPanels >= 500) return;
      setCustomPanels(prev => [...prev, { ...result.panel, custom: true, pinned: false, section: result.section }]);
      markLayoutDirty();
      return;
    }
    if (result.mode === 'edit-custom-line') {
      setCustomPanels(prev =>
        prev.map(p => (p.id === result.panel.id ? { ...result.panel, custom: true, pinned: false, section: result.section } : p)),
      );
      markLayoutDirty();
      return;
    }
    // Editing a code-logged metric panel
    const origKey = result.originalKey ?? result.panel.metric_keys[0];
    if (result.panel.metric_keys.length === 1 && result.panel.metric_keys[0] === origKey) {
      const nextPanel: LayoutPanel = { ...result.panel, pinned: false };
      delete nextPanel.custom;
      setAutoPanels(prev => new Map(prev).set(origKey, nextPanel));
    } else {
      // User added multiple Y metrics or changed the Y metric on a logged panel:
      // promote this view to a custom line panel in the target section and hide the original metric to avoid duplicates
      const promotedId = crypto.randomUUID();
      setCustomPanels(prev => [...prev, { ...result.panel, id: promotedId, custom: true, pinned: false, section: result.section }]);
      setHiddenMetrics(prev => (prev.includes(origKey) ? prev : [...prev, origKey]));
      setExpandedTarget(prev =>
        prev?.kind === 'logged' && prev.metricKey === origKey
          ? { kind: 'custom', panelId: promotedId, section: result.section }
          : prev,
      );
    }
    markLayoutDirty();
  }

  function handleResetLoggedPanel(metricKey: string) {
    setAutoPanels(prev => {
      if (!prev.has(metricKey)) return prev;
      const next = new Map(prev);
      next.delete(metricKey);
      return next;
    });
    markLayoutDirty();
  }

  function handleSaveEditorVizPanel(result: {
    mode: 'create' | 'edit-viz';
    panel: CustomVizPanel;
    section: string;
  }) {
    ensureCustomSectionExists(result.section);
    const nextPanel = { ...result.panel, section: result.section };
    setVizPanels(prev =>
      result.mode === 'edit-viz'
        ? prev.map(p => (p.id === nextPanel.id ? nextPanel : p))
        : [...prev, nextPanel],
    );
    if (result.mode === 'edit-viz') {
      setExpandedVizPanel(prev => (prev && prev.id === nextPanel.id ? nextPanel : prev));
    }
    markLayoutDirty();
  }

  function handleHideLoggedMetric(metricKey: string) {
    setHiddenMetrics(prev => (prev.includes(metricKey) ? prev : [...prev, metricKey]));
    markLayoutDirty();
  }

  function handleConfirmDelete() {
    if (!pendingDelete) return;
    if (pendingDelete.kind === 'logged') {
      handleHideLoggedMetric(pendingDelete.id);
      setHiddenUndo({ key: pendingDelete.id, title: pendingDelete.title });
    } else if (pendingDelete.kind === 'custom-line') {
      setCustomPanels(prev => prev.filter(p => p.id !== pendingDelete.id));
      setExpandedTarget(prev => (prev?.kind === 'custom' && prev.panelId === pendingDelete.id ? null : prev));
      markLayoutDirty();
    } else if (pendingDelete.kind === 'viz') {
      setVizPanels(prev => prev.filter(p => p.id !== pendingDelete.id));
      setExpandedVizPanel(prev => (prev?.id === pendingDelete.id ? null : prev));
      markLayoutDirty();
    } else if (pendingDelete.kind === 'section') {
      handleDeleteSection(pendingDelete.name);
    }
    setPendingDelete(null);
  }

  function handleRestoreHiddenMetric(metricKey: string) {
    setHiddenMetrics(prev => prev.filter(k => k !== metricKey));
    setHiddenUndo(prev => (prev?.key === metricKey ? null : prev));
    markLayoutDirty();
  }

  function handleRestoreAllHiddenMetrics() {
    setHiddenMetrics([]);
    setHiddenUndo(null);
    markLayoutDirty();
  }

  function handleClearAllPanelOverrides() {
    // Preserve panel section assignments, reset all per-panel chart/axis/smoothing/display overrides
    setAutoPanels(prev => {
      const next = new Map<string, LayoutPanel>();
      for (const [key, panel] of prev.entries()) {
        if (panel.section) {
          next.set(key, { id: panel.id, metric_keys: panel.metric_keys, section: panel.section });
        }
      }
      return next;
    });
    setCustomPanels(prev =>
      prev.map(p => ({
        id: p.id,
        metric_keys: p.metric_keys,
        ...(p.title ? { title: p.title } : {}),
        ...(p.section ? { section: p.section } : {}),
        custom: true,
        pinned: false,
      })),
    );
    markLayoutDirty();
  }

  const editedMetricPanels = [...autoPanels.values()].filter(hasExplicitPanelEdits).length;
  const overriddenPanelsCount = useMemo(() => {
    let count = 0;
    const hasDisplayOverride = (p: LayoutPanel) =>
      Boolean(
        p.x_axis
          || p.x_metric
          || p.x_min !== undefined
          || p.x_max !== undefined
          || p.y_min !== undefined
          || p.y_max !== undefined
          || p.x_label
          || p.y_label
          || p.log_x !== undefined
          || p.log_y !== undefined
          || p.smooth !== undefined
          || p.smooth_method !== undefined
          || (p.chart_type !== undefined && p.chart_type !== 'auto')
          || p.chart_style !== undefined
          || p.ignore_outliers !== undefined
          || p.max_runs !== undefined
          || p.group_agg !== undefined
          || p.group_shading !== undefined
          || p.show_legend !== undefined
          || p.legend_position !== undefined
          || p.font_size !== undefined
          || p.color_by_metric !== undefined,
      );
    for (const p of autoPanels.values()) if (hasDisplayOverride(p)) count++;
    for (const p of customPanels) if (hasDisplayOverride(p)) count++;
    return count;
  }, [autoPanels, customPanels]);

  const latestLayoutStateRef = useRef({
    layoutRecord,
    metricOrder,
    autoPanels,
    catalog,
    customPanels,
    vizPanels,
    customSectionNames,
    sectionRenames,
    hiddenMetrics,
    collapsedSections,
    allSectionNames,
    pinnedSections,
    smoothing,
    smoothMethod,
    logY,
    ignoreOutliers,
    pointAggregation,
    maxRuns,
    useGrouping,
    runGroupBy,
    groupAgg,
    groupShading,
    showLegend,
    syncCrosshair,
    tooltipMode,
    relativeTime,
    gridCols,
    xAxis,
    search,
    customRunColors,
    pinnedRunIds,
    tableSectionOverrides,
    summaryTableOrder,
  });
  latestLayoutStateRef.current = {
    layoutRecord,
    metricOrder,
    autoPanels,
    catalog,
    customPanels,
    vizPanels,
    customSectionNames,
    sectionRenames,
    hiddenMetrics,
    collapsedSections,
    allSectionNames,
    pinnedSections,
    smoothing,
    smoothMethod,
    logY,
    ignoreOutliers,
    pointAggregation,
    maxRuns,
    useGrouping,
    runGroupBy,
    groupAgg,
    groupShading,
    showLegend,
    syncCrosshair,
    tooltipMode,
    relativeTime,
    gridCols,
    xAxis,
    search,
    customRunColors,
    pinnedRunIds,
    tableSectionOverrides,
    summaryTableOrder,
  };

  async function persistLayoutNow(opts?: { forceOverrideRemoteRevision?: number }) {
    const snap = latestLayoutStateRef.current;
    if (!snap.layoutRecord || layoutSavingRef.current) return;
    const forceRev = opts?.forceOverrideRemoteRevision;
    const conflictBox = typeof layoutConflictRef !== 'undefined' ? layoutConflictRef : null;
    if (conflictBox?.current && forceRev === undefined) return;
    if (forceRev === undefined && editRevision.current <= savedEditRevision.current) return;
    if (snap.customPanels.length + editedMetricPanels > 500) return;

    const beforeSave = editRevision.current;
    layoutSavingRef.current = true;
    let conflictDetected = false;
    setLayoutError(null);
    // Only show "Saving…" if the save takes > 400ms (prevents jarring flicker on fast local SQLite writes)
    const indicatorTimer = window.setTimeout(() => setShowSavingIndicator(true), 400);

    const buildPayload = () => {
      const s = latestLayoutStateRef.current;
      const orderedAuto = new Map<string, LayoutPanel>();
      for (const key of s.metricOrder) {
        const p = s.autoPanels.get(key);
        if (p) orderedAuto.set(key, p);
        else if (s.catalog.some(m => m.key === key)) {
          orderedAuto.set(key, { id: crypto.randomUUID(), metric_keys: [key] });
        }
      }
      for (const [k, v] of s.autoPanels.entries()) {
        if (!orderedAuto.has(k)) orderedAuto.set(k, v);
      }
      const panels = notebookPanelsForSave(
        s.layoutRecord!,
        s.catalog,
        orderedAuto,
        s.customPanels,
        () => crypto.randomUUID(),
      );
      return {
        panels,
        viz_panels: s.vizPanels as unknown as JsonObject[],
        custom_sections: s.customSectionNames,
        section_renames: s.sectionRenames,
        hidden_metrics: s.hiddenMetrics,
        collapsed_sections: [...s.collapsedSections],
        section_order: s.allSectionNames,
        pinned_sections: s.pinnedSections,
        global_smooth: s.smoothing,
        global_smooth_method: s.smoothMethod,
        global_log_y: s.logY,
        ignore_outliers: s.ignoreOutliers,
        point_aggregation: s.pointAggregation,
        max_runs: s.maxRuns,
        use_grouping: s.useGrouping,
        group_by: s.runGroupBy,
        group_agg: s.groupAgg,
        group_shading: s.groupShading,
        show_legend: s.showLegend,
        sync_crosshair: s.syncCrosshair,
        tooltip_mode: s.tooltipMode,
        relative_time: s.relativeTime,
        grid_cols: s.gridCols,
        x_axis: s.xAxis,
        filter_regex: notebookMetricSearch(s.search)?.source ?? '',
        run_colors: s.customRunColors,
        pinned_runs: [...s.pinnedRunIds],
        table_section_overrides: s.tableSectionOverrides,
        summary_table_order: s.summaryTableOrder,
      };
    };

    const controller = new AbortController();
    layoutWrite.current = controller;
    const readRemoteLayout = async (): Promise<LayoutRecord | null> => {
      if (typeof api.getSavedLayout === 'function') {
        const raw = await api.getSavedLayout(projectId, 'runs', controller.signal);
        if (raw.payload) {
          return {
            ...snap.layoutRecord!,
            id: raw.id,
            revision: raw.revision,
            updated_at: raw.updated_at,
            generated: raw.generated,
            payload: raw.payload,
          };
        }
      }
      return api.getLayout(projectId, 'runs', controller.signal);
    };
    const commitRemoteLayout = async (
      expectedRevision: number,
      payload: LayoutRecord['payload'],
    ): Promise<LayoutRecord> => {
      if (typeof api.commitLayout === 'function') {
        const receipt = await api.commitLayout(
          projectId,
          'runs',
          { expected_revision: expectedRevision, payload },
          controller.signal,
        );
        return {
          ...snap.layoutRecord!,
          id: receipt.id,
          revision: receipt.revision,
          updated_at: receipt.updated_at,
          generated: receipt.generated,
          payload: receipt.payload,
        };
      }
      return api.saveLayout(
        projectId,
        'runs',
        { expected_revision: expectedRevision, payload },
        controller.signal,
      );
    };
    const runSerialized = <T,>(fn: () => Promise<T>) =>
      typeof serializeProjectLayoutWrite === 'function'
        ? serializeProjectLayoutWrite(`${projectId}:runs`, fn)
        : fn();

    try {
      let expected = forceRev ?? layoutRevisionRef.current;
      let payloadToSave: LayoutRecord['payload'] = buildPayload();
      let saved: LayoutRecord | null = null;
      await runSerialized(async () => {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            saved = await commitRemoteLayout(expected, payloadToSave);
            break;
          } catch (err) {
            if (controller.signal.aborted) return;
            if (err instanceof ApiError && err.status === 409 && attempt === 0) {
              const fresh = await readRemoteLayout();
              if (!fresh) throw err;
              const resolution = reconcileLayoutConflict(
                committedLayoutPayloadRef.current,
                payloadToSave,
                fresh.payload,
              );
              if (resolution.status === 'already_committed') {
                saved = fresh;
                break;
              }
              if (resolution.status === 'merged') {
                expected = fresh.revision;
                payloadToSave = resolution.payload;
                continue;
              }
              // True concurrent conflict (A4): NEVER advance base revision or base payload,
              // freeze autosave/tab-flush/retries, and preserve both local draft & remote state.
              conflictDetected = true;
              const conflictState: LayoutConflictState = {
                baseRevision: layoutRevisionRef.current,
                basePayload: committedLayoutPayloadRef.current,
                remoteRevision: fresh.revision,
                remotePayload: fresh.payload,
                localPayload: payloadToSave,
                conflictingFields: resolution.conflictingFields,
              };
              if (conflictBox) conflictBox.current = conflictState;
              if (typeof setLayoutConflict === 'function') setLayoutConflict(conflictState);
              setLayoutError(
                `Layout changed concurrently (${resolution.conflictingFields.join(', ')}); reload to reconcile`,
              );
              return;
            }
            // Receipt-loss recovery (A4): if transport failed after server committed, verify saved payload.
            if (!(err instanceof ApiError)) {
              try {
                const verify = await readRemoteLayout();
                if (
                  verify &&
                  verify.revision > expected &&
                  isSameLayoutPayload(payloadToSave, verify.payload)
                ) {
                  saved = verify;
                  break;
                }
              } catch {
                // Fall through and surface original transport error.
              }
            }
            throw err;
          }
        }
      });
      if (controller.signal.aborted || !saved || conflictDetected) return;
      const confirmed: LayoutRecord = saved;
      layoutRevisionRef.current = confirmed.revision;
      committedLayoutPayloadRef.current = confirmed.payload;
      if (conflictBox) conflictBox.current = null;
      if (typeof setLayoutConflict === 'function') setLayoutConflict(null);
      savedEditRevision.current = Math.max(savedEditRevision.current, beforeSave);
      setLayoutRecord(confirmed);
      onSyncLayout?.(confirmed);
    } catch (err) {
      if (controller.signal.aborted) return;
      setLayoutError(err instanceof Error ? err.message : 'Failed to save layout');
    } finally {
      window.clearTimeout(indicatorTimer);
      layoutSavingRef.current = false;
      if (!controller.signal.aborted) {
        setShowSavingIndicator(false);
        const isFrozen = conflictDetected || Boolean(conflictBox?.current);
        if (!isFrozen && editRevision.current > savedEditRevision.current) {
          setSaveSeq(v => v + 1);
        }
      }
    }
  }

  // Standard trailing-debounce auto-save: NEVER depends on layoutRecord object identity (no save loops!)
  useEffect(() => {
    if (!layoutLoaded || saveSeq === 0) return;
    if (typeof layoutConflictRef !== 'undefined' && layoutConflictRef.current) return;
    if (editRevision.current <= savedEditRevision.current) return;
    const timer = window.setTimeout(() => {
      void persistLayoutNow();
    }, saveDelayRef.current);
    return () => window.clearTimeout(timer);
  }, [saveSeq, layoutLoaded]);

  // Flush pending dirty edits when switching away from the tab
  useEffect(() => {
    const onVisibility = () => {
      if (
        document.visibilityState === 'hidden' &&
        !layoutConflictRef.current &&
        editRevision.current > savedEditRevision.current
      ) {
        void persistLayoutNow();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const expandedScope = expandedMetric ? metricScope(expandedMetric.spec).scope : undefined;
  const aggByMetric = useMemo(() => {
    const map = new Map<string, GroupAggregateResult['metrics'][number]>();
    if (aggregateResult) {
      for (const m of aggregateResult.metrics) map.set(m.metric_key, m);
    }
    return map;
  }, [aggregateResult]);

  const gridClass =
    gridCols === 1
      ? 'grid-cols-1'
      : gridCols === 2
      ? 'grid-cols-1 md:grid-cols-2'
      : gridCols === 4
      ? 'grid-cols-1 md:grid-cols-2 xl:grid-cols-4'
      : 'grid-cols-1 md:grid-cols-2 xl:grid-cols-3';

  const expandedMetricBody = expandedMetric ? (() => {
    const view = buildLineChartView(expandedMetric.panel, expandedMetric.keys, expandedMetric.spec, true);
    return (
      <>
        <DialogHeader className="px-6 py-3.5">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0 flex-1">
              <DialogTitle className="truncate font-mono-num text-base">{expandedMetric.title}</DialogTitle>
              <DialogDescription className="mt-0.5 font-mono-num">
                {expandedMetric.panel?.x_metric || view.xLabel} · {(expandedMetric.panel?.smooth ?? smoothing).toFixed(2)} · {view.isBar ? 'Bar' : view.logY ? 'Log' : 'Linear'}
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
                    setExpandedTarget(null);
                    setClickedStepJump(null);
                    onOpenRolloutsAt({
                      step,
                      rolloutTab: sampleTableEntries.length > 0 ? 'samples' : 'traces',
                    });
                  }}
                >
                  <span>{t('metrics.inspectSamplesAtStep', { step: clickedStepJump.step })}</span>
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
              <OpenInTabButton
                separated
                target={
                  expandedMetric.kind === 'logged'
                    ? { kind: 'panel', panel: 'logged', id: expandedMetric.metricKey }
                    : { kind: 'panel', panel: 'custom', id: expandedMetric.panelId }
                }
                title={expandedMetric.title}
                onOpened={() => setExpandedTarget(null)}
              />
            </div>
          </div>
        </DialogHeader>
        <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
          {metricError && <p role="alert" className="text-xs text-[var(--status-err)]">{metricError}</p>}
          {loadingMetrics && <p role="status" className="text-xs text-[var(--ink-muted)]">{t('common.loading')}</p>}
          {view.isBar ? (
            <ScalarBarChart
              items={view.barItems}
              height={focus ? 520 : 360}
              theme={theme}
              handleRef={expandedBarHandleRef}
              onInspectRun={rid => {
                setExpandedTarget(null);
                if (onOpenRunPage) onOpenRunPage(rid);
                else onInspectRun(rid);
              }}
            />
          ) : (
            <NotebookChart
              series={view.chartSeries}
              bandSeries={view.bandSeries}
              height={focus ? 520 : 360}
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
              onLegendClick={handleLegendClick}
              tooltipMode={tooltipMode}
              xAxisFormat={view.xAxisFormat}
              xLabel={view.xLabel}
              yLabel={view.yLabel}
              handleRef={expandedChartHandleRef}
              onPointClick={
                onOpenRolloutsAt && !expandedMetric.panel?.x_metric && (expandedMetric.spec.axis === 'step' || expandedMetric.spec.axis === 'defined')
                  ? info => {
                      if (Number.isInteger(info.x) && info.x >= 0) {
                        setClickedStepJump({ step: info.x, runId: info.runId });
                      }
                    }
                  : undefined
              }
            />
          )}

          <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)]">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Run</TableHead>
                  <TableHead>Axis</TableHead>
                  <TableHead>Points</TableHead>
                  <TableHead>Sampling</TableHead>
                  <TableHead>Min</TableHead>
                  <TableHead>Mean</TableHead>
                  <TableHead>Max</TableHead>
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
                            setExpandedTarget(null);
                            if (onOpenRunPage) onOpenRunPage(s.run_id);
                            else onInspectRun(s.run_id);
                          }}
                          className="inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <span className="h-2 w-2 rounded-full" style={{ background: runColorMap.get(s.run_id) ?? '#2563eb' }} />
                          <span>{runLabelMap.get(s.run_id) ?? s.run_id}</span>
                        </button>
                      </TableCell>
                      <TableCell className="font-mono-num text-xs text-[var(--ink-secondary)]">
                        {expandedMetric.spec.axis === 'defined' ? expandedScope?.axes[s.run_id]?.[mk] || '_step' : expandedMetric.spec.axis}
                      </TableCell>
                      <TableCell className="font-mono-num text-xs">{s.points.length} / {s.original_count}</TableCell>
                      <TableCell className="font-mono-num text-xs">{s.algorithm}</TableCell>
                      <TableCell className="font-mono-num text-xs">{formatCompactNumber(s.statistics.min, 5)}</TableCell>
                      <TableCell className="font-mono-num text-xs font-medium">{formatCompactNumber(s.statistics.mean, 6)}</TableCell>
                      <TableCell className="font-mono-num text-xs">{formatCompactNumber(s.statistics.max, 5)}</TableCell>
                    </TableRow>
                  )),
                )}
              </TableBody>
            </Table>
          </div>
        </div>
      </>
    );
  })() : null;

  const shownVizPanel = focus?.kind === 'panel' && focus.panel === 'viz'
    ? vizPanels.find(p => p.id === focus.id) ?? null
    : expandedVizPanel;
  const expandedVizBody = shownVizPanel ? (
    <>
      <DialogHeader className="px-6 py-3.5">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <DialogTitle className="truncate text-base">{shownVizPanel.title}</DialogTitle>
            <DialogDescription className="mt-0.5 font-mono-num">
              {shownVizPanel.kind} · {selectedRunsObj.length} runs
            </DialogDescription>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <ExportButtonGroup
              pngTitle={t('metrics.exportPng')}
              csvTitle={t('metrics.exportCsv')}
              onPng={() => expandedVizHandleRef.current?.exportPng(shownVizPanel.title)}
              onCsv={() => downloadCsvFile(shownVizPanel.title, vizPanelToCsv(shownVizPanel, selectedRunsObj))}
            />
            <OpenInTabButton
              separated
              target={{ kind: 'panel', panel: 'viz', id: shownVizPanel.id }}
              title={shownVizPanel.title}
              onOpened={() => setExpandedVizPanel(null)}
            />
          </div>
        </div>
      </DialogHeader>
      <div className="flex-1 overflow-y-auto px-6 py-5">
        {renderVizPanel(shownVizPanel, focus ? 560 : 420, {
          maxLegendItems: 0,
          handleRef: expandedVizHandleRef,
        })}
      </div>
    </>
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
              api={api}
              projectId={projectId}
              runs={runs}
              selectedRunIds={selectedRunList}
              runColorMap={runColorMap}
              hoverRunId={null}
              entry={focusTable}
              displayTitle={focusTable.key}
              revision={revision}
              expanded
              onToggleExpanded={() => {}}
              defaultGroupByRun
              selectedRowIds={pickedSummaryRowIds}
              onToggleSelectRow={row => {
                setPickedSummaryRows(prev => {
                  const next = { ...prev };
                  if (next[row.id]) delete next[row.id];
                  else next[row.id] = row;
                  return next;
                });
              }}
              onToggleSelectMany={(rowsToToggle, select) => {
                setPickedSummaryRows(prev => {
                  const next = { ...prev };
                  for (const r of rowsToToggle) {
                    if (select) next[r.id] = r;
                    else delete next[r.id];
                  }
                  return next;
                });
              }}
              onCompareRows={(title, rowsToCompare) => setSummaryCompareState({ title, rows: rowsToCompare })}
              onInspectRun={onInspectRun}
            />
          </div>
        )
      : focus.panel === 'viz'
      ? expandedVizBody
      : expandedMetricBody;
    return (
      <PageSurface>
        {focusBody || (
          <div className="flex flex-1 items-center justify-center p-10 text-xs text-[var(--ink-muted)]">
            {layoutLoaded ? t('tab.panelMissing') : t('common.loading')}
          </div>
        )}
        {summaryCompareDialog}
      </PageSurface>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Left W&B + VS Code Run Explorer OR Full-Width Table */}
      <RunExplorerSidebar
        api={api}
        projectId={projectId}
        runs={runs}
        groups={groups}
        revision={revision}
        activeGroupId={activeGroupId}
        workingSetIds={workingSetIds}
        onChangeWorkingSetIds={setWorkingSetIds}
        selectedRunIds={selectedRunIds}
        runColorMap={runColorMap}
        theme={theme}
        viewMode={viewMode}
        onChangeViewMode={setViewMode}
        onSelectGroup={onSelectGroup}
        onToggleRun={toggleRun}
        onSetSelectedRunIds={setSelectedRunIds}
        onInspectRun={onInspectRun}
        onHoverRun={rid => hoverBus.emit(rid)}
        onOpenCompare={pair => {
          setCompareInitial(pair);
          setCompareOpen(true);
        }}
        onGroupsChanged={onGroupsChanged}
        runGroupBy={runGroupBy}
        onChangeRunGroupBy={field => {
          setRunGroupBy(field);
          markLayoutDirty(800);
        }}
        pinnedRunIds={pinnedRunIds}
        onTogglePinRun={handleTogglePinRun}
        customRunColors={customRunColors}
        onChangeRunColor={handleChangeRunColor}
        groupColorMap={groupColorMap}
        sidebarWidth={sidebarWidth}
        onChangeSidebarWidth={onChangeSidebarWidth}
        onMatchedRunIdsChange={setSidebarMatchedRunIds}
      />

      {/* Main Chart Panel Bank Canvas */}
      {viewMode !== 'full-table' && (
        <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {/* Quiet Workspace Toolbar */}
          <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5">
            <div className="flex max-w-sm flex-1 items-center gap-2 text-[var(--ink-muted)]">
              <Search className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
              <input
                type="text"
                value={search}
                onChange={e => {
                  setSearch(e.target.value);
                  markLayoutDirty(1500);
                }}
                placeholder={t('metrics.searchPlaceholder')}
                className="w-full bg-transparent text-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
              />
              {search && (
                <button type="button" onClick={() => { setSearch(''); markLayoutDirty(800); }} className="hover:text-[var(--ink-primary)] cursor-pointer">
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              {activeGroup?.replicate_key && xAxis !== 'record' && (
                <Button
                  size="sm"
                  variant={aggregateEnabled ? 'default' : 'outline'}
                  onClick={() => setAggregateEnabled(v => !v)}
                >
                  <Layers className="h-3.5 w-3.5" />
                  <span>{t('metrics.seedAggregate')}</span>
                </Button>
              )}

              <Button size="sm" variant="ghost" onClick={() => setNewSectionOpen(true)}>
                <FolderPlus className="h-3.5 w-3.5" />
                <span>{t('metrics.newSection')}</span>
              </Button>

              <Button size="sm" variant="ghost" onClick={() => openAddPanelDialog()}>
                <Plus className="h-3.5 w-3.5" />
                <span>{t('metrics.addPanel')}</span>
              </Button>

              {showSavingIndicator && (
                <span className="px-1.5 text-xs text-[var(--ink-muted)]" role="status">
                  {t('metrics.savingLayout')}
                </span>
              )}

              {appliedRange && (
                <button
                  type="button"
                  onClick={() => {
                    setAppliedRange(null);
                    setRangeDraft(['', '']);
                  }}
                  className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono-num text-xs cursor-pointer"
                  style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                >
                  X {appliedRange[0]}..{appliedRange[1]} <X className="h-3 w-3" />
                </button>
              )}

              {clickedStepJump && onOpenRolloutsAt && (
                <span className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-xs text-[var(--accent)]">
                  <button
                    type="button"
                    onClick={() => {
                      setClickedStepJump(null);
                      onOpenRolloutsAt({
                        step: clickedStepJump.step,
                        rolloutTab: sampleTableEntries.length > 0 ? 'samples' : 'traces',
                      });
                    }}
                    className="inline-flex items-center gap-1 font-mono-num font-medium cursor-pointer"
                  >
                    <span>{t('metrics.inspectSamplesAtStep', { step: clickedStepJump.step })}</span>
                    <ArrowUpRight className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setClickedStepJump(null)}
                    className="ml-0.5 opacity-70 hover:opacity-100 cursor-pointer"
                    aria-label={t('common.close')}
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              )}

              <Popover>
                <PopoverTrigger asChild>
                  <Button variant="ghost" size="icon-sm" aria-label={t('metrics.settings')} title={t('metrics.settings')}>
                    <MoreHorizontal className="h-4 w-4" strokeWidth={1.65} />
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="end" className="max-h-[82vh] w-[340px] space-y-4 overflow-y-auto p-4 text-xs">
                  {/* X Axis */}
                  <div className="space-y-1.5">
                    <div className="font-medium text-[var(--ink-primary)]">{t('metrics.xAxis')}</div>
                    <Select
                      mono
                      value={xAxis === 'timestamp' ? (relativeTime ? 'timestamp:rel' : 'timestamp:wall') : xAxis}
                      onValueChange={val => {
                        if (val === 'timestamp:rel') {
                          setXAxis('timestamp');
                          setRelativeTime(true);
                        } else if (val === 'timestamp:wall') {
                          setXAxis('timestamp');
                          setRelativeTime(false);
                        } else {
                          setXAxis(val as XAxis);
                        }
                        setAppliedRange(null);
                        setRangeDraft(['', '']);
                        markLayoutDirty(800);
                      }}
                      options={[
                        { value: 'defined', label: t('metrics.axis.defined') },
                        { value: 'step', label: t('metrics.axis.step') },
                        { value: 'timestamp:rel', label: t('metrics.relativeTime') },
                        { value: 'timestamp:wall', label: t('metrics.wallTime') },
                        { value: 'record', label: t('metrics.axis.record') },
                      ]}
                      className="w-full"
                    />
                  </div>

                  {/* Smoothing */}
                  <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-[var(--ink-primary)]">{t('metrics.emaSmooth')}</span>
                      {smoothing > 0 && (
                        <button
                          type="button"
                          onClick={() => { setSmoothing(0); markLayoutDirty(800); }}
                          className="text-[11px] text-[var(--accent)] hover:underline cursor-pointer"
                        >
                          {t('metrics.resetDefaults')}
                        </button>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <Select
                        value={smoothMethod}
                        onValueChange={v => {
                          setSmoothMethod(v as SmoothMethod);
                          markLayoutDirty(1000);
                        }}
                        options={[
                          { value: 'ema', label: t('metrics.smoothMethod.ema') },
                          { value: 'running_avg', label: t('metrics.smoothMethod.running_avg') },
                          { value: 'gaussian', label: t('metrics.smoothMethod.gaussian') },
                        ]}
                        className="w-36 shrink-0"
                      />
                      <div className="flex-1 px-1">
                        <Slider
                          min={0}
                          max={0.95}
                          step={0.05}
                          value={[smoothing]}
                          onValueChange={([v]) => { setSmoothing(v ?? 0); markLayoutDirty(1500); }}
                        />
                      </div>
                      <Input
                        type="number"
                        min={0}
                        max={0.99}
                        step={0.05}
                        value={Number(smoothing.toFixed(2))}
                        onChange={e => {
                          const n = Number(e.target.value);
                          if (Number.isFinite(n) && n >= 0 && n < 1) {
                            setSmoothing(n);
                            markLayoutDirty(1500);
                          }
                        }}
                        className="h-7 w-14 text-center font-mono-num text-xs"
                      />
                    </div>
                  </div>

                  {/* Outliers */}
                  <div className="flex items-center justify-between gap-3 border-t border-[var(--border-subtle)] pt-3">
                    <div>
                      <div className="font-medium text-[var(--ink-primary)]">{t('metrics.ignoreOutliers')}</div>
                      <div className="text-[11px] text-[var(--ink-muted)]">{t('metrics.ignoreOutliersDesc')}</div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={ignoreOutliers}
                      onClick={() => { setIgnoreOutliers(v => !v); markLayoutDirty(1000); }}
                      className={cn(
                        'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors cursor-pointer',
                        ignoreOutliers ? 'bg-[var(--accent)]' : 'bg-[var(--border-default)]',
                      )}
                    >
                      <span
                        className={cn(
                          'inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform',
                          ignoreOutliers ? 'translate-x-4.5' : 'translate-x-0.5',
                        )}
                      />
                    </button>
                  </div>

                  {/* Max number of runs or groups */}
                  <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-[var(--ink-primary)]">{t('metrics.maxRuns')}</span>
                      <Input
                        type="number"
                        min={1}
                        max={200}
                        value={maxRuns}
                        onChange={e => {
                          const v = Math.max(1, Math.min(200, Math.round(Number(e.target.value) || 1)));
                          setMaxRuns(v);
                          markLayoutDirty(1500);
                        }}
                        className="h-7 w-14 text-center font-mono-num text-xs"
                      />
                    </div>
                    <Slider
                      min={1}
                      max={50}
                      step={1}
                      value={[Math.min(50, maxRuns)]}
                      onValueChange={([v]) => { setMaxRuns(v ?? 20); markLayoutDirty(1500); }}
                    />
                  </div>

                  {(overriddenPanelsCount > 0 || hiddenMetrics.length > 0) && (
                    <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
                      {overriddenPanelsCount > 0 && (
                        <div className="flex items-center gap-1.5 text-[11px] text-[var(--ink-muted)]">
                          <span>{t('metrics.overridesCount', { n: overriddenPanelsCount })}</span>
                          <button
                            type="button"
                            onClick={handleClearAllPanelOverrides}
                            className="font-medium text-[var(--accent)] hover:underline cursor-pointer"
                          >
                            {t('metrics.clearAll')}
                          </button>
                        </div>
                      )}
                      {hiddenMetrics.length > 0 && (
                        <div className="space-y-1.5">
                          <div className="flex items-center gap-1.5 text-[11px] text-[var(--ink-muted)]">
                            <span>{t('metrics.hiddenPanelsCount', { n: hiddenMetrics.length })}</span>
                            <button
                              type="button"
                              onClick={handleRestoreAllHiddenMetrics}
                              className="font-medium text-[var(--accent)] hover:underline cursor-pointer"
                            >
                              {t('metrics.restoreAll')}
                            </button>
                          </div>
                          <div className="flex flex-wrap gap-1">
                            {hiddenMetrics.slice(0, 12).map(mk => (
                              <button
                                key={mk}
                                type="button"
                                onClick={() => handleRestoreHiddenMetric(mk)}
                                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-num text-[10px] text-[var(--ink-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)] cursor-pointer"
                              >
                                <RotateCcw className="h-2.5 w-2.5" />
                                <span className="max-w-[140px] truncate">{mk}</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Columns & Display toggles */}
                  <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-3">
                    <div className="flex items-center justify-between text-[var(--ink-secondary)]">
                      <span className="inline-flex items-center gap-1"><LayoutGrid className="h-3 w-3" />{t('metrics.columns')}</span>
                      <div className="flex gap-1">
                        {([1, 2, 3, 4] as const).map(n => (
                          <button
                            key={n}
                            type="button"
                            onClick={() => {
                              setGridCols(n);
                              if (n === 4) setSectionPageSize(8);
                              else if (n === 3) setSectionPageSize(6);
                              markLayoutDirty(1000);
                            }}
                            className={cn(
                              'h-6 w-6 rounded font-mono-num text-xs cursor-pointer',
                              gridCols === n ? 'bg-[var(--accent-soft)] font-semibold text-[var(--accent)]' : 'hover:bg-[var(--bg-hover)] text-[var(--ink-muted)]',
                            )}
                          >
                            {n}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="flex items-center justify-between text-[var(--ink-secondary)]">
                      <span>{t('metrics.cardsPerPage')}</span>
                      <div className="flex gap-1">
                        {([6, 8] as const).map(sz => (
                          <button
                            key={sz}
                            type="button"
                            onClick={() => setSectionPageSize(sz)}
                            className={cn(
                              'h-6 w-7 rounded font-mono-num text-xs cursor-pointer',
                              sectionPageSize === sz
                                ? 'bg-[var(--accent-soft)] font-semibold text-[var(--accent)]'
                                : 'hover:bg-[var(--bg-hover)] text-[var(--ink-muted)]',
                            )}
                          >
                            {sz}
                          </button>
                        ))}
                      </div>
                    </div>

                    <label className="flex items-center justify-between cursor-pointer">
                      <span className="text-[var(--ink-secondary)]">{t('metrics.logY')}</span>
                      <input type="checkbox" checked={logY} onChange={e => { setLogY(e.target.checked); markLayoutDirty(1000); }} className="h-3.5 w-3.5 accent-[var(--accent)]" />
                    </label>
                    <label className="flex items-center justify-between cursor-pointer">
                      <span className="text-[var(--ink-secondary)]">{t('metrics.showLegend')}</span>
                      <input type="checkbox" checked={showLegend} onChange={e => { setShowLegend(e.target.checked); markLayoutDirty(1000); }} className="h-3.5 w-3.5 accent-[var(--accent)]" />
                    </label>
                    <label className="flex items-center justify-between cursor-pointer">
                      <span className="text-[var(--ink-secondary)]">{t('metrics.syncCrosshair')}</span>
                      <input type="checkbox" checked={syncCrosshair} onChange={e => { setSyncCrosshair(e.target.checked); markLayoutDirty(1000); }} className="h-3.5 w-3.5 accent-[var(--accent)]" />
                    </label>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[var(--ink-secondary)]">{t('metrics.tooltipMode')}</span>
                      <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-0.5">
                        {(['all', 'closest'] as const).map(tm => (
                          <button
                            key={tm}
                            type="button"
                            onClick={() => { setTooltipMode(tm); markLayoutDirty(1000); }}
                            className={cn(
                              'rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer',
                              tooltipMode === tm
                                ? 'bg-[var(--accent)] text-white shadow-xs'
                                : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                            )}
                          >
                            {t(`metrics.tooltipMode.${tm}`)}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* X range filter */}
                  <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
                    <div className="text-[var(--ink-secondary)]">{t('metrics.xRange')}</div>
                    <div className="flex items-center gap-1.5">
                      <Input
                        value={rangeDraft[0]}
                        onChange={e => setRangeDraft([e.target.value, rangeDraft[1]])}
                        placeholder={t('metrics.rangeStart')}
                        className="h-7 font-mono-num text-xs"
                      />
                      <span className="text-[var(--ink-muted)]">–</span>
                      <Input
                        value={rangeDraft[1]}
                        onChange={e => setRangeDraft([rangeDraft[0], e.target.value])}
                        placeholder={t('metrics.rangeEnd')}
                        className="h-7 font-mono-num text-xs"
                      />
                      <Button size="sm" variant="secondary" onClick={applyRange}>{t('common.apply')}</Button>
                    </div>
                  </div>
                </PopoverContent>
              </Popover>
            </div>
          </div>

          {/* Chart Panel Bank Canvas (compact density) */}
          <div
            ref={canvasScrollRef}
            onScroll={e => {
              const top = e.currentTarget.scrollTop;
              const delta = top - lastScrollTopRef.current;
              if (Math.abs(delta) >= 24) {
                const dir = delta > 0 ? 'down' : 'up';
                lastScrollTopRef.current = top;
                setScrollDirection(prev => (prev === dir ? prev : dir));
              }
            }}
            className="flex-1 overflow-y-auto px-4 py-3"
          >
            {layoutError && (
              <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 text-xs text-[var(--status-err)]">
                <span>{layoutError}</span>
                {layoutConflict ? (
                  <>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        layoutConflictRef.current = null;
                        setLayoutConflict(null);
                        setLayoutError(null);
                        setReloadLayout(value => value + 1);
                      }}
                    >
                      Reload remote
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        const remoteRev = layoutConflict.remoteRevision;
                        void persistLayoutNow({ forceOverrideRemoteRevision: remoteRev });
                      }}
                    >
                      Keep local
                    </Button>
                  </>
                ) : (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      if (!layoutRecord) setReloadLayout(value => value + 1);
                      else void persistLayoutNow();
                    }}
                  >
                    {t('common.retry')}
                  </Button>
                )}
              </div>
            )}
            {metricError && (
              <div role="alert" className="mb-3 flex items-center gap-2 text-xs text-[var(--status-err)]">
                {metricError}
                <Button size="sm" variant="outline" onClick={refreshMetrics}>{t('common.retry')}</Button>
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
            ) : sections.length === 0 && customPanels.length === 0 && vizPanels.length === 0 && summaryTableEntries.length === 0 ? (
              <div className="py-16 text-center text-sm text-[var(--ink-muted)] space-y-3">
                <div>{catalog.length === 0 && summaryTableEntries.length === 0 ? t('metrics.noNumericMetrics') : t('metrics.noMatchingMetrics')}</div>
                {sampleTableEntries.length > 0 && onOpenRolloutsAt && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => onOpenRolloutsAt({ rolloutTab: 'samples' })}
                  >
                    <GalleryThumbnails className="h-3.5 w-3.5" />
                    <span>{t('metrics.samplesInRollouts', { n: sampleTableEntries.length })}</span>
                    <ArrowUpRight className="h-3.5 w-3.5" />
                  </Button>
                )}
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {/* Section Controls */}
                {(sections.length > 1 || hiddenMetrics.length > 0) && (
                  <div className="flex items-center justify-between text-xs text-[var(--ink-muted)]">
                    <div className="flex items-center gap-2">
                      <span>
                        {t('metrics.summaryCount', { m: numericMetrics.length, s: sections.length })}
                        {loadingMetrics ? ` · ${t('metrics.syncing')}` : ''}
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
                                onClick={handleRestoreAllHiddenMetrics}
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
                                  onClick={() => handleRestoreHiddenMetric(mk)}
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
                    </div>
                    {sections.length > 1 && (
                      <div className="flex items-center gap-2">
                        <button type="button" onClick={() => { setCollapsedSections(new Set()); markLayoutDirty(); }} className="hover:text-[var(--ink-primary)] cursor-pointer">
                          {t('metrics.expandAll')}
                        </button>
                        <span>·</span>
                        <button type="button" onClick={() => { setCollapsedSections(new Set(sections.map(([n]) => n))); markLayoutDirty(); }} className="hover:text-[var(--ink-primary)] cursor-pointer">
                          {t('metrics.collapseAll')}
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {/* Freely Reorderable, Pinnable, Cross-Section Drag-and-Drop Sections (paginated 6/8 per page + viewport-lazy) */}
                {sections.map(([sectionName, metrics], sectionIdx) => {
                  const collapsed = collapsedSections.has(sectionName);
                  const isSectionPinned = pinnedSections.includes(sectionName);
                  const sectionTables = summaryTablesBySection.get(sectionName) ?? [];
                  const sectionCustomLines = sectionLinePanelsBySection.get(sectionName) ?? [];
                  const sectionViz = vizPanelsBySection.get(sectionName) ?? [];
                  const slice = sectionCardSlices.get(sectionName) ?? {
                    totalCards: metrics.length + sectionCustomLines.length + sectionViz.length,
                    totalPages: 1,
                    safePage: 0,
                    pageStart: 0,
                    pageEnd: metrics.length + sectionCustomLines.length + sectionViz.length,
                    pageViz: sectionViz,
                    pageCustomLines: sectionCustomLines,
                    pageMetrics: metrics,
                  };
                  const totalSectionItems = slice.totalCards + sectionTables.length;
                  const isSectionInViewport =
                    visibleSections.has(sectionName) || (visibleSections.size === 0 && sectionIdx < 3);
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

                  if (isStandaloneTableSection) {
                    const onlyTable = sectionTables[0];
                    return (
                      <div
                        key={sectionName}
                        onDragOver={e => {
                          e.preventDefault();
                          if (dragOverSection !== sectionName) setDragOverSection(sectionName);
                        }}
                        onDragLeave={e => {
                          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                            setDragOverSection(prev => (prev === sectionName ? null : prev));
                          }
                        }}
                        onDrop={() => handleDropOnSection(sectionName)}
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
                          revision={revision}
                          expanded={!collapsed}
                          onToggleExpanded={() => toggleSection(sectionName)}
                          defaultGroupByRun
                          defaultExpandOnlyFirstRunGroup
                          selectedRowIds={pickedSummaryRowIds}
                          onToggleSelectRow={row => {
                            setPickedSummaryRows(prev => {
                              const next = { ...prev };
                              if (next[row.id]) delete next[row.id];
                              else next[row.id] = row;
                              return next;
                            });
                          }}
                          onToggleSelectMany={(rowsToToggle, select) => {
                            setPickedSummaryRows(prev => {
                              const next = { ...prev };
                              if (!select) {
                                for (const r of rowsToToggle) delete next[r.id];
                              } else {
                                for (const r of rowsToToggle) next[r.id] = r;
                              }
                              return next;
                            });
                          }}
                          onCompareRows={(title, rowsToCompare) => setSummaryCompareState({ title, rows: rowsToCompare })}
                          onInspectRun={onInspectRun}
                          draggableHeader
                          onHeaderDragStart={() => setDragItem({ kind: 'table', key: onlyTable.key, fromSection: sectionName })}
                          onHeaderDragEnd={() => { setDragItem(null); setDragOverSection(null); }}
                          onSectionDrop={() => handleDropOnTable(onlyTable.key, sectionName)}
                          tabTarget={{ kind: 'table', key: onlyTable.key }}
                          headerPrefixExtra={
                            isSectionPinned ? <Pin className="h-3 w-3 text-[var(--accent)]" strokeWidth={1.8} /> : undefined
                          }
                          headerActionsExtra={
                            <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                              <button
                                type="button"
                                onClick={() => openAddPanelDialog(sectionName)}
                                title={t('metrics.addPanelInSection')}
                                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                              >
                                <Plus className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => setRenameSectionState({ from: sectionName, draft: sectionName })}
                                title={t('metrics.renameSection')}
                                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                              >
                                <Pencil className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                onClick={() => togglePinSection(sectionName)}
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
                                onClick={() => moveSectionBy(sectionName, -1)}
                                title={t('metrics.moveSectionUp')}
                                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30 cursor-pointer"
                              >
                                <ArrowUp className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={sectionIdx === sections.length - 1}
                                onClick={() => moveSectionBy(sectionName, 1)}
                                title={t('metrics.moveSectionDown')}
                                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30 cursor-pointer"
                              >
                                <ArrowDown className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          }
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
                        if (dragOverSection !== sectionName) setDragOverSection(sectionName);
                      }}
                      onDragLeave={e => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                          setDragOverSection(prev => (prev === sectionName ? null : prev));
                        }
                      }}
                      onDrop={() => handleDropOnSection(sectionName)}
                      className={cn(
                        'rounded-xl transition-colors',
                        showSectionDropHighlight && 'ring-1 ring-[var(--accent)]/60 bg-[var(--accent-soft)]/30',
                      )}
                    >
                      <div
                        draggable
                        onDragStart={() => setDragItem({ kind: 'section', name: sectionName })}
                        onDragEnd={() => { setDragItem(null); setDragOverSection(null); }}
                        className={cn(
                          'group flex select-none items-center justify-between gap-2',
                          !collapsed && 'mb-2',
                        )}
                      >
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => toggleSection(sectionName)}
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
                          <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                            <button
                              type="button"
                              onClick={() => openAddPanelDialog(sectionName)}
                              title={t('metrics.addPanelInSection')}
                              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                            >
                              <Plus className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setRenameSectionState({ from: sectionName, draft: sectionName })}
                              title={t('metrics.renameSection')}
                              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => togglePinSection(sectionName)}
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
                              onClick={() => moveSectionBy(sectionName, -1)}
                              title={t('metrics.moveSectionUp')}
                              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30 cursor-pointer"
                            >
                              <ArrowUp className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={sectionIdx === sections.length - 1}
                              onClick={() => moveSectionBy(sectionName, 1)}
                              title={t('metrics.moveSectionDown')}
                              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30 cursor-pointer"
                            >
                              <ArrowDown className="h-3.5 w-3.5" />
                            </button>
                            {isCustomSec && (
                              <button
                                type="button"
                                onClick={() => setPendingDelete({ kind: 'section', name: sectionName })}
                                title={t('metrics.deleteSection')}
                                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-error)] cursor-pointer"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>

                          {/* Always-visible Left/Right Pagination for sections with > 6/8 charts */}
                          {!collapsed && slice.totalPages > 1 && (
                            <div className="flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-xs text-[var(--ink-secondary)]">
                              <span className="px-1 font-mono-num text-[11px] text-[var(--ink-muted)]">
                                {t('metrics.sectionPageRange', {
                                  from: slice.pageStart + 1,
                                  to: slice.pageEnd,
                                  total: slice.totalCards,
                                })}
                              </span>
                              <button
                                type="button"
                                disabled={slice.safePage === 0}
                                onClick={() =>
                                  setSectionPages(prev => ({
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
                              <button
                                type="button"
                                disabled={slice.safePage >= slice.totalPages - 1}
                                onClick={() =>
                                  setSectionPages(prev => ({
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
                              {t('idea.dropHere')}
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
                                <div
                                  key={vp.id}
                                  onDragOver={e => e.preventDefault()}
                                  onDrop={e => {
                                    e.stopPropagation();
                                    handleDropOnViz(vp.id, sectionName);
                                  }}
                                  className="group relative flex min-w-0 flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 transition-colors hover:border-[var(--border-default)]"
                                  style={{ boxShadow: 'var(--shadow-card)' }}
                                >
                                  <div
                                    draggable
                                    onDragStart={e => {
                                      e.stopPropagation();
                                      setDragItem({ kind: 'viz', id: vp.id, fromSection: sectionName });
                                    }}
                                    onDragEnd={() => { setDragItem(null); setDragOverSection(null); }}
                                    className="relative mb-1.5 flex min-h-[24px] select-none cursor-grab items-center justify-between gap-2 active:cursor-grabbing"
                                  >
                                    <div className="flex min-w-0 items-center gap-1">
                                      <GripVertical className="absolute -left-3 top-1/2 h-3 w-3 -translate-y-1/2 text-[var(--ink-muted)] opacity-0 transition-opacity group-hover:opacity-65" />
                                      <span className="truncate text-sm font-medium text-[var(--ink-primary)]" title={vp.title}>
                                        {vp.title}
                                      </span>
                                    </div>
                                  </div>
                                  {/* Uniform Hover Actions: Settings | CSV | Expand | Delete */}
                                  <div className="pointer-events-none absolute right-2.5 top-2.5 z-10 flex select-none items-center gap-0.5 rounded-lg bg-[var(--bg-surface)]/95 px-1 py-0.5 opacity-0 shadow-xs backdrop-blur-xs transition-opacity duration-150 group-has-[:focus-visible]:pointer-events-auto group-has-[:focus-visible]:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
                                    <button
                                      type="button"
                                      onClick={() => setPanelEditorMode({ kind: 'edit-viz', panel: vp, section: sectionName })}
                                      className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                                      title={t('metrics.panelSettings')}
                                    >
                                      <Settings2 className="h-3.5 w-3.5" strokeWidth={1.6} />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => downloadCsvFile(vp.title, vizPanelToCsv(vp, selectedRunsObj))}
                                      className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                                      title={t('metrics.exportCsv')}
                                    >
                                      <Download className="h-3.5 w-3.5" strokeWidth={1.6} />
                                    </button>
                                    <OpenInTabButton
                                      variant="icon"
                                      target={{ kind: 'panel', panel: 'viz', id: vp.id }}
                                      title={vp.title}
                                    />
                                    <button
                                      type="button"
                                      onClick={() => setExpandedVizPanel(vp)}
                                      className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                                      title={t('metrics.expandChart')}
                                    >
                                      <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.6} />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setPendingDelete({ kind: 'viz', id: vp.id, title: vp.title })}
                                      className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-error)] cursor-pointer"
                                      title={t('common.delete')}
                                    >
                                      <Trash2 className="h-3.5 w-3.5" strokeWidth={1.6} />
                                    </button>
                                  </div>
                                  <div className="w-full min-w-0">
                                    {renderVizPanel(
                                      vp,
                                      vp.kind === 'parallel' || vp.kind === 'heatmap' || vp.kind === 'radar' ? 216 : 184,
                                      {
                                        maxLegendItems: 4,
                                        onOverflowLegendClick: () => setExpandedVizPanel(vp),
                                      },
                                    )}
                                  </div>
                                </div>
                              ))}

                              {/* Unified Line Panel Card Renderer shared by BOTH New/Custom Line Panels AND Code-Logged Metric Panels */}
                              {[
                                ...slice.pageCustomLines.map(panel => ({
                                  kind: 'custom-line' as const,
                                  cardKey: `custom:${panel.id}`,
                                  id: panel.id,
                                  panel,
                                  keys: panel.metric_keys,
                                  title: panel.title || panel.metric_keys.map(prettyMetricTitle).join(', '),
                                  tooltipTitle: panel.title || panel.metric_keys.join(', '),
                                  allowSeedBand: false,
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
                                    allowSeedBand: true,
                                  };
                                }),
                              ].map(card => {
                                const spec = panelQuery(card.panel, card.keys);
                                const view = buildLineChartView(card.panel, card.keys, spec, card.allowSeedBand);
                                const syncGrp = card.panel?.x_metric
                                  ? `metric:${card.panel.x_metric}`
                                  : `${spec.axis}:${relativeTime ? 'rel' : 'abs'}`;
                                const openExpand = () =>
                                  setExpandedTarget(
                                    card.kind === 'custom-line'
                                      ? { kind: 'custom', panelId: card.id, section: sectionName }
                                      : { kind: 'logged', metricKey: card.id, section: sectionName },
                                  );

                                return (
                                  <div
                                    key={card.cardKey}
                                    onDragOver={e => e.preventDefault()}
                                    onDrop={e => {
                                      e.stopPropagation();
                                      if (card.kind === 'custom-line') handleDropOnCustomLine(card.id, sectionName);
                                      else handleDropOnMetric(card.id, sectionName);
                                    }}
                                    className="group relative flex min-w-0 flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 transition-colors hover:border-[var(--border-default)]"
                                    style={{ boxShadow: 'var(--shadow-card)' }}
                                  >
                                    <div
                                      draggable
                                      onDragStart={e => {
                                        e.stopPropagation();
                                        setDragItem(
                                          card.kind === 'custom-line'
                                            ? { kind: 'custom-line', id: card.id, fromSection: sectionName }
                                            : { kind: 'metric', key: card.id, fromSection: sectionName },
                                        );
                                      }}
                                      onDragEnd={() => { setDragItem(null); setDragOverSection(null); }}
                                      className="relative mb-1.5 flex min-h-[24px] select-none cursor-grab items-center justify-between gap-2 active:cursor-grabbing"
                                    >
                                      <div className="flex min-w-0 items-center gap-1">
                                        <GripVertical className="absolute -left-3 top-1/2 h-3 w-3 -translate-y-1/2 text-[var(--ink-muted)] opacity-0 transition-opacity group-hover:opacity-65" />
                                        <span
                                          className="truncate text-sm font-medium text-[var(--ink-primary)]"
                                          title={card.tooltipTitle}
                                        >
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
                                        {view.logY && !view.isBar && <Badge variant="neutral">log</Badge>}
                                      </div>
                                    </div>

                                    {/* Uniform Hover Actions: Settings | CSV | Expand | Delete */}
                                    <div className="pointer-events-none absolute right-2.5 top-2.5 z-10 flex select-none items-center gap-0.5 rounded-lg bg-[var(--bg-surface)]/95 px-1 py-0.5 opacity-0 shadow-xs backdrop-blur-xs transition-opacity duration-150 group-has-[:focus-visible]:pointer-events-auto group-has-[:focus-visible]:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setPanelEditorMode(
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
                                        onClick={() => setPendingDelete({ kind: card.kind, id: card.id, title: card.title })}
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
                                      <ScalarBarChart
                                        items={view.barItems}
                                        height={184}
                                        theme={theme}
                                        onInspectRun={onInspectRun}
                                      />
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
                                        onLegendClick={handleLegendClick}
                                        tooltipMode={tooltipMode}
                                        xAxisFormat={view.xAxisFormat}
                                        xLabel={view.xLabel}
                                        yLabel={view.yLabel}
                                        onPointClick={
                                          onOpenRolloutsAt && !card.panel?.x_metric && (spec.axis === 'step' || spec.axis === 'defined')
                                            ? info => {
                                                if (Number.isInteger(info.x) && info.x >= 0) {
                                                  setClickedStepJump({ step: info.x, runId: info.runId });
                                                }
                                              }
                                            : undefined
                                        }
                                      />
                                    )}
                                  </div>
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
                                  revision={revision}
                                  variant="card"
                                  expanded
                                  onToggleExpanded={() => {}}
                                  defaultGroupByRun
                                  defaultExpandOnlyFirstRunGroup
                                  selectedRowIds={pickedSummaryRowIds}
                                  onToggleSelectRow={row => {
                                    setPickedSummaryRows(prev => {
                                      const next = { ...prev };
                                      if (next[row.id]) delete next[row.id];
                                      else next[row.id] = row;
                                      return next;
                                    });
                                  }}
                                  onToggleSelectMany={(rowsToToggle, select) => {
                                    setPickedSummaryRows(prev => {
                                      const next = { ...prev };
                                      if (!select) {
                                        for (const r of rowsToToggle) delete next[r.id];
                                      } else {
                                        for (const r of rowsToToggle) next[r.id] = r;
                                      }
                                      return next;
                                    });
                                  }}
                                  onCompareRows={(title, rowsToCompare) => setSummaryCompareState({ title, rows: rowsToCompare })}
                                  onInspectRun={onInspectRun}
                                  draggableHeader
                                  onHeaderDragStart={() => setDragItem({ kind: 'table', key: entry.key, fromSection: sectionName })}
                                  onHeaderDragEnd={() => { setDragItem(null); setDragOverSection(null); }}
                                  onSectionDrop={() => handleDropOnTable(entry.key, sectionName)}
                                  tabTarget={{ kind: 'table', key: entry.key }}
                                  canMoveUp={tIdx > 0}
                                  canMoveDown={tIdx < sectionTables.length - 1}
                                  onMoveUp={sectionTables.length > 1 ? () => moveSummaryTableBy(sectionName, entry.key, -1) : undefined}
                                  onMoveDown={sectionTables.length > 1 ? () => moveSummaryTableBy(sectionName, entry.key, 1) : undefined}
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
          </div>
        </section>
      )}

      {/* Summary Table Row Compare Dialog */}
      {summaryCompareDialog}

      {/* Run Compare Dialog */}
      {compareOpen && (
        <RunCompareDialog
          api={api}
          projectId={projectId}
          open={compareOpen}
          onOpenChange={setCompareOpen}
          runs={runs}
          catalog={catalog}
          initialLeftId={compareInitial?.[0] ?? selectedRunList[0]}
          initialRightId={compareInitial?.[1] ?? selectedRunList[1]}
          theme={theme}
        />
      )}

      {/* Rename Custom Metric Section Dialog */}
      <Dialog open={renameSectionState !== null} onOpenChange={open => { if (!open) setRenameSectionState(null); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t('metrics.renameSection')}</DialogTitle>
          </DialogHeader>
          {renameSectionState && (
            <form
              onSubmit={e => {
                e.preventDefault();
                handleRenameSection(renameSectionState.from, renameSectionState.draft);
                setRenameSectionState(null);
              }}
              className="space-y-4 p-6"
            >
              <Input
                value={renameSectionState.draft}
                onChange={e => setRenameSectionState({ ...renameSectionState, draft: e.target.value })}
                placeholder={t('metrics.newSectionPlaceholder')}
                required
                autoFocus
              />
              <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" onClick={() => setRenameSectionState(null)}>{t('common.cancel')}</Button>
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
      <Dialog open={newSectionOpen} onOpenChange={setNewSectionOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t('metrics.newSectionTitle')}</DialogTitle>
          </DialogHeader>
          <form
            onSubmit={e => {
              e.preventDefault();
              const name = newSectionDraft.trim();
              if (!name) return;
              if (!customSectionNames.includes(name) && !allSectionNames.includes(name)) {
                setCustomSectionNames(prev => [name, ...prev]);
                setSectionOrder(prev => [name, ...prev.filter(s => s !== name)]);
                markLayoutDirty();
              }
              setNewSectionDraft('');
              setNewSectionOpen(false);
            }}
            className="space-y-4 p-6"
          >
            <Input
              value={newSectionDraft}
              onChange={e => setNewSectionDraft(e.target.value)}
              placeholder={t('metrics.newSectionPlaceholder')}
              required
              autoFocus
            />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setNewSectionOpen(false)}>{t('common.cancel')}</Button>
              <Button type="submit" disabled={!newSectionDraft.trim()}>{t('common.create')}</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Dialog (prevents accidental 1-click loss) */}
      <Dialog open={pendingDelete !== null} onOpenChange={open => { if (!open) setPendingDelete(null); }}>
        <DialogContent className="max-w-sm" onOpenAutoFocus={e => e.preventDefault()}>
          <DialogHeader>
            <DialogTitle>
              {pendingDelete?.kind === 'section'
                ? t('metrics.confirmDeleteSectionTitle')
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
                <Button type="button" variant="ghost" onClick={() => setPendingDelete(null)}>
                  {t('common.cancel')}
                </Button>
                <Button
                  type="button"
                  onClick={handleConfirmDelete}
                  className="bg-[var(--status-error,#dc2626)] text-white hover:opacity-90"
                >
                  {t('common.delete')}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Fullscreen Panel Expansion & Exact Server Statistics Dialog */}
      <Dialog open={!focus && expandedMetric !== null} onOpenChange={open => { if (!open) setExpandedTarget(null); }}>
        <DialogContent className="max-w-5xl" onOpenAutoFocus={e => e.preventDefault()}>
          {!focus && expandedMetricBody}
        </DialogContent>
      </Dialog>

      {/* Expanded Custom Analysis Viz Panel Dialog (identical header toolbar & full legend) */}
      <Dialog open={!focus && expandedVizPanel !== null} onOpenChange={open => { if (!open) setExpandedVizPanel(null); }}>
        <DialogContent className="max-w-5xl" onOpenAutoFocus={e => e.preventDefault()}>
          {!focus && expandedVizBody}
        </DialogContent>
      </Dialog>

      {/* Unified Split-Preview Panel Editor (Create / Edit Logged Panel / Edit Custom Panel) */}
      <PanelEditorDialog
        open={panelEditorMode !== null}
        mode={panelEditorMode}
        onClose={() => setPanelEditorMode(null)}
        api={api}
        projectId={projectId}
        runs={selectedRunsObj}
        catalog={catalog}
        allSectionNames={allSectionNames}
        defaultCustomSection={DEFAULT_CUSTOM_SECTION}
        runLabelMap={runLabelMap}
        runColorMap={runColorMap}
        groupNameMap={groupNameMap}
        groupColorMap={groupColorMap}
        cachedScopes={scopes}
        appliedRange={appliedRange}
        theme={theme}
        defaults={{
          xAxis,
          smoothing,
          smoothMethod,
          logY,
          ignoreOutliers,
          pointAggregation,
          maxRuns,
          useGrouping,
          groupBy: runGroupBy,
          groupAgg,
          groupShading,
          showLegend,
          relativeTime,
        }}
        onSaveLinePanel={handleSaveEditorLinePanel}
        onResetLoggedPanel={handleResetLoggedPanel}
        onSaveVizPanel={handleSaveEditorVizPanel}
      />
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
            onClick={() => handleRestoreHiddenMetric(hiddenUndo.key)}
            className="rounded-md px-2 py-1 font-medium text-[var(--accent)] hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            {t('common.undo')}
          </button>
          <button
            type="button"
            onClick={() => setHiddenUndo(null)}
            aria-label={t('common.close')}
            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}
    </div>
  );
}

/** Compact segmented export control used in expanded-panel popups (no close/settings chrome). */
function ExportButtonGroup({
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
