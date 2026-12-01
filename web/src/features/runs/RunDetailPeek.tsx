import { useEffect, useState } from 'react';
import { GitBranch, Terminal } from 'lucide-react';
import type { Api, RunDetail } from '../../lib/api';
import { formatCompactNumber } from '../../lib/colors';
import { Badge } from '../../components/ui/badge';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs';

interface RunDetailPeekProps {
  api: Api;
  projectId: string;
  runId: string | null;
  color: string;
  onClose: () => void;
}

export function RunDetailPeek({ api, projectId, runId, color, onClose }: RunDetailPeekProps) {
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!runId) {
      setDetail(null);
      return;
    }
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    api
      .run(projectId, runId, ctrl.signal)
      .then(data => setDetail(data))
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : '读取 Run 详情失败');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [api, projectId, runId]);

  const provenance = detail?.provenance ?? {};
  const commit = typeof provenance.git_commit === 'string' ? provenance.git_commit : null;
  const dirty = provenance.git_dirty === true;
  const command = typeof provenance.command === 'string'
    ? provenance.command
    : typeof detail?.config._Command === 'string'
    ? detail.config._Command
    : null;

  return (
    <Dialog open={runId !== null} onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <div className="flex items-center gap-2.5">
            <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: color }} />
            <DialogTitle className="truncate">{detail?.name || runId}</DialogTitle>
            {detail && (
              <Badge variant={detail.status === 'running' ? 'ok' : detail.status === 'failed' ? 'err' : 'neutral'}>
                {detail.status}
              </Badge>
            )}
          </div>
          <DialogDescription className="font-mono-num">
            {runId}{detail ? ` · step ${detail.last_step ?? 0} · ${detail.row_count} 行记录` : ''}
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-y-auto px-6 py-5">
          {loading && !detail ? (
            <div className="space-y-3">
              <div className="h-16 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
              <div className="h-32 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
            </div>
          ) : error ? (
            <p className="text-sm" style={{ color: 'var(--status-err)' }}>{error}</p>
          ) : detail ? (
            <div className="space-y-5">
              {/* Provenance summary */}
              <div className="grid grid-cols-1 gap-3 rounded-xl bg-[var(--bg-subtle)] p-4 text-xs sm:grid-cols-2">
                <div className="flex items-start gap-2">
                  <GitBranch className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" strokeWidth={1.6} />
                  <div className="min-w-0">
                    <div className="text-[var(--ink-muted)]">代码版本</div>
                    <div className="mt-0.5 truncate font-mono-num font-medium">
                      {commit ? `${commit.slice(0, 10)}${dirty ? ' (有未提交改动)' : ''}` : '无版本信息'}
                    </div>
                  </div>
                </div>
                <div className="flex items-start gap-2">
                  <Terminal className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" strokeWidth={1.6} />
                  <div className="min-w-0">
                    <div className="text-[var(--ink-muted)]">启动命令</div>
                    <div className="mt-0.5 truncate font-mono-num">{command || '未记录'}</div>
                  </div>
                </div>
              </div>

              <Tabs defaultValue="summary">
                <TabsList>
                  <TabsTrigger value="summary">Summary ({Object.keys(detail.summary).length})</TabsTrigger>
                  <TabsTrigger value="config">Config ({Object.keys(detail.config).length})</TabsTrigger>
                  <TabsTrigger value="origins">调用位置 ({detail.origins.length})</TabsTrigger>
                </TabsList>

                <TabsContent value="summary" className="mt-3">
                  <KeyValueGrid data={detail.summary} emptyText="暂无记录的 Summary 字段" />
                </TabsContent>
                <TabsContent value="config" className="mt-3">
                  <KeyValueGrid data={detail.config} emptyText="暂无配置项" />
                </TabsContent>
                <TabsContent value="origins" className="mt-3">
                  {detail.origins.length === 0 ? (
                    <p className="py-4 text-xs text-[var(--ink-muted)]">未捕获到 log() 调用位置</p>
                  ) : (
                    <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] text-xs font-mono-num">
                      {detail.origins.slice(0, 50).map(item => (
                        <div key={item.metric_key} className="flex items-center justify-between gap-3 px-3.5 py-2">
                          <span className="truncate text-[var(--ink-primary)]">{item.metric_key}</span>
                          <span className="shrink-0 text-[var(--ink-muted)]">
                            {item.file ? `${item.file}${item.line ? `:${item.line}` : ''}` : '—'}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </TabsContent>
              </Tabs>
            </div>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function KeyValueGrid({ data, emptyText }: { data: Record<string, unknown>; emptyText: string }) {
  const entries = Object.entries(data).filter(([k]) => !k.startsWith('_'));
  if (entries.length === 0) {
    return <p className="py-4 text-xs text-[var(--ink-muted)]">{emptyText}</p>;
  }
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {entries.slice(0, 80).map(([key, value]) => (
        <div key={key} className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-xs">
          <span className="truncate text-[var(--ink-secondary)]">{key}</span>
          <span className="shrink-0 truncate font-mono-num font-medium text-[var(--ink-primary)] max-w-[160px]">
            {typeof value === 'number' ? formatCompactNumber(value, 4) : typeof value === 'string' ? value : JSON.stringify(value)}
          </span>
        </div>
      ))}
    </div>
  );
}
