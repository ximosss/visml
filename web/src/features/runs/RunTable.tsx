import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown, ArrowUp, ArrowUpDown, Columns3, Download, Filter, FolderPlus, Plus, X,
} from 'lucide-react';
import type { Api, Run, RunFilter, RunGroup } from '../../lib/api';
import { formatCompactNumber, runColor, shortRunLabel } from '../../lib/colors';
import { extractRunColumns, findDuplicateFieldKeys, resolveRunField, runsToCsv } from '../../lib/panelBank';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { Select } from '../../components/ui/select';
import {
  ResizableTableHead,
  Table,
  TableBody,
  TableCell,
  TableColGroup,
  TableHeader,
  TablePagination,
  TableRow,
  TableSpacerCell,
  TableSpacerHead,
  useResizableColumns,
  type ColumnSpec,
} from '../../components/ui/table';
import { RunStatusDot } from '../../components/notebook/StatusGlyph';

interface RunTableProps {
  api: Api;
  projectId: string;
  runs: Run[];
  revision: number | string;
  activeGroupId: string | null;
  groups?: RunGroup[];
  colorMap?: Map<string, string>;
  fullWidth?: boolean;
  selectedIds: Set<string>;
  onToggleRun: (id: string) => void;
  onSetSelectedIds?: (ids: Set<string>) => void;
  onInspectRun: (id: string) => void;
  onHoverRun: (id: string | null) => void;
  onCompareSelected?: (leftId: string, rightId: string) => void;
  onGroupsChanged?: () => void;
}

type SortDir = 'asc' | 'desc';
const PAGE_SIZE = 40;

