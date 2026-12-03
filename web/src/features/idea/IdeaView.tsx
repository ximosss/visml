import { useEffect, useMemo, useState } from 'react';
import {
  Check, FilePlus, FileText, Folder, GitFork, Kanban, List, Plus, RotateCcw,
  Save, Search, ShieldCheck, Sparkles, X,
} from 'lucide-react';
import type {
  Api, IdeaSnapshot, NoteFile, NoteProposal, NoteSearchHit, NoteVerifyResult, RunGroup,
} from '../../lib/api';
import {
  ALL_STAGES, buildThoughtBlocks, PRIMARY_STAGES, STAGE_META, type ThoughtBlock, type ThoughtStage,
} from '../../lib/thoughtBlocks';
import { runColor, shortRunLabel } from '../../lib/colors';
import { cn } from '../../lib/cn';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input, Textarea } from '../../components/ui/input';
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { ThoughtStageGlyph, RunStatusDot } from '../../components/notebook/StatusGlyph';
import { MarkdownView } from '../../components/notebook/MarkdownView';
import { DiffView } from '../../components/notebook/DiffView';
import { ThoughtBlockPeek } from './ThoughtBlockPeek';
import { MaintenanceView } from './MaintenanceView';

interface IdeaViewProps {
  api: Api;
  projectId: string;
  snapshot: IdeaSnapshot | null;
  proposals: NoteProposal[];
  groups: RunGroup[];
  onRefresh: () => void;
  onOpenGroupInRuns: (groupId: string) => void;
  onVisLink: (href: string) => void;
}

