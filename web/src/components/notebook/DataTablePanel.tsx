import { useRolloutPage } from '../../lib/useRolloutPage';
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown, ArrowUp, ChevronDown, ChevronRight, Columns3, GitCompare, GripVertical, Layers, Maximize2, MoreHorizontal, RotateCcw,
} from 'lucide-react';
import type {
  Api, Run, StructuredFilterRule, TableCatalogEntry, TableCellValue, TableRowRecord,
} from '../../lib/api';
import {
  buildSampleFieldLabels,
  formatFilterOp,
  formatTableFieldDisplay,
  formatVisibleColumnName,
  isMediaRef,
  isMediaRefList,
  isQueryableTableColumn,
  MAX_TABLE_FIELD_LENGTH,
  partitionTableFilters,
  resolveTableSortField,
  sampleCellField,
  toTableQueryFilter,
  toTableQuerySort,
} from '../../lib/tables';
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

export interface TableRowsSnapshotPayload {
  rows: TableRowRecord[];
  total: number;
  querySig: string;
}

export function TriStateCheckbox({
  checked,
  indeterminate = false,
  onChange,
  ariaLabel,
  title,
  disabled = false,
}: {
  checked: boolean;
  indeterminate?: boolean;
  onChange: () => void;
  ariaLabel: string;
  title?: string;
  disabled?: boolean;
}) {
  const ref = useRef<HTMLInputElement | null>(null);
  const shouldBeIndeterminate = indeterminate && !checked;

  useLayoutEffect(() => {
    if (ref.current) ref.current.indeterminate = shouldBeIndeterminate;
  });

  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      disabled={disabled}
      onChange={e => {
        e.currentTarget.indeterminate = shouldBeIndeterminate;
        onChange();
      }}
      aria-label={ariaLabel}
      title={title}
      className="accent-[var(--accent)] cursor-pointer disabled:cursor-not-allowed disabled:opacity-45"
    />
  );
}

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
  searchPending?: boolean;
  filters?: StructuredFilterRule[];
  sortBy?: string;
  descending?: boolean;
  onSortChange?: (field: string, descending: boolean) => void;
  onResetSort?: () => void;
  fieldLabels?: ReadonlyMap<string, string>;
  selectedRowIds?: ReadonlySet<string>;
  maxSelectedRows?: number;
  onToggleSelectRow?: (row: TableRowRecord) => void;
  onToggleSelectMany?: (rows: TableRowRecord[], select: boolean) => void;
  onClearSelectedRows?: () => void;
  onCompareRows?: (title: string, rows: TableRowRecord[]) => void;
  onRowsSnapshot?: (key: string, snapshot: TableRowsSnapshotPayload | null) => void;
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
  searchPending = false,
  filters = [],
  sortBy,
  descending,
  onSortChange,
  onResetSort,
  fieldLabels,
  selectedRowIds,
  maxSelectedRows,
  onToggleSelectRow,
  onToggleSelectMany,
  onClearSelectedRows,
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

  const [loadedData, setLoadedData] = useState<{
    rows: TableRowRecord[];
    total: number;
    identity: string;
    pageKey: string;
    offset: number;
  } | null>(null);
  const [columns, setColumns] = useState<string[]>(() => entry.columns);


  const [inspectRow, setInspectRow] = useState<TableRowRecord | null>(null);
  const [limitNotice, setLimitNotice] = useState(false);
  const sectionRef = useRef<HTMLElement | null>(null);
  const tableWrapRef = useRef<HTMLDivElement | null>(null);
  const tbodyRef = useRef<HTMLTableSectionElement | null>(null);
  const lastTbodyHeightRef = useRef<number>(0);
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

  const tableColumnSet = useMemo(
    () => new Set<string>([...entry.columns, ...columns]),
    [entry.columns, columns],
  );

  const { applicable: applicableFilters, unapplied: unappliedFilters } = useMemo(
    () => partitionTableFilters(filters, tableColumnSet),
    [filters, tableColumnSet],
  );

  const querySortBy = useMemo(
    () => resolveTableSortField(effectiveSortBy, tableColumnSet),
    [effectiveSortBy, tableColumnSet],
  );

  const noRuns = runs.length > 0 && !availableRunIds.length;
  const tableRunIds = availableRunIds.length && availableRunIds.length < entry.runs.length
    ? [...availableRunIds].sort() : null;
  const effectiveRevision = entry.revision ?? revision;
  const queryIdentity = JSON.stringify([
    projectId,
    entry.key,
    tableRunIds,
    noRuns,
    search.trim(),
    applicableFilters,
    querySortBy,
    effectiveDescending,
  ]);
  const targetPageKey = JSON.stringify([queryIdentity, offset]);
  const snapshotKey = JSON.stringify([queryIdentity, offset, offset > 0 ? 'pinned' : effectiveRevision]);
  const snapshotKeyRef = useRef(snapshotKey);
  snapshotKeyRef.current = snapshotKey;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const searchPendingRef = useRef(searchPending);
  searchPendingRef.current = searchPending;
  const loadedDataRef = useRef(loadedData);
  loadedDataRef.current = loadedData;
  const loadedSnapshotKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (noRuns) {
      loadedSnapshotKeyRef.current = snapshotKey;
      setLoadedData({ rows: [], total: 0, identity: queryIdentity, pageKey: targetPageKey, offset });
      onRowsSnapshotRef.current?.(entry.key, { rows: [], total: 0, querySig: snapshotKey });
      return;
    }
    if (!expanded || searchPending) {
      onRowsSnapshotRef.current?.(entry.key, null);
      return;
    }
    const currentLoaded = loadedDataRef.current;
    if (
      loadedSnapshotKeyRef.current === snapshotKey
      && currentLoaded
      && currentLoaded.pageKey === targetPageKey
    ) {
      onRowsSnapshotRef.current?.(entry.key, {
        rows: currentLoaded.rows,
        total: currentLoaded.total,
        querySig: snapshotKey,
      });
      return;
    }
    onRowsSnapshotRef.current?.(entry.key, null);
  }, [entry.key, queryIdentity, targetPageKey, offset, snapshotKey, expanded, noRuns, searchPending]);

  useEffect(() => () => {
    onRowsSnapshotRef.current?.(entry.key, null);
  }, [entry.key]);

  const page = useRolloutPage({
    identity: queryIdentity,
    enabled: expanded && isNearViewport && !noRuns && !searchPending,
    revision: effectiveRevision,
    offset,
    first: () => setOffset(0),
    load: async (signal, snapshot) => {
      const reqIdentity = queryIdentity;
      const reqPageKey = targetPageKey;
      const reqSnapshotKey = snapshotKey;
      const reqOffset = offset;
      const result = await api.queryTables(projectId, {
        run_ids: tableRunIds,
        keys: [entry.key],
        search: search.trim() || null,
        filters: applicableFilters.map(toTableQueryFilter),
        ...toTableQuerySort(querySortBy),
        descending: effectiveDescending,
        limit: PAGE_SIZE,
        offset: reqOffset,
        snapshot,
        live: true,
        compact: true,
      }, signal);
      return { result, reqIdentity, reqPageKey, reqSnapshotKey, reqOffset };
    },
    anchor: payload => payload.result.snapshot,
    accept: ({ result, reqIdentity, reqPageKey, reqSnapshotKey, reqOffset }) => {
      loadedSnapshotKeyRef.current = reqSnapshotKey;
      setLoadedData({
        rows: result.items,
        total: result.total,
        identity: reqIdentity,
        pageKey: reqPageKey,
        offset: reqOffset,
      });
      if (result.columns.length > 0) setColumns(result.columns);
      if (expandedRef.current && !searchPendingRef.current && reqSnapshotKey === snapshotKeyRef.current) {
        onRowsSnapshotRef.current?.(entry.key, {
          rows: result.items,
          total: result.total,
          querySig: reqSnapshotKey,
        });
      }
    },
  });
  const { loading, error } = page;
  const isStale = !noRuns && (searchPending || loadedData?.pageKey !== targetPageKey);
  const rows = useMemo(() => (isStale ? [] : (loadedData?.rows ?? [])), [isStale, loadedData]);
  const sameQueryLoaded = !searchPending && loadedData?.identity === queryIdentity;
  const total = sameQueryLoaded ? (loadedData?.total ?? null) : (noRuns ? 0 : null);

  useLayoutEffect(() => {
    if (!isStale && rows.length > 0 && tbodyRef.current) {
      const h = tbodyRef.current.getBoundingClientRect().height;
      if (h > 0) lastTbodyHeightRef.current = Math.round(h);
    }
  }, [isStale, rows]);

  const localFieldLabels = useMemo(
    () => buildSampleFieldLabels(columns, zh),
    [columns, zh],
  );
  const displayColumnLabel = (col: string) =>
    fieldLabels?.get(sampleCellField(col)) ?? localFieldLabels.byColumn.get(col) ?? formatVisibleColumnName(col);
  const displayFilterFieldLabel = (field: string) =>
    fieldLabels?.get(field) ?? localFieldLabels.byField.get(field) ?? formatTableFieldDisplay(field, zh);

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
    const cellCol = col.startsWith('cell:') ? col.slice(5) : null;
    if (cellCol !== null && !isQueryableTableColumn(cellCol)) return;
    const nextDesc = querySortBy === col ? !effectiveDescending : true;
    if (onSortChange) {
      onSortChange(col, nextDesc);
    } else {
      setLocalSortBy(col);
      setLocalDescending(nextDesc);
    }
  }

  function handleResetSort() {
    if (onResetSort) {
      onResetSort();
    } else if (onSortChange) {
      onSortChange('step', true);
    } else {
      setLocalSortBy('step');
      setLocalDescending(true);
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

  const pageRowsInRenderOrder = useMemo<TableRowRecord[]>(() => {
    if (isStale) return [];
    if (!isGroupedView) return rows;
    const out: TableRowRecord[] = [];
    for (const [, groupRows] of groupedByRun) {
      out.push(...groupRows);
    }
    return out;
  }, [isStale, isGroupedView, rows, groupedByRun]);

  const visibleSelectableRows = useMemo<TableRowRecord[]>(() => {
    if (isStale) return [];
    if (!isGroupedView) return rows;
    const out: TableRowRecord[] = [];
    for (const [rid, groupRows] of groupedByRun) {
      if (expandedRunGroups[rid] ?? true) {
        out.push(...groupRows);
      }
    }
    return out;
  }, [isStale, isGroupedView, rows, groupedByRun, expandedRunGroups]);

  const selectable = Boolean(selectedRowIds && onToggleSelectRow);
  const pickedPageRows = useMemo(
    () => (selectedRowIds ? pageRowsInRenderOrder.filter(r => selectedRowIds.has(r.id)) : []),
    [pageRowsInRenderOrder, selectedRowIds],
  );
  const pickedVisibleRows = useMemo(
    () => (selectedRowIds ? visibleSelectableRows.filter(r => selectedRowIds.has(r.id)) : []),
    [visibleSelectableRows, selectedRowIds],
  );
  const totalSelectedCount = selectedRowIds?.size ?? 0;
  const pickedCollapsedOnPageCount = Math.max(0, pickedPageRows.length - pickedVisibleRows.length);
  const pickedElsewhereCount = Math.max(0, totalSelectedCount - pickedPageRows.length);
  const atSelectionLimit = typeof maxSelectedRows === 'number' && totalSelectedCount >= maxSelectedRows;
  const allVisibleSelected = selectable && visibleSelectableRows.length > 0 && pickedVisibleRows.length === visibleSelectableRows.length;
  const someVisibleSelected = selectable && pickedVisibleRows.length > 0 && !allVisibleSelected;
  const headerWillClear = allVisibleSelected || (pickedVisibleRows.length > 0 && atSelectionLimit);
  const headerBlockedByOtherPages = atSelectionLimit && pickedVisibleRows.length === 0;
  const headerCheckboxDisabled = isStale || visibleSelectableRows.length === 0;
  const hasNonDefaultSort = querySortBy !== 'step' || !effectiveDescending;

  useEffect(() => {
    if (!atSelectionLimit) setLimitNotice(false);
  }, [atSelectionLimit]);

  function handleSelectRow(row: TableRowRecord) {
    if (isStale) return;
    const alreadySelected = selectedRowIds?.has(row.id) ?? false;
    if (!alreadySelected && atSelectionLimit) {
      setLimitNotice(true);
      return;
    }
    onToggleSelectRow?.(row);
  }

  function handleToggleBulkSelection(targetRows: TableRowRecord[], currentPickedCount: number) {
    if (isStale) return;
    const allPicked = targetRows.length > 0 && currentPickedCount === targetRows.length;
    const shouldClear = allPicked || (currentPickedCount > 0 && atSelectionLimit);
    if (shouldClear) {
      setLimitNotice(false);
      onToggleSelectMany?.(targetRows, false);
      return;
    }
    if (typeof maxSelectedRows === 'number') {
      const unpickedCount = targetRows.length - currentPickedCount;
      const remaining = Math.max(0, maxSelectedRows - totalSelectedCount);
      if (remaining === 0) {
        setLimitNotice(true);
        return;
      }
      if (unpickedCount > remaining) {
        setLimitNotice(true);
      }
    }
    onToggleSelectMany?.(targetRows, true);
  }
  // Hide redundant Run column when only 1 run is visible OR when rows are grouped under per-run headers
  const showRunColumn = availableRunIds.length !== 1 && !isGroupedView;
  // +1 for the trailing auto-width spacer column (before __actions)
  const totalCols = (selectable ? 1 : 0) + (showRunColumn ? 1 : 0) + 1 + visibleColumns.length + 2;
  const displayCount = total !== null ? total : (!expanded ? entry.count : null);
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
              onChange={() => handleSelectRow(row)}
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
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <button
            type="button"
            onClick={asCard ? undefined : onToggleExpanded}
            title={displayTitle ?? entry.key}
            className={cn(
              'inline-flex min-w-0 flex-1 items-center gap-1.5 text-left text-sm font-medium text-[var(--ink-secondary)] transition-colors',
              asCard ? 'cursor-[inherit]' : 'hover:text-[var(--ink-primary)] cursor-pointer',
            )}
          >
            {!asCard && (expanded ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />)}
            <span className="min-w-[4.5rem] truncate text-sm font-medium text-[var(--ink-primary)]">
              {displayTitle ?? entry.key}
            </span>
            <span className="hidden shrink-0 font-mono-num text-xs opacity-70 @[22rem]:inline">
              {displayCount === null
                ? (error ? '—' : '…')
                : (zh ? `${displayCount} 行` : `${displayCount} rows`)}
            </span>
            {entry.media_kinds.length > 0 && (
              <span className="hidden shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-num text-[10px] text-[var(--ink-muted)] @[30rem]:inline-flex">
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
                  : 'hidden h-3.5 w-3.5 shrink-0 cursor-grab group-hover:opacity-75 @[34rem]:block',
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
              className={cn(
                'hidden h-6 w-6 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100',
                rootFontPx >= 24 ? '@[44rem]:inline-flex' : '@[36rem]:inline-flex',
              )}
            />
          )}
          {headerActionsExtra}
          {expanded && !asCard && page.pinned && (
            <Button
              size="sm"
              variant="ghost"
              className={cn(
                'hidden h-6 gap-1 px-2 text-[11px]',
                rootFontPx >= 24 ? '@[44rem]:inline-flex' : '@[36rem]:inline-flex',
              )}
              onClick={event => { event.stopPropagation(); page.jumpToLatest(); }}
              title={zh ? '回到最新' : 'Jump to latest'}
              aria-label={zh ? '回到最新' : 'Jump to latest'}
            >
              <RotateCcw className="h-3 w-3 shrink-0" />
              <span className="hidden @[48rem]:inline">{zh ? '回到最新' : 'Jump to latest'}</span>
            </Button>
          )}
          {(onMoveUp || onMoveDown) && (
            <div
              className={cn(
                'hidden items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100',
                rootFontPx >= 24 ? '@[44rem]:flex' : '@[36rem]:flex',
              )}
            >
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

          {expanded && onCompareRows && pickedPageRows.length >= 2 && (
            <Button
              size="sm"
              variant="secondary"
              className="h-6 shrink-0 gap-1 px-1.5 text-[11px] @[36rem]:px-2"
              onClick={() => onCompareRows(entry.key, pickedPageRows)}
              title={zh ? `对比 (${pickedPageRows.length})` : `Compare (${pickedPageRows.length})`}
              aria-label={zh ? `对比 (${pickedPageRows.length})` : `Compare (${pickedPageRows.length})`}
            >
              <GitCompare className="h-3 w-3 shrink-0" />
              <span className="hidden @[30rem]:inline">{zh ? '对比' : 'Compare'}</span>
              <span className="font-mono-num">({pickedPageRows.length})</span>
            </Button>
          )}

          {expanded && canGroupByRun && (
            <Button
              size="sm"
              variant={groupByRun ? 'secondary' : 'ghost'}
              className={cn(
                'hidden h-6 gap-1 px-2 text-[11px]',
                rootFontPx >= 24 ? '@[44rem]:inline-flex' : '@[36rem]:inline-flex',
                groupByRun && 'text-[var(--accent)]',
              )}
              onClick={() => setGroupByRun(v => !v)}
              title={zh ? '按实验分组折叠显示' : 'Group rows by run'}
              aria-label={zh ? '按实验分组折叠显示' : 'Group rows by run'}
            >
              <Layers className="h-3 w-3 shrink-0" strokeWidth={1.65} />
              <span className="hidden @[48rem]:inline">{zh ? '按实验分组' : 'Group by Run'}</span>
            </Button>
          )}

          {expanded && columns.length > 0 && (
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  size="sm"
                  variant="ghost"
                  className={cn(
                    'hidden h-6 gap-1 px-2 text-[11px]',
                    rootFontPx >= 24 ? '@[44rem]:inline-flex' : '@[36rem]:inline-flex',
                  )}
                  title={t('tables.columns')}
                  aria-label={t('tables.columns')}
                >
                  <Columns3 className="h-3.5 w-3.5 shrink-0" />
                  <span className="hidden @[48rem]:inline">{t('tables.columns')}</span>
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
                      <span className="truncate whitespace-pre font-mono-num" title={col}>{displayColumnLabel(col)}</span>
                    </label>
                  ))}
                </div>
              </PopoverContent>
            </Popover>
          )}

          {/* Compact overflow menu on narrow headers so the table name always stays readable */}
          {(expanded || onMoveUp || onMoveDown || tabTarget) && (
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  className={cn(
                    'h-6 w-6 shrink-0',
                    rootFontPx >= 24 ? '@[44rem]:hidden' : '@[36rem]:hidden',
                  )}
                  title={zh ? '表格操作' : 'Table actions'}
                  aria-label={zh ? '表格操作' : 'Table actions'}
                >
                  <MoreHorizontal className="h-3.5 w-3.5" />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-60 space-y-2 p-2.5 text-xs">
                <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-1.5">
                  <span className="truncate font-medium text-[var(--ink-primary)]" title={displayTitle ?? entry.key}>
                    {displayTitle ?? entry.key}
                  </span>
                  <span className="shrink-0 font-mono-num text-[11px] text-[var(--ink-muted)]">
                    {displayCount === null
                      ? (error ? '—' : '…')
                      : (zh ? `${displayCount} 行` : `${displayCount} rows`)}
                  </span>
                </div>
                {entry.media_kinds.length > 0 && (
                  <div className="font-mono-num text-[10.5px] text-[var(--ink-muted)]">
                    {entry.media_kinds.join(' · ')}
                  </div>
                )}
                <div className="space-y-1">
                  {expanded && !asCard && page.pinned && (
                    <button
                      type="button"
                      onClick={() => page.jumpToLatest()}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                    >
                      <RotateCcw className="h-3.5 w-3.5 shrink-0" />
                      <span>{zh ? '回到最新' : 'Jump to latest'}</span>
                    </button>
                  )}
                  {expanded && canGroupByRun && (
                    <button
                      type="button"
                      onClick={() => setGroupByRun(v => !v)}
                      className={cn(
                        'flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left hover:bg-[var(--bg-hover)] cursor-pointer',
                        groupByRun ? 'text-[var(--accent)] font-medium' : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                      )}
                    >
                      <span className="inline-flex items-center gap-2">
                        <Layers className="h-3.5 w-3.5 shrink-0" />
                        <span>{zh ? '按实验分组' : 'Group by Run'}</span>
                      </span>
                      <span className="text-[10.5px]">{groupByRun ? (zh ? '已开启' : 'On') : (zh ? '已关闭' : 'Off')}</span>
                    </button>
                  )}
                  {(onMoveUp || onMoveDown) && (
                    <div className="flex items-center gap-1 pt-0.5">
                      {onMoveUp && (
                        <Button size="sm" variant="outline" disabled={!canMoveUp} onClick={onMoveUp} className="h-6 flex-1 text-[11px]">
                          <ArrowUp className="h-3 w-3" />
                          <span>{zh ? '上移' : 'Up'}</span>
                        </Button>
                      )}
                      {onMoveDown && (
                        <Button size="sm" variant="outline" disabled={!canMoveDown} onClick={onMoveDown} className="h-6 flex-1 text-[11px]">
                          <ArrowDown className="h-3 w-3" />
                          <span>{zh ? '下移' : 'Down'}</span>
                        </Button>
                      )}
                    </div>
                  )}
                  {tabTarget && (
                    <div className="pt-0.5">
                      <OpenInTabButton
                        target={tabTarget}
                        title={displayTitle ?? entry.key}
                        className="w-full justify-start"
                      />
                    </div>
                  )}
                </div>
                {expanded && columns.length > 0 && (
                  <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2">
                    <div className="flex items-center justify-between gap-2">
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
                    <div className="max-h-40 space-y-1 overflow-y-auto pr-1">
                      {columns.map(col => (
                        <label key={col} className="flex items-center gap-2 rounded px-1.5 py-0.5 hover:bg-[var(--bg-hover)] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={!hiddenCols.has(col)}
                            onChange={() => toggleColumnVisible(col)}
                            className="accent-[var(--accent)]"
                          />
                          <span className="truncate whitespace-pre font-mono-num" title={col}>{displayColumnLabel(col)}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                )}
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
          {unappliedFilters.length > 0 && (
            <div
              role="status"
              className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-subtle)] px-4 py-1.5 text-[11px]"
              style={{ background: 'var(--status-warn-soft)', color: 'var(--status-warn)' }}
            >
              <span className="shrink-0 font-medium">
                {zh ? '以下筛选条件未应用到此表（无对应列或超长）：' : 'Filters not applied to this table (column absent or unsupported):'}
              </span>
              <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-mono-num">
                {unappliedFilters.map((r, idx) => {
                  const fieldLabel = displayFilterFieldLabel(r.field);
                  return (
                    <span
                      key={`${r.field}:${r.op}:${r.value}:${idx}`}
                      className="inline-flex max-w-full items-center gap-1"
                    >
                      {idx > 0 && <span aria-hidden="true">·</span>}
                      <span className="max-w-[200px] truncate whitespace-pre" title={fieldLabel}>
                        {fieldLabel}
                      </span>
                      <span className="shrink-0">{formatFilterOp(r.op)}</span>
                      <span className="max-w-[160px] truncate" title={r.value}>{r.value}</span>
                    </span>
                  );
                })}
              </span>
            </div>
          )}

          {!isStale && selectable && typeof maxSelectedRows === 'number' && (limitNotice || (atSelectionLimit && pickedPageRows.length > 0)) && (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--accent-soft)]/50 px-4 py-1.5 text-[11px] text-[var(--ink-secondary)]"
            >
              <span>
                {pickedVisibleRows.length === 0
                  ? (pickedCollapsedOnPageCount > 0
                    ? (zh
                      ? `已达对比上限（${totalSelectedCount} / ${maxSelectedRows} 行：可见行 0 行，折叠分组 ${pickedCollapsedOnPageCount} 行${pickedElsewhereCount > 0 ? `，其他页/表 ${pickedElsewhereCount} 行` : ''}）。可取消本页选择或清空全部已选。`
                      : `Compare limit reached (${totalSelectedCount} / ${maxSelectedRows} rows: 0 visible, ${pickedCollapsedOnPageCount} in collapsed groups${pickedElsewhereCount > 0 ? `, ${pickedElsewhereCount} on other pages/tables` : ''}). Clear page or clear all selections first.`)
                    : (zh
                      ? `已达对比上限（${totalSelectedCount} / ${maxSelectedRows} 行：当前页 0 行，其他页/表 ${pickedElsewhereCount} 行）。请先清空全部已选，或取消其他页/表的选择。`
                      : `Compare limit reached (${totalSelectedCount} / ${maxSelectedRows} rows: 0 on this page, ${pickedElsewhereCount} on other pages/tables). Clear all selections or deselect rows elsewhere first.`))
                  : (pickedCollapsedOnPageCount > 0 || pickedElsewhereCount > 0)
                    ? (zh
                      ? `已达对比上限（${totalSelectedCount} / ${maxSelectedRows} 行：可见行 ${pickedVisibleRows.length} 行${pickedCollapsedOnPageCount > 0 ? `，折叠分组 ${pickedCollapsedOnPageCount} 行` : ''}${pickedElsewhereCount > 0 ? `，其他页/表 ${pickedElsewhereCount} 行` : ''}）。再次点击表头复选框可取消可见行选择，或清空全部已选。`
                      : `Compare limit reached (${totalSelectedCount} / ${maxSelectedRows} rows: ${pickedVisibleRows.length} visible${pickedCollapsedOnPageCount > 0 ? `, ${pickedCollapsedOnPageCount} in collapsed groups` : ''}${pickedElsewhereCount > 0 ? `, ${pickedElsewhereCount} on other pages/tables` : ''}). Click the header checkbox to clear visible rows, or clear all selections.`)
                    : (zh
                      ? `已达对比上限（${totalSelectedCount} / ${maxSelectedRows} 行，均在当前可见行）。再次点击表头复选框可取消可见行选择。`
                      : `Compare limit reached (${totalSelectedCount} / ${maxSelectedRows} rows, all on this page). Click the header checkbox again to clear visible selections.`)}
              </span>
              <div className="flex shrink-0 items-center gap-2">
                {pickedVisibleRows.length > 0 && pickedCollapsedOnPageCount > 0 && onToggleSelectMany && (
                  <button
                    type="button"
                    onClick={() => {
                      setLimitNotice(false);
                      onToggleSelectMany(visibleSelectableRows, false);
                    }}
                    className="font-medium text-[var(--accent)] hover:underline cursor-pointer"
                  >
                    {zh ? '取消可见行' : 'Clear visible'}
                  </button>
                )}
                {pickedPageRows.length > 0 && onToggleSelectMany && (
                  <button
                    type="button"
                    onClick={() => {
                      setLimitNotice(false);
                      onToggleSelectMany(pageRowsInRenderOrder, false);
                    }}
                    className="font-medium text-[var(--accent)] hover:underline cursor-pointer"
                  >
                    {zh ? '取消本页选择' : 'Clear page'}
                  </button>
                )}
                {onClearSelectedRows && totalSelectedCount > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setLimitNotice(false);
                      onClearSelectedRows();
                    }}
                    className="text-[var(--ink-muted)] hover:text-[var(--ink-primary)] hover:underline cursor-pointer"
                  >
                    {zh ? '清空全部已选' : 'Clear all'}
                  </button>
                )}
              </div>
            </div>
          )}
          {error && (
            <div className="flex flex-wrap items-center gap-2 px-4 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
              <span className="min-w-0 flex-1 break-words">{error}</span>
              <div className="flex shrink-0 items-center gap-1">
                {hasNonDefaultSort && (
                  <Button size="sm" variant="ghost" onClick={handleResetSort}>
                    {zh ? '重置排序' : 'Reset sort'}
                  </Button>
                )}
                <Button size="sm" variant="ghost" onClick={page.retry}>
                  {zh ? '重试' : 'Retry'}
                </Button>
              </div>
            </div>
          )}

          <div ref={tableWrapRef} className="overflow-x-auto">
            <table className="w-full table-fixed border-collapse text-left text-xs" style={colResize.tableStyle}>
              <TableColGroup columns={colSpecs} widths={colResize.widths} spacerBeforeColId="__actions" />
              <thead>
                <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/55 text-[11px] font-medium text-[var(--ink-muted)]">
                  {selectable && (
                    <th className="overflow-hidden px-3 py-2">
                      <TriStateCheckbox
                        checked={!isStale && allVisibleSelected}
                        indeterminate={!isStale && someVisibleSelected}
                        disabled={headerCheckboxDisabled}
                        onChange={() => handleToggleBulkSelection(visibleSelectableRows, pickedVisibleRows.length)}
                        ariaLabel={isStale
                          ? (zh ? '加载中，暂不可选' : 'Loading; selection paused')
                          : visibleSelectableRows.length === 0
                            ? (zh ? '当前无可见行可选' : 'No visible rows to select')
                            : headerWillClear
                              ? (zh ? '取消当前可见已选行' : 'Clear selected visible rows')
                              : headerBlockedByOtherPages
                                ? (zh ? '已达对比上限，请先清空其他已选行' : 'Compare limit reached; clear selections elsewhere first')
                                : (zh ? '全选可见行' : 'Select visible rows')}
                        title={isStale
                          ? (zh ? '加载中，暂不可选' : 'Loading; selection paused')
                          : visibleSelectableRows.length === 0
                            ? (zh ? '当前无可见行可选' : 'No visible rows to select')
                            : headerWillClear
                              ? (zh ? '取消当前可见已选行' : 'Clear selected visible rows')
                              : headerBlockedByOtherPages
                                ? (zh ? '已达对比上限，请先清空其他已选行' : 'Compare limit reached; clear selections elsewhere first')
                                : (zh ? '全选可见行' : 'Select visible rows')}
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
                  {visibleColumns.map(col => {
                    const colField = sampleCellField(col);
                    const colLabel = displayColumnLabel(col);
                    const queryable = isQueryableTableColumn(col);
                    const headerTitle = queryable
                      ? (colLabel !== col ? `${colLabel} (${col})` : col)
                      : (zh
                        ? `列名超过 ${MAX_TABLE_FIELD_LENGTH} 字符，暂不支持排序或筛选`
                        : `Column name exceeds ${MAX_TABLE_FIELD_LENGTH} characters; sorting and filtering are disabled`);
                    return (
                      <ResizableTableHead
                        key={col}
                        colId={`col:${col}`}
                        resize={colResize}
                        className="whitespace-nowrap font-mono-num"
                        title={headerTitle}
                      >
                        {queryable ? (
                          <button
                            type="button"
                            onClick={() => handleSortHeader(colField)}
                            className="inline-flex max-w-full items-center gap-1 truncate hover:text-[var(--ink-primary)] cursor-pointer"
                          >
                            <span className="truncate whitespace-pre">{colLabel}</span>
                            {querySortBy === colField && (effectiveDescending ? <ArrowDown className="h-3 w-3 shrink-0" /> : <ArrowUp className="h-3 w-3 shrink-0" />)}
                          </button>
                        ) : (
                          <span
                            className="inline-flex max-w-full cursor-not-allowed items-center gap-1 truncate opacity-70"
                            aria-disabled="true"
                          >
                            <span className="truncate whitespace-pre">{colLabel}</span>
                          </span>
                        )}
                      </ResizableTableHead>
                    );
                  })}
                  <TableSpacerHead />
                  <th className="overflow-hidden px-2 py-2" />
                </tr>
              </thead>
              <tbody ref={tbodyRef} className="divide-y divide-[var(--border-subtle)]">
                {isStale && error ? (
                  <tr>
                    <td colSpan={totalCols} className="p-0">
                      <div className="sticky left-0 w-fit px-6 py-8 text-xs text-[var(--ink-muted)]">
                        {zh ? '当前查询加载失败，请调整筛选条件、切换排序列或重试。' : 'Failed to load rows for this query. Adjust filters, change sort column, or retry.'}
                      </div>
                    </td>
                  </tr>
                ) : (isStale || (loading && rows.length === 0)) ? (() => {
                  const loadingMinHeight = isStale ? lastTbodyHeightRef.current : 0;
                  const loadingLabel = sameQueryLoaded && offset > 0
                    ? (zh ? `正在加载第 ${currentPage} 页…` : `Loading page ${currentPage}…`)
                    : (zh ? '正在加载匹配行…' : 'Loading matching rows…');
                  return (
                    <tr>
                      <td colSpan={totalCols} className="p-0">
                        <div
                          className="sticky left-0 flex w-full max-w-[min(100vw,64rem)] flex-col justify-between gap-4 p-4"
                          style={loadingMinHeight > 0 ? { minHeight: `${loadingMinHeight}px` } : undefined}
                          role="status"
                          aria-busy="true"
                        >
                          <div className="space-y-2">
                            <div className="text-[11px] text-[var(--ink-muted)]">{loadingLabel}</div>
                            {[1, 2, 3].map(i => (
                              <div key={i} className="h-12 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
                            ))}
                          </div>
                          {loadingMinHeight > 320 && (
                            <div className="space-y-2">
                              {[1, 2].map(i => (
                                <div key={i} className="h-12 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
                              ))}
                              <div className="text-[11px] text-[var(--ink-muted)]">{loadingLabel}</div>
                            </div>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })() : rows.length === 0 ? (
                  <tr>
                    <td colSpan={totalCols} className="p-0">
                      <div className="sticky left-0 w-fit px-6 py-8 text-xs text-[var(--ink-muted)]">
                        {t('tables.noMatchingRows')}
                      </div>
                    </td>
                  </tr>
                ) : isGroupedView
                  ? groupedByRun.map(([rid, groupRows]) => {
                      const meta = runMetaMap.get(rid) ?? { label: rid, color: '#2563eb' };
                      const groupOpen = expandedRunGroups[rid] ?? true;
                      const dimmed = hoverRunId !== null && hoverRunId !== rid;
                      const groupPickedCount = selectable
                        ? groupRows.reduce((acc, r) => acc + (selectedRowIds?.has(r.id) ? 1 : 0), 0)
                        : 0;
                      const groupAllSelected = selectable && groupRows.length > 0 && groupPickedCount === groupRows.length;
                      const groupSomeSelected = selectable && groupPickedCount > 0 && !groupAllSelected;
                      return (
                        <Fragment key={rid}>
                          <tr className={cn('bg-[var(--bg-canvas)]/75 transition-opacity', dimmed && 'opacity-35')}>
                            <td colSpan={totalCols} className="px-3 py-2">
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex min-w-0 items-center gap-2">
                                  {selectable && (
                                    <TriStateCheckbox
                                      checked={groupAllSelected}
                                      indeterminate={groupSomeSelected}
                                      onChange={() => handleToggleBulkSelection(groupRows, groupPickedCount)}
                                      ariaLabel={zh ? `全选或取消 ${meta.label} 的行` : `Select or clear rows in ${meta.label}`}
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

          {sameQueryLoaded && (total ?? 0) > PAGE_SIZE && (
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
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const detailLabels = useMemo(
    () => buildSampleFieldLabels(Object.keys(row.cells), zh).byColumn,
    [row.cells, zh],
  );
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
            target={{
              kind: 'sample',
              row: {
                rowId: row.id,
                recordId: row.record_id,
                runId: row.run_id,
                key: row.key,
                step: row.step,
                rowIndex: row.row_index,
              },
            }}
            title={`${row.key} #${row.row_index}`}
            onOpened={onOpenedInTab}
          />
        </div>
      </DialogHeader>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5 text-xs">
        {Object.entries(row.cells).map(([col, val]) => (
          <div key={col} className="space-y-1.5 border-b border-[var(--border-subtle)] pb-3 last:border-b-0 last:pb-0">
            <div className="whitespace-pre font-mono-num text-[11px] font-semibold text-[var(--ink-muted)]" title={col}>
              {detailLabels.get(col) ?? formatVisibleColumnName(col)}
            </div>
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
