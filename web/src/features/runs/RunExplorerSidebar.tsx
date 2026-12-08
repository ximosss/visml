import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown, ArrowUp, ArrowUpDown, ChevronDown, ChevronLeft, ChevronRight,
  Eye, EyeOff, Filter, Focus, GitCompare, Info, Layers, List, Pin, RotateCcw, Search, Table2, X,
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
import { Input } from '../../components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { Select } from '../../components/ui/select';
import { RunTable } from './RunTable';

const RUNS_PAGE_SIZE = 20;
const DEFAULT_SIDEBAR_WIDTH = 276;
const MIN_SIDEBAR_WIDTH = 220;
const MAX_SIDEBAR_WIDTH = 480;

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

export function RunExplorerSidebar({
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
  const [groupsSectionOpen, setGroupsSectionOpen] = useState(false);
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

  const runGroupBy = controlledGroupBy !== undefined ? controlledGroupBy : internalGroupBy;
  const setRunGroupBy = (next: string) => {
    if (onChangeRunGroupBy) onChangeRunGroupBy(next);
    else setInternalGroupBy(next);
  };

  const pinnedRunIds = controlledPinnedRunIds ?? internalPinnedRunIds;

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

  const { configCols, summaryCols } = useMemo(() => extractRunColumns(runs), [runs]);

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
      }),
    [runs, runSearch, runRegex, runFilters, runSortBy, runSortDir, runGroupBy, pinnedRunIds],
  );

  const allGroupedRunsMap = useMemo(() => {
    const map = new Map<string, Run[]>();
    if (!runGroupBy) return map;
    for (const [label, list] of groupExplorerRuns(filteredRuns, runGroupBy)) {
      if (label !== null) map.set(label, list);
    }
    return map;
  }, [filteredRuns, runGroupBy]);

  const totalRunPages = Math.max(1, Math.ceil(filteredRuns.length / RUNS_PAGE_SIZE));
  const safeRunPage = Math.min(runPage, totalRunPages - 1);
  const pagedRuns = useMemo(
    () => filteredRuns.slice(safeRunPage * RUNS_PAGE_SIZE, (safeRunPage + 1) * RUNS_PAGE_SIZE),
    [filteredRuns, safeRunPage],
  );
  const groupedPagedRuns = useMemo(
    () => groupExplorerRuns(pagedRuns, runGroupBy),
    [pagedRuns, runGroupBy],
  );

  const selectedRunList = useMemo(
    () => runs.filter(r => selectedRunIds.has(r.id)).map(r => r.id),
    [runs, selectedRunIds],
  );

  const allShownSelected = filteredRuns.length > 0 && filteredRuns.every(r => selectedRunIds.has(r.id));

  const filterFields = useMemo(
    () => [
      { value: 'status', label: 'status' },
      { value: 'name', label: 'name' },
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
    const isCurrentlySolo = runs.length > 1 && selectedRunIds.size === 1 && selectedRunIds.has(runId);
    onSelectGroup(null);
    if (isCurrentlySolo) {
      const validIds = new Set(runs.map(r => r.id));
      const saved = preSoloSelectionRef.current
        ? [...preSoloSelectionRef.current].filter(id => validIds.has(id))
        : [];
      preSoloSelectionRef.current = null;
      if (saved.length > 1) {
        onSetSelectedRunIds(new Set(saved));
      } else {
        onSetSelectedRunIds(new Set(runs.slice(0, 200).map(r => r.id)));
      }
      return;
    }
    if (selectedRunIds.size > 1) {
      preSoloSelectionRef.current = new Set(selectedRunIds);
    }
    onSetSelectedRunIds(new Set([runId]));
  }

  function toggleAllFilteredRuns() {
    onSelectGroup(null);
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
    onSelectGroup(null);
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
            title={t('runs.visualized', { n: selectedRunList.length })}
          >
            {selectedRunList.length}/{runs.length}
          </span>
        </div>
        <div className="flex items-center gap-0.5">
          {runs.length >= 2 && (
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => onOpenCompare([selectedRunList[0] ?? runs[0].id, selectedRunList[1] ?? runs[1].id])}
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

            {/* W&B Compact Action Bar: Filter | Group | Sort */}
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
                        onClick={() => { setRunGroupBy('status'); setRunPage(0); }}
                        className={cn('w-full rounded-lg px-2.5 py-1.5 text-left cursor-pointer', runGroupBy === 'status' ? 'bg-[var(--bg-subtle)] font-medium' : 'hover:bg-[var(--bg-hover)]')}
                      >
                        status
                      </button>
                      <button
                        type="button"
                        onClick={() => { setRunGroupBy('groups'); setRunPage(0); }}
                        className={cn('w-full rounded-lg px-2.5 py-1.5 text-left cursor-pointer', runGroupBy === 'groups' ? 'bg-[var(--bg-subtle)] font-medium' : 'hover:bg-[var(--bg-hover)]')}
                      >
                        groups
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

              {activeGroupId && (
                <button
                  type="button"
                  onClick={() => onSelectGroup(null)}
                  className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 text-xs text-[var(--accent)] cursor-pointer"
                >
                  <span className="max-w-[80px] truncate">{activeGroup?.name}</span>
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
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
                        return (
                          <div key={grpLabel ?? '__all'}>
                            {grpLabel !== null && (
                              <div className="mt-1.5 flex items-center gap-1.5 rounded-md bg-[var(--bg-subtle)]/55 px-1.5 py-1 font-mono-num text-[11px] font-medium text-[var(--ink-secondary)]">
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
                                  className="h-2.5 w-2.5 shrink-0 rounded-xs"
                                  style={{ background: grpColor }}
                                />
                                <span className="min-w-0 flex-1 truncate" title={grpLabel}>{grpLabel}</span>
                                <span className="shrink-0 text-[10px] text-[var(--ink-muted)]">({allGroupMembers.length})</span>
                              </div>
                            )}
                            {grpRuns.map(run => {
                              const visible = selectedRunIds.has(run.id);
                              const pinned = pinnedRunIds.has(run.id);
                              const soloed = runs.length > 1 && selectedRunIds.size === 1 && visible;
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
                                    {runs.length > 1 && (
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
                {filteredRuns.length > RUNS_PAGE_SIZE && (
                  <div className="flex h-9 shrink-0 items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-xs text-[var(--ink-muted)]">
                    <span className="font-mono-num">
                      {t('runs.pageRange', {
                        from: safeRunPage * RUNS_PAGE_SIZE + 1,
                        to: Math.min((safeRunPage + 1) * RUNS_PAGE_SIZE, filteredRuns.length),
                        total: filteredRuns.length,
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

          {/* VS Code Collapsible Section 2: GROUPS */}
          <div className="flex shrink-0 flex-col border-t border-[var(--border-subtle)]">
            <button
              type="button"
              onClick={() => setGroupsSectionOpen(v => !v)}
              className="flex h-8 shrink-0 items-center justify-between bg-[var(--bg-subtle)]/45 px-2.5 text-xs font-semibold uppercase tracking-wider text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <span className="flex items-center gap-1">
                {groupsSectionOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                <span>{t('runs.groupsTitle')}</span>
              </span>
              <span className="font-mono-num text-xs font-normal text-[var(--ink-muted)]">{groups.length}</span>
            </button>

            {groupsSectionOpen && (
              <div className="max-h-44 overflow-y-auto px-2 py-1.5 pr-2.5">
                {groups.length === 0 ? (
                  <div className="px-2 py-3 text-center text-xs text-[var(--ink-muted)]">{t('runs.noGroups')}</div>
                ) : (
                  <div className="space-y-0.5">
                    {groups.map(group => (
                      <button
                        key={group.id}
                        type="button"
                        onClick={() => onSelectGroup(activeGroupId === group.id ? null : group.id)}
                        className={cn(
                          'flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer',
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
                )}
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
    </aside>
  );
}
