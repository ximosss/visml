import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown, ArrowUp, ChevronDown, ChevronRight, Columns3, GitCompare, GripVertical, Layers, Maximize2,
} from 'lucide-react';
import type {
  Api, Run, StructuredFilterRule, TableCatalogEntry, TableCellValue, TableRowRecord,
} from '../../lib/api';
import { isMediaRef, isMediaRefList, serializeFilterRules } from '../../lib/tables';
import { formatCompactNumber, runColor, shortRunLabel } from '../../lib/colors';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { MediaAsset } from './MediaAsset';
import { OpenInTabButton } from './OpenInTabButton';
import type { TabTarget } from '../../lib/openTab';

const PAGE_SIZE = 50;

export interface CollapsibleTableSectionProps {
  api: Api;
  projectId: string;
  runs: Run[];
  selectedRunIds: string[];
  runColorMap?: Map<string, string>;
  hoverRunId?: string | null;
  entry: TableCatalogEntry;
  /** Optional display title overriding entry.key (e.g. stripping redundant section prefix). */
  displayTitle?: string;
  revision: number;
  expanded: boolean;
  onToggleExpanded: () => void;
  /** Optional badge/icon rendered after title + grip (e.g. standalone section pin indicator). */
  headerPrefixExtra?: React.ReactNode;
  /** Optional extra hover actions rendered before Group by Run / Columns (e.g. standalone section pin/move). */
  headerActionsExtra?: React.ReactNode;
  /** Group rows vertically by Run when multiple runs are visible (degrades to flat single table for 1 run). */
  defaultGroupByRun?: boolean;
  /** When grouped by Run, expand only the first run group by default (used for Metrics summary tables). */
  defaultExpandOnlyFirstRunGroup?: boolean;
  search?: string;
  filters?: StructuredFilterRule[];
  sortBy?: string;
  descending?: boolean;
  onSortChange?: (field: string, descending: boolean) => void;
  selectedRowIds?: ReadonlySet<string>;
  onToggleSelectRow?: (row: TableRowRecord) => void;
  onToggleSelectMany?: (rows: TableRowRecord[], select: boolean) => void;
  onCompareRows?: (title: string, rows: TableRowRecord[]) => void;
  onRowsSnapshot?: (key: string, rows: TableRowRecord[], total: number) => void;
  onInspectRun?: (runId: string) => void;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  draggableHeader?: boolean;
  onHeaderDragStart?: () => void;
  onHeaderDragEnd?: () => void;
  onSectionDrop?: () => void;
  /** When set, the header shows an "open in tab" action for this table. */
  tabTarget?: TabTarget;
  /** `section`: collapsible block with its own header; `card`: a panel-style card inside a metrics section (always expanded). */
  variant?: 'section' | 'card';
  className?: string;
}

