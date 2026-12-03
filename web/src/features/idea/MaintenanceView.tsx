import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Bot, Eye, Plus, Square } from 'lucide-react';
import type {
  AgentProfile, Api, ContextSnapshot, IdeaCard, MaintenanceSession, ThreadEvent,
} from '../../lib/api';
import { projectAcpTurns } from '../../lib/acpTurns';
import { contiguousSeq, errorText, isActive, reconcileEvents } from '../../lib/researchState';
import { cn } from '../../lib/cn';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { AcpTurnThread } from '../research/AcpTurnThread';

interface MaintenanceViewProps {
  api: Api;
  projectId: string;
  cards: IdeaCard[];
  initialIdeaPath?: string | null;
  onChanged: () => void;
  onVisLink: (href: string) => void;
}

function makeKey(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `maint_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function MaintenanceView({
  api,
  projectId,
  cards,
  initialIdeaPath = null,
  onChanged,
  onVisLink,
}: MaintenanceViewProps) {
  const [sessions, setSessions] = useState<MaintenanceSession[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [selectedAgent, setSelectedAgent] = useState('');
  const [events, setEvents] = useState<ThreadEvent[]>([]);
  const [draft, setDraft] = useState('');
  const [snapshot, setSnapshot] = useState<ContextSnapshot | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Create session form
  const [newTitle, setNewTitle] = useState('研究进度整理与笔记维护');
  const [newIdeaPath, setNewIdeaPath] = useState<string>(initialIdeaPath ?? '');
  const eventsRef = useRef<ThreadEvent[]>([]);

  useEffect(() => {
    if (initialIdeaPath) setNewIdeaPath(initialIdeaPath);
  }, [initialIdeaPath]);

  async function reloadSessions(signal?: AbortSignal) {
    try {
      const list = await api.maintenanceSessions(projectId, signal);
      setSessions(list);
      if (list.length > 0 && !selectedId) {
        setSelectedId(list[0].id);
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      setError(errorText(err));
    }
  }

  useEffect(() => {
    const ctrl = new AbortController();
    void reloadSessions(ctrl.signal);
    api
      .agents(ctrl.signal)
      .then(list => {
        setAgents(list);
        const ready = list.find(a => a.enabled && a.available) ?? list[0];
        if (ready) setSelectedAgent(prev => prev || ready.id);
      })
      .catch(() => { /* optional */ });
    return () => ctrl.abort();
  }, [api, projectId]);

  const activeSession = useMemo(
    () => sessions.find(s => s.id === selectedId) ?? null,
    [sessions, selectedId],
  );

  // Subscribe & catch-up events for active maintenance thread
  useEffect(() => {
    const threadId = activeSession?.thread_id;
    if (!threadId) {
      eventsRef.current = [];
      setEvents([]);
      return;
    }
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
          setError(errorText(err));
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
    const timer = setInterval(() => { void catchup(); }, 4000);
    return () => {
      stopped = true;
      ctrl.abort();
      clearInterval(timer);
      unsub();
    };
  }, [api, projectId, activeSession?.thread_id, onChanged]);

  async function handleCreateSession(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const created = await api.createMaintenanceSession(projectId, {
        title: newTitle.trim() || '研究维护会话',
        idea_path: newIdeaPath || null,
      });
      setSessions(prev => [created, ...prev]);
      setSelectedId(created.id);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleStatus(session: MaintenanceSession) {
    setBusy(true);
    setError(null);
    try {
      const updated = await api.patchMaintenanceSession(projectId, session.id, {
        expected_revision: session.revision,
        status: session.status === 'open' ? 'closed' : 'open',
      });
      setSessions(prev => prev.map(s => (s.id === updated.id ? updated : s)));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleCompileAndSend(previewOnly: boolean) {
    if (!activeSession || !selectedAgent) {
      setError('请先选择会话并在服务端配置可用的 Agent Profile。');
      return;
    }
    const text = draft.trim() || (previewOnly ? '预览维护上下文' : '');
    if (!text) return;
    setBusy(true);
    setError(null);
    try {
      const snap = await api.compileMaintenanceContext(projectId, {
        session_id: activeSession.id,
        message: text,
        agent: selectedAgent,
      });
      setSnapshot(snap);
      if (previewOnly) {
        setPreviewOpen(true);
        return;
      }
      await api.startTurn(projectId, activeSession.thread_id, {
        snapshot_id: snap.id,
        request_key: makeKey(),
      });
      setDraft('');
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const turns = useMemo(() => projectAcpTurns(events), [events]);
  const activeTurn = useMemo(() => turns.find(t => isActive(t.status)) ?? null, [turns]);

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Left: Sessions List + New Session */}
      <aside className="flex w-72 shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <form onSubmit={handleCreateSession} className="space-y-2 border-b border-[var(--border-subtle)] p-3 text-xs">
          <div className="flex items-center gap-1.5 font-medium text-[var(--ink-secondary)]">
            <Bot className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span>新建 Agent 维护会话</span>
          </div>
          <Input
            value={newTitle}
            onChange={e => setNewTitle(e.target.value)}
            placeholder="会话主题…"
            className="h-8 text-xs"
          />
          <select
            value={newIdeaPath}
            onChange={e => setNewIdeaPath(e.target.value)}
            className="h-8 w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-xs"
          >
            <option value="">整个项目范围</option>
            {cards.filter(c => !c.cross_project).map(c => (
              <option key={c.path} value={c.path}>{c.frontmatter.title}</option>
            ))}
          </select>
          <Button type="submit" size="sm" disabled={busy} className="w-full">
            <Plus className="h-3.5 w-3.5" />创建维护会话
          </Button>
        </form>

        <div className="flex-1 space-y-1 overflow-y-auto p-2">
          {sessions.length === 0 ? (
            <p className="px-2 py-6 text-center text-xs text-[var(--ink-muted)]">暂无维护会话</p>
          ) : (
            sessions.map(s => (
              <button
                key={s.id}
                type="button"
                onClick={() => setSelectedId(s.id)}
                className={cn(
                  'flex w-full flex-col gap-1 rounded-lg px-3 py-2 text-left text-xs transition-colors cursor-pointer',
                  selectedId === s.id
                    ? 'bg-[var(--bg-subtle)] text-[var(--ink-primary)]'
                    : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]',
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium">{s.title}</span>
                  <Badge variant={s.status === 'open' ? 'ok' : 'neutral'}>{s.status}</Badge>
                </div>
                {s.idea_path && (
                  <span className="truncate font-mono-num text-[11px] text-[var(--ink-muted)]">{s.idea_path}</span>
                )}
              </button>
            ))
          )}
        </div>
      </aside>

      {/* Right: Maintenance Conversation */}
      <section className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
        {activeSession ? (
          <>
            <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-6 text-xs">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate text-[13.5px] font-medium">{activeSession.title}</span>
                <span className="font-mono-num text-[var(--ink-muted)]">rev {activeSession.revision}</span>
              </div>
              <Button size="sm" variant="outline" disabled={busy || Boolean(activeTurn)} onClick={() => void handleToggleStatus(activeSession)}>
                {activeSession.status === 'open' ? '关闭会话' : '重新打开'}
              </Button>
            </div>

            <div className="flex-1 overflow-y-auto px-7 py-6">
              <AcpTurnThread
                turns={turns}
                onPermission={async (pid, opt) => {
                  await api.decidePermission(projectId, activeSession.thread_id, pid, opt);
                }}
                onVisLink={onVisLink}
                emptyTitle="让 Agent 帮你整理实验进度与笔记提案"
                emptySubtitle="Agent 只能提交待审核的笔记/卡片属性提案（不直接改写人类正文），完成后请在「待审提案」中审阅 Diff 并应用。"
              />
            </div>

            <div className="shrink-0 px-6 pb-5 pt-2">
              {error && (
                <div className="mb-2 rounded-xl px-3.5 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
                  {error}
                </div>
              )}
              <div className="space-y-2 rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-3" style={{ boxShadow: 'var(--shadow-card)' }}>
                <textarea
                  rows={2}
                  disabled={activeSession.status !== 'open'}
                  value={draft}
                  onChange={e => setDraft(e.target.value)}
                  placeholder={activeSession.status === 'open' ? '例如：汇总当前所有已完成实验的进展，并提出卡片状态更新提案…' : '该维护会话已关闭'}
                  className="w-full resize-none bg-transparent px-1 text-[13.5px] focus:outline-none disabled:opacity-50"
                />
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Button type="button" size="sm" variant="ghost" disabled={busy || activeSession.status !== 'open' || !selectedAgent} onClick={() => void handleCompileAndSend(true)}>
                      <Eye className="h-3.5 w-3.5" />预览上下文
                    </Button>
                    {agents.length > 0 && (
                      <select
                        value={selectedAgent}
                        onChange={e => setSelectedAgent(e.target.value)}
                        className="h-7 rounded-lg bg-transparent px-2 text-xs text-[var(--ink-secondary)]"
                      >
                        {agents.map(a => (
                          <option key={a.id} value={a.id} disabled={!a.enabled || !a.available}>
                            {a.label}{!a.available ? ' (不可用)' : ''}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  {activeTurn ? (
                    <Button size="icon" variant="destructive" onClick={() => void api.cancelTurn(projectId, activeSession.thread_id, activeTurn.id)}>
                      <Square className="h-3.5 w-3.5 fill-current" />
                    </Button>
                  ) : (
                    <Button
                      size="icon"
                      disabled={busy || activeSession.status !== 'open' || !draft.trim() || !selectedAgent}
                      onClick={() => void handleCompileAndSend(false)}
                    >
                      <ArrowUp className="h-4 w-4" />
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center text-sm text-[var(--ink-muted)]">
            在左侧创建或选择一个 Agent 维护会话
          </div>
        )}
      </section>

      <Dialog open={previewOpen && snapshot !== null} onOpenChange={setPreviewOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>维护会话冻结上下文预览</DialogTitle>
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
