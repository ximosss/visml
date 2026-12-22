import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Columns3, RotateCcw, X } from 'lucide-react';
import type { Api, EpisodeDetail, EpisodeSummary, TableCellValue, TableRowRecord } from '../../lib/api';
import {
  buildSampleFieldLabels,
  computeRowCompareDiffs,
  formatVisibleColumnName,
  isMediaRef,
  isMediaRefList,
} from '../../lib/tables';
import { createDetailFetchCoordinator } from '../../lib/traceCompareFetch';
import { buildTraceFields } from '../../lib/traceFields';
import { formatCompactNumber } from '../../lib/colors';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { DialogDescription, DialogHeader, DialogOrPage, DialogTitle } from '../ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import {
  ResizableTableHead,
  TableColGroup,
  TableSpacerCell,
  TableSpacerHead,
  useResizableColumns,
  type ColumnSpec,
} from '../ui/table';
import {
  clampSplitPaneHeight,
  computeMaxSplitPaneHeight,
  DEFAULT_TRACE_METRICS_PANE_HEIGHT,
  parseStoredPaneHeight,
  resolveCompareRowColumnSpec,
  type TableMediaKind,
} from '../../lib/tableLayout';
import { MediaAsset } from './MediaAsset';
import { TraceStreamPanel } from './TraceViewer';
import { OpenInTabButton } from './OpenInTabButton';

