import { useEffect, useMemo, useRef, useState } from 'react';
import { GitCompare, X } from 'lucide-react';
import type { Api, Metric, Run, RunCompareResult } from '../../lib/api';
import { formatCompactNumber, shortRunLabel } from '../../lib/colors';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table';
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
}: RunCompareDialogProps) {
  const [leftId, setLeftId] = useState(initialLeftId ?? runs[0]?.id ?? '');
  const [rightId, setRightId] = useState(initialRightId ?? runs[1]?.id ?? runs[0]?.id ?? '');
  const [xAxis, setXAxis] = useState<'step' | 'defined' | 'timestamp'>('step');
  const [includeCode, setIncludeCode] = useState(false);
  const [selectedMetrics, setSelectedMetrics] = useState<string[]>([]);
  const [metricQuery, setMetricQuery] = useState('');
  const [result, setResult] = useState<RunCompareResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const numericMetrics = useMemo(() => catalog.filter(m => m.numeric), [catalog]);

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
      metric_keys: selectedMetrics, x_axis: xAxis, include_code: includeCode,
    }, ctrl.signal).then(value => {
      if (!ctrl.signal.aborted) setResult(value);
    }).catch(err => {
      if (!ctrl.signal.aborted) setError(err instanceof Error ? err.message : 'Run 对比失败');
    }).finally(() => {
      if (!ctrl.signal.aborted) setLoading(false);
    });
    return () => ctrl.abort();
  }, [api, projectId, open, leftId, rightId, selectedMetrics, xAxis, includeCode, reload]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-5xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <GitCompare className="h-4 w-4 text-[var(--accent)]" />
            <span>双 Run 差异对比（配置 / 指标 Delta 曲线 / 历史代码 Diff）</span>
          </DialogTitle>
          <DialogDescription>
            差值按 right − left 计算；仅在精确公共横轴与一致指标定义下输出逐点差值，不做插值。
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5 text-xs">
          <div className="space-y-3 rounded-xl bg-[var(--bg-subtle)] p-3.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <label className="flex items-center gap-1.5">
                <span className="text-[var(--ink-muted)]">Left:</span>
                <select
                  value={leftId}
                  onChange={e => setLeftId(e.target.value)}
                  className="h-7 max-w-[200px] rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 font-mono-num text-xs"
                >
                  {runs.map(r => <option key={r.id} value={r.id}>{shortRunLabel(r.name, r.id)}</option>)}
                </select>
              </label>
              <label className="flex items-center gap-1.5">
                <span className="text-[var(--ink-muted)]">Right:</span>
                <select
                  value={rightId}
                  onChange={e => setRightId(e.target.value)}
                  className="h-7 max-w-[200px] rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 font-mono-num text-xs"
                >
                  {runs.map(r => <option key={r.id} value={r.id}>{shortRunLabel(r.name, r.id)}</option>)}
                </select>
              </label>
              <select
                value={xAxis}
                onChange={e => setXAxis(e.target.value as 'step' | 'defined' | 'timestamp')}
                className="h-7 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 font-mono-num text-xs"
              >
                <option value="step">step</option>
                <option value="defined">defined</option>
                <option value="timestamp">timestamp</option>
              </select>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={includeCode} onChange={e => setIncludeCode(e.target.checked)} />
                <span>历史代码 Diff</span>
              </label>
              <Button size="sm" variant="outline" disabled={loading || !leftId || !rightId || leftId === rightId || !selectedMetrics.length} onClick={() => setReload(value => value + 1)} className="ml-auto">
                {loading ? '计算中…' : '重新对比'}
              </Button>
            </div>

            {/* Searchable Metric Picker (up to 30 metrics) */}
            <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-[var(--ink-muted)]">对比指标 ({selectedMetrics.length}/30):</span>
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
                  placeholder="搜索添加更多数值指标…"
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
                <TabsTrigger value="config">配置差异 ({result.config_diff.length})</TabsTrigger>
                <TabsTrigger value="metrics">指标差异与 Delta 曲线 ({result.metrics.length})</TabsTrigger>
                <TabsTrigger value="code">代码 Diff ({result.code.status})</TabsTrigger>
              </TabsList>

              <TabsContent value="config" className="mt-3">
                {result.config_diff.length === 0 ? (
                  <p className="py-4 text-[var(--ink-muted)]">两个 Run 的配置完全一致。</p>
                ) : (
                  <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)]">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>配置键</TableHead>
                          <TableHead>Left</TableHead>
                          <TableHead>Right</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {result.config_diff.map(row => (
                          <TableRow key={row.key}>
                            <TableCell className="font-mono-num font-medium">{row.key}</TableCell>
                            <TableCell className="font-mono-num" style={{ color: row.left_present ? 'var(--status-err)' : 'var(--ink-muted)' }}>
                              {row.left_present ? JSON.stringify(row.left) : '—'}
                            </TableCell>
                            <TableCell className="font-mono-num" style={{ color: row.right_present ? 'var(--status-ok)' : 'var(--ink-muted)' }}>
                              {row.right_present ? JSON.stringify(row.right) : '—'}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </TabsContent>

              <TabsContent value="metrics" className="mt-3 space-y-4">
                <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)]">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>指标</TableHead>
                        <TableHead>定义</TableHead>
                        <TableHead>Left Mean</TableHead>
                        <TableHead>Right Mean</TableHead>
                        <TableHead>Summary Δ (R−L)</TableHead>
                        <TableHead>公共点数</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {result.metrics.map(m => (
                        <TableRow key={m.metric_key}>
                          <TableCell className="font-mono-num font-medium">{m.metric_key}</TableCell>
                          <TableCell>
                            <Badge variant={m.definition_status === 'same' ? 'ok' : 'warn'}>{m.definition_status}</Badge>
                          </TableCell>
                          <TableCell className="font-mono-num">{formatCompactNumber(m.left.mean, 4)}</TableCell>
                          <TableCell className="font-mono-num">{formatCompactNumber(m.right.mean, 4)}</TableCell>
                          <TableCell
                            className="font-mono-num font-medium"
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
                          <TableCell className="font-mono-num text-[var(--ink-muted)]">{m.common_x_count ?? 0}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>

                {/* Per-metric Right - Left Delta Charts */}
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  {result.metrics.map(m => (
                    <div key={m.metric_key} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
                      <div className="mb-1.5 flex items-center justify-between gap-2">
                        <span className="truncate font-mono-num text-xs font-medium">Δ {m.metric_key}</span>
                        <Badge variant={m.definition_status === 'same' ? 'ok' : 'warn'}>{m.definition_status}</Badge>
                      </div>
                      {m.delta_points.length > 0 ? (
                        <DeltaLineChart points={m.delta_points} height={165} theme={theme} />
                      ) : (
                        <div className="flex h-[165px] items-center justify-center text-center text-xs text-[var(--ink-muted)]">
                          {m.definition_status !== 'same'
                            ? '指标定义未知或不一致，已抑制逐点差值'
                            : '无精确公共横轴点'}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </TabsContent>

              <TabsContent value="code" className="mt-3 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={result.code.status === 'available' ? 'ok' : 'warn'}>{result.code.status}</Badge>
                  {result.code.commits && (
                    <span className="font-mono-num text-[var(--ink-muted)]">
                      {result.code.commits[0]?.slice(0, 10)} .. {result.code.commits[1]?.slice(0, 10)}
                    </span>
                  )}
                  {result.code.truncated && <Badge variant="warn">Diff 已截断</Badge>}
                </div>
                {result.code.diff ? (
                  <div className="overflow-hidden rounded-xl border border-[var(--border-subtle)]">
                    <DiffView diff={result.code.diff} />
                  </div>
                ) : (
                  <p className="py-4 text-[var(--ink-muted)]">
                    {result.code.status === 'available'
                      ? '两个提交之间无代码差异。'
                      : `历史代码 Diff 不可用 (${result.code.status})；需两端均为干净的已记录 Git commit 且在项目允许仓库内。`}
                  </p>
                )}
              </TabsContent>
            </Tabs>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
