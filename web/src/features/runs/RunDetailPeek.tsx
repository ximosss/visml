import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowLeft, Copy, Download, Eye, GitBranch,
  RefreshCw, Search, Terminal,
} from 'lucide-react';
import type {
  Api, MediaRef, Metric, MetricQueryResult, RunArtifactsResult, RunConsoleResult, RunDetail,
  RunResourceRecord, RunSystemLogsResult, XAxis,
} from '../../lib/api';
import { formatCompactNumber } from '../../lib/colors';
import { formatBytes, hasNonFinitePoints, planMetricBatches } from '../../lib/panelBank';
import { isMediaRef, isMediaRefList } from '../../lib/tables';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { Select } from '../../components/ui/select';
import {
  ResizableTableHead,
  Table,
  TableBody,
  TableCell,
  TableColGroup,
  TableHeader,
  TableRow,
  TableSpacerCell,
  TableSpacerHead,
  useResizableColumns,
  type ColumnSpec,
} from '../../components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { DiffView } from '../../components/notebook/DiffView';
import { MediaAsset } from '../../components/notebook/MediaAsset';
import { NotebookChart } from '../../components/notebook/NotebookChart';
import { SystemMetricsGrid } from '../../components/notebook/PanelCharts';
import { OpenInTabButton } from '../../components/notebook/OpenInTabButton';

function formatRunStatus(status: string, zh: boolean): string {
  const s = status.toLowerCase();
  if (s === 'running' || s === 'active') return zh ? '运行中' : 'Running';
  if (s === 'finished' || s === 'completed') return zh ? '已完成' : 'Finished';
  if (s === 'failed' || s === 'crashed') return zh ? '失败' : 'Failed';
  if (s === 'interrupted' || s === 'killed') return zh ? '已中断' : 'Interrupted';
  return status;
}

interface SharedRunBodyProps {
  api: Api;
  projectId: string;
  runId: string;
  color: string;
  catalog?: Metric[];
  revision?: number | string;
  theme?: 'light' | 'dark';
  fullPage?: boolean;
  onOpenEpisodes?: (runId: string) => void;
}

function resourceType(res: RunResourceRecord): string {
  const raw = res.type ?? res.kind;
  return typeof raw === 'string' ? raw : 'resource';
}

function resourceSize(res: RunResourceRecord): number | null {
  if (typeof res.size === 'number') return res.size;
  if (typeof res.size_bytes === 'number') return res.size_bytes;
  return null;
}

