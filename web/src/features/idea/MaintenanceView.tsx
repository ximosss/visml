import { useEffect, useMemo, useState } from 'react';
import { Bot, ExternalLink, FileText, Plus } from 'lucide-react';
import type { Api, IdeaCard, MaintenanceSession, ThreadEvent } from '../../lib/api';
import { projectAcpTurns } from '../../lib/acpTurns';
import { errorText } from '../../lib/researchState';
import { formatRelativeTime } from '../../lib/colors';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { Select } from '../../components/ui/select';
import { AcpTurnThread } from '../research/AcpTurnThread';

interface MaintenanceViewProps {
  api: Api;
  projectId: string;
  cards: IdeaCard[];
  onOpenInTab: (session: MaintenanceSession) => void;
  onVisLink: (href: string) => void;
}

/**
 * Clean read-only Agent Session archive & transcript preview inside Ideas.
 * Live document + agent editing happens exclusively in the dedicated TopBar split tab.
 */
export function MaintenanceView({
  api,
  projectId,
  cards,
  onOpenInTab,
  onVisLink,
}: MaintenanceViewProps) {
  const { locale, t } = useI18n();
  const [sessions, setSessions] = useState<MaintenanceSession[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [events, setEvents] = useState<ThreadEvent[]>([]);
  const [loadingEvents, setLoadingEvents] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [newOpen, setNewOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newIdeaPath, setNewIdeaPath] = useState<string>('');

  useEffect(() => {
    const ctrl = new AbortController();
    api
      .maintenanceSessions(projectId, ctrl.signal)
      .then(list => {
        setSessions(list);
        if (list.length > 0) setSelectedId(prev => prev ?? list[0].id);
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setError(errorText(err));
      });
    return () => ctrl.abort();
  }, [api, projectId]);

  const activeSession = useMemo(
    () => sessions.find(s => s.id === selectedId) ?? null,
    [sessions, selectedId],
  );

  // Load read-only transcript preview for the selected session
  useEffect(() => {
    if (!activeSession) {
      setEvents([]);
      return;
    }
    const ctrl = new AbortController();
    setLoadingEvents(true);
    api
      .events(projectId, activeSession.thread_id, 0, ctrl.signal)
      .then(list => {
        if (!ctrl.signal.aborted) setEvents(list);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setEvents([]);
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoadingEvents(false);
      });
    return () => ctrl.abort();
  }, [api, projectId, activeSession]);

  const turns = useMemo(() => projectAcpTurns(events), [events]);

  async function handleCreateSession(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const cardMatch = cards.find(c => c.path === newIdeaPath);
      const created = await api.createMaintenanceSession(projectId, {
        title: newTitle.trim() || cardMatch?.frontmatter.title || t('collab.newSession'),
        idea_path: newIdeaPath || null,
      });
      setSessions(prev => [created, ...prev]);
      setSelectedId(created.id);
      setNewTitle('');
      setNewIdeaPath('');
      setNewOpen(false);
      onOpenInTab(created);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Left: Past & Active Session List */}
      <aside className="flex w-64 shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <div className="flex h-10 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3">
          <span className="text-xs font-medium text-[var(--ink-muted)]">{t('idea.tab.agents')}</span>
          <Button
            size="icon-sm"
            variant="ghost"
            onClick={() => setNewOpen(true)}
            title={t('collab.newSession')}
            aria-label={t('collab.newSession')}
          >
            <Plus className="h-3.5 w-3.5" />
          </Button>
        </div>

        <div className="flex-1 space-y-1 overflow-y-auto p-2 pr-2.5">
          {error && <p className="px-2 py-1 text-xs text-[var(--status-err)]">{error}</p>}
          {sessions.length === 0 ? (
            <p className="px-2 py-6 text-center text-xs text-[var(--ink-muted)]">{t('collab.noSessions')}</p>
          ) : (
            sessions.map(s => (
              <div
                key={s.id}
                onClick={() => setSelectedId(s.id)}
                className={cn(
                  'group flex w-full cursor-pointer flex-col gap-1 rounded-lg px-2.5 py-2 text-left text-xs transition-colors',
                  selectedId === s.id
                    ? 'bg-[var(--bg-subtle)] text-[var(--ink-primary)]'
                    : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]',
                )}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="truncate font-medium">{s.title}</span>
                  <button
                    type="button"
                    onClick={e => { e.stopPropagation(); onOpenInTab(s); }}
                    className="rounded p-0.5 text-[var(--ink-muted)] opacity-0 transition-opacity hover:bg-[var(--bg-active)] hover:text-[var(--ink-primary)] group-hover:opacity-100 cursor-pointer"
                    title={t('collab.openInTab')}
                    aria-label={t('collab.openInTab')}
                  >
                    <ExternalLink className="h-3 w-3" />
                  </button>
                </div>
                <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--ink-muted)]">
                  <span className="truncate font-mono-num">
                    {s.idea_path ? s.idea_path.split('/').pop() : t('collab.projectScope')}
                  </span>
                  {s.created_at > 0 && (
                    <span className="shrink-0">{formatRelativeTime(s.created_at, locale)}</span>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </aside>

      {/* Right: Read-only Transcript Preview (Live collaboration opens in TopBar split tab) */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
        {activeSession ? (
          <>
            <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5">
              <div className="flex min-w-0 items-center gap-2">
                <Bot className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                <span className="truncate text-sm font-medium text-[var(--ink-primary)]">{activeSession.title}</span>
                <Badge variant={activeSession.status === 'open' ? 'ok' : 'neutral'}>{activeSession.status}</Badge>
                {activeSession.idea_path && (
                  <span className="hidden items-center gap-1 truncate font-mono-num text-xs text-[var(--ink-muted)] sm:inline-flex">
                    <FileText className="h-3 w-3 shrink-0" />
                    <span className="truncate">{activeSession.idea_path.split('/').pop()}</span>
                  </span>
                )}
              </div>
              <Button
                size="icon-sm"
                variant="ghost"
                onClick={() => onOpenInTab(activeSession)}
                title={t('collab.openInTab')}
                aria-label={t('collab.openInTab')}
              >
                <ExternalLink className="h-4 w-4" strokeWidth={1.65} />
              </Button>
            </div>

            <div className="flex-1 overflow-y-auto px-6 py-6">
              <div className="mx-auto max-w-3xl">
                {loadingEvents ? (
                  <div className="space-y-3">
                    <div className="h-14 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
                    <div className="h-24 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
                  </div>
                ) : (
                  <AcpTurnThread
                    turns={turns}
                    onPermission={async () => { /* preview only */ }}
                    onVisLink={onVisLink}
                    emptyTitle={activeSession.title}
                    emptySubtitle={t('collab.openInTab')}
                  />
                )}
              </div>
            </div>
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center text-sm text-[var(--ink-muted)]">
            {t('collab.selectSessionHint')}
          </div>
        )}
      </div>

      {/* Minimal Create Session Dialog (opens directly in split tab) */}
      <Dialog open={newOpen} onOpenChange={setNewOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t('collab.newSession')}</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleCreateSession} className="space-y-3 p-5 text-xs">
            <Input
              value={newTitle}
              onChange={e => setNewTitle(e.target.value)}
              placeholder={t('collab.sessionTopicPlaceholder')}
              autoFocus
            />
            <Select
              value={newIdeaPath}
              onValueChange={setNewIdeaPath}
              options={[
                { value: '', label: t('collab.projectScope') },
                ...cards.filter(c => !c.cross_project).map(c => ({ value: c.path, label: c.frontmatter.title })),
              ]}
              className="w-full"
            />
            <div className="flex justify-end gap-2 pt-1">
              <Button type="button" variant="ghost" onClick={() => setNewOpen(false)}>{t('common.cancel')}</Button>
              <Button type="submit" disabled={busy}>{t('common.create')}</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
