import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowDown, ArrowUp, ArrowUpRight, BarChart3,
  ChevronDown, ChevronRight, FolderPlus, GalleryThumbnails,
  GripVertical, Layers, LayoutGrid, Maximize2,
  MoreHorizontal, Pin, Plus, Save, ScatterChart as ScatterIcon,
  Search, Settings2, Trash2, X,
} from 'lucide-react';
import type {
  Api, GroupAggregateResult, LayoutPanel, LayoutRecord, Metric,
  Run, RunGroup, TableCatalogEntry, TableRowRecord, XAxis,
} from '../../lib/api';
import { ApiError } from '../../lib/api';
import { notebookMetricSearch, notebookPanelsForSave, splitNotebookPanels } from '../../lib/notebookLayout';
import { orderMetricSections, reorderItems } from '../../lib/runExplorer';
import { isSummaryTableEntry } from '../../lib/tables';
import { formatCompactNumber, runColor, shortRunLabel } from '../../lib/colors';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import {
  extractRunColumns, hasNonFinitePoints, type CustomVizPanel,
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
import { BarPanelChart, ParallelCoordsChart, ScatterPanelChart } from '../../components/notebook/PanelCharts';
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
  onOpenResearch: (metricKey: string, runIds: string[], opts: { xAxis: XAxis; smooth: number; range: [number, number] | null }) => void;
}

const DEFAULT_SECTION_LIMIT = 6;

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

