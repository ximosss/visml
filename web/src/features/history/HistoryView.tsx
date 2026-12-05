import { RotateCcw, Trash2 } from 'lucide-react';
import type { PageRecord } from '../../lib/api';
import { formatRelativeTime } from '../../lib/colors';
import { useI18n } from '../../lib/i18n';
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
  const { locale, t } = useI18n();
  return (
    <div className="flex-1 overflow-y-auto px-8 py-9">
      <div className="mx-auto max-w-3xl space-y-6">
        <div className="space-y-1">
          <h1 className="text-lg font-semibold tracking-tight">{t('history.title')}</h1>
          <p className="text-xs text-[var(--ink-muted)]">{t('history.desc')}</p>
        </div>

        {error && (
          <div className="rounded-xl px-4 py-2.5 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
            {error}
          </div>
        )}

        {closedPages.length === 0 ? (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-8 py-12 text-center text-sm text-[var(--ink-muted)]" style={{ boxShadow: 'var(--shadow-card)' }}>
            {t('history.empty')}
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
                      <span className="truncate text-sm font-medium">{page.metric_key}</span>
                      {page.closed_at && (
                        <span className="shrink-0 text-xs text-[var(--ink-muted)]">
                          {formatRelativeTime(page.closed_at, locale)}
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
                        {t('history.switchOpen')}
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busyId === page.id}
                        onClick={() => onRestore(page)}
                      >
                        <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.6} />
                        <span>{t('history.restore')}</span>
                      </Button>
                    )}
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      disabled={busyId === page.id}
                      onClick={() => onDelete(page)}
                      title={t('history.deleteTooltip')}
                      aria-label={t('common.delete')}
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
