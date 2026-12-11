import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown, ArrowUp, ArrowUpDown, Check, ChevronDown, ChevronLeft, ChevronRight,
  Database, Eye, EyeOff, Filter, Focus, FolderPlus, GitCompare, GripVertical, Info,
  Layers, List, MoreHorizontal, Pencil, Pin, Plus, RotateCcw, Search, Table2, Trash2, Users, X,
} from 'lucide-react';
import type { Api, Run, RunGroup } from '../../lib/api';
import {
  filterAndSortRuns, groupExplorerRuns, middleTruncate,
  parseGroupByFields, reorderItems, serializeGroupByFields,
  type ExplorerFilterOp, type ExplorerFilterRule, type ExplorerSortRule,
} from '../../lib/runExplorer';
import { extractRunColumns } from '../../lib/panelBank';
import { SERIES_PALETTE, runColor } from '../../lib/colors';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { Select } from '../../components/ui/select';
import { RunTable } from './RunTable';

const INNER_GROUP_PAGE_SIZE = 10;
const PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const;
const MAX_FIELD_DROPDOWN_ITEMS = 50;
const DEFAULT_SIDEBAR_WIDTH = 284;
const MIN_SIDEBAR_WIDTH = 228;
const MAX_SIDEBAR_WIDTH = 480;
const DEFAULT_SORT_RULES: ExplorerSortRule[] = [{ field: 'last_timestamp', dir: 'desc' }];