interface PanelLocalOverride {
  yMin?: number | null;
  yMax?: number | null;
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
  onOpenResearch,
}: RunsViewProps) {
  const { t } = useI18n();
  // Only Explorer + Charts (default) or Full-Width Table (no split-table mode!)
  const [viewMode, setViewMode] = useState<'explorer' | 'full-table'>('explorer');
  const [selectedRunIds, setSelectedRunIds] = useState<Set<string>>(() => new Set(runs.slice(0, 200).map(r => r.id)));
  const selectionInitialized = useRef(runs.length > 0);
  const previousGroup = useRef<string | null>(null);
  const [hoverRunId, setHoverRunId] = useState<string | null>(null);

  // Global chart controls (showLegend defaults to TRUE so curves are labeled cleanly below x-axis)
  const [search, setSearch] = useState('');
  const [smoothing, setSmoothing] = useState(0);
  const [xAxis, setXAxis] = useState<XAxis>('defined');
  const [logY, setLogY] = useState(false);
  const [ignoreOutliers, setIgnoreOutliers] = useState(false);
  const [showLegend, setShowLegend] = useState(true);
  const [gridCols, setGridCols] = useState<1 | 2 | 3 | 4>(3);
  const [rangeDraft, setRangeDraft] = useState<[string, string]>(['', '']);
  const [appliedRange, setAppliedRange] = useState<[number, number] | null>(null);

  // Free section & metric organization state (drag-and-drop + pin + custom sections)
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(new Set());
  const [sectionOrder, setSectionOrder] = useState<string[]>([]);
  const [pinnedSections, setPinnedSections] = useState<string[]>([]);
  const [customSectionNames, setCustomSectionNames] = useState<string[]>([]);
  const [newSectionOpen, setNewSectionOpen] = useState(false);
  const [newSectionDraft, setNewSectionDraft] = useState('');
  const [metricOrder, setMetricOrder] = useState<string[]>([]);
  const [dragItem, setDragItem] = useState<
    | { kind: 'section'; name: string }
    | { kind: 'metric'; key: string; fromSection: string }
    | { kind: 'table'; key: string; fromSection: string }
    | { kind: 'pinned'; id: string }
    | null
  >(null);

  const [sectionLimits, setSectionLimits] = useState<Record<string, number>>({});
  const [queryError, setQueryError] = useState<string | null>(null);

  // Per-panel overrides, fullscreen expand, and panel config dialog
  const [panelOverrides, setPanelOverrides] = useState<Record<string, PanelLocalOverride>>({});
  const [expandedMetric, setExpandedMetric] = useState<(PanelQuery & { title: string; logY: boolean }) | null>(null);
  const [configTarget, setConfigTarget] = useState<{
    kind: 'metric' | 'custom';
    id: string;
    metricKeys: string[];
    title: string;
    section: string;
    logY: boolean;
    yMin: string;
    yMax: string;
    axis: XAxis | '';
    smooth: string;
  } | null>(null);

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

  // Saved Layout (GET/PUT /layouts/runs)
  const [layoutRecord, setLayoutRecord] = useState<LayoutRecord | null>(null);
  const [autoPanels, setAutoPanels] = useState<Map<string, LayoutPanel>>(() => new Map());
  const [reloadLayout, setReloadLayout] = useState(0);
  const [layoutConflict, setLayoutConflict] = useState(false);
  const [layoutError, setLayoutError] = useState<string | null>(null);
  const editRevision = useRef(0);
  const layoutWrite = useRef<AbortController | null>(null);
  useEffect(() => () => layoutWrite.current?.abort(), []);
  const [customPanels, setCustomPanels] = useState<LayoutPanel[]>([]);
  const [vizPanels, setVizPanels] = useState<CustomVizPanel[]>([]);
  const [layoutDirty, setLayoutDirty] = useState(false);
  const [layoutSaving, setLayoutSaving] = useState(false);
  const [layoutNotice, setLayoutNotice] = useState<string | null>(null);

  // Add Panel Bank Dialog
  const [addPanelOpen, setAddPanelOpen] = useState(false);
  const [addPanelTab, setAddPanelTab] = useState<'line' | 'scatter' | 'bar' | 'parallel'>('line');
  const [newPanelTitle, setNewPanelTitle] = useState('');
  const [newPanelMetricFilter, setNewPanelMetricFilter] = useState('');
  const [newPanelMetrics, setNewPanelMetrics] = useState<Set<string>>(new Set());
  const [newXPath, setNewXPath] = useState('');
  const [newYPath, setNewYPath] = useState('');
  const [newLogX, setNewLogX] = useState(false);
  const [newLogY, setNewLogY] = useState(false);
  const [newParallelDims, setNewParallelDims] = useState<Set<string>>(new Set());
  const [newParallelColor, setNewParallelColor] = useState('');

  useEffect(() => {
    if (openAddPanelSignal && openAddPanelSignal > 0) setAddPanelOpen(true);
  }, [openAddPanelSignal]);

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
    api.getLayout(projectId, 'runs', ctrl.signal).then(record => {
      if (ctrl.signal.aborted) return;
      const { automatic, pinned } = splitNotebookPanels(record.payload.panels);
      setLayoutRecord(record);
      setAutoPanels(automatic);
      setMetricOrder([...automatic.keys()]);
      setCustomPanels(pinned);
      setSmoothing(record.payload.global_smooth ?? 0);
      setSearch(record.payload.filter_regex ?? '');
      setCollapsedSections(new Set(record.payload.collapsed_sections ?? []));
      setSectionOrder(record.payload.section_order ?? []);
      setPinnedSections(record.payload.pinned_sections ?? []);
      setPanelOverrides({});
      setLayoutDirty(false);
      setLayoutConflict(false);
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

  function markLayoutDirty() {
    editRevision.current++;
    setLayoutDirty(true);
    setLayoutNotice(null);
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

  const { configCols, summaryCols } = useMemo(() => extractRunColumns(runs), [runs]);
  const numericFields = useMemo(
    () => [...configCols, ...summaryCols].filter(c => c.numeric),
    [configCols, summaryCols],
  );
  const allFields = useMemo(() => [...configCols, ...summaryCols], [configCols, summaryCols]);

  const selectedRunList = useMemo(
    () => runs.filter(r => selectedRunIds.has(r.id)).map(r => r.id),
    [runs, selectedRunIds],
  );
  const selectedRunsObj = useMemo(
    () => runs.filter(r => selectedRunIds.has(r.id)),
    [runs, selectedRunIds],
  );

  // Metrics filtered by currently selected runs & search, sorted by drag-and-drop metricOrder
  const numericMetrics = useMemo(() => {
    const filter = notebookMetricSearch(search);
    const orderRank = new Map(metricOrder.map((key, idx) => [key, idx]));
    return catalog
      .filter(metric => {
        if (!metric.numeric) return false;
        if (selectedRunIds.size > 0 && metric.runs.length > 0 && !metric.runs.some(r => selectedRunIds.has(r))) {
          return false;
        }
        if (!filter) return true;
        const effectiveSec = autoPanels.get(metric.key)?.section || metric.section || 'Metrics';
        return filter.test(metric.key) || filter.test(effectiveSec);
      })
      .sort((a, b) => (orderRank.get(a.key) ?? Infinity) - (orderRank.get(b.key) ?? Infinity));
  }, [catalog, selectedRunIds, search, metricOrder, autoPanels]);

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

  // Sections ordered freely by pinnedSections + sectionOrder (curves + matching summary tables share sections)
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
    for (const sec of summaryTablesBySection.keys()) {
      if (!map.has(sec)) map.set(sec, []);
    }
    const orderedNames = orderMetricSections([...map.keys()], pinnedSections, sectionOrder);
    return orderedNames.map(name => [name, map.get(name) ?? []] as [string, Metric[]]);
  }, [numericMetrics, autoPanels, pinnedSections, sectionOrder, customSectionNames, summaryTablesBySection]);

  const allSectionNames = useMemo(() => sections.map(([n]) => n), [sections]);

  function panelQuery(panel: LayoutPanel | undefined, keys: string[]): PanelQuery {
    return { keys, axis: panel?.x_axis ?? xAxis, smooth: panel?.smooth ?? smoothing };
  }
  function panelRange(axis: XAxis) {
    return axis === xAxis ? appliedRange : null;
  }

  const chartPanels = customPanels.map(panel => panelQuery(panel, panel.metric_keys));
  for (const [section, metrics] of sections) {
    if (collapsedSections.has(section)) continue;
    for (const metric of metrics.slice(0, sectionLimits[section] ?? DEFAULT_SECTION_LIMIT)) {
      chartPanels.push(panelQuery(autoPanels.get(metric.key), [metric.key]));
    }
  }
  if (expandedMetric) chartPanels.push({ keys: expandedMetric.keys, axis: expandedMetric.axis, smooth: expandedMetric.smooth });
  const allMetricKeysNeeded = [...new Set(chartPanels.filter(panel => panel.axis === xAxis).flatMap(panel => panel.keys))];
  const aggregateKeys = JSON.stringify(allMetricKeysNeeded.slice(0, 30));
  const { scopes, loading: loadingMetrics, error: metricError, refresh: refreshMetrics } = useWorkspaceMetrics(
    api, projectId, selectedRunList, viewMode === 'full-table' ? [] : chartPanels, xAxis, appliedRange, revision,
  );
  function metricScope(panel: PanelQuery) {
    return scopes?.get(metricScopeKey(panel.axis, panel.smooth));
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
    } else if (dragItem.kind === 'table' && dragItem.fromSection !== targetSection) {
      moveTableToSection(dragItem.key, targetSection);
    }
    setDragItem(null);
  }

  function handleDropOnTable(targetKey: string, targetSection: string) {
    if (!dragItem) return;
    if (dragItem.kind === 'table' && dragItem.key !== targetKey) {
      moveTableToSection(dragItem.key, targetSection, targetKey);
    } else if (dragItem.kind === 'metric' && dragItem.fromSection !== targetSection) {
      moveMetricToSection(dragItem.key, targetSection);
    } else if (dragItem.kind === 'section' && dragItem.name !== targetSection) {
      const nextOrder = reorderItems(allSectionNames, dragItem.name, targetSection);
      setSectionOrder(nextOrder);
      markLayoutDirty();
    }
    setDragItem(null);
  }

  function handleDropOnMetric(targetKey: string, targetSection: string) {
    if (!dragItem) return;
    if (dragItem.kind === 'metric' && dragItem.key !== targetKey) {
      moveMetricToSection(dragItem.key, targetSection, targetKey);
    }
    setDragItem(null);
  }

  function handleDropOnPinned(targetId: string) {
    if (!dragItem || dragItem.kind !== 'pinned' || dragItem.id === targetId) return;
    setCustomPanels(prev => {
      const from = prev.find(p => p.id === dragItem.id);
      const to = prev.find(p => p.id === targetId);
      if (!from || !to) return prev;
      return reorderItems(prev, from, to);
    });
    markLayoutDirty();
    setDragItem(null);
  }

  function togglePinMetric(metricKey: string) {
    setCustomPanels(prev => {
      const exists = prev.find(p => p.metric_keys.length === 1 && p.metric_keys[0] === metricKey);
      if (exists) return prev.filter(p => p.id !== exists.id);
      const ap = autoPanels.get(metricKey);
      return [
        ...prev,
        {
          ...ap,
          id: crypto.randomUUID(),
          metric_keys: [metricKey],
          title: ap?.title || prettyMetricTitle(metricKey),
          pinned: true,
        },
      ];
    });
    markLayoutDirty();
  }

  function handleCreatePanel(event: React.FormEvent) {
    event.preventDefault();
    if (addPanelTab === 'line') {
      const keys = [...newPanelMetrics];
      if (!keys.length || keys.length > 50 || customPanels.length + editedMetricPanels >= 500) return;
      setCustomPanels(prev => [
        ...prev,
        {
          id: crypto.randomUUID(),
          metric_keys: keys,
          title: newPanelTitle.trim() || keys.map(prettyMetricTitle).join(' + '),
          pinned: true,
          ...(newLogY ? { log_y: true } : {}),
        },
      ]);
      markLayoutDirty();
    } else if (addPanelTab === 'scatter') {
      if (!newXPath || !newYPath) return;
      setVizPanels(prev => [
        {
          id: `viz-${Date.now().toString(36)}`,
          kind: 'scatter',
          title: newPanelTitle.trim() || `${newYPath.replace(/^(config|summary)\./, '')} vs ${newXPath.replace(/^(config|summary)\./, '')}`,
          xPath: newXPath,
          yPath: newYPath,
          logX: newLogX,
          logY: newLogY,
        },
        ...prev,
      ]);
    } else if (addPanelTab === 'bar') {
      if (!newYPath) return;
      setVizPanels(prev => [
        {
          id: `viz-${Date.now().toString(36)}`,
          kind: 'bar',
          title: newPanelTitle.trim() || newYPath.replace(/^(config|summary)\./, ''),
          yPath: newYPath,
        },
        ...prev,
      ]);
    } else if (addPanelTab === 'parallel') {
      const dims = [...newParallelDims];
      if (dims.length < 2) return;
      setVizPanels(prev => [
        {
          id: `viz-${Date.now().toString(36)}`,
          kind: 'parallel',
          title: newPanelTitle.trim() || 'Parallel Coordinates',
          dimensions: dims,
          colorPath: newParallelColor || dims[dims.length - 1],
        },
        ...prev,
      ]);
    }
    setAddPanelOpen(false);
    setNewPanelTitle('');
    setNewPanelMetrics(new Set());
    setNewPanelMetricFilter('');
    setNewParallelDims(new Set());
    setNewParallelColor('');
    setNewLogX(false);
    setNewLogY(false);
  }

  function handleSavePanelConfig(event: React.FormEvent) {
    event.preventDefault();
    if (!configTarget) return;
    const yMinNum = configTarget.yMin.trim() === '' ? null : Number(configTarget.yMin);
    const yMaxNum = configTarget.yMax.trim() === '' ? null : Number(configTarget.yMax);
    const smooth = configTarget.smooth.trim() === '' ? undefined : Number(configTarget.smooth);
    if (smooth !== undefined && (!Number.isFinite(smooth) || smooth < 0 || smooth >= 1)) return;
    const old = configTarget.kind === 'custom' ? customPanels.find(p => p.id === configTarget.id) : autoPanels.get(configTarget.id);
    const panel: LayoutPanel = {
      id: old?.id ?? crypto.randomUUID(),
      metric_keys: configTarget.metricKeys,
      title: configTarget.title.trim(),
      ...(configTarget.kind === 'metric' && configTarget.section.trim() ? { section: configTarget.section.trim() } : {}),
      pinned: configTarget.kind === 'custom' ? old?.pinned ?? true : false,
      log_y: configTarget.logY,
      ...(configTarget.axis ? { x_axis: configTarget.axis } : {}),
      ...(smooth !== undefined ? { smooth } : {}),
    };
    if (configTarget.kind === 'custom') setCustomPanels(prev => prev.map(p => p.id === panel.id ? panel : p));
    else setAutoPanels(prev => new Map(prev).set(configTarget.id, panel));
    markLayoutDirty();
    setPanelOverrides(prev => ({
      ...prev,
      [configTarget.id]: {
        yMin: yMinNum !== null && Number.isFinite(yMinNum) ? yMinNum : null,
        yMax: yMaxNum !== null && Number.isFinite(yMaxNum) ? yMaxNum : null,
      },
    }));
    setConfigTarget(null);
  }

  const editedMetricPanels = [...autoPanels.values()].filter(
    panel => panel.x_axis || panel.title || panel.section || panel.smooth !== undefined || panel.log_y !== undefined,
  ).length;

  async function handleSaveLayout() {
    if (!layoutRecord || layoutConflict || layoutSaving) return;
    const beforeSave = editRevision.current;
    const controller = new AbortController();
    layoutWrite.current = controller;
    setLayoutSaving(true);
    setLayoutNotice(null);
    setLayoutError(null);
    try {
      // Build ordered map honoring drag-and-drop metricOrder
      const orderedAuto = new Map<string, LayoutPanel>();
      for (const key of metricOrder) {
        const p = autoPanels.get(key);
        if (p) orderedAuto.set(key, p);
        else if (catalog.some(m => m.key === key)) {
          orderedAuto.set(key, { id: crypto.randomUUID(), metric_keys: [key] });
        }
      }
      for (const [k, v] of autoPanels.entries()) {
        if (!orderedAuto.has(k)) orderedAuto.set(k, v);
      }

      const panels = notebookPanelsForSave(layoutRecord, catalog, orderedAuto, customPanels, () => crypto.randomUUID());
      const saved = await api.saveLayout(projectId, 'runs', {
        expected_revision: layoutRecord.revision,
        payload: {
          panels,
          collapsed_sections: [...collapsedSections],
          section_order: allSectionNames,
          pinned_sections: pinnedSections,
          global_smooth: smoothing,
          filter_regex: notebookMetricSearch(search)?.source ?? '',
        },
      }, controller.signal);
      if (controller.signal.aborted) return;
      setLayoutRecord(saved);
      if (beforeSave === editRevision.current) {
        setAutoPanels(splitNotebookPanels(saved.payload.panels).automatic);
        setLayoutDirty(false);
      }
      setLayoutNotice(t('metrics.layoutSaved', { rev: saved.revision }));
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof ApiError && err.status === 409) setLayoutConflict(true);
      setLayoutError(err instanceof Error ? err.message : 'Failed to save layout');
    } finally {
      if (!controller.signal.aborted) setLayoutSaving(false);
    }
  }

  const expandedScope = expandedMetric ? metricScope(expandedMetric) : undefined;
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
                  markLayoutDirty();
                }}
                placeholder={t('metrics.searchPlaceholder')}
                className="w-full bg-transparent text-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
              />
              {search && (
                <button type="button" onClick={() => { setSearch(''); markLayoutDirty(); }} className="hover:text-[var(--ink-primary)] cursor-pointer">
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

              <Button size="sm" variant="ghost" onClick={() => setAddPanelOpen(true)}>
                <Plus className="h-3.5 w-3.5" />
                <span>{t('metrics.addPanel')}</span>
              </Button>

              {layoutDirty && (
                <Button size="sm" variant="secondary" disabled={layoutSaving || layoutConflict || !layoutRecord || customPanels.length + editedMetricPanels > 500} onClick={() => void handleSaveLayout()}>
                  <Save className="h-3.5 w-3.5" />
                  <span>{layoutSaving ? t('metrics.savingLayout') : t('metrics.saveLayout')}</span>
                </Button>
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
                <PopoverContent className="w-76 space-y-4 text-xs">
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[var(--ink-secondary)]">{t('metrics.emaSmooth')}</span>
                      <span className="font-mono-num text-[var(--ink-primary)]">{smoothing.toFixed(2)}</span>
                    </div>
                    <Slider
                      min={0}
                      max={0.95}
                      step={0.05}
                      value={[smoothing]}
                      onValueChange={([v]) => { setSmoothing(v ?? 0); markLayoutDirty(); }}
                    />
                  </div>

                  <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
                    <div className="text-[var(--ink-secondary)]">{t('metrics.xAxis')}</div>
                    <div className="grid grid-cols-2 gap-1">
                      {(['defined', 'step', 'record', 'timestamp'] as XAxis[]).map(axis => (
                        <button
                          key={axis}
                          type="button"
                          onClick={() => { setXAxis(axis); setAppliedRange(null); setRangeDraft(['', '']); }}
                          className={cn(
                            'rounded-md px-2 py-1 font-mono-num text-xs transition-colors cursor-pointer',
                            xAxis === axis
                              ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]'
                              : 'text-[var(--ink-muted)] hover:bg-[var(--bg-hover)]',
                          )}
                        >
                          {t(`metrics.axis.${axis}`)}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
                    <div className="flex items-center justify-between text-[var(--ink-secondary)]">
                      <span className="inline-flex items-center gap-1"><LayoutGrid className="h-3 w-3" />{t('metrics.columns')}</span>
                      <div className="flex gap-1">
                        {([1, 2, 3, 4] as const).map(n => (
                          <button
                            key={n}
                            type="button"
                            onClick={() => setGridCols(n)}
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
                  </div>

                  <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
                    <label className="flex items-center justify-between cursor-pointer">
                      <span className="text-[var(--ink-secondary)]">{t('metrics.logY')}</span>
                      <input type="checkbox" checked={logY} onChange={e => setLogY(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" />
                    </label>
                    <label className="flex items-center justify-between cursor-pointer">
                      <span className="text-[var(--ink-secondary)]">{t('metrics.ignoreOutliers')}</span>
                      <input type="checkbox" checked={ignoreOutliers} onChange={e => setIgnoreOutliers(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" />
                    </label>
                    <label className="flex items-center justify-between cursor-pointer">
                      <span className="text-[var(--ink-secondary)]">{t('metrics.showLegend')}</span>
                      <input type="checkbox" checked={showLegend} onChange={e => setShowLegend(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" />
                    </label>
                  </div>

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
                {(layoutConflict || !layoutRecord) && (
                  <Button size="sm" variant="outline" onClick={() => setReloadLayout(value => value + 1)}>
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
            {layoutNotice && (
              <div className="mb-4 flex items-center justify-between rounded-xl px-4 py-2 text-xs" style={{ background: 'var(--status-ok-soft)', color: 'var(--status-ok)' }}>
                <span>{layoutNotice}</span>
                <button type="button" onClick={() => setLayoutNotice(null)} className="cursor-pointer"><X className="h-3.5 w-3.5" /></button>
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
                {/* Custom Summary Viz Panels */}
                {vizPanels.length > 0 && (
                  <div>
                    <div className="mb-2 flex items-center gap-2 text-xs font-medium text-[var(--ink-muted)]">
                      <ScatterIcon className="h-3.5 w-3.5" />
                      <span>{t('metrics.analysisPanels')}</span>
                      <span className="font-mono-num">{vizPanels.length}</span>
                    </div>
                    <div className={cn('grid gap-3', gridClass)}>
                      {vizPanels.map(vp => (
                        <div
                          key={vp.id}
                          className={cn(
                            'flex flex-col rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-3',
                            vp.kind === 'parallel' && 'md:col-span-2',
                          )}
                          style={{ boxShadow: 'var(--shadow-card)' }}
                        >
                          <div className="mb-2 flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="truncate text-sm font-medium">{vp.title}</span>
                              <Badge variant="neutral">{vp.kind}</Badge>
                            </div>
                            <Button
                              size="icon-sm"
                              variant="ghost"
                              onClick={() => setVizPanels(prev => prev.filter(p => p.id !== vp.id))}
                              title={t('common.delete')}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                          {vp.kind === 'scatter' ? (
                            <ScatterPanelChart runs={selectedRunsObj} colorMap={runColorMap} xPath={vp.xPath} yPath={vp.yPath} logX={vp.logX} logY={vp.logY} height={210} theme={theme} onInspectRun={onInspectRun} />
                          ) : vp.kind === 'bar' ? (
                            <BarPanelChart runs={selectedRunsObj} colorMap={runColorMap} yPath={vp.yPath} height={210} theme={theme} onInspectRun={onInspectRun} />
                          ) : (
                            <ParallelCoordsChart runs={selectedRunsObj} dimensions={vp.dimensions} colorPath={vp.colorPath} height={230} theme={theme} />
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Pinned & Multi-Metric Panels (drag-and-drop reorderable!) */}
                {customPanels.length > 0 && (
                  <div>
                    <div className="mb-2 flex items-center gap-2 text-xs font-medium text-[var(--ink-muted)]">
                      <Pin className="h-3.5 w-3.5" />
                      <span>{t('metrics.pinnedSection')}</span>
                      <span className="font-mono-num">{customPanels.length}</span>
                    </div>
                    <div className={cn('grid gap-3', gridClass)}>
                      {customPanels.map(panel => {
                        const spec = panelQuery(panel, panel.metric_keys);
                        const scope = metricScope(spec);
                        const ov = panelOverrides[panel.id];
                        const effLogY = panel.log_y ?? logY;
                        const combinedSeries: NotebookSeries[] = [];
                        panel.metric_keys.forEach((mk, mIdx) => {
                          const list = (scope?.series.get(mk) ?? []).filter(s => s.points.length > 0);
                          list.forEach(s => {
                            combinedSeries.push({
                              runId: `${s.run_id}:${mk}`,
                              label: panel.metric_keys.length > 1
                                ? `${runLabelMap.get(s.run_id) ?? s.run_id} · ${prettyMetricTitle(mk)}`
                                : (runLabelMap.get(s.run_id) ?? s.run_id),
                              color: runColorMap.get(s.run_id) ?? runColor(`${s.run_id}-${mIdx}`, mIdx),
                              points: s.points,
                              dimmed: hoverRunId !== null && hoverRunId !== s.run_id,
                              dashed: panel.metric_keys.length > 1 && mIdx > 0,
                            });
                          });
                        });
                        const panelTitle = panel.title || panel.metric_keys.join(' + ');
                        return (
                          <div
                            key={panel.id}
                            draggable
                            onDragStart={() => setDragItem({ kind: 'pinned', id: panel.id })}
                            onDragOver={e => e.preventDefault()}
                            onDrop={e => { e.stopPropagation(); handleDropOnPinned(panel.id); }}
                            onDragEnd={() => setDragItem(null)}
                            className="group relative flex flex-col rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-3"
                            style={{ boxShadow: 'var(--shadow-card)' }}
                          >
                            <div className="mb-1.5 flex items-center justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <GripVertical className="h-3.5 w-3.5 shrink-0 cursor-grab text-[var(--ink-muted)] opacity-0 transition-opacity group-hover:opacity-70" />
                                <span className="truncate text-sm font-medium">{panelTitle}</span>
                              </div>
                              <div className="flex items-center gap-0.5">
                                <Button
                                  size="icon-sm"
                                  variant="ghost"
                                  onClick={() =>
                                    setConfigTarget({
                                      kind: 'custom',
                                      id: panel.id,
                                      metricKeys: panel.metric_keys,
                                      title: panelTitle,
                                      section: '',
                                      logY: effLogY,
                                      axis: panel.x_axis ?? '',
                                      smooth: panel.smooth === undefined ? '' : String(panel.smooth),
                                      yMin: ov?.yMin !== null && ov?.yMin !== undefined ? String(ov.yMin) : '',
                                      yMax: ov?.yMax !== null && ov?.yMax !== undefined ? String(ov.yMax) : '',
                                    })
                                  }
                                  title={t('metrics.panelSettings')}
                                >
                                  <Settings2 className="h-3.5 w-3.5" />
                                </Button>
                                <Button
                                  size="icon-sm"
                                  variant="ghost"
                                  onClick={() => setExpandedMetric({ ...spec, title: panelTitle, logY: effLogY })}
                                  title={t('metrics.expandChart')}
                                >
                                  <Maximize2 className="h-3.5 w-3.5" />
                                </Button>
                                <Button
                                  size="icon-sm"
                                  variant="ghost"
                                  onClick={() => {
                                    setCustomPanels(prev => prev.filter(p => p.id !== panel.id));
                                    markLayoutDirty();
                                  }}
                                  title={t('metrics.unpinMetric')}
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </Button>
                              </div>
                            </div>
                            {/* Independent chart: NO connectGroup, WITH xLabel & full legends below */}
                            <NotebookChart
                              series={combinedSeries}
                              height={186}
                              theme={theme}
                              logY={effLogY}
                              ignoreOutliers={ignoreOutliers}
                              yMin={ov?.yMin ?? null}
                              yMax={ov?.yMax ?? null}
                              showLegend={panel.metric_keys.length > 1 || showLegend}
                              brushRange={panelRange(spec.axis)}
                              xLabel={resolveXAxisLabel(spec, panel.metric_keys[0])}
                            />
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Section Controls */}
                {sections.length > 1 && (
                  <div className="flex items-center justify-between text-xs text-[var(--ink-muted)]">
                    <span>
                      {t('metrics.summaryCount', { m: numericMetrics.length, s: sections.length })}
                      {loadingMetrics ? ` · ${t('metrics.syncing')}` : ''}
                    </span>
                    <div className="flex items-center gap-2">
                      <button type="button" onClick={() => { setCollapsedSections(new Set()); markLayoutDirty(); }} className="hover:text-[var(--ink-primary)] cursor-pointer">
                        {t('metrics.expandAll')}
                      </button>
                      <span>·</span>
                      <button type="button" onClick={() => { setCollapsedSections(new Set(sections.map(([n]) => n))); markLayoutDirty(); }} className="hover:text-[var(--ink-primary)] cursor-pointer">
                        {t('metrics.collapseAll')}
                      </button>
                    </div>
                  </div>
                )}

                {/* Freely Reorderable, Pinnable, Cross-Section Drag-and-Drop Metric Sections (curves + summary tables together) */}
                {sections.map(([sectionName, metrics], sectionIdx) => {
                  const collapsed = collapsedSections.has(sectionName);
                  const isSectionPinned = pinnedSections.includes(sectionName);
                  const limit = sectionLimits[sectionName] ?? DEFAULT_SECTION_LIMIT;
                  const shown = metrics.slice(0, limit);
                  const remaining = metrics.length - shown.length;
                  const sectionTables = summaryTablesBySection.get(sectionName) ?? [];
                  const isStandaloneTableSection =
                    metrics.length === 0
                    && sectionTables.length === 1
                    && !customSectionNames.includes(sectionName);

                  if (isStandaloneTableSection) {
                    const onlyTable = sectionTables[0];
                    return (
                      <div
                        key={sectionName}
                        onDragOver={e => e.preventDefault()}
                        onDrop={() => handleDropOnSection(sectionName)}
                        className="rounded-xl transition-colors"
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
                          onHeaderDragEnd={() => setDragItem(null)}
                          onSectionDrop={() => handleDropOnTable(onlyTable.key, sectionName)}
                          headerPrefixExtra={
                            isSectionPinned ? <Pin className="h-3 w-3 text-[var(--accent)]" strokeWidth={1.8} /> : undefined
                          }
                          headerActionsExtra={
                            <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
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
                      onDragOver={e => e.preventDefault()}
                      onDrop={() => handleDropOnSection(sectionName)}
                      className="rounded-xl transition-colors"
                    >
                      <div
                        draggable
                        onDragStart={() => setDragItem({ kind: 'section', name: sectionName })}
                        onDragEnd={() => setDragItem(null)}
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
                            <span className="font-mono-num text-xs opacity-70">{metrics.length + sectionTables.length}</span>
                          </button>
                          <GripVertical className="h-3.5 w-3.5 cursor-grab text-[var(--ink-muted)] opacity-0 transition-opacity group-hover:opacity-75" />
                          {isSectionPinned && (
                            <Pin className="h-3 w-3 text-[var(--accent)]" strokeWidth={1.8} />
                          )}
                        </div>

                        <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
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
                      </div>

                      {!collapsed && (
                        <>
                          {shown.length === 0 && sectionTables.length === 0 ? (
                            <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center text-xs text-[var(--ink-muted)]">
                              {t('idea.dropHere')}
                            </div>
                          ) : shown.length > 0 ? (
                            <div className={cn('grid gap-3', gridClass)}>
                              {shown.map(metric => {
                                const panel = autoPanels.get(metric.key);
                                const spec = panelQuery(panel, [metric.key]);
                                const ov = panelOverrides[metric.key];
                                const effLogY = panel?.log_y ?? logY;
                                const rawSeries = (metricScope(spec)?.series.get(metric.key) ?? []).filter(s => s.points.length > 0);
                                const showAggregate = aggregateEnabled && spec.axis === xAxis && xAxis !== 'record' && !appliedRange
                                  && aggregateResult?.x_axis === xAxis && aggByMetric.has(metric.key);
                                const hasNaN = hasNonFinitePoints(rawSeries.map(s => s.points));
                                const chartSeries: NotebookSeries[] = showAggregate
                                  ? []
                                  : rawSeries.map(s => ({
                                      runId: s.run_id,
                                      label: runLabelMap.get(s.run_id) ?? s.run_id,
                                      color: runColorMap.get(s.run_id) ?? '#2563eb',
                                      points: s.points,
                                      dimmed: hoverRunId !== null && hoverRunId !== s.run_id,
                                    }));
                                const aggMetric = aggByMetric.get(metric.key);
                                const bandSeries: NotebookBandSeries[] = showAggregate && aggMetric
                                  ? [{
                                      label: `${activeGroup?.name ?? 'Group'} mean±std (n=${aggregateResult?.replicates.length ?? 0})`,
                                      color: '#2563eb',
                                      points: aggMetric.points
                                        .filter(p => p.mean !== null)
                                        .map(p => ({ x: p.x, mean: p.mean as number, std: p.std })),
                                    }]
                                  : [];
                                const isPinned = customPanels.some(p => p.metric_keys.length === 1 && p.metric_keys[0] === metric.key);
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
                                    onDragEnd={() => setDragItem(null)}
                                    className="group relative flex flex-col rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 transition-colors hover:border-[var(--border-default)]"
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
                                        {hasNaN && (
                                          <span
                                            className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 font-mono-num text-xs"
                                            style={{ background: 'var(--status-warn-soft)', color: 'var(--status-warn)' }}
                                          >
                                            <AlertTriangle className="h-3 w-3" />NaN
                                          </span>
                                        )}
                                        {effLogY && <Badge variant="neutral">log</Badge>}
                                      </div>
                                    </div>

                                    {/* Clean Hover Actions: Pin | Settings | Expand | Research (NO Info icon!) */}
                                    <div className="pointer-events-none absolute right-2.5 top-2.5 z-10 flex items-center gap-0.5 rounded-lg bg-[var(--bg-surface)]/95 px-1 py-0.5 opacity-0 shadow-xs backdrop-blur-xs transition-opacity duration-150 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
                                      <button
                                        type="button"
                                        onClick={() => togglePinMetric(metric.key)}
                                        className={cn(
                                          'inline-flex h-7 w-7 items-center justify-center rounded-md hover:bg-[var(--bg-hover)] cursor-pointer',
                                          isPinned ? 'text-[var(--accent)]' : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
                                        )}
                                        title={isPinned ? t('metrics.unpinMetric') : t('metrics.pinMetric')}
                                      >
                                        <Pin className="h-3.5 w-3.5" strokeWidth={1.6} />
                                      </button>

                                      <button
                                        type="button"
                                        onClick={() =>
                                          setConfigTarget({
                                            kind: 'metric',
                                            id: metric.key,
                                            metricKeys: [metric.key],
                                            title: panelTitle,
                                            section: sectionName,
                                            logY: effLogY,
                                            axis: panel?.x_axis ?? '',
                                            smooth: panel?.smooth === undefined ? '' : String(panel.smooth),
                                            yMin: ov?.yMin !== null && ov?.yMin !== undefined ? String(ov.yMin) : '',
                                            yMax: ov?.yMax !== null && ov?.yMax !== undefined ? String(ov.yMax) : '',
                                          })
                                        }
                                        className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                                        title={t('metrics.panelSettings')}
                                      >
                                        <Settings2 className="h-3.5 w-3.5" strokeWidth={1.6} />
                                      </button>

                                      <button
                                        type="button"
                                        onClick={() => setExpandedMetric({ ...spec, title: panelTitle, logY: effLogY })}
                                        className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                                        title={t('metrics.expandChart')}
                                      >
                                        <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.6} />
                                      </button>

                                      <button
                                        type="button"
                                        onClick={() =>
                                          onOpenResearch(metric.key, selectedRunList, {
                                            xAxis: spec.axis,
                                            smooth: spec.smooth,
                                            range: panelRange(spec.axis),
                                          })
                                        }
                                        className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors hover:bg-[var(--accent-soft)] cursor-pointer"
                                        style={{ color: 'var(--accent)' }}
                                      >
                                        <span>{t('metrics.research')}</span>
                                        <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.7} />
                                      </button>
                                    </div>

                                    {loadingMetrics && chartSeries.length === 0 && bandSeries.length === 0 ? (
                                      <div className="h-[208px] animate-pulse rounded-lg bg-[var(--bg-subtle)]" />
                                    ) : (
                                      /* Independent chart: ZERO connectGroup cross-hover bug, WITH xLabel + full legends below */
                                      <NotebookChart
                                        series={chartSeries}
                                        bandSeries={bandSeries}
                                        height={184}
                                        theme={theme}
                                        logY={effLogY}
                                        ignoreOutliers={ignoreOutliers}
                                        yMin={ov?.yMin ?? null}
                                        yMax={ov?.yMax ?? null}
                                        showLegend={showLegend}
                                        brushRange={panelRange(spec.axis)}
                                        xLabel={resolveXAxisLabel(spec, metric.key)}
                                        onPointClick={
                                          onOpenRolloutsAt && (spec.axis === 'step' || spec.axis === 'defined')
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
                            <div className={cn('space-y-3', shown.length > 0 && 'mt-3')}>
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
                                  onHeaderDragEnd={() => setDragItem(null)}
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
                  <Button
                    size="sm"
                    disabled={!selectedRunList.length || !expandedScope}
                    onClick={() => {
                      const mk = expandedMetric.keys[0];
                      setExpandedMetric(null);
                      onOpenResearch(mk, selectedRunList, { xAxis: expandedMetric.axis, smooth: expandedMetric.smooth, range: panelRange(expandedMetric.axis) });
                    }}
                  >
                    <span>{t('metrics.openResearchPage')}</span>
                    <ArrowUpRight className="h-3.5 w-3.5" />
                  </Button>
                </div>
              )}
            </div>
            <DialogDescription className="font-mono-num">
              {expandedMetric?.axis} · EMA: {expandedMetric?.smooth.toFixed(2)} · {expandedMetric?.logY ? 'Log' : 'Linear'}
            </DialogDescription>
          </DialogHeader>
          {expandedMetric && (
            <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
              {metricError && <p role="alert" className="text-xs text-[var(--status-err)]">{metricError}</p>}
              {loadingMetrics && <p role="status" className="text-xs text-[var(--ink-muted)]">{t('common.loading')}</p>}
              <NotebookChart
                series={expandedMetric.keys.flatMap((mk, mIdx) =>
                  (expandedScope?.series.get(mk) ?? [])
                    .filter(s => s.points.length > 0)
                    .map(s => ({
                    runId: `${s.run_id}:${mk}`,
                    label: expandedMetric.keys.length > 1
                      ? `${runLabelMap.get(s.run_id) ?? s.run_id} · ${prettyMetricTitle(mk)}`
                      : (runLabelMap.get(s.run_id) ?? s.run_id),
                    color: runColorMap.get(s.run_id) ?? runColor(s.run_id, mIdx),
                    points: s.points,
                    dashed: expandedMetric.keys.length > 1 && mIdx > 0,
                  })),
                )}
                height={360}
                theme={theme}
                logY={expandedMetric.logY}
                ignoreOutliers={ignoreOutliers}
                showLegend
                enableZoom
                brushRange={panelRange(expandedMetric.axis)}
                xLabel={resolveXAxisLabel(expandedMetric, expandedMetric.keys[0])}
                onPointClick={
                  onOpenRolloutsAt && (expandedMetric.axis === 'step' || expandedMetric.axis === 'defined')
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
                            {expandedMetric.axis === 'defined' ? expandedScope?.axes[s.run_id]?.[mk] || '_step' : expandedMetric.axis}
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
          )}
        </DialogContent>
      </Dialog>

      {/* Per-Panel Config Dialog (includes Move to Section!) */}
      <Dialog open={configTarget !== null} onOpenChange={open => { if (!open) setConfigTarget(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t('metrics.panelSettings')}</DialogTitle>
            <DialogDescription className="font-mono-num">{configTarget?.metricKeys.join(', ')}</DialogDescription>
          </DialogHeader>
          {configTarget && (
            <form onSubmit={handleSavePanelConfig} className="space-y-4 p-6 text-xs">
              <div className="space-y-1.5">
                <label htmlFor="workspace-panel-title" className="font-medium text-[var(--ink-secondary)]">{t('metrics.panelTitle')}</label>
                <Input
                  id="workspace-panel-title" maxLength={500} value={configTarget.title}
                  onChange={e => setConfigTarget({ ...configTarget, title: e.target.value })}
                />
              </div>
              {configTarget.kind === 'metric' && (
                <div className="space-y-1.5">
                  <label className="font-medium text-[var(--ink-secondary)]">{t('metrics.moveToSection')}</label>
                  <Input
                    value={configTarget.section}
                    list="workspace-sections-list"
                    onChange={e => setConfigTarget({ ...configTarget, section: e.target.value })}
                    className="font-mono-num text-xs"
                  />
                  <datalist id="workspace-sections-list">
                    {allSectionNames.map(sec => <option key={sec} value={sec} />)}
                  </datalist>
                </div>
              )}
              <div className="grid grid-cols-2 gap-3">
                <div className="grid gap-1.5">
                  <span className="font-medium text-[var(--ink-secondary)]">{t('metrics.xAxis')}</span>
                  <Select
                    value={configTarget.axis}
                    onValueChange={v => setConfigTarget({ ...configTarget, axis: v as XAxis | '' })}
                    options={[
                      { value: '', label: t('metrics.followWorkspace') },
                      { value: 'defined', label: t('metrics.axis.defined') },
                      { value: 'step', label: t('metrics.axis.step') },
                      { value: 'record', label: t('metrics.axis.record') },
                      { value: 'timestamp', label: t('metrics.axis.timestamp') },
                    ]}
                    className="w-full"
                  />
                </div>
                <label className="grid gap-1.5">EMA
                  <Input type="number" min="0" max="0.999999" step="any" placeholder={t('metrics.followWorkspace')}
                    value={configTarget.smooth} onChange={event => setConfigTarget({ ...configTarget, smooth: event.target.value })} />
                </label>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className="font-medium text-[var(--ink-secondary)]">{t('metrics.yMin')}</label>
                  <Input
                    value={configTarget.yMin}
                    onChange={e => setConfigTarget({ ...configTarget, yMin: e.target.value })}
                    placeholder={t('metrics.auto')}
                    className="font-mono-num"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="font-medium text-[var(--ink-secondary)]">{t('metrics.yMax')}</label>
                  <Input
                    value={configTarget.yMax}
                    onChange={e => setConfigTarget({ ...configTarget, yMax: e.target.value })}
                    placeholder={t('metrics.auto')}
                    className="font-mono-num"
                  />
                </div>
              </div>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={configTarget.logY}
                  onChange={e => setConfigTarget({ ...configTarget, logY: e.target.checked })}
                  className="accent-[var(--accent)]"
                />
                <span>{t('metrics.logY')}</span>
              </label>
              <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" onClick={() => setConfigTarget(null)}>{t('common.cancel')}</Button>
                <Button type="submit">{t('metrics.applySettings')}</Button>
              </div>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Add Panel Dialog */}
      <Dialog open={addPanelOpen} onOpenChange={setAddPanelOpen}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{t('metrics.addPanelTitle')}</DialogTitle>
            <DialogDescription>{t('metrics.addPanelDesc')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreatePanel} className="space-y-4 p-6 text-xs">
            <div className="grid grid-cols-4 gap-1.5 rounded-xl bg-[var(--bg-subtle)] p-1">
              {([
                ['line', t('metrics.tabLine')],
                ['scatter', t('metrics.tabScatter')],
                ['bar', t('metrics.tabBar')],
                ['parallel', t('metrics.tabParallel')],
              ] as const).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setAddPanelTab(id)}
                  className={cn(
                    'flex items-center justify-center gap-1 rounded-lg py-1.5 font-medium transition-colors cursor-pointer',
                    addPanelTab === id
                      ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-xs'
                      : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  {id === 'bar' && <BarChart3 className="h-3.5 w-3.5" />}
                  {id === 'scatter' && <ScatterIcon className="h-3.5 w-3.5" />}
                  <span>{label}</span>
                </button>
              ))}
            </div>

            <div className="space-y-1.5">
              <label className="font-medium text-[var(--ink-secondary)]">{t('metrics.panelTitle')}</label>
              <Input value={newPanelTitle} onChange={e => setNewPanelTitle(e.target.value)} placeholder="e.g. LR vs Eval Accuracy" />
            </div>

            {addPanelTab === 'line' && (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="font-medium text-[var(--ink-secondary)]">Metrics ({newPanelMetrics.size})</label>
                  <label className="flex items-center gap-1.5 cursor-pointer text-[var(--ink-muted)]">
                    <input type="checkbox" checked={newLogY} onChange={e => setNewLogY(e.target.checked)} />
                    <span>Log Y</span>
                  </label>
                </div>
                <Input
                  value={newPanelMetricFilter}
                  onChange={e => setNewPanelMetricFilter(e.target.value)}
                  placeholder={t('common.search')}
                  className="h-7 font-mono-num text-xs"
                />
                <div className="max-h-52 space-y-1 overflow-y-auto rounded-xl border border-[var(--border-subtle)] p-2">
                  {catalog
                    .filter(m => m.numeric && m.key.toLowerCase().includes(newPanelMetricFilter.toLowerCase()))
                    .slice(0, 120)
                    .map(m => (
                      <label key={m.key} className="flex items-center gap-2 rounded px-1.5 py-1 hover:bg-[var(--bg-hover)] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={newPanelMetrics.has(m.key)}
                          onChange={e => {
                            setNewPanelMetrics(prev => {
                              const next = new Set(prev);
                              if (e.target.checked) next.add(m.key);
                              else next.delete(m.key);
                              return next;
                            });
                          }}
                        />
                        <span className="truncate font-mono-num">{m.key}</span>
                      </label>
                    ))}
                </div>
              </div>
            )}

            {addPanelTab === 'scatter' && (
              <div className="space-y-3">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label className="font-medium text-[var(--ink-secondary)]">X field</label>
                    <Select
                      mono
                      value={newXPath}
                      onValueChange={setNewXPath}
                      placeholder="Select numeric field…"
                      options={[
                        { value: '', label: 'Select numeric field…' },
                        ...numericFields.map(f => ({ value: f.path, label: f.path })),
                      ]}
                      className="w-full"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="font-medium text-[var(--ink-secondary)]">Y field</label>
                    <Select
                      mono
                      value={newYPath}
                      onValueChange={setNewYPath}
                      placeholder="Select numeric field…"
                      options={[
                        { value: '', label: 'Select numeric field…' },
                        ...numericFields.map(f => ({ value: f.path, label: f.path })),
                      ]}
                      className="w-full"
                    />
                  </div>
                </div>
                <div className="flex items-center gap-4 text-[var(--ink-secondary)]">
                  <label className="flex items-center gap-1.5 cursor-pointer"><input type="checkbox" checked={newLogX} onChange={e => setNewLogX(e.target.checked)} />Log X</label>
                  <label className="flex items-center gap-1.5 cursor-pointer"><input type="checkbox" checked={newLogY} onChange={e => setNewLogY(e.target.checked)} />Log Y</label>
                </div>
              </div>
            )}

            {addPanelTab === 'bar' && (
              <div className="space-y-1">
                <label className="font-medium text-[var(--ink-secondary)]">Metric field</label>
                <Select
                  mono
                  value={newYPath}
                  onValueChange={setNewYPath}
                  placeholder="Select numeric field…"
                  options={[
                    { value: '', label: 'Select numeric field…' },
                    ...numericFields.map(f => ({ value: f.path, label: f.path })),
                  ]}
                  className="w-full"
                />
              </div>
            )}

            {addPanelTab === 'parallel' && (
              <div className="space-y-3">
                <div className="space-y-1">
                  <label className="font-medium text-[var(--ink-secondary)]">Dimensions ({newParallelDims.size})</label>
                  <div className="max-h-44 space-y-1 overflow-y-auto rounded-xl border border-[var(--border-subtle)] p-2">
                    {allFields.slice(0, 100).map(f => (
                      <label key={f.path} className="flex items-center justify-between gap-2 rounded px-1.5 py-1 hover:bg-[var(--bg-hover)] cursor-pointer">
                        <span className="flex min-w-0 items-center gap-2">
                          <input
                            type="checkbox"
                            checked={newParallelDims.has(f.path)}
                            onChange={e => {
                              setNewParallelDims(prev => {
                                const next = new Set(prev);
                                if (e.target.checked) next.add(f.path);
                                else next.delete(f.path);
                                return next;
                              });
                            }}
                          />
                          <span className="truncate font-mono-num">{f.path}</span>
                        </span>
                        {f.differs && <Badge variant="neutral">diff</Badge>}
                      </label>
                    ))}
                  </div>
                </div>
                <div className="space-y-1">
                  <label className="font-medium text-[var(--ink-secondary)]">Color dimension</label>
                  <Select
                    mono
                    value={newParallelColor}
                    onValueChange={setNewParallelColor}
                    options={[
                      { value: '', label: 'Last selected dimension' },
                      ...numericFields.map(f => ({ value: f.path, label: f.path })),
                    ]}
                    className="w-full"
                  />
                </div>
              </div>
            )}

            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setAddPanelOpen(false)}>{t('common.cancel')}</Button>
              <Button
                type="submit"
                disabled={
                  (addPanelTab === 'line' && newPanelMetrics.size === 0) ||
                  (addPanelTab === 'scatter' && (!newXPath || !newYPath)) ||
                  (addPanelTab === 'bar' && !newYPath) ||
                  (addPanelTab === 'parallel' && newParallelDims.size < 2)
                }
              >
                {t('common.add')}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
