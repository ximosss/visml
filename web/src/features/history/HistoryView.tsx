import { RotateCcw, Trash2 } from 'lucide-react';
import type { PageRecord } from '../../lib/api';
import { formatRelativeTime } from '../../lib/colors';
import { Button } from '../../components/ui/button';

interface HistoryViewProps {
  closedPages: PageRecord[];
  openPages: PageRecord[];
  busyId: string | null;
  error: string | null;
  onRestore: (page: PageRecord) => void;
  onOpenExisting: (pageId: string) => void;
  onDelete: (page: PageRecord) => void;
}

export function HistoryView({
  closedPages,
  openPages,
  busyId,
  error,
  onRestore,
  onOpenExisting,
  onDelete,
}: HistoryViewProps) {
  return (
    <div className="flex-1 overflow-y-auto px-8 py-9">
      <div className="mx-auto max-w-3xl space-y-6">
        <div className="space-y-1">
          <h1 className="text-lg font-semibold tracking-tight">History</h1>
          <p className="text-xs text-[var(--ink-muted)]">
            已关闭的指标研究页保留完整对话线程与冻结证据，随时可原样恢复到顶部标签栏。
          </p>
        </div>

        {error && (
          <div className="rounded-xl px-4 py-2.5 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
            {error}
          </div>
        )}

        {closedPages.length === 0 ? (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-8 py-12 text-center text-sm text-[var(--ink-muted)]" style={{ boxShadow: 'var(--shadow-card)' }}>
            暂无已关闭的研究页。关闭顶栏中的任意研究标签后，它会出现在这里。
          </div>
        ) : (
          <div className="space-y-2.5">
            {closedPages.map(page => {
              const openMatch = openPages.find(o => o.identity === page.identity);
              return (
                <div
                  key={page.id}
                  className="flex items-center justify-between gap-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-4 transition-colors hover:border-[var(--border-default)]"
                  style={{ boxShadow: 'var(--shadow-card)' }}
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2.5">
                      <span className="truncate text-[14px] font-medium">{page.metric_key}</span>
                      {page.closed_at && (
                        <span className="shrink-0 text-xs text-[var(--ink-muted)]">
                          {formatRelativeTime(page.closed_at)}
                        </span>
                      )}
                    </div>
                    <div className="truncate font-mono-num text-xs text-[var(--ink-muted)]">
                      {page.runs.join(' · ')}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {openMatch ? (
                      <Button size="sm" variant="outline" onClick={() => onOpenExisting(openMatch.id)}>
                        切到已开页
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busyId === page.id}
                        onClick={() => onRestore(page)}
                      >
                        <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.6} />
                        <span>恢复</span>
                      </Button>
                    )}
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      disabled={busyId === page.id}
                      onClick={() => onDelete(page)}
                      title="从 History 移除入口（保留笔记引用证据）"
                      aria-label="删除历史入口"
                    >
                      <Trash2 className="h-3.5 w-3.5" strokeWidth={1.6} />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
