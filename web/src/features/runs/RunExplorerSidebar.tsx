import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown, ArrowUp, ArrowUpDown, Check, ChevronDown, ChevronLeft, ChevronRight,
  Database, Eye, EyeOff, Filter, Focus, FolderPlus, GitCompare, Info, Layers, List,
  Pencil, Pin, Plus, RotateCcw, Search, Table2, Trash2, Users, X,
} from 'lucide-react';
import type { Api, Run, RunGroup } from '../../lib/api';
import {
  filterAndSortRuns, groupExplorerRuns,
  type ExplorerFilterOp, type ExplorerFilterRule,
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

const RUNS_PAGE_SIZE = 20;
const DEFAULT_SIDEBAR_WIDTH = 276;
const MIN_SIDEBAR_WIDTH = 220;
const MAX_SIDEBAR_WIDTH = 480;

function groupSourceOf(group: RunGroup): 'recorded' | 'manual' {
  if (group.source === 'recorded' || group.source === 'manual') return group.source;
  const metaSrc = group.meta?.source;
  if (metaSrc === 'recorded' || metaSrc === 'manual') return metaSrc;
  return 'manual';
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
  /** Optional controlled Group By field (syncs with workspace chart grouping) */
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

  const [runsSectionOpen, setRunsSectionOpen] = useState(true);
  const [groupsSectionOpen, setGroupsSectionOpen] = useState(true);
  const [groupSourceFilter, setGroupSourceFilter] = useState<'all' | 'recorded' | 'manual'>('all');
  const [groupSearch, setGroupSearch] = useState('');
  const [collapsedGroupHeaders, setCollapsedGroupHeaders] = useState<Set<string>>(() => new Set());

  const [runSearch, setRunSearch] = useState('');
  const [runRegex, setRunRegex] = useState(false);
  const [runFilters, setRunFilters] = useState<ExplorerFilterRule[]>([]);
  const [filterFieldDraft, setFilterFieldDraft] = useState('status');
  const [filterOpDraft, setFilterOpDraft] = useState<ExplorerFilterOp>('eq');
  const [filterValDraft, setFilterValDraft] = useState('');
  const [internalGroupBy, setInternalGroupBy] = useState('');
  const [runSortBy, setRunSortBy] = useState('last_timestamp');
  const [runSortDir, setRunSortDir] = useState<'asc' | 'desc'>('desc');
  const [internalPinnedRunIds, setInternalPinnedRunIds] = useState<Set<string>>(() => new Set());
  const [runPage, setRunPage] = useState(0);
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
  const setRunGroupBy = (next: string) => {
    if (onChangeRunGroupBy) onChangeRunGroupBy(next);
    else setInternalGroupBy(next);
  };

  const pinnedRunIds = controlledPinnedRunIds ?? internalPinnedRunIds;

  // Reset pagination whenever active group switches so member runs are immediately visible on page 1
  useEffect(() => {
    setRunPage(0);
  }, [activeGroupId]);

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

  const manualGroups = useMemo(
    () => groups.filter(g => groupSourceOf(g) === 'manual'),
    [groups],
  );
  const recordedGroups = useMemo(
    () => groups.filter(g => groupSourceOf(g) === 'recorded'),
    [groups],
  );

  const visibleGroups = useMemo(() => {
    const q = groupSearch.trim().toLowerCase();
    return groups.filter(g => {
      const src = groupSourceOf(g);
      if (groupSourceFilter !== 'all' && src !== groupSourceFilter) return false;
      if (q && !g.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [groups, groupSourceFilter, groupSearch]);

  const { configCols, summaryCols } = useMemo(() => extractRunColumns(runs), [runs]);

  const scopedRuns = useMemo(
    () => (activeGroupRunIdSet ? runs.filter(r => activeGroupRunIdSet.has(r.id)) : runs),
    [runs, activeGroupRunIdSet],
  );

  const filteredRuns = useMemo(
    () =>
      filterAndSortRuns(runs, {
        search: runSearch,
        regex: runRegex,
        filters: runFilters,
        sortBy: runSortBy,
        sortDir: runSortDir,
        groupBy: runGroupBy,
        pinnedIds: pinnedRunIds,
        activeGroupRunIds: activeGroupRunIdSet,
        groupNameMap,
      }),
    [runs, runSearch, runRegex, runFilters, runSortBy, runSortDir, runGroupBy, pinnedRunIds, activeGroupRunIdSet, groupNameMap],
  );

  const allGroupedRuns = useMemo(
    () => groupExplorerRuns(filteredRuns, runGroupBy, groupNameMap),
    [filteredRuns, runGroupBy, groupNameMap],
  );

  const allGroupedRunsMap = useMemo(() => {
    const map = new Map<string, Run[]>();
    if (!runGroupBy) return map;
    for (const [label, list] of allGroupedRuns) {
      if (label !== null) map.set(label, list);
    }
    return map;
  }, [allGroupedRuns, runGroupBy]);

  // When grouped, keep runs ordered by group header so groups stay cohesive across pages
  const orderedDisplayRuns = useMemo(() => {
    if (!runGroupBy) return filteredRuns;
    const flat: Run[] = [];
    for (const [, list] of allGroupedRuns) {
      flat.push(...list);
    }
    return flat;
  }, [filteredRuns, runGroupBy, allGroupedRuns]);

  const totalRunPages = Math.max(1, Math.ceil(orderedDisplayRuns.length / RUNS_PAGE_SIZE));
  const safeRunPage = Math.min(runPage, totalRunPages - 1);
  const pagedRuns = useMemo(
    () => orderedDisplayRuns.slice(safeRunPage * RUNS_PAGE_SIZE, (safeRunPage + 1) * RUNS_PAGE_SIZE),
    [orderedDisplayRuns, safeRunPage],
  );
  const groupedPagedRuns = useMemo(
    () => groupExplorerRuns(pagedRuns, runGroupBy, groupNameMap),
    [pagedRuns, runGroupBy, groupNameMap],
  );

  const selectedInScopeCount = useMemo(
    () => scopedRuns.reduce((acc, r) => acc + (selectedRunIds.has(r.id) ? 1 : 0), 0),
    [scopedRuns, selectedRunIds],
  );

  const selectedRunList = useMemo(
    () => scopedRuns.filter(r => selectedRunIds.has(r.id)).map(r => r.id),
    [scopedRuns, selectedRunIds],
  );

  const allShownSelected = filteredRuns.length > 0 && filteredRuns.every(r => selectedRunIds.has(r.id));

  const filterFields = useMemo(
    () => [
      { value: 'status', label: 'status' },
      { value: 'name', label: 'name' },
      { value: 'groups', label: 'groups' },
      { value: 'tags', label: 'tags' },
      ...configCols.map(c => ({ value: c.path, label: c.path })),
      ...summaryCols.map(c => ({ value: c.path, label: c.path })),
    ],
    [configCols, summaryCols],
  );

  const sortFields = useMemo(
    () => [
      { value: 'last_timestamp', label: 'Recent' },
      { value: 'name', label: 'Name' },
      { value: 'last_step', label: 'Step' },
      { value: 'status', label: 'Status' },
      ...summaryCols.slice(0, 20).map(c => ({ value: c.path, label: c.path })),
      ...configCols.slice(0, 20).map(c => ({ value: c.path, label: c.path })),
    ],
    [configCols, summaryCols],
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
        onSetSelectedRunIds(new Set(scopeList.slice(0, 200).map(r => r.id)));
      }
      return;
    }
    if (selectedRunIds.size > 1) {
      preSoloSelectionRef.current = new Set(selectedRunIds);
    }
    onSetSelectedRunIds(new Set([runId]));
  }

  function toggleAllFilteredRuns() {
    const next = new Set(selectedRunIds);
    if (allShownSelected) {
      for (const r of filteredRuns) next.delete(r.id);
    } else {
      for (const r of filteredRuns) {
        if (next.size >= 200) break;
        next.add(r.id);
      }
    }
    onSetSelectedRunIds(next);
  }

  function toggleGroupRuns(grpLabel: string) {
    const members = allGroupedRunsMap.get(grpLabel) ?? [];
    if (members.length === 0) return;
    const allVis = members.every(r => selectedRunIds.has(r.id));
    const next = new Set(selectedRunIds);
    if (allVis) {
      for (const r of members) next.delete(r.id);
    } else {
      for (const r of members) {
        if (next.size >= 200) break;
        next.add(r.id);
      }
    }
    onSetSelectedRunIds(next);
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
    setRunPage(0);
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
      setGroupsSectionOpen(true);
      onGroupsChanged?.();
      if (groupEditor.mode === 'create') {
        onSelectGroup(saved.id);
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
            {selectedInScopeCount}/{scopedRuns.length}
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
            onSetSelectedIds={ids => onSetSelectedRunIds(new Set([...ids].slice(0, 200)))}
            onInspectRun={onInspectRun}
            onHoverRun={onHoverRun ?? (() => {})}
            onCompareSelected={(l, r) => onOpenCompare([l, r])}
            onGroupsChanged={onGroupsChanged}
          />
        </div>
      ) : (
        /* VS Code Accordion Explorer: RUNS (collapsible) + GROUPS (collapsible) */
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* W&B-style Search + Filter / Group / Sort Toolbar */}
          <div className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] px-2.5 py-2.5">
            {/* Search input with inline regex toggle (.*) */}
            <div className="flex items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1 focus-within:border-[var(--border-strong)]">
              <Search className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" strokeWidth={1.6} />
              <input
                type="text"
                value={runSearch}
                onChange={e => { setRunSearch(e.target.value); setRunPage(0); }}
                placeholder={t('runs.searchPlaceholder')}
                className="min-w-0 flex-1 bg-transparent text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
              />
              {runSearch && (
                <button
                  type="button"
                  onClick={() => { setRunSearch(''); setRunPage(0); }}
                  className="text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
              <button
                type="button"
                onClick={() => { setRunRegex(v => !v); setRunPage(0); }}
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

            {/* W&B Compact Action Bar: Filter | Group By | Sort */}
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
                        runFilters.length > 0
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
                      {runFilters.length > 0 && (
                        <button
                          type="button"
                          onClick={() => { setRunFilters([]); setRunPage(0); }}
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
                      <div className="grid grid-cols-[minmax(0,1fr)_76px] gap-1.5">
                        <Select
                          size="sm"
                          mono
                          value={filterFieldDraft}
                          onValueChange={setFilterFieldDraft}
                          options={filterFields.map(f => ({ value: f.value, label: f.label }))}
                          className="w-full"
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
                          className="w-full"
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
                  </PopoverContent>
                </Popover>

                {/* Group By Popover */}
                <Popover>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      title={t('runs.groupBy')}
                      aria-label={t('runs.groupBy')}
                      className={cn(
                        'inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-xs transition-colors cursor-pointer',
                        runGroupBy
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]',
                      )}
                    >
                      <Layers className="h-3.5 w-3.5" strokeWidth={1.65} />
                      {runGroupBy && (
                        <span className="max-w-[74px] truncate font-mono-num text-[11px]">
                          {runGroupBy.replace(/^config\./, '')}
                        </span>
                      )}
                    </button>
                  </PopoverTrigger>
                  <PopoverContent align="start" className="w-56 overflow-hidden p-1 text-xs">
                    <div className="max-h-60 space-y-0.5 overflow-y-auto pr-1">
                      <div className="px-2 py-1 font-medium text-[var(--ink-muted)]">{t('runs.groupBy')}</div>
                      <button
                        type="button"
                        onClick={() => { setRunGroupBy(''); setRunPage(0); }}
                        className={cn('w-full rounded-lg px-2.5 py-1.5 text-left cursor-pointer', !runGroupBy ? 'bg-[var(--bg-subtle)] font-medium' : 'hover:bg-[var(--bg-hover)]')}
                      >
                        {t('runs.ungrouped')}
                      </button>
                      <button
                        type="button"
                        onClick={() => { setRunGroupBy('groups'); setRunPage(0); }}
                        className={cn('w-full rounded-lg px-2.5 py-1.5 text-left cursor-pointer', runGroupBy === 'groups' ? 'bg-[var(--bg-subtle)] font-medium' : 'hover:bg-[var(--bg-hover)]')}
                      >
                        {t('runs.groupsTitle')}
                      </button>
                      <button
                        type="button"
                        onClick={() => { setRunGroupBy('status'); setRunPage(0); }}
                        className={cn('w-full rounded-lg px-2.5 py-1.5 text-left cursor-pointer', runGroupBy === 'status' ? 'bg-[var(--bg-subtle)] font-medium' : 'hover:bg-[var(--bg-hover)]')}
                      >
                        status
                      </button>
                      {configCols.slice(0, 20).map(c => (
                        <button
                          key={c.path}
                          type="button"
                          onClick={() => { setRunGroupBy(c.path); setRunPage(0); }}
                          className={cn('w-full truncate rounded-lg px-2.5 py-1.5 text-left font-mono-num cursor-pointer', runGroupBy === c.path ? 'bg-[var(--bg-subtle)] font-medium' : 'hover:bg-[var(--bg-hover)]')}
                        >
                          {c.key}
                        </button>
                      ))}
                    </div>
                  </PopoverContent>
                </Popover>

                {/* Sort Popover */}
                <Popover>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      title={t('runs.sort')}
                      aria-label={t('runs.sort')}
                      className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-2 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
                    >
                      <ArrowUpDown className="h-3.5 w-3.5" strokeWidth={1.65} />
                    </button>
                  </PopoverTrigger>
                  <PopoverContent align="start" className="w-60 space-y-2 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-[var(--ink-muted)]">{t('runs.sortBy')}</span>
                      <button
                        type="button"
                        onClick={() => setRunSortDir(d => (d === 'desc' ? 'asc' : 'desc'))}
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                      >
                        {runSortDir === 'desc' ? <ArrowDown className="h-3 w-3" /> : <ArrowUp className="h-3 w-3" />}
                        <span>{runSortDir === 'desc' ? t('runs.sortDesc') : t('runs.sortAsc')}</span>
                      </button>
                    </div>
                    <div className="max-h-56 space-y-0.5 overflow-y-auto pr-1.5">
                      {sortFields.map(f => (
                        <button
                          key={f.value}
                          type="button"
                          onClick={() => setRunSortBy(f.value)}
                          className={cn(
                            'w-full truncate rounded-lg px-2.5 py-1.5 text-left cursor-pointer',
                            runSortBy === f.value ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]' : 'hover:bg-[var(--bg-hover)] text-[var(--ink-secondary)]',
                          )}
                        >
                          {f.label}
                        </button>
                      ))}
                    </div>
                  </PopoverContent>
                </Popover>
              </div>

              {selectedRunList.length > 0 && (
                <button
                  type="button"
                  onClick={() => openCreateManualGroup(selectedRunList)}
                  title={t('runs.saveAsGroup')}
                  aria-label={t('runs.saveAsGroup')}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-2 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.65} />
                </button>
              )}
            </div>

            {/* Active Group Scope Banner — makes it unmistakable that Runs list is filtered to this group */}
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

          {/* VS Code Collapsible Section 1: RUNS */}
          <div className={cn('flex min-h-0 flex-col', runsSectionOpen ? 'flex-1' : 'shrink-0')}>
            <button
              type="button"
              onClick={() => setRunsSectionOpen(v => !v)}
              className="flex h-8 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/45 px-2.5 text-xs font-semibold uppercase tracking-wider text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <span className="flex items-center gap-1">
                {runsSectionOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                <span>{t('runs.title')}</span>
              </span>
              <span className="font-mono-num text-xs font-normal text-[var(--ink-muted)]">
                {filteredRuns.length !== scopedRuns.length
                  ? `${filteredRuns.length}/${scopedRuns.length}`
                  : scopedRuns.length}
              </span>
            </button>

            {runsSectionOpen && (
              <>
                {/* W&B Sub-Header: [Eye toggle all] NAME */}
                <div className="flex h-8 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-2.5 text-xs text-[var(--ink-muted)]">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={toggleAllFilteredRuns}
                      title={allShownSelected ? t('runs.hideAll') : t('runs.showAll')}
                      aria-label={t('runs.toggleAllVisible')}
                      className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                    >
                      {allShownSelected
                        ? <Eye className="h-3.5 w-3.5 text-[var(--ink-primary)]" strokeWidth={1.7} />
                        : <EyeOff className="h-3.5 w-3.5" strokeWidth={1.7} />}
                    </button>
                    <span className="font-semibold tracking-wider">{t('runs.nameCol')}</span>
                  </div>
                  {activeGroup && (
                    <button
                      type="button"
                      onClick={() => onSelectGroup(null)}
                      className="text-[11px] font-medium text-[var(--accent)] hover:underline cursor-pointer"
                    >
                      {t('runs.allRuns')}
                    </button>
                  )}
                </div>

                {/* Runs Scroll List */}
                <div className="min-h-0 flex-1 overflow-y-auto py-1 pr-1">
                  {runs.length === 0 ? (
                    <div className="px-4 py-8 text-center text-xs text-[var(--ink-muted)]">{t('runs.noRuns')}</div>
                  ) : filteredRuns.length === 0 ? (
                    <div className="px-4 py-8 text-center text-xs text-[var(--ink-muted)]">{t('runs.noMatchingRuns')}</div>
                  ) : (
                    <div className="space-y-0.5 px-1.5">
                      {groupedPagedRuns.map(([grpLabel, grpRuns]) => {
                        const allGroupMembers = grpLabel !== null ? (allGroupedRunsMap.get(grpLabel) ?? grpRuns) : grpRuns;
                        const allGroupVisible = allGroupMembers.length > 0 && allGroupMembers.every(r => selectedRunIds.has(r.id));
                        const someGroupVisible = allGroupMembers.some(r => selectedRunIds.has(r.id));
                        const grpColor = grpLabel !== null ? (groupColorMap?.get(grpLabel) ?? runColor(`group:${grpLabel}`)) : undefined;
                        const grpCollapsed = grpLabel !== null && collapsedGroupHeaders.has(grpLabel);
                        return (
                          <div key={grpLabel ?? '__all'}>
                            {grpLabel !== null && (
                              <div className="mt-1.5 flex items-center gap-1 rounded-md bg-[var(--bg-subtle)]/55 px-1.5 py-1 font-mono-num text-[11px] font-medium text-[var(--ink-secondary)]">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setCollapsedGroupHeaders(prev => {
                                      const next = new Set(prev);
                                      if (next.has(grpLabel)) next.delete(grpLabel);
                                      else next.add(grpLabel);
                                      return next;
                                    })
                                  }
                                  className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                                >
                                  {grpCollapsed ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => toggleGroupRuns(grpLabel)}
                                  title={t('runs.toggleGroupVisible')}
                                  className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                                >
                                  {allGroupVisible ? (
                                    <Eye className="h-3 w-3 text-[var(--ink-primary)]" strokeWidth={1.75} />
                                  ) : someGroupVisible ? (
                                    <Eye className="h-3 w-3 opacity-60" strokeWidth={1.75} />
                                  ) : (
                                    <EyeOff className="h-3 w-3 opacity-45" strokeWidth={1.75} />
                                  )}
                                </button>
                                <span
                                  className="h-2 w-2 shrink-0 rounded-xs"
                                  style={{ background: grpColor }}
                                />
                                <span className="min-w-0 flex-1 truncate" title={grpLabel}>{grpLabel}</span>
                                <span className="shrink-0 text-[10px] text-[var(--ink-muted)]">({allGroupMembers.length})</span>
                              </div>
                            )}
                            {!grpCollapsed && grpRuns.map(run => {
                              const visible = selectedRunIds.has(run.id);
                              const pinned = pinnedRunIds.has(run.id);
                              const soloed = scopedRuns.length > 1 && selectedRunIds.size === 1 && visible;
                              const color = runColorMap.get(run.id) ?? runColor(run.id);
                              const hasCustomColor = Boolean(customRunColors?.[run.id]);
                              const fullName = run.name || run.id;
                              return (
                                <div
                                  key={run.id}
                                  onMouseEnter={() => onHoverRun?.(run.id)}
                                  onMouseLeave={() => onHoverRun?.(null)}
                                  className="group relative flex items-center gap-1.5 rounded-lg px-1.5 py-1.5 transition-colors hover:bg-[var(--bg-hover)]"
                                >
                                  <button
                                    type="button"
                                    onClick={() => onToggleRun(run.id)}
                                    aria-label={fullName}
                                    className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                                  >
                                    {visible
                                      ? <Eye className="h-3.5 w-3.5 text-[var(--ink-secondary)]" strokeWidth={1.65} />
                                      : <EyeOff className="h-3.5 w-3.5 opacity-45" strokeWidth={1.65} />}
                                  </button>

                                  {onChangeRunColor ? (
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
                                  )}

                                  <button
                                    type="button"
                                    onClick={() => onInspectRun(run.id)}
                                    title={fullName}
                                    className={cn(
                                      'min-w-0 flex-1 truncate text-left text-xs transition-colors cursor-pointer',
                                      visible ? 'text-[var(--ink-primary)] font-medium' : 'text-[var(--ink-muted)]',
                                    )}
                                  >
                                    {fullName}
                                  </button>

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
                            })}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Clean W&B Pagination Bar */}
                {orderedDisplayRuns.length > RUNS_PAGE_SIZE && (
                  <div className="flex h-9 shrink-0 items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-xs text-[var(--ink-muted)]">
                    <span className="font-mono-num">
                      {t('runs.pageRange', {
                        from: safeRunPage * RUNS_PAGE_SIZE + 1,
                        to: Math.min((safeRunPage + 1) * RUNS_PAGE_SIZE, orderedDisplayRuns.length),
                        total: orderedDisplayRuns.length,
                      })}
                    </span>
                    <div className="flex items-center gap-0.5">
                      <button
                        type="button"
                        disabled={safeRunPage === 0}
                        onClick={() => setRunPage(p => Math.max(0, p - 1))}
                        className="inline-flex h-6 w-6 items-center justify-center rounded hover:bg-[var(--bg-hover)] disabled:opacity-35 cursor-pointer"
                      >
                        <ChevronLeft className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={safeRunPage >= totalRunPages - 1}
                        onClick={() => setRunPage(p => Math.min(totalRunPages - 1, p + 1))}
                        className="inline-flex h-6 w-6 items-center justify-center rounded hover:bg-[var(--bg-hover)] disabled:opacity-35 cursor-pointer"
                      >
                        <ChevronRight className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          {/* VS Code Collapsible Section 2: GROUPS (Recorded + Manual with search & full CRUD) */}
          <div className="flex shrink-0 flex-col border-t border-[var(--border-subtle)]">
            <div className="flex h-8 shrink-0 items-center justify-between bg-[var(--bg-subtle)]/45 px-2.5 text-xs font-semibold uppercase tracking-wider text-[var(--ink-secondary)]">
              <button
                type="button"
                onClick={() => setGroupsSectionOpen(v => !v)}
                className="flex flex-1 items-center gap-1 text-left hover:text-[var(--ink-primary)] cursor-pointer"
              >
                {groupsSectionOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                <span>{t('runs.groupsTitle')}</span>
                <span className="ml-1 font-mono-num text-xs font-normal text-[var(--ink-muted)]">{groups.length}</span>
              </button>
              <button
                type="button"
                onClick={() => openCreateManualGroup()}
                title={t('runs.newGroup')}
                aria-label={t('runs.newGroup')}
                className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={1.8} />
              </button>
            </div>

            {groupsSectionOpen && (
              <div className="flex flex-col gap-1.5 border-t border-[var(--border-subtle)] px-2 py-2">
                {/* Recorded vs Manual filter tabs */}
                {groups.length > 0 && (
                  <div className="grid grid-cols-3 gap-0.5 rounded-lg bg-[var(--bg-subtle)] p-0.5 text-[11px]">
                    {(
                      [
                        { id: 'all', label: t('runs.allGroups'), count: groups.length },
                        { id: 'recorded', label: t('runs.recordedGroups'), count: recordedGroups.length },
                        { id: 'manual', label: t('runs.manualGroups'), count: manualGroups.length },
                      ] as const
                    ).map(tab => (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setGroupSourceFilter(tab.id)}
                        className={cn(
                          'truncate rounded-md px-1.5 py-0.5 text-center transition-colors cursor-pointer',
                          groupSourceFilter === tab.id
                            ? 'bg-[var(--bg-surface)] font-medium text-[var(--ink-primary)] shadow-2xs'
                            : 'text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]',
                        )}
                      >
                        {tab.label} ({tab.count})
                      </button>
                    ))}
                  </div>
                )}

                {/* Group Search when there are many groups */}
                {groups.length > 5 && (
                  <div className="flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 focus-within:border-[var(--border-default)]">
                    <Search className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
                    <input
                      type="text"
                      value={groupSearch}
                      onChange={e => setGroupSearch(e.target.value)}
                      placeholder={t('runs.searchGroups')}
                      className="min-w-0 flex-1 bg-transparent text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
                    />
                    {groupSearch && (
                      <button
                        type="button"
                        onClick={() => setGroupSearch('')}
                        className="text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                )}

                <div className="max-h-56 overflow-y-auto pr-0.5">
                  {visibleGroups.length === 0 ? (
                    <div className="px-2 py-3 text-center text-xs text-[var(--ink-muted)]">
                      {groupSourceFilter === 'manual' ? t('runs.noManualGroups') : t('runs.noGroups')}
                    </div>
                  ) : (
                    <div className="space-y-0.5">
                      {visibleGroups.map(group => {
                        const isManual = groupSourceOf(group) === 'manual';
                        const isActive = activeGroupId === group.id;
                        return (
                          <div
                            key={group.id}
                            className={cn(
                              'group/grp relative flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs transition-colors',
                              isActive
                                ? 'bg-[var(--accent-soft)] font-medium text-[var(--accent)]'
                                : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                            )}
                          >
                            <button
                              type="button"
                              onClick={() => onSelectGroup(isActive ? null : group.id)}
                              className="flex min-w-0 flex-1 items-center gap-1.5 text-left cursor-pointer"
                              title={isManual ? t('runs.manualGroupHint') : t('runs.recordedGroupHint')}
                            >
                              {isManual ? (
                                <Users className="h-3 w-3 shrink-0 opacity-70" strokeWidth={1.65} />
                              ) : (
                                <Database className="h-3 w-3 shrink-0 opacity-65" strokeWidth={1.65} />
                              )}
                              <span className="min-w-0 flex-1 truncate">{group.name}</span>
                              <span className="shrink-0 font-mono-num text-[11px] opacity-70">
                                {group.runs.length}
                              </span>
                            </button>
                            {isManual && (
                              <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/grp:opacity-100">
                                <button
                                  type="button"
                                  onClick={e => {
                                    e.stopPropagation();
                                    openEditManualGroup(group);
                                  }}
                                  title={t('runs.editGroup')}
                                  className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-[var(--bg-active)] cursor-pointer"
                                >
                                  <Pencil className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  onClick={e => {
                                    e.stopPropagation();
                                    setDeleteConfirmGroup(group);
                                  }}
                                  title={t('runs.deleteGroup')}
                                  className="inline-flex h-5 w-5 items-center justify-center rounded hover:bg-[var(--bg-active)] hover:text-[var(--status-err)] cursor-pointer"
                                >
                                  <Trash2 className="h-3 w-3" />
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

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
            <Button type="button" variant="ghost" size="sm" onClick={() => setDeleteConfirmGroup(null)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={groupActionBusy}
              onClick={() => void handleConfirmDeleteGroup()}
            >
              {t('common.delete')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </aside>
  );
});
