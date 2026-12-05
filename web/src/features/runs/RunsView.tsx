import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowUpRight, BarChart3, ChevronDown, ChevronRight, Columns2, GitCompare,
  Info, Layers, LayoutGrid, List, Maximize2, MessageSquareText, MoreHorizontal, Pin, Plus, Save,
  ScatterChart as ScatterIcon, Search, Settings2, Table2, Trash2, X,
} from 'lucide-react';
import type {
  Api, GroupAggregateResult, LayoutPanel, LayoutRecord, Metric,
  Run, RunGroup, XAxis,
} from '../../lib/api';
import { ApiError } from '../../lib/api';
import { notebookMetricSearch, notebookPanelsForSave, splitNotebookPanels } from '../../lib/notebookLayout';
import { formatCompactNumber, runColor, shortRunLabel } from '../../lib/colors';
import { cn } from '../../lib/cn';
import {
  extractRunColumns, hasNonFinitePoints, type CustomVizPanel,
} from '../../lib/panelBank';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../../components/ui/hover-card';
import { Slider } from '../../components/ui/slider';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table';
import { NotebookChart, type NotebookBandSeries, type NotebookSeries } from '../../components/notebook/NotebookChart';
import { BarPanelChart, ParallelCoordsChart, ScatterPanelChart } from '../../components/notebook/PanelCharts';
import { RunStatusDot } from '../../components/notebook/StatusGlyph';
import { RunTable } from './RunTable';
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
  baselineRun?: string | null;
  onSelectGroup: (groupId: string | null) => void;
  onInspectRun: (runId: string) => void;
  onOpenRunPage?: (runId: string) => void;
  onOpenRunRollouts?: (runId: string) => void;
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
  baselineRun,
  onSelectGroup,
  onInspectRun,
  onOpenRunPage,
  onOpenRunRollouts,
  onGroupsChanged,
  openAddPanelSignal,
  openCompareSignal,
  onOpenResearch,
}: RunsViewProps) {
  const [sidebarMode, setSidebarMode] = useState<'list' | 'table' | 'full-table'>('list');
  const [selectedRunIds, setSelectedRunIds] = useState<Set<string>>(() => new Set(runs.slice(0, 6).map(r => r.id)));
  const selectionInitialized = useRef(runs.length > 0);
  const previousGroup = useRef<string | null>(null);
  const [hoverRunId, setHoverRunId] = useState<string | null>(null);
  const [runSearch, setRunSearch] = useState('');
  const [runStatusFilter, setRunStatusFilter] = useState<string>('all');

  // Global chart controls
  const [search, setSearch] = useState('');
  const [smoothing, setSmoothing] = useState(0);
  const [xAxis, setXAxis] = useState<XAxis>('defined');
  const [logY, setLogY] = useState(false);
  const [ignoreOutliers, setIgnoreOutliers] = useState(false);
  const [showLegend, setShowLegend] = useState(false);
  const [gridCols, setGridCols] = useState<1 | 2 | 3 | 4>(3);
  const [brushMode, setBrushMode] = useState(false);
  const [rangeDraft, setRangeDraft] = useState<[string, string]>(['', '']);
  const [appliedRange, setAppliedRange] = useState<[number, number] | null>(null);

  // Per-section collapse & pagination
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(new Set());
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
    logY: boolean;
    yMin: string;
    yMax: string;
    axis: XAxis | '';
    smooth: string;
  } | null>(null);

  // Run Compare dialog (PRD R8)
  const [compareOpen, setCompareOpen] = useState(false);
  const [compareInitial, setCompareInitial] = useState<[string, string] | null>(null);

  // Group Seed Aggregation (POST /groups/{g}/aggregate)
  const [aggregateEnabled, setAggregateEnabled] = useState(false);
  const [aggregateResult, setAggregateResult] = useState<GroupAggregateResult | null>(null);
  const [aggregateError, setAggregateError] = useState<string | null>(null);

  // Saved Layout (GET/PUT /layouts/runs, PRD R7) + W&B Custom Viz Panels (Scatter / Bar / Parallel Coords)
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

  useEffect(() => {
    if (openAddPanelSignal && openAddPanelSignal > 0) {
      setAddPanelOpen(true);
    }
  }, [openAddPanelSignal]);

  useEffect(() => {
    if (openCompareSignal && openCompareSignal > 0 && runs.length >= 2) {
      const ids = [...selectedRunIds];
      setCompareInitial([ids[0] ?? runs[0].id, ids[1] ?? runs[1].id]);
      setCompareOpen(true);
    }
  }, [openCompareSignal]);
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

  const activeGroup = useMemo(
    () => (activeGroupId ? groups.find(g => g.id === activeGroupId) ?? null : null),
    [activeGroupId, groups],
  );

  // A draft keeps the revision read at load time, including after WebSocket refreshes.
  useEffect(() => {
    const ctrl = new AbortController();
    setLayoutError(null);
    api.getLayout(projectId, 'runs', ctrl.signal).then(record => {
      if (ctrl.signal.aborted) return;
      const { automatic, pinned } = splitNotebookPanels(record.payload.panels);
      setLayoutRecord(record);
      setAutoPanels(automatic);
      setCustomPanels(pinned);
      setSmoothing(record.payload.global_smooth ?? 0);
      setSearch(record.payload.filter_regex ?? '');
      setCollapsedSections(new Set(record.payload.collapsed_sections));
      setPanelOverrides({});
      setLayoutDirty(false);
      setLayoutConflict(false);
    }).catch(error => {
      if (!ctrl.signal.aborted) setLayoutError(error instanceof Error ? error.message : '无法读取布局');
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
      if (chooseDefaults) return new Set(runs.slice(0, 6).map(run => run.id));
      const kept = [...ids].filter(id => valid.has(id));
      return kept.length === ids.size ? ids : new Set(kept);
    });
  }, [activeGroup, runs]);

  useEffect(() => {
    if (!activeGroupId) setAggregateEnabled(false);
  }, [activeGroupId]);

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

  // Filtered runs in left sidebar
  const sidebarRuns = useMemo(() => {
    const q = runSearch.trim().toLowerCase();
    return runs.filter(r => {
      if (runStatusFilter !== 'all' && r.status !== runStatusFilter) return false;
      if (q && !`${r.name} ${r.id} ${r.status} ${r.tags.join(' ')}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [runs, runSearch, runStatusFilter]);

  const selectedRunList = useMemo(
    () => runs.filter(r => selectedRunIds.has(r.id)).map(r => r.id),
    [runs, selectedRunIds],
  );
  const selectedRunsObj = useMemo(
    () => runs.filter(r => selectedRunIds.has(r.id)),
    [runs, selectedRunIds],
  );

  const numericMetrics = useMemo(() => {
    const filter = notebookMetricSearch(search);
    const order = new Map([...autoPanels.keys()].map((key, index) => [key, index]));
    return catalog.filter(metric => metric.numeric && (!filter || filter.test(metric.key) || filter.test(metric.section)))
      .sort((a, b) => (order.get(a.key) ?? Infinity) - (order.get(b.key) ?? Infinity));
  }, [catalog, search, autoPanels]);

  const sections = useMemo(() => {
    const map = new Map<string, Metric[]>();
    for (const metric of numericMetrics) {
      const sec = metric.section || 'Metrics';
      const arr = map.get(sec) ?? [];
      arr.push(metric);
      map.set(sec, arr);
    }
    const prio: Record<string, number> = { eval: 1, val: 2, train: 3, loss: 4, perf: 5, system: 6 };
    return [...map.entries()].sort(([a], [b]) => {
      const pa = prio[a] ?? 50;
      const pb = prio[b] ?? 50;
      return pa !== pb ? pa - pb : a.localeCompare(b);
    });
  }, [numericMetrics]);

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
    api, projectId, selectedRunList, sidebarMode === 'full-table' ? [] : chartPanels, xAxis, appliedRange, revision,
  );
  function metricScope(panel: PanelQuery) {
    return scopes?.get(metricScopeKey(panel.axis, panel.smooth));
  }

  // Fetch Group Seed Aggregation when enabled (POST /groups/{g}/aggregate)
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
        setAggregateError(err instanceof Error ? err.message : '种子聚合失败');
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
      setQueryError('请输入两个有限的横轴坐标，或同时清空。');
    }
  }

  function handleChartBrush(range: [number, number]) {
    setAppliedRange(range);
    setRangeDraft([String(range[0]), String(range[1])]);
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

  function togglePinMetric(metricKey: string) {
    setCustomPanels(prev => {
      const exists = prev.find(p => p.metric_keys.length === 1 && p.metric_keys[0] === metricKey);
      if (exists) return prev.filter(p => p.id !== exists.id);
      return [
        ...prev,
        { ...autoPanels.get(metricKey), id: crypto.randomUUID(), metric_keys: [metricKey], title: autoPanels.get(metricKey)?.title || prettyMetricTitle(metricKey), pinned: true },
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
          title: newPanelTitle.trim() || 'Parallel Coordinates (超参 → 指标)',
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

  const editedMetricPanels = [...autoPanels.values()].filter(panel => panel.x_axis || panel.title || panel.smooth !== undefined || panel.log_y !== undefined).length;

  async function handleSaveLayout() {
    if (!layoutRecord || layoutConflict || layoutSaving) return;
    const beforeSave = editRevision.current;
    const controller = new AbortController();
    layoutWrite.current = controller;
    setLayoutSaving(true);
    setLayoutNotice(null);
    setLayoutError(null);
    try {
      const panels = notebookPanelsForSave(layoutRecord, catalog, autoPanels, customPanels, () => crypto.randomUUID());
      const saved = await api.saveLayout(projectId, 'runs', {
        expected_revision: layoutRecord.revision,
        payload: {
          panels,
          collapsed_sections: [...collapsedSections],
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
      setLayoutNotice(`布局已保存 (rev ${saved.revision})`);
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof ApiError && err.status === 409) setLayoutConflict(true);
      setLayoutError(err instanceof Error ? err.message : '保存布局失败');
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
      : sidebarMode === 'table'
      ? 'grid-cols-1 lg:grid-cols-2'
      : 'grid-cols-1 md:grid-cols-2 xl:grid-cols-3';

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Left Sidebar OR Full-Width W&B Runs Table */}
      <aside
        className={cn(
          'flex shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] transition-all duration-150',
          sidebarMode === 'full-table' ? 'flex-1 border-r-0' : sidebarMode === 'table' ? 'w-[520px]' : 'w-[264px]',
        )}
      >
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3.5">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-[var(--ink-muted)]">Runs</span>
            <span className="font-mono-num text-xs text-[var(--ink-muted)]">
              {selectedRunList.length}/{runs.length}
            </span>
          </div>
          <div className="flex items-center gap-0.5">
            {runs.length >= 2 && (
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => {
                  setCompareInitial([selectedRunList[0] ?? runs[0].id, selectedRunList[1] ?? runs[1].id]);
                  setCompareOpen(true);
                }}
                title="对比两个 Run（配置/指标 Delta/代码 Diff）"
              >
                <GitCompare className="h-3.5 w-3.5" strokeWidth={1.6} />
              </Button>
            )}
            {activeGroupId && (
              <Button variant="ghost" size="sm" onClick={() => onSelectGroup(null)} className="h-6 px-1.5 text-xs">
                清除组 <X className="h-3 w-3" />
              </Button>
            )}
            <Button
              variant={sidebarMode === 'list' ? 'secondary' : 'ghost'}
              size="icon-sm"
              onClick={() => setSidebarMode('list')}
              title="精简列表 + 图表工作区"
              aria-label="列表模式"
            >
              <List className="h-3.5 w-3.5" strokeWidth={1.6} />
            </Button>
            <Button
              variant={sidebarMode === 'table' ? 'secondary' : 'ghost'}
              size="icon-sm"
              onClick={() => setSidebarMode('table')}
              title="分栏表格 + 图表工作区"
              aria-label="分栏表格模式"
            >
              <Columns2 className="h-3.5 w-3.5" strokeWidth={1.6} />
            </Button>
            <Button
              variant={sidebarMode === 'full-table' ? 'secondary' : 'ghost'}
              size="icon-sm"
              onClick={() => setSidebarMode('full-table')}
              title="全宽 W&B Runs 表格（完整列、多条件筛选、CSV 导出）"
              aria-label="全宽表格模式"
            >
              <Table2 className="h-3.5 w-3.5" strokeWidth={1.6} />
            </Button>
          </div>
        </div>

        {/* List mode quick search + status filter + select all/none */}
        {sidebarMode === 'list' && runs.length > 0 && (
          <div className="space-y-1.5 border-b border-[var(--border-subtle)] px-2.5 py-2 text-xs">
            <div className="flex items-center gap-1.5">
              <Input
                value={runSearch}
                onChange={e => setRunSearch(e.target.value)}
                placeholder="筛选 Run…"
                className="h-7 text-xs"
              />
              <select
                value={runStatusFilter}
                onChange={e => setRunStatusFilter(e.target.value)}
                aria-label="按状态筛选 Run"
                className="h-7 w-[72px] shrink-0 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 text-[11px] whitespace-nowrap text-[var(--ink-secondary)]"
              >
                <option value="all">全部</option>
                <option value="running">运行中</option>
                <option value="finished">已完成</option>
                <option value="failed">失败</option>
                <option value="stale">停滞</option>
              </select>
            </div>
            <div className="flex items-center justify-between text-[11px] text-[var(--ink-muted)]">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => { onSelectGroup(null); setSelectedRunIds(new Set(sidebarRuns.slice(0, 200).map(r => r.id))); }}
                  className="hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  {sidebarRuns.length > 200 ? '选择前 200 个' : `全选 (${sidebarRuns.length})`}
                </button>
                <button
                  type="button"
                  onClick={() => { onSelectGroup(null); setSelectedRunIds(new Set()); }}
                  className="hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  清空
                </button>
              </div>
              {selectedRunList.length >= 2 && (
                <button
                  type="button"
                  onClick={() => {
                    setCompareInitial([selectedRunList[0], selectedRunList[1]]);
                    setCompareOpen(true);
                  }}
                  className="text-[var(--accent)] hover:underline cursor-pointer"
                >
                  对比前 2 个
                </button>
              )}
              {baselineRun && runs.some(run => run.id === baselineRun) && selectedRunList.some(id => id !== baselineRun) && (
                <button type="button" className="text-[var(--accent)] hover:underline cursor-pointer" onClick={() => {
                  setCompareInitial([baselineRun, selectedRunList.find(id => id !== baselineRun)!]);
                  setCompareOpen(true);
                }}>与基线对比</button>
              )}
            </div>
          </div>
        )}

        <div className={sidebarMode === 'full-table' ? 'min-h-0 flex-1 overflow-hidden' : 'flex-1 overflow-y-auto py-2'}>
          {runs.length === 0 ? (
            <div className="px-4 py-8 text-xs text-[var(--ink-muted)]">该项目暂无实验记录</div>
          ) : sidebarMode !== 'list' ? (
            <RunTable
              api={api}
              projectId={projectId}
              runs={runs}
              revision={revision}
              activeGroupId={activeGroupId}
              groups={groups}
              colorMap={runColorMap}
              fullWidth={sidebarMode === 'full-table'}
              selectedIds={selectedRunIds}
              onToggleRun={toggleRun}
              onSetSelectedIds={ids => setSelectedRunIds(new Set([...ids].slice(0, 200)))}
              onInspectRun={onInspectRun}
              onHoverRun={setHoverRunId}
              onCompareSelected={(l, r) => {
                setCompareInitial([l, r]);
                setCompareOpen(true);
              }}
              onGroupsChanged={onGroupsChanged}
            />
          ) : (
            <div className="space-y-0.5 px-2">
              {sidebarRuns.map(run => {
                const checked = selectedRunIds.has(run.id);
                const color = runColorMap.get(run.id) ?? '#2563eb';
                return (
                  <div
                    key={run.id}
                    onMouseEnter={() => setHoverRunId(run.id)}
                    onMouseLeave={() => setHoverRunId(null)}
                    className="group flex items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    <button
                      type="button"
                      onClick={() => toggleRun(run.id)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
                    >
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full transition-opacity"
                        style={{ background: color, opacity: checked ? 1 : 0.2 }}
                      />
                      <div className="min-w-0 flex-1">
                        <div
                          className={cn(
                            'truncate text-[13px]',
                            checked ? 'text-[var(--ink-primary)]' : 'text-[var(--ink-muted)]',
                          )}
                          title={run.name || run.id}
                        >
                          {shortRunLabel(run.name, run.id)}
                        </div>
                        <div className="flex items-center gap-1.5 font-mono-num text-[11px] text-[var(--ink-muted)]">
                          <span>step {run.last_step ?? 0}</span>
                          <span>· {run.row_count}</span>
                        </div>
                      </div>
                    </button>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        onClick={() => {
                          onSelectGroup(null);
                          setSelectedRunIds(new Set([run.id]));
                        }}
                        className="rounded px-1 py-0.5 text-[10px] text-[var(--ink-muted)] opacity-0 transition-opacity hover:bg-[var(--bg-active)] hover:text-[var(--ink-primary)] group-hover:opacity-100 cursor-pointer"
                        title="仅看此 Run (Solo)"
                      >
                        Solo
                      </button>
                      <RunStatusDot status={run.status} />
                      {onOpenRunRollouts && (
                        <button
                          type="button"
                          onClick={() => onOpenRunRollouts(run.id)}
                          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] opacity-0 transition-opacity hover:bg-[var(--bg-active)] hover:text-[var(--ink-primary)] group-hover:opacity-100 cursor-pointer"
                          title="查看此 Run 的 Rollouts"
                          aria-label={`查看 ${run.name || run.id} 的 Rollouts`}
                        >
                          <MessageSquareText className="h-3.5 w-3.5" strokeWidth={1.6} />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onInspectRun(run.id)}
                        className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] opacity-0 transition-opacity hover:bg-[var(--bg-active)] hover:text-[var(--ink-primary)] group-hover:opacity-100 cursor-pointer"
                        title="检视 Run 详情（config + logs + track_data）"
                        aria-label={`查看 ${run.name || run.id} 详情`}
                      >
                        <Info className="h-3.5 w-3.5" strokeWidth={1.6} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Quiet Run Groups (list / split modes) */}
          {sidebarMode !== 'full-table' && groups.length > 0 && (
            <div className="mt-5 border-t border-[var(--border-subtle)] px-3.5 pt-4">
              <div className="mb-1.5 text-xs font-medium text-[var(--ink-muted)]">分组</div>
              <div className="-mx-1.5 space-y-0.5">
                {groups.map(group => (
                  <button
                    key={group.id}
                    type="button"
                    onClick={() => onSelectGroup(activeGroupId === group.id ? null : group.id)}
                    className={cn(
                      'flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors cursor-pointer',
                      activeGroupId === group.id
                        ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]'
                        : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                    )}
                  >
                    <span className="truncate">{group.name}</span>
                    <span className="font-mono-num text-xs text-[var(--ink-muted)]">{group.runs.length}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </aside>

      {/* Main Chart Panel Bank Canvas (hidden when full-table mode is active) */}
      {sidebarMode !== 'full-table' && (
        <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {/* Quiet Workspace Toolbar */}
          <div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5">
            <div className="flex max-w-sm flex-1 items-center gap-2 text-[var(--ink-muted)]">
              <Search className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
              <input
                type="text"
                value={search}
                onChange={e => {
                  setSearch(e.target.value);
                  markLayoutDirty();
                }}
                placeholder="正则筛选指标（如 reward|eval|loss）…"
                className="w-full bg-transparent text-[13.5px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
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
                  title={`按 ${activeGroup.replicate_key} 聚合多种子均值 ± 样本标准差`}
                >
                  <Layers className="h-3.5 w-3.5" />
                  <span>种子聚合</span>
                </Button>
              )}

              <Button
                size="sm"
                variant={brushMode ? 'secondary' : 'ghost'}
                onClick={() => setBrushMode(v => !v)}
                title={brushMode ? '当前：拖拽曲线刷选 X 区间' : '当前：滚轮缩放平移（点击切换为刷选 X 区间）'}
              >
                <span>{brushMode ? '刷选区间' : '缩放平移'}</span>
              </Button>

              <Button size="sm" variant="ghost" onClick={() => setAddPanelOpen(true)} title="新建 W&B 面板（多指标折线 / 散点 / 柱状 / 平行坐标）">
                <Plus className="h-3.5 w-3.5" />
                <span>添加面板</span>
              </Button>

              {layoutDirty && (
                <Button size="sm" variant="secondary" disabled={layoutSaving || layoutConflict || !layoutRecord || customPanels.length + editedMetricPanels > 500} onClick={() => void handleSaveLayout()}>
                  <Save className="h-3.5 w-3.5" />
                  <span>{layoutSaving ? '保存中…' : '保存布局'}</span>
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

              <Popover>
                <PopoverTrigger asChild>
                  <Button variant="outline" size="sm" title="Workspace Metrics 设置（平滑、横轴、对数、网格列数、布局）" aria-label="Workspace 设置">
                    <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.65} />
                    <span>Settings</span>
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-76 space-y-4 text-xs">
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[var(--ink-secondary)]">服务端 EMA 平滑</span>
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
                    <div className="text-[var(--ink-secondary)]">横轴</div>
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
                          {axis}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
                    <div className="flex items-center justify-between text-[var(--ink-secondary)]">
                      <span className="inline-flex items-center gap-1"><LayoutGrid className="h-3 w-3" />每行列数</span>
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
                      <span className="text-[var(--ink-secondary)]">对数纵轴 (Log Y)</span>
                      <input type="checkbox" checked={logY} onChange={e => setLogY(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" />
                    </label>
                    <label className="flex items-center justify-between cursor-pointer">
                      <span className="text-[var(--ink-secondary)]">忽略异常峰值 (Ignore Outliers)</span>
                      <input type="checkbox" checked={ignoreOutliers} onChange={e => setIgnoreOutliers(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" />
                    </label>
                    <label className="flex items-center justify-between cursor-pointer">
                      <span className="text-[var(--ink-secondary)]">面板图例</span>
                      <input type="checkbox" checked={showLegend} onChange={e => setShowLegend(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" />
                    </label>
                  </div>

                  <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
                    <div className="text-[var(--ink-secondary)]">横轴区间筛选</div>
                    <div className="flex items-center gap-1.5">
                      <Input
                        value={rangeDraft[0]}
                        onChange={e => setRangeDraft([e.target.value, rangeDraft[1]])}
                        placeholder="起"
                        className="h-7 font-mono-num text-xs"
                      />
                      <span className="text-[var(--ink-muted)]">–</span>
                      <Input
                        value={rangeDraft[1]}
                        onChange={e => setRangeDraft([rangeDraft[0], e.target.value])}
                        placeholder="止"
                        className="h-7 font-mono-num text-xs"
                      />
                      <Button size="sm" variant="secondary" onClick={applyRange}>应用</Button>
                    </div>
                  </div>
                </PopoverContent>
              </Popover>
            </div>
          </div>

          {/* Chart Panel Bank Canvas */}
          <div className="flex-1 overflow-y-auto px-6 py-5">
            {customPanels.length + editedMetricPanels > 500 && <p role="alert" className="text-xs text-[var(--status-err)]">布局最多保存 500 个面板，请移除部分自定义面板。</p>}
            {layoutError && (
              <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-[var(--status-err)]">
                <span>{layoutConflict ? '服务器布局已更新，当前草稿仍保留。' : layoutError}</span>
                {(layoutConflict || !layoutRecord) && <Button size="sm" variant="outline" onClick={() => setReloadLayout(value => value + 1)}>
                  {layoutConflict ? '放弃草稿并读取最新布局' : '重新读取布局'}
                </Button>}
              </div>
            )}
            {metricError && <div role="alert" className="flex items-center gap-2 text-xs text-[var(--status-err)]">{metricError}
              <Button size="sm" variant="outline" onClick={refreshMetrics}>重试读取指标</Button>
            </div>}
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
                种子聚合不可用：{aggregateError}
              </div>
            )}

            {selectedRunList.length === 0 ? (
              <div className="py-16 text-center text-sm text-[var(--ink-muted)]">
                请在左侧勾选至少一个 Run 查看指标曲线
              </div>
            ) : sections.length === 0 && customPanels.length === 0 && vizPanels.length === 0 ? (
              <div className="py-16 text-center text-sm text-[var(--ink-muted)]">
                {catalog.length === 0 ? '该项目尚未记录数值指标' : '没有匹配的指标面板'}
              </div>
            ) : (
              <div className="space-y-8">
                {/* W&B Custom Summary Panels (Scatter / Bar / Parallel Coordinates) */}
                {vizPanels.length > 0 && (
                  <div>
                    <div className="mb-3 flex items-center gap-2 text-xs font-medium text-[var(--ink-muted)]">
                      <ScatterIcon className="h-3.5 w-3.5" />
                      <span>分析面板（散点 / 柱状 / 平行坐标）</span>
                      <span className="font-mono-num">{vizPanels.length}</span>
                    </div>
                    <div className={cn('grid gap-5', gridClass)}>
                      {vizPanels.map(vp => (
                        <div
                          key={vp.id}
                          className={cn(
                            'flex flex-col rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-4',
                            vp.kind === 'parallel' && 'md:col-span-2',
                          )}
                          style={{ boxShadow: 'var(--shadow-card)' }}
                        >
                          <div className="mb-2 flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="truncate text-[13.5px] font-medium">{vp.title}</span>
                              <Badge variant="neutral">{vp.kind}</Badge>
                            </div>
                            <Button
                              size="icon-sm"
                              variant="ghost"
                              onClick={() => setVizPanels(prev => prev.filter(p => p.id !== vp.id))}
                              title="移除面板"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                          {vp.kind === 'scatter' ? (
                            <ScatterPanelChart
                              runs={selectedRunsObj}
                              colorMap={runColorMap}
                              xPath={vp.xPath}
                              yPath={vp.yPath}
                              logX={vp.logX}
                              logY={vp.logY}
                              height={210}
                              theme={theme}
                              onInspectRun={onInspectRun}
                            />
                          ) : vp.kind === 'bar' ? (
                            <BarPanelChart
                              runs={selectedRunsObj}
                              colorMap={runColorMap}
                              yPath={vp.yPath}
                              height={210}
                              theme={theme}
                              onInspectRun={onInspectRun}
                            />
                          ) : (
                            <ParallelCoordsChart
                              runs={selectedRunsObj}
                              dimensions={vp.dimensions}
                              colorPath={vp.colorPath}
                              height={230}
                              theme={theme}
                            />
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Pinned & Multi-Metric Custom Line Panels (PRD R7) */}
                {customPanels.length > 0 && (
                  <div>
                    <div className="mb-3 flex items-center gap-2 text-xs font-medium text-[var(--ink-muted)]">
                      <Pin className="h-3.5 w-3.5" />
                      <span>固定与多指标面板</span>
                      <span className="font-mono-num">{customPanels.length}</span>
                    </div>
                    <div className={cn('grid gap-5', gridClass)}>
                      {customPanels.map((panel, index) => {
                        const spec = panelQuery(panel, panel.metric_keys);
                        const scope = metricScope(spec);
                        const ov = panelOverrides[panel.id];
                        const effLogY = panel.log_y ?? logY;
                        const combinedSeries: NotebookSeries[] = [];
                        panel.metric_keys.forEach((mk, mIdx) => {
                          const list = scope?.series.get(mk) ?? [];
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
                            className="group relative flex flex-col rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-4"
                            style={{ boxShadow: 'var(--shadow-card)' }}
                          >
                            <div className="mb-1.5 flex items-center justify-between gap-2">
                              <span className="truncate text-[13.5px] font-medium">{panelTitle}</span>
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
                                      logY: effLogY,
                                      axis: panel.x_axis ?? '',
                                      smooth: panel.smooth === undefined ? '' : String(panel.smooth),
                                      yMin: ov?.yMin !== null && ov?.yMin !== undefined ? String(ov.yMin) : '',
                                      yMax: ov?.yMax !== null && ov?.yMax !== undefined ? String(ov.yMax) : '',
                                    })
                                  }
                                  title="面板设置"
                                >
                                  <Settings2 className="h-3.5 w-3.5" />
                                </Button>
                                <Button
                                  size="icon-sm"
                                  variant="ghost"
                                  onClick={() => setExpandedMetric({ ...spec, title: panelTitle, logY: effLogY })}
                                  title="全屏与精确统计"
                                >
                                  <Maximize2 className="h-3.5 w-3.5" />
                                </Button>
                                <Button size="icon-sm" variant="ghost" disabled={index === 0}
                                  aria-label="前移面板" title="前移面板" onClick={() => {
                                    setCustomPanels(previous => {
                                      const next = [...previous];
                                      [next[index - 1], next[index]] = [next[index], next[index - 1]];
                                      return next;
                                    });
                                    markLayoutDirty();
                                  }}>
                                  <ChevronRight className="h-3.5 w-3.5 rotate-180" />
                                </Button>
                                <Button
                                  size="icon-sm"
                                  variant="ghost"
                                  onClick={() => {
                                    setCustomPanels(prev => prev.filter(p => p.id !== panel.id));
                                    markLayoutDirty();
                                  }}
                                  title="移除面板"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </Button>
                              </div>
                            </div>
                            <NotebookChart
                              series={combinedSeries}
                              height={186}
                              theme={theme}
                              logY={effLogY}
                              ignoreOutliers={ignoreOutliers}
                              yMin={ov?.yMin ?? null}
                              yMax={ov?.yMax ?? null}
                              showLegend={panel.metric_keys.length > 1 || showLegend}
                              enableZoom={!brushMode}
                              onBrush={brushMode && spec.axis === xAxis ? handleChartBrush : undefined}
                              brushRange={panelRange(spec.axis)}
                              connectGroup={`runs-${projectId}-${spec.axis}`}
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
                    <span>共 {numericMetrics.length} 个数值指标 · {sections.length} 个分节{loadingMetrics ? ' · 同步中…' : ''}</span>
                    <div className="flex items-center gap-2">
                      <button type="button" onClick={() => { setCollapsedSections(new Set()); markLayoutDirty(); }} className="hover:text-[var(--ink-primary)] cursor-pointer">全部展开</button>
                      <span>·</span>
                      <button type="button" onClick={() => { setCollapsedSections(new Set(sections.map(([n]) => n))); markLayoutDirty(); }} className="hover:text-[var(--ink-primary)] cursor-pointer">全部折叠</button>
                    </div>
                  </div>
                )}

                {/* Auto-Grouped Collapsible Metric Sections */}
                {sections.map(([sectionName, metrics]) => {
                  const collapsed = collapsedSections.has(sectionName);
                  const limit = sectionLimits[sectionName] ?? DEFAULT_SECTION_LIMIT;
                  const shown = metrics.slice(0, limit);
                  const remaining = metrics.length - shown.length;

                  return (
                    <div key={sectionName}>
                      <button
                        type="button"
                        onClick={() => toggleSection(sectionName)}
                        className="mb-3.5 flex items-center gap-1.5 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-primary)] cursor-pointer"
                      >
                        {collapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                        <span>{sectionName}</span>
                        <span className="font-mono-num opacity-70">{metrics.length}</span>
                      </button>

                      {!collapsed && (
                        <>
                          <div className={cn('grid gap-5', gridClass)}>
                            {shown.map(metric => {
                              const panel = autoPanels.get(metric.key);
                              const spec = panelQuery(panel, [metric.key]);
                              const ov = panelOverrides[metric.key];
                              const effLogY = panel?.log_y ?? logY;
                              const rawSeries = metricScope(spec)?.series.get(metric.key) ?? [];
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
                                  className="group relative flex flex-col rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 transition-colors hover:border-[var(--border-default)]"
                                  style={{ boxShadow: 'var(--shadow-card)' }}
                                >
                                  <div className="mb-1.5 flex min-h-[24px] items-center justify-between gap-2">
                                    <span
                                      className="truncate text-[13.5px] font-medium text-[var(--ink-primary)]"
                                      title={metric.key}
                                    >
                                      {panelTitle}
                                    </span>
                                    <div className="flex shrink-0 items-center gap-1">
                                      {hasNaN && (
                                        <span
                                          className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 font-mono-num text-[10px]"
                                          style={{ background: 'var(--status-warn-soft)', color: 'var(--status-warn)' }}
                                          title="序列中包含 NaN / Infinity 观测点"
                                        >
                                          <AlertTriangle className="h-3 w-3" />NaN
                                        </span>
                                      )}
                                      {effLogY && <Badge variant="neutral">log</Badge>}
                                      {showAggregate && aggMetric && (
                                        <Badge variant="neutral">公共 x: {aggMetric.common_x_count}</Badge>
                                      )}
                                    </div>
                                  </div>

                                  {/* L2 Hover Actions */}
                                  <div className="pointer-events-none absolute right-3 top-3 z-10 group-focus-within:pointer-events-auto group-focus-within:opacity-100 flex items-center gap-0.5 rounded-lg bg-[var(--bg-surface)]/95 px-1 py-0.5 opacity-0 shadow-xs backdrop-blur-xs transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100">
                                    <button
                                      type="button"
                                      onClick={() => togglePinMetric(metric.key)}
                                      className={cn(
                                        'inline-flex h-7 w-7 items-center justify-center rounded-md hover:bg-[var(--bg-hover)] cursor-pointer',
                                        isPinned ? 'text-[var(--accent)]' : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
                                      )}
                                      title={isPinned ? '取消固定' : '固定到顶部'}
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
                                          logY: effLogY,
                                          axis: panel?.x_axis ?? '',
                                          smooth: panel?.smooth === undefined ? '' : String(panel.smooth),
                                          yMin: ov?.yMin !== null && ov?.yMin !== undefined ? String(ov.yMin) : '',
                                          yMax: ov?.yMax !== null && ov?.yMax !== undefined ? String(ov.yMax) : '',
                                        })
                                      }
                                      className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                                      title="面板设置（Y 轴范围 / Log Y / 标题）"
                                    >
                                      <Settings2 className="h-3.5 w-3.5" strokeWidth={1.6} />
                                    </button>

                                    <button
                                      type="button"
                                      onClick={() => setExpandedMetric({ ...spec, title: panelTitle, logY: effLogY })}
                                      className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                                      title="全屏展开与精确统计"
                                    >
                                      <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.6} />
                                    </button>

                                    <HoverCard openDelay={150}>
                                      <HoverCardTrigger asChild>
                                        <button
                                          type="button"
                                          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                                          aria-label="指标信息"
                                        >
                                          <Info className="h-3.5 w-3.5" strokeWidth={1.6} />
                                        </button>
                                      </HoverCardTrigger>
                                      <HoverCardContent>
                                        <div className="space-y-2">
                                          <div className="break-all font-mono-num text-xs font-medium text-[var(--ink-primary)]">
                                            {metric.key}
                                          </div>
                                          {rawSeries.length > 0 ? (
                                            <div className="space-y-1 border-t border-[var(--border-subtle)] pt-2 font-mono-num">
                                              {rawSeries.map(s => (
                                                <div key={s.run_id} className="flex items-center justify-between gap-2 text-xs">
                                                  <span className="truncate text-[var(--ink-secondary)]">
                                                    {runLabelMap.get(s.run_id) ?? s.run_id}
                                                  </span>
                                                  <span className="shrink-0">
                                                    mean {formatCompactNumber(s.statistics.mean, 4)} · {s.original_count} pts
                                                  </span>
                                                </div>
                                              ))}
                                            </div>
                                          ) : (
                                            <div className="text-xs text-[var(--ink-muted)]">无数据点</div>
                                          )}
                                        </div>
                                      </HoverCardContent>
                                    </HoverCard>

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
                                      <span>研究</span>
                                      <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.7} />
                                    </button>
                                  </div>

                                  {loadingMetrics && chartSeries.length === 0 && bandSeries.length === 0 ? (
                                    <div className="h-[172px] animate-pulse rounded-lg bg-[var(--bg-subtle)]" />
                                  ) : (
                                    <NotebookChart
                                      series={chartSeries}
                                      bandSeries={bandSeries}
                                      height={showLegend ? 198 : 174}
                                      theme={theme}
                                      logY={effLogY}
                                      ignoreOutliers={ignoreOutliers}
                                      yMin={ov?.yMin ?? null}
                                      yMax={ov?.yMax ?? null}
                                      showLegend={showLegend}
                                      enableZoom={!brushMode}
                                      onBrush={brushMode && spec.axis === xAxis ? handleChartBrush : undefined}
                                      brushRange={panelRange(spec.axis)}
                                      connectGroup={`runs-${projectId}-${spec.axis}`}
                                    />
                                  )}
                                </div>
                              );
                            })}
                          </div>

                          {remaining > 0 && (
                            <div className="mt-3 flex items-center justify-center gap-2">
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => setSectionLimits(prev => ({ ...prev, [sectionName]: limit + 12 }))}
                              >
                                在 {sectionName} 中加载更多（+{Math.min(12, remaining)} / 剩余 {remaining}）
                              </Button>
                              {remaining <= 48 && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => setSectionLimits(prev => ({ ...prev, [sectionName]: metrics.length }))}
                                >
                                  展开本节全部
                                </Button>
                              )}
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

      {/* Run Compare Dialog (PRD R8 + Delta Charts) */}
      {compareOpen && <RunCompareDialog
        api={api}
        projectId={projectId}
        open={compareOpen}
        onOpenChange={setCompareOpen}
        runs={runs}
        catalog={catalog}
        initialLeftId={compareInitial?.[0] ?? selectedRunList[0]}
        initialRightId={compareInitial?.[1] ?? selectedRunList[1]}
        theme={theme}
      />}

      {/* Fullscreen Panel Expansion & Exact Server Statistics Dialog */}
      <Dialog open={expandedMetric !== null} onOpenChange={open => { if (!open) setExpandedMetric(null); }}>
        <DialogContent className="max-w-5xl">
          <DialogHeader>
            <div className="flex items-center justify-between gap-3">
              <DialogTitle className="truncate font-mono-num text-sm">{expandedMetric?.title}</DialogTitle>
              {expandedMetric && (
                <Button
                  size="sm"
                  disabled={!selectedRunList.length || !expandedScope}
                  onClick={() => {
                    const mk = expandedMetric.keys[0];
                    setExpandedMetric(null);
                    onOpenResearch(mk, selectedRunList, { xAxis: expandedMetric.axis, smooth: expandedMetric.smooth, range: panelRange(expandedMetric.axis) });
                  }}
                >
                  <span>打开指标研究页</span>
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
            <DialogDescription className="font-mono-num">
              横轴: {expandedMetric?.axis} · EMA: {expandedMetric?.smooth.toFixed(2)} · 纵轴: {expandedMetric?.logY ? 'Log' : 'Linear'}
            </DialogDescription>
          </DialogHeader>
          {expandedMetric && (
            <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
              {metricError && <p role="alert" className="text-xs text-[var(--status-err)]">{metricError}</p>}
              {loadingMetrics && <p role="status" className="text-xs text-[var(--ink-muted)]">正在读取指标…</p>}
              <NotebookChart
                series={expandedMetric.keys.flatMap((mk, mIdx) =>
                  (expandedScope?.series.get(mk) ?? []).map(s => ({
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
                enableZoom={!brushMode}
                onBrush={brushMode && expandedMetric.axis === xAxis ? handleChartBrush : undefined}
                brushRange={panelRange(expandedMetric.axis)}
              />

              <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)]">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Run</TableHead>
                      <TableHead>解析横轴</TableHead>
                      <TableHead>返回 / 原始点数</TableHead>
                      <TableHead>采样</TableHead>
                      <TableHead>Min</TableHead>
                      <TableHead>Mean (全量精确)</TableHead>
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
                              className="inline-flex items-center gap-1.5 hover:underline cursor-pointer"
                            >
                              <span className="h-2 w-2 rounded-full" style={{ background: runColorMap.get(s.run_id) ?? '#2563eb' }} />
                              <span>{runLabelMap.get(s.run_id) ?? s.run_id}</span>
                            </button>
                          </TableCell>
                          <TableCell className="font-mono-num text-xs text-[var(--ink-secondary)]">
                            {expandedMetric.axis === 'defined' ? expandedScope?.axes[s.run_id]?.[mk] || '_step' : expandedMetric.axis}
                          </TableCell>
                          <TableCell className="font-mono-num text-xs">
                            {s.points.length} / {s.original_count}
                          </TableCell>
                          <TableCell className="font-mono-num text-xs">{s.algorithm}</TableCell>
                          <TableCell className="font-mono-num text-xs">{formatCompactNumber(s.statistics.min, 5)}</TableCell>
                          <TableCell className="font-mono-num text-xs font-medium" title={String(s.statistics.mean ?? '')}>
                            {formatCompactNumber(s.statistics.mean, 6)}
                          </TableCell>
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

      {/* Per-Panel Config Dialog (Title, Log Y, Custom Y Min/Max) */}
      <Dialog open={configTarget !== null} onOpenChange={open => { if (!open) setConfigTarget(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>面板设置</DialogTitle>
            <DialogDescription className="font-mono-num">{configTarget?.metricKeys.join(', ')}</DialogDescription>
          </DialogHeader>
          {configTarget && (
            <form onSubmit={handleSavePanelConfig} className="space-y-4 p-6 text-xs">
              <div className="space-y-1.5">
                <label htmlFor="workspace-panel-title" className="font-medium text-[var(--ink-secondary)]">面板标题</label>
                <Input
                  id="workspace-panel-title" maxLength={500} value={configTarget.title}
                  onChange={e => setConfigTarget({ ...configTarget, title: e.target.value })}
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <label className="grid gap-1.5">横轴
                  <select className="h-9 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2"
                    value={configTarget.axis} onChange={event => setConfigTarget({ ...configTarget, axis: event.target.value as XAxis | '' })}>
                    <option value="">跟随工作区</option>
                    <option value="defined">声明轴</option>
                    <option value="step">存储 step</option>
                    <option value="record">记录 ID</option>
                    <option value="timestamp">时间</option>
                  </select>
                </label>
                <label className="grid gap-1.5">EMA
                  <Input type="number" min="0" max="0.999999" step="any" placeholder="跟随工作区"
                    value={configTarget.smooth} onChange={event => setConfigTarget({ ...configTarget, smooth: event.target.value })} />
                </label>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className="font-medium text-[var(--ink-secondary)]">Y 轴最小值（可选）</label>
                  <Input
                    value={configTarget.yMin}
                    onChange={e => setConfigTarget({ ...configTarget, yMin: e.target.value })}
                    placeholder="自动"
                    className="font-mono-num"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="font-medium text-[var(--ink-secondary)]">Y 轴最大值（可选）</label>
                  <Input
                    value={configTarget.yMax}
                    onChange={e => setConfigTarget({ ...configTarget, yMax: e.target.value })}
                    placeholder="自动"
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
                <span>对数纵轴 (Log Y)</span>
              </label>
              <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" onClick={() => setConfigTarget(null)}>取消</Button>
                <Button type="submit">应用设置</Button>
              </div>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* W&B Panel Bank Add Panel Dialog (Line / Scatter / Bar / Parallel Coordinates) */}
      <Dialog open={addPanelOpen} onOpenChange={setAddPanelOpen}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>添加分析面板</DialogTitle>
            <DialogDescription>支持多指标叠加折线图、超参-指标散点图、汇总柱状图与平行坐标图。</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreatePanel} className="space-y-4 p-6 text-xs">
            <div className="grid grid-cols-4 gap-1.5 rounded-xl bg-[var(--bg-subtle)] p-1">
              {([
                ['line', '多指标折线'],
                ['scatter', '散点图'],
                ['bar', '柱状对比'],
                ['parallel', '平行坐标'],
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
              <label className="font-medium text-[var(--ink-secondary)]">面板标题（留空自动生成）</label>
              <Input value={newPanelTitle} onChange={e => setNewPanelTitle(e.target.value)} placeholder="例如：LR vs Eval Accuracy" />
            </div>

            {addPanelTab === 'line' && (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="font-medium text-[var(--ink-secondary)]">选择叠加指标（已选 {newPanelMetrics.size}）</label>
                  <label className="flex items-center gap-1.5 cursor-pointer text-[var(--ink-muted)]">
                    <input type="checkbox" checked={newLogY} onChange={e => setNewLogY(e.target.checked)} />
                    <span>Log Y</span>
                  </label>
                </div>
                <Input
                  value={newPanelMetricFilter}
                  onChange={e => setNewPanelMetricFilter(e.target.value)}
                  placeholder="搜索数值指标…"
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
                    <label className="font-medium text-[var(--ink-secondary)]">X 轴字段（Config / Summary）</label>
                    <select value={newXPath} onChange={e => setNewXPath(e.target.value)} required className="h-8 w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 font-mono-num text-xs">
                      <option value="">选择数值字段…</option>
                      {numericFields.map(f => <option key={f.path} value={f.path}>{f.path}</option>)}
                    </select>
                  </div>
                  <div className="space-y-1">
                    <label className="font-medium text-[var(--ink-secondary)]">Y 轴字段（Summary / Config）</label>
                    <select value={newYPath} onChange={e => setNewYPath(e.target.value)} required className="h-8 w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 font-mono-num text-xs">
                      <option value="">选择数值字段…</option>
                      {numericFields.map(f => <option key={f.path} value={f.path}>{f.path}</option>)}
                    </select>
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
                <label className="font-medium text-[var(--ink-secondary)]">对比指标（Summary / Config）</label>
                <select value={newYPath} onChange={e => setNewYPath(e.target.value)} required className="h-8 w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 font-mono-num text-xs">
                  <option value="">选择数值字段…</option>
                  {numericFields.map(f => <option key={f.path} value={f.path}>{f.path}</option>)}
                </select>
              </div>
            )}

            {addPanelTab === 'parallel' && (
              <div className="space-y-3">
                <div className="space-y-1">
                  <label className="font-medium text-[var(--ink-secondary)]">选择平行坐标维度（至少 2 项，已选 {newParallelDims.size}）</label>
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
                  <label className="font-medium text-[var(--ink-secondary)]">颜色映射目标指标</label>
                  <select value={newParallelColor} onChange={e => setNewParallelColor(e.target.value)} className="h-8 w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 font-mono-num text-xs">
                    <option value="">使用最后一个维度</option>
                    {numericFields.map(f => <option key={f.path} value={f.path}>{f.path}</option>)}
                  </select>
                </div>
              </div>
            )}

            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setAddPanelOpen(false)}>取消</Button>
              <Button
                type="submit"
                disabled={
                  (addPanelTab === 'line' && newPanelMetrics.size === 0) ||
                  (addPanelTab === 'scatter' && (!newXPath || !newYPath)) ||
                  (addPanelTab === 'bar' && !newYPath) ||
                  (addPanelTab === 'parallel' && newParallelDims.size < 2)
                }
              >
                添加面板
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
