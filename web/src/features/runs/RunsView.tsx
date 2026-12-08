import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowDown, ArrowUp, ArrowUpRight,
  ChevronDown, ChevronRight, Copy, FolderPlus, GalleryThumbnails,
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
  GroupAggMode, PanelGroupAggMode, PointAggregationMethod, SmoothMethod,
} from '../../lib/extendedTypes';
import {
  hasExplicitPanelEdits, notebookMetricSearch, notebookPanelsForSave, splitNotebookPanels,
} from '../../lib/notebookLayout';
import { orderMetricSections, reorderItems } from '../../lib/runExplorer';
import { isSummaryTableEntry } from '../../lib/tables';
import { formatCompactNumber, runColor, shortRunLabel } from '../../lib/colors';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import {
  alignMetricXYSeries, applyPointSampling, applySeriesSmoothing, computeAggregatedBandPoints,
  hasNonFinitePoints, parseSavedVizPanels,
  type CustomVizPanel,
} from '../../lib/panelBank';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { Select } from '../../components/ui/select';
import { Slider } from '../../components/ui/slider';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table';
import { NotebookChart, type NotebookBandSeries, type NotebookSeries } from '../../components/notebook/NotebookChart';
import {
  BarPanelChart, BoxPlotPanelChart, HeatmapPanelChart, HistogramPanelChart,
  ImportancePanelChart, ParallelCoordsChart, PiePanelChart, RadarPanelChart,
  ScatterPanelChart,
} from '../../components/notebook/PanelCharts';
import { PanelEditorDialog, type PanelEditorMode } from '../../components/notebook/PanelEditorDialog';
import { CollapsibleTableSection } from '../../components/notebook/DataTablePanel';
import { SampleRowsCompareDialog } from '../../components/notebook/RowCompareDialog';
import { RunExplorerSidebar } from './RunExplorerSidebar';
import { metricScopeKey, useWorkspaceMetrics, type PanelQuery } from './useWorkspaceMetrics';
import { RunCompareDialog } from './RunCompareDialog';

interface RunsViewProps {
  api: Api;
  projectId: string;
  runs: Run[];
  groups: RunGroup[];
  catalog: Metric[];
  revision: number;
  theme: 'light' | 'dark';
  activeGroupId: string | null;
  onSelectGroup: (groupId: string | null) => void;
  onInspectRun: (runId: string) => void;
  onOpenRunPage?: (runId: string) => void;
  onOpenRunRollouts?: (runId: string) => void;
  onOpenRolloutsAt?: (opts: { runId?: string | null; step?: number | null; rolloutTab?: 'traces' | 'samples' | null }) => void;
  onGroupsChanged?: () => void;
  openAddPanelSignal?: number;
  openCompareSignal?: number;
}