function renderCompareCell(
  value: TableCellValue | undefined,
  opts: { api: Api; projectId: string; runId: string },
) {
  if (value === null || value === undefined) {
    return <span className="text-[var(--ink-muted)]">—</span>;
  }
  if (isMediaRef(value)) {
    return <MediaAsset api={opts.api} projectId={opts.projectId} runId={opts.runId} media={value} />;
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
            compact
          />
        ))}
      </div>
    );
  }
  if (typeof value === 'boolean') {
    return <Badge variant={value ? 'ok' : 'neutral'}>{value ? 'true' : 'false'}</Badge>;
  }
  if (typeof value === 'number') {
    return (
      <span className="font-mono-num" title={String(value)}>
        {formatCompactNumber(value, 6)}
      </span>
    );
  }
  if (typeof value === 'string') {
    return (
      <pre className="m-0 whitespace-pre-wrap break-words font-mono-num text-[11.5px] leading-relaxed text-[var(--ink-primary)]">
        {value}
      </pre>
    );
  }
  return (
    <pre className="m-0 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--code-bg)] p-1.5 font-mono-num text-[11px] text-[var(--ink-secondary)]">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

export interface SampleRowsCompareDialogProps {
  api: Api;
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  rows: TableRowRecord[];
  runMetaMap: Map<string, { label: string; color: string }>;
  onRemoveRow?: (rowId: string) => void;
  /** Render as a full tab page instead of a modal dialog. */
  asPage?: boolean;
}

/**
 * Row-centric side-by-side comparison for Sample/Table rows.
 * Minimum comparison unit = one full Row (shown as one column).
 */
export function SampleRowsCompareDialog({
  api,
  projectId,
  open,
  onOpenChange,
  title,
  rows,
  runMetaMap,
  onRemoveRow,
  asPage = false,
}: SampleRowsCompareDialogProps) {
  const { locale, rootFontPx } = useI18n();
  const zh = locale === 'zh-CN';
  const [diffOnly, setDiffOnly] = useState(false);
  const [hiddenCols, setHiddenCols] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    if (!asPage && !open) {
      setDiffOnly(false);
      setHiddenCols(prev => (prev.size === 0 ? prev : new Set()));
    }
  }, [asPage, open]);

  useEffect(() => {
    setDiffOnly(false);
    setHiddenCols(prev => (prev.size === 0 ? prev : new Set()));
  }, [projectId]);

  const allColumns = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const row of rows) {
      for (const col of Object.keys(row.cells)) {
        if (!seen.has(col)) {
          seen.add(col);
          out.push(col);
        }
      }
    }
    return out;
  }, [rows]);

  const diffCols = useMemo(() => computeRowCompareDiffs(rows, allColumns), [rows, allColumns]);
  const compareFieldLabels = useMemo(
    () => buildSampleFieldLabels(allColumns, zh).byColumn,
    [allColumns, zh],
  );

  const displayColumns = useMemo(
    () =>
      allColumns.filter(col => {
        if (hiddenCols.has(col)) return false;
        if (diffOnly && rows.length >= 2 && !diffCols.has(col)) return false;
        return true;
      }),
    [allColumns, hiddenCols, diffOnly, diffCols, rows.length],
  );
  const mediaKindsByRowId = useMemo(() => {
    const map = new Map<string, Set<TableMediaKind>>();
    for (const row of rows) {
      let set: Set<TableMediaKind> | undefined;
      for (const val of Object.values(row.cells)) {
        if (isMediaRef(val)) {
          if (!set) {
            set = new Set<TableMediaKind>();
            map.set(row.id, set);
          }
          set.add(val.kind);
        } else if (isMediaRefList(val)) {
          if (!set) {
            set = new Set<TableMediaKind>();
            map.set(row.id, set);
          }
          for (const item of val) set.add(item.kind);
        }
      }
    }
    return map;
  }, [rows]);

  const compareColSpecs = useMemo<ColumnSpec[]>(
    () => [
      { id: '__field', defaultWidth: 170, minWidth: 110, maxWidth: 520 },
      ...rows.map((r): ColumnSpec =>
        resolveCompareRowColumnSpec(r.id, mediaKindsByRowId.get(r.id), rows.length, rootFontPx),
      ),
    ],
    [rows, mediaKindsByRowId, rootFontPx],
  );
  const compareResize = useResizableColumns(compareColSpecs);

  function toggleCol(col: string) {
    setHiddenCols(prev => {
      const next = new Set(prev);
      if (next.has(col)) next.delete(col);
      else next.add(col);
      return next;
    });
  }

  return (
    <DialogOrPage
      asPage={asPage}
      open={open && rows.length > 0}
      onOpenChange={onOpenChange}
      className="flex h-[86vh] max-w-6xl flex-col overflow-hidden p-0"
    >
      <DialogHeader className="shrink-0 border-b border-[var(--border-subtle)] px-5 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <DialogTitle className="text-sm">
              {title} · {zh ? `对比 ${rows.length} 行` : `Compare ${rows.length} rows`}
            </DialogTitle>
            <DialogDescription className="sr-only">
              {zh ? `并排对比 ${rows.length} 行样本` : `Side-by-side comparison of ${rows.length} rows`}
            </DialogDescription>
          </div>
          <div className="flex items-center gap-2 text-xs">
            <label className="inline-flex items-center gap-1.5 text-[var(--ink-secondary)] cursor-pointer">
              <input
                type="checkbox"
                checked={diffOnly}
                onChange={e => setDiffOnly(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              <span>{zh ? '仅看差异字段' : 'Differences only'}</span>
            </label>
            {allColumns.length > 0 && (
              <Popover>
                <PopoverTrigger asChild>
                  <Button size="sm" variant="ghost" className="h-7 px-2 text-xs">
                    <Columns3 className="h-3.5 w-3.5" />
                    <span>{zh ? '列' : 'Columns'}</span>
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="end" className="w-52 space-y-1 p-2.5 text-xs">
                  {allColumns.map(col => (
                    <label key={col} className="flex items-center gap-2 rounded px-1.5 py-1 hover:bg-[var(--bg-hover)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={!hiddenCols.has(col)}
                        onChange={() => toggleCol(col)}
                        className="accent-[var(--accent)]"
                      />
                      <span className="truncate whitespace-pre font-mono-num" title={col}>{compareFieldLabels.get(col) ?? formatVisibleColumnName(col)}</span>
                    </label>
                  ))}
                </PopoverContent>
              </Popover>
            )}
            <OpenInTabButton
              separated
              target={{
                kind: 'compare-samples',
                rows: rows.map(r => ({
                  rowId: r.id,
                  recordId: r.record_id,
                  runId: r.run_id,
                  key: r.key,
                  step: r.step,
                  rowIndex: r.row_index,
                })),
              }}
              title={title}
              onOpened={() => onOpenChange(false)}
            />
          </div>
        </div>
      </DialogHeader>

      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full table-fixed border-collapse text-left text-xs" style={compareResize.tableStyle}>
          <TableColGroup columns={compareColSpecs} widths={compareResize.widths} />
          <thead className="sticky top-0 z-10 bg-[var(--bg-subtle)]">
            <tr className="border-b border-[var(--border-subtle)]">
              <ResizableTableHead
                colId="__field"
                resize={compareResize}
                className="sticky left-0 z-20 border-r border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-2.5 font-mono-num text-[11px] font-semibold text-[var(--ink-muted)]"
              >
                {zh ? '字段' : 'Field'}
              </ResizableTableHead>
              {rows.map(row => {
                const meta = runMetaMap.get(row.run_id) ?? { label: row.run_id, color: '#2563eb' };
                return (
                  <ResizableTableHead
                    key={row.id}
                    colId={`row:${row.id}`}
                    resize={compareResize}
                    className="h-auto border-r border-[var(--border-subtle)] px-3.5 py-2.5 align-top"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 space-y-0.5 font-mono-num">
                        <div className="flex items-center gap-1.5">
                          <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: meta.color }} />
                          <span className="truncate text-xs font-semibold text-[var(--ink-primary)]" title={meta.label}>{meta.label}</span>
                        </div>
                        <div className="truncate text-[10.5px] font-normal text-[var(--ink-muted)]">
                          {zh ? `第 ${row.step} 步` : `step ${row.step}`} · #{row.row_index}
                          {rows.some(r => r.key !== row.key) ? ` · ${row.key}` : ''}
                        </div>
                      </div>
                      {onRemoveRow && rows.length > 1 && (
                        <button
                          type="button"
                          onClick={() => onRemoveRow(row.id)}
                          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                          title={zh ? '移出对比' : 'Remove from comparison'}
                          aria-label={zh ? '移出对比' : 'Remove from comparison'}
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </ResizableTableHead>
                );
              })}
              <TableSpacerHead />
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)]">
            {displayColumns.length === 0 ? (
              <tr>
                <td colSpan={rows.length + 2} className="px-6 py-10 text-center text-xs text-[var(--ink-muted)]">
                  {zh ? '当前设置下无差异或可见字段。' : 'No differing or visible fields.'}
                </td>
              </tr>
            ) : (
              displayColumns.map(col => {
                const hasDiff = diffCols.has(col);
                return (
                  <tr key={col} className={cn('align-top', hasDiff && 'bg-[var(--accent-soft)]/25')}>
                    <td className="sticky left-0 z-10 overflow-hidden border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-3 font-mono-num text-[11.5px] font-medium text-[var(--ink-secondary)]">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="min-w-0 truncate whitespace-pre" title={col}>{compareFieldLabels.get(col) ?? formatVisibleColumnName(col)}</span>
                        {hasDiff && (
                          <span
                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]"
                            title={zh ? '各行取值不同' : 'Differs across rows'}
                          />
                        )}
                      </div>
                    </td>
                    {rows.map(row => (
                      <td
                        key={`${row.id}-${col}`}
                        className="overflow-hidden border-r border-[var(--border-subtle)] px-3.5 py-3"
                      >
                        {renderCompareCell(row.cells[col], {
                          api,
                          projectId,
                          runId: row.run_id,
                        })}
                      </td>
                    ))}
                    <TableSpacerCell />
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </DialogOrPage>
  );
}

export interface TraceRowsCompareDialogProps {
  api: Api;
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  episodes: EpisodeSummary[];
  detailCache: Record<string, EpisodeDetail>;
  onLoadedDetail: (detail: EpisodeDetail) => void;
  runMetaMap: Map<string, { label: string; color: string }>;
  onRemoveEpisode?: (episodeId: string) => void;
  /** Render as a full tab page instead of a modal dialog. */
  asPage?: boolean;
}

/**
 * Row-centric side-by-side comparison for Traces.
 * Each selected trajectory row renders as one column with aligned Info + raw Prime-RL TraceStreamPanel.
 */
const TRACE_METRICS_HEIGHT_KEY = 'visml:trace-compare:metrics-height';

function readStoredTraceMetricsHeight(): number {
  if (typeof window === 'undefined') return DEFAULT_TRACE_METRICS_PANE_HEIGHT;
  try {
    const parsed = parseStoredPaneHeight(window.localStorage.getItem(TRACE_METRICS_HEIGHT_KEY));
    return parsed !== null ? parsed : DEFAULT_TRACE_METRICS_PANE_HEIGHT;
  } catch {
    return DEFAULT_TRACE_METRICS_PANE_HEIGHT;
  }
}

function writeStoredTraceMetricsHeight(height: number): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(TRACE_METRICS_HEIGHT_KEY, String(Math.max(0, Math.round(height))));
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

export function TraceRowsCompareDialog({
  api,
  projectId,
  open,
  onOpenChange,
  episodes,
  detailCache,
  onLoadedDetail,
  runMetaMap,
  onRemoveEpisode,
  asPage = false,
}: TraceRowsCompareDialogProps) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const [collapseSignal, setCollapseSignal] = useState(0);
  const [expandSignal, setExpandSignal] = useState(0);
  const [metricsPaneHeight, setMetricsPaneHeight] = useState<number>(() => readStoredTraceMetricsHeight());
  const [resizingMetrics, setResizingMetrics] = useState(false);
  const [columnsEl, setColumnsEl] = useState<HTMLDivElement | null>(null);
  const [firstHeaderEl, setFirstHeaderEl] = useState<HTMLDivElement | null>(null);
  const [layoutHeights, setLayoutHeights] = useState<{ container: number; header: number }>({
    container: 0,
    header: 72,
  });
  const cleanupResizeRef = useRef<(() => void) | null>(null);
  const lastOpenHeightRef = useRef<number>(
    metricsPaneHeight > 0 ? metricsPaneHeight : DEFAULT_TRACE_METRICS_PANE_HEIGHT,
  );
  if (metricsPaneHeight > 0) {
    lastOpenHeightRef.current = metricsPaneHeight;
  }

  useEffect(() => () => {
    cleanupResizeRef.current?.();
  }, []);

  // Re-read persisted user preference whenever dialog reopens and bind ResizeObserver via callback refs
  // so Radix DialogPortal mount timing never misses initial measurement or window shrink.
  useEffect(() => {
    if (!open && !asPage) return;
    setMetricsPaneHeight(readStoredTraceMetricsHeight());
  }, [open, asPage]);

  useEffect(() => {
    if (!columnsEl) return;
    const syncHeights = () => {
      const nextContainer = columnsEl.clientHeight;
      const nextHeader = firstHeaderEl ? Math.ceil(firstHeaderEl.getBoundingClientRect().height) : 72;
      setLayoutHeights(prev =>
        prev.container === nextContainer && prev.header === nextHeader
          ? prev
          : { container: nextContainer, header: nextHeader },
      );
    };
    syncHeights();
    const rafId = window.requestAnimationFrame(syncHeights);
    window.addEventListener('resize', syncHeights);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(syncHeights);
      observer.observe(columnsEl);
      if (firstHeaderEl) observer.observe(firstHeaderEl);
    }
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', syncHeights);
      observer?.disconnect();
    };
  }, [columnsEl, firstHeaderEl, episodes.length, open, asPage]);

  const metricsByEpisodeId = useMemo(() => {
    const map = new Map<string, { rcEntries: Array<[string, number]>; scoreEntries: Array<[string, unknown]> }>();
    for (const ep of episodes) {
      const detail = detailCache[ep.id];
      map.set(ep.id, {
        rcEntries: Object.entries(ep.reward_components ?? {}),
        scoreEntries: Object.entries(detail?.scores ?? ep.scores ?? {}),
      });
    }
    return map;
  }, [episodes, detailCache]);

  const metricLabelByField = useMemo(() => {
    const rcSet = new Set<string>();
    const scSet = new Set<string>();
    for (const { rcEntries, scoreEntries } of metricsByEpisodeId.values()) {
      for (const [k] of rcEntries) rcSet.add(k);
      for (const [k] of scoreEntries) scSet.add(k);
    }
    const { traceAllColumns } = buildTraceFields(
      { rc: [...rcSet], sc: [...scSet] },
      [],
      zh,
    );
    return new Map(traceAllColumns.map(col => [col.id, col.label]));
  }, [metricsByEpisodeId, zh]);

  const anyMetricsPresent = useMemo(
    () => episodes.some(ep => {
      const m = metricsByEpisodeId.get(ep.id);
      return Boolean(m && (m.rcEntries.length > 0 || m.scoreEntries.length > 0));
    }),
    [episodes, metricsByEpisodeId],
  );

  const maxMetricsHeight = useMemo(
    () => computeMaxSplitPaneHeight(layoutHeights.container, 140, 0.6, layoutHeights.header, 8),
    [layoutHeights.container, layoutHeights.header],
  );
  const effectiveMetricsHeight = metricsPaneHeight === 0
    ? 0
    : clampSplitPaneHeight(metricsPaneHeight, maxMetricsHeight);

  const commitMetricsHeight = useCallback((nextHeight: number) => {
    setMetricsPaneHeight(nextHeight);
    writeStoredTraceMetricsHeight(nextHeight);
  }, []);

  const toggleAllMetrics = useCallback(() => {
    if (effectiveMetricsHeight > 0) {
      commitMetricsHeight(0);
    } else {
      const restored = clampSplitPaneHeight(
        lastOpenHeightRef.current || DEFAULT_TRACE_METRICS_PANE_HEIGHT,
        maxMetricsHeight,
      );
      commitMetricsHeight(restored > 0 ? restored : clampSplitPaneHeight(DEFAULT_TRACE_METRICS_PANE_HEIGHT, maxMetricsHeight));
    }
  }, [effectiveMetricsHeight, maxMetricsHeight, commitMetricsHeight]);

  const startMetricsResize = useCallback(
    (event: React.MouseEvent) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();

      cleanupResizeRef.current?.();
      const startY = event.clientY;
      const startHeight = effectiveMetricsHeight;
      const liveContainer = columnsEl?.clientHeight ?? layoutHeights.container;
      const liveHeader = firstHeaderEl
        ? Math.ceil(firstHeaderEl.getBoundingClientRect().height)
        : layoutHeights.header;
      const liveMaxHeight = computeMaxSplitPaneHeight(liveContainer, 140, 0.6, liveHeader, 8);
      const prevCursor = document.body.style.cursor;
      const prevSelect = document.body.style.userSelect;
      document.body.style.cursor = 'row-resize';
      document.body.style.userSelect = 'none';
      setResizingMetrics(true);

      let latestHeight = startHeight;
      let dirty = false;

      const handleMove = (ev: MouseEvent) => {
        const next = clampSplitPaneHeight(startHeight + (ev.clientY - startY), liveMaxHeight);
        if (next === latestHeight) return;
        latestHeight = next;
        dirty = true;
        setMetricsPaneHeight(next);
      };

      const finish = () => {
        window.removeEventListener('mousemove', handleMove);
        window.removeEventListener('mouseup', finish);
        window.removeEventListener('blur', finish);
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevSelect;
        setResizingMetrics(false);
        cleanupResizeRef.current = null;
        if (dirty) {
          writeStoredTraceMetricsHeight(latestHeight);
        }
      };

      cleanupResizeRef.current = finish;
      window.addEventListener('mousemove', handleMove);
      window.addEventListener('mouseup', finish);
      window.addEventListener('blur', finish);
    },
    [effectiveMetricsHeight, columnsEl, firstHeaderEl, layoutHeights.container, layoutHeights.header],
  );

  const handleMetricsSeparatorKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        const next = clampSplitPaneHeight(effectiveMetricsHeight - 24, maxMetricsHeight);
        commitMetricsHeight(next);
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        const base = effectiveMetricsHeight === 0 ? 24 : effectiveMetricsHeight + 24;
        const next = clampSplitPaneHeight(base, maxMetricsHeight);
        commitMetricsHeight(next);
      } else if (event.key === 'Home') {
        event.preventDefault();
        commitMetricsHeight(0);
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        commitMetricsHeight(clampSplitPaneHeight(DEFAULT_TRACE_METRICS_PANE_HEIGHT, maxMetricsHeight));
      }
    },
    [effectiveMetricsHeight, maxMetricsHeight, commitMetricsHeight],
  );

  const [errorById, setErrorById] = useState<Record<string, string>>({});
  const fetchCoordinatorRef = useRef<ReturnType<typeof createDetailFetchCoordinator<EpisodeDetail>> | null>(null);
  if (!fetchCoordinatorRef.current) {
    fetchCoordinatorRef.current = createDetailFetchCoordinator<EpisodeDetail>();
  }
  const onLoadedDetailRef = useRef(onLoadedDetail);
  onLoadedDetailRef.current = onLoadedDetail;
  const zhRef = useRef(zh);
  zhRef.current = zh;

  const episodeIds = useMemo(() => episodes.map(e => e.id), [episodes]);

  useEffect(() => {
    if (!open) {
      setErrorById(prev => (Object.keys(prev).length === 0 ? prev : {}));
    }
  }, [open]);

  useEffect(() => {
    setErrorById(prev => (Object.keys(prev).length === 0 ? prev : {}));
  }, [projectId]);

  useEffect(() => {
    const activeIds = new Set(episodeIds);
    setErrorById(prev => {
      let changed = false;
      const next: Record<string, string> = {};
      for (const [id, msg] of Object.entries(prev)) {
        if (activeIds.has(id) && !detailCache[id]) {
          next[id] = msg;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [episodeIds, detailCache]);

  useEffect(() => {
    const cachedIds = new Set(Object.keys(detailCache));
    const failedIds = new Set(Object.keys(errorById));
    fetchCoordinatorRef.current?.sync({
      scopeKey: projectId,
      active: open,
      wantedIds: episodeIds,
      cachedIds,
      failedIds,
      fetchOne: (id, signal) => api.getEpisode(projectId, id, signal),
      onSuccess: (id, detail) => {
        setErrorById(prev => {
          if (!(id in prev)) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        });
        onLoadedDetailRef.current(detail);
      },
      onError: (id, err) => {
        const message = err instanceof Error && err.message
          ? err.message
          : (zhRef.current ? '加载轨迹详情失败' : 'Failed to load trace details');
        setErrorById(prev => (prev[id] === message ? prev : { ...prev, [id]: message }));
      },
    });
  }, [api, projectId, open, episodeIds, detailCache, errorById]);

  useEffect(() => () => {
    fetchCoordinatorRef.current?.abortAll();
  }, []);

  const retryEpisode = useCallback((id: string) => {
    fetchCoordinatorRef.current?.cancel(id);
    setErrorById(prev => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }, []);

  return (
    <DialogOrPage
      asPage={asPage}
      open={open && episodes.length > 0}
      onOpenChange={onOpenChange}
      className="flex h-[88vh] max-w-[92vw] flex-col overflow-hidden p-0"
    >
      <DialogHeader className="shrink-0 border-b border-[var(--border-subtle)] px-5 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <DialogTitle className="text-sm">
              {zh ? `对比 ${episodes.length} 条轨迹` : `Compare ${episodes.length} traces`}
            </DialogTitle>
            <DialogDescription className="sr-only">
              {zh ? `并排对比 ${episodes.length} 条轨迹` : `Side-by-side comparison of ${episodes.length} traces`}
            </DialogDescription>
          </div>
          <div className="flex items-center gap-1">
            {anyMetricsPresent && (
              <Button
                size="sm"
                variant={effectiveMetricsHeight > 0 ? 'secondary' : 'ghost'}
                className="h-6 px-2 text-[11px]"
                onClick={toggleAllMetrics}
              >
                {effectiveMetricsHeight > 0
                  ? (zh ? '收起指标' : 'Hide scores')
                  : (zh ? '展开指标' : 'Show scores')}
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[11px]"
              onClick={() => setCollapseSignal(s => s + 1)}
            >
              {zh ? '全部折叠' : 'Collapse'}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[11px]"
              onClick={() => setExpandSignal(s => s + 1)}
            >
              {zh ? '全部展开' : 'Expand'}
            </Button>
            <OpenInTabButton
              separated
              target={{ kind: 'compare-traces', episodeIds: episodes.map(ep => ep.id) }}
              title={zh ? `对比 ${episodes.length} 条轨迹` : `Compare ${episodes.length} traces`}
              onOpened={() => onOpenChange(false)}
            />
          </div>
        </div>
      </DialogHeader>

      <div ref={setColumnsEl} className="flex min-h-0 flex-1 divide-x divide-[var(--border-subtle)] overflow-x-auto bg-[var(--bg-surface)]">
        {episodes.map((ep, epIdx) => {
          const meta = runMetaMap.get(ep.run_id) ?? { label: ep.run_id, color: '#2563eb' };
          const detail = detailCache[ep.id];
          const metrics = metricsByEpisodeId.get(ep.id);
          const rcEntries = metrics?.rcEntries ?? [];
          const scoreEntries = metrics?.scoreEntries ?? [];
          const totalMetricCount = rcEntries.length + scoreEntries.length;
          const resizeHint = zh
            ? '上下拖动调整指标区高度（拖至顶部收起，双击重置）'
            : 'Drag up/down to resize scores pane (drag to top to collapse, double-click to reset)';

          return (
            <div key={ep.id} className="flex min-w-[420px] flex-1 flex-col overflow-hidden">
              {/* Compact Fixed Column Identity Header */}
              <div
                ref={epIdx === 0 ? setFirstHeaderEl : undefined}
                className={cn(
                  'shrink-0 bg-[var(--bg-canvas)]/70 px-3.5 py-2.5 text-xs',
                  (!anyMetricsPresent || effectiveMetricsHeight > 0) && 'border-b border-[var(--border-subtle)]',
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 font-mono-num">
                    <div className="flex items-center gap-1.5">
                      <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: meta.color }} />
                      <span className="truncate font-semibold text-[var(--ink-primary)]">{meta.label}</span>
                      <span className="text-[var(--ink-muted)]">/</span>
                      <span className="truncate font-medium text-[var(--ink-primary)]">{ep.sample_id}</span>
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-[var(--ink-muted)]">
                      <span>{zh ? `第 ${ep.step} 步` : `step ${ep.step}`}</span>
                      <span>{zh ? '奖励' : 'reward'} {ep.reward !== null ? formatCompactNumber(ep.reward, 3) : '—'}</span>
                      <span>{zh ? `${ep.num_turns} 轮 · ${ep.num_tokens} tok` : `${ep.num_turns}t · ${ep.num_tokens} tok`}</span>
                      <Badge variant={ep.status === 'normal' ? 'ok' : ep.status === 'error' ? 'err' : 'warn'}>
                        {ep.status === 'normal' ? (zh ? '正常' : 'Normal')
                          : ep.status === 'error' ? (zh ? '错误' : 'Error')
                          : ep.status === 'timeout' ? (zh ? '超时' : 'Timeout')
                          : ep.status === 'truncated' ? (zh ? '截断' : 'Truncated')
                          : ep.status === 'unknown' ? (zh ? '未记录' : 'Unknown')
                          : ep.status}
                      </Badge>
                    </div>
                  </div>
                  {onRemoveEpisode && episodes.length > 1 && (
                    <button
                      type="button"
                      onClick={() => onRemoveEpisode(ep.id)}
                      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                      title={zh ? '移出对比' : 'Remove from comparison'}
                      aria-label={zh ? '移出对比' : 'Remove from comparison'}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>

              {/* Resizable Upper Pane: Rewards & Scores (synchronized across columns) */}
              {anyMetricsPresent && (
                <>
                  {effectiveMetricsHeight > 0 && (
                    <div
                      style={{ height: `${effectiveMetricsHeight}px` }}
                      className="shrink-0 overflow-y-auto bg-[var(--bg-canvas)]/55 px-3.5 py-2"
                    >
                      {totalMetricCount > 0 ? (
                        <div className="flex flex-wrap gap-1.5 font-mono-num text-[10.5px]">
                          {rcEntries.map(([k, v]) => {
                            const fieldId = `reward_components.${k}`;
                            const label = metricLabelByField.get(fieldId) ?? k;
                            const formatted = formatCompactNumber(v, 3);
                            return (
                              <span
                                key={`rc-${k}`}
                                title={`${fieldId}=${formatted}`}
                                className="max-w-full whitespace-pre-wrap break-all rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[var(--ink-secondary)]"
                              >
                                {label}={formatted}
                              </span>
                            );
                          })}
                          {scoreEntries.map(([k, v]) => {
                            const fieldId = `scores.${k}`;
                            const label = metricLabelByField.get(fieldId) ?? k;
                            const formatted = typeof v === 'number' ? formatCompactNumber(v, 3) : String(v);
                            return (
                              <span
                                key={`sc-${k}`}
                                title={`${fieldId}=${formatted}`}
                                className="max-w-full whitespace-pre-wrap break-all rounded bg-[var(--accent-soft)]/60 px-1.5 py-0.5 text-[var(--ink-primary)]"
                              >
                                {label}={formatted}
                              </span>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="text-[11px] text-[var(--ink-muted)]">
                          {zh ? '无奖励分量或指标' : 'No rewards or scores'}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Vertical Resize Handle (drag up/down to grow trace body or expand scores) */}
                  <div
                    role="separator"
                    tabIndex={0}
                    aria-orientation="horizontal"
                    aria-label={resizeHint}
                    aria-valuenow={effectiveMetricsHeight}
                    aria-valuemin={0}
                    aria-valuemax={maxMetricsHeight}
                    title={resizeHint}
                    onMouseDown={startMetricsResize}
                    onDoubleClick={e => {
                      e.preventDefault();
                      commitMetricsHeight(
                        clampSplitPaneHeight(DEFAULT_TRACE_METRICS_PANE_HEIGHT, maxMetricsHeight),
                      );
                    }}
                    onKeyDown={handleMetricsSeparatorKeyDown}
                    className={cn(
                      'group/split relative flex h-2 shrink-0 cursor-row-resize items-center justify-center bg-[var(--bg-canvas)]/40 select-none touch-none transition-colors focus-visible:outline-none',
                      resizingMetrics
                        ? 'bg-[var(--accent-soft)]'
                        : 'hover:bg-[var(--accent-soft)]/70',
                    )}
                  >
                    <span
                      className={cn(
                        'pointer-events-none absolute inset-x-0 top-1/2 h-px -translate-y-1/2 transition-colors',
                        resizingMetrics
                          ? 'bg-[var(--accent)]'
                          : 'bg-[var(--border-subtle)] group-hover/split:bg-[var(--accent)]/60',
                      )}
                    />
                    <span
                      className={cn(
                        'pointer-events-none relative z-10 h-[3px] w-9 rounded-full transition-colors',
                        resizingMetrics
                          ? 'bg-[var(--accent)]'
                          : 'bg-[var(--border-strong)]/60 group-hover/split:bg-[var(--accent)]',
                      )}
                    />
                  </div>
                </>
              )}

              {/* Scrollable Lower Pane: Raw Trace Stream */}
              <div className="min-h-0 flex-1 overflow-y-auto p-3">
                {detail ? (
                  <TraceStreamPanel
                    api={api}
                    projectId={projectId}
                    detail={detail}
                    defaultSystemExpanded={false}
                    compactMedia
                    collapseAllSignal={collapseSignal}
                    expandAllSignal={expandSignal}
                  />
                ) : errorById[ep.id] ? (
                  <div className="flex flex-col items-center justify-center gap-2.5 px-4 py-10 text-center text-xs">
                    <div
                      className="max-w-full break-words rounded-lg px-3 py-2"
                      style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}
                    >
                      {errorById[ep.id]}
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 gap-1.5 px-2.5 text-xs"
                      onClick={() => retryEpisode(ep.id)}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>{zh ? '重试' : 'Retry'}</span>
                    </Button>
                  </div>
                ) : (
                  <div className="py-10 text-center text-xs text-[var(--ink-muted)]">
                    {zh ? '正在加载轨迹…' : 'Loading trace…'}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </DialogOrPage>
  );
}
