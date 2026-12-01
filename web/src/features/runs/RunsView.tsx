import { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight, ChevronDown, ChevronRight, Info, List, Search, SlidersHorizontal, Table2, X,
} from 'lucide-react';
import type { Api, Metric, MetricQueryResult, Run, RunGroup, XAxis } from '../../lib/api';
import { formatCompactNumber, runColor, shortRunLabel } from '../../lib/colors';
import { cn } from '../../lib/cn';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../../components/ui/hover-card';
import { Slider } from '../../components/ui/slider';
import { NotebookChart, type NotebookSeries } from '../../components/notebook/NotebookChart';
import { RunStatusDot } from '../../components/notebook/StatusGlyph';
import { RunTable } from './RunTable';

interface RunsViewProps {
  api: Api;
  projectId: string;
  runs: Run[];
  groups: RunGroup[];
  catalog: Metric[];
  revision: number;
  theme: 'light' | 'dark';
  activeGroupId: string | null;
  onSelectGroup: (groupId: string | null) => void;
  onInspectRun: (runId: string) => void;
  onOpenResearch: (metricKey: string, runIds: string[], opts: { xAxis: XAxis; smooth: number; range: [number, number] | null }) => void;
}

const MAX_PANELS_PER_BATCH = 12;

function prettyMetricTitle(key: string): string {
  const parts = key.split('/');
  if (parts.length <= 1) return key;
  return parts.slice(1).join(' / ');
}

