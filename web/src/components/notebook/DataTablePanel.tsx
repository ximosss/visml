import { useRolloutPage } from '../../lib/useRolloutPage';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown, ArrowUp, ChevronDown, ChevronRight, Columns3, GitCompare, GripVertical, Layers, Maximize2, RotateCcw,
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
import {
  ResizableTableHead,
  TableColGroup,
  TablePagination,
  TableSpacerCell,
  TableSpacerHead,
  useResizableColumns,
  type ColumnSpec,
} from '../ui/table';
import {
  resolveCheckboxColumnWidth,
  resolveDataTableColumnSpec,
  resolveIconActionColumnWidth,
  type TableMediaKind,
} from '../../lib/tableLayout';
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
  revision: number | string;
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
          'block w-full min-w-0 whitespace-pre-wrap break-words text-xs leading-relaxed text-[var(--ink-primary)]',
          opts.compact ? 'line-clamp-4' : '',
        )}
        title={value.length > 140 ? value : undefined}
      >
        {value}
      </span>
    );
  }
  return (
    <pre className="max-h-28 w-full min-w-0 overflow-auto rounded bg-[var(--code-bg)] p-1.5 font-mono-num text-[11px] text-[var(--ink-secondary)]">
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
  const { locale, rootFontPx, t } = useI18n();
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


  const [inspectRow, setInspectRow] = useState<TableRowRecord | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const [isNearViewport, setIsNearViewport] = useState(() => typeof IntersectionObserver === 'undefined');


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

  const noRuns = runs.length > 0 && !availableRunIds.length;
  const tableRunIds = availableRunIds.length && availableRunIds.length < entry.runs.length
    ? [...availableRunIds].sort() : null;
  const page = useRolloutPage({
    identity: JSON.stringify([projectId, entry.key, tableRunIds, noRuns, search.trim(), applicableFilters, querySortBy, effectiveDescending]),
    enabled: expanded && isNearViewport && !noRuns,
    revision: entry.revision ?? revision, offset,
    first: () => setOffset(0),
    load: (signal, snapshot) => api.queryTables(projectId, {
      run_ids: tableRunIds, keys: [entry.key], search: search.trim() || null,
      filters: applicableFilters, sort_by: querySortBy, descending: effectiveDescending,
      limit: PAGE_SIZE, offset, snapshot, live: true, compact: true,
    }, signal),
    anchor: result => result.snapshot,
    accept: result => {
      setRows(result.items);
      setTotal(result.total);
      if (result.columns.length > 0) setColumns(result.columns);
      onRowsSnapshotRef.current?.(entry.key, result.items, result.total);
    },
  });
  const { loading, error } = page;
  useEffect(() => {
    if (!noRuns) return;
    setRows([]);
    setTotal(0);
    onRowsSnapshotRef.current?.(entry.key, [], 0);
  }, [entry.key, noRuns]);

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
  // +1 for the trailing auto-width spacer column (before __actions)
  const totalCols = (selectable ? 1 : 0) + (showRunColumn ? 1 : 0) + 1 + visibleColumns.length + 2;
  const displayCount = total !== null ? total : entry.count;
  const pageCount = Math.max(1, Math.ceil((total ?? 0) / PAGE_SIZE));
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;

  const mediaKindsByCol = useMemo(() => {
    const map = new Map<string, Set<TableMediaKind>>();
    for (const row of rows) {
      for (const col of visibleColumns) {
        const val = row.cells[col];
        if (isMediaRef(val)) {
          let set = map.get(col);
          if (!set) {
            set = new Set<TableMediaKind>();
            map.set(col, set);
          }
          set.add(val.kind);
        } else if (isMediaRefList(val)) {
          let set = map.get(col);
          if (!set) {
            set = new Set<TableMediaKind>();
            map.set(col, set);
          }
          for (const item of val) set.add(item.kind);
        }
      }
    }
    return map;
  }, [rows, visibleColumns]);

  const colSpecs = useMemo<ColumnSpec[]>(() => {
    const specs: ColumnSpec[] = [];
    if (selectable) specs.push({ id: '__select', defaultWidth: resolveCheckboxColumnWidth(rootFontPx), resizable: false });
    if (showRunColumn) specs.push({ id: 'run_id', defaultWidth: 180, minWidth: 96, maxWidth: 800 });
    specs.push({ id: 'step', defaultWidth: 84, minWidth: 60, maxWidth: 240 });
    for (const col of visibleColumns) {
      specs.push(resolveDataTableColumnSpec(col, mediaKindsByCol.get(col), entry.media_kinds, rootFontPx));
    }
    specs.push({ id: '__actions', defaultWidth: resolveIconActionColumnWidth(rootFontPx), resizable: false });
    return specs;
  }, [selectable, showRunColumn, visibleColumns, mediaKindsByCol, entry.media_kinds, rootFontPx]);
  const colResize = useResizableColumns(colSpecs, `table:${entry.key}`);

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
          <td className="overflow-hidden px-3 py-2.5">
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
          <td className="overflow-hidden whitespace-nowrap px-3 py-2.5" title={meta.label}>
            <button
              type="button"
              onClick={() => onInspectRun?.(row.run_id)}
              className="flex w-full min-w-0 items-center gap-1.5 font-mono-num text-[11.5px] text-[var(--ink-secondary)] hover:text-[var(--accent)] cursor-pointer"
            >
              <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: meta.color }} />
              <span className="min-w-0 truncate">{meta.label}</span>
            </button>
          </td>
        )}
        <td className="overflow-hidden truncate whitespace-nowrap px-3 py-2.5 font-mono-num text-[var(--ink-secondary)]">
          {row.step}
        </td>
        {visibleColumns.map(col => (
          <td key={col} className="overflow-hidden px-3 py-2.5">
            {renderCellContent(row.cells[col], {
              api,
              projectId,
              runId: row.run_id,
              compact: true,
            })}
          </td>
        ))}
        <TableSpacerCell />
        <td className="overflow-hidden px-2 py-2.5 text-right">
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
        className={cn('@container group flex items-center justify-between gap-2', asCard && 'relative min-h-[24px] cursor-grab active:cursor-grabbing')}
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
          {expanded && !asCard && page.pinned && (
            <Button
              size="sm"
              variant="ghost"
              className="h-6 gap-1 px-2 text-[11px]"
              onClick={event => { event.stopPropagation(); page.jumpToLatest(); }}
              title={zh ? '回到最新' : 'Jump to latest'}
              aria-label={zh ? '回到最新' : 'Jump to latest'}
            >
              <RotateCcw className="h-3 w-3 shrink-0" />
              <span className="hidden @[34rem]:inline">{zh ? '回到最新' : 'Jump to latest'}</span>
            </Button>
          )}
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
              aria-label={zh ? '按实验分组折叠显示' : 'Group rows by run'}
            >
              <Layers className="h-3 w-3 shrink-0" strokeWidth={1.65} />
              <span className="hidden @[34rem]:inline">{zh ? '按实验分组' : 'Group by Run'}</span>
            </Button>
          )}

          {expanded && columns.length > 0 && (
            <Popover>
              <PopoverTrigger asChild>
                <Button size="sm" variant="ghost" className="h-6 gap-1 px-2 text-[11px]" title={t('tables.columns')} aria-label={t('tables.columns')}>
                  <Columns3 className="h-3.5 w-3.5 shrink-0" />
                  <span className="hidden @[34rem]:inline">{t('tables.columns')}</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-56 space-y-1.5 text-xs">
                <div className="flex items-center justify-between gap-2 pb-1">
                  <span className="font-medium text-[var(--ink-secondary)]">{t('tables.columns')}</span>
                  <div className="flex items-center gap-2">
                    {colResize.hasCustomWidths && (
                      <button
                        type="button"
                        onClick={colResize.resetAllWidths}
                        className="text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                      >
                        {zh ? '重置列宽' : 'Reset widths'}
                      </button>
                    )}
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
            'overflow-hidden bg-[var(--bg-surface)]',
            asCard ? 'rounded-lg border-t border-[var(--border-subtle)]' : 'rounded-2xl border border-[var(--border-subtle)]',
          )}
          style={asCard ? undefined : { boxShadow: 'var(--shadow-card)' }}
        >
          {error && (
            <div className="px-4 py-2.5 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
              {error}<Button size="sm" variant="ghost" onClick={page.retry}>{zh ? '重试' : 'Retry'}</Button>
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
              <table className="w-full table-fixed border-collapse text-left text-xs" style={colResize.tableStyle}>
                <TableColGroup columns={colSpecs} widths={colResize.widths} spacerBeforeColId="__actions" />
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/55 text-[11px] font-medium text-[var(--ink-muted)]">
                    {selectable && (
                      <th className="overflow-hidden px-3 py-2">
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
                      <ResizableTableHead colId="run_id" resize={colResize} className="whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => handleSortHeader('run_id')}
                          className="inline-flex max-w-full items-center gap-1 truncate hover:text-[var(--ink-primary)] cursor-pointer"
                        >
                          <span className="truncate">{zh ? '实验' : 'Run'}</span>
                          {querySortBy === 'run_id' && (effectiveDescending ? <ArrowDown className="h-3 w-3 shrink-0" /> : <ArrowUp className="h-3 w-3 shrink-0" />)}
                        </button>
                      </ResizableTableHead>
                    )}
                    <ResizableTableHead colId="step" resize={colResize} className="whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => handleSortHeader('step')}
                        className="inline-flex max-w-full items-center gap-1 truncate hover:text-[var(--ink-primary)] cursor-pointer"
                      >
                        <span className="truncate">{zh ? '步数' : 'Step'}</span>
                        {querySortBy === 'step' && (effectiveDescending ? <ArrowDown className="h-3 w-3 shrink-0" /> : <ArrowUp className="h-3 w-3 shrink-0" />)}
                      </button>
                    </ResizableTableHead>
                    {visibleColumns.map(col => (
                      <ResizableTableHead
                        key={col}
                        colId={`col:${col}`}
                        resize={colResize}
                        className="whitespace-nowrap font-mono-num"
                        title={col}
                      >
                        <button
                          type="button"
                          onClick={() => handleSortHeader(col)}
                          className="inline-flex max-w-full items-center gap-1 truncate hover:text-[var(--ink-primary)] cursor-pointer"
                        >
                          <span className="truncate">{col}</span>
                          {querySortBy === col && (effectiveDescending ? <ArrowDown className="h-3 w-3 shrink-0" /> : <ArrowUp className="h-3 w-3 shrink-0" />)}
                        </button>
                      </ResizableTableHead>
                    ))}
                    <TableSpacerHead />
                    <th className="overflow-hidden px-2 py-2" />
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
            <TablePagination
              currentPage={currentPage}
              pageCount={pageCount}
              total={total ?? 0}
              onPageChange={p => setOffset((p - 1) * PAGE_SIZE)}
            />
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
