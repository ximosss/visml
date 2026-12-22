import { buildTraceFields } from '../../lib/traceFields';
import { serializeFilterRules } from '../../lib/rolloutFields';
import { useRolloutPage } from '../../lib/useRolloutPage';
import { useProjectResource } from '../../lib/useResourceStore';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown, ArrowUp, ArrowUpDown, Columns3, Filter, GalleryThumbnails, GitCompare,
  Layers, MessageSquareText, MoreHorizontal, RotateCcw, Search, X,
} from 'lucide-react';
import type {
  Api, EpisodeDetail, EpisodeSummary, Metric, Run, RunGroup,
  StructuredFilterRule, TableCatalogEntry, TableRowRecord,
} from '../../lib/api';
import { reorderItems } from '../../lib/runExplorer';
import {
  buildSampleFieldLabels,
  formatTableFieldDisplay,
  isQueryableTableColumn,
  MAX_TABLE_FIELD_LENGTH,
  sampleCellField,
} from '../../lib/tables';
import { formatCompactNumber, runColor, shortRunLabel } from '../../lib/colors';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import {
  ResizableTableHead,
  TriStateCheckbox,
  TableColGroup,
  TablePagination,
  TableSpacerCell,
  TableSpacerHead,
  useResizableColumns,
  type ColumnSpec,
} from '../../components/ui/table';
import {
  resolveCheckboxColumnWidth,
  resolveTraceStatusColumnSpec,
} from '../../lib/tableLayout';
import {
  CollapsibleTableSection,
  type TableRowsSnapshotPayload,
} from '../../components/notebook/DataTablePanel';
import {
  ActiveFilterChips,
  UniversalFilterPanel,
  UniversalFilterPopover,
  UniversalSortPanel,
  UniversalSortPopover,
  type FieldOption,
} from '../../components/notebook/FilterSortControls';
import { SampleRowsCompareDialog, TraceRowsCompareDialog } from '../../components/notebook/RowCompareDialog';
import { TraceInspector } from '../../components/notebook/TraceViewer';
import { RunExplorerSidebar } from '../runs/RunExplorerSidebar';
import { RunCompareDialog } from '../runs/RunCompareDialog';

interface RolloutsViewProps {
  api: Api;
  projectId: string;
  runs: Run[];
  groups: RunGroup[];
  catalog: Metric[];
  revision: number | string;
  episodesRevision?: number | string;
  samplesRevision?: number | string;
  theme: 'light' | 'dark';
  activeGroupId: string | null;
  workingSetIds?: Set<string> | null;
  onChangeWorkingSetIds?: (next: Set<string> | null) => void;
  selectedRunIds: Set<string>;
  onSetSelectedRunIds: (ids: Set<string>) => void;
  onToggleRun: (runId: string) => void;
  runColorMap: Map<string, string>;
  groupColorMap: Map<string, string>;
  customRunColors: Record<string, string>;
  onChangeRunColor: (runId: string, color: string | null) => void;
  pinnedRunIds: Set<string>;
  onTogglePinRun: (runId: string) => void;
  runGroupBy: string;
  onChangeRunGroupBy: (field: string) => void;
  sidebarWidth: number;
  onChangeSidebarWidth: (width: number) => void;
  initialRunId?: string | null;
  initialStep?: number | null;
  initialEpisodeId?: string | null;
  initialRolloutTab?: 'traces' | 'samples' | null;
  onSelectGroup: (groupId: string | null) => void;
  onGroupsChanged?: () => void;
  onInspectRun: (runId: string) => void;
}

const PAGE_SIZE = 40;
const MAX_COMPARE_TRACES = 6;
const MAX_COMPARE_SAMPLES = 12;
const MAX_CACHED_EPISODE_DETAILS = 40;

function putDetailCacheLru(
  prev: Record<string, EpisodeDetail>,
  ep: EpisodeDetail,
  keepIds: ReadonlySet<string>,
): Record<string, EpisodeDetail> {
  const next: Record<string, EpisodeDetail> = {};
  const entries = Object.entries(prev).filter(([id]) => id !== ep.id);
  const keepCount = entries.length + 1;
  let dropBudget = Math.max(0, keepCount - MAX_CACHED_EPISODE_DETAILS);
  for (const [id, detail] of entries) {
    if (dropBudget > 0 && !keepIds.has(id)) {
      dropBudget -= 1;
      continue;
    }
    next[id] = detail;
  }
  next[ep.id] = ep;
  return next;
}