const DEFAULT_SECTION_LIMIT = 6;
const DEFAULT_CUSTOM_SECTION = 'Custom';
const METRIC_SERIES_PALETTE = [
  '#2563eb', '#d97706', '#0d9488', '#7c3aed', '#dc2626', '#0284c7', '#16a34a', '#db2777',
];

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
  revision,
  theme,
  activeGroupId,
  onSelectGroup,
  onInspectRun,
  onOpenRunPage,
  onOpenRolloutsAt,
  onGroupsChanged,
  openAddPanelSignal,
  openCompareSignal,
}: RunsViewProps) {
  const { t } = useI18n();
  // Only Explorer + Charts (default) or Full-Width Table (no split-table mode!)
  const [viewMode, setViewMode] = useState<'explorer' | 'full-table'>('explorer');
  const [selectedRunIds, setSelectedRunIds] = useState<Set<string>>(() => new Set(runs.slice(0, 200).map(r => r.id)));
  const selectionInitialized = useRef(runs.length > 0);
  const previousGroup = useRef<string | null>(null);
  const [hoverRunId, setHoverRunId] = useState<string | null>(null);

  // Global chart controls (persisted in workspace layout)
  const [search, setSearch] = useState('');
  const [smoothing, setSmoothing] = useState(0);
  const [smoothMethod, setSmoothMethod] = useState<SmoothMethod>('ema');
  const [xAxis, setXAxis] = useState<XAxis>('defined');
  const [logY, setLogY] = useState(false);
  const [ignoreOutliers, setIgnoreOutliers] = useState(false);
  const [pointAggregation, setPointAggregation] = useState<PointAggregationMethod>('full');
  const [maxRuns, setMaxRuns] = useState(20);
  const [useGrouping, setUseGrouping] = useState(false);
  const [groupAgg, setGroupAgg] = useState<GroupAggMode>('mean');
  const [showLegend, setShowLegend] = useState(true);
  const [gridCols, setGridCols] = useState<1 | 2 | 3 | 4>(3);
  const [rangeDraft, setRangeDraft] = useState<[string, string]>(['', '']);
  const [appliedRange, setAppliedRange] = useState<[number, number] | null>(null);

  // Free section & panel organization state (drag-and-drop + custom sections + hidden logged metrics)
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(new Set());
  const [sectionOrder, setSectionOrder] = useState<string[]>([]);
  const [pinnedSections, setPinnedSections] = useState<string[]>([]);
  const [customSectionNames, setCustomSectionNames] = useState<string[]>([]);
  const [hiddenMetrics, setHiddenMetrics] = useState<string[]>([]);
  const [newSectionOpen, setNewSectionOpen] = useState(false);
  const [newSectionDraft, setNewSectionDraft] = useState('');
  const [renameSectionState, setRenameSectionState] = useState<{ from: string; draft: string } | null>(null);
  const [metricOrder, setMetricOrder] = useState<string[]>([]);
  const [dragOverSection, setDragOverSection] = useState<string | null>(null);
  const [dragItem, setDragItem] = useState<
    | { kind: 'section'; name: string }
    | { kind: 'metric'; key: string; fromSection: string }
    | { kind: 'viz'; id: string; fromSection: string }
    | { kind: 'custom-line'; id: string; fromSection: string }
    | { kind: 'table'; key: string; fromSection: string }
    | null
  >(null);

  const [sectionLimits, setSectionLimits] = useState<Record<string, number>>({});
  const [queryError, setQueryError] = useState<string | null>(null);

  // Fullscreen expand & unified W&B-style Panel Editor Modal
  const [expandedMetric, setExpandedMetric] = useState<{
    panel: LayoutPanel | undefined;
    keys: string[];
    spec: PanelQuery;
    title: string;
  } | null>(null);
  const [expandedVizPanel, setExpandedVizPanel] = useState<CustomVizPanel | null>(null);
  const [panelEditorMode, setPanelEditorMode] = useState<PanelEditorMode | null>(null);

  // Run Compare dialog
  const [compareOpen, setCompareOpen] = useState(false);
  const [compareInitial, setCompareInitial] = useState<[string, string] | null>(null);

  // Logged Tables & Media catalog: Plan A keeps summary small tables inside matching metric sections, sample/media tables in Rollouts
  const [tableCatalog, setTableCatalog] = useState<TableCatalogEntry[]>([]);
  const [expandedSummaryTables, setExpandedSummaryTables] = useState<Record<string, boolean>>({});
  const [summaryTableOrder, setSummaryTableOrder] = useState<string[]>([]);
  const [tableSectionOverrides, setTableSectionOverrides] = useState<Record<string, string>>({});
  const [pickedSummaryRows, setPickedSummaryRows] = useState<Record<string, TableRowRecord>>({});
  const [summaryCompareState, setSummaryCompareState] = useState<{ title: string; rows: TableRowRecord[] } | null>(null);
  const [clickedStepJump, setClickedStepJump] = useState<{ step: number; runId?: string } | null>(null);

  // Group Seed Aggregation
  const [aggregateEnabled, setAggregateEnabled] = useState(false);
  const [aggregateResult, setAggregateResult] = useState<GroupAggregateResult | null>(null);
  const [aggregateError, setAggregateError] = useState<string | null>(null);

  // Saved Layout (GET/PUT /layouts/runs — standard debounced auto-save without flicker/loop)
  const [layoutRecord, setLayoutRecord] = useState<LayoutRecord | null>(null);
  const [layoutLoaded, setLayoutLoaded] = useState(false);
  const [autoPanels, setAutoPanels] = useState<Map<string, LayoutPanel>>(() => new Map());
  const [reloadLayout, setReloadLayout] = useState(0);
  const [layoutError, setLayoutError] = useState<string | null>(null);
  const editRevision = useRef(0);
  const savedEditRevision = useRef(0);
  const saveDelayRef = useRef(1000);
  const [saveSeq, setSaveSeq] = useState(0);
  const layoutWrite = useRef<AbortController | null>(null);
  const layoutSavingRef = useRef(false);
  const layoutRevisionRef = useRef(0);
  useEffect(() => () => layoutWrite.current?.abort(), []);
  const [customPanels, setCustomPanels] = useState<LayoutPanel[]>([]);
  const [vizPanels, setVizPanels] = useState<CustomVizPanel[]>([]);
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

  // Load saved layout
  useEffect(() => {
    const ctrl = new AbortController();
    setLayoutError(null);
    setLayoutLoaded(false);
    api.getLayout(projectId, 'runs', ctrl.signal).then(record => {
      if (ctrl.signal.aborted) return;
      const { automatic, pinned } = splitNotebookPanels(record.payload.panels);
      setLayoutRecord(record);
      layoutRevisionRef.current = record.revision;
      editRevision.current = 0;
      savedEditRevision.current = 0;
      setSaveSeq(0);
      setAutoPanels(automatic);
      setMetricOrder([...automatic.keys()]);
      // Migrate any legacy multi-metric/custom panels cleanly into sections (no separate Pinned strip)
      setCustomPanels(
        pinned
          .filter(p => p.custom || p.metric_keys.length !== 1)
          .map(p => ({ ...p, custom: true, pinned: false })),
      );
      setVizPanels(parseSavedVizPanels(record.payload.viz_panels));
      setCustomSectionNames(record.payload.custom_sections ?? []);
      setHiddenMetrics(record.payload.hidden_metrics ?? []);
      setSmoothing(record.payload.global_smooth ?? 0);
      setSmoothMethod(record.payload.global_smooth_method ?? 'ema');
      setIgnoreOutliers(record.payload.ignore_outliers ?? false);
      setPointAggregation(record.payload.point_aggregation ?? 'full');
      setMaxRuns(record.payload.max_runs ?? 20);
      setUseGrouping(record.payload.use_grouping ?? false);
      setGroupAgg(record.payload.group_agg ?? 'mean');
      setShowLegend(record.payload.show_legend ?? true);
      setGridCols(record.payload.grid_cols ?? 3);
      if (record.payload.x_axis) setXAxis(record.payload.x_axis);
      setSearch(record.payload.filter_regex ?? '');
      setCollapsedSections(new Set(record.payload.collapsed_sections ?? []));
      setSectionOrder(record.payload.section_order ?? []);
      setPinnedSections(record.payload.pinned_sections ?? []);
      setLayoutLoaded(true);
    }).catch(error => {
      if (!ctrl.signal.aborted) setLayoutError(error instanceof Error ? error.message : 'Failed to load layout');
    });
    return () => ctrl.abort();
  }, [api, projectId, reloadLayout]);

  useEffect(() => {
    const changed = (activeGroup?.id ?? null) !== previousGroup.current;
    previousGroup.current = activeGroup?.id ?? null;
    if (activeGroup && changed) {
      selectionInitialized.current = true;
      setSelectedRunIds(new Set(activeGroup.runs.slice(0, 200)));
      return;
    }
    if (!runs.length) return;
    const valid = new Set(runs.map(run => run.id));
    const chooseDefaults = !selectionInitialized.current;
    selectionInitialized.current = true;
    setSelectedRunIds(ids => {
      if (chooseDefaults) return new Set(runs.slice(0, 200).map(run => run.id));
      const kept = [...ids].filter(id => valid.has(id));
      return kept.length === ids.size ? ids : new Set(kept);
    });
  }, [activeGroup, runs]);

  useEffect(() => {
    if (!activeGroupId) setAggregateEnabled(false);
  }, [activeGroupId]);

  useEffect(() => {
    const ctrl = new AbortController();
    api
      .tableCatalog(projectId, ctrl.signal)
      .then(list => {
        if (!ctrl.signal.aborted) setTableCatalog(list);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setTableCatalog([]);
      });
    return () => ctrl.abort();
  }, [api, projectId, revision]);

  function markLayoutDirty(delayMs = 1000) {
    editRevision.current++;
    saveDelayRef.current = delayMs;
    setSaveSeq(v => v + 1);
  }

  const runColorMap = useMemo(() => {
    const map = new Map<string, string>();
    runs.forEach((r, idx) => map.set(r.id, runColor(r.id, idx)));
    return map;
  }, [runs]);

  const runLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    runs.forEach(r => map.set(r.id, shortRunLabel(r.name, r.id)));
    return map;
  }, [runs]);

  function renderVizPanel(vp: CustomVizPanel, height: number) {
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
          />
        );
    }
  }

  const selectedRunList = useMemo(
    () => runs.filter(r => selectedRunIds.has(r.id)).map(r => r.id),
    [runs, selectedRunIds],
  );
  const selectedRunsObj = useMemo(
    () => runs.filter(r => selectedRunIds.has(r.id)),
    [runs, selectedRunIds],
  );

  const hiddenMetricSet = useMemo(() => new Set(hiddenMetrics), [hiddenMetrics]);

  // Metrics filtered by hidden list, selected runs & search, sorted by drag-and-drop metricOrder
  const numericMetrics = useMemo(() => {
    const filter = notebookMetricSearch(search);
    const orderRank = new Map(metricOrder.map((key, idx) => [key, idx]));
    return catalog
      .filter(metric => {
        if (!metric.numeric) return false;
        if (hiddenMetricSet.has(metric.key)) return false;
        if (selectedRunIds.size > 0 && metric.runs.length > 0 && !metric.runs.some(r => selectedRunIds.has(r))) {
          return false;
        }
        if (!filter) return true;
        const effectiveSec = autoPanels.get(metric.key)?.section || metric.section || 'Metrics';
        const effectiveTitle = autoPanels.get(metric.key)?.title || '';
        return filter.test(metric.key) || filter.test(effectiveSec) || (effectiveTitle ? filter.test(effectiveTitle) : false);
      })
      .sort((a, b) => (orderRank.get(a.key) ?? Infinity) - (orderRank.get(b.key) ?? Infinity));
  }, [catalog, hiddenMetricSet, selectedRunIds, search, metricOrder, autoPanels]);

  const matchingTableEntries = useMemo(() => {
    const filter = notebookMetricSearch(search);
    return tableCatalog.filter(entry => {
      const hasSelectedRun = selectedRunIds.size === 0 || entry.runs.some(r => selectedRunIds.has(r));
      if (!hasSelectedRun) return false;
      if (!filter) return true;
      return filter.test(entry.key) || filter.test(entry.section);
    });
  }, [tableCatalog, selectedRunIds, search]);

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
      const sec = tableSectionOverrides[entry.key] || entry.section || 'Metrics';
      const arr = map.get(sec) ?? [];
      arr.push(entry);
      map.set(sec, arr);
    }
    return map;
  }, [summaryTableEntries, tableSectionOverrides]);

  const sampleTableEntries = useMemo(
    () => matchingTableEntries.filter(entry => !isSummaryTableEntry(entry)),
    [matchingTableEntries],
  );
  const pickedSummaryRowIds = useMemo(() => new Set(Object.keys(pickedSummaryRows)), [pickedSummaryRows]);
  const runMetaMap = useMemo(() => {
    const map = new Map<string, { label: string; color: string }>();
    runs.forEach((r, idx) => {
      map.set(r.id, { label: shortRunLabel(r.name, r.id), color: runColor(r.id, idx) });
    });
    return map;
  }, [runs]);

  useEffect(() => {
    setExpandedSummaryTables(prev => {
      let changed = false;
      const next = { ...prev };
      summaryTableEntries.forEach(entry => {
        if (next[entry.key] === undefined) {
          next[entry.key] = true;
          changed = true;
        }
      });
      return changed ? next : prev;
    });
  }, [summaryTableEntries]);

  function moveSummaryTableBy(sectionName: string, key: string, delta: -1 | 1) {
    const list = summaryTablesBySection.get(sectionName) ?? [];
    const keys = list.map(e => e.key);
    const idx = keys.indexOf(key);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= keys.length) return;
    const allKeys = summaryTableEntries.map(e => e.key);
    setSummaryTableOrder(reorderItems(allKeys, keys[idx], keys[target]));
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
      if (m.numeric) set.add(m.section || 'Metrics');
    }
    for (const entry of summaryTableEntries) {
      set.add(entry.section || 'Metrics');
    }
    return set;
  }, [catalog, summaryTableEntries]);

  // Sections ordered freely by pinnedSections + sectionOrder (curves + custom panels + summary tables share sections)
  const sections = useMemo(() => {
    const map = new Map<string, Metric[]>();
    for (const customSec of customSectionNames) {
      map.set(customSec, []);
    }
    for (const metric of numericMetrics) {
      const overrideSec = autoPanels.get(metric.key)?.section;
      const sec = overrideSec || metric.section || 'Metrics';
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
    sectionLinePanelsBySection,
    vizPanelsBySection,
    summaryTablesBySection,
  ]);

  const allSectionNames = useMemo(() => sections.map(([n]) => n), [sections]);

  function panelQuery(panel: LayoutPanel | undefined, keys: string[]): PanelQuery {
    const effSmoothMethod = panel?.smooth_method ?? smoothMethod;
    const effSmooth = panel?.smooth ?? smoothing;
    const needsRaw = Boolean(panel?.x_metric) || effSmoothMethod !== 'ema';
    const queryKeys = panel?.x_metric ? [...new Set([...keys, panel.x_metric])] : keys;
    const axis: XAxis = panel?.x_metric ? 'step' : (panel?.x_axis ?? xAxis);
    return { keys: queryKeys, axis, smooth: needsRaw ? 0 : effSmooth };
  }
  function panelRange(axis: XAxis) {
    return axis === xAxis ? appliedRange : null;
  }

  const chartPanels = customPanels.map(panel => panelQuery(panel, panel.metric_keys));
  for (const [section, metrics] of sections) {
    if (collapsedSections.has(section)) continue;
    for (const metric of metrics.slice(0, sectionLimits[section] ?? DEFAULT_SECTION_LIMIT)) {
      const ap = autoPanels.get(metric.key);
      const keys = ap?.metric_keys?.length ? ap.metric_keys : [metric.key];
      chartPanels.push(panelQuery(ap, keys));
    }
  }
  if (expandedMetric) chartPanels.push(expandedMetric.spec);
  const allMetricKeysNeeded = [...new Set(chartPanels.filter(panel => panel.axis === xAxis).flatMap(panel => panel.keys))];
  const aggregateKeys = JSON.stringify(allMetricKeysNeeded.slice(0, 30));
  const desiredMaxPoints = pointAggregation === 'full' ? 1200 : 500;
  const { scopes, loading: loadingMetrics, error: metricError, refresh: refreshMetrics } = useWorkspaceMetrics(
    api, projectId, selectedRunList, viewMode === 'full-table' ? [] : chartPanels, xAxis, appliedRange, revision, desiredMaxPoints,
  );
  function metricScope(panel: PanelQuery) {
    return scopes?.get(metricScopeKey(panel.axis, panel.smooth));
  }

  function buildLineChartView(
    panel: LayoutPanel | undefined,
    keys: string[],
    spec: PanelQuery,
    allowReplicateSeedBand = false,
  ) {
    const scope = metricScope(spec);
    const effSmooth = panel?.smooth ?? smoothing;
    const effSmoothMethod = panel?.smooth_method ?? smoothMethod;
    const clientSmooth = Boolean(panel?.x_metric) || effSmoothMethod !== 'ema';
    const effMaxRuns = panel?.max_runs ?? maxRuns;
    const allowedRunIds = new Set(selectedRunList.slice(0, effMaxRuns));
    const effGroupAgg: PanelGroupAggMode = panel?.group_agg ?? (useGrouping ? groupAgg : 'none');
    const effColorByMetric = panel?.color_by_metric ?? false;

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

    if (useBackendSeedBand) {
      const aggMetric = aggByMetric.get(keys[0]);
      if (aggMetric) {
        bandSeries.push({
          label: `${activeGroup?.name ?? 'Group'} mean±std (n=${aggregateResult?.replicates.length ?? 0})`,
          color: '#2563eb',
          points: aggMetric.points
            .filter(p => p.mean !== null)
            .map(p => ({ x: p.x, mean: p.mean as number, std: p.std })),
        });
      }
    } else {
      keys.forEach((mk, mIdx) => {
        const rawList = (scope?.series.get(mk) ?? []).filter(
          s => s.points.length > 0 && allowedRunIds.has(s.run_id),
        );
        if (hasNonFinitePoints(rawList.map(s => s.points))) hasNaN = true;

        const processed: { runId: string; points: MetricPoint[] }[] = [];
        for (const s of rawList) {
          let pts = panel?.x_metric
            ? alignMetricXYSeries(xByRun.get(s.run_id) ?? [], s.points)
            : s.points;
          pts = applyPointSampling(pts, pointAggregation);
          if (clientSmooth && effSmooth > 0) {
            pts = applySeriesSmoothing(pts, effSmooth, effSmoothMethod);
          }
          if (pts.length > 0) processed.push({ runId: s.run_id, points: pts });
        }

        if (effGroupAgg !== 'none' && processed.length >= 2) {
          const aggPts = computeAggregatedBandPoints(
            processed.map(p => p.points),
            effGroupAgg,
          );
          if (aggPts.length > 0) {
            bandSeries.push({
              label: `${prettyMetricTitle(mk)} (${effGroupAgg}, n=${processed.length})`,
              color: METRIC_SERIES_PALETTE[mIdx % METRIC_SERIES_PALETTE.length],
              points: aggPts,
            });
          }
        } else {
          for (const item of processed) {
            const color =
              effColorByMetric && keys.length > 1
                ? METRIC_SERIES_PALETTE[mIdx % METRIC_SERIES_PALETTE.length]
                : (runColorMap.get(item.runId) ?? runColor(`${item.runId}-${mIdx}`, mIdx));
            chartSeries.push({
              runId: `${item.runId}:${mk}`,
              label:
                keys.length > 1
                  ? `${runLabelMap.get(item.runId) ?? item.runId} · ${prettyMetricTitle(mk)}`
                  : (runLabelMap.get(item.runId) ?? item.runId),
              color,
              points: item.points,
              dimmed: hoverRunId !== null && hoverRunId !== item.runId,
              dashed: !effColorByMetric && keys.length > 1 && mIdx > 0,
            });
          }
        }
      });
    }

    const effXLabel =
      panel?.x_label
      || (panel?.x_metric ? prettyMetricTitle(panel.x_metric) : resolveXAxisLabel(spec, keys[0]));

    return {
      chartSeries,
      bandSeries,
      hasNaN,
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
      const scope = metricScope(spec);
      if (scope?.axes) {
        for (const rid of selectedRunList) {
          const defAxis = scope.axes[rid]?.[metricKey];
          if (defAxis) return defAxis === '_step' ? 'step' : defAxis;
        }
      }
      return 'step';
    }
    if (spec.axis === 'timestamp') return t('metrics.axis.timestamp');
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
    onSelectGroup(null);
    setSelectedRunIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else if (next.size < 200) next.add(id);
      return next;
    });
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
    setCollapsedSections(prev => {
      const next = new Set(prev);
      if (next.has(sec)) next.delete(sec);
      else next.add(sec);
      return next;
    });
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
    setCustomSectionNames(prev => {
      const filtered = prev.filter(s => s !== oldName && s !== newName);
      return [...filtered, newName];
    });
    setSectionOrder(prev => prev.map(s => (s === oldName ? newName : s)));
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
      // promote this view to a custom line panel in the target section and hide the original metric if replaced
      setCustomPanels(prev => [...prev, { ...result.panel, id: crypto.randomUUID(), custom: true, pinned: false, section: result.section }]);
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
    markLayoutDirty();
  }

  function handleDuplicateLoggedMetric(metricKey: string, sectionName: string) {
    if (customPanels.length + editedMetricPanels >= 500) return;
    const ap = autoPanels.get(metricKey);
    const baseTitle = ap?.title || prettyMetricTitle(metricKey);
    setCustomPanels(prev => [
      ...prev,
      {
        ...(ap ?? {}),
        id: crypto.randomUUID(),
        metric_keys: ap?.metric_keys?.length ? [...ap.metric_keys] : [metricKey],
        title: `${baseTitle} (copy)`,
        section: sectionName,
        custom: true,
        pinned: false,
      },
    ]);
    markLayoutDirty();
  }

  function handleDuplicateCustomLine(panel: LayoutPanel, sectionName: string) {
    if (customPanels.length + editedMetricPanels >= 500) return;
    const baseTitle = panel.title || panel.metric_keys.map(prettyMetricTitle).join(', ');
    setCustomPanels(prev => [
      ...prev,
      {
        ...panel,
        id: crypto.randomUUID(),
        title: `${baseTitle} (copy)`,
        section: sectionName,
        custom: true,
        pinned: false,
      },
    ]);
    markLayoutDirty();
  }

  function handleDuplicateVizPanel(vp: CustomVizPanel, sectionName: string) {
    if (vizPanels.length >= 100) return;
    setVizPanels(prev => [
      ...prev,
      {
        ...vp,
        id: `viz-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        title: `${vp.title} (copy)`,
        section: sectionName,
      },
    ]);
    markLayoutDirty();
  }

  function handleHideLoggedMetric(metricKey: string) {
    setHiddenMetrics(prev => (prev.includes(metricKey) ? prev : [...prev, metricKey]));
    markLayoutDirty();
  }

  function handleRestoreHiddenMetric(metricKey: string) {
    setHiddenMetrics(prev => prev.filter(k => k !== metricKey));
    markLayoutDirty();
  }

  function handleRestoreAllHiddenMetrics() {
    setHiddenMetrics([]);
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
          || p.chart_style !== undefined
          || p.ignore_outliers !== undefined
          || p.max_runs !== undefined
          || p.group_agg !== undefined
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
    hiddenMetrics,
    collapsedSections,
    allSectionNames,
    pinnedSections,
    smoothing,
    smoothMethod,
    ignoreOutliers,
    pointAggregation,
    maxRuns,
    useGrouping,
    groupAgg,
    showLegend,
    gridCols,
    xAxis,
    search,
  });
  latestLayoutStateRef.current = {
    layoutRecord,
    metricOrder,
    autoPanels,
    catalog,
    customPanels,
    vizPanels,
    customSectionNames,
    hiddenMetrics,
    collapsedSections,
    allSectionNames,
    pinnedSections,
    smoothing,
    smoothMethod,
    ignoreOutliers,
    pointAggregation,
    maxRuns,
    useGrouping,
    groupAgg,
    showLegend,
    gridCols,
    xAxis,
    search,
  };

  async function persistLayoutNow() {
    const snap = latestLayoutStateRef.current;
    if (!snap.layoutRecord || layoutSavingRef.current) return;
    if (editRevision.current <= savedEditRevision.current) return;
    if (snap.customPanels.length + editedMetricPanels > 500) return;

    const beforeSave = editRevision.current;
    layoutSavingRef.current = true;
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
        hidden_metrics: s.hiddenMetrics,
        collapsed_sections: [...s.collapsedSections],
        section_order: s.allSectionNames,
        pinned_sections: s.pinnedSections,
        global_smooth: s.smoothing,
        global_smooth_method: s.smoothMethod,
        ignore_outliers: s.ignoreOutliers,
        point_aggregation: s.pointAggregation,
        max_runs: s.maxRuns,
        use_grouping: s.useGrouping,
        group_agg: s.groupAgg,
        show_legend: s.showLegend,
        grid_cols: s.gridCols,
        x_axis: s.xAxis,
        filter_regex: notebookMetricSearch(s.search)?.source ?? '',
      };
    };

    const controller = new AbortController();
    layoutWrite.current = controller;
    try {
      let expected = layoutRevisionRef.current;
      let saved: LayoutRecord | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          saved = await api.saveLayout(
            projectId,
            'runs',
            { expected_revision: expected, payload: buildPayload() },
            controller.signal,
          );
          break;
        } catch (err) {
          if (controller.signal.aborted) return;
          if (err instanceof ApiError && err.status === 409 && attempt === 0) {
            const fresh = await api.getLayout(projectId, 'runs', controller.signal);
            expected = fresh.revision;
            layoutRevisionRef.current = fresh.revision;
            continue;
          }
          throw err;
        }
      }
      if (controller.signal.aborted || !saved) return;
      layoutRevisionRef.current = saved.revision;
      savedEditRevision.current = Math.max(savedEditRevision.current, beforeSave);
      setLayoutRecord(saved);
    } catch (err) {
      if (controller.signal.aborted) return;
      setLayoutError(err instanceof Error ? err.message : 'Failed to save layout');
    } finally {
      window.clearTimeout(indicatorTimer);
      layoutSavingRef.current = false;
      if (!controller.signal.aborted) {
        setShowSavingIndicator(false);
        if (editRevision.current > savedEditRevision.current) {
          setSaveSeq(v => v + 1);
        }
      }
    }
  }

  // Standard trailing-debounce auto-save: NEVER depends on layoutRecord object identity (no save loops!)
  useEffect(() => {
    if (!layoutLoaded || saveSeq === 0) return;
    if (editRevision.current <= savedEditRevision.current) return;
    const timer = window.setTimeout(() => {
      void persistLayoutNow();
    }, saveDelayRef.current);
    return () => window.clearTimeout(timer);
  }, [saveSeq, layoutLoaded]);

  // Flush pending dirty edits when switching away from the tab
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden' && editRevision.current > savedEditRevision.current) {
        void persistLayoutNow();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const expandedScope = expandedMetric ? metricScope(expandedMetric.spec) : undefined;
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
        selectedRunIds={selectedRunIds}
        runColorMap={runColorMap}
        viewMode={viewMode}
        onChangeViewMode={setViewMode}
        onSelectGroup={onSelectGroup}
        onToggleRun={toggleRun}
        onSetSelectedRunIds={setSelectedRunIds}
        onInspectRun={onInspectRun}
        onHoverRun={setHoverRunId}
        onOpenCompare={pair => {
          setCompareInitial(pair);
          setCompareOpen(true);
        }}
        onGroupsChanged={onGroupsChanged}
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
                  {/* Smoothing (Method + Slider + Numeric Box) */}
                  <div className="space-y-2">
                    <div className="font-medium text-[var(--ink-primary)]">{t('metrics.emaSmooth')}</div>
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
                        className="w-38 shrink-0"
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

                  {/* Point aggregation method */}
                  <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
                    <div className="font-medium text-[var(--ink-primary)]">{t('metrics.pointAggregation')}</div>
                    <div className="text-[11px] text-[var(--ink-muted)]">{t('metrics.pointAggregationDesc')}</div>
                    <div className="space-y-1 pt-0.5">
                      {(['random', 'full'] as const).map(mode => (
                        <label key={mode} className="flex items-center gap-2 cursor-pointer text-[var(--ink-secondary)]">
                          <input
                            type="radio"
                            name="workspace-point-aggregation"
                            checked={pointAggregation === mode}
                            onChange={() => { setPointAggregation(mode); markLayoutDirty(1000); }}
                            className="accent-[var(--accent)]"
                          />
                          <span>{t(`metrics.pointAggregation.${mode}`)}</span>
                        </label>
                      ))}
                    </div>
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

                  {/* Grouping / Aggregation in charts + Overrides reset */}
                  <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-3">
                    <div className="flex items-center justify-between gap-3">
                      <span className="font-medium text-[var(--ink-primary)]">{t('metrics.useGrouping')}</span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={useGrouping}
                        onClick={() => { setUseGrouping(v => !v); markLayoutDirty(1000); }}
                        className={cn(
                          'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors cursor-pointer',
                          useGrouping ? 'bg-[var(--accent)]' : 'bg-[var(--border-default)]',
                        )}
                      >
                        <span
                          className={cn(
                            'inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform',
                            useGrouping ? 'translate-x-4.5' : 'translate-x-0.5',
                          )}
                        />
                      </button>
                    </div>
                    {useGrouping && (
                      <div className="ml-1 flex items-center justify-between border-l-2 border-[var(--border-subtle)] pl-3">
                        <span className="text-[var(--ink-secondary)]">{t('metrics.aggregation')}</span>
                        <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-0.5">
                          {(['mean', 'min', 'max'] as const).map(agg => (
                            <button
                              key={agg}
                              type="button"
                              onClick={() => { setGroupAgg(agg); markLayoutDirty(1000); }}
                              className={cn(
                                'rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer',
                                groupAgg === agg
                                  ? 'bg-[var(--accent)] text-white shadow-xs'
                                  : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                              )}
                            >
                              {t(`metrics.agg.${agg}`)}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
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

                  {/* X Axis & Columns & Display toggles */}
                  <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[var(--ink-secondary)]">{t('metrics.xAxis')}</span>
                      <div className="flex gap-1">
                        {(['defined', 'step', 'record', 'timestamp'] as XAxis[]).map(axis => (
                          <button
                            key={axis}
                            type="button"
                            onClick={() => {
                              setXAxis(axis);
                              setAppliedRange(null);
                              setRangeDraft(['', '']);
                              markLayoutDirty(1000);
                            }}
                            className={cn(
                              'rounded-md px-2 py-0.5 font-mono-num text-[11px] transition-colors cursor-pointer',
                              xAxis === axis
                                ? 'bg-[var(--accent-soft)] font-medium text-[var(--accent)]'
                                : 'text-[var(--ink-muted)] hover:bg-[var(--bg-hover)]',
                            )}
                          >
                            {t(`metrics.axis.${axis}`)}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="flex items-center justify-between text-[var(--ink-secondary)]">
                      <span className="inline-flex items-center gap-1"><LayoutGrid className="h-3 w-3" />{t('metrics.columns')}</span>
                      <div className="flex gap-1">
                        {([1, 2, 3, 4] as const).map(n => (
                          <button
                            key={n}
                            type="button"
                            onClick={() => { setGridCols(n); markLayoutDirty(1000); }}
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

                    <label className="flex items-center justify-between cursor-pointer">
                      <span className="text-[var(--ink-secondary)]">{t('metrics.logY')}</span>
                      <input type="checkbox" checked={logY} onChange={e => setLogY(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" />
                    </label>
                    <label className="flex items-center justify-between cursor-pointer">
                      <span className="text-[var(--ink-secondary)]">{t('metrics.showLegend')}</span>
                      <input type="checkbox" checked={showLegend} onChange={e => { setShowLegend(e.target.checked); markLayoutDirty(1000); }} className="h-3.5 w-3.5 accent-[var(--accent)]" />
                    </label>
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
          <div className="flex-1 overflow-y-auto px-4 py-3">
            {layoutError && (
              <div role="alert" className="mb-3 flex flex-wrap items-center gap-2 text-xs text-[var(--status-err)]">
                <span>{layoutError}</span>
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
                        <>
                          <span>·</span>
                          <span>{t('metrics.hiddenPanelsCount', { n: hiddenMetrics.length })}</span>
                          <button
                            type="button"
                            onClick={handleRestoreAllHiddenMetrics}
                            className="font-medium text-[var(--accent)] hover:underline cursor-pointer"
                          >
                            {t('metrics.restoreAll')}
                          </button>
                        </>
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

                {/* Freely Reorderable, Pinnable, Cross-Section Drag-and-Drop Sections (curves + custom panels + summary tables together) */}
                {sections.map(([sectionName, metrics], sectionIdx) => {
                  const collapsed = collapsedSections.has(sectionName);
                  const isSectionPinned = pinnedSections.includes(sectionName);
                  const limit = sectionLimits[sectionName] ?? DEFAULT_SECTION_LIMIT;
                  const shown = metrics.slice(0, limit);
                  const remaining = metrics.length - shown.length;
                  const sectionTables = summaryTablesBySection.get(sectionName) ?? [];
                  const sectionCustomLines = sectionLinePanelsBySection.get(sectionName) ?? [];
                  const sectionViz = vizPanelsBySection.get(sectionName) ?? [];
                  const totalSectionItems =
                    metrics.length + sectionCustomLines.length + sectionViz.length + sectionTables.length;
                  const isCustomSec =
                    customSectionNames.includes(sectionName) || !naturalSectionNames.has(sectionName);
                  const isStandaloneTableSection =
                    metrics.length === 0
                    && sectionCustomLines.length === 0
                    && sectionViz.length === 0
                    && sectionTables.length === 1
                    && !customSectionNames.includes(sectionName);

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
                          dragOverSection === sectionName && 'ring-1 ring-[var(--accent)]/60 bg-[var(--accent-soft)]/30',
                        )}
                      >
                        <CollapsibleTableSection
                          api={api}
                          projectId={projectId}
                          runs={runs}
                          selectedRunIds={selectedRunList}
                          hoverRunId={hoverRunId}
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
                        dragOverSection === sectionName && 'ring-1 ring-[var(--accent)]/60 bg-[var(--accent-soft)]/30',
                      )}
                    >
                      <div
                        draggable
                        onDragStart={() => setDragItem({ kind: 'section', name: sectionName })}
                        onDragEnd={() => { setDragItem(null); setDragOverSection(null); }}
                        className={cn(
                          'group flex items-center justify-between gap-2',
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
                            <span className="font-mono-num text-xs opacity-70">{totalSectionItems}</span>
                          </button>
                          <GripVertical className="h-3.5 w-3.5 cursor-grab text-[var(--ink-muted)] opacity-0 transition-opacity group-hover:opacity-75" />
                          {isSectionPinned && (
                            <Pin className="h-3 w-3 text-[var(--accent)]" strokeWidth={1.8} />
                          )}
                        </div>

                        <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                          <button
                            type="button"
                            onClick={() => openAddPanelDialog(sectionName)}
                            title={t('metrics.addPanelInSection')}
                            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                          >
                            <Plus className="h-3.5 w-3.5" />
                          </button>
                          {isCustomSec && (
                            <button
                              type="button"
                              onClick={() => setRenameSectionState({ from: sectionName, draft: sectionName })}
                              title={t('metrics.renameSection')}
                              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                          )}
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
                              onClick={() => handleDeleteSection(sectionName)}
                              title={t('metrics.deleteSection')}
                              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-error)] cursor-pointer"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </div>

                      {!collapsed && (
                        <>
                          {shown.length === 0 && sectionCustomLines.length === 0 && sectionViz.length === 0 && sectionTables.length === 0 ? (
                            <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center text-xs text-[var(--ink-muted)]">
                              {t('idea.dropHere')}
                            </div>
                          ) : (shown.length > 0 || sectionCustomLines.length > 0 || sectionViz.length > 0) ? (
                            <div className={cn('grid gap-3', gridClass)}>
                              {sectionViz.map(vp => (
                                <div
                                  key={vp.id}
                                  draggable
                                  onDragStart={e => {
                                    e.stopPropagation();
                                    setDragItem({ kind: 'viz', id: vp.id, fromSection: sectionName });
                                  }}
                                  onDragOver={e => e.preventDefault()}
                                  onDrop={e => {
                                    e.stopPropagation();
                                    handleDropOnViz(vp.id, sectionName);
                                  }}
                                  onDragEnd={() => { setDragItem(null); setDragOverSection(null); }}
                                  className="group relative flex min-w-0 flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 transition-colors hover:border-[var(--border-default)]"
                                  style={{ boxShadow: 'var(--shadow-card)' }}
                                >
                                  <div className="mb-1.5 flex min-h-[24px] items-center justify-between gap-2">
                                    <div className="flex min-w-0 items-center gap-1">
                                      <GripVertical className="h-3.5 w-3.5 shrink-0 cursor-grab text-[var(--ink-muted)] opacity-0 transition-opacity group-hover:opacity-65" />
                                      <span className="truncate text-sm font-medium text-[var(--ink-primary)]" title={vp.title}>
                                        {vp.title}
                                      </span>
                                    </div>
                                  </div>
                                  {/* Uniform Hover Actions: Settings | Duplicate | Expand | Delete */}
                                  <div className="pointer-events-none absolute right-2.5 top-2.5 z-10 flex items-center gap-0.5 rounded-lg bg-[var(--bg-surface)]/95 px-1 py-0.5 opacity-0 shadow-xs backdrop-blur-xs transition-opacity duration-150 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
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
                                      onClick={() => handleDuplicateVizPanel(vp, sectionName)}
                                      className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                                      title={t('metrics.duplicatePanel')}
                                    >
                                      <Copy className="h-3.5 w-3.5" strokeWidth={1.6} />
                                    </button>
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
                                      onClick={() => {
                                        setVizPanels(prev => prev.filter(p => p.id !== vp.id));
                                        markLayoutDirty();
                                      }}
                                      className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-error)] cursor-pointer"
                                      title={t('common.delete')}
                                    >
                                      <Trash2 className="h-3.5 w-3.5" strokeWidth={1.6} />
                                    </button>
                                  </div>
                                  <div className="w-full min-w-0">
                                    {renderVizPanel(
                                      vp,
                                      vp.kind === 'parallel' || vp.kind === 'heatmap' || vp.kind === 'radar' ? 216 : 196,
                                    )}
                                  </div>
                                </div>
                              ))}

                              {sectionCustomLines.map(panel => {
                                const spec = panelQuery(panel, panel.metric_keys);
                                const view = buildLineChartView(panel, panel.metric_keys, spec, false);
                                const panelTitle = panel.title || panel.metric_keys.map(prettyMetricTitle).join(', ');
                                return (
                                  <div
                                    key={panel.id}
                                    draggable
                                    onDragStart={e => {
                                      e.stopPropagation();
                                      setDragItem({ kind: 'custom-line', id: panel.id, fromSection: sectionName });
                                    }}
                                    onDragOver={e => e.preventDefault()}
                                    onDrop={e => {
                                      e.stopPropagation();
                                      handleDropOnCustomLine(panel.id, sectionName);
                                    }}
                                    onDragEnd={() => { setDragItem(null); setDragOverSection(null); }}
                                    className="group relative flex min-w-0 flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 transition-colors hover:border-[var(--border-default)]"
                                    style={{ boxShadow: 'var(--shadow-card)' }}
                                  >
                                    <div className="mb-1.5 flex min-h-[24px] items-center justify-between gap-2">
                                      <div className="flex min-w-0 items-center gap-1">
                                        <GripVertical className="h-3.5 w-3.5 shrink-0 cursor-grab text-[var(--ink-muted)] opacity-0 transition-opacity group-hover:opacity-65" />
                                        <span className="truncate text-sm font-medium text-[var(--ink-primary)]" title={panelTitle}>
                                          {panelTitle}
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
                                        {view.logY && <Badge variant="neutral">log</Badge>}
                                      </div>
                                    </div>
                                    {/* Uniform Hover Actions: Settings | Duplicate | Expand | Delete */}
                                    <div className="pointer-events-none absolute right-2.5 top-2.5 z-10 flex items-center gap-0.5 rounded-lg bg-[var(--bg-surface)]/95 px-1 py-0.5 opacity-0 shadow-xs backdrop-blur-xs transition-opacity duration-150 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
                                      <button
                                        type="button"
                                        onClick={() => setPanelEditorMode({ kind: 'edit-custom-line', panel, section: sectionName })}
                                        className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                                        title={t('metrics.panelSettings')}
                                      >
                                        <Settings2 className="h-3.5 w-3.5" strokeWidth={1.6} />
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => handleDuplicateCustomLine(panel, sectionName)}
                                        className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                                        title={t('metrics.duplicatePanel')}
                                      >
                                        <Copy className="h-3.5 w-3.5" strokeWidth={1.6} />
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setExpandedMetric({ panel, keys: panel.metric_keys, spec, title: panelTitle })}
                                        className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                                        title={t('metrics.expandChart')}
                                      >
                                        <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.6} />
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setCustomPanels(prev => prev.filter(p => p.id !== panel.id));
                                          markLayoutDirty();
                                        }}
                                        className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-error)] cursor-pointer"
                                        title={t('common.delete')}
                                      >
                                        <Trash2 className="h-3.5 w-3.5" strokeWidth={1.6} />
                                      </button>
                                    </div>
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
                                      fontSize={view.fontSize}
                                      brushRange={panel.x_metric ? null : panelRange(spec.axis)}
                                      xLabel={view.xLabel}
                                      yLabel={view.yLabel}
                                    />
                                  </div>
                                );
                              })}

                              {shown.map(metric => {
                                const panel = autoPanels.get(metric.key);
                                const keys = panel?.metric_keys?.length ? panel.metric_keys : [metric.key];
                                const spec = panelQuery(panel, keys);
                                const view = buildLineChartView(panel, keys, spec, true);
                                const panelTitle = panel?.title || prettyMetricTitle(metric.key);

                                return (
                                  <div
                                    key={metric.key}
                                    draggable
                                    onDragStart={e => {
                                      e.stopPropagation();
                                      setDragItem({ kind: 'metric', key: metric.key, fromSection: sectionName });
                                    }}
                                    onDragOver={e => e.preventDefault()}
                                    onDrop={e => {
                                      e.stopPropagation();
                                      handleDropOnMetric(metric.key, sectionName);
                                    }}
                                    onDragEnd={() => { setDragItem(null); setDragOverSection(null); }}
                                    className="group relative flex min-w-0 flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 transition-colors hover:border-[var(--border-default)]"
                                    style={{ boxShadow: 'var(--shadow-card)' }}
                                  >
                                    <div className="mb-1.5 flex min-h-[24px] items-center justify-between gap-2">
                                      <div className="flex min-w-0 items-center gap-1">
                                        <GripVertical className="h-3.5 w-3.5 shrink-0 cursor-grab text-[var(--ink-muted)] opacity-0 transition-opacity group-hover:opacity-65" />
                                        <span
                                          className="truncate text-sm font-medium text-[var(--ink-primary)]"
                                          title={metric.key}
                                        >
                                          {panelTitle}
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
                                        {view.logY && <Badge variant="neutral">log</Badge>}
                                      </div>
                                    </div>

                                    {/* Uniform Hover Actions: Settings | Duplicate | Expand | Hide */}
                                    <div className="pointer-events-none absolute right-2.5 top-2.5 z-10 flex items-center gap-0.5 rounded-lg bg-[var(--bg-surface)]/95 px-1 py-0.5 opacity-0 shadow-xs backdrop-blur-xs transition-opacity duration-150 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setPanelEditorMode({
                                            kind: 'edit-logged',
                                            metricKey: metric.key,
                                            panel,
                                            section: sectionName,
                                          })
                                        }
                                        className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                                        title={t('metrics.panelSettings')}
                                      >
                                        <Settings2 className="h-3.5 w-3.5" strokeWidth={1.6} />
                                      </button>

                                      <button
                                        type="button"
                                        onClick={() => handleDuplicateLoggedMetric(metric.key, sectionName)}
                                        className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                                        title={t('metrics.duplicatePanel')}
                                      >
                                        <Copy className="h-3.5 w-3.5" strokeWidth={1.6} />
                                      </button>

                                      <button
                                        type="button"
                                        onClick={() => setExpandedMetric({ panel, keys, spec, title: panelTitle })}
                                        className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                                        title={t('metrics.expandChart')}
                                      >
                                        <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.6} />
                                      </button>

                                      <button
                                        type="button"
                                        onClick={() => handleHideLoggedMetric(metric.key)}
                                        className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-error)] cursor-pointer"
                                        title={t('metrics.hidePanel')}
                                      >
                                        <Trash2 className="h-3.5 w-3.5" strokeWidth={1.6} />
                                      </button>
                                    </div>

                                    {loadingMetrics && view.chartSeries.length === 0 && view.bandSeries.length === 0 ? (
                                      <div className="h-[208px] animate-pulse rounded-lg bg-[var(--bg-subtle)]" />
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
                                        fontSize={view.fontSize}
                                        brushRange={panel?.x_metric ? null : panelRange(spec.axis)}
                                        xLabel={view.xLabel}
                                        yLabel={view.yLabel}
                                        onPointClick={
                                          onOpenRolloutsAt && !panel?.x_metric && (spec.axis === 'step' || spec.axis === 'defined')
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

                          {remaining > 0 && (
                            <div className="mt-3 flex items-center justify-center gap-2">
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => setSectionLimits(prev => ({ ...prev, [sectionName]: limit + 12 }))}
                              >
                                {t('metrics.loadMore', { n: Math.min(12, remaining), rem: remaining })}
                              </Button>
                              {remaining <= 48 && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => setSectionLimits(prev => ({ ...prev, [sectionName]: metrics.length }))}
                                >
                                  {t('metrics.showAllSection')}
                                </Button>
                              )}
                            </div>
                          )}

                          {sectionTables.length > 0 && (
                            <div className={cn('space-y-3', (shown.length > 0 || sectionCustomLines.length > 0 || sectionViz.length > 0) && 'mt-3')}>
                              {sectionTables.map((entry, tIdx) => (
                                <CollapsibleTableSection
                                  key={entry.key}
                                  api={api}
                                  projectId={projectId}
                                  runs={runs}
                                  selectedRunIds={selectedRunList}
                                  hoverRunId={hoverRunId}
                                  entry={entry}
                                  displayTitle={prettyTableTitle(entry.key, sectionName)}
                                  revision={revision}
                                  expanded={expandedSummaryTables[entry.key] ?? true}
                                  onToggleExpanded={() =>
                                    setExpandedSummaryTables(prev => ({
                                      ...prev,
                                      [entry.key]: !(prev[entry.key] ?? true),
                                    }))
                                  }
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

      {/* Fullscreen Panel Expansion & Exact Server Statistics Dialog */}
      <Dialog open={expandedMetric !== null} onOpenChange={open => { if (!open) setExpandedMetric(null); }}>
        <DialogContent className="max-w-5xl">
          <DialogHeader>
            <div className="flex items-center justify-between gap-3">
              <DialogTitle className="truncate font-mono-num text-sm">{expandedMetric?.title}</DialogTitle>
              {expandedMetric && (
                <div className="flex items-center gap-2">
                  {clickedStepJump && onOpenRolloutsAt && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        const step = clickedStepJump.step;
                        setExpandedMetric(null);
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
                </div>
              )}
            </div>
            <DialogDescription className="font-mono-num">
              {expandedMetric?.panel?.x_metric || expandedMetric?.spec.axis} · {(expandedMetric?.panel?.smooth ?? smoothing).toFixed(2)} · {(expandedMetric?.panel?.log_y ?? logY) ? 'Log' : 'Linear'}
            </DialogDescription>
          </DialogHeader>
          {expandedMetric && (() => {
            const view = buildLineChartView(expandedMetric.panel, expandedMetric.keys, expandedMetric.spec, true);
            return (
              <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
                {metricError && <p role="alert" className="text-xs text-[var(--status-err)]">{metricError}</p>}
                {loadingMetrics && <p role="status" className="text-xs text-[var(--ink-muted)]">{t('common.loading')}</p>}
                <NotebookChart
                  series={view.chartSeries}
                  bandSeries={view.bandSeries}
                  height={360}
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
                  fontSize={view.fontSize}
                  enableZoom
                  brushRange={expandedMetric.panel?.x_metric ? null : panelRange(expandedMetric.spec.axis)}
                  xLabel={view.xLabel}
                  yLabel={view.yLabel}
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
                                  setExpandedMetric(null);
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
            );
          })()}
        </DialogContent>
      </Dialog>

      {/* Expanded Custom Analysis Viz Panel Dialog */}
      <Dialog open={expandedVizPanel !== null} onOpenChange={open => { if (!open) setExpandedVizPanel(null); }}>
        <DialogContent className="max-w-4xl">
          <DialogHeader>
            <DialogTitle className="truncate">{expandedVizPanel?.title}</DialogTitle>
            <DialogDescription className="font-mono-num">
              {selectedRunsObj.length} runs
            </DialogDescription>
          </DialogHeader>
          {expandedVizPanel && (
            <div className="p-6">
              {renderVizPanel(expandedVizPanel, 440)}
            </div>
          )}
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
        theme={theme}
        defaults={{
          xAxis,
          smoothing,
          smoothMethod,
          ignoreOutliers,
          pointAggregation,
          maxRuns,
          useGrouping,
          groupAgg,
          showLegend,
        }}
        onSaveLinePanel={handleSaveEditorLinePanel}
        onResetLoggedPanel={handleResetLoggedPanel}
        onSaveVizPanel={handleSaveEditorVizPanel}
      />
    </div>
  );
}