export function RunTable({
  api,
  projectId,
  runs,
  revision,
  activeGroupId,
  groups = [],
  colorMap,
  fullWidth = false,
  selectedIds,
  onToggleRun,
  onSetSelectedIds,
  onInspectRun,
  onHoverRun,
  onGroupsChanged,
}: RunTableProps) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const zhRef = useRef(zh);
  zhRef.current = zh;

  const [sortCol, setSortCol] = useState<string>('name');
  const [sortDir, setSortDir] = useState<SortDir>('desc');
  const [selectedConfigs, setSelectedConfigs] = useState<string[] | null>(null);
  const [selectedSummaries, setSelectedSummaries] = useState<string[] | null>(null);
  const [diffOnlyConfig, setDiffOnlyConfig] = useState(true);
  const [colSearch, setColSearch] = useState('');
  const [groupByKey, setGroupByKey] = useState<string>('');

  // Multi-rule filter builder
  const [filters, setFilters] = useState<RunFilter[]>([]);
  const [filterField, setFilterField] = useState<string>('');
  const [filterOp, setFilterOp] = useState<RunFilter['op']>('contains');
  const [filterValue, setFilterValue] = useState<string>('');

  const [page, setPage] = useState({ key: '', index: 0 });
  const [result, setResult] = useState<{ key: string; queryKey: string; rows: Run[]; groups: Record<string, string[]> | null; total: number }>();
  const [queryError, setQueryError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);

  // Bulk add-to-group
  const [bulkGroupId, setBulkGroupId] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);

  const { configCols, summaryCols } = useMemo(() => extractRunColumns(runs), [runs]);
  const duplicateFieldKeys = useMemo(
    () => findDuplicateFieldKeys([...configCols, ...summaryCols]),
    [configCols, summaryCols],
  );
  const filterFieldOptions = useMemo(
    () => [
      { value: '', label: zh ? '选择字段…' : 'Select field…' },
      { value: 'name', label: zh ? '名称' : 'Name' },
      { value: 'status', label: zh ? '状态' : 'Status' },
      { value: 'source', label: zh ? '来源' : 'Source' },
      { value: 'row_count', label: zh ? '记录数' : 'Records' },
      { value: 'last_step', label: zh ? '步数' : 'Step' },
      ...configCols.slice(0, 80).map(c => ({ value: c.path, label: duplicateFieldKeys.has(c.key) ? c.path : c.key })),
      ...summaryCols.slice(0, 80).map(c => ({ value: c.path, label: duplicateFieldKeys.has(c.key) ? c.path : c.key })),
    ],
    [zh, configCols, summaryCols, duplicateFieldKeys],
  );
  const filterFieldLabelMap = useMemo(
    () => new Map(filterFieldOptions.filter(o => o.value).map(o => [o.value, o.label])),
    [filterFieldOptions],
  );
  const formatFilterField = (field: string) =>
    filterFieldLabelMap.get(field) ?? field.replace(/^(config|summary)\./, '');

  const activeConfigCols = useMemo(() => {
    if (selectedConfigs !== null) return selectedConfigs;
    const pool = diffOnlyConfig ? configCols.filter(c => c.differs) : configCols;
    const fallback = pool.length > 0 ? pool : configCols;
    return fallback.slice(0, fullWidth ? 5 : 2).map(c => c.key);
  }, [selectedConfigs, configCols, diffOnlyConfig, fullWidth]);

  const activeSummaryCols = useMemo(() => {
    if (selectedSummaries !== null) return selectedSummaries;
    return summaryCols.filter(c => c.numeric).slice(0, fullWidth ? 6 : 3).map(c => c.key);
  }, [selectedSummaries, summaryCols, fullWidth]);

  const query = useMemo(() => ({
    filters,
    sort_by: sortCol.startsWith('cfg:') ? `config.${sortCol.slice(4)}`
      : sortCol.startsWith('sum:') ? `summary.${sortCol.slice(4)}`
        : sortCol === 'step' ? 'last_step' : sortCol === 'rows' ? 'row_count' : sortCol,
    descending: sortDir === 'desc',
    group_id: activeGroupId,
    group_by: groupByKey ? `config.${groupByKey}` : null,
  }), [filters, sortCol, sortDir, activeGroupId, groupByKey]);
  const queryKey = JSON.stringify(query);
  const pageIndex = page.key === queryKey ? page.index : 0;
  const requestKey = JSON.stringify([queryKey, pageIndex]);
  const visible = result?.key === requestKey ? result : undefined;
  const sortedRuns = useMemo(() => visible?.rows ?? [], [visible]);
  const groupedMap = visible?.groups ?? null;
  const total = visible?.total ?? (result?.queryKey === queryKey ? result.total : 0);

  useEffect(() => {
    const ctrl = new AbortController();
    setQueryError(null);
    void api.queryRuns(projectId, { ...query, offset: pageIndex * PAGE_SIZE, limit: PAGE_SIZE }, ctrl.signal)
      .then(response => {
        if (ctrl.signal.aborted) return;
        const last = Math.max(0, Math.ceil(response.total / PAGE_SIZE) - 1);
        if (pageIndex > last) setPage({ key: queryKey, index: last });
        else setResult({ key: requestKey, queryKey, rows: response.items, groups: response.groups, total: response.total });
      })
      .catch(err => {
        if (!ctrl.signal.aborted) setQueryError(err instanceof Error ? err.message : (zhRef.current ? '查询实验失败' : 'Failed to query runs'));
      });
    return () => ctrl.abort();
  }, [api, projectId, query, queryKey, pageIndex, requestKey, retry, revision]);

  function addFilterRule() {
    if (!filterField || filters.length >= 30) return;
    if (filterOp === 'exists') {
      setFilters(prev => [...prev, { field: filterField, op: 'exists', value: filterValue.trim() !== 'false' }]);
      setFilterValue('');
      return;
    }
    const raw = filterValue.trim();
    if (!raw) return;
    const num = Number(raw);
    const val = ['gt', 'gte', 'lt', 'lte', 'eq', 'ne'].includes(filterOp) && Number.isFinite(num)
      ? num
      : (filterOp === 'eq' || filterOp === 'ne') && raw === 'true'
      ? true
      : (filterOp === 'eq' || filterOp === 'ne') && raw === 'false'
      ? false
      : raw;
    setFilters(prev => [...prev, { field: filterField, op: filterOp, value: val }]);
    setFilterValue('');
  }

  function toggleSort(col: string) {
    if (sortCol === col) {
      setSortDir(d => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortCol(col);
      setSortDir('desc');
    }
  }

  function renderSortIcon(col: string) {
    if (sortCol !== col) return <ArrowUpDown className="h-3 w-3 opacity-45" strokeWidth={1.6} />;
    return sortDir === 'asc'
      ? <ArrowUp className="h-3 w-3 text-[var(--accent)]" strokeWidth={1.8} />
      : <ArrowDown className="h-3 w-3 text-[var(--accent)]" strokeWidth={1.8} />;
  }

  function handleExportCsv() {
    const cols = [
      { path: 'name', label: 'name' },
      { path: 'id', label: 'id' },
      { path: 'status', label: 'status' },
      { path: 'source', label: 'source' },
      { path: 'last_step', label: 'last_step' },
      { path: 'row_count', label: 'row_count' },
      ...activeConfigCols.map(k => ({ path: `config.${k}`, label: `config.${k}` })),
      ...activeSummaryCols.map(k => ({ path: `summary.${k}`, label: `summary.${k}` })),
    ];
    const csv = runsToCsv(sortedRuns, cols);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${projectId}-runs.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleBulkAddGroup() {
    if (!bulkGroupId || selectedIds.size === 0) return;
    setBulkBusy(true);
    try {
      for (const rid of selectedIds) {
        await api.addGroupRun(projectId, bulkGroupId, rid);
      }
      setBulkGroupId('');
      onGroupsChanged?.();
    } catch (err) {
      setQueryError(err instanceof Error ? err.message : (zhRef.current ? '批量加入分组失败' : 'Failed to add runs to group'));
    } finally {
      setBulkBusy(false);
    }
  }

  const groupNameMap = useMemo(() => new Map(groups.map(g => [g.id, g.name])), [groups]);
  const runById = useMemo(() => new Map(sortedRuns.map(r => [r.id, r])), [sortedRuns]);
  const groupsToRender: Array<[string | null, Run[]]> = useMemo(() => {
    if (!groupedMap) return [[null, sortedRuns]];
    return Object.entries(groupedMap).map(([val, ids]) => [
      `${groupByKey} = ${val}`,
      ids.map(id => runById.get(id)).filter((r): r is Run => Boolean(r)),
    ] as [string, Run[]]).filter(([, rows]) => rows.length > 0);
  }, [groupedMap, groupByKey, sortedRuns, runById]);

  const allSelected = sortedRuns.length > 0 && sortedRuns.every(r => selectedIds.has(r.id));
  const extraCoreCols = fullWidth ? 4 : 2;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const duplicateConfigShorts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const key of activeConfigCols) {
      const short = key.split('.').pop() ?? key;
      counts.set(short, (counts.get(short) ?? 0) + 1);
    }
    return new Set([...counts.entries()].filter(([, n]) => n > 1).map(([k]) => k));
  }, [activeConfigCols]);

  const duplicateSummaryShorts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const key of activeSummaryCols) {
      const short = key.split('/').pop() ?? key;
      counts.set(short, (counts.get(short) ?? 0) + 1);
    }
    return new Set([...counts.entries()].filter(([, n]) => n > 1).map(([k]) => k));
  }, [activeSummaryCols]);

  const configHeaderLabel = (key: string) => {
    const short = key.split('.').pop() ?? key;
    return duplicateConfigShorts.has(short) ? key : short;
  };
  const summaryHeaderLabel = (key: string) => {
    const short = key.split('/').pop() ?? key;
    return duplicateSummaryShorts.has(short) ? key : short;
  };

  const runColSpecs = useMemo<ColumnSpec[]>(() => {
    const specs: ColumnSpec[] = [
      { id: 'name', defaultWidth: fullWidth ? 260 : 190, minWidth: 120, maxWidth: 960 },
      { id: 'step', defaultWidth: 88, minWidth: 64, maxWidth: 240 },
    ];
    if (fullWidth) {
      specs.push(
        { id: 'rows', defaultWidth: 112, minWidth: 76, maxWidth: 240 },
        { id: 'groups', defaultWidth: 150, minWidth: 84, maxWidth: 480 },
      );
    }
    for (const key of activeConfigCols) {
      const short = key.split('.').pop() ?? key;
      const label = duplicateConfigShorts.has(short) ? key : short;
      specs.push({
        id: `cfg:${key}`,
        defaultWidth: Math.min(220, Math.max(120, label.length * 7 + 36)),
        minWidth: 76,
        maxWidth: 640,
      });
    }
    for (const key of activeSummaryCols) {
      const short = key.split('/').pop() ?? key;
      const label = duplicateSummaryShorts.has(short) ? key : short;
      specs.push({
        id: `sum:${key}`,
        defaultWidth: Math.min(220, Math.max(124, label.length * 7 + 36)),
        minWidth: 76,
        maxWidth: 640,
      });
    }
    return specs;
  }, [fullWidth, activeConfigCols, activeSummaryCols, duplicateConfigShorts, duplicateSummaryShorts]);
  const runColResize = useResizableColumns(runColSpecs, fullWidth ? 'runs:full' : 'runs:compact');

  return (
    <div className={fullWidth ? 'flex h-full min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-hidden p-5' : 'space-y-2 px-2'}>
      {/* Table Controls: Column Picker, Multi-Filter, Group By, Export & Bulk Actions */}
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 px-1 text-xs">
        <Popover>
          <PopoverTrigger asChild>
            <Button size="sm" variant="outline" className="h-7 px-2 text-xs">
              <Columns3 className="h-3.5 w-3.5" />
              <span>
                {zh
                  ? `列 (${activeConfigCols.length + activeSummaryCols.length})`
                  : `Columns (${activeConfigCols.length + activeSummaryCols.length})`}
              </span>
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-80 space-y-3 text-xs">
            <div className="flex items-center gap-2">
              <Input
                value={colSearch}
                onChange={e => setColSearch(e.target.value)}
                placeholder={zh ? '搜索列名…' : 'Search columns…'}
                className="h-7 text-xs"
              />
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setSelectedConfigs(null);
                  setSelectedSummaries(null);
                  runColResize.resetAllWidths();
                }}
              >
                {zh ? '默认' : 'Default'}
              </Button>
            </div>
            <label className="flex items-center gap-2 cursor-pointer text-[var(--ink-secondary)]">
              <input
                type="checkbox"
                checked={diffOnlyConfig}
                onChange={e => setDiffOnlyConfig(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              <span>{zh ? '仅显示存在差异的配置列' : 'Only show differing config columns'}</span>
            </label>
            <div className="space-y-1 border-t border-[var(--border-subtle)] pt-2">
              <div className="font-medium text-[var(--ink-muted)]">
                {zh ? `配置列 (${configCols.length})` : `Config Columns (${configCols.length})`}
              </div>
              <div className="max-h-36 space-y-1 overflow-y-auto pr-1.5">
                {configCols
                  .filter(c => (!diffOnlyConfig || c.differs) && c.key.toLowerCase().includes(colSearch.toLowerCase()))
                  .map(col => {
                    const checked = activeConfigCols.includes(col.key);
                    return (
                      <label key={col.key} className="flex items-center justify-between gap-2 cursor-pointer">
                        <span className="flex min-w-0 items-center gap-2">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={e => {
                              const next = e.target.checked
                                ? [...activeConfigCols, col.key]
                                : activeConfigCols.filter(x => x !== col.key);
                              setSelectedConfigs(next);
                            }}
                          />
                          <span className="truncate font-mono-num">{col.key}</span>
                        </span>
                        {col.differs && <Badge variant="neutral">{zh ? '差异' : 'diff'}</Badge>}
                      </label>
                    );
                  })}
              </div>
            </div>
            <div className="space-y-1 border-t border-[var(--border-subtle)] pt-2">
              <div className="font-medium text-[var(--ink-muted)]">
                {zh ? `摘要指标列 (${summaryCols.length})` : `Summary Metrics (${summaryCols.length})`}
              </div>
              <div className="max-h-40 space-y-1 overflow-y-auto pr-1.5">
                {summaryCols
                  .filter(c => c.key.toLowerCase().includes(colSearch.toLowerCase()))
                  .slice(0, 150)
                  .map(col => {
                    const checked = activeSummaryCols.includes(col.key);
                    return (
                      <label key={col.key} className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={e => {
                            const next = e.target.checked
                              ? [...activeSummaryCols, col.key]
                              : activeSummaryCols.filter(x => x !== col.key);
                            setSelectedSummaries(next);
                          }}
                        />
                        <span className="truncate font-mono-num">{col.key}</span>
                      </label>
                    );
                  })}
              </div>
            </div>
          </PopoverContent>
        </Popover>

        <Popover>
          <PopoverTrigger asChild>
            <Button size="sm" variant={filters.length > 0 ? 'secondary' : 'outline'} className="h-7 px-2 text-xs">
              <Filter className="h-3.5 w-3.5" />
              <span>
                {zh
                  ? `筛选${filters.length > 0 ? ` (${filters.length})` : ''}`
                  : `Filter${filters.length > 0 ? ` (${filters.length})` : ''}`}
              </span>
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-80 space-y-2.5 text-xs">
            <Select
              mono
              value={filterField}
              onValueChange={setFilterField}
              placeholder={zh ? '选择字段…' : 'Select field…'}
              options={filterFieldOptions}
              className="w-full"
            />
            <div className="flex gap-1.5">
              <Select
                mono
                value={filterOp}
                onValueChange={v => setFilterOp(v as RunFilter['op'])}
                options={[
                  { value: 'contains', label: zh ? '包含' : 'contains' },
                  { value: 'eq', label: '=' },
                  { value: 'ne', label: '!=' },
                  { value: 'gt', label: '>' },
                  { value: 'gte', label: '>=' },
                  { value: 'lt', label: '<' },
                  { value: 'lte', label: '<=' },
                  { value: 'exists', label: zh ? '存在' : 'exists' },
                ]}
                className="w-[96px] shrink-0"
              />
              <Input
                value={filterValue}
                onChange={e => setFilterValue(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addFilterRule(); } }}
                placeholder={filterOp === 'exists' ? 'true / false' : (zh ? '值…' : 'Value…')}
                className="h-8 font-mono-num text-xs"
              />
              <Button size="sm" onClick={addFilterRule} disabled={!filterField}>
                <Plus className="h-3.5 w-3.5" />
              </Button>
            </div>
            {filters.length > 0 && (
              <div className="space-y-1 border-t border-[var(--border-subtle)] pt-2">
                <div className="max-h-40 space-y-1 overflow-y-auto pr-0.5">
                  {filters.map((f, idx) => (
                    <div key={`${f.field}-${idx}`} className="flex items-center justify-between gap-2 rounded bg-[var(--bg-subtle)] px-2 py-1 font-mono-num">
                      <span className="truncate">
                        {formatFilterField(f.field)} {({ eq: '=', ne: '!=', gt: '>', gte: '>=', lt: '<', lte: '<=', contains: zh ? '包含' : '~', exists: zh ? '存在' : 'exists' } as Record<string, string>)[f.op] ?? f.op} {String(f.value ?? '')}
                      </span>
                      <button type="button" onClick={() => setFilters(prev => prev.filter((_, i) => i !== idx))} className="shrink-0 cursor-pointer hover:text-[var(--status-err)]">
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                </div>
                <Button size="sm" variant="ghost" onClick={() => setFilters([])}>
                  {zh ? '清除全部条件' : 'Clear all filters'}
                </Button>
              </div>
            )}
          </PopoverContent>
        </Popover>

        <Select
          size="sm"
          value={groupByKey}
          onValueChange={setGroupByKey}
          title={zh ? '按配置项分组' : 'Group by config field'}
          options={[
            { value: '', label: zh ? '不分组' : 'No grouping' },
            ...configCols.slice(0, 60).map(c => ({
              value: c.key,
              label: zh ? `按 ${c.key} 分组` : `Group by ${c.key}`,
            })),
          ]}
          className="max-w-[170px] text-[var(--ink-secondary)]"
        />

        <Button
          size="icon-sm"
          variant="ghost"
          onClick={handleExportCsv}
          disabled={sortedRuns.length === 0}
          title={zh ? '导出当前页为 CSV' : 'Export current page to CSV'}
          aria-label={zh ? '导出 CSV' : 'Export CSV'}
        >
          <Download className="h-3.5 w-3.5" />
        </Button>

        {fullWidth && groups.length > 0 && selectedIds.size > 0 && (
          <div className="ml-auto flex min-w-0 flex-wrap items-center gap-1.5">
            <Select
              size="sm"
              align="end"
              value={bulkGroupId}
              onValueChange={setBulkGroupId}
              options={[
                {
                  value: '',
                  label: zh ? `将已选 ${selectedIds.size} 个加入分组…` : `Add ${selectedIds.size} selected to group…`,
                },
                ...groups.map(g => ({ value: g.id, label: g.name })),
              ]}
              className="max-w-[210px]"
            />
            <Button size="sm" variant="outline" disabled={!bulkGroupId || bulkBusy} onClick={() => void handleBulkAddGroup()}>
              <FolderPlus className="h-3.5 w-3.5" />{zh ? '加入' : 'Add'}
            </Button>
          </div>
        )}
      </div>

      {/* Active Filter Chips */}
      {filters.length > 0 && (
        <div className="flex max-h-24 shrink-0 flex-wrap items-center gap-1.5 overflow-y-auto px-1">
          {filters.map((f, idx) => (
            <span
              key={`${f.field}-${idx}`}
              className="inline-flex max-w-full items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 font-mono-num text-[11px] text-[var(--accent)]"
            >
              <span className="max-w-[260px] truncate">
                {formatFilterField(f.field)} {({ eq: '=', ne: '!=', gt: '>', gte: '>=', lt: '<', lte: '<=', contains: zh ? '包含' : '~', exists: zh ? '存在' : 'exists' } as Record<string, string>)[f.op] ?? f.op} {String(f.value ?? '')}
              </span>
              <button type="button" onClick={() => setFilters(prev => prev.filter((_, i) => i !== idx))} className="shrink-0 cursor-pointer">
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}

      {queryError && (
        <div className="rounded-lg px-2.5 py-1.5 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
          <span role="alert">{queryError}</span>
          <Button size="sm" variant="ghost" onClick={() => setRetry(value => value + 1)}>
            {zh ? '重试' : 'Retry'}
          </Button>
        </div>
      )}

      <div className={fullWidth ? 'min-h-0 min-w-0 flex-1 overflow-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]' : 'overflow-x-auto'}>
        {!visible && !queryError && (
          <p className="p-3 text-xs text-[var(--ink-muted)]" role="status">
            {zh ? '正在加载实验…' : 'Loading runs…'}
          </p>
        )}
        {visible && !total && (
          <p className="p-3 text-xs text-[var(--ink-muted)]">
            {zh ? '没有符合条件的实验' : 'No matching runs'}
          </p>
        )}
        <Table className="table-fixed" style={runColResize.tableStyle}>
          <TableColGroup columns={runColSpecs} widths={runColResize.widths} />
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <ResizableTableHead colId="name" resize={runColResize} className="whitespace-nowrap">
                <div className="flex min-w-0 items-center gap-2">
                  {onSetSelectedIds && (
                    <input
                      type="checkbox"
                      checked={allSelected}
                      aria-label={zh ? '全选或取消全选当前列表实验' : 'Select or deselect all runs in current list'}
                      onChange={e =>
                        onSetSelectedIds(
                          e.target.checked
                            ? new Set([...selectedIds, ...sortedRuns.map(r => r.id)])
                            : new Set([...selectedIds].filter(id => !sortedRuns.some(r => r.id === id))),
                        )
                      }
                      className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--accent)]"
                    />
                  )}
                  <button type="button" onClick={() => toggleSort('name')} className="inline-flex min-w-0 items-center gap-1 truncate hover:text-[var(--ink-primary)] cursor-pointer">
                    <span className="truncate">{zh ? '实验' : 'Run'}</span>
                    {renderSortIcon('name')}
                  </button>
                </div>
              </ResizableTableHead>
              <ResizableTableHead colId="step" resize={runColResize} className="whitespace-nowrap">
                <button type="button" onClick={() => toggleSort('step')} className="inline-flex max-w-full items-center gap-1 truncate hover:text-[var(--ink-primary)] cursor-pointer">
                  <span className="truncate">{zh ? '步数' : 'Step'}</span>
                  {renderSortIcon('step')}
                </button>
              </ResizableTableHead>
              {fullWidth && (
                <>
                  <ResizableTableHead colId="rows" resize={runColResize} className="whitespace-nowrap">
                    <button type="button" onClick={() => toggleSort('rows')} className="inline-flex max-w-full items-center gap-1 truncate hover:text-[var(--ink-primary)] cursor-pointer">
                      <span className="truncate">{zh ? '记录数' : 'Records'}</span>
                      {renderSortIcon('rows')}
                    </button>
                  </ResizableTableHead>
                  <ResizableTableHead colId="groups" resize={runColResize} className="whitespace-nowrap">
                    {zh ? '分组' : 'Groups'}
                  </ResizableTableHead>
                </>
              )}
              {activeConfigCols.map(key => (
                <ResizableTableHead key={`cfg:${key}`} colId={`cfg:${key}`} resize={runColResize} className="whitespace-nowrap" title={`config.${key}`}>
                  <button type="button" onClick={() => toggleSort(`cfg:${key}`)} className="inline-flex max-w-full items-center gap-1 truncate hover:text-[var(--ink-primary)] cursor-pointer">
                    <span className="truncate">{configHeaderLabel(key)}</span>
                    {renderSortIcon(`cfg:${key}`)}
                  </button>
                </ResizableTableHead>
              ))}
              {activeSummaryCols.map(key => (
                <ResizableTableHead key={`sum:${key}`} colId={`sum:${key}`} resize={runColResize} className="whitespace-nowrap" title={`summary.${key}`}>
                  <button type="button" onClick={() => toggleSort(`sum:${key}`)} className="inline-flex max-w-full items-center gap-1 truncate hover:text-[var(--ink-primary)] cursor-pointer">
                    <span className="truncate">{summaryHeaderLabel(key)}</span>
                    {renderSortIcon(`sum:${key}`)}
                  </button>
                </ResizableTableHead>
              ))}
              <TableSpacerHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {groupsToRender.map(([groupLabel, groupRuns]) => (
              <GroupRows
                key={groupLabel ?? '__all__'}
                groupLabel={groupLabel}
                colSpan={extraCoreCols + activeConfigCols.length + activeSummaryCols.length + 1}
                runs={groupRuns}
                colorMap={colorMap}
                groupNameMap={groupNameMap}
                fullWidth={fullWidth}
                selectedIds={selectedIds}
                configCols={activeConfigCols}
                summaryCols={activeSummaryCols}
                onToggleRun={onToggleRun}
                onInspectRun={onInspectRun}
                onHoverRun={onHoverRun}
              />
            ))}
          </TableBody>
        </Table>
      </div>
      {total > 0 && (
        <TablePagination
          variant="inline"
          currentPage={pageIndex + 1}
          pageCount={pageCount}
          total={total}
          summaryText={
            zh
              ? `${pageIndex * PAGE_SIZE + 1}–${Math.min((pageIndex + 1) * PAGE_SIZE, total)} / 共 ${total} 个实验`
              : `${pageIndex * PAGE_SIZE + 1}–${Math.min((pageIndex + 1) * PAGE_SIZE, total)} of ${total} runs`
          }
          onPageChange={p => setPage({ key: queryKey, index: p - 1 })}
        />
      )}
    </div>
  );
}

function GroupRows({
  groupLabel,
  colSpan,
  runs,
  colorMap,
  groupNameMap,
  fullWidth,
  selectedIds,
  configCols,
  summaryCols,
  onToggleRun,
  onInspectRun,
  onHoverRun,
}: {
  groupLabel: string | null;
  colSpan: number;
  runs: Run[];
  colorMap?: Map<string, string>;
  groupNameMap: Map<string, string>;
  fullWidth: boolean;
  selectedIds: Set<string>;
  configCols: string[];
  summaryCols: string[];
  onToggleRun: (id: string) => void;
  onInspectRun: (id: string) => void;
  onHoverRun: (id: string | null) => void;
}) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  return (
    <>
      {groupLabel && (
        <TableRow className="bg-[var(--bg-subtle)]/70">
          <TableCell colSpan={colSpan} className="py-1.5 font-mono-num text-[11px] font-medium text-[var(--ink-secondary)]">
            {groupLabel} ({runs.length})
          </TableCell>
        </TableRow>
      )}
      {runs.map((run, idx) => {
        const checked = selectedIds.has(run.id);
        const color = colorMap?.get(run.id) ?? runColor(run.id, idx);
        return (
          <TableRow
            key={run.id}
            onMouseEnter={() => onHoverRun(run.id)}
            onMouseLeave={() => onHoverRun(null)}
          >
            <TableCell className="whitespace-nowrap">
              <div className="flex min-w-0 items-center gap-2 overflow-hidden">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => onToggleRun(run.id)}
                  aria-label={zh ? `选择 ${run.name || run.id}` : `Select ${run.name || run.id}`}
                  className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--accent)]"
                />
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ background: color, opacity: checked ? 1 : 0.25 }}
                />
                <button
                  type="button"
                  onClick={() => onInspectRun(run.id)}
                  className="min-w-0 flex-1 truncate text-left font-medium cursor-pointer"
                  style={{ color: checked ? 'var(--ink-primary)' : 'var(--ink-muted)' }}
                  title={`${run.name || run.id} (${run.id})`}
                >
                  {shortRunLabel(run.name, run.id)}
                </button>
                <RunStatusDot status={run.status} />
              </div>
            </TableCell>
            <TableCell className="truncate whitespace-nowrap font-mono-num text-xs text-[var(--ink-secondary)]">
              {run.last_step ?? '—'}
            </TableCell>
            {fullWidth && (
              <>
                <TableCell className="truncate whitespace-nowrap font-mono-num text-xs text-[var(--ink-secondary)]">
                  {run.row_count.toLocaleString()}
                </TableCell>
                <TableCell className="whitespace-nowrap text-xs">
                  <div className="flex min-w-0 items-center gap-1 overflow-hidden">
                    {run.groups.length === 0 ? (
                      <span className="text-[var(--ink-muted)]">—</span>
                    ) : (
                      run.groups.slice(0, 2).map(g => (
                        <Badge key={g} variant="accent">{groupNameMap.get(g) ?? g}</Badge>
                      ))
                    )}
                  </div>
                </TableCell>
              </>
            )}
            {configCols.map(key => {
              const v = resolveRunField(run, `config.${key}`);
              return (
                <TableCell key={`cfg:${key}`} className="truncate whitespace-nowrap font-mono-num text-xs text-[var(--ink-secondary)]" title={v !== undefined ? String(v) : undefined}>
                  {typeof v === 'number' ? formatCompactNumber(v, 3) : typeof v === 'string' || typeof v === 'boolean' ? String(v) : '—'}
                </TableCell>
              );
            })}
            {summaryCols.map(key => {
              const v = resolveRunField(run, `summary.${key}`);
              return (
                <TableCell key={`sum:${key}`} className="truncate whitespace-nowrap font-mono-num text-xs font-medium text-[var(--ink-primary)]" title={typeof v === 'number' ? String(v) : undefined}>
                  {typeof v === 'number' ? formatCompactNumber(v, 4) : '—'}
                </TableCell>
              );
            })}
            <TableSpacerCell />
          </TableRow>
        );
      })}
    </>
  );
}
