import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp, Check, Eye, FileText, History, RotateCcw, Save, Square, X,
} from 'lucide-react';
import type {
  AgentProfile, Api, ContextSnapshot, IdeaCard, MaintenanceSession,
  NoteFile, NoteProposal, ThreadEvent,
} from '../../lib/api';
import { projectAcpTurns } from '../../lib/acpTurns';
import { contiguousSeq, errorText, isActive, reconcileEvents } from '../../lib/researchState';
import { replaceNoteBody, splitFrontmatter } from '../../lib/boards';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { MarkdownView } from '../../components/notebook/MarkdownView';
import { DiffView } from '../../components/notebook/DiffView';
import { AcpTurnThread } from '../research/AcpTurnThread';

interface CollabTabViewProps {
  api: Api;
  projectId: string;
  session: MaintenanceSession;
  cards: IdeaCard[];
  proposals: NoteProposal[];
  onSessionUpdated: (session: MaintenanceSession) => void;
  onChanged: () => void;
  onVisLink: (href: string) => void;
}

function makeKey(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `collab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Split-screen Human + Agent Collaboration workspace tab.
 * Left pane: live Markdown editor for the original Thought Block or Note (with inline Undo/Apply).
 * Right pane: live Agent conversation thread.
 */
export function CollabTabView({
  api,
  projectId,
  session,
  cards,
  proposals,
  onSessionUpdated,
  onChanged,
  onVisLink,
}: CollabTabViewProps) {
  const { t } = useI18n();
  const [docPath, setDocPath] = useState<string>(session.idea_path ?? '');
  const [note, setNote] = useState<NoteFile | null>(null);
  const [bodyDraft, setBodyDraft] = useState('');
  const [docMode, setDocMode] = useState<'edit' | 'preview'>('edit');
  const [savingDoc, setSavingDoc] = useState(false);
  const [docError, setDocError] = useState<string | null>(null);
  const [changeBusy, setChangeBusy] = useState<string | null>(null);

  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [selectedAgent, setSelectedAgent] = useState('');
  const [events, setEvents] = useState<ThreadEvent[]>([]);
  const [draft, setDraft] = useState('');
  const [snapshot, setSnapshot] = useState<ContextSnapshot | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const eventsRef = useRef<ThreadEvent[]>([]);

  useEffect(() => {
    setDocPath(session.idea_path ?? '');
  }, [session.id, session.idea_path]);

  // Load agent profiles
  useEffect(() => {
    const ctrl = new AbortController();
    api
      .agents(ctrl.signal)
      .then(list => {
        setAgents(list);
        const ready = list.find(a => a.enabled && a.available) ?? list[0];
        if (ready) setSelectedAgent(prev => prev || ready.id);
      })
      .catch(() => { /* optional */ });
    return () => ctrl.abort();
  }, [api]);

  // Load linked document
  useEffect(() => {
    if (!docPath) {
      setNote(null);
      setBodyDraft('');
      return;
    }
    const ctrl = new AbortController();
    setDocError(null);
    api
      .readNote(docPath, ctrl.signal)
      .then(file => {
        setNote(file);
        setBodyDraft(splitFrontmatter(file.text).body);
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setDocError(err instanceof Error ? err.message : 'Failed to load document');
      });
    return () => ctrl.abort();
  }, [api, docPath, proposals.length]);

  // Subscribe & catch-up events for session thread
  useEffect(() => {
    const threadId = session.thread_id;
    let stopped = false;
    const ctrl = new AbortController();
    eventsRef.current = [];
    setEvents([]);

    const merge = (batch: ThreadEvent[]) => {
      if (stopped) return;
      eventsRef.current = reconcileEvents(eventsRef.current, batch, threadId);
      setEvents(eventsRef.current);
    };

    const catchup = async () => {
      try {
        const after = contiguousSeq(eventsRef.current);
        const batch = await api.events(projectId, threadId, after, ctrl.signal);
        merge(batch);
      } catch (err) {
        if (!stopped && !(err instanceof Error && err.name === 'AbortError')) {
          setChatError(errorText(err));
        }
      }
    };

    const unsub = api.subscribe(
      projectId,
      () => {
        void catchup();
        onChanged();
      },
      status => { if (status !== 'unauthorized') void catchup(); },
      {
        threadId,
        after: 0,
        onEvent: ev => {
          merge([ev]);
          void catchup();
        },
      },
    );
    void catchup();
    const timer = window.setInterval(() => { void catchup(); }, 4000);
    return () => {
      stopped = true;
      ctrl.abort();
      window.clearInterval(timer);
      unsub();
    };
  }, [api, projectId, session.thread_id, onChanged]);

  const docProposals = useMemo(
    () => (docPath ? proposals.filter(p => p.path === docPath) : []),
    [proposals, docPath],
  );
  const pendingDocProposals = useMemo(
    () => docProposals.filter(p => p.status === 'proposed'),
    [docProposals],
  );
  const dirty = note ? bodyDraft !== splitFrontmatter(note.text).body : false;

  async function handleSaveDoc() {
    if (!note) return;
    setSavingDoc(true);
    setDocError(null);
    try {
      const nextFull = replaceNoteBody(note.text, bodyDraft);
      const updated = await api.writeNote(note.path, nextFull, note.hash);
      setNote(updated);
      setBodyDraft(splitFrontmatter(updated.text).body);
      onChanged();
    } catch (err) {
      setDocError(err instanceof Error ? err.message : 'Failed to save document');
    } finally {
      setSavingDoc(false);
    }
  }

  async function handleApplyChange(id: string) {
    setChangeBusy(id);
    setDocError(null);
    try {
      await api.applyNoteChange(id);
      if (docPath) {
        const fresh = await api.readNote(docPath);
        setNote(fresh);
        setBodyDraft(splitFrontmatter(fresh.text).body);
      }
      onChanged();
    } catch (err) {
      setDocError(err instanceof Error ? err.message : 'Failed to apply change');
    } finally {
      setChangeBusy(null);
    }
  }

  async function handleUndoChange(id: string) {
    setChangeBusy(id);
    setDocError(null);
    try {
      const rev = await api.revertNoteChange(id);
      await api.applyNoteChange(rev.id);
      if (docPath) {
        const fresh = await api.readNote(docPath);
        setNote(fresh);
        setBodyDraft(splitFrontmatter(fresh.text).body);
      }
      onChanged();
    } catch (err) {
      setDocError(err instanceof Error ? err.message : 'Failed to revert change');
    } finally {
      setChangeBusy(null);
    }
  }

  async function handleToggleStatus() {
    setBusy(true);
    setChatError(null);
    try {
      const updated = await api.patchMaintenanceSession(projectId, session.id, {
        expected_revision: session.revision,
        status: session.status === 'open' ? 'closed' : 'open',
      });
      onSessionUpdated(updated);
    } catch (err) {
      setChatError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleCompileAndSend(previewOnly: boolean) {
    if (!selectedAgent) {
      setChatError(t('settings.agentsEmptyTitle'));
      return;
    }
    const text = draft.trim() || (previewOnly ? t('collab.previewContext') : '');
    if (!text) return;
    setBusy(true);
    setChatError(null);
    try {
      const snap = await api.compileMaintenanceContext(projectId, {
        session_id: session.id,
        message: text,
        agent: selectedAgent,
      });
      setSnapshot(snap);
      if (previewOnly) {
        setPreviewOpen(true);
        return;
      }
      await api.startTurn(projectId, session.thread_id, {
        snapshot_id: snap.id,
        request_key: makeKey(),
      });
      setDraft('');
      onChanged();
    } catch (err) {
      setChatError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const turns = useMemo(() => projectAcpTurns(events), [events]);
  const activeTurn = useMemo(() => turns.find(turn => isActive(turn.status)) ?? null, [turns]);
  const linkedCard = useMemo(() => cards.find(c => c.path === docPath) ?? null, [cards, docPath]);

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-[var(--border-subtle)] overflow-hidden lg:grid-cols-2 lg:divide-x lg:divide-y-0">
      {/* Left Pane: Human Editable Document */}
      <section className="flex min-h-0 flex-col overflow-hidden bg-[var(--bg-surface)]">
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4">
          <div className="flex min-w-0 items-center gap-2">
            <FileText className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" strokeWidth={1.6} />
            {linkedCard ? (
              <span className="truncate text-sm font-medium text-[var(--ink-primary)]">
                {linkedCard.frontmatter.title}
              </span>
            ) : docPath ? (
              <span className="truncate font-mono-num text-xs text-[var(--ink-secondary)]">{docPath}</span>
            ) : (
              <select
                value={docPath}
                onChange={e => setDocPath(e.target.value)}
                className="h-7 max-w-[220px] rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-xs"
              >
                <option value="">{t('collab.pickDoc')}</option>
                {cards.filter(c => !c.cross_project).map(c => (
                  <option key={c.path} value={c.path}>{c.frontmatter.title}</option>
                ))}
              </select>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {docPath && (
              <Popover>
                <PopoverTrigger asChild>
                  <Button size="sm" variant="ghost">
                    <History className="h-3.5 w-3.5" />
                    <span>{t('block.history')}</span>
                    {docProposals.length > 0 && (
                      <span className="font-mono-num text-xs text-[var(--ink-muted)]">({docProposals.length})</span>
                    )}
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="end" className="w-96 max-h-96 overflow-y-auto space-y-2.5 text-xs">
                  <div className="font-medium text-[var(--ink-secondary)]">{t('block.recentChanges')}</div>
                  {docProposals.length === 0 ? (
                    <p className="py-3 text-center text-[var(--ink-muted)]">{t('block.noChanges')}</p>
                  ) : (
                    docProposals.map(p => (
                      <div key={p.id} className="overflow-hidden rounded-xl border border-[var(--border-subtle)]">
                        <div className="flex items-center justify-between gap-2 bg-[var(--bg-subtle)] px-3 py-2">
                          <Badge variant={p.status === 'applied' ? 'ok' : p.status === 'proposed' ? 'warn' : 'neutral'}>
                            {p.status === 'applied' ? t('changes.status.applied') : p.status === 'proposed' ? t('changes.status.proposed') : t('changes.status.rejected')}
                          </Badge>
                          <div className="flex items-center gap-1">
                            {p.status === 'proposed' && (
                              <Button size="sm" disabled={changeBusy === p.id} onClick={() => void handleApplyChange(p.id)}>
                                <Check className="h-3 w-3" />{t('block.applyChange')}
                              </Button>
                            )}
                            {p.status === 'applied' && (
                              <Button size="sm" variant="outline" disabled={changeBusy === p.id} onClick={() => void handleUndoChange(p.id)}>
                                <RotateCcw className="h-3 w-3" />{t('block.undoChange')}
                              </Button>
                            )}
                          </div>
                        </div>
                        <DiffView diff={p.diff} />
                      </div>
                    ))
                  )}
                </PopoverContent>
              </Popover>
            )}

            {dirty && (
              <Button size="sm" disabled={savingDoc} onClick={() => void handleSaveDoc()}>
                <Save className="h-3.5 w-3.5" />
                <span>{savingDoc ? t('common.saving') : t('common.save')}</span>
              </Button>
            )}

            {note && (
              <Tabs value={docMode} onValueChange={v => setDocMode(v as 'edit' | 'preview')}>
                <TabsList>
                  <TabsTrigger value="edit">{t('block.editMarkdown')}</TabsTrigger>
                  <TabsTrigger value="preview">{t('block.previewMarkdown')}</TabsTrigger>
                </TabsList>
              </Tabs>
            )}
          </div>
        </div>

        {docError && (
          <div className="px-4 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
            {docError}
          </div>
        )}

        {/* Inline Agent Update Banner */}
        {pendingDocProposals.length > 0 && (
          <div className="border-b border-[var(--border-subtle)] bg-[var(--accent-soft)] px-4 py-2.5 text-xs space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-[var(--accent)]">
                {t('block.agentUpdatedBanner')} ({pendingDocProposals.length})
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={changeBusy === pendingDocProposals[0].id}
                  onClick={() => void api.rejectNoteChange(pendingDocProposals[0].id).then(onChanged)}
                >
                  <X className="h-3.5 w-3.5" />{t('changes.dismiss')}
                </Button>
                <Button
                  size="sm"
                  disabled={changeBusy === pendingDocProposals[0].id}
                  onClick={() => void handleApplyChange(pendingDocProposals[0].id)}
                >
                  <Check className="h-3.5 w-3.5" />{t('block.applyChange')}
                </Button>
              </div>
            </div>
            <div className="max-h-40 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
              <DiffView diff={pendingDocProposals[0].diff} />
            </div>
          </div>
        )}

        {/* Editable Markdown Canvas */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {!docPath ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-sm text-[var(--ink-muted)]">
              <p>{t('collab.noLinkedDoc')}</p>
            </div>
          ) : !note ? (
            <div className="p-6">
              <div className="h-32 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
            </div>
          ) : docMode === 'edit' ? (
            <textarea
              value={bodyDraft}
              onChange={e => setBodyDraft(e.target.value)}
              onKeyDown={e => {
                if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                  e.preventDefault();
                  if (dirty && !savingDoc) void handleSaveDoc();
                }
              }}
              placeholder={t('block.markdownPlaceholder')}
              className="h-full w-full flex-1 resize-none bg-transparent px-7 py-6 text-sm leading-relaxed text-[var(--ink-primary)] focus:outline-none"
            />
          ) : (
            <div className="flex-1 overflow-y-auto px-7 py-6">
              {bodyDraft.trim() ? (
                <MarkdownView content={bodyDraft} className="mx-auto max-w-[68ch]" onVisLink={onVisLink} />
              ) : (
                <p className="text-sm text-[var(--ink-muted)]">{t('block.emptyBody')}</p>
              )}
            </div>
          )}
        </div>
      </section>

      {/* Right Pane: Live Agent Conversation */}
      <section className="flex min-h-0 flex-col overflow-hidden bg-[var(--bg-canvas)]">
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 text-xs">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-sm font-medium text-[var(--ink-primary)]">{session.title}</span>
            <Badge variant={session.status === 'open' ? 'ok' : 'neutral'}>{session.status}</Badge>
          </div>
          <Button size="sm" variant="outline" disabled={busy || Boolean(activeTurn)} onClick={() => void handleToggleStatus()}>
            {session.status === 'open' ? t('collab.closeSession') : t('collab.reopenSession')}
          </Button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-5">
          <AcpTurnThread
            turns={turns}
            onPermission={async (pid, opt) => {
              await api.decidePermission(projectId, session.thread_id, pid, opt);
            }}
            onVisLink={onVisLink}
            emptyTitle={t('collab.emptyTitle')}
            emptySubtitle={t('collab.emptySubtitle')}
          />
        </div>

        <div className="shrink-0 px-5 pb-4 pt-2">
          {chatError && (
            <div className="mb-2 rounded-xl px-3.5 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
              {chatError}
            </div>
          )}
          <div className="space-y-2 rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-3" style={{ boxShadow: 'var(--shadow-card)' }}>
            <textarea
              rows={2}
              disabled={session.status !== 'open'}
              value={draft}
              onChange={e => setDraft(e.target.value)}
              placeholder={session.status === 'open' ? t('collab.composerPlaceholder') : t('collab.closedPlaceholder')}
              className="w-full resize-none bg-transparent px-1 text-sm focus:outline-none disabled:opacity-50"
            />
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Button type="button" size="sm" variant="ghost" disabled={busy || session.status !== 'open' || !selectedAgent} onClick={() => void handleCompileAndSend(true)}>
                  <Eye className="h-3.5 w-3.5" />{t('collab.previewContext')}
                </Button>
                {agents.length > 0 && (
                  <select
                    value={selectedAgent}
                    onChange={e => setSelectedAgent(e.target.value)}
                    className="h-7 rounded-lg bg-transparent px-2 text-xs text-[var(--ink-secondary)]"
                  >
                    {agents.map(a => (
                      <option key={a.id} value={a.id} disabled={!a.enabled || !a.available}>
                        {a.label}{!a.available ? ` (${t('settings.agentUnavailable')})` : ''}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              {activeTurn ? (
                <Button size="icon" variant="destructive" onClick={() => void api.cancelTurn(projectId, session.thread_id, activeTurn.id)}>
                  <Square className="h-3.5 w-3.5 fill-current" />
                </Button>
              ) : (
                <Button
                  size="icon"
                  disabled={busy || session.status !== 'open' || !draft.trim() || !selectedAgent}
                  onClick={() => void handleCompileAndSend(false)}
                >
                  <ArrowUp className="h-4 w-4" />
                </Button>
              )}
            </div>
          </div>
        </div>
      </section>

      <Dialog open={previewOpen && snapshot !== null} onOpenChange={setPreviewOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t('collab.contextTitle')}</DialogTitle>
            <DialogDescription className="font-mono-num">
              snapshot {snapshot?.id} · sha256 {snapshot?.payload.prompt_hash.slice(0, 14)}
            </DialogDescription>
          </DialogHeader>
          <div className="flex-1 overflow-y-auto p-6">
            <pre className="whitespace-pre-wrap rounded-xl border border-[var(--border-subtle)] bg-[var(--code-bg)] p-4 font-mono-num text-xs leading-relaxed">
              {snapshot?.payload.prompt}
            </pre>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
