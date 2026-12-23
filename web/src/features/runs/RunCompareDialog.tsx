import { useEffect, useMemo, useRef, useState } from 'react';
import { GitCompare, X } from 'lucide-react';
import type { Api, Metric, Run, RunCompareResult } from '../../lib/api';
import { formatCompactNumber, shortRunLabel } from '../../lib/colors';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { DialogDescription, DialogHeader, DialogOrPage, DialogTitle } from '../../components/ui/dialog';
import { OpenInTabButton } from '../../components/notebook/OpenInTabButton';
import { Input } from '../../components/ui/input';
import { Select } from '../../components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs';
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
import { DiffView } from '../../components/notebook/DiffView';
import { DeltaLineChart } from '../../components/notebook/PanelCharts';

interface RunCompareDialogProps {
  api: Api;
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  runs: Run[];
  catalog: Metric[];
  initialLeftId?: string;
  initialRightId?: string;
  theme?: 'light' | 'dark';
  /** Render as a full tab page instead of a modal dialog. */
  asPage?: boolean;
}

export function RunCompareDialog({
  api,
  projectId,
  open,
  onOpenChange,
  runs,
  catalog,
  initialLeftId,
  initialRightId,
  theme = 'light',
  asPage = false,
}: RunCompareDialogProps) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const zhRef = useRef(zh);
  zhRef.current = zh;

  const defStatusLabel = (status: string) => {
    if (status === 'same') return zh ? '一致' : 'Matching';
    if (status === 'different') return zh ? '不一致' : 'Different';
    if (status === 'unknown') return zh ? '未知' : 'Unknown';
    return status;
  };

  const codeStatusLabel = (status: string) => {
    if (status === 'available') return zh ? '可用' : 'Available';
    if (status === 'disabled') return zh ? '未启用' : 'Not requested';
    if (status === 'unavailable') return zh ? '不可用' : 'Unavailable';
    return status;
  };

  const [leftId, setLeftId] = useState(initialLeftId ?? runs[0]?.id ?? '');
  const [rightId, setRightId] = useState(initialRightId ?? runs[1]?.id ?? runs[0]?.id ?? '');
  // Backend /runs/compare requires explicit step_metric for x_axis='defined'; default to 'step' to match contracts.RunCompare.
  const [xAxis, setXAxis] = useState<'step' | 'defined' | 'timestamp'>('step');
  const [includeCode, setIncludeCode] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (initialLeftId) setLeftId(initialLeftId);
    if (initialRightId) setRightId(initialRightId);
  }, [open, initialLeftId, initialRightId]);
  const [selectedMetrics, setSelectedMetrics] = useState<string[]>([]);
  const [metricQuery, setMetricQuery] = useState('');
  const [result, setResult] = useState<RunCompareResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const numericMetrics = useMemo(() => catalog.filter(m => m.numeric), [catalog]);
  const configDiffSpecs = useMemo<ColumnSpec[]>(
    () => [
      { id: 'key', defaultWidth: 210, minWidth: 110, maxWidth: 800 },
      { id: 'left', defaultWidth: 230, minWidth: 110, maxWidth: 800 },
      { id: 'right', defaultWidth: 230, minWidth: 110, maxWidth: 800 },
    ],
    [],
  );
  const configDiffResize = useResizableColumns(configDiffSpecs, 'compare:config-diff');

  const metricDiffSpecs = useMemo<ColumnSpec[]>(
    () => [
      { id: 'metric', defaultWidth: 190, minWidth: 110, maxWidth: 800 },
      { id: 'def', defaultWidth: 96, minWidth: 76, maxWidth: 260 },
      { id: 'left', defaultWidth: 108, minWidth: 76, maxWidth: 320 },
      { id: 'right', defaultWidth: 108, minWidth: 76, maxWidth: 320 },
      { id: 'delta', defaultWidth: 148, minWidth: 96, maxWidth: 360 },
      { id: 'common', defaultWidth: 116, minWidth: 80, maxWidth: 260 },
    ],
    [],
  );
  const metricDiffResize = useResizableColumns(metricDiffSpecs, 'compare:metric-diff');

  const seededMetrics = useRef(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (seededMetrics.current || !numericMetrics.length) return;
    seededMetrics.current = true;
    const preferred = numericMetrics.filter(metric => /eval|reward|loss|acc|avg/i.test(metric.key));
    setSelectedMetrics((preferred.length ? preferred : numericMetrics).slice(0, 6).map(metric => metric.key));
  }, [numericMetrics]);

  const metricCandidates = useMemo(() => {
    const q = metricQuery.trim().toLowerCase();
    return numericMetrics
      .filter(m => !selectedMetrics.includes(m.key) && (!q || m.key.toLowerCase().includes(q)))
      .slice(0, 20);
  }, [numericMetrics, selectedMetrics, metricQuery]);

  useEffect(() => {
    setResult(null);
    setError(null);
    if (!open || !leftId || !rightId || leftId === rightId || !selectedMetrics.length) {
      setLoading(false);
      return;
    }
    const ctrl = new AbortController();
    setLoading(true);
    api.compareRuns(projectId, {
      left_run_id: leftId, right_run_id: rightId,
      metric_keys: selectedMetrics, x_axis: xAxis, max_points: 1000, include_code: includeCode,
    }, ctrl.signal).then(value => {
      if (!ctrl.signal.aborted) setResult(value);
    }).catch(err => {
      if (!ctrl.signal.aborted) setError(err instanceof Error ? err.message : (zhRef.current ? '实验对比失败' : 'Failed to compare runs'));
    }).finally(() => {
      if (!ctrl.signal.aborted) setLoading(false);
    });
    return () => ctrl.abort();
  }, [api, projectId, open, leftId, rightId, selectedMetrics, xAxis, includeCode, reload]);

  return (
    <DialogOrPage asPage={asPage} open={open} onOpenChange={onOpenChange} className="max-w-5xl">
      <DialogHeader>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <DialogTitle className="flex items-center gap-2">
              <GitCompare className="h-4 w-4 text-[var(--accent)]" />
              <span>
                {zh ? '对比实验' : 'Compare Runs'}
              </span>
            </DialogTitle>
            <DialogDescription>
              {zh
                ? '差值按右侧减去左侧计算。'
                : 'Deltas are computed as right minus left on matching x values.'}
            </DialogDescription>
          </div>
          {leftId && rightId && (
            <OpenInTabButton
              target={{ kind: 'compare-runs', left: leftId, right: rightId }}
              title={`${shortRunLabel(runs.find(r => r.id === leftId)?.name ?? leftId, leftId)} ↔ ${shortRunLabel(runs.find(r => r.id === rightId)?.name ?? rightId, rightId)}`}
              onOpened={() => onOpenChange(false)}
              className="shrink-0"
            />
          )}
        </div>
      </DialogHeader>

      <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5 text-xs">
        <div className="space-y-3 rounded-xl bg-[var(--bg-subtle)] p-3.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-1.5">
              <span className="text-[var(--ink-muted)]">{zh ? '左侧：' : 'Left:'}</span>
              <Select
                size="sm"
                mono
                value={leftId}
                onValueChange={setLeftId}
                options={runs.map(r => ({ value: r.id, label: shortRunLabel(r.name, r.id) }))}
                className="max-w-[200px]"
              />
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-[var(--ink-muted)]">{zh ? '右侧：' : 'Right:'}</span>
              <Select
                size="sm"
                mono
                value={rightId}
                onValueChange={setRightId}
                options={runs.map(r => ({ value: r.id, label: shortRunLabel(r.name, r.id) }))}
                className="max-w-[200px]"
              />
            </div>
            <Select
              size="sm"
              mono
              value={xAxis}
              onValueChange={v => setXAxis(v as 'step' | 'defined' | 'timestamp')}
              options={[
                { value: 'step', label: zh ? '步数' : 'Step' },
                { value: 'defined', label: zh ? '默认' : 'Default' },
                { value: 'timestamp', label: zh ? '时间' : 'Time' },
              ]}
            />
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={includeCode} onChange={e => setIncludeCode(e.target.checked)} />
              <span>{zh ? '包含代码差异' : 'Include code diff'}</span>
            </label>
            <Button size="sm" variant="outline" disabled={loading || !leftId || !rightId || leftId === rightId || !selectedMetrics.length} onClick={() => setReload(value => value + 1)} className="ml-auto">
              {loading ? (zh ? '计算中…' : 'Comparing…') : (zh ? '重新对比' : 'Compare again')}
            </Button>
          </div>

          {/* Searchable Metric Picker (up to 30 metrics) */}
          <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2.5">
            <div className="flex max-h-28 flex-wrap items-center gap-1.5 overflow-y-auto pr-0.5">
              <span className="text-[11px] text-[var(--ink-muted)]">
                {zh ? `对比指标 (${selectedMetrics.length}/30)：` : `Metrics (${selectedMetrics.length}/30):`}
              </span>
              {selectedMetrics.map(key => (
                <span
                  key={key}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 font-mono-num text-[11px] text-[var(--accent)]"
                >
                  <span className="max-w-[180px] truncate">{key}</span>
                  {selectedMetrics.length > 1 && (
                    <button
                      type="button"
                      onClick={() => setSelectedMetrics(prev => prev.filter(k => k !== key))}
                      className="cursor-pointer hover:opacity-75"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </span>
              ))}
            </div>
            <div className="relative max-w-sm">
              <Input
                value={metricQuery}
                onChange={e => setMetricQuery(e.target.value)}
                placeholder={zh ? '搜索添加更多数值指标…' : 'Search to add numeric metrics…'}
                className="h-7 font-mono-num text-xs"
              />
              {metricQuery.trim() && metricCandidates.length > 0 && (
                <div className="absolute left-0 right-0 top-8 z-20 max-h-40 overflow-y-auto rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-1 shadow-md">
                  {metricCandidates.map(m => (
                    <button
                      key={m.key}
                      type="button"
                      onClick={() => {
                        setSelectedMetrics(prev => [...prev, m.key].slice(0, 30));
                        setMetricQuery('');
                      }}
                      className="block w-full truncate rounded px-2 py-1 text-left font-mono-num text-xs hover:bg-[var(--bg-hover)] cursor-pointer"
                    >
                      {m.key}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        {error && (
          <div className="rounded-xl px-3.5 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
            {error}
          </div>
        )}

        {result && (
          <Tabs defaultValue="config">
            <TabsList>
              <TabsTrigger value="config">
                {zh ? `配置差异 (${result.config_diff.length})` : `Config Diff (${result.config_diff.length})`}
              </TabsTrigger>
              <TabsTrigger value="metrics">
                {zh ? `指标差异 (${result.metrics.length})` : `Metric Deltas (${result.metrics.length})`}
              </TabsTrigger>
              <TabsTrigger value="code">
                {zh ? '代码差异' : 'Code Diff'}
              </TabsTrigger>
            </TabsList>

            <TabsContent value="config" className="mt-3">
              {result.config_diff.length === 0 ? (
                <p className="py-4 text-[var(--ink-muted)]">
                  {zh ? '两个实验的配置完全一致。' : 'Both runs have identical configurations.'}
                </p>
              ) : (
                <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)]">
                  <Table className="table-fixed" style={configDiffResize.tableStyle}>
                    <TableColGroup columns={configDiffSpecs} widths={configDiffResize.widths} />
                    <TableHeader>
                      <TableRow>
                        <ResizableTableHead colId="key" resize={configDiffResize}>{zh ? '配置键' : 'Config Key'}</ResizableTableHead>
                        <ResizableTableHead colId="left" resize={configDiffResize}>{zh ? '左侧' : 'Left'}</ResizableTableHead>
                        <ResizableTableHead colId="right" resize={configDiffResize}>{zh ? '右侧' : 'Right'}</ResizableTableHead>
                        <TableSpacerHead />
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {result.config_diff.map(row => (
                        <TableRow key={row.key}>
                          <TableCell className="truncate font-mono-num font-medium" title={row.key}>{row.key}</TableCell>
                          <TableCell className="break-words font-mono-num" style={{ color: row.left_present ? 'var(--status-err)' : 'var(--ink-muted)' }}>
                            {row.left_present ? JSON.stringify(row.left) : '—'}
                          </TableCell>
                          <TableCell className="break-words font-mono-num" style={{ color: row.right_present ? 'var(--status-ok)' : 'var(--ink-muted)' }}>
                            {row.right_present ? JSON.stringify(row.right) : '—'}
                          </TableCell>
                          <TableSpacerCell />
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </TabsContent>

            <TabsContent value="metrics" className="mt-3 space-y-4">
              <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)]">
                <Table className="table-fixed" style={metricDiffResize.tableStyle}>
                  <TableColGroup columns={metricDiffSpecs} widths={metricDiffResize.widths} />
                  <TableHeader>
                    <TableRow>
                      <ResizableTableHead colId="metric" resize={metricDiffResize}>{zh ? '指标' : 'Metric'}</ResizableTableHead>
                      <ResizableTableHead colId="def" resize={metricDiffResize}>{zh ? '定义' : 'Definition'}</ResizableTableHead>
                      <ResizableTableHead colId="left" resize={metricDiffResize}>{zh ? '左侧均值' : 'Left Mean'}</ResizableTableHead>
                      <ResizableTableHead colId="right" resize={metricDiffResize}>{zh ? '右侧均值' : 'Right Mean'}</ResizableTableHead>
                      <ResizableTableHead colId="delta" resize={metricDiffResize}>{zh ? '摘要差值（右−左）' : 'Summary Δ (R−L)'}</ResizableTableHead>
                      <ResizableTableHead colId="common" resize={metricDiffResize}>{zh ? '公共点数' : 'Shared Points'}</ResizableTableHead>
                      <TableSpacerHead />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {result.metrics.map(m => (
                      <TableRow key={m.metric_key}>
                        <TableCell className="truncate font-mono-num font-medium" title={m.metric_key}>{m.metric_key}</TableCell>
                        <TableCell>
                          <Badge variant={m.definition_status === 'same' ? 'ok' : 'warn'}>
                            {defStatusLabel(m.definition_status)}
                          </Badge>
                        </TableCell>
                        <TableCell className="truncate font-mono-num">{formatCompactNumber(m.left.mean, 4)}</TableCell>
                        <TableCell className="truncate font-mono-num">{formatCompactNumber(m.right.mean, 4)}</TableCell>
                        <TableCell
                          className="truncate font-mono-num font-medium"
                          style={{
                            color:
                              m.stored_summary.delta === null
                                ? 'var(--ink-muted)'
                                : m.stored_summary.delta >= 0
                                ? 'var(--status-ok)'
                                : 'var(--status-err)',
                          }}
                        >
                          {m.stored_summary.delta !== null
                            ? `${m.stored_summary.delta >= 0 ? '+' : ''}${formatCompactNumber(m.stored_summary.delta, 4)}`
                            : '—'}
                        </TableCell>
                        <TableCell className="truncate font-mono-num text-[var(--ink-muted)]">
                          {m.total_common_x_count ?? m.common_x_count ?? 0}
                        </TableCell>
                        <TableSpacerCell />
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              {/* Per-metric Right - Left Delta Charts */}
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                {result.metrics.map(m => {
                  const totalCommon = m.total_common_x_count ?? m.common_x_count ?? 0;
                  const isSampled = Boolean(m.downsampled || m.truncated);
                  const finalDelta = m.final_common?.delta ?? null;
                  return (
                    <div key={m.metric_key} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
                      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                        <span className="truncate font-mono-num text-xs font-medium">Δ {m.metric_key}</span>
                        <div className="flex flex-wrap items-center gap-1.5 font-mono-num text-[11px] text-[var(--ink-muted)]">
                          {m.x_bounds && (
                            <span>
                              x ∈ [{formatCompactNumber(m.x_bounds[0], 4)}, {formatCompactNumber(m.x_bounds[1], 4)}]
                            </span>
                          )}
                          {finalDelta !== null && (
                            <span
                              style={{
                                color: finalDelta >= 0 ? 'var(--status-ok)' : 'var(--status-err)',
                              }}
                            >
                              {zh ? '末点' : 'end'} {finalDelta >= 0 ? '+' : ''}{formatCompactNumber(finalDelta, 4)}
                            </span>
                          )}
                          {isSampled && (
                            <Badge variant="neutral">
                              {zh ? `采样 ${m.delta_points.length}/${totalCommon}` : `Sampled ${m.delta_points.length}/${totalCommon}`}
                            </Badge>
                          )}
                        </div>
                      </div>
                      {m.delta_points.length > 0 ? (
                        <DeltaLineChart points={m.delta_points} height={165} theme={theme} />
                      ) : (
                        <div className="flex h-[165px] items-center justify-center text-center text-xs text-[var(--ink-muted)]">
                          {m.definition_status !== 'same'
                            ? (zh ? '指标定义不同，暂不计算逐点差值' : 'Pointwise delta unavailable when metric definitions differ')
                            : (zh ? '没有共同的横轴数据点' : 'No shared x-axis points')}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </TabsContent>

            <TabsContent value="code" className="mt-3 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                {result.code.status !== 'available' && (
                  <Badge variant="warn">{codeStatusLabel(result.code.status)}</Badge>
                )}
                {result.code.commits && (
                  <span className="font-mono-num text-[var(--ink-muted)]">
                    {result.code.commits[0]?.slice(0, 10)} .. {result.code.commits[1]?.slice(0, 10)}
                  </span>
                )}
                {result.code.truncated && (
                  <Badge variant="warn">{zh ? '差异已截断' : 'Diff truncated'}</Badge>
                )}
              </div>
              {result.code.diff ? (
                <div className="overflow-hidden rounded-xl border border-[var(--border-subtle)]">
                  <DiffView diff={result.code.diff} />
                </div>
              ) : (
                <p className="py-4 text-[var(--ink-muted)]">
                  {result.code.status === 'available'
                    ? (zh ? '两个提交之间无代码差异。' : 'No code differences between the two commits.')
                    : (zh
                      ? '需要两端均为同一仓库的干净 Git 提交才能查看代码差异。'
                      : 'Code diff requires clean Git commits from the same project repository.')}
                </p>
              )}
            </TabsContent>
          </Tabs>
        )}
      </div>
    </DialogOrPage>
  );
}
