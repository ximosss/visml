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
    if (!zh) return status;
    if (status === 'same') return '一致';
    if (status === 'different') return '不一致';
    if (status === 'unknown') return '未知';
    return status;
  };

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
                {zh
                  ? '双实验差异对比（配置 / 指标差值曲线 / 历史代码差异）'
                  : 'Compare Runs (Config / Metric Deltas / Code Diff)'}
              </span>
            </DialogTitle>
            <DialogDescription>
              {zh
                ? '差值按右侧减去左侧计算；仅在精确公共横轴与一致指标定义下输出逐点差值，不做插值。'
                : 'Deltas are computed as right − left on exact shared x-values with matching metric definitions (no interpolation).'}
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
                { value: 'step', label: zh ? '步数' : 'step' },
                { value: 'defined', label: zh ? '声明轴' : 'defined' },
                { value: 'timestamp', label: zh ? '时间' : 'timestamp' },
              ]}
            />
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={includeCode} onChange={e => setIncludeCode(e.target.checked)} />
              <span>{zh ? '历史代码差异' : 'Historical code diff'}</span>
            </label>
            <Button size="sm" variant="outline" disabled={loading || !leftId || !rightId || leftId === rightId || !selectedMetrics.length} onClick={() => setReload(value => value + 1)} className="ml-auto">
              {loading ? (zh ? '计算中…' : 'Comparing…') : (zh ? '重新对比' : 'Compare again')}
            </Button>
          </div>

          {/* Searchable Metric Picker (up to 30 metrics) */}
          <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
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
                {zh ? `指标差异与差值曲线 (${result.metrics.length})` : `Metric Deltas (${result.metrics.length})`}
              </TabsTrigger>
              <TabsTrigger value="code">
                {zh ? `代码差异 (${result.code.status})` : `Code Diff (${result.code.status})`}
              </TabsTrigger>
            </TabsList>

            <TabsContent value="config" className="mt-3">
              {result.config_diff.length === 0 ? (
                <p className="py-4 text-[var(--ink-muted)]">
                  {zh ? '两个实验的配置完全一致。' : 'Both runs have identical configurations.'}
                </p>
              ) : (
                <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)]">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{zh ? '配置键' : 'Config Key'}</TableHead>
                        <TableHead>{zh ? '左侧' : 'Left'}</TableHead>
                        <TableHead>{zh ? '右侧' : 'Right'}</TableHead>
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
                      <TableHead>{zh ? '指标' : 'Metric'}</TableHead>
                      <TableHead>{zh ? '定义' : 'Definition'}</TableHead>
                      <TableHead>{zh ? '左侧均值' : 'Left Mean'}</TableHead>
                      <TableHead>{zh ? '右侧均值' : 'Right Mean'}</TableHead>
                      <TableHead>{zh ? '摘要差值（右−左）' : 'Summary Δ (R−L)'}</TableHead>
                      <TableHead>{zh ? '公共点数' : 'Shared Points'}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {result.metrics.map(m => (
                      <TableRow key={m.metric_key}>
                        <TableCell className="font-mono-num font-medium">{m.metric_key}</TableCell>
                        <TableCell>
                          <Badge variant={m.definition_status === 'same' ? 'ok' : 'warn'}>
                            {defStatusLabel(m.definition_status)}
                          </Badge>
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
                      <Badge variant={m.definition_status === 'same' ? 'ok' : 'warn'}>
                        {defStatusLabel(m.definition_status)}
                      </Badge>
                    </div>
                    {m.delta_points.length > 0 ? (
                      <DeltaLineChart points={m.delta_points} height={165} theme={theme} />
                    ) : (
                      <div className="flex h-[165px] items-center justify-center text-center text-xs text-[var(--ink-muted)]">
                        {m.definition_status !== 'same'
                          ? (zh ? '指标定义未知或不一致，已抑制逐点差值' : 'Pointwise delta suppressed due to unknown or mismatched metric definitions')
                          : (zh ? '无精确公共横轴点' : 'No exact shared x-axis points')}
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
                      ? `历史代码差异不可用（${result.code.status}）；需两端均为干净的已记录提交且位于项目允许仓库内。`
                      : `Historical code diff unavailable (${result.code.status}); both runs require clean recorded Git commits inside the project's allowed repository.`)}
                </p>
              )}
            </TabsContent>
          </Tabs>
        )}
      </div>
    </DialogOrPage>
  );
}
