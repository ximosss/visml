import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, Filter, Plus, X } from 'lucide-react';
import type { StructuredFilterOp, StructuredFilterRule } from '../../lib/extendedTypes';
import { formatFilterOp } from '../../lib/rolloutFields';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { Select } from '../ui/select';

export interface FieldOption {
  value: string;
  label: string;
  disabled?: boolean;
  title?: string;
}

export interface UniversalFilterPopoverProps {
  fields: FieldOption[];
  filters: StructuredFilterRule[];
  onChangeFilters: (next: StructuredFilterRule[]) => void;
  formatField?: (field: string) => string;
  labelClassName?: string;
  triggerClassName?: string;
}

export interface UniversalFilterPanelProps {
  fields: FieldOption[];
  filters: StructuredFilterRule[];
  onChangeFilters: (next: StructuredFilterRule[]) => void;
  formatField?: (field: string) => string;
}

export function UniversalFilterPanel({
  fields,
  filters,
  onChangeFilters,
  formatField,
}: UniversalFilterPanelProps) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const [fieldDraft, setFieldDraft] = useState(() => fields.find(f => !f.disabled)?.value ?? fields[0]?.value ?? '');
  const [opDraft, setOpDraft] = useState<StructuredFilterOp>('eq');
  const [valueDraft, setValueDraft] = useState('');

  const opOptions: Array<{ value: StructuredFilterOp; label: string }> = [
    { value: 'eq', label: '=' },
    { value: 'ne', label: '≠' },
    { value: 'contains', label: zh ? '包含' : 'contains' },
    { value: 'gte', label: '≥' },
    { value: 'gt', label: '>' },
    { value: 'lte', label: '≤' },
    { value: 'lt', label: '<' },
  ];
  const fieldLabelMap = new Map(fields.map(f => [f.value, f.label]));
  const selectedFieldOption = fields.find(f => f.value === fieldDraft);

  useEffect(() => {
    if (fields.length === 0) return;
    const current = fields.find(f => f.value === fieldDraft);
    if (!current || current.disabled) {
      const fallback = fields.find(f => !f.disabled) ?? fields[0];
      if (fallback && fallback.value !== fieldDraft) {
        setFieldDraft(fallback.value);
      }
    }
  }, [fields, fieldDraft]);

  function handleAdd() {
    const field = fieldDraft || fields.find(f => !f.disabled)?.value || '';
    const opt = fields.find(f => f.value === field);
    const value = valueDraft.trim();
    if (!field || !value || opt?.disabled) return;
    onChangeFilters([
      ...filters,
      {
        id: `flt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        field,
        op: opDraft,
        value,
      },
    ]);
    setValueDraft('');
  }

  function handleRemove(id: string) {
    onChangeFilters(filters.filter(f => f.id !== id));
  }

  return (
    <div className="space-y-3 text-xs">
      <div className="flex items-center justify-between">
        <span className="font-medium text-[var(--ink-primary)]">
          {zh ? '筛选条件（全部满足）' : 'Filters (match all)'}
        </span>
        {filters.length > 0 && (
          <button
            type="button"
            onClick={() => onChangeFilters([])}
            className="text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
          >
            {zh ? '清空' : 'Clear all'}
          </button>
        )}
      </div>

      {filters.length > 0 && (
        <div className="max-h-40 space-y-1 overflow-y-auto pr-0.5">
          {filters.map(rule => (
            <div
              key={rule.id}
              className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-subtle)] px-2 py-1 font-mono-num text-[11px]"
            >
              <span className="truncate text-[var(--ink-primary)]">
                <span className="whitespace-pre text-[var(--ink-secondary)]">
                  {fieldLabelMap.get(rule.field) ?? (formatField ? formatField(rule.field) : rule.field)}
                </span>{' '}
                <span className="text-[var(--accent)]">{formatFilterOp(rule.op)}</span>{' '}
                <span>{rule.value}</span>
              </span>
              <button
                type="button"
                onClick={() => handleRemove(rule.id)}
                className="shrink-0 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                aria-label={zh ? '移除筛选条件' : 'Remove filter'}
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      <form
        onSubmit={e => {
          e.preventDefault();
          handleAdd();
        }}
        className="space-y-2 border-t border-[var(--border-subtle)] pt-2.5"
      >
        <div className="grid grid-cols-[1fr_84px] gap-1.5">
          <Select
            size="sm"
            mono
            value={fieldDraft}
            onValueChange={setFieldDraft}
            ariaLabel={zh ? '筛选字段' : 'Filter field'}
            options={fields}
          />
          <Select
            size="sm"
            mono
            value={opDraft}
            onValueChange={v => setOpDraft(v as StructuredFilterOp)}
            ariaLabel={zh ? '运算符' : 'Operator'}
            options={opOptions}
          />
        </div>
        <div className="flex items-center gap-1.5">
          <Input
            value={valueDraft}
            onChange={e => setValueDraft(e.target.value)}
            placeholder={zh ? '值…' : 'Value…'}
            className="h-7 flex-1 font-mono-num text-xs"
          />
          <Button
            type="submit"
            size="sm"
            variant="secondary"
            disabled={!fieldDraft || Boolean(selectedFieldOption?.disabled) || !valueDraft.trim()}
            className="h-7 shrink-0 px-2"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{zh ? '添加' : 'Add'}</span>
          </Button>
        </div>
      </form>
    </div>
  );
}

export function UniversalFilterPopover({
  fields,
  filters,
  onChangeFilters,
  formatField,
  labelClassName,
  triggerClassName,
}: UniversalFilterPopoverProps) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          size="sm"
          variant={filters.length > 0 ? 'secondary' : 'ghost'}
          className={cn(
            'h-7 shrink-0 gap-1 px-1.5 text-xs',
            triggerClassName ?? '@[62rem]:px-2',
            filters.length > 0 && 'text-[var(--accent)]',
          )}
          title={zh ? '筛选' : 'Filter'}
          aria-label={zh ? '筛选' : 'Filter'}
        >
          <Filter className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
          <span className={labelClassName}>{zh ? '筛选' : 'Filter'}</span>
          {filters.length > 0 && (
            <span className="rounded bg-[var(--accent-soft)] px-1 font-mono-num text-[10px] font-semibold text-[var(--accent)]">
              {filters.length}
            </span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 max-w-[calc(100vw-2rem)] p-3 text-xs">
        <UniversalFilterPanel
          fields={fields}
          filters={filters}
          onChangeFilters={onChangeFilters}
          formatField={formatField}
        />
      </PopoverContent>
    </Popover>
  );
}

export interface UniversalSortPopoverProps {
  fields: FieldOption[];
  sortBy: string;
  descending: boolean;
  onChangeSort: (field: string, descending: boolean) => void;
  formatField?: (field: string) => string;
  labelClassName?: string;
  triggerClassName?: string;
}

export interface UniversalSortPanelProps {
  fields: FieldOption[];
  sortBy: string;
  descending: boolean;
  onChangeSort: (field: string, descending: boolean) => void;
}

export function UniversalSortPanel({
  fields,
  sortBy,
  descending,
  onChangeSort,
}: UniversalSortPanelProps) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';

  return (
    <div className="space-y-2.5 text-xs">
      <div className="font-medium text-[var(--ink-primary)]">
        {zh ? '排序字段' : 'Sort by'}
      </div>
      <Select
        size="sm"
        mono
        value={sortBy}
        onValueChange={next => onChangeSort(next, descending)}
        ariaLabel={zh ? '排序字段' : 'Sort field'}
        options={fields}
        className="w-full"
      />
      <div className="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          onClick={() => onChangeSort(sortBy, true)}
          className={cn(
            'inline-flex items-center justify-center gap-1 rounded-lg border px-2 py-1 text-xs transition-colors cursor-pointer',
            descending
              ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] font-medium text-[var(--accent)]'
              : 'border-[var(--border-subtle)] text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]',
          )}
        >
          <ArrowDown className="h-3 w-3" />
          <span>{zh ? '降序' : 'Desc'}</span>
        </button>
        <button
          type="button"
          onClick={() => onChangeSort(sortBy, false)}
          className={cn(
            'inline-flex items-center justify-center gap-1 rounded-lg border px-2 py-1 text-xs transition-colors cursor-pointer',
            !descending
              ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] font-medium text-[var(--accent)]'
              : 'border-[var(--border-subtle)] text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]',
          )}
        >
          <ArrowUp className="h-3 w-3" />
          <span>{zh ? '升序' : 'Asc'}</span>
        </button>
      </div>
    </div>
  );
}

export function UniversalSortPopover({
  fields,
  sortBy,
  descending,
  onChangeSort,
  formatField,
  labelClassName,
  triggerClassName,
}: UniversalSortPopoverProps) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const activeLabel = fields.find(f => f.value === sortBy)?.label ?? (formatField ? formatField(sortBy) : sortBy);
  const sortTitle = zh
    ? `排序：${activeLabel}（${descending ? '降序' : '升序'}）`
    : `Sort: ${activeLabel} (${descending ? 'desc' : 'asc'})`;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          size="sm"
          variant="ghost"
          className={cn('h-7 shrink-0 gap-1 px-1.5 text-xs', triggerClassName ?? '@[62rem]:px-2')}
          title={sortTitle}
          aria-label={sortTitle}
        >
          <ArrowUpDown className="h-3.5 w-3.5 shrink-0" strokeWidth={1.65} />
          <span className={cn('max-w-[110px] truncate whitespace-pre font-mono-num', labelClassName)}>{activeLabel}</span>
          {descending ? <ArrowDown className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" /> : <ArrowUp className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 max-w-[calc(100vw-2rem)] p-3 text-xs">
        <UniversalSortPanel
          fields={fields}
          sortBy={sortBy}
          descending={descending}
          onChangeSort={onChangeSort}
        />
      </PopoverContent>
    </Popover>
  );
}

export interface ActiveFilterChipsProps {
  fields?: FieldOption[];
  filters: StructuredFilterRule[];
  onRemove: (id: string) => void;
  onClearAll: () => void;
  formatField?: (field: string) => string;
  className?: string;
}

export function ActiveFilterChips({
  fields,
  filters,
  onRemove,
  onClearAll,
  formatField,
  className,
}: ActiveFilterChipsProps) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  if (filters.length === 0) return null;
  const fieldLabelMap = fields ? new Map(fields.map(f => [f.value, f.label])) : null;

  return (
    <div
      className={cn(
        'flex max-h-24 shrink-0 flex-wrap items-center gap-1.5 overflow-y-auto border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-4 py-1.5 text-[11px]',
        className,
      )}
    >
      {filters.map(rule => (
        <span
          key={rule.id}
          className="inline-flex max-w-full items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono-num"
        >
          <span className="max-w-[160px] truncate whitespace-pre text-[var(--ink-secondary)]">
            {fieldLabelMap?.get(rule.field) ?? (formatField ? formatField(rule.field) : rule.field)}
          </span>
          <span className="shrink-0 text-[var(--accent)]">{formatFilterOp(rule.op)}</span>
          <span className="max-w-[200px] truncate text-[var(--ink-primary)]" title={rule.value}>{rule.value}</span>
          <button
            type="button"
            onClick={() => onRemove(rule.id)}
            className="ml-0.5 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
            aria-label={zh ? '移除筛选条件' : 'Remove filter'}
          >
            <X className="h-3 w-3" />
          </button>
        </span>
      ))}
      <button
        type="button"
        onClick={onClearAll}
        className="px-1 text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
      >
        {zh ? '清空' : 'Clear all'}
      </button>
    </div>
  );
}