function renderCellContent(
  value: TableCellValue | undefined,
  opts: {
    api: Api;
    projectId: string;
    runId: string;
    compact?: boolean;
  },
) {
  if (value === null || value === undefined) {
    return <span className="text-[var(--ink-muted)]">—</span>;
  }
  if (isMediaRef(value)) {
    return (
      <MediaAsset
        api={opts.api}
        projectId={opts.projectId}
        runId={opts.runId}
        media={value}
        compact={opts.compact}
      />
    );
  }
  if (isMediaRefList(value)) {
    return (
      <div className="flex flex-wrap gap-1.5">
        {value.map((item, idx) => (
          <MediaAsset
            key={`${item.path ?? item.resource_id ?? idx}-${idx}`}
            api={opts.api}
            projectId={opts.projectId}
            runId={opts.runId}
            media={item}
            compact={opts.compact}
          />
        ))}
      </div>
    );
  }
  if (typeof value === 'boolean') {
    return <Badge variant={value ? 'ok' : 'neutral'}>{value ? 'true' : 'false'}</Badge>;
  }
  if (typeof value === 'number') {
    return <span className="font-mono-num">{formatCompactNumber(value, 4)}</span>;
  }
  if (typeof value === 'string') {
    return (
      <span
        className={cn(
          'block whitespace-pre-wrap break-words text-xs leading-relaxed text-[var(--ink-primary)]',
          opts.compact ? 'line-clamp-4 max-w-[260px]' : '',
        )}
        title={value.length > 140 ? value : undefined}
      >
        {value}
      </span>
    );
  }
  return (
    <pre className="max-h-28 max-w-[260px] overflow-auto rounded bg-[var(--code-bg)] p-1.5 font-mono-num text-[11px] text-[var(--ink-secondary)]">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

/**
 * Vertically stackable, reorderable, collapsible table section with lazy loading,
 * per-table independent sorting, vertical collapsible Group by Run (degrading cleanly
 * to a single-run table when 1 run is selected), per-table column visibility, and row compare.
 */
export function CollapsibleTableSection({
  api,
  projectId,
  runs,
  selectedRunIds,
  runColorMap,
  hoverRunId = null,
  entry,
  displayTitle,
  revision,
  expanded,
  onToggleExpanded,
  headerPrefixExtra,
  headerActionsExtra,
  defaultGroupByRun = false,
  defaultExpandOnlyFirstRunGroup = false,
  search = '',
  filters = [],
  sortBy,
  descending,
  onSortChange,
  selectedRowIds,
  onToggleSelectRow,
  onToggleSelectMany,
  onCompareRows,
  onRowsSnapshot,
  onInspectRun,
  canMoveUp = false,
  canMoveDown = false,
  onMoveUp,
  onMoveDown,
  draggableHeader = false,
  onHeaderDragStart,
  onHeaderDragEnd,
  onSectionDrop,
  tabTarget,
  variant = 'section',
  className,
}: CollapsibleTableSectionProps) {
  const { locale, t } = useI18n();
  const zh = locale === 'zh-CN';
  const asCard = variant === 'card';

  // Strictly follow runs enabled in the left Run Explorer
  const availableRunIds = useMemo(() => {
    const entryRunSet = new Set(entry.runs);
    if (selectedRunIds.length === 0) return [];
    return selectedRunIds.filter(rid => entryRunSet.has(rid));
  }, [entry.runs, selectedRunIds]);

  const [groupByRun, setGroupByRun] = useState(defaultGroupByRun);
  const [expandedRunGroups, setExpandedRunGroups] = useState<Record<string, boolean>>({});

  const [localSortBy, setLocalSortBy] = useState('step');
  const [localDescending, setLocalDescending] = useState(true);
  const [hiddenCols, setHiddenCols] = useState<Set<string>>(() => new Set());
  const [offset, setOffset] = useState(0);

  const [rows, setRows] = useState<TableRowRecord[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [columns, setColumns] = useState<string[]>(() => entry.columns);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inspectRow, setInspectRow] = useState<TableRowRecord | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const [isNearViewport, setIsNearViewport] = useState(() => typeof IntersectionObserver === 'undefined');
  const loadedQuerySigRef = useRef('');

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') {
      setIsNearViewport(true);
      return;
    }
    const node = sectionRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      entries => {
        for (const item of entries) {
          if (item.target === node) {
            setIsNearViewport(item.isIntersecting);
          }
        }
      },
      { rootMargin: '240px 0px', threshold: 0 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const effectiveSortBy = sortBy ?? localSortBy;
  const effectiveDescending = descending ?? localDescending;

  const onRowsSnapshotRef = useRef(onRowsSnapshot);
  onRowsSnapshotRef.current = onRowsSnapshot;

  const applicableFilters = useMemo(() => {
    const allowed = new Set(['run', 'run_id', 'step', 'key', 'row_index', ...entry.columns, ...columns]);
    return serializeFilterRules(filters).filter(rule => allowed.has(rule.field));
  }, [filters, entry.columns, columns]);

  const querySortBy = useMemo(() => {
    const allowed = new Set(['run', 'run_id', 'step', 'key', 'row_index', ...entry.columns, ...columns]);
    return allowed.has(effectiveSortBy) ? effectiveSortBy : 'step';
  }, [effectiveSortBy, entry.columns, columns]);

  const filtersKey = JSON.stringify(applicableFilters);
  const availableRunsKey = availableRunIds.join('\0');

  useEffect(() => {
    setOffset(0);
  }, [entry.key, search, filtersKey, availableRunsKey, querySortBy, effectiveDescending]);

  const querySig = `${projectId}\0${entry.key}\0${availableRunsKey}\0${search.trim()}\0${filtersKey}\0${querySortBy}\0${effectiveDescending}\0${offset}\0${revision}`;

  useEffect(() => {
    if (!expanded || !isNearViewport) return;
    if (runs.length > 0 && availableRunIds.length === 0) {
      loadedQuerySigRef.current = querySig;
      setRows([]);
      setTotal(0);
      setLoading(false);
      onRowsSnapshotRef.current?.(entry.key, [], 0);
      return;
    }
    if (loadedQuerySigRef.current === querySig) return;
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);

    const tableRunIds =
      availableRunIds.length > 0 && availableRunIds.length < entry.runs.length
        ? availableRunIds.slice(0, 2000)
        : null;
    api
      .queryTables(
        projectId,
        {
          run_ids: tableRunIds,
          keys: [entry.key],
          search: search.trim() || null,
          filters: applicableFilters,
          sort_by: querySortBy,
          descending: effectiveDescending,
          limit: PAGE_SIZE,
          offset,
        },
        ctrl.signal,
      )
      .then(res => {
        if (ctrl.signal.aborted) return;
        loadedQuerySigRef.current = querySig;
        setRows(res.items);
        setTotal(res.total);
        if (res.columns.length > 0) setColumns(res.columns);
        onRowsSnapshotRef.current?.(entry.key, res.items, res.total);
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Failed to load table rows');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });

    return () => ctrl.abort();
  }, [api, projectId, entry.key, expanded, isNearViewport, querySig, availableRunsKey, runs.length, search, filtersKey, querySortBy, effectiveDescending, offset, revision]);

  const runMetaMap = useMemo(() => {
    const map = new Map<string, { label: string; color: string }>();
    runs.forEach((r, idx) => {
      map.set(r.id, {
        label: shortRunLabel(r.name, r.id),
        color: runColorMap?.get(r.id) ?? runColor(r.id, idx),
      });
    });
    return map;
  }, [runs, runColorMap]);

  const visibleColumns = useMemo(
    () => columns.filter(c => !hiddenCols.has(c)),
    [columns, hiddenCols],
  );

  // Group rows by run_id (preserving left Run Explorer order)
  const groupedByRun = useMemo(() => {
    const map = new Map<string, TableRowRecord[]>();
    for (const row of rows) {
      const list = map.get(row.run_id) ?? [];
      list.push(row);
      map.set(row.run_id, list);
    }
    const orderRank = new Map(availableRunIds.map((id, idx) => [id, idx]));
    return [...map.entries()].sort(([a], [b]) => {
      const ra = orderRank.get(a) ?? Number.MAX_SAFE_INTEGER;
      const rb = orderRank.get(b) ?? Number.MAX_SAFE_INTEGER;
      return ra !== rb ? ra - rb : a.localeCompare(b);
    });
  }, [rows, availableRunIds]);

  const canGroupByRun = availableRunIds.length > 1;
  const isGroupedView = canGroupByRun && groupByRun && groupedByRun.length > 1;

  // Initialize collapsible run group states (only 1st expanded when defaultExpandOnlyFirstRunGroup is true)
  useEffect(() => {
    if (groupedByRun.length === 0) return;
    setExpandedRunGroups(prev => {
      let changed = false;
      const next = { ...prev };
      groupedByRun.forEach(([rid], idx) => {
        if (next[rid] === undefined) {
          next[rid] = defaultExpandOnlyFirstRunGroup ? idx === 0 : true;
          changed = true;
        }
      });
      return changed ? next : prev;
    });
  }, [groupedByRun, defaultExpandOnlyFirstRunGroup]);

  function handleSortHeader(col: string) {
    const nextDesc = effectiveSortBy === col ? !effectiveDescending : true;
    if (onSortChange) {
      onSortChange(col, nextDesc);
    } else {
      setLocalSortBy(col);
      setLocalDescending(nextDesc);
    }
  }

  function toggleColumnVisible(col: string) {
    setHiddenCols(prev => {
      const next = new Set(prev);
      if (next.has(col)) next.delete(col);
      else next.add(col);
      return next;
    });
  }

  const selectable = Boolean(selectedRowIds && onToggleSelectRow);
  const pickedRowsHere = useMemo(
    () => (selectedRowIds ? rows.filter(r => selectedRowIds.has(r.id)) : []),
    [rows, selectedRowIds],
  );
  const allVisibleSelected = selectable && rows.length > 0 && pickedRowsHere.length === rows.length;
  // Hide redundant Run column when only 1 run is visible OR when rows are grouped under per-run headers
  const showRunColumn = availableRunIds.length !== 1 && !isGroupedView;
  const totalCols = (selectable ? 1 : 0) + (showRunColumn ? 1 : 0) + 1 + visibleColumns.length + 1;
  const displayCount = total !== null ? total : entry.count;
  const pageCount = Math.max(1, Math.ceil((total ?? 0) / PAGE_SIZE));
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;

  function renderDataRow(row: TableRowRecord) {
    const meta = runMetaMap.get(row.run_id) ?? { label: row.run_id, color: '#2563eb' };
    const checked = selectedRowIds?.has(row.id) ?? false;
    const dimmed = hoverRunId !== null && hoverRunId !== row.run_id;
    return (
      <tr
        key={row.id}
        className={cn(
          'align-top transition-all',
          checked ? 'bg-[var(--accent-soft)]/30' : 'hover:bg-[var(--bg-hover)]/45',
          dimmed && 'opacity-35',
        )}
      >
        {selectable && (
          <td className="px-3 py-2.5">
            <input
              type="checkbox"
              checked={checked}
              onChange={() => onToggleSelectRow?.(row)}
              aria-label={zh ? '勾选此行用于对比' : 'Select row to compare'}
              className="accent-[var(--accent)] cursor-pointer"
            />
          </td>
        )}
        {showRunColumn && (
          <td className="whitespace-nowrap px-3 py-2.5">
            <button
              type="button"
              onClick={() => onInspectRun?.(row.run_id)}
              className="inline-flex items-center gap-1.5 font-mono-num text-[11.5px] text-[var(--ink-secondary)] hover:text-[var(--accent)] cursor-pointer"
            >
              <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: meta.color }} />
              <span className="max-w-[140px] truncate">{meta.label}</span>
            </button>
          </td>
        )}
        <td className="whitespace-nowrap px-3 py-2.5 font-mono-num text-[var(--ink-secondary)]">
          {row.step}
        </td>
        {visibleColumns.map(col => (
          <td key={col} className="px-3 py-2.5">
            {renderCellContent(row.cells[col], {
              api,
              projectId,
              runId: row.run_id,
              compact: true,
            })}
          </td>
        ))}
        <td className="px-2 py-2.5 text-right">
          <Button
            size="icon-sm"
            variant="ghost"
            onClick={() => setInspectRow(row)}
            title={zh ? '查看行详情' : 'Inspect row'}
            aria-label={zh ? '查看行详情' : 'Inspect row'}
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </Button>
        </td>
      </tr>
    );
  }

  return (
    <section
      ref={sectionRef}
      onDragOver={onSectionDrop ? e => e.preventDefault() : undefined}
      onDrop={onSectionDrop ? e => { e.stopPropagation(); onSectionDrop(); } : undefined}
      className={cn(
        asCard
          ? 'group relative space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 transition-colors hover:border-[var(--border-default)]'
          : 'space-y-2',
        className,
      )}
      style={asCard ? { boxShadow: 'var(--shadow-card)' } : undefined}
    >
      {/* Collapsible Section Header */}
      <div
        draggable={draggableHeader}
        onDragStart={onHeaderDragStart}
        onDragEnd={onHeaderDragEnd}
        className={cn('group flex items-center justify-between gap-2', asCard && 'relative min-h-[24px] cursor-grab active:cursor-grabbing')}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            onClick={asCard ? undefined : onToggleExpanded}
            className={cn(
              'inline-flex min-w-0 items-center gap-1.5 text-sm font-medium text-[var(--ink-secondary)] transition-colors',
              asCard ? 'cursor-[inherit]' : 'hover:text-[var(--ink-primary)] cursor-pointer',
            )}
          >
            {!asCard && (expanded ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />)}
            <span className="truncate text-sm font-medium text-[var(--ink-primary)]">{displayTitle ?? entry.key}</span>
            <span className="shrink-0 font-mono-num text-xs opacity-70">
              {zh ? `${displayCount} 行` : `${displayCount} rows`}
            </span>
            {entry.media_kinds.length > 0 && (
              <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-num text-[10px] text-[var(--ink-muted)]">
                {entry.media_kinds.join(' · ')}
              </span>
            )}
          </button>
          {draggableHeader && (
            <GripVertical
              className={cn(
                'text-[var(--ink-muted)] opacity-0 transition-opacity',
                asCard
                  ? 'absolute -left-3 top-1/2 h-3 w-3 -translate-y-1/2 group-hover:opacity-65'
                  : 'h-3.5 w-3.5 shrink-0 cursor-grab group-hover:opacity-75',
              )}
            />
          )}
          {headerPrefixExtra}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {tabTarget && (
            <OpenInTabButton
              variant="icon"
              target={tabTarget}
              title={displayTitle ?? entry.key}
              className="h-6 w-6 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
            />
          )}
          {headerActionsExtra}
          {(onMoveUp || onMoveDown) && (
            <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
              {onMoveUp && (
                <button
                  type="button"
                  disabled={!canMoveUp}
                  onClick={onMoveUp}
                  title={zh ? '上移表格' : 'Move table up'}
                  aria-label={zh ? '上移表格' : 'Move table up'}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30 cursor-pointer"
                >
                  <ArrowUp className="h-3.5 w-3.5" />
                </button>
              )}
              {onMoveDown && (
                <button
                  type="button"
                  disabled={!canMoveDown}
                  onClick={onMoveDown}
                  title={zh ? '下移表格' : 'Move table down'}
                  aria-label={zh ? '下移表格' : 'Move table down'}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-30 cursor-pointer"
                >
                  <ArrowDown className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}

          {expanded && onCompareRows && pickedRowsHere.length >= 2 && (
            <Button
              size="sm"
              variant="secondary"
              className="h-6 gap-1 px-2 text-[11px]"
              onClick={() => onCompareRows(entry.key, pickedRowsHere)}
            >
              <GitCompare className="h-3 w-3" />
              <span>{zh ? `对比 (${pickedRowsHere.length})` : `Compare (${pickedRowsHere.length})`}</span>
            </Button>
          )}

          {expanded && canGroupByRun && (
            <Button
              size="sm"
              variant={groupByRun ? 'secondary' : 'ghost'}
              className={cn('h-6 gap-1 px-2 text-[11px]', groupByRun && 'text-[var(--accent)]')}
              onClick={() => setGroupByRun(v => !v)}
              title={zh ? '按实验分组折叠显示' : 'Group rows by run'}
            >
              <Layers className="h-3 w-3" strokeWidth={1.65} />
              <span>{zh ? '按实验分组' : 'Group by Run'}</span>
            </Button>
          )}

          {expanded && columns.length > 0 && (
            <Popover>
              <PopoverTrigger asChild>
                <Button size="sm" variant="ghost" className="h-6 gap-1 px-2 text-[11px]" title={t('tables.columns')}>
                  <Columns3 className="h-3.5 w-3.5" />
                  <span>{t('tables.columns')}</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-56 space-y-1.5 text-xs">
                <div className="flex items-center justify-between pb-1">
                  <span className="font-medium text-[var(--ink-secondary)]">{t('tables.columns')}</span>
                  {hiddenCols.size > 0 && (
                    <button
                      type="button"
                      onClick={() => setHiddenCols(new Set())}
                      className="text-[11px] text-[var(--accent)] cursor-pointer"
                    >
                      {t('runs.showAll')}
                    </button>
                  )}
                </div>
                <div className="max-h-56 space-y-1 overflow-y-auto pr-1">
                  {columns.map(col => (
                    <label key={col} className="flex items-center gap-2 rounded px-1.5 py-1 hover:bg-[var(--bg-hover)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={!hiddenCols.has(col)}
                        onChange={() => toggleColumnVisible(col)}
                        className="accent-[var(--accent)]"
                      />
                      <span className="truncate font-mono-num">{col}</span>
                    </label>
                  ))}
                </div>
              </PopoverContent>
            </Popover>
          )}
        </div>
      </div>

      {/* Collapsible Table Card */}
      {expanded && (
        <div
          className={cn(
            'overflow-hidden border border-[var(--border-subtle)] bg-[var(--bg-surface)]',
            asCard ? 'rounded-lg' : 'rounded-2xl',
          )}
          style={asCard ? undefined : { boxShadow: 'var(--shadow-card)' }}
        >
          {error && (
            <div className="px-4 py-2.5 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
              {error}
            </div>
          )}

          {loading && rows.length === 0 ? (
            <div className="space-y-2 p-4">
              {[1, 2, 3].map(i => (
                <div key={i} className="h-12 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
              ))}
            </div>
          ) : rows.length === 0 ? (
            <div className="px-6 py-8 text-center text-xs text-[var(--ink-muted)]">
              {t('tables.noMatchingRows')}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/55 text-[11px] font-medium text-[var(--ink-muted)]">
                    {selectable && (
                      <th className="w-9 px-3 py-2">
                        <input
                          type="checkbox"
                          checked={allVisibleSelected}
                          onChange={() => onToggleSelectMany?.(rows, !allVisibleSelected)}
                          aria-label={zh ? '全选本页行' : 'Select all visible rows'}
                          className="accent-[var(--accent)] cursor-pointer"
                        />
                      </th>
                    )}
                    {showRunColumn && (
                      <th className="whitespace-nowrap px-3 py-2">
                        <button
                          type="button"
                          onClick={() => handleSortHeader('run_id')}
                          className="inline-flex items-center gap-1 hover:text-[var(--ink-primary)] cursor-pointer"
                        >
                          <span>{zh ? '实验' : 'Run'}</span>
                          {querySortBy === 'run_id' && (effectiveDescending ? <ArrowDown className="h-3 w-3" /> : <ArrowUp className="h-3 w-3" />)}
                        </button>
                      </th>
                    )}
                    <th className="whitespace-nowrap px-3 py-2">
                      <button
                        type="button"
                        onClick={() => handleSortHeader('step')}
                        className="inline-flex items-center gap-1 hover:text-[var(--ink-primary)] cursor-pointer"
                      >
                        <span>{zh ? '步数' : 'Step'}</span>
                        {querySortBy === 'step' && (effectiveDescending ? <ArrowDown className="h-3 w-3" /> : <ArrowUp className="h-3 w-3" />)}
                      </button>
                    </th>
                    {visibleColumns.map(col => (
                      <th key={col} className="whitespace-nowrap px-3 py-2 font-mono-num">
                        <button
                          type="button"
                          onClick={() => handleSortHeader(col)}
                          className="inline-flex items-center gap-1 hover:text-[var(--ink-primary)] cursor-pointer"
                        >
                          <span>{col}</span>
                          {querySortBy === col && (effectiveDescending ? <ArrowDown className="h-3 w-3" /> : <ArrowUp className="h-3 w-3" />)}
                        </button>
                      </th>
                    ))}
                    <th className="w-10 px-2 py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {isGroupedView
                    ? groupedByRun.map(([rid, groupRows]) => {
                        const meta = runMetaMap.get(rid) ?? { label: rid, color: '#2563eb' };
                        const groupOpen = expandedRunGroups[rid] ?? true;
                        const dimmed = hoverRunId !== null && hoverRunId !== rid;
                        const groupAllSelected = selectable && groupRows.length > 0 && groupRows.every(r => selectedRowIds?.has(r.id));
                        return (
                          <Fragment key={rid}>
                            <tr className={cn('bg-[var(--bg-canvas)]/75 transition-opacity', dimmed && 'opacity-35')}>
                              <td colSpan={totalCols} className="px-3 py-2">
                                <div className="flex items-center justify-between gap-2">
                                  <div className="flex min-w-0 items-center gap-2">
                                    {selectable && (
                                      <input
                                        type="checkbox"
                                        checked={groupAllSelected}
                                        onChange={() => onToggleSelectMany?.(groupRows, !groupAllSelected)}
                                        aria-label={zh ? `全选 ${meta.label} 的行` : `Select rows in ${meta.label}`}
                                        className="accent-[var(--accent)] cursor-pointer"
                                      />
                                    )}
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setExpandedRunGroups(prev => ({ ...prev, [rid]: !groupOpen }))
                                      }
                                      className="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium text-[var(--ink-primary)] cursor-pointer"
                                    >
                                      {groupOpen ? <ChevronDown className="h-3.5 w-3.5 text-[var(--ink-muted)]" /> : <ChevronRight className="h-3.5 w-3.5 text-[var(--ink-muted)]" />}
                                      <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: meta.color }} />
                                      <span className="truncate font-mono-num">{meta.label}</span>
                                      <span className="shrink-0 font-mono-num text-[11px] font-normal text-[var(--ink-muted)]">
                                        {zh ? `${groupRows.length} 行` : `${groupRows.length} rows`}
                                      </span>
                                    </button>
                                  </div>
                                </div>
                              </td>
                            </tr>
                            {groupOpen && groupRows.map(renderDataRow)}
                          </Fragment>
                        );
                      })
                    : rows.map(renderDataRow)}
                </tbody>
              </table>
            </div>
          )}

          {(total ?? 0) > PAGE_SIZE && (
            <div className="flex items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/40 px-4 py-2 text-xs">
              <span className="font-mono-num text-[var(--ink-muted)]">
                {zh ? `第 ${currentPage} / ${pageCount} 页 · 共 ${total} 行` : `Page ${currentPage} of ${pageCount} · ${total} total`}
              </span>
              <div className="flex items-center gap-1.5">
                <Button size="sm" variant="outline" disabled={offset === 0} onClick={() => setOffset(o => Math.max(0, o - PAGE_SIZE))}>
                  {zh ? '上一页' : 'Previous'}
                </Button>
                <Button size="sm" variant="outline" disabled={offset + PAGE_SIZE >= (total ?? 0)} onClick={() => setOffset(o => o + PAGE_SIZE)}>
                  {zh ? '下一页' : 'Next'}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Full Row Detail Dialog (no top-right X button) */}
      <Dialog open={inspectRow !== null} onOpenChange={open => { if (!open) setInspectRow(null); }}>
        <DialogContent className="max-w-3xl">
          {inspectRow && (
            <SampleRowDetail
              api={api}
              projectId={projectId}
              row={inspectRow}
              runLabel={runMetaMap.get(inspectRow.run_id)?.label ?? inspectRow.run_id}
              onOpenedInTab={() => setInspectRow(null)}
            />
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}

/** Full detail of one table/sample row; shared by the row dialog and the sample tab page. */
export function SampleRowDetail({
  api,
  projectId,
  row,
  runLabel,
  onOpenedInTab,
}: {
  api: Api;
  projectId: string;
  row: TableRowRecord;
  runLabel: string;
  onOpenedInTab?: () => void;
}) {
  return (
    <>
      <DialogHeader>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <DialogTitle className="font-mono-num text-sm">
              {row.key} · step {row.step} · #{row.row_index}
            </DialogTitle>
            <DialogDescription className="font-mono-num">{runLabel}</DialogDescription>
          </div>
          <OpenInTabButton
            target={{ kind: 'sample', row: { runId: row.run_id, key: row.key, step: row.step, rowIndex: row.row_index } }}
            title={`${row.key} #${row.row_index}`}
            onOpened={onOpenedInTab}
          />
        </div>
      </DialogHeader>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5 text-xs">
        {Object.entries(row.cells).map(([col, val]) => (
          <div key={col} className="space-y-1.5 border-b border-[var(--border-subtle)] pb-3 last:border-b-0 last:pb-0">
            <div className="font-mono-num text-[11px] font-semibold text-[var(--ink-muted)]">{col}</div>
            <div>
              {renderCellContent(val, {
                api,
                projectId,
                runId: row.run_id,
                compact: false,
              })}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}