function groupSourceOf(group: RunGroup): 'recorded' | 'manual' {
  if (group.source === 'recorded' || group.source === 'manual') return group.source;
  const metaSrc = group.meta?.source;
  if (metaSrc === 'recorded' || metaSrc === 'manual') return metaSrc;
  return 'manual';
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

interface FieldChoice {
  value: string;
  label: string;
  category?: 'builtin' | 'config' | 'summary';
}

function SearchableFieldDropdown({
  value,
  options,
  onChange,
  searchPlaceholder,
  moreHint,
}: {
  value: string;
  options: FieldChoice[];
  onChange: (next: string) => void;
  searchPlaceholder: string;
  moreHint: (n: number) => string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');

  const currentLabel = useMemo(
    () => options.find(o => o.value === value)?.label ?? value,
    [options, value],
  );

  const { visible, truncated } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matched = q
      ? options.filter(
          o => o.label.toLowerCase().includes(q) || o.value.toLowerCase().includes(q),
        )
      : options;
    return {
      visible: matched.slice(0, MAX_FIELD_DROPDOWN_ITEMS),
      truncated: matched.length > MAX_FIELD_DROPDOWN_ITEMS,
    };
  }, [options, query]);

  return (
    <Popover
      open={open}
      onOpenChange={next => {
        setOpen(next);
        if (!next) setQuery('');
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex h-7 min-w-0 flex-1 items-center justify-between gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-left text-xs text-[var(--ink-primary)] hover:border-[var(--border-strong)] cursor-pointer"
          title={currentLabel}
        >
          <span className="truncate font-mono-num">{currentLabel}</span>
          <ChevronDown className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-1.5 text-xs">
        <div className="mb-1.5 flex items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2 py-1">
          <Search className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
          <input
            type="text"
            autoFocus
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder={searchPlaceholder}
            className="min-w-0 flex-1 bg-transparent text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
        <div className="max-h-56 space-y-0.5 overflow-y-auto pr-0.5">
          {visible.map(opt => (
            <button
              key={opt.value}
              type="button"
              onClick={() => {
                onChange(opt.value);
                setOpen(false);
                setQuery('');
              }}
              className={cn(
                'flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors cursor-pointer',
                opt.value === value
                  ? 'bg-[var(--accent-soft)] font-medium text-[var(--accent)]'
                  : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
              )}
              title={opt.label}
            >
              <span className="truncate font-mono-num">{opt.label}</span>
              {opt.value === value && <Check className="h-3 w-3 shrink-0" />}
            </button>
          ))}
          {visible.length === 0 && (
            <div className="px-2 py-3 text-center text-[11px] text-[var(--ink-muted)]">—</div>
          )}
          {truncated && (
            <div className="border-t border-[var(--border-subtle)] px-2 py-1.5 text-[10.5px] text-[var(--ink-muted)]">
              {moreHint(MAX_FIELD_DROPDOWN_ITEMS)}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export interface RunExplorerSidebarProps {
  api: Api;
  projectId: string;
  runs: Run[];
  groups: RunGroup[];
  revision: number;
  activeGroupId: string | null;
  selectedRunIds: Set<string>;
  runColorMap: Map<string, string>;
  viewMode: 'explorer' | 'full-table';
  onChangeViewMode: (mode: 'explorer' | 'full-table') => void;
  onSelectGroup: (groupId: string | null) => void;
  onToggleRun: (runId: string) => void;
  onSetSelectedRunIds: (ids: Set<string>) => void;
  onInspectRun: (runId: string) => void;
  onHoverRun?: (runId: string | null) => void;
  onOpenCompare: (initialPair: [string, string]) => void;
  onGroupsChanged?: () => void;
  /** Optional controlled Group By field (single field or JSON array for multi-level grouping) */
  runGroupBy?: string;
  onChangeRunGroupBy?: (field: string) => void;
  /** Optional controlled pinned runs (persisted in workspace layout) */
  pinnedRunIds?: Set<string>;
  onTogglePinRun?: (runId: string) => void;
  /** Optional custom per-run hex colors (persisted in workspace layout) */
  customRunColors?: Record<string, string>;
  onChangeRunColor?: (runId: string, color: string | null) => void;
  /** Optional colors assigned to active Group By categories */
  groupColorMap?: Map<string, string>;
  /** Optional controlled sidebar width shared across Workspace tabs */
  sidebarWidth?: number;
  onChangeSidebarWidth?: (width: number) => void;
  /** Reports the sidebar's active ordered run IDs so chart maxRuns matches sidebar order */
  onOrderedRunIdsChange?: (orderedIds: string[]) => void;
}

export const RunExplorerSidebar = memo(function RunExplorerSidebar({
  api,
  projectId,
  runs,
  groups,
  revision,
  activeGroupId,
  selectedRunIds,
  runColorMap,
  viewMode,
  onChangeViewMode,
  onSelectGroup,
  onToggleRun,
  onSetSelectedRunIds,
  onInspectRun,
  onHoverRun,
  onOpenCompare,
  onGroupsChanged,
  runGroupBy: controlledGroupBy,
  onChangeRunGroupBy,
  pinnedRunIds: controlledPinnedRunIds,
  onTogglePinRun,
  customRunColors,
  onChangeRunColor,
  groupColorMap,
  sidebarWidth: controlledSidebarWidth,
  onChangeSidebarWidth,
  onOrderedRunIdsChange,
}: RunExplorerSidebarProps) {
  const { t } = useI18n();
  const [internalSidebarWidth, setInternalSidebarWidth] = useState(DEFAULT_SIDEBAR_WIDTH);
  const sidebarWidth = controlledSidebarWidth ?? internalSidebarWidth;
  const setSidebarWidth = (next: number) => {
    if (onChangeSidebarWidth) onChangeSidebarWidth(next);
    else setInternalSidebarWidth(next);
  };
  const setSidebarWidthRef = useRef(setSidebarWidth);
  setSidebarWidthRef.current = setSidebarWidth;
  const resizingRef = useRef<{ startX: number; startW: number } | null>(null);

  const [runSearch, setRunSearch] = useState('');
  const [runRegex, setRunRegex] = useState(false);
  const [runFilters, setRunFilters] = useState<ExplorerFilterRule[]>([]);
  const [filterFieldDraft, setFilterFieldDraft] = useState('status');
  const [filterOpDraft, setFilterOpDraft] = useState<ExplorerFilterOp>('eq');
  const [filterValDraft, setFilterValDraft] = useState('');
  const [internalGroupBy, setInternalGroupBy] = useState('');
  const [groupFieldSearch, setGroupFieldSearch] = useState('');
  const [dragGroupField, setDragGroupField] = useState<string | null>(null);
  const [sortRules, setSortRules] = useState<ExplorerSortRule[]>(DEFAULT_SORT_RULES);
  const [internalPinnedRunIds, setInternalPinnedRunIds] = useState<Set<string>>(() => new Set());
  const [hideManuallyHidden, setHideManuallyHidden] = useState(false);
  const [hideEmptyRuns, setHideEmptyRuns] = useState(false);

  // Two-tier W&B pagination: outer page (groups when grouped, unpinned runs when ungrouped) + inner group pages
  const [outerPage, setOuterPage] = useState(0);
  const [outerPageSize, setOuterPageSize] = useState<number>(20);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const [innerGroupPages, setInnerGroupPages] = useState<Record<string, number>>({});
  const preSoloSelectionRef = useRef<Set<string> | null>(null);

  // Manual Group Create / Edit Dialog state
  const [groupEditor, setGroupEditor] = useState<{
    mode: 'create' | 'edit';
    groupId?: string;
    name: string;
    replicateKey: string;
    memberIds: Set<string>;
    originalMemberIds: Set<string>;
    runFilter: string;
    saving: boolean;
    error: string | null;
  } | null>(null);
  const [deleteConfirmGroup, setDeleteConfirmGroup] = useState<RunGroup | null>(null);
  const [groupActionBusy, setGroupActionBusy] = useState(false);
  const [quickGroupNameByRun, setQuickGroupNameByRun] = useState<Record<string, string>>({});

  const runGroupBy = controlledGroupBy !== undefined ? controlledGroupBy : internalGroupBy;
  const groupByFields = useMemo(() => parseGroupByFields(runGroupBy), [runGroupBy]);
  const isGrouped = groupByFields.length > 0;

  const setGroupByFields = (nextFields: string[]) => {
    const serialized = serializeGroupByFields(nextFields);
    if (onChangeRunGroupBy) onChangeRunGroupBy(serialized);
    else setInternalGroupBy(serialized);
    setOuterPage(0);
    setInnerGroupPages({});
  };

  const pinnedRunIds = controlledPinnedRunIds ?? internalPinnedRunIds;

  // Reset pagination & expand state cleanly when switching project or active group scope
  useEffect(() => {
    setOuterPage(0);
    setInnerGroupPages({});
  }, [projectId, activeGroupId, runGroupBy]);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const drag = resizingRef.current;
      if (!drag) return;
      const next = Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, drag.startW + (e.clientX - drag.startX)));
      setSidebarWidthRef.current(next);
    };
    const onUp = () => {
      if (!resizingRef.current) return;
      resizingRef.current = null;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  const activeGroup = useMemo(
    () => (activeGroupId ? groups.find(g => g.id === activeGroupId) ?? null : null),
    [activeGroupId, groups],
  );

  const activeGroupRunIdSet = useMemo(
    () => (activeGroup ? new Set(activeGroup.runs) : null),
    [activeGroup],
  );

  const groupNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of groups) map.set(g.id, g.name);
    return map;
  }, [groups]);

  const groupByNameMap = useMemo(() => {
    const map = new Map<string, RunGroup>();
    for (const g of groups) map.set(g.name, g);
    return map;
  }, [groups]);

  const manualGroups = useMemo(
    () => groups.filter(g => groupSourceOf(g) === 'manual'),
    [groups],
  );

  const { configCols, summaryCols } = useMemo(() => extractRunColumns(runs), [runs]);

  const scopedRuns = useMemo(
    () => (activeGroupRunIdSet ? runs.filter(r => activeGroupRunIdSet.has(r.id)) : runs),
    [runs, activeGroupRunIdSet],
  );

  const emptyRunCount = useMemo(
    () => scopedRuns.reduce((acc, r) => acc + ((r.row_count ?? 0) === 0 ? 1 : 0), 0),
    [scopedRuns],
  );

  const filteredRuns = useMemo(
    () =>
      filterAndSortRuns(runs, {
        search: runSearch,
        regex: runRegex,
        filters: runFilters,
        sortBy: sortRules[0]?.field ?? 'last_timestamp',
        sortDir: sortRules[0]?.dir ?? 'desc',
        sortRules,
        groupBy: runGroupBy,
        pinnedIds: pinnedRunIds,
        activeGroupRunIds: activeGroupRunIdSet,
        groupNameMap,
        hideEmptyRuns,
        hideManuallyHidden,
        selectedRunIds,
      }),
    [
      runs,
      runSearch,
      runRegex,
      runFilters,
      sortRules,
      runGroupBy,
      pinnedRunIds,
      activeGroupRunIdSet,
      groupNameMap,
      hideEmptyRuns,
      hideManuallyHidden,
      selectedRunIds,
    ],
  );

  const allGroupedRuns = useMemo(
    () => groupExplorerRuns(filteredRuns, groupByFields, groupNameMap, sortRules),
    [filteredRuns, groupByFields, groupNameMap, sortRules],
  );

  const allGroupedRunsMap = useMemo(() => {
    const map = new Map<string, Run[]>();
    if (!isGrouped) return map;
    for (const [label, list] of allGroupedRuns) {
      if (label !== null) map.set(label, list);
    }
    return map;
  }, [allGroupedRuns, isGrouped]);

  // Default group expansion: if <= 5 groups, expand all; if > 5 groups (like cm-ssl 52 groups), collapse all just like W&B
  const groupInitSigRef = useRef<string>('');
  useEffect(() => {
    if (!isGrouped) {
      groupInitSigRef.current = '';
      return;
    }
    const sig = `${projectId}\u0000${runGroupBy}\u0000${activeGroupId ?? ''}`;
    if (groupInitSigRef.current === sig) return;
    groupInitSigRef.current = sig;
    if (allGroupedRuns.length <= 5) {
      setExpandedGroups(new Set(allGroupedRuns.map(([lbl]) => lbl ?? '')));
    } else {
      setExpandedGroups(new Set());
    }
    // Match W&B: default outer page size to 50 when many groups exist so all groups are scannable
    if (allGroupedRuns.length > 20) {
      setOuterPageSize(prev => (prev < 50 ? 50 : prev));
    }
  }, [isGrouped, projectId, runGroupBy, activeGroupId, allGroupedRuns]);

  // Ordered display run IDs (reported up to RunsView so chart maxRuns matches sidebar order!)
  const orderedRunIds = useMemo(() => {
    if (!isGrouped) return filteredRuns.map(r => r.id);
    const out: string[] = [];
    for (const [, list] of allGroupedRuns) {
      for (const r of list) out.push(r.id);
    }
    return out;
  }, [isGrouped, filteredRuns, allGroupedRuns]);

  const orderedRunIdsKey = useMemo(() => orderedRunIds.join('\u0001'), [orderedRunIds]);
  const lastReportedOrderRef = useRef<string>('');
  useEffect(() => {
    if (!onOrderedRunIdsChange) return;
    if (lastReportedOrderRef.current === orderedRunIdsKey) return;
    lastReportedOrderRef.current = orderedRunIdsKey;
    onOrderedRunIdsChange(orderedRunIds);
  }, [onOrderedRunIdsChange, orderedRunIds, orderedRunIdsKey]);

  // Ungrouped mode splits pinned runs above the paginated unpinned list (W&B pattern)
  const { pinnedUngroupedRuns, unpinnedUngroupedRuns } = useMemo(() => {
    if (isGrouped) return { pinnedUngroupedRuns: [] as Run[], unpinnedUngroupedRuns: [] as Run[] };
    const pinned: Run[] = [];
    const rest: Run[] = [];
    for (const r of filteredRuns) {
      if (pinnedRunIds.has(r.id)) pinned.push(r);
      else rest.push(r);
    }
    return { pinnedUngroupedRuns: pinned, unpinnedUngroupedRuns: rest };
  }, [isGrouped, filteredRuns, pinnedRunIds]);

  const outerTotal = isGrouped ? allGroupedRuns.length : unpinnedUngroupedRuns.length;
  const totalOuterPages = Math.max(1, Math.ceil(outerTotal / outerPageSize));
  const safeOuterPage = Math.min(outerPage, totalOuterPages - 1);

  const pagedGroups = useMemo(
    () =>
      isGrouped
        ? allGroupedRuns.slice(safeOuterPage * outerPageSize, (safeOuterPage + 1) * outerPageSize)
        : [],
    [isGrouped, allGroupedRuns, safeOuterPage, outerPageSize],
  );

  const pagedUnpinnedRuns = useMemo(
    () =>
      !isGrouped
        ? unpinnedUngroupedRuns.slice(safeOuterPage * outerPageSize, (safeOuterPage + 1) * outerPageSize)
        : [],
    [isGrouped, unpinnedUngroupedRuns, safeOuterPage, outerPageSize],
  );

  const selectedInScopeCount = useMemo(
    () => scopedRuns.reduce((acc, r) => acc + (selectedRunIds.has(r.id) ? 1 : 0), 0),
    [scopedRuns, selectedRunIds],
  );

  const selectedRunList = useMemo(
    () => scopedRuns.filter(r => selectedRunIds.has(r.id)).map(r => r.id),
    [scopedRuns, selectedRunIds],
  );

  const shownVisibleCount = useMemo(
    () => filteredRuns.reduce((acc, r) => acc + (selectedRunIds.has(r.id) ? 1 : 0), 0),
    [filteredRuns, selectedRunIds],
  );
  const allShownSelected = filteredRuns.length > 0 && shownVisibleCount === filteredRuns.length;
  const someShownSelected = shownVisibleCount > 0;

  const isCustomSort = useMemo(() => {
    if (sortRules.length !== 1) return true;
    return sortRules[0].field !== 'last_timestamp' || sortRules[0].dir !== 'desc';
  }, [sortRules]);

  const fieldLabelFor = (field: string): string => {
    if (field === 'groups') return t('runs.fieldGroup');
    if (field === 'last_timestamp') return t('runs.fieldRecent');
    if (field === 'name') return t('runs.fieldName');
    if (field === 'last_step') return t('runs.fieldStep');
    if (field === 'row_count') return t('runs.fieldRowCount');
    if (field === 'status') return t('runs.fieldStatus');
    if (field === 'tags') return t('runs.fieldTags');
    return field.replace(/^config\./, '');
  };

  const filterFields = useMemo<FieldChoice[]>(
    () => [
      { value: 'status', label: t('runs.fieldStatus'), category: 'builtin' },
      { value: 'name', label: t('runs.fieldName'), category: 'builtin' },
      { value: 'groups', label: t('runs.fieldGroup'), category: 'builtin' },
      { value: 'tags', label: t('runs.fieldTags'), category: 'builtin' },
      { value: 'row_count', label: t('runs.fieldRowCount'), category: 'builtin' },
      { value: 'last_step', label: t('runs.fieldStep'), category: 'builtin' },
      ...configCols.map(c => ({ value: c.path, label: c.path, category: 'config' as const })),
      ...summaryCols.map(c => ({ value: c.path, label: c.path, category: 'summary' as const })),
    ],
    [configCols, summaryCols, t],
  );

  const groupFields = useMemo<FieldChoice[]>(
    () => [
      { value: 'groups', label: t('runs.fieldGroup'), category: 'builtin' },
      { value: 'status', label: t('runs.fieldStatus'), category: 'builtin' },
      { value: 'tags', label: t('runs.fieldTags'), category: 'builtin' },
      { value: 'name', label: t('runs.fieldName'), category: 'builtin' },
      { value: 'last_step', label: t('runs.fieldStep'), category: 'builtin' },
      ...configCols.map(c => ({ value: c.path, label: c.key, category: 'config' as const })),
      ...summaryCols.map(c => ({ value: c.path, label: c.path, category: 'summary' as const })),
    ],
    [configCols, summaryCols, t],
  );

  const filteredGroupFields = useMemo(() => {
    const q = groupFieldSearch.trim().toLowerCase();
    const matched = q
      ? groupFields.filter(
          f => f.label.toLowerCase().includes(q) || f.value.toLowerCase().includes(q),
        )
      : groupFields;
    return {
      items: matched.slice(0, MAX_FIELD_DROPDOWN_ITEMS),
      truncated: matched.length > MAX_FIELD_DROPDOWN_ITEMS,
    };
  }, [groupFields, groupFieldSearch]);

  const sortFields = useMemo<FieldChoice[]>(
    () => [
      { value: 'last_timestamp', label: t('runs.fieldRecent'), category: 'builtin' },
      { value: 'name', label: t('runs.fieldName'), category: 'builtin' },
      { value: 'last_step', label: t('runs.fieldStep'), category: 'builtin' },
      { value: 'row_count', label: t('runs.fieldRowCount'), category: 'builtin' },
      { value: 'status', label: t('runs.fieldStatus'), category: 'builtin' },
      { value: 'groups', label: t('runs.fieldGroup'), category: 'builtin' },
      ...summaryCols.map(c => ({ value: c.path, label: c.path, category: 'summary' as const })),
      ...configCols.map(c => ({ value: c.path, label: c.path, category: 'config' as const })),
    ],
    [configCols, summaryCols, t],
  );

  function togglePinRun(id: string) {
    if (onTogglePinRun) {
      onTogglePinRun(id);
      return;
    }
    setInternalPinnedRunIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function handleToggleSoloRun(runId: string) {
    const scopeList = scopedRuns;
    const isCurrentlySolo = scopeList.length > 1 && selectedRunIds.size === 1 && selectedRunIds.has(runId);
    if (isCurrentlySolo) {
      const validIds = new Set(scopeList.map(r => r.id));
      const saved = preSoloSelectionRef.current
        ? [...preSoloSelectionRef.current].filter(id => validIds.has(id))
        : [];
      preSoloSelectionRef.current = null;
      if (saved.length > 1) {
        onSetSelectedRunIds(new Set(saved));
      } else {
        onSetSelectedRunIds(new Set(scopeList.map(r => r.id)));
      }
      return;
    }
    if (selectedRunIds.size > 1) {
      preSoloSelectionRef.current = new Set(selectedRunIds);
    }
    onSetSelectedRunIds(new Set([runId]));
  }

  // Header eye: if ANY shown run is visible, hide all shown runs; if NONE are visible, show all shown runs.
  function toggleAllFilteredRuns() {
    const next = new Set(selectedRunIds);
    if (someShownSelected) {
      for (const r of filteredRuns) next.delete(r.id);
    } else {
      for (const r of filteredRuns) next.add(r.id);
    }
    onSetSelectedRunIds(next);
  }

  function makeAllShownVisible() {
    const next = new Set(selectedRunIds);
    for (const r of scopedRuns) next.add(r.id);
    onSetSelectedRunIds(next);
  }

  function makeAllShownHidden() {
    const next = new Set(selectedRunIds);
    for (const r of scopedRuns) next.delete(r.id);
    onSetSelectedRunIds(next);
  }

  function toggleGroupRuns(grpLabel: string) {
    const members = allGroupedRunsMap.get(grpLabel) ?? [];
    if (members.length === 0) return;
    const anyVis = members.some(r => selectedRunIds.has(r.id));
    const next = new Set(selectedRunIds);
    if (anyVis) {
      for (const r of members) next.delete(r.id);
    } else {
      for (const r of members) next.add(r.id);
    }
    onSetSelectedRunIds(next);
  }

  function toggleGroupExpanded(grpLabel: string) {
    setExpandedGroups(prev => {
      const next = new Set(prev);
      if (next.has(grpLabel)) next.delete(grpLabel);
      else next.add(grpLabel);
      return next;
    });
  }

  function handleAddFilterRule() {
    if (!filterFieldDraft || !filterValDraft.trim()) return;
    setRunFilters(prev => [
      ...prev,
      {
        id: `f-${Date.now().toString(36)}`,
        field: filterFieldDraft,
        op: filterOpDraft,
        value: filterValDraft.trim(),
      },
    ]);
    setFilterValDraft('');
    setOuterPage(0);
  }

  function handleToggleGroupField(field: string) {
    if (groupByFields.includes(field)) {
      setGroupByFields(groupByFields.filter(f => f !== field));
    } else {
      setGroupByFields([...groupByFields, field]);
    }
  }

  function handleUpdateSortRule(index: number, patch: Partial<ExplorerSortRule>) {
    setSortRules(prev => prev.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)));
    setOuterPage(0);
  }

  function handleAddSortRule() {
    const used = new Set(sortRules.map(r => r.field));
    const nextField = sortFields.find(f => !used.has(f.value))?.value ?? 'name';
    setSortRules(prev => [...prev, { field: nextField, dir: nextField === 'name' ? 'asc' : 'desc' }]);
    setOuterPage(0);
  }

  function handleRemoveSortRule(index: number) {
    setSortRules(prev => (prev.length <= 1 ? DEFAULT_SORT_RULES : prev.filter((_, i) => i !== index)));
    setOuterPage(0);
  }

  function openCreateManualGroup(initialRunIds?: Iterable<string>) {
    const initial = new Set(initialRunIds ?? selectedRunList);
    setGroupEditor({
      mode: 'create',
      name: '',
      replicateKey: '',
      memberIds: initial,
      originalMemberIds: new Set(),
      runFilter: '',
      saving: false,
      error: null,
    });
  }

  function openEditManualGroup(group: RunGroup) {
    const members = new Set(group.runs);
    setGroupEditor({
      mode: 'edit',
      groupId: group.id,
      name: group.name,
      replicateKey: group.replicate_key ?? '',
      memberIds: new Set(members),
      originalMemberIds: members,
      runFilter: '',
      saving: false,
      error: null,
    });
  }

  async function handleSaveGroupEditor(event: React.FormEvent) {
    event.preventDefault();
    if (!groupEditor || !groupEditor.name.trim()) return;
    setGroupEditor(prev => (prev ? { ...prev, saving: true, error: null } : null));
    try {
      const saved = await api.saveGroup(projectId, {
        ...(groupEditor.groupId ? { id: groupEditor.groupId } : {}),
        name: groupEditor.name.trim(),
        replicate_key: groupEditor.replicateKey.trim() || null,
        meta: { source: 'manual' },
      });
      const toAdd = [...groupEditor.memberIds].filter(id => !groupEditor.originalMemberIds.has(id));
      const toRemove = [...groupEditor.originalMemberIds].filter(id => !groupEditor.memberIds.has(id));
      if (toAdd.length > 0 || toRemove.length > 0) {
        await api.updateGroupRuns(projectId, saved.id, { add: toAdd, remove: toRemove });
      }
      setGroupEditor(null);
      onGroupsChanged?.();
      if (groupEditor.mode === 'create' && !groupByFields.includes('groups')) {
        setGroupByFields(['groups']);
      }
    } catch (err) {
      setGroupEditor(prev =>
        prev
          ? {
              ...prev,
              saving: false,
              error: err instanceof Error ? err.message : 'Failed to save group',
            }
          : null,
      );
    }
  }

  async function handleConfirmDeleteGroup() {
    if (!deleteConfirmGroup) return;
    setGroupActionBusy(true);
    try {
      await api.deleteGroup(projectId, deleteConfirmGroup.id);
      if (activeGroupId === deleteConfirmGroup.id) {
        onSelectGroup(null);
      }
      setDeleteConfirmGroup(null);
      onGroupsChanged?.();
    } finally {
      setGroupActionBusy(false);
    }
  }

  async function handleToggleRunManualGroup(runId: string, group: RunGroup) {
    const isMember = group.runs.includes(runId);
    try {
      if (isMember) {
        await api.removeGroupRun(projectId, group.id, runId);
      } else {
        await api.addGroupRun(projectId, group.id, runId);
      }
      onGroupsChanged?.();
    } catch {
      // Non-blocking
    }
  }

  async function handleQuickCreateGroupForRun(runId: string) {
    const raw = (quickGroupNameByRun[runId] ?? '').trim();
    if (!raw) return;
    try {
      const created = await api.saveGroup(projectId, {
        name: raw,
        meta: { source: 'manual' },
      });
      await api.updateGroupRuns(projectId, created.id, { add: [runId] });
      setQuickGroupNameByRun(prev => ({ ...prev, [runId]: '' }));
      onGroupsChanged?.();
    } catch {
      // Non-blocking
    }
  }

  const editorFilteredRuns = useMemo(() => {
    if (!groupEditor) return [];
    const q = groupEditor.runFilter.trim().toLowerCase();
    if (!q) return runs;
    return runs.filter(r =>
      (r.name || '').toLowerCase().includes(q)
      || r.id.toLowerCase().includes(q)
      || r.groups.some(gid => (groupNameMap.get(gid) ?? gid).toLowerCase().includes(q)),
    );
  }, [groupEditor, runs, groupNameMap]);

  function renderRunRow(run: Run, opts?: { indented?: boolean; hideColorDot?: boolean }) {
    const visible = selectedRunIds.has(run.id);
    const pinned = pinnedRunIds.has(run.id);
    const soloed = scopedRuns.length > 1 && selectedRunIds.size === 1 && visible;
    const isEmpty = (run.row_count ?? 0) === 0;
    const color = runColorMap.get(run.id) ?? runColor(run.id);
    const hasCustomColor = Boolean(customRunColors?.[run.id]);
    const fullName = run.name || run.id;

    return (
      <div
        key={run.id}
        onMouseEnter={() => onHoverRun?.(run.id)}
        onMouseLeave={() => onHoverRun?.(null)}
        className={cn(
          'group relative flex items-center gap-1.5 rounded-lg py-1 pr-1.5 transition-colors hover:bg-[var(--bg-hover)]',
          opts?.indented ? 'pl-6' : 'pl-1.5',
        )}
      >
        <button
          type="button"
          onClick={() => onToggleRun(run.id)}
          aria-label={fullName}
          title={visible ? t('runs.hideAll') : t('runs.showAll')}
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
        >
          {visible
            ? <Eye className="h-3.5 w-3.5 text-[var(--ink-secondary)]" strokeWidth={1.65} />
            : <EyeOff className="h-3.5 w-3.5 opacity-40" strokeWidth={1.65} />}
        </button>

        {!opts?.hideColorDot && (
          onChangeRunColor ? (
            <Popover>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  title={t('runs.pickColor')}
                  aria-label={t('runs.pickColor')}
                  className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full hover:ring-2 hover:ring-[var(--border-strong)] cursor-pointer"
                >
                  <span
                    className="h-2.5 w-2.5 rounded-full transition-opacity"
                    style={{ background: color, opacity: visible ? 1 : 0.35 }}
                  />
                </button>
              </PopoverTrigger>
              <PopoverContent align="start" className="w-48 space-y-2 p-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-[var(--ink-secondary)]">{t('runs.pickColor')}</span>
                  {hasCustomColor && (
                    <button
                      type="button"
                      onClick={() => onChangeRunColor(run.id, null)}
                      title={t('runs.resetColor')}
                      className="inline-flex items-center gap-1 text-[11px] text-[var(--accent)] hover:underline cursor-pointer"
                    >
                      <RotateCcw className="h-2.5 w-2.5" />
                      <span>{t('runs.resetColor')}</span>
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-8 gap-1.5">
                  {SERIES_PALETTE.map(hex => (
                    <button
                      key={hex}
                      type="button"
                      onClick={() => onChangeRunColor(run.id, hex)}
                      aria-label={hex}
                      className={cn(
                        'h-4 w-4 rounded-full transition-transform hover:scale-115 cursor-pointer',
                        color.toLowerCase() === hex.toLowerCase() && 'ring-2 ring-[var(--ink-primary)] ring-offset-1 ring-offset-[var(--bg-surface)]',
                      )}
                      style={{ background: hex }}
                    />
                  ))}
                </div>
              </PopoverContent>
            </Popover>
          ) : (
            <span
              className="h-2.5 w-2.5 shrink-0 rounded-full transition-opacity"
              style={{ background: color, opacity: visible ? 1 : 0.3 }}
            />
          )
        )}

        <button
          type="button"
          onClick={() => onInspectRun(run.id)}
          title={isEmpty ? `${fullName} · ${t('runs.emptyRunHint')}` : fullName}
          className={cn(
            'min-w-0 flex-1 truncate text-left text-xs transition-colors cursor-pointer',
            visible ? 'text-[var(--ink-primary)] font-medium' : 'text-[var(--ink-muted)]',
          )}
        >
          {fullName}
        </button>

        {isEmpty && (
          <span
            title={t('runs.emptyRunHint')}
            className="shrink-0 rounded bg-[var(--bg-subtle)] px-1 py-px font-mono-num text-[10px] text-[var(--ink-muted)] transition-opacity group-hover:opacity-0"
          >
            {t('runs.emptyRunBadge')}
          </span>
        )}

        {run.status === 'running' && (
          <span
            title="running"
            className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-emerald-500 transition-opacity group-hover:opacity-0"
          />
        )}
        {run.status === 'failed' && (
          <span
            title="failed"
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-red-500 transition-opacity group-hover:opacity-0"
          />
        )}

        {soloed && (
          <Focus className="h-3 w-3 shrink-0 text-[var(--accent)] transition-opacity group-hover:opacity-0" strokeWidth={1.75} />
        )}
        {pinned && (
          <Pin className="h-3 w-3 shrink-0 text-[var(--accent)] transition-opacity group-hover:opacity-0" strokeWidth={1.7} />
        )}

        <div className="pointer-events-none absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5 rounded-md bg-[var(--bg-hover)] py-0.5 pl-2 opacity-0 shadow-[-10px_0_12px_var(--bg-hover)] transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
          {scopedRuns.length > 1 && (
            <button
              type="button"
              onClick={() => handleToggleSoloRun(run.id)}
              className={cn(
                'inline-flex h-5 w-5 items-center justify-center rounded hover:bg-[var(--bg-active)] cursor-pointer',
                soloed
                  ? 'text-[var(--accent)]'
                  : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
              )}
              title={soloed ? t('runs.showAll') : t('runs.soloRun')}
              aria-label={soloed ? t('runs.showAll') : t('runs.soloRun')}
            >
              <Focus className="h-3 w-3" strokeWidth={1.7} />
            </button>
          )}
          <Popover>
            <PopoverTrigger asChild>
              <button
                type="button"
                className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--ink-primary)] cursor-pointer"
                title={t('runs.addToGroup')}
                aria-label={t('runs.addToGroup')}
              >
                <FolderPlus className="h-3 w-3" strokeWidth={1.65} />
              </button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-56 space-y-2 p-2.5 text-xs">
              <div className="font-medium text-[var(--ink-secondary)]">
                {t('runs.addToGroup')}
              </div>
              {manualGroups.length === 0 ? (
                <div className="py-1 text-[11px] text-[var(--ink-muted)]">
                  {t('runs.noManualGroups')}
                </div>
              ) : (
                <div className="max-h-36 space-y-0.5 overflow-y-auto">
                  {manualGroups.map(g => {
                    const member = g.runs.includes(run.id);
                    return (
                      <button
                        key={g.id}
                        type="button"
                        onClick={() => void handleToggleRunManualGroup(run.id, g)}
                        className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
                      >
                        <span className="truncate">{g.name}</span>
                        {member && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />}
                      </button>
                    );
                  })}
                </div>
              )}
              <div className="flex gap-1 border-t border-[var(--border-subtle)] pt-2">
                <Input
                  value={quickGroupNameByRun[run.id] ?? ''}
                  onChange={e =>
                    setQuickGroupNameByRun(prev => ({
                      ...prev,
                      [run.id]: e.target.value,
                    }))
                  }
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleQuickCreateGroupForRun(run.id);
                    }
                  }}
                  placeholder={t('runs.groupNamePlaceholder')}
                  className="h-7 text-xs"
                />
                <Button
                  type="button"
                  size="sm"
                  className="h-7 px-2"
                  disabled={!(quickGroupNameByRun[run.id] ?? '').trim()}
                  onClick={() => void handleQuickCreateGroupForRun(run.id)}
                >
                  <Plus className="h-3 w-3" />
                </Button>
              </div>
            </PopoverContent>
          </Popover>
          <button
            type="button"
            onClick={() => onInspectRun(run.id)}
            className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--ink-primary)] cursor-pointer"
            title={t('runs.inspectRun')}
            aria-label={t('runs.inspectRun')}
          >
            <Info className="h-3 w-3" strokeWidth={1.6} />
          </button>
          <button
            type="button"
            onClick={() => togglePinRun(run.id)}
            title={pinned ? t('runs.unpinRun') : t('runs.pinRun')}
            aria-label={pinned ? t('runs.unpinRun') : t('runs.pinRun')}
            className={cn(
              'inline-flex h-5 w-5 items-center justify-center rounded hover:bg-[var(--bg-active)] cursor-pointer',
              pinned
                ? 'text-[var(--accent)]'
                : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
            )}
          >
            <Pin className="h-3 w-3" strokeWidth={1.7} />
          </button>
        </div>
      </div>
    );
  }

  return (
    <aside
      className={cn(
        'relative flex flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-surface)]',
        viewMode === 'full-table' ? 'min-w-0 flex-1 overflow-hidden border-r-0' : 'shrink-0',
      )}
      style={viewMode === 'full-table' ? undefined : { width: sidebarWidth }}
    >
      {/* Top Explorer Header */}
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold text-[var(--ink-primary)]">{t('runs.title')}</span>
          <span
            className="rounded-md bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-num text-xs text-[var(--ink-secondary)]"
            title={t('runs.visualized', { n: selectedInScopeCount })}
          >
            {scopedRuns.length}
          </span>
        </div>
        <div className="flex items-center gap-0.5">
          {scopedRuns.length >= 2 && (
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() =>
                onOpenCompare([
                  selectedRunList[0] ?? scopedRuns[0].id,
                  selectedRunList[1] ?? scopedRuns[1].id,
                ])
              }
              title={t('runs.compare')}
            >
              <GitCompare className="h-3.5 w-3.5" strokeWidth={1.6} />
            </Button>
          )}
          <Button
            variant={viewMode === 'full-table' ? 'secondary' : 'ghost'}
            size="icon-sm"
            onClick={() => onChangeViewMode(viewMode === 'full-table' ? 'explorer' : 'full-table')}
            title={viewMode === 'full-table' ? t('runs.explorerView') : t('runs.fullTable')}
            aria-label={viewMode === 'full-table' ? t('runs.explorerView') : t('runs.fullTable')}
          >
            {viewMode === 'full-table'
              ? <List className="h-3.5 w-3.5" strokeWidth={1.6} />
              : <Table2 className="h-3.5 w-3.5" strokeWidth={1.6} />}
          </Button>
        </div>
      </div>

      {viewMode === 'full-table' ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <RunTable
            api={api}
            projectId={projectId}
            runs={runs}
            revision={revision}
            activeGroupId={activeGroupId}
            groups={groups}
            colorMap={runColorMap}
            fullWidth
            selectedIds={selectedRunIds}
            onToggleRun={onToggleRun}
            onSetSelectedIds={ids => onSetSelectedRunIds(new Set(ids))}
            onInspectRun={onInspectRun}
            onHoverRun={onHoverRun ?? (() => {})}
            onCompareSelected={(l, r) => onOpenCompare([l, r])}
            onGroupsChanged={onGroupsChanged}
          />
        </div>
      ) : (
        /* Unified W&B-Style Runs Explorer (Groups fully integrated into Runs!) */
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* Search + Filter / Group / Sort Toolbar */}
          <div className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] px-2.5 py-2.5">
            {/* Search input with inline regex toggle (.*) */}
            <div className="flex items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1 focus-within:border-[var(--border-strong)]">
              <Search className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" strokeWidth={1.6} />
              <input
                type="text"
                value={runSearch}
                onChange={e => { setRunSearch(e.target.value); setOuterPage(0); }}
                placeholder={isGrouped ? t('runs.searchGroups') : t('runs.searchPlaceholder')}
                className="min-w-0 flex-1 bg-transparent text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
              />
              {runSearch && (
                <button
                  type="button"
                  onClick={() => { setRunSearch(''); setOuterPage(0); }}
                  className="text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
              <button
                type="button"
                onClick={() => { setRunRegex(v => !v); setOuterPage(0); }}
                title={t('runs.regexToggle')}
                aria-label={t('runs.regexToggle')}
                className={cn(
                  'rounded px-1.5 py-0.5 font-mono-num text-xs font-semibold transition-colors cursor-pointer',
                  runRegex
                    ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                    : 'text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                )}
              >
                .*
              </button>
            </div>

            {/* W&B Action Bar: Filter | Group | Sort | Save as Group */}
            <div className="flex items-center justify-between gap-1">
              <div className="flex items-center gap-1">
                {/* Filter Popover */}
                <Popover>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      title={t('runs.filter')}
                      aria-label={t('runs.filter')}
                      className={cn(
                        'inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-xs transition-colors cursor-pointer',
                        runFilters.length > 0 || hideEmptyRuns || hideManuallyHidden
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]',
                      )}
                    >
                      <Filter className="h-3.5 w-3.5" strokeWidth={1.65} />
                      {runFilters.length > 0 && <span className="font-mono-num">{runFilters.length}</span>}
                    </button>
                  </PopoverTrigger>
                  <PopoverContent align="start" className="w-80 space-y-3 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-[var(--ink-secondary)]">{t('runs.filter')}</span>
                      {(runFilters.length > 0 || hideEmptyRuns || hideManuallyHidden) && (
                        <button
                          type="button"
                          onClick={() => {
                            setRunFilters([]);
                            setHideEmptyRuns(false);
                            setHideManuallyHidden(false);
                            setOuterPage(0);
                          }}
                          className="text-xs text-[var(--accent)] hover:underline cursor-pointer"
                        >
                          {t('runs.clearFilters')}
                        </button>
                      )}
                    </div>
                    {runFilters.length > 0 && (
                      <div className="space-y-1">
                        {runFilters.map(rule => (
                          <div key={rule.id} className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-subtle)] px-2.5 py-1 font-mono-num text-xs">
                            <span className="truncate">{rule.field} {rule.op} {rule.value}</span>
                            <button
                              type="button"
                              onClick={() => setRunFilters(prev => prev.filter(f => f.id !== rule.id))}
                              className="text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="space-y-2 border-t border-[var(--border-subtle)] pt-2">
                      <div className="flex items-center gap-1.5">
                        <SearchableFieldDropdown
                          value={filterFieldDraft}
                          options={filterFields}
                          onChange={setFilterFieldDraft}
                          searchPlaceholder={t('runs.searchFields')}
                          moreHint={n => t('runs.moreFieldsHint', { n })}
                        />
                        <Select
                          size="sm"
                          mono
                          value={filterOpDraft}
                          onValueChange={v => setFilterOpDraft(v as ExplorerFilterOp)}
                          options={[
                            { value: 'eq', label: '=' },
                            { value: 'ne', label: '!=' },
                            { value: 'contains', label: '~' },
                            { value: 'gt', label: '>' },
                            { value: 'gte', label: '>=' },
                            { value: 'lt', label: '<' },
                            { value: 'lte', label: '<=' },
                          ]}
                          className="w-[72px] shrink-0"
                        />
                      </div>
                      <div className="flex gap-1.5">
                        <Input
                          value={filterValDraft}
                          onChange={e => setFilterValDraft(e.target.value)}
                          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleAddFilterRule(); } }}
                          placeholder={t('runs.filterValue')}
                          className="h-7 font-mono-num text-xs"
                        />
                        <Button type="button" size="sm" onClick={handleAddFilterRule} disabled={!filterValDraft.trim()}>
                          {t('common.add')}
                        </Button>
                      </div>
                    </div>
                    {emptyRunCount > 0 && (
                      <label className="flex items-center justify-between border-t border-[var(--border-subtle)] pt-2 text-[var(--ink-secondary)] cursor-pointer">
                        <span>{t('runs.hideEmptyRuns')} ({emptyRunCount})</span>
                        <input
                          type="checkbox"
                          checked={hideEmptyRuns}
                          onChange={e => { setHideEmptyRuns(e.target.checked); setOuterPage(0); }}
                          className="h-3.5 w-3.5 accent-[var(--accent)]"
                        />
                      </label>
                    )}
                  </PopoverContent>
                </Popover>

                {/* W&B-Style Multi-Field Group Popover */}
                <Popover onOpenChange={open => { if (!open) setGroupFieldSearch(''); }}>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      title={t('runs.groupBy')}
                      aria-label={t('runs.groupBy')}
                      className={cn(
                        'inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-xs transition-colors cursor-pointer',
                        isGrouped
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]',
                      )}
                    >
                      <Layers className="h-3.5 w-3.5" strokeWidth={1.65} />
                      {groupByFields.length === 1 && (
                        <span className="max-w-[72px] truncate font-mono-num text-[11px]">
                          {fieldLabelFor(groupByFields[0])}
                        </span>
                      )}
                      {groupByFields.length > 1 && (
                        <span className="font-mono-num text-[11px] font-semibold">
                          {groupByFields.length}
                        </span>
                      )}
                    </button>
                  </PopoverTrigger>
                  <PopoverContent align="start" className="w-72 space-y-2.5 p-2.5 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-[var(--ink-primary)]">{t('runs.groupRunsBy')}</span>
                      {isGrouped && (
                        <button
                          type="button"
                          onClick={() => setGroupByFields([])}
                          className="text-[11px] text-[var(--accent)] hover:underline cursor-pointer"
                        >
                          {t('runs.ungrouped')}
                        </button>
                      )}
                    </div>

                    {/* Active draggable group field pills */}
                    {groupByFields.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] p-1.5">
                        {groupByFields.map(field => (
                          <span
                            key={field}
                            draggable
                            onDragStart={() => setDragGroupField(field)}
                            onDragOver={e => e.preventDefault()}
                            onDrop={() => {
                              if (dragGroupField && dragGroupField !== field) {
                                setGroupByFields(reorderItems(groupByFields, dragGroupField, field));
                              }
                              setDragGroupField(null);
                            }}
                            onDragEnd={() => setDragGroupField(null)}
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--ink-primary)] cursor-grab active:cursor-grabbing"
                          >
                            <GripVertical className="h-3 w-3 text-[var(--ink-muted)]" />
                            <span className="max-w-[140px] truncate font-mono-num">{fieldLabelFor(field)}</span>
                            <button
                              type="button"
                              onClick={() => setGroupByFields(groupByFields.filter(f => f !== field))}
                              className="rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                              aria-label={`Remove ${field}`}
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}

                    {/* Searchable field list */}
                    <div className="flex items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1">
                      <Search className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
                      <input
                        type="text"
                        value={groupFieldSearch}
                        onChange={e => setGroupFieldSearch(e.target.value)}
                        placeholder={t('runs.searchFields')}
                        className="min-w-0 flex-1 bg-transparent text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
                      />
                      {groupFieldSearch && (
                        <button
                          type="button"
                          onClick={() => setGroupFieldSearch('')}
                          className="text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                    </div>

                    <div className="max-h-52 space-y-0.5 overflow-y-auto pr-0.5">
                      {filteredGroupFields.items.map(opt => {
                        const active = groupByFields.includes(opt.value);
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => handleToggleGroupField(opt.value)}
                            className={cn(
                              'flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors cursor-pointer',
                              active
                                ? 'bg-[var(--accent-soft)] font-medium text-[var(--accent)]'
                                : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                            )}
                          >
                            <span className="truncate font-mono-num">{opt.label}</span>
                            {active && <Check className="h-3.5 w-3.5 shrink-0" />}
                          </button>
                        );
                      })}
                      {filteredGroupFields.truncated && (
                        <div className="border-t border-[var(--border-subtle)] px-2 py-1.5 text-[10.5px] text-[var(--ink-muted)]">
                          {t('runs.moreFieldsHint', { n: MAX_FIELD_DROPDOWN_ITEMS })}
                        </div>
                      )}
                    </div>

                    {/* Manual groups management footer */}
                    <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-medium text-[var(--ink-muted)]">
                          {t('runs.manualGroupsManage')} ({manualGroups.length})
                        </span>
                        <button
                          type="button"
                          onClick={() => openCreateManualGroup()}
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--accent)] hover:underline cursor-pointer"
                        >
                          <Plus className="h-3 w-3" />
                          <span>{t('runs.newGroup')}</span>
                        </button>
                      </div>
                      {manualGroups.length > 0 && (
                        <div className="max-h-28 space-y-0.5 overflow-y-auto">
                          {manualGroups.map(g => (
                            <div
                              key={g.id}
                              className="flex items-center justify-between gap-1 rounded-md px-1.5 py-1 hover:bg-[var(--bg-hover)]"
                            >
                              <button
                                type="button"
                                onClick={() => onSelectGroup(activeGroupId === g.id ? null : g.id)}
                                className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[11.5px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
                              >
                                <Users className="h-3 w-3 shrink-0 opacity-70" />
                                <span className="truncate">{g.name}</span>
                                <span className="font-mono-num text-[10px] text-[var(--ink-muted)]">({g.runs.length})</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => openEditManualGroup(g)}
                                title={t('runs.editGroup')}
                                className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--ink-primary)] cursor-pointer"
                              >
                                <Pencil className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                onClick={() => setDeleteConfirmGroup(g)}
                                title={t('runs.deleteGroup')}
                                className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--status-err)] cursor-pointer"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </PopoverContent>
                </Popover>

                {/* W&B-Style Multi-Level Sort Popover */}
                <Popover>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      title={t('runs.sort')}
                      aria-label={t('runs.sort')}
                      className={cn(
                        'inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-xs transition-colors cursor-pointer',
                        isCustomSort
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]',
                      )}
                    >
                      <ArrowUpDown className="h-3.5 w-3.5" strokeWidth={1.65} />
                      {sortRules.length > 1 && (
                        <span className="font-mono-num text-[11px] font-semibold">{sortRules.length}</span>
                      )}
                    </button>
                  </PopoverTrigger>
                  <PopoverContent align="start" className="w-80 space-y-2.5 p-3 text-xs">
                    <div className="font-medium text-[var(--ink-primary)]">{t('runs.sortRunsBy')}</div>
                    <div className="space-y-1.5">
                      {sortRules.map((rule, idx) => (
                        <div key={`${idx}-${rule.field}`} className="flex items-center gap-1.5">
                          <SearchableFieldDropdown
                            value={rule.field}
                            options={sortFields}
                            onChange={field => handleUpdateSortRule(idx, { field })}
                            searchPlaceholder={t('runs.searchFields')}
                            moreHint={n => t('runs.moreFieldsHint', { n })}
                          />
                          <button
                            type="button"
                            onClick={() =>
                              handleUpdateSortRule(idx, { dir: rule.dir === 'desc' ? 'asc' : 'desc' })
                            }
                            title={rule.dir === 'desc' ? t('runs.sortDesc') : t('runs.sortAsc')}
                            aria-label={rule.dir === 'desc' ? t('runs.sortDesc') : t('runs.sortAsc')}
                            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)]/70 text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                          >
                            {rule.dir === 'desc' ? <ArrowDown className="h-3.5 w-3.5" /> : <ArrowUp className="h-3.5 w-3.5" />}
                          </button>
                          {sortRules.length > 1 && (
                            <button
                              type="button"
                              onClick={() => handleRemoveSortRule(idx)}
                              className="inline-flex h-7 w-6 shrink-0 items-center justify-center rounded-lg text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                              aria-label="Remove sort criterion"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                    <div className="flex items-center justify-between border-t border-[var(--border-subtle)] pt-2">
                      <button
                        type="button"
                        onClick={handleAddSortRule}
                        className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent)] hover:underline cursor-pointer"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        <span>{t('runs.addSortField')}</span>
                      </button>
                      {isCustomSort && (
                        <button
                          type="button"
                          onClick={() => { setSortRules(DEFAULT_SORT_RULES); setOuterPage(0); }}
                          className="text-xs text-[var(--ink-muted)] hover:text-[var(--ink-primary)] hover:underline cursor-pointer"
                        >
                          {t('runs.resetSort')}
                        </button>
                      )}
                    </div>
                  </PopoverContent>
                </Popover>
              </div>

              <button
                type="button"
                onClick={() => openCreateManualGroup(selectedRunList)}
                title={t('runs.saveAsGroup')}
                aria-label={t('runs.saveAsGroup')}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-2 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.65} />
              </button>
            </div>

            {/* Active Group Scope Banner (when focused into a single group) */}
            {activeGroup && (
              <div className="flex items-center justify-between gap-1.5 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-1.5 text-xs">
                <div className="flex min-w-0 items-center gap-1.5">
                  {groupSourceOf(activeGroup) === 'recorded' ? (
                    <Database className="h-3 w-3 shrink-0 text-[var(--accent)]" strokeWidth={1.7} />
                  ) : (
                    <Users className="h-3 w-3 shrink-0 text-[var(--accent)]" strokeWidth={1.7} />
                  )}
                  <span className="truncate font-medium text-[var(--accent)]" title={activeGroup.name}>
                    {activeGroup.name}
                  </span>
                  <span className="shrink-0 font-mono-num text-[10px] text-[var(--accent)]/80">
                    ({activeGroup.runs.length})
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  {groupSourceOf(activeGroup) === 'manual' && (
                    <button
                      type="button"
                      onClick={() => openEditManualGroup(activeGroup)}
                      title={t('runs.editGroup')}
                      className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--accent)]/80 hover:bg-[var(--accent)]/15 hover:text-[var(--accent)] cursor-pointer"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onSelectGroup(null)}
                    title={t('runs.clearGroup')}
                    aria-label={t('runs.clearGroup')}
                    className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--accent)]/80 hover:bg-[var(--accent)]/15 hover:text-[var(--accent)] cursor-pointer"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* W&B Column Header Strip: [Master Eye] NAME [N visualized] [Visibility & Name Menu ...] */}
          <div className="flex h-8 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/35 px-2.5 text-xs text-[var(--ink-muted)]">
            <div className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                onClick={toggleAllFilteredRuns}
                title={someShownSelected ? t('runs.makeAllHidden') : t('runs.makeAllVisible')}
                aria-label={t('runs.toggleAllVisible')}
                className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                {allShownSelected ? (
                  <Eye className="h-3.5 w-3.5 text-[var(--ink-primary)]" strokeWidth={1.75} />
                ) : someShownSelected ? (
                  <Eye className="h-3.5 w-3.5 opacity-60" strokeWidth={1.75} />
                ) : (
                  <EyeOff className="h-3.5 w-3.5 opacity-55" strokeWidth={1.75} />
                )}
              </button>
              <span className="font-semibold tracking-wider text-[11px]">{t('runs.nameCol')}</span>
              <span className="truncate rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-num text-[10.5px] text-[var(--ink-secondary)]">
                {t('runs.visualized', { n: selectedInScopeCount })}
              </span>
            </div>

            <Popover>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  title={t('runs.visibilityOptions')}
                  aria-label={t('runs.visibilityOptions')}
                  className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <MoreHorizontal className="h-3.5 w-3.5" />
                </button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-60 space-y-1 p-1.5 text-xs">
                <button
                  type="button"
                  onClick={makeAllShownVisible}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[var(--ink-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  <Eye className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                  <span>{t('runs.makeAllVisible')}</span>
                </button>
                <button
                  type="button"
                  onClick={makeAllShownHidden}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[var(--ink-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  <EyeOff className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                  <span>{t('runs.makeAllHidden')}</span>
                </button>
                <div className="my-1 border-t border-[var(--border-subtle)]" />
                <label className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer">
                  <span>{t('runs.hideHiddenRuns')}</span>
                  <input
                    type="checkbox"
                    checked={hideManuallyHidden}
                    onChange={e => { setHideManuallyHidden(e.target.checked); setOuterPage(0); }}
                    className="h-3.5 w-3.5 accent-[var(--accent)]"
                  />
                </label>
                {emptyRunCount > 0 && (
                  <label className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer">
                    <span>{t('runs.hideEmptyRuns')} ({emptyRunCount})</span>
                    <input
                      type="checkbox"
                      checked={hideEmptyRuns}
                      onChange={e => { setHideEmptyRuns(e.target.checked); setOuterPage(0); }}
                      className="h-3.5 w-3.5 accent-[var(--accent)]"
                    />
                  </label>
                )}
                {isGrouped && allGroupedRuns.length > 0 && (
                  <>
                    <div className="my-1 border-t border-[var(--border-subtle)]" />
                    <button
                      type="button"
                      onClick={() => setExpandedGroups(new Set(allGroupedRuns.map(([lbl]) => lbl ?? '')))}
                      className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                    >
                      <span>{t('runs.expandAllGroups')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setExpandedGroups(new Set())}
                      className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                    >
                      <span>{t('runs.collapseAllGroups')}</span>
                    </button>
                  </>
                )}
                <div className="my-1 border-t border-[var(--border-subtle)]" />
                <button
                  type="button"
                  onClick={() => { setSortRules([{ field: 'name', dir: 'asc' }]); setOuterPage(0); }}
                  className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <span>{t('runs.fieldName')} ({t('runs.sortAsc')})</span>
                  <ArrowUp className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onClick={() => { setSortRules([{ field: 'name', dir: 'desc' }]); setOuterPage(0); }}
                  className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <span>{t('runs.fieldName')} ({t('runs.sortDesc')})</span>
                  <ArrowDown className="h-3 w-3" />
                </button>
              </PopoverContent>
            </Popover>
          </div>

          {/* Unified Runs / Grouped Runs Scroll List */}
          <div className="min-h-0 flex-1 overflow-y-auto py-1 pr-1">
            {runs.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-[var(--ink-muted)]">{t('runs.noRuns')}</div>
            ) : filteredRuns.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-[var(--ink-muted)]">{t('runs.noMatchingRuns')}</div>
            ) : isGrouped ? (
              <div className="space-y-0.5 px-1.5">
                {pagedGroups.map(([grpLabel, grpRuns]) => {
                  const key = grpLabel ?? '—';
                  const allVisible = grpRuns.length > 0 && grpRuns.every(r => selectedRunIds.has(r.id));
                  const someVisible = grpRuns.some(r => selectedRunIds.has(r.id));
                  const grpColor = groupColorMap?.get(key) ?? runColor(`group:${key}`);
                  const isExpanded = expandedGroups.has(key);
                  const matchedGroup = groupByFields.length === 1 && groupByFields[0] === 'groups'
                    ? groupByNameMap.get(key) ?? null
                    : null;
                  const isManualMatched = matchedGroup ? groupSourceOf(matchedGroup) === 'manual' : false;
                  const nonEmptyCount = grpRuns.reduce((acc, r) => acc + ((r.row_count ?? 0) > 0 ? 1 : 0), 0);

                  const innerTotalPages = Math.max(1, Math.ceil(grpRuns.length / INNER_GROUP_PAGE_SIZE));
                  const innerPage = Math.min(innerGroupPages[key] ?? 0, innerTotalPages - 1);
                  const innerStart = innerPage * INNER_GROUP_PAGE_SIZE;
                  const innerEnd = Math.min(grpRuns.length, innerStart + INNER_GROUP_PAGE_SIZE);
                  const visibleMembers = isExpanded ? grpRuns.slice(innerStart, innerEnd) : [];

                  return (
                    <div key={key}>
                      {/* W&B Group Row: [Eye] [Color dot] [Chevron] [Group label] [Count] */}
                      <div className="group/grprow relative flex items-center gap-1.5 rounded-lg px-1.5 py-1.5 text-xs transition-colors hover:bg-[var(--bg-hover)]">
                        <button
                          type="button"
                          onClick={() => toggleGroupRuns(key)}
                          title={t('runs.toggleGroupVisible')}
                          aria-label={t('runs.toggleGroupVisible')}
                          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                        >
                          {allVisible ? (
                            <Eye className="h-3.5 w-3.5 text-[var(--ink-secondary)]" strokeWidth={1.7} />
                          ) : someVisible ? (
                            <Eye className="h-3.5 w-3.5 opacity-55" strokeWidth={1.7} />
                          ) : (
                            <EyeOff className="h-3.5 w-3.5 opacity-40" strokeWidth={1.7} />
                          )}
                        </button>

                        <span
                          className="h-2.5 w-2.5 shrink-0 rounded-full transition-opacity"
                          style={{ background: grpColor, opacity: someVisible ? 1 : 0.35 }}
                        />

                        <button
                          type="button"
                          onClick={() => toggleGroupExpanded(key)}
                          aria-expanded={isExpanded}
                          title={key}
                          className="flex min-w-0 flex-1 items-center gap-1 text-left cursor-pointer"
                        >
                          {isExpanded ? (
                            <ChevronDown className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
                          ) : (
                            <ChevronRight className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
                          )}
                          <span
                            className={cn(
                              'truncate',
                              someVisible ? 'font-medium text-[var(--ink-primary)]' : 'text-[var(--ink-muted)]',
                            )}
                          >
                            {middleTruncate(key, 26)}
                          </span>
                        </button>

                        {nonEmptyCount === 0 && (
                          <span
                            title={t('runs.emptyRunHint')}
                            className="shrink-0 rounded bg-[var(--bg-subtle)] px-1 py-px font-mono-num text-[10px] text-[var(--ink-muted)] transition-opacity group-hover/grprow:opacity-0"
                          >
                            {t('runs.emptyRunBadge')}
                          </span>
                        )}

                        <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-num text-[10.5px] text-[var(--ink-muted)] transition-opacity group-hover/grprow:opacity-0">
                          {grpRuns.length}
                        </span>

                        {/* Group hover quick actions */}
                        {matchedGroup && (
                          <div className="pointer-events-none absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5 rounded-md bg-[var(--bg-hover)] py-0.5 pl-2 opacity-0 shadow-[-10px_0_12px_var(--bg-hover)] transition-opacity group-hover/grprow:pointer-events-auto group-hover/grprow:opacity-100">
                            <button
                              type="button"
                              onClick={() => onSelectGroup(activeGroupId === matchedGroup.id ? null : matchedGroup.id)}
                              title={t('runs.focusGroup')}
                              aria-label={t('runs.focusGroup')}
                              className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--ink-primary)] cursor-pointer"
                            >
                              <Focus className="h-3 w-3" strokeWidth={1.7} />
                            </button>
                            {isManualMatched && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => openEditManualGroup(matchedGroup)}
                                  title={t('runs.editGroup')}
                                  className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--ink-primary)] cursor-pointer"
                                >
                                  <Pencil className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setDeleteConfirmGroup(matchedGroup)}
                                  title={t('runs.deleteGroup')}
                                  className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--status-err)] cursor-pointer"
                                >
                                  <Trash2 className="h-3 w-3" />
                                </button>
                              </>
                            )}
                          </div>
                        )}
                      </div>

                      {/* Expanded child runs + W&B inner pagination (< 01-10 of 50 >) */}
                      {isExpanded && (
                        <div className="mb-1 space-y-0.5">
                          {visibleMembers.map(run => renderRunRow(run, { indented: true, hideColorDot: true }))}
                          {grpRuns.length > INNER_GROUP_PAGE_SIZE && (
                            <div className="my-1 ml-6 flex items-center justify-center gap-1.5 text-[11px] text-[var(--ink-muted)]">
                              <button
                                type="button"
                                disabled={innerPage === 0}
                                onClick={() =>
                                  setInnerGroupPages(prev => ({ ...prev, [key]: Math.max(0, innerPage - 1) }))
                                }
                                className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-[var(--bg-hover)] disabled:opacity-30 cursor-pointer"
                              >
                                <ChevronLeft className="h-3 w-3" />
                              </button>
                              <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 px-2 py-0.5 font-mono-num text-[10.5px]">
                                {pad2(innerStart + 1)}–{pad2(innerEnd)} of {grpRuns.length}
                              </span>
                              <button
                                type="button"
                                disabled={innerPage >= innerTotalPages - 1}
                                onClick={() =>
                                  setInnerGroupPages(prev => ({ ...prev, [key]: Math.min(innerTotalPages - 1, innerPage + 1) }))
                                }
                                className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-[var(--bg-hover)] disabled:opacity-30 cursor-pointer"
                              >
                                <ChevronRight className="h-3 w-3" />
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="space-y-0.5 px-1.5">
                {pinnedUngroupedRuns.length > 0 && (
                  <div className="mb-1.5 border-b border-[var(--border-subtle)] pb-1.5">
                    <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
                      {t('runs.pinnedSection')} ({pinnedUngroupedRuns.length})
                    </div>
                    {pinnedUngroupedRuns.map(run => renderRunRow(run))}
                  </div>
                )}
                {pagedUnpinnedRuns.map(run => renderRunRow(run))}
              </div>
            )}
          </div>

          {/* W&B Footer Pagination Bar with Page Size Selector (10 / 20 / 50 / 100) */}
          {outerTotal > 0 && (
            <div className="flex h-9 shrink-0 items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--ink-muted)]">
              <div className="flex items-center gap-1">
                <Popover>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      title={t('runs.pageSize')}
                      className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 font-mono-num text-xs text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                    >
                      <span>
                        {safeOuterPage * outerPageSize + 1}–{Math.min((safeOuterPage + 1) * outerPageSize, outerTotal)}
                      </span>
                      <ChevronDown className="h-3 w-3 opacity-65" />
                    </button>
                  </PopoverTrigger>
                  <PopoverContent align="start" side="top" className="w-24 p-1 text-xs">
                    {PAGE_SIZE_OPTIONS.map(sz => (
                      <button
                        key={sz}
                        type="button"
                        onClick={() => { setOuterPageSize(sz); setOuterPage(0); }}
                        className={cn(
                          'flex w-full items-center justify-between rounded px-2 py-1 font-mono-num cursor-pointer',
                          outerPageSize === sz
                            ? 'bg-[var(--accent-soft)] font-medium text-[var(--accent)]'
                            : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]',
                        )}
                      >
                        <span>{sz}</span>
                        {outerPageSize === sz && <Check className="h-3 w-3" />}
                      </button>
                    ))}
                  </PopoverContent>
                </Popover>
                <span className="font-mono-num text-[11.5px]">of {outerTotal}</span>
              </div>

              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  disabled={safeOuterPage === 0}
                  onClick={() => setOuterPage(p => Math.max(0, p - 1))}
                  className="inline-flex h-6 w-6 items-center justify-center rounded hover:bg-[var(--bg-hover)] disabled:opacity-35 cursor-pointer"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={safeOuterPage >= totalOuterPages - 1}
                  onClick={() => setOuterPage(p => Math.min(totalOuterPages - 1, p + 1))}
                  className="inline-flex h-6 w-6 items-center justify-center rounded hover:bg-[var(--bg-hover)] disabled:opacity-35 cursor-pointer"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Right-edge resize handle */}
          <div
            role="separator"
            aria-orientation="vertical"
            title={t('runs.resizeSidebar')}
            onDoubleClick={() => setSidebarWidth(DEFAULT_SIDEBAR_WIDTH)}
            onMouseDown={e => {
              e.preventDefault();
              resizingRef.current = { startX: e.clientX, startW: sidebarWidth };
              document.body.style.cursor = 'col-resize';
              document.body.style.userSelect = 'none';
            }}
            className="absolute right-0 top-0 bottom-0 z-20 w-1 cursor-col-resize bg-transparent transition-colors hover:bg-[var(--accent)]/40"
          />
        </div>
      )}

      {/* Manual Group Create / Edit Dialog */}
      <Dialog open={groupEditor !== null} onOpenChange={open => { if (!open) setGroupEditor(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {groupEditor?.mode === 'edit' ? t('runs.editGroup') : t('runs.newGroup')}
            </DialogTitle>
            <DialogDescription>{t('runs.manageGroupMembers')}</DialogDescription>
          </DialogHeader>
          {groupEditor && (
            <form onSubmit={handleSaveGroupEditor} className="space-y-4 p-5 text-xs">
              {groupEditor.error && (
                <div className="rounded-lg px-3 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
                  {groupEditor.error}
                </div>
              )}
              <div className="space-y-1.5">
                <label className="font-medium text-[var(--ink-secondary)]">{t('runs.groupsTitle')}</label>
                <Input
                  autoFocus
                  value={groupEditor.name}
                  onChange={e => setGroupEditor(prev => (prev ? { ...prev, name: e.target.value } : null))}
                  placeholder={t('runs.groupNamePlaceholder')}
                  className="h-8 text-xs"
                />
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-[var(--ink-secondary)]">
                    {t('runs.title')} ({groupEditor.memberIds.size}/{runs.length})
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        setGroupEditor(prev =>
                          prev
                            ? { ...prev, memberIds: new Set(editorFilteredRuns.map(r => r.id)) }
                            : null,
                        )
                      }
                      className="text-[11px] text-[var(--accent)] hover:underline cursor-pointer"
                    >
                      {t('runs.showAll')}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setGroupEditor(prev => (prev ? { ...prev, memberIds: new Set() } : null))
                      }
                      className="text-[11px] text-[var(--ink-muted)] hover:underline cursor-pointer"
                    >
                      {t('runs.clearFilters')}
                    </button>
                  </div>
                </div>
                <Input
                  value={groupEditor.runFilter}
                  onChange={e => setGroupEditor(prev => (prev ? { ...prev, runFilter: e.target.value } : null))}
                  placeholder={t('runs.searchPlaceholder')}
                  className="h-7 text-xs"
                />
                <div className="max-h-52 space-y-0.5 overflow-y-auto rounded-lg border border-[var(--border-subtle)] p-1.5">
                  {editorFilteredRuns.map(r => {
                    const checked = groupEditor.memberIds.has(r.id);
                    const color = runColorMap.get(r.id) ?? runColor(r.id);
                    return (
                      <label
                        key={r.id}
                        className="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-[var(--bg-hover)] cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={e => {
                            const isChecked = e.target.checked;
                            setGroupEditor(prev => {
                              if (!prev) return null;
                              const next = new Set(prev.memberIds);
                              if (isChecked) next.add(r.id);
                              else next.delete(r.id);
                              return { ...prev, memberIds: next };
                            });
                          }}
                          className="accent-[var(--accent)]"
                        />
                        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: color }} />
                        <span className="min-w-0 flex-1 truncate text-[var(--ink-primary)]">{r.name || r.id}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-1">
                <Button type="button" variant="ghost" size="sm" onClick={() => setGroupEditor(null)}>
                  {t('common.cancel')}
                </Button>
                <Button type="submit" size="sm" disabled={!groupEditor.name.trim() || groupEditor.saving}>
                  {groupEditor.saving ? t('common.saving') : t('common.save')}
                </Button>
              </div>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Delete Manual Group Confirmation Dialog */}
      <Dialog open={deleteConfirmGroup !== null} onOpenChange={open => { if (!open) setDeleteConfirmGroup(null); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t('runs.deleteGroup')}</DialogTitle>
            <DialogDescription>
              {deleteConfirmGroup ? t('runs.confirmDeleteGroup', { name: deleteConfirmGroup.name }) : ''}
            </DialogDescription>
          </DialogHeader>
          <div className="flex justify-end gap-2 px-6 pb-5 pt-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => setDeleteConfirmGroup(null)} disabled={groupActionBusy}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={() => void handleConfirmDeleteGroup()}
              disabled={groupActionBusy}
            >
              {t('runs.deleteGroup')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </aside>
  );
});
