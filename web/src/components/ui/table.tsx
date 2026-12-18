import * as React from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import {
  applyColumnDragDelta,
  computeColumnResizeStartWidth,
  computeTableMinWidth,
  parseStoredColumnWidths,
  resolveColumnWidths,
  resolvePageJumpDraft,
  type ColumnSpec,
} from '../../lib/tableLayout';
import { Button } from './button';

export type { ColumnSpec };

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
  const ref = React.useRef<HTMLInputElement | null>(null);
  const shouldBeIndeterminate = indeterminate && !checked;

  React.useLayoutEffect(() => {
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

export function Table({ className, ...props }: React.TableHTMLAttributes<HTMLTableElement>) {
  return <table className={cn('w-full caption-bottom text-[13px] border-collapse', className)} {...props} />;
}

export function TableHeader({ className, ...props }: React.HTMLAttributes<HTMLTableSectionElement>) {
  return <thead className={cn('border-b border-[var(--border-subtle)] text-xs text-[var(--ink-muted)]', className)} {...props} />;
}

export function TableBody({ className, ...props }: React.HTMLAttributes<HTMLTableSectionElement>) {
  return <tbody className={cn('[&_tr:last-child]:border-0', className)} {...props} />;
}

export function TableRow({ className, ...props }: React.HTMLAttributes<HTMLTableRowElement>) {
  return (
    <tr
      className={cn('border-b border-[var(--border-subtle)] transition-colors hover:bg-[var(--bg-hover)]/65', className)}
      {...props}
    />
  );
}

export function TableHead({ className, ...props }: React.ThHTMLAttributes<HTMLTableCellElement>) {
  return <th className={cn('h-9 overflow-hidden px-3 text-left align-middle font-medium text-[var(--ink-muted)]', className)} {...props} />;
}

export function TableCell({ className, ...props }: React.TdHTMLAttributes<HTMLTableCellElement>) {
  return <td className={cn('overflow-hidden px-3 py-2.5 align-middle', className)} {...props} />;
}

function readStoredOverrides(storageKey?: string): Record<string, number> {
  if (!storageKey || typeof window === 'undefined') return {};
  try {
    return parseStoredColumnWidths(window.localStorage.getItem(`visml:col-widths:${storageKey}`));
  } catch {
    return {};
  }
}

function writeStoredOverrides(storageKey: string | undefined, overrides: Record<string, number>): void {
  if (!storageKey || typeof window === 'undefined') return;
  try {
    const key = `visml:col-widths:${storageKey}`;
    if (Object.keys(overrides).length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(overrides));
    }
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

export interface ResizableColumnsController {
  columns: ReadonlyArray<ColumnSpec>;
  widths: Record<string, number>;
  totalMinWidth: number;
  tableStyle: React.CSSProperties;
  activeColId: string | null;
  hasCustomWidths: boolean;
  startResize: (colId: string, event: React.MouseEvent) => void;
  resetColumnWidth: (colId: string) => void;
  resetAllWidths: () => void;
}

export function useResizableColumns(
  columns: ReadonlyArray<ColumnSpec>,
  storageKey?: string,
): ResizableColumnsController {
  const [overrides, setOverrides] = React.useState<Record<string, number>>(() => readStoredOverrides(storageKey));
  const [activeColId, setActiveColId] = React.useState<string | null>(null);
  const cleanupDragRef = React.useRef<(() => void) | null>(null);
  const overridesRef = React.useRef<Record<string, number>>(overrides);
  overridesRef.current = overrides;

  React.useEffect(() => {
    cleanupDragRef.current?.();
    const loaded = readStoredOverrides(storageKey);
    overridesRef.current = loaded;
    setOverrides(loaded);
  }, [storageKey]);

  React.useEffect(() => () => {
    cleanupDragRef.current?.();
  }, []);

  const widths = React.useMemo(() => resolveColumnWidths(columns, overrides), [columns, overrides]);
  const totalMinWidth = React.useMemo(() => computeTableMinWidth(columns, widths), [columns, widths]);
  const tableStyle = React.useMemo<React.CSSProperties>(
    () => (totalMinWidth > 0 ? { width: '100%', minWidth: `${totalMinWidth}px` } : {}),
    [totalMinWidth],
  );

  const startResize = React.useCallback(
    (colId: string, event: React.MouseEvent) => {
      if (event.button !== 0) return;
      const spec = columns.find(c => c.id === colId);
      if (!spec || spec.resizable === false) return;
      event.preventDefault();
      event.stopPropagation();

      cleanupDragRef.current?.();
      const startX = event.clientX;
      const thEl = (event.currentTarget as HTMLElement | null)?.closest('th') as HTMLElement | null;
      const measuredWidth = thEl ? thEl.getBoundingClientRect().width : null;
      const startWidth = computeColumnResizeStartWidth(measuredWidth, widths[colId] ?? spec.defaultWidth);
      const prevCursor = document.body.style.cursor;
      const prevSelect = document.body.style.userSelect;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      setActiveColId(colId);

      let dirty = false;
      let latestOverrides = overridesRef.current;

      const handleMove = (ev: MouseEvent) => {
        const nextWidth = applyColumnDragDelta(startWidth, ev.clientX - startX, spec);
        if (latestOverrides[colId] === nextWidth) return;
        dirty = true;
        latestOverrides = { ...latestOverrides, [colId]: nextWidth };
        overridesRef.current = latestOverrides;
        setOverrides(latestOverrides);
      };

      const finish = () => {
        window.removeEventListener('mousemove', handleMove);
        window.removeEventListener('mouseup', finish);
        window.removeEventListener('blur', finish);
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevSelect;
        setActiveColId(curr => (curr === colId ? null : curr));
        cleanupDragRef.current = null;
        if (dirty) {
          writeStoredOverrides(storageKey, latestOverrides);
        }
      };

      cleanupDragRef.current = finish;
      window.addEventListener('mousemove', handleMove);
      window.addEventListener('mouseup', finish);
      window.addEventListener('blur', finish);
    },
    [columns, widths, storageKey],
  );

  const resetColumnWidth = React.useCallback(
    (colId: string) => {
      const prev = overridesRef.current;
      if (!Object.hasOwn(prev, colId)) return;
      const next = { ...prev };
      delete next[colId];
      overridesRef.current = next;
      setOverrides(next);
      writeStoredOverrides(storageKey, next);
    },
    [storageKey],
  );

  const resetAllWidths = React.useCallback(() => {
    const empty: Record<string, number> = {};
    overridesRef.current = empty;
    setOverrides(empty);
    writeStoredOverrides(storageKey, empty);
  }, [storageKey]);

  const hasCustomWidths = React.useMemo(
    () => columns.some(c => c.resizable !== false && Object.hasOwn(overrides, c.id)),
    [columns, overrides],
  );

  return {
    columns,
    widths,
    totalMinWidth,
    tableStyle,
    activeColId,
    hasCustomWidths,
    startResize,
    resetColumnWidth,
    resetAllWidths,
  };
}

export function TableColGroup({
  columns,
  widths,
  withSpacer = true,
  spacerBeforeColId,
}: {
  columns: ReadonlyArray<ColumnSpec>;
  widths: Readonly<Record<string, number>>;
  /** Include a flexible auto-width spacer <col> so fixed-pixel columns never stretch on wide viewports. */
  withSpacer?: boolean;
  /** Optional column id to insert the spacer before (e.g. a right-pinned actions column). */
  spacerBeforeColId?: string;
}) {
  const spacerIndex =
    withSpacer && spacerBeforeColId
      ? columns.findIndex(col => col.id === spacerBeforeColId)
      : -1;
  return (
    <colgroup>
      {columns.map((col, idx) => (
        <React.Fragment key={col.id}>
          {withSpacer && spacerIndex === idx && <col aria-hidden="true" style={{ width: 'auto' }} />}
          <col style={{ width: `${widths[col.id] ?? col.defaultWidth}px` }} />
        </React.Fragment>
      ))}
      {withSpacer && spacerIndex === -1 && <col aria-hidden="true" style={{ width: 'auto' }} />}
    </colgroup>
  );
}

export function TableSpacerHead({ className }: { className?: string }) {
  return <th aria-hidden="true" className={cn('w-auto p-0', className)} />;
}

export function TableSpacerCell({ className }: { className?: string }) {
  return <td aria-hidden="true" className={cn('w-auto p-0', className)} />;
}

export interface ResizableTableHeadProps extends React.ThHTMLAttributes<HTMLTableCellElement> {
  colId: string;
  resize?: Pick<ResizableColumnsController, 'activeColId' | 'startResize' | 'resetColumnWidth'>;
  resizable?: boolean;
  align?: 'left' | 'right';
}

export function ResizableTableHead({
  colId,
  resize,
  resizable = true,
  align = 'left',
  className,
  children,
  ...props
}: ResizableTableHeadProps) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const canResize = resizable && Boolean(resize);
  const isResizing = canResize && resize?.activeColId === colId;
  const handleHint = zh ? '拖动调整列宽（双击重置）' : 'Drag to resize column (double-click to reset)';

  return (
    <th
      className={cn(
        'group/th relative h-9 select-none overflow-hidden px-3 py-2 align-middle font-medium text-[var(--ink-muted)]',
        align === 'right' ? 'text-right' : 'text-left',
        className,
      )}
      {...props}
    >
      <div className={cn('min-w-0 truncate', align === 'right' && 'flex justify-end')}>
        {children}
      </div>
      {canResize && resize && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={handleHint}
          title={handleHint}
          onClick={e => e.stopPropagation()}
          onDoubleClick={e => {
            e.preventDefault();
            e.stopPropagation();
            resize.resetColumnWidth(colId);
          }}
          onMouseDown={e => resize.startResize(colId, e)}
          className="group/resize absolute right-0 top-0 bottom-0 z-10 flex w-2 cursor-col-resize items-center justify-end select-none touch-none"
        >
          <span
            className={cn(
              'h-full w-[2px] transition-colors',
              isResizing
                ? 'bg-[var(--accent)]'
                : 'bg-transparent group-hover/resize:bg-[var(--accent)]/45',
            )}
          />
        </div>
      )}
    </th>
  );
}

export function cancelPageJumpBlurOnNavMouseDown(): void {
  if (typeof document === 'undefined') return;
  const active = document.activeElement;
  if (active instanceof HTMLInputElement && active.dataset.pageJumperInput === 'true') {
    active.dataset.skipBlur = '1';
  }
}

export interface CompactPageJumperProps {
  currentPage: number;
  pageCount: number;
  onPageChange: (page: number) => void;
  showLabel?: boolean;
  compact?: boolean;
}

export function CompactPageJumper({
  currentPage,
  pageCount,
  onPageChange,
  showLabel = true,
  compact = false,
}: CompactPageJumperProps) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const safePageCount = Math.max(1, pageCount);
  const safeCurrent = Math.min(safePageCount, Math.max(1, currentPage));
  const [draft, setDraft] = React.useState(() => String(safeCurrent));
  const skipNextBlurRef = React.useRef(false);
  const lastSubmittedRef = React.useRef<{ raw: string; normalized: string } | null>(null);

  React.useEffect(() => {
    setDraft(String(safeCurrent));
    lastSubmittedRef.current = null;
  }, [safeCurrent]);

  if (safePageCount <= 1) return null;

  const commitDraft = (source: 'submit' | 'blur') => {
    if (source === 'blur') {
      if (skipNextBlurRef.current) {
        skipNextBlurRef.current = false;
        return;
      }
      if (
        lastSubmittedRef.current
        && (draft === lastSubmittedRef.current.raw || draft === lastSubmittedRef.current.normalized)
      ) {
        lastSubmittedRef.current = null;
        return;
      }
    }
    const { targetPage, nextDraft } = resolvePageJumpDraft(draft, safeCurrent, safePageCount);
    setDraft(nextDraft);
    if (source === 'submit') {
      lastSubmittedRef.current = { raw: draft, normalized: nextDraft };
    } else {
      lastSubmittedRef.current = null;
    }
    if (targetPage !== null) {
      onPageChange(targetPage);
    }
  };

  const inputChars = Math.max(2, String(safePageCount).length);

  return (
    <form
      noValidate
      draggable={false}
      onDragStart={e => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onMouseDown={e => e.stopPropagation()}
      onSubmit={e => {
        e.preventDefault();
        commitDraft('submit');
      }}
      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-mono-num text-xs text-[var(--ink-muted)]"
    >
      {showLabel && (
        <span className="select-none text-[11px]">{zh ? '跳至' : 'Go to'}</span>
      )}
      <input
        type="text"
        inputMode="numeric"
        draggable={false}
        data-page-jumper-input="true"
        value={draft}
        onDragStart={e => {
          e.preventDefault();
          e.stopPropagation();
        }}
        onChange={e => {
          skipNextBlurRef.current = false;
          lastSubmittedRef.current = null;
          setDraft(e.target.value);
        }}
        onFocus={e => {
          skipNextBlurRef.current = false;
          delete e.currentTarget.dataset.skipBlur;
          lastSubmittedRef.current = null;
          e.currentTarget.select();
        }}
        onKeyDown={e => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            skipNextBlurRef.current = true;
            lastSubmittedRef.current = null;
            setDraft(String(safeCurrent));
            e.currentTarget.blur();
          }
        }}
        onBlur={e => {
          const cancelledByNav =
            e.currentTarget.dataset.skipBlur === '1'
            || (e.relatedTarget instanceof HTMLElement && Boolean(e.relatedTarget.closest('[data-page-nav="true"]')));
          delete e.currentTarget.dataset.skipBlur;
          if (cancelledByNav) {
            skipNextBlurRef.current = false;
            lastSubmittedRef.current = null;
            setDraft(String(safeCurrent));
            return;
          }
          commitDraft('blur');
        }}
        style={{ width: `calc(${inputChars + 1}ch + ${compact ? '0.75rem' : '1rem'} + 4px)` }}
        aria-label={zh ? '跳转到页码' : 'Jump to page'}
        title={zh ? `输入页码 (1–${safePageCount}) 并按回车跳转` : `Type page (1–${safePageCount}) and press Enter`}
        className={cn(
          'select-text rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] text-center font-mono-num text-[var(--ink-primary)] transition-colors focus:border-[var(--accent)] focus:outline-none',
          compact ? 'h-5 min-w-[2rem] px-1 text-[11px]' : 'h-7 min-w-[2.5rem] rounded-lg px-1.5 text-xs',
        )}
      />
      <span className="select-none text-[11px]">/ {safePageCount}</span>
    </form>
  );
}

