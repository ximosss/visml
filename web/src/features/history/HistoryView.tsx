import { useEffect, useMemo, useState } from 'react';
import { Bot, ChevronDown, ChevronRight, ExternalLink, LineChart, MessageSquareText, RotateCcw, Trash2 } from 'lucide-react';
import type { Api, MaintenanceSession, PageRecord, ThreadEvent } from '../../lib/api';
import { projectAcpTurns } from '../../lib/acpTurns';
import { formatRelativeTime } from '../../lib/colors';
import { isRolloutSession } from '../../lib/history';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { AcpTurnThread } from '../research/AcpTurnThread';

interface HistoryViewProps {
  api: Api;
  projectId: string;
  closedPages: PageRecord[];
  openPages: PageRecord[];
  sessions: MaintenanceSession[];
  busyId: string | null;
  error: string | null;
  onRestore: (page: PageRecord) => void;
  onOpenExisting: (pageId: string) => void;
  onDelete: (page: PageRecord) => void;
  onOpenCollabSession: (session: MaintenanceSession) => void;
  onVisLink: (href: string) => void;
}

type HistoryFilter = 'all' | 'metrics' | 'rollouts' | 'sessions';

type UnifiedHistoryItem =
  | { kind: 'metric'; id: string; timestamp: number; page: PageRecord }
  | { kind: 'rollout'; id: string; timestamp: number; session: MaintenanceSession }
  | { kind: 'session'; id: string; timestamp: number; session: MaintenanceSession };