export function IdeaView({
  api,
  projectId,
  snapshot,
  proposals,
  groups,
  onRefresh,
  onOpenGroupInRuns,
  onVisLink,
}: IdeaViewProps) {
  const [section, setSection] = useState<'blocks' | 'notes' | 'proposals' | 'maintenance'>('blocks');
  const [blockLayout, setBlockLayout] = useState<'board' | 'list' | 'lineage'>('board');
  const [showArchived, setShowArchived] = useState(false);
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);
  const [draggingCardId, setDraggingCardId] = useState<string | null>(null);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [maintenanceIdeaPath, setMaintenanceIdeaPath] = useState<string | null>(null);

  // Create Thought Block dialog state (PRD I2)
  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newHypothesis, setNewHypothesis] = useState('');
  const [newParent, setNewParent] = useState('');
  const [newTargetSteps, setNewTargetSteps] = useState('');
  const [newGroupIds, setNewGroupIds] = useState<Set<string>>(new Set());
  const [newRunAddress, setNewRunAddress] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Notes tree, editor, search & numeric verification state (PRD I1 & I11)
  const [selectedNotePath, setSelectedNotePath] = useState<string | null>(null);
  const [noteFile, setNoteFile] = useState<NoteFile | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [noteMode, setNoteMode] = useState<'preview' | 'split' | 'source'>('preview');
  const [savingNote, setSavingNote] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [newNoteOpen, setNewNoteOpen] = useState(false);
  const [newNotePath, setNewNotePath] = useState(`projects/${projectId}/notes/note.md`);
  const [noteSearchQuery, setNoteSearchQuery] = useState('');
  const [noteSearchHits, setNoteSearchHits] = useState<NoteSearchHit[] | null>(null);
  const [verifyResult, setVerifyResult] = useState<NoteVerifyResult | null>(null);
  const [verifying, setVerifying] = useState(false);

  // Proposal actions state (apply / reject / revert, PRD I7)
  const [proposalBusy, setProposalBusy] = useState<string | null>(null);
  const [proposalError, setProposalError] = useState<string | null>(null);

  const blocks = useMemo(
    () => buildThoughtBlocks(snapshot?.cards ?? [], proposals),
    [snapshot, proposals],
  );

  const pendingProposals = useMemo(
    () => proposals.filter(p => p.status === 'proposed'),
    [proposals],
  );

  const treeEntries = useMemo(() => snapshot?.files ?? [], [snapshot]);
  const noteFiles = useMemo(() => treeEntries.filter(f => f.kind === 'file'), [treeEntries]);

  const activeBlock = useMemo(
    () => (selectedCardId ? blocks.find(b => b.card.id === selectedCardId) ?? null : null),
    [blocks, selectedCardId],
  );

  useEffect(() => {
    if (section === 'notes' && !selectedNotePath && noteFiles.length > 0) {
      setSelectedNotePath(noteFiles[0].path);
    }
  }, [section, selectedNotePath, noteFiles]);

  // Load selected note content
  useEffect(() => {
    if (section !== 'notes' || !selectedNotePath) return;
    const ctrl = new AbortController();
    setNoteError(null);
    setVerifyResult(null);
    api
      .readNote(selectedNotePath, ctrl.signal)
      .then(file => {
        setNoteFile(file);
        setNoteDraft(file.text);
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setNoteError(err instanceof Error ? err.message : '读取笔记失败');
      });
    return () => ctrl.abort();
  }, [api, section, selectedNotePath, snapshot?.revision]);

  // Full-text note search (GET /notes/search)
  useEffect(() => {
    const q = noteSearchQuery.trim();
    if (section !== 'notes' || !q) {
      setNoteSearchHits(null);
      return;
    }
    const ctrl = new AbortController();
    api
      .searchNotes(projectId, q, 50, ctrl.signal)
      .then(hits => setNoteSearchHits(hits))
      .catch(() => { /* ignore */ });
    return () => ctrl.abort();
  }, [api, projectId, section, noteSearchQuery]);

  async function handleCreateBlock(event: React.FormEvent) {
    event.preventDefault();
    if (!newTitle.trim()) return;
    setCreating(true);
    setCreateError(null);
    try {
      const parsedSteps = newTargetSteps.trim() ? Number(newTargetSteps.trim()) : null;
      const groupAddresses = [...newGroupIds].map(gid => `vis://${projectId}/group/${encodeURIComponent(gid)}`);
      const created = await api.createIdea(projectId, {
        title: newTitle.trim(),
        hypothesis: newHypothesis.trim() || '',
        parent: newParent || null,
        groups: groupAddresses,
        runs: newRunAddress.trim() ? [newRunAddress.trim()] : [],
        target_steps: parsedSteps !== null && Number.isInteger(parsedSteps) && parsedSteps > 0 ? parsedSteps : null,
      });
      setCreateOpen(false);
      setNewTitle('');
      setNewHypothesis('');
      setNewParent('');
      setNewTargetSteps('');
      setNewGroupIds(new Set());
      setNewRunAddress('');
      onRefresh();
      const createdId = created.id ?? created.frontmatter?.id;
      if (createdId) setSelectedCardId(createdId);
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : '创建思维块失败');
    } finally {
      setCreating(false);
    }
  }

  async function handleDropOnStage(stage: ThoughtStage) {
    if (!draggingCardId) return;
    const block = blocks.find(b => b.card.id === draggingCardId);
    setDraggingCardId(null);
    if (!block) return;
    const nextStatus = STAGE_META[stage].backendStatus;
    if (block.card.frontmatter.status === nextStatus) return;
    setBoardError(null);
    try {
      await api.setIdeaStatus(block.card.path, nextStatus, block.card.hash);
      onRefresh();
    } catch (err) {
      setBoardError(err instanceof Error ? err.message : '拖拽更新状态失败');
    }
  }

  async function handleSaveNote() {
    if (!noteFile) return;
    setSavingNote(true);
    setNoteError(null);
    try {
      const updated = await api.writeNote(noteFile.path, noteDraft, noteFile.hash);
      setNoteFile(updated);
      onRefresh();
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSavingNote(false);
    }
  }

  async function handleCreateNewNote(event: React.FormEvent) {
    event.preventDefault();
    const path = newNotePath.trim();
    if (!path) return;
    setSavingNote(true);
    setNoteError(null);
    try {
      const created = await api.writeNote(path, `# ${path.split('/').pop()?.replace(/\.md$/, '') ?? '笔记'}\n\n`, null);
      setNewNoteOpen(false);
      setSelectedNotePath(created.path);
      setNoteFile(created);
      setNoteDraft(created.text);
      onRefresh();
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : '新建笔记失败');
    } finally {
      setSavingNote(false);
    }
  }

  async function handleVerifyNote() {
    if (!noteFile) return;
    setVerifying(true);
    setNoteError(null);
    try {
      const res = await api.verifyNote(projectId, noteFile.path);
      setVerifyResult(res);
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : '核验笔记数字失败');
    } finally {
      setVerifying(false);
    }
  }

  async function handleProposalAction(id: string, action: 'apply' | 'reject' | 'revert') {
    setProposalBusy(id);
    setProposalError(null);
    try {
      if (action === 'apply') await api.applyNoteChange(id);
      else if (action === 'reject') await api.rejectNoteChange(id);
      else await api.revertNoteChange(id);
      onRefresh();
    } catch (err) {
      setProposalError(err instanceof Error ? err.message : '处理提案失败');
    } finally {
      setProposalBusy(null);
    }
  }

  const stagesToDisplay: ThoughtStage[] = showArchived ? ALL_STAGES : PRIMARY_STAGES;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Quiet Sub-Header */}
      <div className="flex h-11 shrink-0 items-center justify-between gap-4 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-6">
        <div className="flex items-center gap-4">
          <Tabs value={section} onValueChange={v => setSection(v as 'blocks' | 'notes' | 'proposals' | 'maintenance')}>
            <TabsList>
              <TabsTrigger value="blocks">思维块 ({blocks.length})</TabsTrigger>
              <TabsTrigger value="notes">笔记 ({noteFiles.length})</TabsTrigger>
              <TabsTrigger value="proposals">
                <span>待审提案</span>
                {pendingProposals.length > 0 && (
                  <span
                    className="ml-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 font-mono-num text-[11px]"
                    style={{ background: 'var(--status-warn-soft)', color: 'var(--status-warn)' }}
                  >
                    {pendingProposals.length}
                  </span>
                )}
              </TabsTrigger>
              <TabsTrigger value="maintenance">Agent 维护</TabsTrigger>
            </TabsList>
          </Tabs>

          {section === 'blocks' && (
            <div className="flex items-center gap-1 border-l border-[var(--border-subtle)] pl-4">
              {([
                ['board', Kanban, '看板'],
                ['list', List, '列表'],
                ['lineage', GitFork, '谱系与孤立 Run'],
              ] as const).map(([key, Icon, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setBlockLayout(key)}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs transition-colors cursor-pointer',
                    blockLayout === key
                      ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]'
                      : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  <Icon className="h-3.5 w-3.5" strokeWidth={1.6} />
                  <span>{label}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2">
          {section === 'blocks' && blockLayout === 'board' && (
            <Button variant="ghost" size="sm" onClick={() => setShowArchived(s => !s)}>
              {showArchived ? '隐藏搁置列' : '显示搁置'}
            </Button>
          )}
          <Button size="sm" onClick={() => { setNewRunAddress(''); setCreateOpen(true); }}>
            <Plus className="h-3.5 w-3.5" strokeWidth={1.7} />
            <span>新建思维块</span>
          </Button>
        </div>
      </div>

      {/* SECTION 1: THOUGHT BLOCKS (Drag-and-drop Kanban + List + Full Lineage) */}
      {section === 'blocks' && (
        <div className="flex-1 overflow-y-auto px-6 py-6">
          {boardError && (
            <div className="mx-auto mb-4 max-w-7xl rounded-xl px-4 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
              {boardError}
            </div>
          )}

          {blockLayout === 'board' && (
            <div className={cn('mx-auto grid max-w-7xl items-start gap-5', showArchived ? 'grid-cols-1 md:grid-cols-3 xl:grid-cols-5' : 'grid-cols-1 md:grid-cols-2 xl:grid-cols-4')}>
              {stagesToDisplay.map(stage => {
                const items = blocks.filter(b => b.stage === stage);
                const meta = STAGE_META[stage];
                return (
                  <div
                    key={stage}
                    onDragOver={e => e.preventDefault()}
                    onDrop={() => void handleDropOnStage(stage)}
                    className="space-y-3 rounded-xl p-1"
                  >
                    <div className="flex items-center justify-between px-1" title={meta.description}>
                      <div className="flex items-center gap-2">
                        <ThoughtStageGlyph stage={stage} size={14} />
                        <span className="text-[13px] font-medium text-[var(--ink-primary)]">{meta.label}</span>
                        <span className="font-mono-num text-xs text-[var(--ink-muted)]">{items.length}</span>
                      </div>
                    </div>

                    <div className="min-h-[80px] space-y-2.5">
                      {items.length === 0 ? (
                        <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-6 text-center text-xs text-[var(--ink-muted)]">
                          {stage === 'review' ? '暂无待验收项' : '可拖入思维块'}
                        </div>
                      ) : (
                        items.map(block => (
                          <ThoughtCard
                            key={block.card.id}
                            block={block}
                            onDragStart={() => setDraggingCardId(block.card.id)}
                            onClick={() => setSelectedCardId(block.card.id)}
                          />
                        ))
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {blockLayout === 'list' && (
            <div className="mx-auto max-w-4xl space-y-6">
              {(['review', 'active', 'backlog', 'concluded', 'archived'] as ThoughtStage[]).map(stage => {
                const items = blocks.filter(b => b.stage === stage);
                if (items.length === 0) return null;
                const meta = STAGE_META[stage];
                return (
                  <div key={stage} className="space-y-2">
                    <div className="flex items-center gap-2 px-1">
                      <ThoughtStageGlyph stage={stage} size={14} />
                      <span className="text-xs font-medium text-[var(--ink-secondary)]">{meta.label}</span>
                      <span className="font-mono-num text-xs text-[var(--ink-muted)]">{items.length}</span>
                    </div>
                    <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]" style={{ boxShadow: 'var(--shadow-card)' }}>
                      {items.map(block => (
                        <button
                          key={block.card.id}
                          type="button"
                          onClick={() => setSelectedCardId(block.card.id)}
                          className="flex w-full items-center justify-between gap-4 px-4 py-3 text-left transition-colors hover:bg-[var(--bg-hover)]/65 cursor-pointer"
                        >
                          <div className="flex min-w-0 items-center gap-3">
                            <ThoughtStageGlyph stage={block.stage} size={14} />
                            <span className="shrink-0 font-mono-num text-xs text-[var(--ink-muted)]">{block.code}</span>
                            <span className="truncate text-[14px] font-medium text-[var(--ink-primary)]">
                              {block.card.frontmatter.title}
                            </span>
                            {block.card.cross_project && (
                              <Badge variant="neutral">{block.card.source_project}</Badge>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-3">
                            {block.card.progress.fraction !== null && (
                              <span className="font-mono-num text-xs text-[var(--ink-secondary)]">
                                {Math.round(block.card.progress.fraction * 100)}%
                              </span>
                            )}
                            {block.card.runs.length > 0 && (
                              <div className="flex items-center -space-x-1">
                                {block.card.runs.slice(0, 4).map((r, i) => (
                                  <span
                                    key={r.address}
                                    className="h-2.5 w-2.5 rounded-full ring-2 ring-[var(--bg-surface)]"
                                    style={{ background: runColor(r.id, i) }}
                                  />
                                ))}
                              </div>
                            )}
                            {block.pendingProposals.length > 0 && (
                              <Badge variant="warn">{block.pendingProposals.length} 提案</Badge>
                            )}
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
              {blocks.length === 0 && <EmptyBlocks onCreate={() => setCreateOpen(true)} />}
            </div>
          )}

          {blockLayout === 'lineage' && (
            <div className="mx-auto max-w-4xl space-y-8">
              <section className="space-y-3">
                <h2 className="text-xs font-medium text-[var(--ink-muted)]">思维块谱系（展开到关联 Run 组与 Run）</h2>
                {blocks.length === 0 ? (
                  <EmptyBlocks onCreate={() => setCreateOpen(true)} />
                ) : (
                  <div className="space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5" style={{ boxShadow: 'var(--shadow-card)' }}>
                    {blocks
                      .filter(b => !b.card.frontmatter.parent || !blocks.some(p => p.card.id === b.card.frontmatter.parent))
                      .map(root => (
                        <LineageBranch
                          key={root.card.id}
                          block={root}
                          allBlocks={blocks}
                          depth={0}
                          onSelect={id => setSelectedCardId(id)}
                          onVisLink={onVisLink}
                        />
                      ))}
                  </div>
                )}
              </section>

              {/* Orphan Runs Triage */}
              <section className="space-y-3">
                <h2 className="text-xs font-medium text-[var(--ink-muted)]">
                  未归属任何思维块的孤立 Run ({snapshot?.lineage.orphan_runs.length ?? 0})
                </h2>
                {(snapshot?.lineage.orphan_runs.length ?? 0) === 0 ? (
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-6 text-center text-xs text-[var(--ink-muted)]">
                    所有实验都已归入对应思维块
                  </div>
                ) : (
                  <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]" style={{ boxShadow: 'var(--shadow-card)' }}>
                    {(snapshot?.lineage.orphan_runs ?? []).map((run, idx) => (
                      <div key={run.id} className="flex items-center justify-between gap-4 px-4 py-3">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: runColor(run.id, idx) }} />
                          <span className="truncate text-[13.5px] font-medium">{shortRunLabel(run.name, run.id)}</span>
                          <RunStatusDot status={run.status} />
                          <span className="font-mono-num text-xs text-[var(--ink-muted)]">step {run.last_step ?? 0}</span>
                        </div>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setNewTitle(run.name || run.id);
                            setNewRunAddress(`vis://${projectId}/run/${encodeURIComponent(run.id)}`);
                            setCreateOpen(true);
                          }}
                        >
                          转为思维块
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          )}
        </div>
      )}

      {/* SECTION 2: EDITORIAL MARKDOWN NOTES (Directory Tree + New Note + Search + Numeric Verify) */}
      {section === 'notes' && (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <aside className="flex w-64 shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            <div className="space-y-2 border-b border-[var(--border-subtle)] p-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-[var(--ink-muted)]">笔记目录树</span>
                <Button size="icon-sm" variant="ghost" onClick={() => setNewNoteOpen(true)} title="新建笔记">
                  <FilePlus className="h-3.5 w-3.5" />
                </Button>
              </div>
              <div className="flex items-center gap-1.5 rounded-lg border border-[var(--border-default)] px-2 py-1 text-xs">
                <Search className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
                <input
                  type="text"
                  value={noteSearchQuery}
                  onChange={e => setNoteSearchQuery(e.target.value)}
                  placeholder="全文搜索笔记…"
                  className="w-full bg-transparent text-xs focus:outline-none"
                />
                {noteSearchQuery && (
                  <button type="button" onClick={() => setNoteSearchQuery('')} className="cursor-pointer">
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-2">
              {noteSearchHits ? (
                noteSearchHits.length === 0 ? (
                  <p className="px-2 py-4 text-xs text-[var(--ink-muted)]">没有匹配内容</p>
                ) : (
                  <div className="space-y-1.5">
                    {noteSearchHits.map(hit => (
                      <button
                        key={hit.path}
                        type="button"
                        onClick={() => setSelectedNotePath(hit.path)}
                        className="w-full rounded-lg border border-[var(--border-subtle)] p-2 text-left text-xs hover:bg-[var(--bg-hover)] cursor-pointer"
                      >
                        <div className="truncate font-mono-num font-medium">{hit.path}</div>
                        {hit.matching_lines[0] && (
                          <div className="mt-0.5 truncate text-[11px] text-[var(--ink-muted)]">
                            L{hit.matching_lines[0].line}: {hit.matching_lines[0].text}
                          </div>
                        )}
                      </button>
                    ))}
                  </div>
                )
              ) : treeEntries.length === 0 ? (
                <p className="px-2 py-4 text-xs text-[var(--ink-muted)]">暂无 Markdown 文件</p>
              ) : (
                <div className="space-y-0.5">
                  {treeEntries.map(entry => {
                    const parts = entry.path.split('/');
                    const depth = Math.max(0, parts.length - 1);
                    const name = parts[parts.length - 1] ?? entry.path;
                    if (entry.kind === 'directory') {
                      return (
                        <div
                          key={entry.path}
                          style={{ paddingLeft: 8 + depth * 12 }}
                          className="flex items-center gap-1.5 py-1 text-[12px] font-medium text-[var(--ink-muted)]"
                        >
                          <Folder className="h-3.5 w-3.5 shrink-0 opacity-60" />
                          <span className="truncate">{name}</span>
                        </div>
                      );
                    }
                    const active = selectedNotePath === entry.path;
                    return (
                      <button
                        key={entry.path}
                        type="button"
                        onClick={() => setSelectedNotePath(entry.path)}
                        style={{ paddingLeft: 8 + depth * 12 }}
                        className={cn(
                          'flex w-full items-center gap-2 rounded-lg py-1.5 pr-2 text-left text-[13px] transition-colors cursor-pointer',
                          active
                            ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]'
                            : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                        )}
                        title={entry.path}
                      >
                        <FileText className="h-3.5 w-3.5 shrink-0 opacity-60" strokeWidth={1.6} />
                        <span className="truncate">{name}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </aside>

          <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
            {noteFile ? (
              <>
                <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-6">
                  <span className="truncate font-mono-num text-xs text-[var(--ink-secondary)]">{noteFile.path}</span>
                  <div className="flex items-center gap-2">
                    <Button size="sm" variant="outline" disabled={verifying} onClick={() => void handleVerifyNote()}>
                      <ShieldCheck className="h-3.5 w-3.5" />
                      <span>{verifying ? '核验中…' : '核验文中数字'}</span>
                    </Button>
                    {noteDraft !== noteFile.text && (
                      <Button size="sm" disabled={savingNote} onClick={handleSaveNote}>
                        <Save className="h-3.5 w-3.5" />{savingNote ? '保存中…' : '保存更改'}
                      </Button>
                    )}
                    <Tabs value={noteMode} onValueChange={v => setNoteMode(v as 'preview' | 'split' | 'source')}>
                      <TabsList>
                        <TabsTrigger value="preview">预览</TabsTrigger>
                        <TabsTrigger value="split">分栏</TabsTrigger>
                        <TabsTrigger value="source">源码</TabsTrigger>
                      </TabsList>
                    </Tabs>
                  </div>
                </div>

                {noteError && (
                  <div className="px-6 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
                    {noteError}
                  </div>
                )}

                {/* Numeric Verification Report Banner (PRD I11) */}
                {verifyResult && (
                  <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-6 py-3 text-xs space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="font-medium">
                        数字核验结果（共检查 {verifyResult.results.length} 处带 vis:// 地址的数字）
                      </span>
                      <button type="button" onClick={() => setVerifyResult(null)} className="cursor-pointer"><X className="h-3.5 w-3.5" /></button>
                    </div>
                    {verifyResult.results.length === 0 ? (
                      <div className="text-[var(--ink-muted)]">本文未包含可自动比对的内联 vis:// 数值链接。</div>
                    ) : (
                      <div className="space-y-1">
                        {verifyResult.results.map((r, i) => (
                          <div key={i} className="flex flex-wrap items-center justify-between gap-2 font-mono-num">
                            <span className="truncate">{r.address}</span>
                            <div className="flex items-center gap-2">
                              <Badge variant={r.status === 'match' ? 'ok' : r.status === 'mismatch' ? 'err' : 'warn'}>
                                {r.status}
                              </Badge>
                              <span>expected={String(r.expected)} actual={String(r.actual)}</span>
                              {r.reason && <span className="text-[var(--ink-muted)]">({r.reason})</span>}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                <div className={cn('min-h-0 flex-1 overflow-hidden grid', noteMode === 'split' ? 'grid-cols-2 divide-x divide-[var(--border-subtle)]' : 'grid-cols-1')}>
                  {noteMode !== 'source' && (
                    <div className="overflow-y-auto bg-[var(--bg-surface)] px-10 py-8">
                      <MarkdownView content={noteDraft} className="mx-auto max-w-[68ch]" onVisLink={onVisLink} />
                    </div>
                  )}
                  {noteMode !== 'preview' && (
                    <textarea
                      value={noteDraft}
                      onChange={e => setNoteDraft(e.target.value)}
                      className="h-full w-full resize-none bg-[var(--code-bg)] p-6 font-mono-num text-[13px] leading-relaxed text-[var(--ink-primary)] focus:outline-none"
                    />
                  )}
                </div>
              </>
            ) : (
              <div className="flex flex-1 items-center justify-center text-sm text-[var(--ink-muted)]">
                选择左侧 Markdown 文件阅读，或点击「新建笔记」开始记录
              </div>
            )}
          </section>
        </div>
      )}

      {/* SECTION 3: AGENT NOTE PROPOSALS (Diff Approval + Revert Studio, PRD I7) */}
      {section === 'proposals' && (
        <div className="flex-1 overflow-y-auto px-6 py-8">
          <div className="mx-auto max-w-3xl space-y-5">
            <div className="space-y-1">
              <h2 className="text-base font-semibold">Agent 笔记提案</h2>
              <p className="text-xs text-[var(--ink-muted)]">
                Agent 仅提交修改提案，由你审核 Diff 后通过 CAS 写入；已应用的提案支持生成撤销提案安全回退。
              </p>
            </div>

            {proposalError && (
              <div className="rounded-xl px-4 py-2.5 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
                {proposalError}
              </div>
            )}

            {proposals.length === 0 ? (
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-12 text-center text-sm text-[var(--ink-muted)]">
                当前没有待审核或历史提案
              </div>
            ) : (
              proposals.map(proposal => (
                <div
                  key={proposal.id}
                  className="overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                  style={{ boxShadow: 'var(--shadow-card)' }}
                >
                  <div className="flex items-center justify-between gap-4 border-b border-[var(--border-subtle)] px-5 py-3.5">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-mono-num text-[13.5px] font-medium">{proposal.path}</span>
                        <Badge variant={proposal.status === 'proposed' ? 'warn' : proposal.status === 'applied' ? 'ok' : 'neutral'}>
                          {proposal.status === 'proposed' ? '待审核' : proposal.status === 'applied' ? '已应用' : proposal.status}
                        </Badge>
                      </div>
                      <div className="font-mono-num text-xs text-[var(--ink-muted)]">
                        {proposal.source} · {proposal.operation} · {proposal.id}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      {proposal.status === 'proposed' && (
                        <>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={proposalBusy === proposal.id}
                            onClick={() => handleProposalAction(proposal.id, 'reject')}
                          >
                            <X className="h-3.5 w-3.5" />拒绝
                          </Button>
                          <Button
                            size="sm"
                            disabled={proposalBusy === proposal.id}
                            onClick={() => handleProposalAction(proposal.id, 'apply')}
                          >
                            <Check className="h-3.5 w-3.5" />审核并应用
                          </Button>
                        </>
                      )}
                      {proposal.status === 'applied' && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={proposalBusy === proposal.id}
                          onClick={() => handleProposalAction(proposal.id, 'revert')}
                        >
                          <RotateCcw className="h-3.5 w-3.5" />撤销此改动
                        </Button>
                      )}
                    </div>
                  </div>
                  <DiffView diff={proposal.diff} />
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* SECTION 4: AGENT MAINTENANCE SESSIONS (PRD I7) */}
      {section === 'maintenance' && (
        <MaintenanceView
          api={api}
          projectId={projectId}
          cards={snapshot?.cards ?? []}
          initialIdeaPath={maintenanceIdeaPath}
          onChanged={onRefresh}
          onVisLink={onVisLink}
        />
      )}

      {/* Center Peek for Thought Block Detail */}
      <ThoughtBlockPeek
        api={api}
        projectId={projectId}
        block={activeBlock}
        allBlocks={blocks}
        groups={groups}
        onClose={() => setSelectedCardId(null)}
        onSelectBlock={id => setSelectedCardId(id)}
        onChanged={onRefresh}
        onOpenGroupInRuns={onOpenGroupInRuns}
        onOpenMaintenance={ideaPath => {
          setMaintenanceIdeaPath(ideaPath);
          setSection('maintenance');
        }}
        onVisLink={onVisLink}
      />

      {/* Create Thought Block Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>新建离散思维块</DialogTitle>
            <DialogDescription>底层自动保存为 cards/*.md，可关联 Run 组并交由 Agent 协助汇总进度。</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateBlock} className="space-y-4 p-6">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[var(--ink-secondary)]">标题</label>
              <Input value={newTitle} onChange={e => setNewTitle(e.target.value)} placeholder="例如：学习率提到 2e-5" required />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[var(--ink-secondary)]">核心假设</label>
              <Textarea value={newHypothesis} onChange={e => setNewHypothesis(e.target.value)} placeholder="预期现象、基线对照与判断标准…" />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[var(--ink-secondary)]">父思维块（可选）</label>
                <select
                  value={newParent}
                  onChange={e => setNewParent(e.target.value)}
                  className="h-8 w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs focus:outline-none"
                >
                  <option value="">无（顶层思维块）</option>
                  {blocks.map(b => (
                    <option key={b.card.id} value={b.card.id}>{b.code} · {b.card.frontmatter.title}</option>
                  ))}
                </select>
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[var(--ink-secondary)]">目标步数（可选）</label>
                <Input value={newTargetSteps} onChange={e => setNewTargetSteps(e.target.value)} placeholder="如 1000" className="font-mono-num text-xs" />
              </div>
            </div>
            {groups.length > 0 && (
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[var(--ink-secondary)]">关联 Run 组（可选）</label>
                <div className="max-h-28 space-y-1 overflow-y-auto rounded-xl border border-[var(--border-subtle)] p-2 text-xs">
                  {groups.map(g => (
                    <label key={g.id} className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={newGroupIds.has(g.id)}
                        onChange={e => {
                          setNewGroupIds(prev => {
                            const next = new Set(prev);
                            if (e.target.checked) next.add(g.id);
                            else next.delete(g.id);
                            return next;
                          });
                        }}
                      />
                      <span>{g.name} ({g.runs.length} runs)</span>
                    </label>
                  ))}
                </div>
              </div>
            )}
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[var(--ink-secondary)]">直接关联 Run 地址（可选）</label>
              <Input value={newRunAddress} onChange={e => setNewRunAddress(e.target.value)} placeholder="vis://project/run/..." className="font-mono-num text-xs" />
            </div>
            {createError && <p className="text-xs" style={{ color: 'var(--status-err)' }}>{createError}</p>}
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="ghost" onClick={() => setCreateOpen(false)}>取消</Button>
              <Button type="submit" disabled={creating || !newTitle.trim()}>
                {creating ? '创建中…' : '创建思维块'}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* New Markdown Note Dialog */}
      <Dialog open={newNoteOpen} onOpenChange={setNewNoteOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>新建 Markdown 笔记</DialogTitle>
            <DialogDescription>创建普通 Markdown 文件，自动纳入笔记 Git 仓库。</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateNewNote} className="space-y-4 p-6 text-xs">
            <div className="space-y-1.5">
              <label className="font-medium text-[var(--ink-secondary)]">笔记路径</label>
              <Input value={newNotePath} onChange={e => setNewNotePath(e.target.value)} className="font-mono-num text-xs" required />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setNewNoteOpen(false)}>取消</Button>
              <Button type="submit" disabled={savingNote || !newNotePath.trim()}>创建笔记</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ThoughtCard({
  block,
  onClick,
  onDragStart,
}: {
  block: ThoughtBlock;
  onClick: () => void;
  onDragStart: () => void;
}) {
  const { card } = block;
  const fm = card.frontmatter;
  const hasFooter = card.runs.length > 0 || block.childIds.length > 0 || block.pendingProposals.length > 0 || card.cross_project;

  return (
    <button
      type="button"
      draggable
      onDragStart={onDragStart}
      onClick={onClick}
      className="group flex w-full flex-col gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-left transition-all hover:border-[var(--border-default)] cursor-pointer"
      style={{ boxShadow: 'var(--shadow-card)' }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono-num text-xs text-[var(--ink-muted)]">{block.code}</span>
        <ThoughtStageGlyph stage={block.stage} size={14} />
      </div>

      <div className="space-y-1">
        <div className="text-[14px] font-medium leading-snug text-[var(--ink-primary)]">{fm.title}</div>
        {fm.hypothesis && (
          <p className="line-clamp-2 text-[13px] leading-relaxed text-[var(--ink-secondary)]">{fm.hypothesis}</p>
        )}
      </div>

      {card.progress.fraction !== null && (
        <div className="space-y-1 pt-0.5">
          <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--bg-subtle)]">
            <div className="h-full rounded-full bg-[var(--accent)]" style={{ width: `${Math.min(100, Math.round(card.progress.fraction * 100))}%` }} />
          </div>
        </div>
      )}

      {hasFooter && (
        <div className="flex items-center justify-between gap-2 pt-1">
          <div className="flex items-center gap-2">
            {card.runs.length > 0 && (
              <div className="flex items-center -space-x-1" title={`关联 ${card.runs.length} 个实验`}>
                {card.runs.slice(0, 4).map((r, i) => (
                  <span
                    key={r.address}
                    className="h-2 w-2 rounded-full ring-2 ring-[var(--bg-surface)]"
                    style={{ background: runColor(r.id, i) }}
                  />
                ))}
              </div>
            )}
            {block.childIds.length > 0 && (
              <span className="font-mono-num text-xs text-[var(--ink-muted)]">{block.childIds.length} 子块</span>
            )}
            {card.cross_project && (
              <span className="text-xs text-[var(--ink-muted)]">{card.source_project}</span>
            )}
          </div>
          {block.pendingProposals.length > 0 && (
            <span className="inline-flex items-center gap-1 text-xs font-medium" style={{ color: 'var(--status-warn)' }}>
              <Sparkles className="h-3 w-3" />提案
            </span>
          )}
        </div>
      )}
    </button>
  );
}

function LineageBranch({
  block,
  allBlocks,
  depth,
  onSelect,
  onVisLink,
}: {
  block: ThoughtBlock;
  allBlocks: ThoughtBlock[];
  depth: number;
  onSelect: (id: string) => void;
  onVisLink: (href: string) => void;
}) {
  const children = allBlocks.filter(b => block.childIds.includes(b.card.id));
  const groupRefs = block.card.references.filter(r => r.kind === 'group');
  return (
    <div style={{ paddingLeft: depth > 0 ? 22 : 0 }}>
      <button
        type="button"
        onClick={() => onSelect(block.card.id)}
        className="flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <ThoughtStageGlyph stage={block.stage} size={14} />
          <span className="font-mono-num text-xs text-[var(--ink-muted)]">{block.code}</span>
          <span className="truncate text-[13.5px] font-medium">{block.card.frontmatter.title}</span>
        </div>
        <span className="shrink-0 text-xs text-[var(--ink-muted)]">{STAGE_META[block.stage].label}</span>
      </button>

      {/* Expand linked Run Groups and Runs under each card (PRD I10) */}
      {(groupRefs.length > 0 || block.card.runs.length > 0) && (
        <div className="ml-6 mb-1.5 flex flex-wrap gap-1.5 border-l border-[var(--border-subtle)] pl-3 py-1">
          {groupRefs.map(ref => (
            <button
              key={ref.address}
              type="button"
              onClick={() => onVisLink(ref.address)}
              className="rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 font-mono-num text-[11px] text-[var(--ink-secondary)] hover:text-[var(--accent)] cursor-pointer"
            >
              组: {ref.id || ref.address}
            </button>
          ))}
          {block.card.runs.map((r, i) => (
            <button
              key={r.address}
              type="button"
              onClick={() => onVisLink(r.address)}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 py-0.5 font-mono-num text-[11px] text-[var(--ink-secondary)] hover:border-[var(--accent)] cursor-pointer"
            >
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: runColor(r.id, i) }} />
              <span>{shortRunLabel(r.name, r.id)}</span>
            </button>
          ))}
        </div>
      )}

      {children.length > 0 && (
        <div className="ml-4 border-l border-[var(--border-default)] pl-1">
          {children.map(child => (
            <LineageBranch key={child.card.id} block={child} allBlocks={allBlocks} depth={depth + 1} onSelect={onSelect} onVisLink={onVisLink} />
          ))}
        </div>
      )}
    </div>
  );
}

function EmptyBlocks({ onCreate }: { onCreate: () => void }) {
  return (
    <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-8 py-14 text-center space-y-3" style={{ boxShadow: 'var(--shadow-card)' }}>
      <p className="text-[15px] font-medium">还没有离散思维块</p>
      <p className="mx-auto max-w-md text-[13px] text-[var(--ink-secondary)]">
        把每一个实验假设、异常排查或消融思路建成独立思维块，关联 Run 组后进度自动汇总，实验完成或 Agent 提案时会自动浮到「待验收」列。
      </p>
      <div className="pt-1">
        <Button variant="outline" size="sm" onClick={onCreate}>创建第一个思维块</Button>
      </div>
    </div>
  );
}
