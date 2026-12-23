import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Pencil, Search, Trash2, X } from 'lucide-react';
import type { Api, RunGroup } from '../../lib/api';
import type { ExplorerFilterOp, ExplorerSortRule } from '../../lib/runExplorer';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';

export const INNER_GROUP_PAGE_SIZE = 10;
export const PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const;
export const MAX_FIELD_DROPDOWN_ITEMS = 50;
export const DEFAULT_SIDEBAR_WIDTH = 288;
export const MIN_SIDEBAR_WIDTH = 232;
export const MAX_SIDEBAR_WIDTH = 480;
export const DEFAULT_SORT_RULES: ExplorerSortRule[] = [{ field: 'last_timestamp', dir: 'desc' }];

export function groupSourceOf(group: RunGroup): 'recorded' | 'manual' {
  if (group.source === 'recorded' || group.source === 'manual') return group.source;
  const metaSrc = group.meta?.source;
  if (metaSrc === 'recorded' || metaSrc === 'manual') return metaSrc;
  return 'manual';
}

export const FILTER_OP_SYMBOL: Record<ExplorerFilterOp, string> = {
  eq: '=',
  ne: '!=',
  contains: '~',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
};

export function TriCheckbox({
  checked,
  indeterminate = false,
  onChange,
  title,
  ariaLabel,
}: {
  checked: boolean;
  indeterminate?: boolean;
  onChange: () => void;
  title?: string;
  ariaLabel?: string;
}) {
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate && !checked;
  }, [indeterminate, checked]);

  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      onChange={onChange}
      title={title}
      aria-label={ariaLabel}
      className="h-3.5 w-3.5 shrink-0 rounded border-[var(--border-strong)] accent-[var(--accent)] cursor-pointer"
    />
  );
}

export function AssignGroupPopover({
  api,
  projectId,
  targetRunIds,
  manualGroups,
  onGroupsChanged,
  onEditGroup,
  onDeleteGroup,
  trigger,
}: {
  api: Api;
  projectId: string;
  targetRunIds: readonly string[];
  manualGroups: readonly RunGroup[];
  onGroupsChanged?: () => void;
  onEditGroup: (group: RunGroup) => void;
  onDeleteGroup: (group: RunGroup) => void;
  trigger: React.ReactNode;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [newName, setNewName] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const filteredManualGroups = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return manualGroups;
    return manualGroups.filter(g => g.name.toLowerCase().includes(q));
  }, [manualGroups, search]);

  async function toggleGroupMembership(group: RunGroup, allIn: boolean) {
    if (targetRunIds.length === 0 || busyKey) return;
    setBusyKey(group.id);
    setError(null);
    try {
      const existing = new Set(group.runs);
      if (allIn) {
        const toRemove = targetRunIds.filter(id => existing.has(id));
        if (toRemove.length > 0) {
          await api.updateGroupRuns(projectId, group.id, { remove: toRemove });
        }
      } else {
        const toAdd = targetRunIds.filter(id => !existing.has(id));
        if (toAdd.length > 0) {
          await api.updateGroupRuns(projectId, group.id, { add: toAdd });
        }
      }
      onGroupsChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update group');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCreateAndAssign(e?: React.FormEvent) {
    e?.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed || targetRunIds.length === 0 || busyKey) return;
    setBusyKey('__create__');
    setError(null);
    try {
      const created = await api.saveGroup(projectId, {
        name: trimmed,
        meta: { source: 'manual' },
      });
      await api.updateGroupRuns(projectId, created.id, { add: [...targetRunIds] });
      setNewName('');
      onGroupsChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create group');
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <Popover
      open={open}
      onOpenChange={next => {
        setOpen(next);
        if (!next) {
          setSearch('');
          setError(null);
        }
      }}
    >
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent side="right" align="start" sideOffset={8} className="w-68 space-y-2.5 p-3 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-[var(--ink-primary)]">{t('runs.addToGroup')}</span>
          <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-num text-[10.5px] text-[var(--ink-secondary)]">
            {targetRunIds.length === 1
              ? t('runs.assignTargetSingle')
              : t('runs.assignTargetCount', { n: targetRunIds.length })}
          </span>
        </div>

        {error && (
          <div className="rounded-md px-2 py-1 text-[11px]" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
            {error}
          </div>
        )}

        {manualGroups.length > 4 && (
          <div className="flex items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2 py-1">
            <Search className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
            <input
              type="text"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder={t('runs.searchGroups')}
              className="min-w-0 flex-1 bg-transparent text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                className="text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        )}

        {manualGroups.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 px-3 py-3 text-center text-[11.5px] text-[var(--ink-muted)]">
            {t('runs.noManualGroups')}
          </div>
        ) : filteredManualGroups.length === 0 ? (
          <div className="py-2 text-center text-[11.5px] text-[var(--ink-muted)]">—</div>
        ) : (
          <div className="max-h-44 space-y-0.5 overflow-y-auto pr-0.5">
            {filteredManualGroups.map(g => {
              const memberSet = new Set(g.runs);
              const inCount = targetRunIds.reduce((acc, id) => acc + (memberSet.has(id) ? 1 : 0), 0);
              const allIn = targetRunIds.length > 0 && inCount === targetRunIds.length;
              const someIn = inCount > 0 && !allIn;
              const isBusy = busyKey === g.id;
              return (
                <div
                  key={g.id}
                  className={cn(
                    'group/ag flex items-center gap-2 rounded-md px-2 py-1.5 transition-colors hover:bg-[var(--bg-hover)]',
                    isBusy && 'opacity-60',
                  )}
                >
                  <TriCheckbox
                    checked={allIn}
                    indeterminate={someIn}
                    onChange={() => void toggleGroupMembership(g, allIn)}
                    ariaLabel={g.name}
                  />
                  <button
                    type="button"
                    onClick={() => void toggleGroupMembership(g, allIn)}
                    disabled={isBusy}
                    className="flex min-w-0 flex-1 items-center justify-between gap-1.5 text-left cursor-pointer"
                  >
                    <span className="truncate font-medium text-[var(--ink-primary)]">{g.name}</span>
                    <span className="shrink-0 font-mono-num text-[10.5px] text-[var(--ink-muted)]">
                      {g.runs.length}
                    </span>
                  </button>
                  <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/ag:opacity-100">
                    <button
                      type="button"
                      onClick={() => { setOpen(false); onEditGroup(g); }}
                      title={t('runs.editGroup')}
                      className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--ink-primary)] cursor-pointer"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => { setOpen(false); onDeleteGroup(g); }}
                      title={t('runs.deleteGroup')}
                      className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--status-err)] cursor-pointer"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <form onSubmit={e => void handleCreateAndAssign(e)} className="flex items-center gap-1.5 border-t border-[var(--border-subtle)] pt-2.5">
          <Input
            value={newName}
            onChange={e => setNewName(e.target.value)}
            placeholder={t('runs.newGroupPlaceholder')}
            className="h-7 min-w-0 flex-1 text-xs"
            disabled={busyKey === '__create__'}
          />
          <Button
            type="submit"
            size="sm"
            className="h-7 shrink-0 px-2.5 text-xs"
            disabled={!newName.trim() || targetRunIds.length === 0 || busyKey !== null}
          >
            {busyKey === '__create__' ? t('common.saving') : t('runs.createAndAssign')}
          </Button>
        </form>
      </PopoverContent>
    </Popover>
  );
}

export interface FieldChoice {
  value: string;
  label: string;
  category?: 'builtin' | 'group' | 'config' | 'summary';
}

export function SearchableFieldDropdown({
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