export interface TablePaginationProps {
  currentPage: number;
  pageCount: number;
  total: number;
  onPageChange: (page: number) => void;
  summaryText?: string;
  variant?: 'footer' | 'inline';
  className?: string;
}

export function TablePagination({
  currentPage,
  pageCount,
  total,
  onPageChange,
  summaryText,
  variant = 'footer',
  className,
}: TablePaginationProps) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const safePageCount = Math.max(1, pageCount);
  const safeCurrent = Math.min(safePageCount, Math.max(1, currentPage));

  return (
    <div
      className={cn(
        'flex flex-wrap items-center justify-between gap-2 text-xs',
        variant === 'footer'
          ? 'border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/40 px-4 py-2'
          : 'px-1 py-0.5',
        className,
      )}
    >
      <span role="status" className="font-mono-num text-[var(--ink-muted)]">
        {summaryText
          ?? (zh
            ? `第 ${safeCurrent} / ${safePageCount} 页 · 共 ${total} 条`
            : `Page ${safeCurrent} of ${safePageCount} · ${total} total`)}
      </span>

      {safePageCount > 1 && (
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="icon-sm"
            variant="outline"
            data-page-nav="true"
            disabled={safeCurrent <= 1}
            onMouseDown={cancelPageJumpBlurOnNavMouseDown}
            onClick={() => onPageChange(Math.max(1, safeCurrent - 1))}
            title={zh ? '上一页' : 'Previous page'}
            aria-label={zh ? '上一页' : 'Previous page'}
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </Button>

          <CompactPageJumper
            currentPage={safeCurrent}
            pageCount={safePageCount}
            onPageChange={onPageChange}
          />

          <Button
            size="icon-sm"
            variant="outline"
            data-page-nav="true"
            disabled={safeCurrent >= safePageCount}
            onMouseDown={cancelPageJumpBlurOnNavMouseDown}
            onClick={() => onPageChange(Math.min(safePageCount, safeCurrent + 1))}
            title={zh ? '下一页' : 'Next page'}
            aria-label={zh ? '下一页' : 'Next page'}
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}
    </div>
  );
}