function RunDetailBody({
  api,
  projectId,
  runId,
  color,
  catalog = [],
  revision = 0,
  theme = 'light',
  fullPage = false,
}: SharedRunBodyProps) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const zhRef = useRef(zh);
  zhRef.current = zh;

  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [tab, setTab] = useState(fullPage ? 'charts' : 'summary');
  const [kvSearch, setKvSearch] = useState('');

  // Single-run Charts tab state
  const [chartSearch, setChartSearch] = useState('');
  const [chartAxis, setChartAxis] = useState<XAxis>('defined');
  const [chartSmooth, setChartSmooth] = useState(0);
  const [chartLogY, setChartLogY] = useState(false);
  const [chartLimit, setChartLimit] = useState(8);
  const [seriesByMetric, setSeriesByMetric] = useState<Record<string, MetricQueryResult['series'][number]>>({});
  const [axisDefByMetric, setAxisDefByMetric] = useState<Record<string, string | null>>({});
  const [chartsLoading, setChartsLoading] = useState(false);

  // Console / System / Artifacts / Resources
  const [consoleStream, setConsoleStream] = useState<'stderr' | 'stdout'>('stderr');
  const [consoleData, setConsoleData] = useState<RunConsoleResult | null>(null);
  const [consoleFilter, setConsoleFilter] = useState('');
  const [consoleLoading, setConsoleLoading] = useState(false);
  const [copiedLog, setCopiedLog] = useState(false);

  const [systemAfter, setSystemAfter] = useState(0);
  const [sysLogs, setSysLogs] = useState<RunSystemLogsResult | null>(null);
  const [artifacts, setArtifacts] = useState<RunArtifactsResult | null>(null);
  const [resources, setResources] = useState<RunResourceRecord[] | null>(null);
  const [nativeMedia, setNativeMedia] = useState<Array<{ key: string; step: number | null; media: MediaRef }> | null>(null);
  const [previewUrls, setPreviewUrls] = useState<Record<string, string>>({});
  const mediaUrls = useRef(new Map<string, string>());
  const mediaAbort = useRef<AbortController | null>(null);
  const [subError, setSubError] = useState<string | null>(null);
  const producerColSpecs = useMemo<ColumnSpec[]>(
    () => [
      { id: 'label', defaultWidth: 190, minWidth: 100, maxWidth: 600 },
      { id: 'role', defaultWidth: 150, minWidth: 90, maxWidth: 360 },
      { id: 'pid', defaultWidth: 96, minWidth: 68, maxWidth: 220 },
      { id: 'status', defaultWidth: 110, minWidth: 76, maxWidth: 260 },
      { id: 'errors', defaultWidth: 100, minWidth: 72, maxWidth: 240 },
    ],
    [],
  );
  const producerResize = useResizableColumns(producerColSpecs, 'run:producers');

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    api
      .run(projectId, runId, ctrl.signal)
      .then(data => setDetail(data))
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : (zhRef.current ? '读取实验详情失败' : 'Failed to load run details'));
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [api, projectId, runId, revision]);

  // Metrics belonging to this run
  const runMetrics = useMemo(() => {
    const q = chartSearch.trim().toLowerCase();
    return catalog.filter(
      m => m.numeric && m.runs.includes(runId) && (!q || m.key.toLowerCase().includes(q)),
    );
  }, [catalog, runId, chartSearch]);

  const shownMetrics = useMemo(() => runMetrics.slice(0, chartLimit), [runMetrics, chartLimit]);
  const shownKey = shownMetrics.map(m => m.key).join('\0');

  useEffect(() => {
    if (tab !== 'charts' || shownMetrics.length === 0) return;
    const ctrl = new AbortController();
    setChartsLoading(true);
    const batches = planMetricBatches(1, shownMetrics.map(m => m.key), 500, 12);
    Promise.all(
      batches.map(b =>
        api.query(
          projectId,
          { run_ids: [runId], metric_keys: b.metricKeys, x_axis: chartAxis, max_points: b.maxPoints, smooth: chartSmooth },
          ctrl.signal,
        ),
      ),
    )
      .then(results => {
        if (ctrl.signal.aborted) return;
        const map: Record<string, MetricQueryResult['series'][number]> = {};
        const axisMap: Record<string, string | null> = {};
        for (const res of results) {
          for (const s of res.series) map[s.metric_key] = s;
          const runAxes = res.axis_definitions?.[runId];
          if (runAxes) {
            for (const [mk, ax] of Object.entries(runAxes)) axisMap[mk] = ax;
          }
        }
        setSeriesByMetric(map);
        setAxisDefByMetric(axisMap);
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setSubError(err instanceof Error ? err.message : (zhRef.current ? '读取实验曲线失败' : 'Failed to load run charts'));
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setChartsLoading(false);
      });
    return () => ctrl.abort();
  }, [tab, api, projectId, runId, shownKey, chartAxis, chartSmooth, revision, shownMetrics]);

  // Lazy-load secondary tabs on demand & live refresh
  useEffect(() => {
    const ctrl = new AbortController();
    setSubError(null);
    if (tab === 'console') {
      setConsoleLoading(true);
      api
        .runConsole(projectId, runId, consoleStream, 0, 131072, ctrl.signal)
        .then(res => { if (!ctrl.signal.aborted) setConsoleData(res); })
        .catch(err => {
          if (err instanceof Error && err.name === 'AbortError') return;
          setSubError(err instanceof Error ? err.message : (zhRef.current ? '读取控制台日志失败' : 'Failed to load console logs'));
        })
        .finally(() => {
          if (!ctrl.signal.aborted) setConsoleLoading(false);
        });
    } else if (tab === 'system') {
      setSysLogs(null);
      api
        .runSystemLogs(projectId, runId, systemAfter, 500, ctrl.signal)
        .then(res => { if (!ctrl.signal.aborted) setSysLogs(res); })
        .catch(err => {
          if (err instanceof Error && err.name === 'AbortError') return;
          setSubError(err instanceof Error ? err.message : (zhRef.current ? '读取系统指标失败' : 'Failed to load system metrics'));
        });
    } else if (tab === 'artifacts' && !artifacts) {
      api
        .runArtifacts(projectId, runId, ctrl.signal)
        .then(res => { if (!ctrl.signal.aborted) setArtifacts(res); })
        .catch(err => {
          if (err instanceof Error && err.name === 'AbortError') return;
          setSubError(err instanceof Error ? err.message : (zhRef.current ? '读取产物失败' : 'Failed to load artifacts'));
        });
    } else if (tab === 'resources' && (!resources || !nativeMedia)) {
      if (!resources) {
        api
          .runResources(projectId, runId, ctrl.signal)
          .then(res => { if (!ctrl.signal.aborted) setResources(res); })
          .catch(err => {
            if (err instanceof Error && err.name === 'AbortError') return;
            setSubError(err instanceof Error ? err.message : (zhRef.current ? '读取资源记录失败' : 'Failed to load resources'));
          });
      }
      if (!nativeMedia) {
        api
          .queryTables(projectId, { run_ids: [runId], limit: 60 }, ctrl.signal)
          .then(res => {
            if (ctrl.signal.aborted) return;
            const found: Array<{ key: string; step: number | null; media: MediaRef }> = [];
            for (const item of res.items) {
              for (const [col, val] of Object.entries(item.cells ?? {})) {
                if (isMediaRef(val)) {
                  found.push({ key: col === 'media' ? item.key : `${item.key}.${col}`, step: item.step, media: val });
                } else if (isMediaRefList(val)) {
                  for (const m of val) {
                    found.push({ key: col === 'media' ? item.key : `${item.key}.${col}`, step: item.step, media: m });
                  }
                }
              }
            }
            setNativeMedia(found);
          })
          .catch(() => {
            if (!ctrl.signal.aborted) setNativeMedia([]);
          });
      }
    }
    return () => ctrl.abort();
  }, [api, projectId, runId, tab, consoleStream, revision, artifacts, resources, nativeMedia, systemAfter]);

  useEffect(() => {
    const controller = new AbortController();
    const urls = mediaUrls.current;
    mediaAbort.current = controller;
    return () => {
      controller.abort();
      for (const url of urls.values()) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, [projectId, runId]);

  async function handleDownloadResource(res: RunResourceRecord) {
    try {
      const blob = await api.fetchRunResource(projectId, runId, res.id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = res.name || `${res.id}.bin`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setSubError(err instanceof Error ? err.message : (zhRef.current ? '下载资源失败' : 'Failed to download resource'));
    }
  }

  async function handlePreviewResource(res: RunResourceRecord) {
    try {
      const signal = mediaAbort.current?.signal;
      const blob = await api.fetchRunResource(projectId, runId, res.id, signal);
      if (signal?.aborted) return;
      const url = URL.createObjectURL(blob);
      const previous = mediaUrls.current.get(res.id);
      if (previous) URL.revokeObjectURL(previous);
      mediaUrls.current.set(res.id, url);
      setPreviewUrls(prev => ({ ...prev, [res.id]: url }));
    } catch (err) {
      setSubError(err instanceof Error ? err.message : (zhRef.current ? '预览媒体失败' : 'Failed to preview media'));
    }
  }

  async function handleLoadMoreConsole() {
    if (!consoleData) return;
    setConsoleLoading(true);
    try {
      const more = await api.runConsole(projectId, runId, consoleStream, consoleData.next_offset, 131072);
      setConsoleData({
        available: more.available,
        next_offset: more.next_offset,
        text: consoleData.text + more.text,
      });
    } catch (err) {
      setSubError(err instanceof Error ? err.message : (zhRef.current ? '加载更多日志失败' : 'Failed to load more logs'));
    } finally {
      setConsoleLoading(false);
    }
  }

  const filteredConsoleText = useMemo(() => {
    if (!consoleData?.text) return '';
    const q = consoleFilter.trim().toLowerCase();
    if (!q) return consoleData.text;
    return consoleData.text
      .split('\n')
      .filter(line => line.toLowerCase().includes(q))
      .join('\n');
  }, [consoleData, consoleFilter]);

  if (loading && !detail) {
    return (
      <div className="space-y-3">
        <div className="h-16 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
        <div className="h-32 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
      </div>
    );
  }
  if (error) {
    return <p className="text-sm" style={{ color: 'var(--status-err)' }}>{error}</p>;
  }
  if (!detail) return null;

  const provenance = detail.provenance ?? {};
  const commit = typeof provenance.commit === 'string'
    ? provenance.commit
    : typeof provenance.git_commit === 'string'
    ? provenance.git_commit
    : null;
  const dirty = provenance.dirty === true || provenance.git_dirty === true;
  const diffText = typeof provenance.diff === 'string' ? provenance.diff : '';
  const repoPath = typeof provenance.repo === 'string' ? provenance.repo : null;
  const command = typeof provenance.command === 'string'
    ? provenance.command
    : typeof detail.config._Command === 'string'
    ? detail.config._Command
    : null;

  const resolveChartXLabel = (metricKey: string): string => {
    if (chartAxis === 'defined') {
      const defAxis = axisDefByMetric[metricKey];
      if (defAxis) return defAxis === '_step' ? (zh ? '步数' : 'Step') : defAxis;
      return zh ? '步数' : 'Step';
    }
    if (chartAxis === 'timestamp') return zh ? '时间' : 'Time';
    if (chartAxis === 'record') return zh ? '序号' : 'Index';
    return zh ? '步数' : 'Step';
  };

  const visibleSummaryCount = Object.keys(detail.summary).filter(k => !k.startsWith('_')).length;
  const visibleConfigCount = Object.keys(detail.config).filter(k => !k.startsWith('_')).length;
  const totalMediaCount = (resources?.length ?? 0) + (nativeMedia?.length ?? 0);

  return (
    <div className="space-y-5">
      {/* Provenance summary */}
      <div className="grid grid-cols-1 gap-3 rounded-xl bg-[var(--bg-subtle)] p-4 text-xs sm:grid-cols-2">
        <div className="flex items-start gap-2">
          <GitBranch className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" strokeWidth={1.6} />
          <div className="min-w-0">
            <div className="text-[var(--ink-muted)]">
              {zh ? '代码版本' : 'Code Version'}
            </div>
            <div className="mt-0.5 truncate font-mono-num font-medium" title={commit ?? undefined}>
              {commit
                ? `${commit.slice(0, 12)}${dirty ? (zh ? '（有未提交改动）' : ' (uncommitted changes)') : ''}`
                : (zh ? '无版本信息' : 'No version info')}
            </div>
            {repoPath && <div className="mt-0.5 truncate font-mono-num text-[11px] text-[var(--ink-muted)]">{repoPath}</div>}
          </div>
        </div>
        <div className="flex items-start gap-2">
          <Terminal className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" strokeWidth={1.6} />
          <div className="min-w-0">
            <div className="text-[var(--ink-muted)]">{zh ? '启动命令' : 'Command'}</div>
            <div className="mt-0.5 break-all font-mono-num">{command || (zh ? '未记录' : 'Not recorded')}</div>
          </div>
        </div>
      </div>

      {/* Multi-process Writers Table */}
      {detail.shared && detail.shared.producers.length > 0 && (
        <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-[var(--ink-secondary)]">
              {zh ? `写入进程 (${detail.shared.producers.length})` : `Writers (${detail.shared.producers.length})`}
            </span>
            {detail.shared.active_count > 0 && (
              <Badge variant="ok">
                {zh ? `运行中 ${detail.shared.active_count}` : `${detail.shared.active_count} active`}
              </Badge>
            )}
          </div>
          <div className="overflow-x-auto">
            <Table className="table-fixed" style={producerResize.tableStyle}>
              <TableColGroup columns={producerColSpecs} widths={producerResize.widths} />
              <TableHeader>
                <TableRow>
                  <ResizableTableHead colId="label" resize={producerResize}>{zh ? '名称' : 'Name'}</ResizableTableHead>
                  <ResizableTableHead colId="role" resize={producerResize}>{zh ? '角色' : 'Role'}</ResizableTableHead>
                  <ResizableTableHead colId="pid" resize={producerResize}>PID</ResizableTableHead>
                  <ResizableTableHead colId="status" resize={producerResize}>{zh ? '状态' : 'Status'}</ResizableTableHead>
                  <ResizableTableHead colId="errors" resize={producerResize}>{zh ? '写入错误' : 'Errors'}</ResizableTableHead>
                  <TableSpacerHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {detail.shared.producers.map(p => (
                  <TableRow key={p.id}>
                    <TableCell className="truncate font-mono-num font-medium" title={p.label}>{p.label}</TableCell>
                    <TableCell className="space-x-1">
                      {p.is_primary ? <Badge variant="accent">{zh ? '主进程' : 'Primary'}</Badge> : null}
                      {p.is_finisher ? <Badge variant="neutral">{zh ? '收尾进程' : 'Finisher'}</Badge> : null}
                    </TableCell>
                    <TableCell className="font-mono-num text-xs">{p.pid}</TableCell>
                    <TableCell><Badge variant={p.status === 'running' ? 'ok' : 'neutral'}>{formatRunStatus(p.status, zh)}</Badge></TableCell>
                    <TableCell className="font-mono-num text-xs">{p.write_failures}</TableCell>
                    <TableSpacerCell />
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className="flex-wrap">
          <TabsTrigger value="charts">{zh ? `曲线 (${runMetrics.length})` : `Charts (${runMetrics.length})`}</TabsTrigger>
          <TabsTrigger value="summary">{zh ? `摘要 (${visibleSummaryCount})` : `Summary (${visibleSummaryCount})`}</TabsTrigger>
          <TabsTrigger value="config">{zh ? `配置 (${visibleConfigCount})` : `Config (${visibleConfigCount})`}</TabsTrigger>
          <TabsTrigger value="system">{zh ? '系统指标' : 'System'}</TabsTrigger>
          <TabsTrigger value="console">{zh ? '日志' : 'Console'}</TabsTrigger>
          <TabsTrigger value="diff">{zh ? '代码差异' : 'Diff'}</TabsTrigger>
          <TabsTrigger value="artifacts">{zh ? '产物' : 'Artifacts'}</TabsTrigger>
          <TabsTrigger value="resources">{zh ? `媒体与来源 (${detail.origins.length})` : `Media & Code (${detail.origins.length})`}</TabsTrigger>
        </TabsList>

        {subError && (
          <div className="mt-3 rounded-xl px-3.5 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
            {subError}
          </div>
        )}

        {/* TAB: SINGLE-RUN CHARTS */}
        <TabsContent value="charts" className="mt-3 space-y-3">
          <div className="flex flex-wrap items-center gap-2 rounded-xl bg-[var(--bg-subtle)] p-2.5 text-xs">
            <div className="flex flex-1 items-center gap-1.5 min-w-[160px]">
              <Search className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
              <Input
                value={chartSearch}
                onChange={e => setChartSearch(e.target.value)}
                placeholder={zh ? '筛选本实验指标…' : 'Filter metrics…'}
                className="h-7 text-xs"
              />
            </div>
            <Select
              size="sm"
              mono
              value={chartAxis}
              onValueChange={v => setChartAxis(v as XAxis)}
              options={[
                { value: 'defined', label: zh ? '默认' : 'Default' },
                { value: 'step', label: zh ? '步数' : 'Step' },
                { value: 'record', label: zh ? '序号' : 'Index' },
                { value: 'timestamp', label: zh ? '时间' : 'Time' },
              ]}
            />
            <label className="flex items-center gap-1.5 text-[var(--ink-secondary)]">
              <span>{zh ? '平滑' : 'Smoothing'}</span>
              <input
                type="range"
                min={0}
                max={0.95}
                step={0.05}
                value={chartSmooth}
                onChange={e => setChartSmooth(Number(e.target.value))}
                className="w-20 accent-[var(--accent)]"
              />
              <span className="font-mono-num w-8">{chartSmooth.toFixed(2)}</span>
            </label>
            <label className="flex items-center gap-1 cursor-pointer text-[var(--ink-secondary)]">
              <input type="checkbox" checked={chartLogY} onChange={e => setChartLogY(e.target.checked)} className="accent-[var(--accent)]" />
              <span>{zh ? '对数纵轴' : 'Log Y'}</span>
            </label>
          </div>

          {shownMetrics.length === 0 ? (
            <p className="py-6 text-center text-xs text-[var(--ink-muted)]">
              {zh ? '暂无匹配的数值指标。' : 'No matching numeric metrics.'}
            </p>
          ) : (
            <>
              <div className={fullPage ? 'grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3' : 'grid grid-cols-1 gap-4 sm:grid-cols-2'}>
                {shownMetrics.map(m => {
                  const s = seriesByMetric[m.key];
                  const hasNaN = s ? hasNonFinitePoints([s.points]) : false;
                  return (
                    <div key={m.key} className="group relative rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
                      <div className="mb-1 flex items-center justify-between gap-2">
                        <span className="truncate font-mono-num text-xs font-medium" title={m.key}>{m.key}</span>
                        <div className="flex items-center gap-1.5">
                          {hasNaN && (
                            <span
                              className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] font-semibold"
                              style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}
                              title={zh ? '存在 NaN 或 Inf 数值' : 'Contains NaN or Inf values'}
                            >
                              <AlertTriangle className="h-3 w-3" />NaN
                            </span>
                          )}
                          <span className="font-mono-num text-[11px] text-[var(--ink-muted)]">
                            {s ? (zh ? `${s.original_count} 点` : `${s.original_count} pts`) : chartsLoading ? '…' : '0'}
                          </span>
                        </div>
                      </div>
                      <NotebookChart
                        series={s ? [{ runId, label: detail.name || runId, color, points: s.points }] : []}
                        height={165}
                        theme={theme}
                        logY={chartLogY}
                        enableZoom
                        xLabel={resolveChartXLabel(m.key)}
                      />
                    </div>
                  );
                })}
              </div>
              {runMetrics.length > shownMetrics.length && (
                <div className="flex justify-center">
                  <Button size="sm" variant="outline" onClick={() => setChartLimit(n => n + 12)}>
                    {zh
                      ? `加载更多指标（剩余 ${runMetrics.length - shownMetrics.length} 个）`
                      : `Load more metrics (${runMetrics.length - shownMetrics.length} remaining)`}
                  </Button>
                </div>
              )}
            </>
          )}
        </TabsContent>

        {/* TAB: SUMMARY */}
        <TabsContent value="summary" className="mt-3 space-y-2.5">
          <Input
            value={kvSearch}
            onChange={e => setKvSearch(e.target.value)}
            placeholder={zh ? '搜索摘要键名…' : 'Search summary keys…'}
            className="h-7 max-w-xs text-xs"
          />
          <KeyValueGrid
            data={detail.summary}
            filter={kvSearch}
            emptyText={zh ? '暂无记录的摘要字段' : 'No summary fields recorded'}
          />
        </TabsContent>

        {/* TAB: CONFIG */}
        <TabsContent value="config" className="mt-3 space-y-2.5">
          <Input
            value={kvSearch}
            onChange={e => setKvSearch(e.target.value)}
            placeholder={zh ? '搜索配置键名…' : 'Search config keys…'}
            className="h-7 max-w-xs text-xs"
          />
          <KeyValueGrid
            data={detail.config}
            filter={kvSearch}
            emptyText={zh ? '暂无配置项' : 'No config entries'}
          />
        </TabsContent>

        {/* TAB: SYSTEM METRICS CHARTS */}
        <TabsContent value="system" className="mt-3 space-y-4">
          {!sysLogs ? (
            subError ? null : <div className="h-24 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
          ) : sysLogs.items.length === 0 && systemAfter === 0 ? (
            <p className="py-4 text-xs text-[var(--ink-muted)]">
              {zh ? '暂无记录的系统指标（显卡、显存、处理器与内存等）。' : 'No system metrics recorded (GPU, VRAM, CPU, RAM, etc.).'}
            </p>
          ) : (
            <>
              <div className="flex items-center justify-between text-xs text-[var(--ink-muted)]">
                <span>
                  {zh
                    ? `本批 ${sysLogs.items.length} 条记录${sysLogs.next_cursor ? '，还有更多' : ''}`
                    : `${sysLogs.items.length} records in batch${sysLogs.next_cursor ? ', more available' : ''}`}
                </span>
                <div className="flex gap-2">
                  {systemAfter > 0 && (
                    <Button size="sm" variant="ghost" onClick={() => setSystemAfter(0)}>
                      {zh ? '返回首批' : 'First batch'}
                    </Button>
                  )}
                  {sysLogs.next_cursor !== null && (
                    <Button size="sm" variant="outline" onClick={() => setSystemAfter(sysLogs.next_cursor!)}>
                      {zh ? '下一批' : 'Next batch'}
                    </Button>
                  )}
                </div>
              </div>
              <SystemMetricsGrid items={sysLogs.items} theme={theme} />
            </>
          )}
        </TabsContent>

        {/* TAB: CONSOLE LOGS */}
        <TabsContent value="console" className="mt-3 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1">
              {(['stderr', 'stdout'] as const).map(s => (
                <Button
                  key={s}
                  size="sm"
                  variant={consoleStream === s ? 'secondary' : 'ghost'}
                  onClick={() => setConsoleStream(s)}
                >
                  {s}
                </Button>
              ))}
            </div>
            <Input
              value={consoleFilter}
              onChange={e => setConsoleFilter(e.target.value)}
              placeholder={zh ? '过滤日志行…' : 'Filter log lines…'}
              className="h-7 max-w-xs font-mono-num text-xs"
            />
            {consoleData?.available && (
              <div className="ml-auto flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    void navigator.clipboard?.writeText(filteredConsoleText);
                    setCopiedLog(true);
                    window.setTimeout(() => setCopiedLog(false), 1800);
                  }}
                >
                  <Copy className="h-3.5 w-3.5" />
                  <span>{copiedLog ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy')}</span>
                </Button>
                <Button size="sm" variant="outline" disabled={consoleLoading} onClick={() => void handleLoadMoreConsole()}>
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>
                    {zh
                      ? `继续读取 (${formatBytes(consoleData.next_offset)})`
                      : `Load more (${formatBytes(consoleData.next_offset)})`}
                  </span>
                </Button>
              </div>
            )}
          </div>
          {consoleLoading && !consoleData ? (
            <div className="h-32 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
          ) : !consoleData?.available ? (
            <p className="py-4 text-xs text-[var(--ink-muted)]">
              {zh ? (
                <>未捕获到 {consoleStream} 日志文件（使用 <code className="font-mono-num">vis run -- ...</code> 启动训练可自动捕获标准输出与错误输出）。</>
              ) : (
                <>No {consoleStream} log file captured (launch training with <code className="font-mono-num">vis run -- ...</code> to capture stdout/stderr automatically).</>
              )}
            </p>
          ) : (
            <pre className={fullPage ? 'max-h-[540px] overflow-auto whitespace-pre-wrap rounded-xl border border-[var(--border-subtle)] bg-[var(--code-bg)] p-4 font-mono-num text-xs leading-relaxed' : 'max-h-96 overflow-auto whitespace-pre-wrap rounded-xl border border-[var(--border-subtle)] bg-[var(--code-bg)] p-4 font-mono-num text-xs leading-relaxed'}>
              {filteredConsoleText || (zh ? '（空或无匹配行）' : '(empty or no matching lines)')}
            </pre>
          )}
        </TabsContent>

        {/* TAB: DIFF */}
        <TabsContent value="diff" className="mt-3 space-y-3">
          {diffText ? (
            <div className="overflow-hidden rounded-xl border border-[var(--border-subtle)]">
              <DiffView diff={diffText} />
            </div>
          ) : (
            <p className="py-4 text-xs text-[var(--ink-muted)]">
              {dirty
                ? (zh ? '检测到未提交改动，但未保存差异内容。' : 'Uncommitted changes detected, but no diff was saved.')
                : (zh ? '无未提交改动差异。' : 'No uncommitted diff.')}
            </p>
          )}
          {detail.attempts.length > 0 && (
            <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
              <div className="text-xs font-medium text-[var(--ink-muted)]">
                {zh ? `续训记录 (${detail.attempts.length})` : `Run Attempts (${detail.attempts.length})`}
              </div>
              <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] text-xs font-mono-num">
                {detail.attempts.map(att => (
                  <div key={att.id} className="flex items-center justify-between gap-3 px-3 py-2">
                    <span>{zh ? `第 ${att.id} 次执行` : `Attempt #${att.id}`}</span>
                    <span className="truncate text-[var(--ink-muted)]">
                      {typeof att.provenance.commit === 'string'
                        ? att.provenance.commit.slice(0, 12)
                        : (zh ? '无提交记录' : 'no commit')}
                      {att.provenance.dirty === true ? (zh ? '（有未提交改动）' : ' (uncommitted changes)') : ''}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </TabsContent>

        {/* TAB: ARTIFACTS */}
        <TabsContent value="artifacts" className="mt-3 space-y-4">
          {!artifacts ? (
            <div className="h-24 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
          ) : artifacts.output.length === 0 && artifacts.input.length === 0 ? (
            <p className="py-4 text-xs text-[var(--ink-muted)]">
              {zh ? '该实验尚未登记产出或使用的模型与数据集产物。' : 'No input or output artifacts registered for this run.'}
            </p>
          ) : (
            <>
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-[var(--ink-muted)]">
                  {zh ? `产出 (${artifacts.output.length})` : `Outputs (${artifacts.output.length})`}
                </div>
                {artifacts.output.length === 0 ? (
                  <p className="text-xs text-[var(--ink-muted)]">{zh ? '无' : 'None'}</p>
                ) : (
                  <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] text-xs font-mono-num">
                    {artifacts.output.map((a, idx) => (
                      <div key={`${a.name}-${a.version}-${idx}`} className="flex items-center justify-between gap-3 px-3.5 py-2">
                        <span className="truncate font-medium">{a.name}</span>
                        <span className="shrink-0 text-[var(--ink-muted)]">{a.type} · v{a.version}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-[var(--ink-muted)]">
                  {zh ? `输入 (${artifacts.input.length})` : `Inputs (${artifacts.input.length})`}
                </div>
                {artifacts.input.length === 0 ? (
                  <p className="text-xs text-[var(--ink-muted)]">{zh ? '无' : 'None'}</p>
                ) : (
                  <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] text-xs font-mono-num">
                    {artifacts.input.map((a, idx) => (
                      <div key={`${a.name}-${a.version}-${idx}`} className="flex items-center justify-between gap-3 px-3.5 py-2">
                        <span className="truncate font-medium">{a.name}</span>
                        <span className="shrink-0 text-[var(--ink-muted)]">{a.type} · v{a.version}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </TabsContent>

        {/* TAB: RESOURCES & MEDIA BROWSER + ORIGINS */}
        <TabsContent value="resources" className="mt-3 space-y-4">
          <div className="space-y-2">
            <div className="text-xs font-medium text-[var(--ink-muted)]">
              {zh ? `媒体与文件 (${totalMediaCount})` : `Media & Files (${totalMediaCount})`}
            </div>
            {!resources && !nativeMedia ? (
              <div className="h-16 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
            ) : totalMediaCount === 0 ? (
              <p className="text-xs text-[var(--ink-muted)]">
                {zh ? '暂无媒体或文件记录' : 'No media or files recorded'}
              </p>
            ) : (
              <div className="space-y-2">
                {nativeMedia && nativeMedia.length > 0 && (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {nativeMedia.map((entry, idx) => (
                      <div key={`${entry.key}-${entry.step ?? 'na'}-${idx}`} className="space-y-1.5 rounded-xl border border-[var(--border-subtle)] p-3 text-xs">
                        <div className="flex items-center justify-between gap-2 font-mono-num">
                          <span className="truncate font-medium text-[var(--ink-primary)]" title={entry.key}>{entry.key}</span>
                          {entry.step !== null && (
                            <span className="shrink-0 text-[11px] text-[var(--ink-muted)]">
                              {zh ? `第 ${entry.step} 步` : `step ${entry.step}`}
                            </span>
                          )}
                        </div>
                        <MediaAsset api={api} projectId={projectId} runId={runId} media={entry.media} compact />
                      </div>
                    ))}
                  </div>
                )}
                {resources && resources.length > 0 && (
              <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] text-xs font-mono-num">
                {resources.map(res => {
                  const rType = resourceType(res);
                  const rSize = resourceSize(res);
                  const previewUrl = previewUrls[res.id];
                  const isMedia = rType.startsWith('media.');
                  return (
                    <div key={res.id} className="space-y-2 px-3.5 py-2.5">
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="truncate font-medium">{res.name || res.id}</div>
                          <div className="text-[11px] text-[var(--ink-muted)]">
                            {rType.replace(/^media\./, '')}
                            {res.step !== null && res.step !== undefined
                              ? (zh ? ` · 第 ${res.step} 步` : ` · step ${res.step}`)
                              : ''}
                            {rSize !== null ? ` · ${formatBytes(rSize)}` : ''}
                          </div>
                        </div>
                        {res.status === 'available' && (
                          <div className="flex items-center gap-1">
                            {isMedia && !previewUrl && (
                              <Button size="sm" variant="outline" onClick={() => void handlePreviewResource(res)}>
                                <Eye className="h-3.5 w-3.5" />{zh ? '预览' : 'Preview'}
                              </Button>
                            )}
                            <Button size="sm" variant="ghost" onClick={() => void handleDownloadResource(res)}>
                              <Download className="h-3.5 w-3.5" />{zh ? '下载' : 'Download'}
                            </Button>
                          </div>
                        )}
                      </div>
                      {previewUrl && (
                        <div className="pt-1">
                          {rType === 'media.image' ? (
                            <img src={previewUrl} alt={res.id} className="max-h-56 rounded-lg border border-[var(--border-subtle)]" />
                          ) : rType === 'media.audio' ? (
                            <audio controls src={previewUrl} className="w-full" />
                          ) : rType === 'media.video' ? (
                            <video controls src={previewUrl} className="max-h-64 rounded-lg" />
                          ) : null}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
                )}
              </div>
            )}
          </div>

          <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
            <div className="text-xs font-medium text-[var(--ink-muted)]">
              {zh ? `指标记录位置 (${detail.origins.length})` : `Metric Sources (${detail.origins.length})`}
            </div>
            {detail.origins.length === 0 ? (
              <p className="text-xs text-[var(--ink-muted)]">
                {zh ? '未捕获到指标记录位置' : 'No metric source locations captured'}
              </p>
            ) : (
              <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] text-xs font-mono-num">
                {detail.origins.slice(0, 80).map(item => (
                  <div key={item.metric_key} className="flex items-center justify-between gap-3 px-3.5 py-2">
                    <span className="truncate text-[var(--ink-primary)]">{item.metric_key}</span>
                    <span className="shrink-0 text-[var(--ink-muted)]">
                      {item.file ? `${item.file}${item.line ? `:${item.line}` : ''}` : '—'}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}

interface RunDetailPeekProps {
  api: Api;
  projectId: string;
  runId: string | null;
  color: string;
  catalog?: Metric[];
  revision?: number | string;
  theme?: 'light' | 'dark';
  onClose: () => void;
  onOpenEpisodes?: (runId: string) => void;
}

export function RunDetailPeek({
  api,
  projectId,
  runId,
  color,
  catalog,
  revision,
  theme = 'light',
  onClose,
}: RunDetailPeekProps) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const [meta, setMeta] = useState<RunDetail | null>(null);

  useEffect(() => {
    if (!runId) {
      setMeta(null);
      return;
    }
    const ctrl = new AbortController();
    api.run(projectId, runId, ctrl.signal).then(setMeta).catch(() => { /* handled in body */ });
    return () => ctrl.abort();
  }, [api, projectId, runId, revision]);

  return (
    <Dialog open={runId !== null} onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: color }} />
              <DialogTitle className="truncate">{meta?.name || runId}</DialogTitle>
              {meta && (
                <Badge variant={meta.status === 'running' ? 'ok' : meta.status === 'failed' ? 'err' : 'neutral'}>
                  {formatRunStatus(meta.status, zh)}
                  {meta.exit_code !== null && meta.exit_code !== undefined
                    ? (zh ? `（退出码 ${meta.exit_code}）` : ` (exit ${meta.exit_code})`)
                    : ''}
                </Badge>
              )}
            </div>
            {runId && (
              <OpenInTabButton
                target={{ kind: 'run', runId }}
                title={meta?.name || runId}
                onOpened={onClose}
                className="shrink-0"
              />
            )}
          </div>
          <DialogDescription className="font-mono-num">
            {runId}
            {meta
              ? (zh
                ? ` · 第 ${meta.last_step ?? 0} 步 · ${meta.row_count.toLocaleString()} 条记录`
                : ` · step ${meta.last_step ?? 0} · ${meta.row_count.toLocaleString()} records`)
              : ''}
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-y-auto px-6 py-5">
          {runId && (
            <RunDetailBody
              api={api}
              projectId={projectId}
              runId={runId}
              color={color}
              catalog={catalog}
              revision={revision}
              theme={theme}
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Dedicated W&B-Style Single Run Full Workspace Page (#/p/:project/run/:runId) */
export function RunWorkspacePage({
  api,
  projectId,
  runId,
  color,
  catalog,
  revision,
  theme,
  onBackToRuns,
}: {
  api: Api;
  projectId: string;
  runId: string;
  color: string;
  catalog: Metric[];
  revision: number | string;
  theme: 'light' | 'dark';
  onBackToRuns: () => void;
  onOpenEpisodes?: (runId: string) => void;
}) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const [meta, setMeta] = useState<RunDetail | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    api.run(projectId, runId, ctrl.signal).then(setMeta).catch(() => {});
    return () => ctrl.abort();
  }, [api, projectId, runId, revision]);

  return (
    <div className="flex-1 overflow-y-auto px-8 py-6">
      <div className="mx-auto max-w-6xl space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-4">
          <div className="flex min-w-0 items-center gap-3">
            <Button size="sm" variant="ghost" onClick={onBackToRuns}>
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>{zh ? '返回实验列表' : 'Back to Runs'}</span>
            </Button>
            <span className="h-3 w-3 shrink-0 rounded-full" style={{ background: color }} />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="truncate text-lg font-semibold">{meta?.name || runId}</h1>
                {meta && (
                  <Badge variant={meta.status === 'running' ? 'ok' : meta.status === 'failed' ? 'err' : 'neutral'}>
                    {formatRunStatus(meta.status, zh)}
                  </Badge>
                )}
              </div>
              <div className="font-mono-num text-xs text-[var(--ink-muted)]">
                {runId}
                {meta
                  ? (zh
                    ? ` · 第 ${meta.last_step ?? 0} 步 · ${meta.row_count.toLocaleString()} 条记录`
                    : ` · step ${meta.last_step ?? 0} · ${meta.row_count.toLocaleString()} records`)
                  : ''}
              </div>
            </div>
          </div>
        </div>

        <RunDetailBody
          api={api}
          projectId={projectId}
          runId={runId}
          color={color}
          catalog={catalog}
          revision={revision}
          theme={theme}
          fullPage
        />
      </div>
    </div>
  );
}

function formatStructuredKvValue(value: unknown, zh: boolean): string {
  if (typeof value === 'number') return formatCompactNumber(value, 4);
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const typeTag = typeof obj._type === 'string' ? obj._type : '';
    if (typeTag === 'trackio.table') {
      const rows = typeof obj._row_count === 'number'
        ? obj._row_count
        : (Array.isArray(obj._value) ? obj._value.length : null);
      return rows !== null
        ? (zh ? `表格 (${rows} 行)` : `Table (${rows} rows)`)
        : (zh ? '表格' : 'Table');
    }
    if (typeTag === 'trackio.image' || (typeTag === 'vis.media' && obj.kind === 'image')) {
      return typeof obj.caption === 'string' && obj.caption ? `${zh ? '图片' : 'Image'}: ${obj.caption}` : (zh ? '图片' : 'Image');
    }
    if (typeTag === 'trackio.audio' || (typeTag === 'vis.media' && obj.kind === 'audio')) {
      return zh ? '音频' : 'Audio';
    }
    if (typeTag === 'trackio.video' || (typeTag === 'vis.media' && obj.kind === 'video')) {
      return zh ? '视频' : 'Video';
    }
    if (typeTag === 'trackio.trace') {
      return zh ? '轨迹 Trace' : 'Trace';
    }
  }
  return JSON.stringify(value);
}

function KeyValueGrid({
  data,
  filter = '',
  emptyText,
}: {
  data: Record<string, unknown>;
  filter?: string;
  emptyText: string;
}) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const [showAll, setShowAll] = useState(false);
  const q = filter.trim().toLowerCase();
  const entries = Object.entries(data).filter(
    ([k]) => !k.startsWith('_') && (!q || k.toLowerCase().includes(q)),
  );
  if (entries.length === 0) {
    return <p className="py-4 text-xs text-[var(--ink-muted)]">{emptyText}</p>;
  }
  const shown = showAll ? entries : entries.slice(0, 80);
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {shown.map(([key, value]) => (
          <div key={key} className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-xs">
            <span className="truncate text-[var(--ink-secondary)]" title={key}>{key}</span>
            <span
              className="max-w-[200px] shrink-0 truncate font-mono-num font-medium text-[var(--ink-primary)]"
              title={typeof value === 'string' ? value : typeof value === 'number' ? String(value) : JSON.stringify(value)}
            >
              {formatStructuredKvValue(value, zh)}
            </span>
          </div>
        ))}
      </div>
      {entries.length > shown.length && (
        <div className="flex justify-center">
          <Button size="sm" variant="outline" onClick={() => setShowAll(true)}>
            {zh
              ? `显示全部 ${entries.length} 项（当前展示 ${shown.length}）`
              : `Show all ${entries.length} items (showing ${shown.length})`}
          </Button>
        </div>
      )}
    </div>
  );
}