export function RolloutsView({
  api,
  projectId,
  runs,
  groups,
  catalog,
  revision,
  episodesRevision = 0,
  samplesRevision = 0,
  theme,
  activeGroupId,
  workingSetIds = null,
  onChangeWorkingSetIds,
  selectedRunIds,
  onSetSelectedRunIds,
  onToggleRun,
  runColorMap,
  groupColorMap,
  customRunColors,
  onChangeRunColor,
  pinnedRunIds,
  onTogglePinRun,
  runGroupBy,
  onChangeRunGroupBy,
  sidebarWidth,
  onChangeSidebarWidth,
  initialRunId = null,
  initialStep = null,
  initialEpisodeId = null,
  initialRolloutTab = null,
  onSelectGroup,
  onGroupsChanged,
  onInspectRun,
}: RolloutsViewProps) {
  const { locale, rootFontPx, t } = useI18n();
  const zh = locale === 'zh-CN';
  const zhRef = useRef(zh);
  zhRef.current = zh;

  const statusLabel = useCallback((status: string) => {
    if (status === 'unknown') return zh ? '未记录' : 'Unknown';
    if (status === 'normal') return zh ? '正常' : 'Normal';
    if (status === 'error') return zh ? '错误' : 'Error';
    if (status === 'timeout') return zh ? '超时' : 'Timeout';
    if (status === 'truncated') return zh ? '截断' : 'Truncated';
    return status;
  }, [zh]);

  // Shared Metrics-style Run Explorer state
  const [viewMode, setViewMode] = useState<'explorer' | 'full-table'>('explorer');
  const [sidebarMatchedRunIds, setSidebarMatchedRunIds] = useState<string[] | null>(null);
  useEffect(() => {
    setSidebarMatchedRunIds(null);
  }, [projectId]);
  const [rolloutTab, setRolloutTab] = useState<'traces' | 'samples'>(() => initialRolloutTab ?? 'traces');
  const userChoseTab = useRef(Boolean(initialRolloutTab));
  const [hoverRunId, setHoverRunId] = useState<string | null>(null);
  const [compareRunsOpen, setCompareRunsOpen] = useState(false);
  const [compareRunsInitial, setCompareRunsInitial] = useState<[string, string] | null>(null);

  // Unified Toolbar State (shared Search, independent per-table sort overrides in Samples)
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  useEffect(() => {
    const trimmed = search.trim();
    if (!trimmed) {
      setDebouncedSearch('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedSearch(trimmed), 150);
    return () => window.clearTimeout(timer);
  }, [search]);
  const [traceFilters, setTraceFilters] = useState<StructuredFilterRule[]>(() =>
    initialStep !== null && initialStep !== undefined
      ? [{ id: 'init-step', field: 'step', op: 'eq', value: String(initialStep) }]
      : [],
  );
  const [sampleFilters, setSampleFilters] = useState<StructuredFilterRule[]>(() =>
    initialStep !== null && initialStep !== undefined
      ? [{ id: 'init-step', field: 'step', op: 'eq', value: String(initialStep) }]
      : [],
  );
  const [traceSortBy, setTraceSortBy] = useState<string>('step');
  const [traceDescending, setTraceDescending] = useState(true);
  const [sampleGlobalSortBy, setSampleGlobalSortBy] = useState<string>('step');
  const [sampleGlobalDescending, setSampleGlobalDescending] = useState(true);
  const [perTableSorts, setPerTableSorts] = useState<Record<string, { field: string; descending: boolean }>>({});
  const [offset, setOffset] = useState(0);

  // Traces Table column visibility
  const [hiddenTraceCols, setHiddenTraceCols] = useState<Set<string>>(() => new Set(['split']));
  const [defaultSystemExpanded, setDefaultSystemExpanded] = useState(false);

  // Traces Data state
  const [knownTraceDynamic, setKnownTraceDynamic] = useState<{
    rc: string[];
    sc: string[];
    statuses: string[];
  }>({ rc: [], sc: [], statuses: [] });
  const [baselineEmptyTracesProject, setBaselineEmptyTracesProject] = useState<string | null>(null);
  const autoTabResolvedProjectRef = useRef<string | null>(initialRolloutTab || initialEpisodeId ? projectId : null);
  const pendingStepAutoSwitchRef = useRef<number | null>(
    initialStep !== null && initialStep !== undefined && !initialRolloutTab && !initialEpisodeId ? initialStep : null,
  );
  const traceTbodyRef = useRef<HTMLTableSectionElement | null>(null);
  const lastTraceTbodyHeightRef = useRef<number>(0);
  const [traceLimitNotice, setTraceLimitNotice] = useState(false);

  // Direct Modal Trace Viewer (clicking a trace row opens full dialog directly)
  const [openTraceId, setOpenTraceId] = useState<string | null>(initialEpisodeId);
  const [detailCache, setDetailCache] = useState<Record<string, EpisodeDetail>>({});
  const [detailLoadingId, setDetailLoadingId] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailRetrySeq, setDetailRetrySeq] = useState(0);
  useEffect(() => {
    setDetailCache({});
    setDetailError(null);
    setPickedTraceMap({});
    setPickedSampleRows({});
    setTableRowSnapshots({});
    setCompareSampleState(null);
    setTraceCompareOpen(false);
    setKnownTraceDynamic({ rc: [], sc: [], statuses: [] });
    setBaselineEmptyTracesProject(null);
    lastTraceTbodyHeightRef.current = 0;
    if (autoTabResolvedProjectRef.current !== projectId) {
      autoTabResolvedProjectRef.current = userChoseTab.current || initialRolloutTab || initialEpisodeId ? projectId : null;
    }
  }, [projectId, initialRolloutTab, initialEpisodeId]);

  // Samples collapsible sections, ordering & row snapshots
  const [expandedTables, setExpandedTables] = useState<Record<string, boolean>>({});
  const [tableOrder, setTableOrder] = useState<string[]>([]);
  const [dragTableKey, setDragTableKey] = useState<string | null>(null);
  const [tableRowSnapshots, setTableRowSnapshots] = useState<Record<string, TableRowsSnapshotPayload>>({});

  // Row-centric Compare State (Manual Pick + From Filter)
  const [compareMenuOpen, setCompareMenuOpen] = useState(false);
  const [overflowMenuOpen, setOverflowMenuOpen] = useState(false);
  const [overflowSection, setOverflowSection] = useState<'filter' | 'sort' | 'compare' | 'columns' | null>(null);
  const [pickedTraceMap, setPickedTraceMap] = useState<Record<string, EpisodeSummary>>({});
  const [compareTraceIds, setCompareTraceIds] = useState<string[]>([]);
  const [traceCompareOpen, setTraceCompareOpen] = useState(false);

  const [pickedSampleRows, setPickedSampleRows] = useState<Record<string, TableRowRecord>>({});
  const [compareSampleState, setCompareSampleState] = useState<{ title: string; rows: TableRowRecord[] } | null>(null);

  // Sync external initial navigation intents
  useEffect(() => {
    if (initialRunId) {
      onSetSelectedRunIds(new Set([initialRunId]));
      setOffset(0);
    }
  }, [initialRunId, onSetSelectedRunIds]);

  useEffect(() => {
    if (initialRolloutTab) {
      userChoseTab.current = true;
      setRolloutTab(initialRolloutTab);
    }
  }, [initialRolloutTab]);

  useEffect(() => {
    if (initialStep !== null && initialStep !== undefined) {
      const rule: StructuredFilterRule = {
        id: `jump-step-${initialStep}`,
        field: 'step',
        op: 'eq',
        value: String(initialStep),
      };
      setTraceFilters(prev => [rule, ...prev.filter(r => r.field !== 'step')]);
      setSampleFilters(prev => [rule, ...prev.filter(r => r.field !== 'step')]);
      setOffset(0);
      if (!initialRolloutTab && !initialEpisodeId) {
        pendingStepAutoSwitchRef.current = initialStep;
        setRolloutTab('traces');
      }
    }
  }, [initialStep, initialRolloutTab, initialEpisodeId]);

  useEffect(() => {
    if (initialEpisodeId) {
      userChoseTab.current = true;
      setRolloutTab('traces');
      setOpenTraceId(initialEpisodeId);
    }
  }, [initialEpisodeId]);

  const runMetaMap = useMemo(() => {
    const map = new Map<string, { label: string; color: string }>();
    runs.forEach(r => {
      map.set(r.id, { label: shortRunLabel(r.name, r.id), color: runColorMap.get(r.id) ?? runColor(r.id, undefined, theme) });
    });
    return map;
  }, [runs, runColorMap, theme]);

  const selectedRunList = useMemo(() => {
    if (sidebarMatchedRunIds !== null) {
      return sidebarMatchedRunIds.filter(id => selectedRunIds.has(id));
    }
    return runs
      .filter(r => (!workingSetIds || workingSetIds.has(r.id)) && selectedRunIds.has(r.id))
      .map(r => r.id);
  }, [runs, selectedRunIds, sidebarMatchedRunIds, workingSetIds]);
  const effectiveRunIdSet = useMemo(() => new Set(selectedRunList), [selectedRunList]);

  const tableCatalogRes = useProjectResource(projectId, 'tableCatalog', {
    enabled:
      rolloutTab === 'samples'
      || (baselineEmptyTracesProject === projectId && autoTabResolvedProjectRef.current !== projectId && !userChoseTab.current),
  });
  const tableCatalog = useMemo<TableCatalogEntry[]>(() => tableCatalogRes.data ?? [], [tableCatalogRes.data]);
  const tableCatalogLoading = tableCatalogRes.status === 'loading';

  const matchingTableEntries = useMemo(() => {
    const filtered = tableCatalog.filter(
      entry => effectiveRunIdSet.size > 0 && entry.runs.some(r => effectiveRunIdSet.has(r)),
    );
    const rank = new Map(tableOrder.map((k, idx) => [k, idx]));
    return [...filtered].sort((a, b) => {
      const ra = rank.get(a.key);
      const rb = rank.get(b.key);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return a.key.localeCompare(b.key);
    });
  }, [tableCatalog, effectiveRunIdSet, tableOrder]);

  useEffect(() => {
    setExpandedTables(prev => {
      let changed = false;
      const next = { ...prev };
      matchingTableEntries.forEach((entry, idx) => {
        if (next[entry.key] === undefined) {
          next[entry.key] = matchingTableEntries.length <= 3 ? true : idx < 2;
          changed = true;
        }
      });
      return changed ? next : prev;
    });
  }, [matchingTableEntries]);

  function moveTableBy(key: string, delta: -1 | 1) {
    const keys = matchingTableEntries.map(e => e.key);
    const idx = keys.indexOf(key);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= keys.length) return;
    setTableOrder(reorderItems(keys, keys[idx], keys[target]));
  }

  function handleDropTable(targetKey: string) {
    if (!dragTableKey || dragTableKey === targetKey) {
      setDragTableKey(null);
      return;
    }
    const keys = matchingTableEntries.map(e => e.key);
    setTableOrder(reorderItems(keys, dragTableKey, targetKey));
    setDragTableKey(null);
  }

  // One-shot initial auto-switch to Samples ONLY when an unfiltered all-runs baseline load confirmed 0 traces
  useEffect(() => {
    if (
      autoTabResolvedProjectRef.current === projectId
      || userChoseTab.current
      || initialEpisodeId
      || baselineEmptyTracesProject !== projectId
      || tableCatalogRes.status === 'loading'
      || tableCatalogRes.status === 'idle'
    ) {
      return;
    }
    autoTabResolvedProjectRef.current = projectId;
    if (matchingTableEntries.length > 0) {
      setRolloutTab('samples');
    }
  }, [projectId, initialEpisodeId, baselineEmptyTracesProject, tableCatalogRes.status, matchingTableEntries.length]);

  const cacheDetail = useCallback(
    (ep: EpisodeDetail) => {
      const keep = new Set<string>(compareTraceIds);
      if (openTraceId) keep.add(openTraceId);
      setDetailCache(prev => putDetailCacheLru(prev, ep, keep));
    },
    [compareTraceIds, openTraceId],
  );

  // Query Traces (POST /episodes/query) only while the Traces sub-tab is active
  const searchPending = search.trim() !== debouncedSearch;
  const serializedTraceFilters = useMemo(() => serializeFilterRules(traceFilters), [traceFilters]);
  const noRuns = runs.length > 0 && selectedRunList.length === 0;
  const episodeRunIds = selectedRunList.length > 0 && selectedRunList.length < runs.length
    ? [...selectedRunList].sort() : null;
  const isUnfilteredAllRunsTraceQuery =
    !noRuns
    && episodeRunIds === null
    && debouncedSearch === ''
    && serializedTraceFilters.length === 0
    && offset === 0;
  const traceIdentity = JSON.stringify([projectId, episodeRunIds, noRuns, debouncedSearch, serializedTraceFilters, traceSortBy, traceDescending]);
  const tracePage = useRolloutPage({
    identity: traceIdentity,
    enabled: rolloutTab === 'traces',
    noRuns,
    searchPending,
    revision: episodesRevision,
    offset,
    first: () => setOffset(0),
    load: (signal, snapshot) => api.queryEpisodes(projectId, {
      run_ids: episodeRunIds,
      search: debouncedSearch || null,
      filters: serializedTraceFilters,
      sort_by: traceSortBy,
      descending: traceDescending,
      limit: PAGE_SIZE,
      offset,
      snapshot,
      live: true,
      include_native: true,
      search_content: true,
    }, signal),
    accept: page => {
      if (page.items.length > 0) {
        setKnownTraceDynamic(prev => {
          const rcSet = new Set(prev.rc);
          const scSet = new Set(prev.sc);
          const stSet = new Set(prev.statuses);
          let changed = false;
          for (const item of page.items) {
            for (const k of Object.keys(item.reward_components ?? {})) {
              if (!rcSet.has(k)) { rcSet.add(k); changed = true; }
            }
            for (const k of Object.keys(item.scores ?? {})) {
              if (!scSet.has(k)) { scSet.add(k); changed = true; }
            }
            if (!stSet.has(item.status)) { stSet.add(item.status); changed = true; }
          }
          return changed
            ? { rc: [...rcSet].sort(), sc: [...scSet].sort(), statuses: [...stSet] }
            : prev;
        });
      }
      if (pendingStepAutoSwitchRef.current !== null) {
        const hasMatchingStepFilter = traceFilters.some(
          r => r.field === 'step' && r.op === 'eq' && r.value === String(pendingStepAutoSwitchRef.current),
        );
        if (hasMatchingStepFilter) {
          pendingStepAutoSwitchRef.current = null;
          if (page.total === 0) {
            setRolloutTab('samples');
          }
        }
      }
      if (isUnfilteredAllRunsTraceQuery && autoTabResolvedProjectRef.current !== projectId) {
        if (page.total > 0) {
          autoTabResolvedProjectRef.current = projectId;
        } else {
          setBaselineEmptyTracesProject(projectId);
        }
      }
    },
  });
  const { loading, isStale: traceDataStale } = tracePage;
  const traceSameQueryLoaded = tracePage.total !== null;
  const items = useMemo(() => tracePage.result?.items ?? [], [tracePage.result]);
  const total = tracePage.total ?? 0;

  useLayoutEffect(() => {
    if (!traceDataStale && items.length > 0 && traceTbodyRef.current) {
      const h = traceTbodyRef.current.getBoundingClientRect().height;
      if (h > 0) lastTraceTbodyHeightRef.current = Math.round(h);
    }
  }, [traceDataStale, items]);

  // Fetch opened trace detail on demand
  useEffect(() => {
    if (!openTraceId) {
      setDetailError(null);
      return;
    }
    if (Object.hasOwn(detailCache, openTraceId)) {
      setDetailError(null);
      return;
    }
    setDetailError(null);
    const ctrl = new AbortController();
    setDetailLoadingId(openTraceId);
    api
      .getEpisode(projectId, openTraceId, ctrl.signal)
      .then(ep => {
        if (!ctrl.signal.aborted) cacheDetail(ep);
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setDetailError(err instanceof Error ? err.message : (zhRef.current ? '加载轨迹详情失败' : 'Failed to load trace details'));
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setDetailLoadingId(curr => (curr === openTraceId ? null : curr));
      });
    return () => ctrl.abort();
  }, [api, projectId, openTraceId, detailCache, cacheDetail, detailRetrySeq]);

  const { traceFilterFields, traceSortFields, traceAllColumns, sampleLabel, hasDynamicFields } = useMemo(
    () => buildTraceFields(knownTraceDynamic, [traceSortBy, ...traceFilters.map(rule => rule.field)], zh),
    [knownTraceDynamic, traceFilters, traceSortBy, zh],
  );

  // Unified collision-free labels & queryability constraints for all Samples columns
  const allSampleColumns = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of matchingTableEntries) {
      for (const col of entry.columns) {
        if (!seen.has(col)) {
          seen.add(col);
          out.push(col);
        }
      }
    }
    return out;
  }, [matchingTableEntries]);

  const sampleFieldLabels = useMemo(
    () => buildSampleFieldLabels(allSampleColumns, zh),
    [allSampleColumns, zh],
  );

  // Dynamic fields for Samples Filter / Sort (guaranteed unique labels, disabling >256-char columns)
  const sampleFieldOptions = useMemo<FieldOption[]>(() => {
    const out: FieldOption[] = [
      { value: 'step', label: sampleFieldLabels.byField.get('step') ?? (zh ? '步数' : 'Step') },
      { value: 'run_id', label: sampleFieldLabels.byField.get('run_id') ?? (zh ? '实验' : 'Run') },
      { value: 'key', label: sampleFieldLabels.byField.get('key') ?? (zh ? '表名' : 'Table') },
    ];
    for (const col of allSampleColumns) {
      const label = sampleFieldLabels.byColumn.get(col) ?? col;
      const queryable = isQueryableTableColumn(col);
      out.push({
        value: sampleCellField(col),
        label,
        disabled: !queryable,
        title: queryable
          ? (label !== col ? `${label} (${col})` : col)
          : (zh
            ? `列名超过 ${MAX_TABLE_FIELD_LENGTH} 字符，暂不支持筛选或排序`
            : `Column name exceeds ${MAX_TABLE_FIELD_LENGTH} characters; filtering and sorting are disabled`),
      });
    }
    return out;
  }, [allSampleColumns, sampleFieldLabels, zh]);

  const visibleTraceCols = useMemo(
    () => traceAllColumns.filter(c => !hiddenTraceCols.has(c.id)),
    [traceAllColumns, hiddenTraceCols],
  );
  const observedStatusLabels = useMemo(() => {
    const seen = new Set<string>();
    for (const st of knownTraceDynamic.statuses) {
      seen.add(statusLabel(st));
    }
    for (const ep of items) {
      seen.add(statusLabel(ep.status));
    }
    return [...seen];
  }, [knownTraceDynamic.statuses, items, statusLabel]);

  const traceColSpecs = useMemo<ColumnSpec[]>(
    () => [
      { id: '__select', defaultWidth: resolveCheckboxColumnWidth(rootFontPx), resizable: false },
      { id: 'sample_id', defaultWidth: 230, minWidth: 110, maxWidth: 960 },
      ...visibleTraceCols.map((col): ColumnSpec => {
        if (col.id === 'run_id') return { id: col.id, defaultWidth: 200, minWidth: 100, maxWidth: 800 };
        if (col.id === 'step') return { id: col.id, defaultWidth: 84, minWidth: 60, maxWidth: 240 };
        if (col.id === 'reward') return { id: col.id, defaultWidth: 92, minWidth: 68, maxWidth: 240 };
        if (col.id === 'status') return resolveTraceStatusColumnSpec(locale, rootFontPx, observedStatusLabels);
        if (col.id === 'turns') return { id: col.id, defaultWidth: 126, minWidth: 84, maxWidth: 320 };
        if (col.id === 'split') return { id: col.id, defaultWidth: 84, minWidth: 60, maxWidth: 240 };
        return {
          id: col.id,
          defaultWidth: Math.min(220, Math.max(116, col.label.length * 7 + 36)),
          minWidth: 76,
          maxWidth: 640,
        };
      }),
    ],
    [visibleTraceCols, locale, rootFontPx, observedStatusLabels],
  );
  const traceColResize = useResizableColumns(traceColSpecs, `rollouts:traces:${projectId}`);

  // CSS @container rem evaluates against 16px while child rem scales with rootFontPx (15..24px).
  const toolbarLabelClass = rootFontPx >= 24
    ? 'hidden @[86rem]:inline'
    : rootFontPx >= 21
      ? 'hidden @[76rem]:inline'
      : rootFontPx >= 18
        ? 'hidden @[68rem]:inline'
        : 'hidden @[62rem]:inline';
  const toolbarBtnPadClass = rootFontPx >= 24
    ? '@[86rem]:px-2'
    : rootFontPx >= 21
      ? '@[76rem]:px-2'
      : rootFontPx >= 18
        ? '@[68rem]:px-2'
        : '@[62rem]:px-2';
  const toolbarInlineControlClass = rootFontPx >= 24
    ? 'hidden @[38rem]:inline-flex'
    : rootFontPx >= 21
      ? 'hidden @[34rem]:inline-flex'
      : rootFontPx >= 18
        ? 'hidden @[30rem]:inline-flex'
        : 'hidden @[26rem]:inline-flex';
  const toolbarOverflowOnlyClass = rootFontPx >= 24
    ? '@[38rem]:hidden'
    : rootFontPx >= 21
      ? '@[34rem]:hidden'
      : rootFontPx >= 18
        ? '@[30rem]:hidden'
        : '@[26rem]:hidden';

  function toggleRunSelection(runId: string) {
    autoTabResolvedProjectRef.current = projectId;
    setOffset(0);
    onToggleRun(runId);
  }

  function handleTraceSortHeader(col: string) {
    const field = col === 'turns' ? 'num_turns' : col;
    if (traceSortBy === field) {
      setTraceDescending(d => !d);
    } else {
      setTraceSortBy(field);
      setTraceDescending(true);
    }
    setOffset(0);
  }

  function toggleTraceColumn(colId: string) {
    setHiddenTraceCols(prev => {
      const next = new Set(prev);
      if (next.has(colId)) next.delete(colId);
      else next.add(colId);
      return next;
    });
  }

  // Row selection helpers (Traces)
  const pickedTraceList = useMemo(() => Object.values(pickedTraceMap), [pickedTraceMap]);
  const pickedTraceIdSet = useMemo(() => new Set(Object.keys(pickedTraceMap)), [pickedTraceMap]);
  const pickedTracesHereCount = useMemo(
    () => items.reduce((acc, ep) => acc + (pickedTraceIdSet.has(ep.id) ? 1 : 0), 0),
    [items, pickedTraceIdSet],
  );
  const pickedTracesElsewhereCount = Math.max(0, pickedTraceList.length - pickedTracesHereCount);
  const allVisibleTracesPicked = items.length > 0 && pickedTracesHereCount === items.length;
  const someVisibleTracesPicked = pickedTracesHereCount > 0 && !allVisibleTracesPicked;
  const atTraceLimit = pickedTraceList.length >= MAX_COMPARE_TRACES;
  const traceHeaderWillClear = allVisibleTracesPicked || (pickedTracesHereCount > 0 && atTraceLimit);
  const traceHeaderBlockedByOtherPages = atTraceLimit && pickedTracesHereCount === 0;

  useEffect(() => {
    if (!atTraceLimit) setTraceLimitNotice(false);
  }, [atTraceLimit]);

  function togglePickTrace(ep: EpisodeSummary) {
    if (traceDataStale) return;
    const alreadyPicked = Boolean(pickedTraceMap[ep.id]);
    if (!alreadyPicked && atTraceLimit) {
      setTraceLimitNotice(true);
      return;
    }
    setPickedTraceMap(prev => {
      const next = { ...prev };
      if (next[ep.id]) delete next[ep.id];
      else if (Object.keys(next).length < MAX_COMPARE_TRACES) next[ep.id] = ep;
      return next;
    });
  }

  function togglePickAllVisibleTraces() {
    if (traceDataStale) return;
    const shouldClear = allVisibleTracesPicked || (pickedTracesHereCount > 0 && atTraceLimit);
    if (shouldClear) {
      setTraceLimitNotice(false);
    } else {
      const unpickedCount = items.length - pickedTracesHereCount;
      const remaining = Math.max(0, MAX_COMPARE_TRACES - pickedTraceList.length);
      if (remaining === 0) {
        setTraceLimitNotice(true);
        return;
      }
      if (unpickedCount > remaining) {
        setTraceLimitNotice(true);
      }
    }
    setPickedTraceMap(prev => {
      const next = { ...prev };
      if (shouldClear) {
        for (const ep of items) delete next[ep.id];
      } else {
        for (const ep of items) {
          if (Object.keys(next).length >= MAX_COMPARE_TRACES) break;
          next[ep.id] = ep;
        }
      }
      return next;
    });
  }

  function openTraceCompare(list: EpisodeSummary[]) {
    const sliced = list.slice(0, MAX_COMPARE_TRACES);
    if (sliced.length < 2) return;
    setPickedTraceMap(prev => {
      const next = { ...prev };
      for (const ep of sliced) next[ep.id] = ep;
      return next;
    });
    setCompareTraceIds(sliced.map(e => e.id));
    setCompareMenuOpen(false);
    setOverflowMenuOpen(false);
    setTraceCompareOpen(true);
  }

  const compareTraceEpisodes = useMemo(
    () =>
      compareTraceIds
        .map(id => pickedTraceMap[id] ?? items.find(ep => ep.id === id))
        .filter((ep): ep is EpisodeSummary => Boolean(ep)),
    [compareTraceIds, pickedTraceMap, items],
  );

  // Row selection helpers (Samples)
  const pickedSampleRowList = useMemo(() => Object.values(pickedSampleRows), [pickedSampleRows]);
  const pickedSampleRowIdSet = useMemo(() => new Set(Object.keys(pickedSampleRows)), [pickedSampleRows]);

  const handleToggleSampleRow = useCallback((row: TableRowRecord) => {
    setPickedSampleRows(prev => {
      const next = { ...prev };
      if (next[row.id]) delete next[row.id];
      else if (Object.keys(next).length < MAX_COMPARE_SAMPLES) next[row.id] = row;
      return next;
    });
  }, []);

  const handleToggleManySampleRows = useCallback((rows: TableRowRecord[], select: boolean) => {
    setPickedSampleRows(prev => {
      const next = { ...prev };
      if (!select) {
        for (const row of rows) delete next[row.id];
      } else {
        for (const row of rows) {
          if (Object.keys(next).length >= MAX_COMPARE_SAMPLES) break;
          next[row.id] = row;
        }
      }
      return next;
    });
  }, []);

  const handleTableSnapshot = useCallback((key: string, snapshot: TableRowsSnapshotPayload | null) => {
    setTableRowSnapshots(prev => {
      const curr = prev[key];
      if (snapshot === null) {
        if (!curr) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      }
      if (
        curr
        && curr.total === snapshot.total
        && curr.rows.length === snapshot.rows.length
        && curr.rows.every((r, idx) => r === snapshot.rows[idx])
      ) {
        return prev;
      }
      return { ...prev, [key]: snapshot };
    });
  }, []);

  function openSampleCompare(title: string, rows: TableRowRecord[]) {
    const sliced = rows.slice(0, MAX_COMPARE_SAMPLES);
    if (sliced.length < 2) return;
    setCompareMenuOpen(false);
    setOverflowMenuOpen(false);
    setCompareSampleState({ title, rows: sliced });
  }

  // Active tab aliases for the unified toolbar
  const activeFilters = rolloutTab === 'traces' ? traceFilters : sampleFilters;
  const setActiveFilters = rolloutTab === 'traces'
    ? (next: StructuredFilterRule[]) => {
        autoTabResolvedProjectRef.current = projectId;
        setTraceFilters(next);
        setOffset(0);
      }
    : setSampleFilters;
  const activeFilterFields = rolloutTab === 'traces' ? traceFilterFields : sampleFieldOptions;
  const activeSortFields = rolloutTab === 'traces' ? traceSortFields : sampleFieldOptions;
  const activeSortBy = rolloutTab === 'traces' ? traceSortBy : sampleGlobalSortBy;
  const activeDescending = rolloutTab === 'traces' ? traceDescending : sampleGlobalDescending;
  const handleGlobalSortChange = (field: string, desc: boolean) => {
    if (rolloutTab === 'traces') {
      setTraceSortBy(field);
      setTraceDescending(desc);
      setOffset(0);
    } else {
      setSampleGlobalSortBy(field);
      setSampleGlobalDescending(desc);
      setPerTableSorts({});
    }
  };

  const pickedCount = rolloutTab === 'traces' ? pickedTraceList.length : pickedSampleRowList.length;
  const openedDetail = openTraceId && Object.hasOwn(detailCache, openTraceId) ? detailCache[openTraceId] ?? null : null;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;

  const comparableSampleTables = useMemo(
    () =>
      matchingTableEntries
        .filter(entry => expandedTables[entry.key] === true)
        .map(entry => {
          const snap = tableRowSnapshots[entry.key];
          return snap ? { entry, rows: snap.rows, total: snap.total } : null;
        })
        .filter((item): item is { entry: TableCatalogEntry; rows: TableRowRecord[]; total: number } =>
          Boolean(item && item.rows.length >= 2),
        ),
    [matchingTableEntries, expandedTables, tableRowSnapshots],
  );

  function readTraceCellValue(ep: EpisodeSummary, colId: string): string | number | boolean | null {
    if (colId.startsWith('reward_components.')) {
      const k = colId.slice('reward_components.'.length);
      return ep.reward_components?.[k] ?? null;
    }
    if (colId.startsWith('scores.')) {
      const k = colId.slice('scores.'.length);
      return ep.scores?.[k] ?? null;
    }
    return null;
  }

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Shared Metrics Run Explorer Sidebar OR Full-Width Table */}
      <RunExplorerSidebar
        api={api}
        projectId={projectId}
        runs={runs}
        groups={groups}
        revision={revision}
        activeGroupId={activeGroupId}
        workingSetIds={workingSetIds}
        onChangeWorkingSetIds={onChangeWorkingSetIds}
        selectedRunIds={selectedRunIds}
        runColorMap={runColorMap}
        theme={theme}
        viewMode={viewMode}
        onChangeViewMode={setViewMode}
        onSelectGroup={onSelectGroup}
        onToggleRun={toggleRunSelection}
        onSetSelectedRunIds={ids => {
          autoTabResolvedProjectRef.current = projectId;
          onSetSelectedRunIds(ids);
          setOffset(0);
        }}
        onInspectRun={onInspectRun}
        onHoverRun={setHoverRunId}
        onOpenCompare={pair => {
          setCompareRunsInitial(pair);
          setCompareRunsOpen(true);
        }}
        onGroupsChanged={onGroupsChanged}
        runGroupBy={runGroupBy}
        onChangeRunGroupBy={onChangeRunGroupBy}
        pinnedRunIds={pinnedRunIds}
        onTogglePinRun={onTogglePinRun}
        customRunColors={customRunColors}
        onChangeRunColor={onChangeRunColor}
        groupColorMap={groupColorMap}
        sidebarWidth={sidebarWidth}
        onChangeSidebarWidth={onChangeSidebarWidth}
        onMatchedRunIdsChange={setSidebarMatchedRunIds}
      />

      {/* Right Main Area */}
      {viewMode !== 'full-table' && (
        <section className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
          {/* Unified Single-Row Adaptive Toolbar (@container progressive density, never wraps or clips) */}
          <div className="@container shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            <div className="flex h-11 items-center justify-between gap-1.5 px-3 text-xs @[48rem]:gap-2 @[48rem]:px-4">
              <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden @[48rem]:gap-1.5">
                {/* Entity Switcher: Traces | Samples */}
                <div className="inline-flex shrink-0 rounded-lg bg-[var(--bg-subtle)] p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => {
                      userChoseTab.current = true;
                      setOverflowSection(null);
                      setRolloutTab('traces');
                    }}
                    title={t('rollouts.viewTraces')}
                    aria-label={t('rollouts.viewTraces')}
                    className={cn(
                      'inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1 transition-colors cursor-pointer @[36rem]:px-2.5',
                      rolloutTab === 'traces'
                        ? 'bg-[var(--bg-surface)] font-medium text-[var(--ink-primary)] shadow-xs'
                        : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                    )}
                  >
                    <MessageSquareText className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
                    <span className="hidden @[36rem]:inline">{t('rollouts.viewTraces')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      userChoseTab.current = true;
                      setOverflowSection(null);
                      setRolloutTab('samples');
                    }}
                    title={t('rollouts.viewSamples')}
                    aria-label={t('rollouts.viewSamples')}
                    className={cn(
                      'inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1 transition-colors cursor-pointer @[36rem]:px-2.5',
                      rolloutTab === 'samples'
                        ? 'bg-[var(--bg-surface)] font-medium text-[var(--ink-primary)] shadow-xs'
                        : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                    )}
                  >
                    <GalleryThumbnails className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
                    <span className="hidden @[36rem]:inline">{t('rollouts.viewSamples')}</span>
                  </button>
                </div>

                <span className="mx-0.5 h-4 w-px shrink-0 bg-[var(--border-subtle)]" />

                {/* Elastic Search Input */}
                <div className="flex w-[3.5rem] min-w-[3.5rem] max-w-[13rem] flex-1 items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2 py-1 @[48rem]:px-2.5">
                  <Search className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                  <input
                    type="text"
                    size={1}
                    value={search}
                    onChange={e => {
                      autoTabResolvedProjectRef.current = projectId;
                      setSearch(e.target.value);
                      setOffset(0);
                    }}
                    placeholder={rolloutTab === 'traces' ? t('rollouts.searchTraces') : t('rollouts.searchSamples')}
                    className="w-full min-w-0 bg-transparent font-mono-num text-xs focus:outline-none"
                  />
                  {search && (
                    <button
                      type="button"
                      onClick={() => { setSearch(''); setOffset(0); }}
                      className="shrink-0 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                      aria-label={zh ? '清空搜索' : 'Clear search'}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>

                {/* Universal Filter Popover */}
                <UniversalFilterPopover
                  fields={activeFilterFields}
                  filters={activeFilters}
                  onChangeFilters={setActiveFilters}
                  formatField={rolloutTab === 'samples' ? (f => sampleFieldLabels.byField.get(f) ?? formatTableFieldDisplay(f, zh)) : undefined}
                  labelClassName={toolbarLabelClass}
                  triggerClassName={cn(toolbarBtnPadClass, toolbarInlineControlClass)}
                />

                {/* Universal Sort Popover */}
                <UniversalSortPopover
                  fields={activeSortFields}
                  sortBy={activeSortBy}
                  descending={activeDescending}
                  onChangeSort={handleGlobalSortChange}
                  formatField={rolloutTab === 'samples' ? (f => sampleFieldLabels.byField.get(f) ?? formatTableFieldDisplay(f, zh)) : undefined}
                  labelClassName={toolbarLabelClass}
                  triggerClassName={cn(toolbarBtnPadClass, toolbarInlineControlClass)}
                />

                {/* Simplified Row-Centric Compare Popover */}
                <Popover open={compareMenuOpen} onOpenChange={setCompareMenuOpen}>
                  <PopoverTrigger asChild>
                    <Button
                      size="sm"
                      variant={pickedCount >= 2 ? 'secondary' : 'ghost'}
                      className={cn(
                        'h-7 shrink-0 gap-1 px-1.5 text-xs',
                        toolbarBtnPadClass,
                        toolbarInlineControlClass,
                        pickedCount >= 2 && 'text-[var(--accent)]',
                      )}
                      title={t('rollouts.compareTitle')}
                      aria-label={t('rollouts.compareTitle')}
                    >
                      <Layers className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
                      <span className={toolbarLabelClass}>{t('rollouts.compare')}</span>
                      {pickedCount > 0 && (
                        <span className="rounded bg-[var(--accent-soft)] px-1 font-mono-num text-[10px] font-semibold text-[var(--accent)]">
                          {pickedCount}
                        </span>
                      )}
                    </Button>
                  </PopoverTrigger>
                <PopoverContent align="start" className="w-64 max-w-[calc(100vw-2rem)] space-y-2.5 p-2.5 text-xs">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] font-medium text-[var(--ink-muted)]">
                      <span>{zh ? '已选行' : 'Selected'}</span>
                      {pickedCount > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            if (rolloutTab === 'traces') setPickedTraceMap({});
                            else setPickedSampleRows({});
                          }}
                          className="text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                        >
                          {zh ? '清空' : 'Clear'}
                        </button>
                      )}
                    </div>
                    <Button
                      size="sm"
                      variant="secondary"
                      className="h-7 w-full justify-between text-xs"
                      disabled={pickedCount < 2}
                      onClick={() => {
                        if (rolloutTab === 'traces') {
                          openTraceCompare(pickedTraceList);
                        } else {
                          openSampleCompare(zh ? '已选样本行' : 'Selected rows', pickedSampleRowList);
                        }
                      }}
                    >
                      <span className="inline-flex items-center gap-1.5">
                        <GitCompare className="h-3.5 w-3.5" />
                        <span>{zh ? '对比所选' : 'Compare selected'}</span>
                      </span>
                      <span className="font-mono-num text-[11px]">{pickedCount}</span>
                    </Button>
                  </div>

                  <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2">
                    <div className="text-[11px] font-medium text-[var(--ink-muted)]">
                      {zh ? '当前筛选' : 'Filtered'}
                    </div>
                    {rolloutTab === 'traces' ? (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 w-full justify-between text-xs"
                        disabled={!tracePage.isCurrent || items.length < 2}
                        onClick={() => openTraceCompare(items)}
                      >
                        <span>{zh ? '对比筛选结果' : 'Compare filtered'}</span>
                        <span className="font-mono-num text-[11px] text-[var(--ink-muted)]">
                          {!tracePage.isCurrent ? '…' : `${Math.min(items.length, MAX_COMPARE_TRACES)} / ${total}`}
                        </span>
                      </Button>
                    ) : comparableSampleTables.length === 0 ? (
                      <div className="px-1 py-1 text-[11px] text-[var(--ink-muted)]">
                        {zh ? '请展开表格或分组，至少显示 2 行' : 'Expand a table or group to show at least 2 rows'}
                      </div>
                    ) : (
                      <div className="max-h-40 space-y-1 overflow-y-auto">
                        {comparableSampleTables.map(({ entry, rows: snapRows, total: snapTotal }) => (
                          <button
                            key={entry.key}
                            type="button"
                            onClick={() => openSampleCompare(entry.key, snapRows)}
                            className="flex w-full items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
                          >
                            <span className="truncate font-mono-num text-[11.5px] text-[var(--ink-primary)]">{entry.key}</span>
                            <span className="shrink-0 font-mono-num text-[10.5px] text-[var(--accent)]">
                              {Math.min(snapRows.length, MAX_COMPARE_SAMPLES)} / {snapTotal}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </PopoverContent>
              </Popover>

                {/* Columns Picker (for Traces main table) */}
                {rolloutTab === 'traces' && (
                  <Popover>
                    <PopoverTrigger asChild>
                      <Button
                        size="sm"
                        variant="ghost"
                        className={cn('h-7 shrink-0 gap-1 px-1.5 text-xs', toolbarBtnPadClass, toolbarInlineControlClass)}
                        title={t('tables.columns')}
                        aria-label={t('tables.columns')}
                      >
                        <Columns3 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
                        <span className={toolbarLabelClass}>{t('tables.columns')}</span>
                      </Button>
                    </PopoverTrigger>
                  <PopoverContent align="start" className="w-56 max-w-[calc(100vw-2rem)] space-y-1.5 text-xs">
                    <div className="flex items-center justify-between gap-2 pb-1">
                      <span className="font-medium text-[var(--ink-secondary)]">{t('tables.columns')}</span>
                      <div className="flex items-center gap-2">
                        {traceColResize.hasCustomWidths && (
                          <button
                            type="button"
                            onClick={traceColResize.resetAllWidths}
                            className="text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                          >
                            {zh ? '重置列宽' : 'Reset widths'}
                          </button>
                        )}
                        {hiddenTraceCols.size > 0 && (
                          <button
                            type="button"
                            onClick={() => setHiddenTraceCols(new Set())}
                            className="text-[11px] text-[var(--accent)] cursor-pointer"
                          >
                            {t('runs.showAll')}
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="max-h-56 space-y-1 overflow-y-auto pr-1">
                      {traceAllColumns.map(col => (
                        <label
                          key={col.id}
                          title={col.title ?? col.label}
                          className="flex items-center gap-2 rounded px-1.5 py-1 hover:bg-[var(--bg-hover)] cursor-pointer"
                        >
                          <input
                            type="checkbox"
                            checked={!hiddenTraceCols.has(col.id)}
                            onChange={() => toggleTraceColumn(col.id)}
                            className="accent-[var(--accent)]"
                          />
                          <span className="truncate whitespace-pre font-mono-num">{col.label}</span>
                        </label>
                      ))}
                    </div>
                  </PopoverContent>
                </Popover>
              )}
            </div>

              <div className="flex shrink-0 items-center gap-1 @[48rem]:gap-1.5">
                {rolloutTab === 'traces' && tracePage.pinned && (
                  <Button
                    size="sm"
                    variant="outline"
                    className={cn('h-7 shrink-0 gap-1 px-1.5 text-xs', toolbarBtnPadClass, toolbarInlineControlClass)}
                    onClick={tracePage.jumpToLatest}
                    title={zh ? '回到最新' : 'Jump to latest'}
                    aria-label={zh ? '回到最新' : 'Jump to latest'}
                  >
                    <RotateCcw className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
                    <span className={toolbarLabelClass}>{zh ? '回到最新' : 'Jump to latest'}</span>
                  </Button>
                )}
                <span className="hidden whitespace-nowrap font-mono-num text-[11px] text-[var(--ink-muted)] @[44rem]:inline">
                  {rolloutTab === 'traces' ? (
                    <>
                      {total}
                      <span className="hidden @[50rem]:inline">{zh ? ' 条轨迹' : ' traces'}</span>
                    </>
                  ) : (
                    <>
                      {matchingTableEntries.length}
                      <span className="hidden @[50rem]:inline">{zh ? ' 张表' : ' tables'}</span>
                    </>
                  )}
                </span>
                {/* Compact overflow menu shown only when inline toolbar controls collapse on narrow widths */}
                <Popover
                  open={overflowMenuOpen}
                  onOpenChange={next => {
                    setOverflowMenuOpen(next);
                    if (!next) setOverflowSection(null);
                  }}
                >
                  <PopoverTrigger asChild>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      className={cn('relative shrink-0', toolbarOverflowOnlyClass)}
                      aria-label={zh ? '更多工具与选项' : 'More tools & options'}
                      title={zh ? '更多工具与选项' : 'More tools & options'}
                    >
                      <MoreHorizontal className="h-4 w-4" strokeWidth={1.65} />
                      {(activeFilters.length > 0 || pickedCount > 0) && (
                        <span className="pointer-events-none absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />
                      )}
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="end" className="w-72 max-w-[calc(100vw-2rem)] max-h-[75vh] space-y-2.5 overflow-y-auto p-3 text-xs">
                    <div className="space-y-2">
                      <div className="flex flex-wrap gap-1">
                        <Button
                          size="sm"
                          variant={overflowSection === 'filter' || activeFilters.length > 0 ? 'secondary' : 'outline'}
                          className={cn('h-7 gap-1 px-2 text-xs', activeFilters.length > 0 && 'text-[var(--accent)]')}
                          onClick={() => setOverflowSection(s => (s === 'filter' ? null : 'filter'))}
                        >
                          <Filter className="h-3.5 w-3.5 shrink-0" />
                          <span>{zh ? '筛选' : 'Filter'}</span>
                          {activeFilters.length > 0 && (
                            <span className="rounded bg-[var(--accent-soft)] px-1 font-mono-num text-[10px] font-semibold">
                              {activeFilters.length}
                            </span>
                          )}
                        </Button>
                        <Button
                          size="sm"
                          variant={overflowSection === 'sort' ? 'secondary' : 'outline'}
                          className="h-7 gap-1 px-2 text-xs"
                          onClick={() => setOverflowSection(s => (s === 'sort' ? null : 'sort'))}
                        >
                          <ArrowUpDown className="h-3.5 w-3.5 shrink-0" />
                          <span>{zh ? '排序' : 'Sort'}</span>
                        </Button>
                        <Button
                          size="sm"
                          variant={overflowSection === 'compare' || pickedCount >= 2 ? 'secondary' : 'outline'}
                          className={cn('h-7 gap-1 px-2 text-xs', pickedCount >= 2 && 'text-[var(--accent)]')}
                          onClick={() => setOverflowSection(s => (s === 'compare' ? null : 'compare'))}
                        >
                          <Layers className="h-3.5 w-3.5 shrink-0" />
                          <span>{t('rollouts.compare')}</span>
                          {pickedCount > 0 && (
                            <span className="rounded bg-[var(--accent-soft)] px-1 font-mono-num text-[10px] font-semibold">
                              {pickedCount}
                            </span>
                          )}
                        </Button>
                        {rolloutTab === 'traces' && (
                          <Button
                            size="sm"
                            variant={overflowSection === 'columns' ? 'secondary' : 'outline'}
                            className="h-7 gap-1 px-2 text-xs"
                            onClick={() => setOverflowSection(s => (s === 'columns' ? null : 'columns'))}
                          >
                            <Columns3 className="h-3.5 w-3.5 shrink-0" />
                            <span>{t('tables.columns')}</span>
                          </Button>
                        )}
                      </div>

                      {rolloutTab === 'traces' && tracePage.pinned && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 w-full justify-start gap-1.5 text-xs"
                          onClick={() => {
                            tracePage.jumpToLatest();
                            setOverflowMenuOpen(false);
                          }}
                        >
                          <RotateCcw className="h-3.5 w-3.5 shrink-0" />
                          <span>{zh ? '回到最新' : 'Jump to latest'}</span>
                        </Button>
                      )}

                      {overflowSection === 'filter' && (
                        <div className="border-t border-[var(--border-subtle)] pt-2">
                          <UniversalFilterPanel
                            fields={activeFilterFields}
                            filters={activeFilters}
                            onChangeFilters={setActiveFilters}
                            formatField={rolloutTab === 'samples' ? (f => sampleFieldLabels.byField.get(f) ?? formatTableFieldDisplay(f, zh)) : undefined}
                          />
                        </div>
                      )}

                      {overflowSection === 'sort' && (
                        <div className="border-t border-[var(--border-subtle)] pt-2">
                          <UniversalSortPanel
                            fields={activeSortFields}
                            sortBy={activeSortBy}
                            descending={activeDescending}
                            onChangeSort={handleGlobalSortChange}
                          />
                        </div>
                      )}

                      {overflowSection === 'compare' && (
                        <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-2">
                          <div className="space-y-1.5">
                            <div className="flex items-center justify-between text-[11px] font-medium text-[var(--ink-muted)]">
                              <span>{zh ? '已选行' : 'Selected'}</span>
                              {pickedCount > 0 && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (rolloutTab === 'traces') setPickedTraceMap({});
                                    else setPickedSampleRows({});
                                  }}
                                  className="text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                                >
                                  {zh ? '清空' : 'Clear'}
                                </button>
                              )}
                            </div>
                            <Button
                              size="sm"
                              variant="secondary"
                              className="h-7 w-full justify-between text-xs"
                              disabled={pickedCount < 2}
                              onClick={() => {
                                if (rolloutTab === 'traces') {
                                  openTraceCompare(pickedTraceList);
                                } else {
                                  openSampleCompare(zh ? '已选样本行' : 'Selected rows', pickedSampleRowList);
                                }
                              }}
                            >
                              <span className="inline-flex items-center gap-1.5">
                                <GitCompare className="h-3.5 w-3.5" />
                                <span>{zh ? '对比所选' : 'Compare selected'}</span>
                              </span>
                              <span className="font-mono-num text-[11px]">{pickedCount}</span>
                            </Button>
                          </div>
                          <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2">
                            <div className="text-[11px] font-medium text-[var(--ink-muted)]">
                              {zh ? '当前筛选' : 'Filtered'}
                            </div>
                            {rolloutTab === 'traces' ? (
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-7 w-full justify-between text-xs"
                                disabled={!tracePage.isCurrent || items.length < 2}
                                onClick={() => openTraceCompare(items)}
                              >
                                <span>{zh ? '对比筛选结果' : 'Compare filtered'}</span>
                                <span className="font-mono-num text-[11px] text-[var(--ink-muted)]">
                                  {!tracePage.isCurrent ? '…' : `${Math.min(items.length, MAX_COMPARE_TRACES)} / ${total}`}
                                </span>
                              </Button>
                            ) : comparableSampleTables.length === 0 ? (
                              <div className="px-1 py-1 text-[11px] text-[var(--ink-muted)]">
                                {zh ? '请展开表格或分组，至少显示 2 行' : 'Expand a table or group to show at least 2 rows'}
                              </div>
                            ) : (
                              <div className="max-h-40 space-y-1 overflow-y-auto">
                                {comparableSampleTables.map(({ entry, rows: snapRows, total: snapTotal }) => (
                                  <button
                                    key={entry.key}
                                    type="button"
                                    onClick={() => openSampleCompare(entry.key, snapRows)}
                                    className="flex w-full items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
                                  >
                                    <span className="truncate font-mono-num text-[11.5px] text-[var(--ink-primary)]">{entry.key}</span>
                                    <span className="shrink-0 font-mono-num text-[10.5px] text-[var(--accent)]">
                                      {Math.min(snapRows.length, MAX_COMPARE_SAMPLES)} / {snapTotal}
                                    </span>
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      )}

                      {rolloutTab === 'traces' && overflowSection === 'columns' && (
                        <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-[var(--ink-secondary)]">{t('tables.columns')}</span>
                            <div className="flex items-center gap-2">
                              {traceColResize.hasCustomWidths && (
                                <button
                                  type="button"
                                  onClick={traceColResize.resetAllWidths}
                                  className="text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                                >
                                  {zh ? '重置列宽' : 'Reset widths'}
                                </button>
                              )}
                              {hiddenTraceCols.size > 0 && (
                                <button
                                  type="button"
                                  onClick={() => setHiddenTraceCols(new Set())}
                                  className="text-[11px] text-[var(--accent)] cursor-pointer"
                                >
                                  {t('runs.showAll')}
                                </button>
                              )}
                            </div>
                          </div>
                          <div className="max-h-48 space-y-1 overflow-y-auto pr-1">
                            {traceAllColumns.map(col => (
                              <label
                                key={col.id}
                                title={col.title ?? col.label}
                                className="flex items-center gap-2 rounded px-1.5 py-1 hover:bg-[var(--bg-hover)] cursor-pointer"
                              >
                                <input
                                  type="checkbox"
                                  checked={!hiddenTraceCols.has(col.id)}
                                  onChange={() => toggleTraceColumn(col.id)}
                                  className="accent-[var(--accent)]"
                                />
                                <span className="truncate whitespace-pre font-mono-num">{col.label}</span>
                              </label>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>

                    {rolloutTab === 'traces' && (
                      <div className="space-y-2 border-t border-[var(--border-subtle)] pt-2">
                        <div className="font-medium text-[var(--ink-primary)]">{zh ? '轨迹查看选项' : 'Trace options'}</div>
                        <label className="flex items-center justify-between gap-2 cursor-pointer">
                          <span className="text-[var(--ink-secondary)]">
                            {zh ? '默认展开系统提示词' : 'Expand system prompt by default'}
                          </span>
                          <input
                            type="checkbox"
                            checked={defaultSystemExpanded}
                            onChange={e => setDefaultSystemExpanded(e.target.checked)}
                            className="accent-[var(--accent)]"
                          />
                        </label>
                      </div>
                    )}
                  </PopoverContent>
                </Popover>

                {/* Standard trace options trigger on wider viewports */}
                {rolloutTab === 'traces' && (
                  <Popover>
                    <PopoverTrigger asChild>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className={cn('shrink-0', toolbarInlineControlClass)}
                        aria-label={zh ? '选项' : 'Options'}
                        title={zh ? '选项' : 'Options'}
                      >
                        <MoreHorizontal className="h-4 w-4" strokeWidth={1.65} />
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent align="end" className="w-60 max-w-[calc(100vw-2rem)] space-y-2.5 text-xs">
                      <div className="font-medium text-[var(--ink-primary)]">{zh ? '轨迹查看选项' : 'Trace options'}</div>
                      <label className="flex items-center justify-between gap-2 cursor-pointer">
                        <span className="text-[var(--ink-secondary)]">
                          {zh ? '默认展开系统提示词' : 'Expand system prompt by default'}
                        </span>
                        <input
                          type="checkbox"
                          checked={defaultSystemExpanded}
                          onChange={e => setDefaultSystemExpanded(e.target.checked)}
                          className="accent-[var(--accent)]"
                        />
                      </label>
                    </PopoverContent>
                  </Popover>
                )}
              </div>
            </div>
          </div>

          {(tableCatalogRes.error || (rolloutTab === 'traces' && tracePage.error)) && (
            <div role="alert" className="flex flex-wrap items-center gap-2 px-4 py-1.5 text-xs text-[var(--status-err)]">
              <span className="min-w-0 flex-1 break-words">{tableCatalogRes.error || tracePage.error}</span>
              <div className="flex shrink-0 items-center gap-1">
                {rolloutTab === 'traces' && tracePage.error && (traceSortBy !== 'step' || !traceDescending) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setTraceSortBy('step');
                      setTraceDescending(true);
                      setOffset(0);
                    }}
                  >
                    {zh ? '重置排序' : 'Reset sort'}
                  </Button>
                )}
                <Button size="sm" variant="ghost" onClick={tableCatalogRes.error ? tableCatalogRes.retry : tracePage.retry}>
                  {zh ? '重试' : 'Retry'}
                </Button>
              </div>
            </div>
          )}
          {/* Active Universal Filter Chips Strip */}
          <ActiveFilterChips
            fields={rolloutTab === 'traces' ? traceFilterFields : sampleFieldOptions}
            filters={activeFilters}
            onRemove={id => setActiveFilters(activeFilters.filter(r => r.id !== id))}
            onClearAll={() => setActiveFilters([])}
            formatField={rolloutTab === 'samples' ? (f => sampleFieldLabels.byField.get(f) ?? formatTableFieldDisplay(f, zh)) : undefined}
          />

          {/* Main Content: Samples (Vertically Stacked Reorderable Collapsible Tables) OR Traces (Click -> Modal) */}
          {rolloutTab === 'samples' ? (
            <div className="flex-1 overflow-y-auto p-4">
              {runs.length > 0 && selectedRunList.length === 0 ? (
                <div className="mx-auto mt-14 max-w-md px-6 py-8 text-center text-sm text-[var(--ink-muted)]">
                  {t('rollouts.selectRunHint')}
                </div>
              ) : tableCatalogLoading && !tableCatalog.length ? (
                <div className="p-4 text-xs">{zh ? '正在加载样本…' : 'Loading samples…'}</div>
              ) : matchingTableEntries.length === 0 ? (
                <div className="mx-auto mt-14 max-w-md px-6 py-8 text-center space-y-2">
                  <GalleryThumbnails className="mx-auto h-6 w-6 text-[var(--ink-muted)]" strokeWidth={1.5} />
                  <div className="text-sm font-medium text-[var(--ink-primary)]">{t('tables.emptyTitle')}</div>
                  <p className="text-xs leading-relaxed text-[var(--ink-muted)]">{t('tables.emptyDesc')}</p>
                </div>
              ) : (
                <div className="space-y-4">
                  {/* Visible Section Controls Strip (matches Metrics Expand all · Collapse all) */}
                  {matchingTableEntries.length > 1 && (
                    <div className="flex items-center justify-end text-xs text-[var(--ink-muted)]">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            const next: Record<string, boolean> = {};
                            for (const e of matchingTableEntries) next[e.key] = true;
                            setExpandedTables(next);
                          }}
                          className="hover:text-[var(--ink-primary)] cursor-pointer"
                        >
                          {t('metrics.expandAll')}
                        </button>
                        <span>·</span>
                        <button
                          type="button"
                          onClick={() => {
                            const next: Record<string, boolean> = {};
                            for (const e of matchingTableEntries) next[e.key] = false;
                            setExpandedTables(next);
                          }}
                          className="hover:text-[var(--ink-primary)] cursor-pointer"
                        >
                          {t('metrics.collapseAll')}
                        </button>
                      </div>
                    </div>
                  )}

                  {matchingTableEntries.map((entry, idx) => {
                    const localSort = perTableSorts[entry.key];
                    return (
                      <CollapsibleTableSection
                        key={entry.key}
                        api={api}
                        projectId={projectId}
                        runs={runs}
                        selectedRunIds={selectedRunList}
                        runColorMap={runColorMap}
                        hoverRunId={hoverRunId}
                        entry={entry}
                        revision={samplesRevision}
                        expanded={expandedTables[entry.key] ?? false}
                        onToggleExpanded={() =>
                          setExpandedTables(prev => ({ ...prev, [entry.key]: !(prev[entry.key] ?? false) }))
                        }
                        defaultGroupByRun={false}
                        search={debouncedSearch}
                        searchPending={searchPending}
                        filters={sampleFilters}
                        sortBy={localSort ? localSort.field : sampleGlobalSortBy}
                        descending={localSort ? localSort.descending : sampleGlobalDescending}
                        onSortChange={(field, desc) => {
                          setPerTableSorts(prev => ({ ...prev, [entry.key]: { field, descending: desc } }));
                        }}
                        onResetSort={() => {
                          setPerTableSorts(prev => ({ ...prev, [entry.key]: { field: 'step', descending: true } }));
                        }}
                        fieldLabels={sampleFieldLabels.byField}
                        selectedRowIds={pickedSampleRowIdSet}
                        maxSelectedRows={MAX_COMPARE_SAMPLES}
                        onToggleSelectRow={handleToggleSampleRow}
                        onToggleSelectMany={handleToggleManySampleRows}
                        onClearSelectedRows={() => setPickedSampleRows({})}
                        onCompareRows={openSampleCompare}
                        onRowsSnapshot={handleTableSnapshot}
                        onInspectRun={onInspectRun}
                        canMoveUp={idx > 0}
                        canMoveDown={idx < matchingTableEntries.length - 1}
                        onMoveUp={() => moveTableBy(entry.key, -1)}
                        onMoveDown={() => moveTableBy(entry.key, 1)}
                        draggableHeader={matchingTableEntries.length > 1}
                        onHeaderDragStart={() => setDragTableKey(entry.key)}
                        onHeaderDragEnd={() => setDragTableKey(null)}
                        onSectionDrop={() => handleDropTable(entry.key)}
                      />
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            <div className="flex-1 overflow-y-auto p-4">
              {runs.length > 0 && selectedRunList.length === 0 ? (
                <div className="mx-auto mt-14 max-w-md px-6 py-8 text-center text-sm text-[var(--ink-muted)]">
                  {t('rollouts.selectRunHint')}
                </div>
              ) : !traceDataStale && !tracePage.error && items.length === 0 && !debouncedSearch && activeFilters.length === 0 && !hasDynamicFields ? (
                <div className="mx-auto mt-14 max-w-md px-6 py-8 text-center space-y-2">
                  <MessageSquareText className="mx-auto h-6 w-6 text-[var(--ink-muted)]" strokeWidth={1.5} />
                  <div className="text-sm font-medium text-[var(--ink-primary)]">
                    {zh ? '暂无轨迹记录' : 'No traces yet'}
                  </div>
                  <p className="text-xs leading-relaxed text-[var(--ink-muted)]">
                    {zh
                      ? '在训练或评测脚本中记录对话与工具调用轨迹后，将显示在此处。'
                      : 'Conversation and tool-call traces logged from your runs will appear here.'}
                  </p>
                </div>
              ) : (
                <div className="overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]" style={{ boxShadow: 'var(--shadow-card)' }}>
                  {!traceDataStale && (traceLimitNotice || (atTraceLimit && pickedTracesHereCount > 0)) && (
                    <div
                      role="status"
                      className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--accent-soft)]/50 px-4 py-1.5 text-[11px] text-[var(--ink-secondary)]"
                    >
                      <span>
                        {pickedTracesHereCount === 0
                          ? (zh
                            ? `已达对比上限（${pickedTraceList.length} / ${MAX_COMPARE_TRACES} 条轨迹：当前页 0 条，其他页 ${pickedTracesElsewhereCount} 条）。请先清空全部已选，或取消其他页的选择。`
                            : `Compare limit reached (${pickedTraceList.length} / ${MAX_COMPARE_TRACES} traces: 0 on this page, ${pickedTracesElsewhereCount} on other pages). Clear all selections or deselect traces elsewhere first.`)
                          : pickedTracesElsewhereCount > 0
                            ? (zh
                              ? `已达对比上限（${pickedTraceList.length} / ${MAX_COMPARE_TRACES} 条轨迹：当前页 ${pickedTracesHereCount} 条，其他页 ${pickedTracesElsewhereCount} 条）。再次点击表头复选框可取消本页选择，或清空全部已选。`
                              : `Compare limit reached (${pickedTraceList.length} / ${MAX_COMPARE_TRACES} traces: ${pickedTracesHereCount} on this page, ${pickedTracesElsewhereCount} on other pages). Click the header checkbox to clear this page, or clear all selections.`)
                            : (zh
                              ? `已达对比上限（${pickedTraceList.length} / ${MAX_COMPARE_TRACES} 条轨迹，均在当前页）。再次点击表头复选框可取消本页选择。`
                              : `Compare limit reached (${pickedTraceList.length} / ${MAX_COMPARE_TRACES} traces, all on this page). Click the header checkbox again to clear selections on this page.`)}
                      </span>
                      <div className="flex shrink-0 items-center gap-2">
                        {pickedTracesHereCount > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              setTraceLimitNotice(false);
                              setPickedTraceMap(prev => {
                                const next = { ...prev };
                                for (const ep of items) delete next[ep.id];
                                return next;
                              });
                            }}
                            className="font-medium text-[var(--accent)] hover:underline cursor-pointer"
                          >
                            {zh ? '取消本页选择' : 'Clear page'}
                          </button>
                        )}
                        {pickedTraceList.length > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              setTraceLimitNotice(false);
                              setPickedTraceMap({});
                            }}
                            className="text-[var(--ink-muted)] hover:text-[var(--ink-primary)] hover:underline cursor-pointer"
                          >
                            {zh ? '清空全部已选' : 'Clear all'}
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                  <div className="overflow-x-auto">
                    <table
                      className="w-full table-fixed border-collapse text-left text-xs"
                      style={traceColResize.tableStyle}
                    >
                      <TableColGroup columns={traceColSpecs} widths={traceColResize.widths} />
                      <thead>
                        <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/55 text-[11px] font-medium text-[var(--ink-muted)]">
                          <th className="overflow-hidden px-3 py-2">
                            <TriStateCheckbox
                              checked={!traceDataStale && allVisibleTracesPicked}
                              indeterminate={!traceDataStale && someVisibleTracesPicked}
                              disabled={traceDataStale || items.length === 0}
                              onChange={togglePickAllVisibleTraces}
                              ariaLabel={traceDataStale
                                ? (zh ? '加载中，暂不可选' : 'Loading; selection paused')
                                : traceHeaderWillClear
                                  ? (zh ? '取消本页已选轨迹' : 'Clear selected traces on this page')
                                  : traceHeaderBlockedByOtherPages
                                    ? (zh ? '已达对比上限，请先清空其他页已选轨迹' : 'Compare limit reached; clear selections elsewhere first')
                                    : (zh ? '勾选本页轨迹' : 'Select visible traces')}
                              title={traceDataStale
                                ? (zh ? '加载中，暂不可选' : 'Loading; selection paused')
                                : traceHeaderWillClear
                                  ? (zh ? '取消本页已选轨迹' : 'Clear selected traces on this page')
                                  : traceHeaderBlockedByOtherPages
                                    ? (zh ? '已达对比上限，请先清空其他页已选轨迹' : 'Compare limit reached; clear selections elsewhere first')
                                    : (zh ? '勾选本页轨迹' : 'Select visible traces')}
                            />
                          </th>
                          <ResizableTableHead
                            colId="sample_id"
                            resize={traceColResize}
                            className="whitespace-nowrap"
                          >
                            <button
                              type="button"
                              onClick={() => handleTraceSortHeader('sample_id')}
                              className="inline-flex max-w-full items-center gap-1 truncate hover:text-[var(--ink-primary)] cursor-pointer"
                            >
                              <span className="truncate">{sampleLabel}</span>
                              {traceSortBy === 'sample_id' && (traceDescending ? <ArrowDown className="h-3 w-3 shrink-0" /> : <ArrowUp className="h-3 w-3 shrink-0" />)}
                            </button>
                          </ResizableTableHead>
                          {visibleTraceCols.map(col => {
                            const sortKey = col.id === 'turns' ? 'num_turns' : col.id;
                            const isRight = col.id === 'step' || col.id === 'reward' || col.id === 'turns' || col.id.startsWith('reward_components.') || col.id.startsWith('scores.');
                            return (
                              <ResizableTableHead
                                key={col.id}
                                colId={col.id}
                                resize={traceColResize}
                                align={isRight ? 'right' : 'left'}
                                className="whitespace-nowrap"
                                title={col.title ?? col.label}
                              >
                                <button
                                  type="button"
                                  disabled={col.disabled}
                                  onClick={() => handleTraceSortHeader(col.id)}
                                  className="inline-flex max-w-full items-center gap-1 truncate font-mono-num hover:text-[var(--ink-primary)] cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
                                >
                                  <span className="truncate whitespace-pre">{col.label}</span>
                                  {traceSortBy === sortKey && (traceDescending ? <ArrowDown className="h-3 w-3 shrink-0" /> : <ArrowUp className="h-3 w-3 shrink-0" />)}
                                </button>
                              </ResizableTableHead>
                            );
                          })}
                          <TableSpacerHead />
                        </tr>
                      </thead>
                      <tbody ref={traceTbodyRef} className="divide-y divide-[var(--border-subtle)]">
                        {traceDataStale && tracePage.error ? (
                          <tr>
                            <td colSpan={visibleTraceCols.length + 3} className="p-0">
                              <div className="sticky left-0 w-fit px-6 py-8 text-xs text-[var(--ink-muted)]">
                                {zh ? '当前轨迹查询加载失败，请调整筛选条件、切换排序列或重试。' : 'Failed to load traces for this query. Adjust filters, change sort column, or retry.'}
                              </div>
                            </td>
                          </tr>
                        ) : (traceDataStale || (loading && items.length === 0)) ? (() => {
                          const traceMinHeight = traceDataStale ? lastTraceTbodyHeightRef.current : 0;
                          const traceLoadingLabel = traceSameQueryLoaded && offset > 0
                            ? (zh ? `正在加载第 ${currentPage} 页…` : `Loading page ${currentPage}…`)
                            : (zh ? '正在加载轨迹…' : 'Loading traces…');
                          return (
                            <tr>
                              <td colSpan={visibleTraceCols.length + 3} className="p-0">
                                <div
                                  className="sticky left-0 flex w-full max-w-[min(100vw,64rem)] flex-col justify-between gap-4 p-4"
                                  style={traceMinHeight > 0 ? { minHeight: `${traceMinHeight}px` } : undefined}
                                  role="status"
                                  aria-busy="true"
                                >
                                  <div className="space-y-2">
                                    <div className="text-[11px] text-[var(--ink-muted)]">{traceLoadingLabel}</div>
                                    {[1, 2, 3, 4, 5].map(i => (
                                      <div key={i} className="h-12 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
                                    ))}
                                  </div>
                                  {traceMinHeight > 320 && (
                                    <div className="space-y-2">
                                      {[1, 2].map(i => (
                                        <div key={i} className="h-12 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
                                      ))}
                                      <div className="text-[11px] text-[var(--ink-muted)]">{traceLoadingLabel}</div>
                                    </div>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })() : items.length === 0 ? (
                          <tr>
                            <td colSpan={visibleTraceCols.length + 3} className="p-0">
                              <div className="sticky left-0 w-fit px-6 py-8 text-xs text-[var(--ink-muted)]">
                                {zh ? '没有匹配的轨迹' : 'No matching traces'}
                              </div>
                            </td>
                          </tr>
                        ) : items.map(ep => {
                          const isOpened = openTraceId === ep.id;
                          const isPicked = pickedTraceIdSet.has(ep.id);
                          const dimmed = hoverRunId !== null && hoverRunId !== ep.run_id;
                          const meta = runMetaMap.get(ep.run_id) ?? { label: ep.run_id, color: '#2563eb' };

                          return (
                            <tr
                              key={ep.id}
                              onClick={() => setOpenTraceId(ep.id)}
                              className={cn(
                                'cursor-pointer transition-all',
                                isOpened
                                  ? 'bg-[var(--bg-subtle)]/75'
                                  : isPicked
                                  ? 'bg-[var(--accent-soft)]/25 hover:bg-[var(--accent-soft)]/35'
                                  : 'hover:bg-[var(--bg-hover)]/60',
                                dimmed && 'opacity-35',
                              )}
                            >
                              <td className="overflow-hidden px-3 py-2.5" onClick={e => e.stopPropagation()}>
                                <input
                                  type="checkbox"
                                  checked={isPicked}
                                  onChange={() => togglePickTrace(ep)}
                                  aria-label={zh ? '勾选轨迹用于对比' : 'Select trace to compare'}
                                  className="accent-[var(--accent)] cursor-pointer"
                                />
                              </td>
                              <td
                                className="overflow-hidden px-3 py-2.5"
                                title={ep.sampling_group ? `${ep.sample_id} · ${ep.sampling_group}` : ep.sample_id}
                              >
                                <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
                                  <span className="min-w-0 truncate font-mono-num font-medium text-[var(--ink-primary)]">{ep.sample_id}</span>
                                  {ep.sampling_group && (
                                    <span className="min-w-0 max-w-[60%] truncate rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-num text-[10px] text-[var(--ink-muted)]">
                                      {ep.sampling_group}
                                    </span>
                                  )}
                                </div>
                              </td>
                              {visibleTraceCols.map(col => {
                                if (col.id === 'run_id') {
                                  return (
                                    <td key={col.id} className="overflow-hidden whitespace-nowrap px-3 py-2.5" title={meta.label}>
                                      <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
                                        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: meta.color }} />
                                        <span className="min-w-0 flex-1 truncate font-mono-num text-[11.5px] text-[var(--ink-secondary)]">{meta.label}</span>
                                      </div>
                                    </td>
                                  );
                                }
                                if (col.id === 'step') {
                                  return <td key={col.id} className="overflow-hidden truncate whitespace-nowrap px-3 py-2.5 text-right font-mono-num text-[var(--ink-secondary)]">{ep.step}</td>;
                                }
                                if (col.id === 'reward') {
                                  return (
                                    <td key={col.id} className="overflow-hidden truncate whitespace-nowrap px-3 py-2.5 text-right font-mono-num font-semibold text-[var(--ink-primary)]">
                                      {ep.reward !== null ? formatCompactNumber(ep.reward, 3) : '—'}
                                    </td>
                                  );
                                }
                                if (col.id === 'status') {
                                  return (
                                    <td key={col.id} className="overflow-hidden whitespace-nowrap px-3 py-2.5">
                                      <Badge variant={ep.status === 'normal' ? 'ok' : ep.status === 'error' ? 'err' : 'warn'}>
                                        {statusLabel(ep.status)}
                                      </Badge>
                                    </td>
                                  );
                                }
                                if (col.id === 'turns') {
                                  return (
                                    <td key={col.id} className="overflow-hidden truncate whitespace-nowrap px-3 py-2.5 text-right font-mono-num text-[11px] text-[var(--ink-muted)]">
                                      {zh ? `${ep.num_turns} 轮 · ${formatCompactNumber(ep.num_tokens, 0)}` : `${ep.num_turns}t · ${formatCompactNumber(ep.num_tokens, 0)}`}
                                    </td>
                                  );
                                }
                                if (col.id === 'split') {
                                  return <td key={col.id} className="overflow-hidden truncate whitespace-nowrap px-3 py-2.5 font-mono-num text-[var(--ink-secondary)]">{ep.split || '—'}</td>;
                                }
                                const dynVal = readTraceCellValue(ep, col.id);
                                const dynText = dynVal === null ? '—' : typeof dynVal === 'number' ? formatCompactNumber(dynVal, 3) : String(dynVal);
                                return (
                                  <td
                                    key={col.id}
                                    className="overflow-hidden truncate whitespace-nowrap px-3 py-2.5 text-right font-mono-num text-[var(--ink-primary)]"
                                    title={dynVal !== null ? String(dynVal) : undefined}
                                  >
                                    {dynText}
                                  </td>
                                );
                              })}
                              <TableSpacerCell />
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  {traceSameQueryLoaded && total > PAGE_SIZE && (
                    <TablePagination
                      currentPage={currentPage}
                      pageCount={pageCount}
                      total={total}
                      onPageChange={p => setOffset((p - 1) * PAGE_SIZE)}
                    />
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* Run Compare Dialog */}
      <RunCompareDialog
        api={api}
        projectId={projectId}
        runs={runs}
        catalog={catalog}
        theme={theme}
        open={compareRunsOpen}
        onOpenChange={setCompareRunsOpen}
        initialLeftId={compareRunsInitial?.[0]}
        initialRightId={compareRunsInitial?.[1]}
      />

      {/* Direct Full Trace Dialog on Row Click (no top-right X button) */}
      <Dialog
        open={openTraceId !== null}
        onOpenChange={open => {
          if (!open) {
            setOpenTraceId(null);
            setDetailError(null);
          }
        }}
      >
        <DialogContent className="flex h-[88vh] max-w-5xl flex-col overflow-hidden p-0">
          <DialogHeader className="sr-only">
            <DialogTitle>{openedDetail?.sample_id ?? (zh ? '轨迹详情' : 'Trace Details')}</DialogTitle>
            <DialogDescription>
              {zh ? '对话内容、工具调用与 Token 数值流' : 'Conversation, tool calls, and token streams'}
            </DialogDescription>
          </DialogHeader>
          {detailLoadingId === openTraceId && !openedDetail ? (
            <div className="flex flex-1 items-center justify-center p-10 text-xs text-[var(--ink-muted)]">
              {zh ? '正在加载轨迹…' : 'Loading trace…'}
            </div>
          ) : openedDetail ? (
            <TraceInspector
              api={api}
              projectId={projectId}
              detail={openedDetail}
              runLabel={runMetaMap.get(openedDetail.run_id)?.label ?? openedDetail.run_id}
              runDotColor={runMetaMap.get(openedDetail.run_id)?.color ?? '#2563eb'}
              defaultSystemExpanded={defaultSystemExpanded}
              onInspectRun={rid => {
                setOpenTraceId(null);
                onInspectRun(rid);
              }}
              onOpenedInTab={() => setOpenTraceId(null)}
            />
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-10 text-center text-xs">
              <div
                className="max-w-md break-words rounded-lg px-4 py-2.5"
                style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}
              >
                {detailError ?? (zh ? '无法加载轨迹详情。' : 'Unable to load trace details.')}
              </div>
              {openTraceId && (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 gap-1.5 px-3 text-xs"
                  onClick={() => setDetailRetrySeq(s => s + 1)}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>{zh ? '重试' : 'Retry'}</span>
                </Button>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Row-Centric Side-by-Side Trace Comparison Dialog */}
      <TraceRowsCompareDialog
        api={api}
        projectId={projectId}
        open={traceCompareOpen}
        onOpenChange={setTraceCompareOpen}
        episodes={compareTraceEpisodes}
        detailCache={detailCache}
        onLoadedDetail={cacheDetail}
        runMetaMap={runMetaMap}
        onRemoveEpisode={id => {
          setCompareTraceIds(prev => prev.filter(item => item !== id));
          setPickedTraceMap(prev => {
            const next = { ...prev };
            delete next[id];
            return next;
          });
        }}
      />

      {/* Row-Centric Side-by-Side Sample Rows Comparison Dialog */}
      <SampleRowsCompareDialog
        api={api}
        projectId={projectId}
        open={compareSampleState !== null}
        onOpenChange={open => { if (!open) setCompareSampleState(null); }}
        title={compareSampleState?.title ?? ''}
        rows={compareSampleState?.rows ?? []}
        runMetaMap={runMetaMap}
        onRemoveRow={id => {
          setCompareSampleState(prev => {
            if (!prev) return null;
            const nextRows = prev.rows.filter(r => r.id !== id);
            return nextRows.length > 0 ? { ...prev, rows: nextRows } : null;
          });
          setPickedSampleRows(prev => {
            const next = { ...prev };
            delete next[id];
            return next;
          });
        }}
      />
    </div>
  );
}