export function RunsView({
  api,
  projectId,
  runs,
  groups,
  catalog,
  revision,
  theme,
  activeGroupId,
  onSelectGroup,
  onInspectRun,
  onOpenResearch,
}: RunsViewProps) {
  const [sidebarMode, setSidebarMode] = useState<'list' | 'table'>('list');
  const [selectedRunIds, setSelectedRunIds] = useState<Set<string>>(() => new Set(runs.slice(0, 5).map(r => r.id)));
  const [hoverRunId, setHoverRunId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [smoothing, setSmoothing] = useState(0);
  const [xAxis, setXAxis] = useState<XAxis>('defined');
  const [logY, setLogY] = useState(false);
  const [rangeDraft, setRangeDraft] = useState<[string, string]>(['', '']);
  const [appliedRange, setAppliedRange] = useState<[number, number] | null>(null);
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(new Set());
  const [visibleLimit, setVisibleLimit] = useState(MAX_PANELS_PER_BATCH);
  const [queryData, setQueryData] = useState<Record<string, MetricQueryResult['series']>>({});
  const [loadingMetrics, setLoadingMetrics] = useState(false);
  const [queryError, setQueryError] = useState<string | null>(null);

  // Keep selected runs in sync when project/group changes
  useEffect(() => {
    if (activeGroupId) {
      const grp = groups.find(g => g.id === activeGroupId);
      if (grp) {
        setSelectedRunIds(new Set(grp.runs));
        return;
      }
    }
    setSelectedRunIds(prev => {
      const valid = new Set(runs.map(r => r.id));
      const kept = [...prev].filter(id => valid.has(id));
      if (kept.length > 0) return new Set(kept);
      return new Set(runs.slice(0, 5).map(r => r.id));
    });
  }, [activeGroupId, groups, runs]);

  const runColorMap = useMemo(() => {
    const map = new Map<string, string>();
    runs.forEach((r, idx) => map.set(r.id, runColor(r.id, idx)));
    return map;
  }, [runs]);

  const runLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    runs.forEach(r => map.set(r.id, shortRunLabel(r.name, r.id)));
    return map;
  }, [runs]);

  const selectedRunList = useMemo(
    () => runs.filter(r => selectedRunIds.has(r.id)).map(r => r.id),
    [runs, selectedRunIds],
  );

  const numericMetrics = useMemo(() => {
    const q = search.trim();
    const list = catalog.filter(m => m.numeric);
    if (!q) return list;
    try {
      const re = new RegExp(q, 'i');
      return list.filter(m => re.test(m.key) || re.test(m.section));
    } catch {
      const low = q.toLowerCase();
      return list.filter(m => m.key.toLowerCase().includes(low) || m.section.toLowerCase().includes(low));
    }
  }, [catalog, search]);

  const visibleMetrics = useMemo(
    () => numericMetrics.slice(0, visibleLimit),
    [numericMetrics, visibleLimit],
  );

  const sections = useMemo(() => {
    const map = new Map<string, Metric[]>();
    for (const metric of visibleMetrics) {
      const sec = metric.section || 'Metrics';
      const arr = map.get(sec) ?? [];
      arr.push(metric);
      map.set(sec, arr);
    }
    return [...map.entries()];
  }, [visibleMetrics]);

  // Fetch metric curves for visible panels (batched, abort-safe)
  const visibleMetricKeysKey = useMemo(() => visibleMetrics.map(m => m.key).join('\0'), [visibleMetrics]);
  const selectedRunsKey = useMemo(() => selectedRunList.join('\0'), [selectedRunList]);

  useEffect(() => {
    if (selectedRunList.length === 0 || visibleMetrics.length === 0) {
      setQueryData({});
      return;
    }
    const ctrl = new AbortController();
    setLoadingMetrics(true);
    setQueryError(null);

    api
      .query(
        projectId,
        {
          run_ids: selectedRunList,
          metric_keys: visibleMetrics.map(m => m.key),
          x_axis: xAxis,
          max_points: 500,
          smooth: smoothing,
          range: appliedRange,
        },
        ctrl.signal,
      )
      .then(result => {
        const grouped: Record<string, MetricQueryResult['series']> = {};
        for (const s of result.series) {
          const arr = grouped[s.metric_key] ?? [];
          arr.push(s);
          grouped[s.metric_key] = arr;
        }
        setQueryData(grouped);
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setQueryError(err instanceof Error ? err.message : '加载曲线失败');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoadingMetrics(false);
      });

    return () => ctrl.abort();
  }, [api, projectId, selectedRunsKey, visibleMetricKeysKey, xAxis, smoothing, appliedRange, revision]);

  function toggleRun(id: string) {
    onSelectGroup(null);
    setSelectedRunIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function applyRange() {
    const a = rangeDraft[0].trim() === '' ? null : Number(rangeDraft[0]);
    const b = rangeDraft[1].trim() === '' ? null : Number(rangeDraft[1]);
    if (a !== null && b !== null && Number.isFinite(a) && Number.isFinite(b)) {
      setAppliedRange([Math.min(a, b), Math.max(a, b)]);
    } else if (a === null && b === null) {
      setAppliedRange(null);
    }
  }

  function toggleSection(sec: string) {
    setCollapsedSections(prev => {
      const next = new Set(prev);
      if (next.has(sec)) next.delete(sec);
      else next.add(sec);
      return next;
    });
  }

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Quiet Left Sidebar: 1-line Run List OR Sortable TanStack Table */}
      <aside
        className={cn(
          'flex shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] transition-all duration-150',
          sidebarMode === 'table' ? 'w-[430px]' : 'w-[236px]',
        )}
      >
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3.5">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-[var(--ink-muted)]">Runs</span>
            <span className="font-mono-num text-xs text-[var(--ink-muted)]">{runs.length}</span>
          </div>
          <div className="flex items-center gap-0.5">
            {activeGroupId && (
              <Button variant="ghost" size="sm" onClick={() => onSelectGroup(null)} className="h-6 px-1.5 text-xs">
                清除组 <X className="h-3 w-3" />
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => setSidebarMode(m => (m === 'list' ? 'table' : 'list'))}
              title={sidebarMode === 'list' ? '展开参数与指标对比表格' : '切回精简列表'}
              aria-label="切换列表与表格视图"
            >
              {sidebarMode === 'list' ? <Table2 className="h-3.5 w-3.5" strokeWidth={1.6} /> : <List className="h-3.5 w-3.5" strokeWidth={1.6} />}
            </Button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto py-2">
          {runs.length === 0 ? (
            <div className="px-4 py-8 text-xs text-[var(--ink-muted)]">该项目暂无实验记录</div>
          ) : sidebarMode === 'table' ? (
            <RunTable
              runs={runs}
              selectedIds={selectedRunIds}
              onToggleRun={toggleRun}
              onInspectRun={onInspectRun}
              onHoverRun={setHoverRunId}
            />
          ) : (
            <div className="space-y-0.5 px-2">
              {runs.map(run => {
                const checked = selectedRunIds.has(run.id);
                const color = runColorMap.get(run.id) ?? '#2563eb';
                return (
                  <div
                    key={run.id}
                    onMouseEnter={() => setHoverRunId(run.id)}
                    onMouseLeave={() => setHoverRunId(null)}
                    className="group flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    <button
                      type="button"
                      onClick={() => toggleRun(run.id)}
                      className="flex min-w-0 flex-1 items-center gap-2.5 text-left cursor-pointer"
                    >
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full transition-opacity"
                        style={{ background: color, opacity: checked ? 1 : 0.2 }}
                      />
                      <span
                        className={cn(
                          'truncate text-[13.5px]',
                          checked ? 'text-[var(--ink-primary)]' : 'text-[var(--ink-muted)]',
                        )}
                        title={run.name || run.id}
                      >
                        {shortRunLabel(run.name, run.id)}
                      </span>
                    </button>
                    <div className="flex shrink-0 items-center gap-1">
                      <RunStatusDot status={run.status} />
                      <button
                        type="button"
                        onClick={() => onInspectRun(run.id)}
                        className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] opacity-0 transition-opacity hover:bg-[var(--bg-active)] hover:text-[var(--ink-primary)] group-hover:opacity-100 cursor-pointer"
                        title="查看 Run 详情（配置、版本、Summary）"
                        aria-label={`查看 ${run.name || run.id} 详情`}
                      >
                        <Info className="h-3.5 w-3.5" strokeWidth={1.6} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Quiet Run Groups */}
          {groups.length > 0 && (
            <div className="mt-5 border-t border-[var(--border-subtle)] px-3.5 pt-4">
              <div className="mb-1.5 text-xs font-medium text-[var(--ink-muted)]">分组</div>
              <div className="-mx-1.5 space-y-0.5">
                {groups.map(group => (
                  <button
                    key={group.id}
                    type="button"
                    onClick={() => onSelectGroup(activeGroupId === group.id ? null : group.id)}
                    className={cn(
                      'flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors cursor-pointer',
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
            </div>
          )}
        </div>
      </aside>

      {/* Main Chart Canvas */}
      <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Minimal Quiet Toolbar */}
        <div className="flex h-11 shrink-0 items-center justify-between gap-4 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-6">
          <div className="flex max-w-sm flex-1 items-center gap-2 text-[var(--ink-muted)]">
            <Search className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
            <input
              type="text"
              value={search}
              onChange={e => {
                setSearch(e.target.value);
                setVisibleLimit(MAX_PANELS_PER_BATCH);
              }}
              placeholder="筛选指标（支持正则，如 reward|eval）…"
              className="w-full bg-transparent text-[13.5px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
            />
            {search && (
              <button type="button" onClick={() => setSearch('')} className="hover:text-[var(--ink-primary)] cursor-pointer">
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {appliedRange && (
              <button
                type="button"
                onClick={() => {
                  setAppliedRange(null);
                  setRangeDraft(['', '']);
                }}
                className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono-num text-xs cursor-pointer"
                style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
              >
                区间 {appliedRange[0]}..{appliedRange[1]} <X className="h-3 w-3" />
              </button>
            )}

            <Popover>
              <PopoverTrigger asChild>
                <Button variant="ghost" size="sm">
                  <SlidersHorizontal className="h-3.5 w-3.5" strokeWidth={1.6} />
                  <span>视图选项</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-72 space-y-4 text-xs">
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[var(--ink-secondary)]">EMA 平滑</span>
                    <span className="font-mono-num text-[var(--ink-primary)]">{smoothing.toFixed(2)}</span>
                  </div>
                  <Slider
                    min={0}
                    max={0.95}
                    step={0.05}
                    value={[smoothing]}
                    onValueChange={([v]) => setSmoothing(v ?? 0)}
                  />
                </div>

                <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
                  <div className="text-[var(--ink-secondary)]">横轴</div>
                  <div className="grid grid-cols-2 gap-1">
                    {(['defined', 'step', 'record', 'timestamp'] as XAxis[]).map(axis => (
                      <button
                        key={axis}
                        type="button"
                        onClick={() => setXAxis(axis)}
                        className={cn(
                          'rounded-md px-2 py-1 font-mono-num text-xs transition-colors cursor-pointer',
                          xAxis === axis
                            ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]'
                            : 'text-[var(--ink-muted)] hover:bg-[var(--bg-hover)]',
                        )}
                      >
                        {axis}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex items-center justify-between border-t border-[var(--border-subtle)] pt-3">
                  <span className="text-[var(--ink-secondary)]">对数纵轴 (Log Y)</span>
                  <input
                    type="checkbox"
                    checked={logY}
                    onChange={e => setLogY(e.target.checked)}
                    className="h-3.5 w-3.5 cursor-pointer accent-[var(--accent)]"
                  />
                </div>

                <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
                  <div className="text-[var(--ink-secondary)]">横轴区间筛选</div>
                  <div className="flex items-center gap-1.5">
                    <Input
                      value={rangeDraft[0]}
                      onChange={e => setRangeDraft([e.target.value, rangeDraft[1]])}
                      placeholder="起"
                      className="h-7 font-mono-num text-xs"
                    />
                    <span className="text-[var(--ink-muted)]">–</span>
                    <Input
                      value={rangeDraft[1]}
                      onChange={e => setRangeDraft([rangeDraft[0], e.target.value])}
                      placeholder="止"
                      className="h-7 font-mono-num text-xs"
                    />
                    <Button size="sm" variant="secondary" onClick={applyRange}>应用</Button>
                  </div>
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </div>

        {/* Chart Grid */}
        <div className="flex-1 overflow-y-auto px-6 py-6">
          {queryError && (
            <div className="mb-4 rounded-xl px-4 py-2.5 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
              {queryError}
            </div>
          )}

          {selectedRunList.length === 0 ? (
            <div className="py-16 text-center text-sm text-[var(--ink-muted)]">
              请在左侧勾选至少一个 Run 查看指标曲线
            </div>
          ) : sections.length === 0 ? (
            <div className="py-16 text-center text-sm text-[var(--ink-muted)]">
              {catalog.length === 0 ? '该项目尚未记录数值指标' : '没有匹配的指标面板'}
            </div>
          ) : (
            <div className="space-y-8">
              {sections.map(([sectionName, metrics]) => {
                const collapsed = collapsedSections.has(sectionName);
                return (
                  <div key={sectionName}>
                    <button
                      type="button"
                      onClick={() => toggleSection(sectionName)}
                      className="mb-3.5 flex items-center gap-1.5 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-primary)] cursor-pointer"
                    >
                      {collapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                      <span>{sectionName}</span>
                      <span className="font-mono-num opacity-70">{metrics.length}</span>
                    </button>

                    {!collapsed && (
                      <div
                        className={cn(
                          'grid grid-cols-1 gap-5',
                          sidebarMode === 'table' ? 'lg:grid-cols-2' : 'md:grid-cols-2 xl:grid-cols-3',
                        )}
                      >
                        {metrics.map(metric => {
                          const rawSeries = queryData[metric.key] ?? [];
                          const chartSeries: NotebookSeries[] = rawSeries.map(s => ({
                            runId: s.run_id,
                            label: runLabelMap.get(s.run_id) ?? s.run_id,
                            color: runColorMap.get(s.run_id) ?? '#2563eb',
                            points: s.points,
                            dimmed: hoverRunId !== null && hoverRunId !== s.run_id,
                          }));
                          return (
                            <div
                              key={metric.key}
                              className="group relative flex flex-col rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 transition-colors hover:border-[var(--border-default)]"
                              style={{ boxShadow: 'var(--shadow-card)' }}
                            >
                              {/* Pure L1 Card Header: Full Title at rest; floating L2 pill on hover so title never jitters */}
                              <div className="mb-1.5 flex min-h-[24px] items-center justify-between gap-2">
                                <span
                                  className="truncate text-[13.5px] font-medium text-[var(--ink-primary)]"
                                  title={metric.key}
                                >
                                  {prettyMetricTitle(metric.key)}
                                </span>
                              </div>

                              <div className="pointer-events-none absolute right-3 top-3 z-10 flex items-center gap-0.5 rounded-lg bg-[var(--bg-surface)]/95 px-1 py-0.5 opacity-0 shadow-xs backdrop-blur-xs transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100">
                                  <HoverCard openDelay={150}>
                                    <HoverCardTrigger asChild>
                                      <button
                                        type="button"
                                        className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                                        aria-label="指标信息"
                                      >
                                        <Info className="h-3.5 w-3.5" strokeWidth={1.6} />
                                      </button>
                                    </HoverCardTrigger>
                                    <HoverCardContent>
                                      <div className="space-y-2">
                                        <div className="break-all font-mono-num text-xs font-medium text-[var(--ink-primary)]">
                                          {metric.key}
                                        </div>
                                        {rawSeries.length > 0 ? (
                                          <div className="space-y-1 border-t border-[var(--border-subtle)] pt-2 font-mono-num">
                                            {rawSeries.map(s => (
                                              <div key={s.run_id} className="flex items-center justify-between gap-2 text-xs">
                                                <span className="truncate text-[var(--ink-secondary)]">
                                                  {runLabelMap.get(s.run_id) ?? s.run_id}
                                                </span>
                                                <span className="shrink-0">
                                                  mean {formatCompactNumber(s.statistics.mean, 4)} · {s.original_count} pts
                                                </span>
                                              </div>
                                            ))}
                                          </div>
                                        ) : (
                                          <div className="text-xs text-[var(--ink-muted)]">无数据点</div>
                                        )}
                                      </div>
                                    </HoverCardContent>
                                  </HoverCard>

                                  <button
                                    type="button"
                                    onClick={() =>
                                      onOpenResearch(metric.key, selectedRunList, {
                                        xAxis,
                                        smooth: smoothing,
                                        range: appliedRange,
                                      })
                                    }
                                    className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors hover:bg-[var(--accent-soft)] cursor-pointer"
                                    style={{ color: 'var(--accent)' }}
                                  >
                                    <span>研究</span>
                                    <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.7} />
                                  </button>
                                </div>

                              {loadingMetrics && chartSeries.length === 0 ? (
                                <div className="h-[168px] animate-pulse rounded-lg bg-[var(--bg-subtle)]" />
                              ) : (
                                <NotebookChart
                                  series={chartSeries}
                                  height={168}
                                  theme={theme}
                                  logY={logY}
                                  connectGroup={`runs-${projectId}`}
                                />
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}

              {numericMetrics.length > visibleLimit && (
                <div className="flex justify-center pt-2">
                  <Button variant="outline" size="sm" onClick={() => setVisibleLimit(v => v + MAX_PANELS_PER_BATCH)}>
                    显示更多面板（剩余 {numericMetrics.length - visibleLimit} 个）
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
