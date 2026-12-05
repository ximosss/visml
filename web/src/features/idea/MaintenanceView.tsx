import { useEffect, useMemo, useState } from 'react';
import { Bot, ExternalLink, Plus } from 'lucide-react';
import type { Api, IdeaCard, MaintenanceSession, NoteProposal } from '../../lib/api';
import { errorText } from '../../lib/researchState';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { CollabTabView } from './CollabTabView';

interface MaintenanceViewProps {
  api: Api;
  projectId: string;
  cards: IdeaCard[];
  proposals: NoteProposal[];
  initialIdeaPath?: string | null;
  onOpenInTab: (session: MaintenanceSession) => void;
  onChanged: () => void;
  onVisLink: (href: string) => void;
}

/**
 * Unified Agent Conversations entry point inside Idea.
 * Lists all past & open conversations and embeds the split Document + Agent editor right here,
 * or pops any conversation out into its own TopBar dynamic tab.
 */
export function MaintenanceView({
  api,
  projectId,
  cards,
  proposals,
  initialIdeaPath = null,
  onOpenInTab,
  onChanged,
  onVisLink,
}: MaintenanceViewProps) {
  const { t } = useI18n();
  const [sessions, setSessions] = useState<MaintenanceSession[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [newTitle, setNewTitle] = useState('');
  const [newIdeaPath, setNewIdeaPath] = useState<string>(initialIdeaPath ?? '');

  useEffect(() => {
    if (initialIdeaPath) setNewIdeaPath(initialIdeaPath);
  }, [initialIdeaPath]);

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
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Left: Past & Active Conversations List */}
      <aside className="flex w-64 shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <form onSubmit={handleCreateSession} className="space-y-2 border-b border-[var(--border-subtle)] p-3 text-xs">
          <div className="flex items-center gap-1.5 font-medium text-[var(--ink-secondary)]">
            <Bot className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span>{t('collab.newSession')}</span>
          </div>
          <Input
            value={newTitle}
            onChange={e => setNewTitle(e.target.value)}
            placeholder={t('collab.sessionTopicPlaceholder')}
            className="h-8 text-xs"
          />
          <select
            value={newIdeaPath}
            onChange={e => setNewIdeaPath(e.target.value)}
            className="h-8 w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-xs"
          >
            <option value="">{t('collab.projectScope')}</option>
            {cards.filter(c => !c.cross_project).map(c => (
              <option key={c.path} value={c.path}>{c.frontmatter.title}</option>
            ))}
          </select>
          <Button type="submit" size="sm" disabled={busy} className="w-full">
            <Plus className="h-3.5 w-3.5" />{t('collab.createSession')}
          </Button>
          {error && <p className="text-xs text-[var(--status-err)]">{error}</p>}
        </form>

        <div className="flex-1 space-y-1 overflow-y-auto p-2">
          {sessions.length === 0 ? (
            <p className="px-2 py-6 text-center text-xs text-[var(--ink-muted)]">{t('collab.noSessions')}</p>
          ) : (
            sessions.map(s => (
              <div
                key={s.id}
                onClick={() => setSelectedId(s.id)}
                className={cn(
                  'group flex w-full cursor-pointer flex-col gap-1 rounded-lg px-3 py-2 text-left text-xs transition-colors',
                  selectedId === s.id
                    ? 'bg-[var(--bg-subtle)] text-[var(--ink-primary)]'
                    : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]',
                )}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="truncate font-medium">{s.title}</span>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={e => { e.stopPropagation(); onOpenInTab(s); }}
                      className="rounded p-0.5 text-[var(--ink-muted)] opacity-0 transition-opacity hover:bg-[var(--bg-active)] hover:text-[var(--ink-primary)] group-hover:opacity-100 cursor-pointer"
                      title={t('collab.openInTab')}
                    >
                      <ExternalLink className="h-3 w-3" />
                    </button>
                    <Badge variant={s.status === 'open' ? 'ok' : 'neutral'}>{s.status}</Badge>
                  </div>
                </div>
                {s.idea_path && (
                  <span className="truncate font-mono-num text-xs text-[var(--ink-muted)]">
                    {s.idea_path.split('/').pop()}
                  </span>
                )}
              </div>
            ))
          )}
        </div>
      </aside>

      {/* Right: Embedded Split-Screen Document + Agent Conversation */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {activeSession ? (
          <>
            <div className="flex h-9 shrink-0 items-center justify-end border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-4">
              <Button size="sm" variant="ghost" onClick={() => onOpenInTab(activeSession)}>
                <ExternalLink className="h-3.5 w-3.5" />
                <span>{t('collab.openInTab')}</span>
              </Button>
            </div>
            <CollabTabView
              api={api}
              projectId={projectId}
              session={activeSession}
              cards={cards}
              proposals={proposals}
              onSessionUpdated={updated => setSessions(prev => prev.map(s => (s.id === updated.id ? updated : s)))}
              onChanged={onChanged}
              onVisLink={onVisLink}
            />
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center text-sm text-[var(--ink-muted)]">
            {t('collab.selectSessionHint')}
          </div>
        )}
      </div>
    </div>
  );
}