export function HistoryView({
  api,
  projectId,
  closedPages,
  openPages,
  sessions,
  busyId,
  error,
  onRestore,
  onOpenExisting,
  onDelete,
  onOpenCollabSession,
  onVisLink,
}: HistoryViewProps) {
  const { locale, t } = useI18n();
  const [filter, setFilter] = useState<HistoryFilter>('all');
  const [previewSessionId, setPreviewSessionId] = useState<string | null>(null);
  const [previewEvents, setPreviewEvents] = useState<ThreadEvent[]>([]);
  const [loadingPreview, setLoadingPreview] = useState(false);

  const items = useMemo<UnifiedHistoryItem[]>(() => {
    const list: UnifiedHistoryItem[] = [];
    if (filter === 'all' || filter === 'metrics') {
      for (const page of closedPages) {
        list.push({
          kind: 'metric',
          id: `metric:${page.id}`,
          timestamp: page.closed_at ?? page.opened_at ?? 0,
          page,
        });
      }
    }
    if (filter === 'all' || filter === 'rollouts' || filter === 'sessions') {
      for (const session of sessions) {
        const rollout = isRolloutSession(session);
        if (rollout && (filter === 'all' || filter === 'rollouts')) {
          list.push({
            kind: 'rollout',
            id: `rollout:${session.id}`,
            timestamp: session.created_at ?? 0,
            session,
          });
        } else if (!rollout && (filter === 'all' || filter === 'sessions')) {
          list.push({
            kind: 'session',
            id: `session:${session.id}`,
            timestamp: session.created_at ?? 0,
            session,
          });
        }
      }
    }
    return list.sort((a, b) => b.timestamp - a.timestamp);
  }, [closedPages, sessions, filter]);

  const previewSession = useMemo(
    () => (previewSessionId ? sessions.find(s => s.id === previewSessionId) ?? null : null),
    [sessions, previewSessionId],
  );

  useEffect(() => {
    if (!previewSession) {
      setPreviewEvents([]);
      return;
    }
    const ctrl = new AbortController();
    setLoadingPreview(true);
    api
      .events(projectId, previewSession.thread_id, 0, ctrl.signal)
      .then(list => {
        if (!ctrl.signal.aborted) setPreviewEvents(list);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setPreviewEvents([]);
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoadingPreview(false);
      });
    return () => ctrl.abort();
  }, [api, projectId, previewSession]);

  const previewTurns = useMemo(() => projectAcpTurns(previewEvents), [previewEvents]);

  return (
    <div className="flex-1 overflow-y-auto px-8 py-8">
      <div className="mx-auto max-w-3xl space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="space-y-1">
            <h1 className="text-lg font-semibold tracking-tight">{t('history.title')}</h1>
            <p className="text-xs text-[var(--ink-muted)]">{t('history.desc')}</p>
          </div>

          <div className="flex items-center gap-1 rounded-lg bg-[var(--bg-subtle)] p-0.5 text-xs">
            {([
              ['all', t('history.tab.all')],
              ['metrics', t('history.tab.metrics')],
              ['rollouts', t('history.tab.rollouts')],
              ['sessions', t('history.tab.sessions')],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setFilter(key)}
                className={cn(
                  'rounded-md px-2.5 py-1 transition-colors cursor-pointer',
                  filter === key
                    ? 'bg-[var(--bg-surface)] font-medium text-[var(--ink-primary)] shadow-xs'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {error && (
          <div className="rounded-xl px-4 py-2.5 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
            {error}
          </div>
        )}

        {items.length === 0 ? (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-8 py-12 text-center text-sm text-[var(--ink-muted)]" style={{ boxShadow: 'var(--shadow-card)' }}>
            {filter === 'rollouts' ? t('history.emptyRollouts') : t('history.empty')}
          </div>
        ) : (
          <div className="space-y-2">
            {items.map(item => {
              if (item.kind === 'metric') {
                const { page } = item;
                const openMatch = openPages.find(o => o.identity === page.identity);
                return (
                  <div
                    key={item.id}
                    className="flex items-center justify-between gap-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.5 transition-colors hover:border-[var(--border-default)]"
                    style={{ boxShadow: 'var(--shadow-card)' }}
                  >
                    <div className="flex min-w-0 items-start gap-2.5">
                      <LineChart className="mt-0.5 h-4 w-4 shrink-0 text-[var(--ink-muted)]" strokeWidth={1.6} />
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm font-medium">{page.metric_key}</span>
                          {item.timestamp > 0 && (
                            <span className="shrink-0 text-xs text-[var(--ink-muted)]">
                              {formatRelativeTime(item.timestamp, locale)}
                            </span>
                          )}
                        </div>
                        <div className="truncate font-mono-num text-xs text-[var(--ink-muted)]">
                          {page.runs.join(' · ')}
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {openMatch ? (
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          onClick={() => onOpenExisting(openMatch.id)}
                          title={t('history.switchOpen')}
                          aria-label={t('history.switchOpen')}
                        >
                          <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.65} />
                        </Button>
                      ) : (
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          disabled={busyId === page.id}
                          onClick={() => onRestore(page)}
                          title={t('history.restore')}
                          aria-label={t('history.restore')}
                        >
                          <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.65} />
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
              }

              const { session } = item;
              const isRollout = item.kind === 'rollout';
              const expanded = previewSessionId === session.id;
              return (
                <div
                  key={item.id}
                  className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] transition-colors hover:border-[var(--border-default)]"
                  style={{ boxShadow: 'var(--shadow-card)' }}
                >
                  <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                    <button
                      type="button"
                      onClick={() => setPreviewSessionId(curr => (curr === session.id ? null : session.id))}
                      className="flex min-w-0 flex-1 items-start gap-2.5 text-left cursor-pointer"
                    >
                      {isRollout ? (
                        <MessageSquareText className="mt-0.5 h-4 w-4 shrink-0 text-[var(--ink-muted)]" strokeWidth={1.6} />
                      ) : (
                        <Bot className="mt-0.5 h-4 w-4 shrink-0 text-[var(--ink-muted)]" strokeWidth={1.6} />
                      )}
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm font-medium">{session.title}</span>
                          <Badge variant={session.status === 'open' ? 'ok' : 'neutral'}>{session.status}</Badge>
                          {item.timestamp > 0 && (
                            <span className="shrink-0 text-xs text-[var(--ink-muted)]">
                              {formatRelativeTime(item.timestamp, locale)}
                            </span>
                          )}
                        </div>
                        <div className="truncate font-mono-num text-xs text-[var(--ink-muted)]">
                          {isRollout
                            ? t('history.rolloutScope')
                            : session.idea_path
                            ? session.idea_path.split('/').pop()
                            : t('collab.projectScope')}
                        </div>
                      </div>
                    </button>

                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        onClick={() => setPreviewSessionId(curr => (curr === session.id ? null : session.id))}
                        title={t('block.previewMarkdown')}
                        aria-label={t('block.previewMarkdown')}
                      >
                        {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                      </Button>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        onClick={() => onOpenCollabSession(session)}
                        title={t('history.openInTab')}
                        aria-label={t('history.openInTab')}
                      >
                        <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.65} />
                      </Button>
                    </div>
                  </div>

                  {expanded && (
                    <div className="max-h-96 overflow-y-auto border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-5 py-4">
                      {loadingPreview ? (
                        <div className="h-14 animate-pulse rounded-lg bg-[var(--bg-subtle)]" />
                      ) : (
                        <AcpTurnThread
                          turns={previewTurns}
                          onPermission={async () => { /* preview only */ }}
                          onVisLink={onVisLink}
                          emptyTitle={session.title}
                          emptySubtitle={t('history.openInTab')}
                        />
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
