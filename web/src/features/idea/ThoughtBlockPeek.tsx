import { useEffect, useState } from 'react';
import {
  ArrowUpRight, Bot, Check, CheckCircle2, FileText, GitBranch, RotateCcw, Save,
} from 'lucide-react';
import type { Api, IdeaStatus, NoteFile, RunGroup } from '../../lib/api';
import { STAGE_META, type ThoughtBlock } from '../../lib/thoughtBlocks';
import { runColor, shortRunLabel } from '../../lib/colors';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input, Textarea } from '../../components/ui/input';
import { ThoughtStageGlyph, RunStatusDot } from '../../components/notebook/StatusGlyph';
import { MarkdownView } from '../../components/notebook/MarkdownView';
import { DiffView } from '../../components/notebook/DiffView';

interface ThoughtBlockPeekProps {
  api: Api;
  projectId: string;
  block: ThoughtBlock | null;
  allBlocks: ThoughtBlock[];
  groups: RunGroup[];
  onClose: () => void;
  onSelectBlock: (cardId: string) => void;
  onChanged: () => void;
  onOpenGroupInRuns: (groupId: string) => void;
  onOpenMaintenance: (ideaPath: string) => void;
  onVisLink: (href: string) => void;
}

export function ThoughtBlockPeek({
  api,
  projectId,
  block,
  allBlocks,
  groups,
  onClose,
  onSelectBlock,
  onChanged,
  onOpenGroupInRuns,
  onOpenMaintenance,
  onVisLink,
}: ThoughtBlockPeekProps) {
  const [note, setNote] = useState<NoteFile | null>(null);
  const [editingBody, setEditingBody] = useState(false);
  const [bodyDraft, setBodyDraft] = useState('');

  // Editable frontmatter properties (PRD I2)
  const [titleDraft, setTitleDraft] = useState('');
  const [hypothesisDraft, setHypothesisDraft] = useState('');
  const [conclusionDraft, setConclusionDraft] = useState('');
  const [parentDraft, setParentDraft] = useState('');
  const [targetStepsDraft, setTargetStepsDraft] = useState('');
  const [groupsDraft, setGroupsDraft] = useState<string[]>([]);
  const [runsTextDraft, setRunsTextDraft] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!block) {
      setNote(null);
      setEditingBody(false);
      return;
    }
    const fm = block.card.frontmatter;
    setTitleDraft(fm.title ?? '');
    setHypothesisDraft(fm.hypothesis ?? '');
    setConclusionDraft(fm.conclusion ?? '');
    setParentDraft(fm.parent ?? '');
    setTargetStepsDraft(fm.target_steps ? String(fm.target_steps) : '');
    setGroupsDraft(Array.isArray(fm.groups) ? [...fm.groups] : []);
    setRunsTextDraft(Array.isArray(fm.runs) ? fm.runs.join('\n') : '');
    setError(null);
    setEditingBody(false);

    const ctrl = new AbortController();
    api
      .readNote(block.card.path, ctrl.signal)
      .then(file => {
        setNote(file);
        setBodyDraft(file.text);
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : '读取思维块文件失败');
      });
    return () => ctrl.abort();
  }, [api, block]);

  if (!block) return null;
  const { card } = block;
  const fm = card.frontmatter;
  const parentBlock = fm.parent ? allBlocks.find(b => b.card.id === fm.parent) : null;
  const childBlocks = allBlocks.filter(b => block.childIds.includes(b.card.id));

  async function handleStatusChange(nextStatus: IdeaStatus) {
    setBusy(true);
    setError(null);
    try {
      await api.setIdeaStatus(card.path, nextStatus, card.hash);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新状态失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveProperties() {
    setBusy(true);
    setError(null);
    try {
      const parsedTarget = targetStepsDraft.trim() ? Number(targetStepsDraft.trim()) : null;
      const runList = runsTextDraft.split('\n').map(s => s.trim()).filter(Boolean);
      await api.updateIdea({
        path: card.path,
        expected_hash: card.hash,
        patch: {
          title: titleDraft.trim() || fm.title,
          hypothesis: hypothesisDraft.trim(),
          conclusion: conclusionDraft.trim(),
          parent: parentDraft || null,
          groups: groupsDraft,
          runs: runList,
          target_steps: parsedTarget !== null && Number.isInteger(parsedTarget) && parsedTarget > 0 ? parsedTarget : null,
        },
      });
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存属性失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveMarkdown() {
    if (!note) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await api.writeNote(card.path, bodyDraft, note.hash);
      setNote(updated);
      setEditingBody(false);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存笔记失败（可能已被外部修改）');
    } finally {
      setBusy(false);
    }
  }

  async function handleProposalDecision(id: string, action: 'apply' | 'reject') {
    setBusy(true);
    setError(null);
    try {
      if (action === 'apply') await api.applyNoteChange(id);
      else await api.rejectNoteChange(id);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作提案失败');
    } finally {
      setBusy(false);
    }
  }

  const groupAddressOf = (gid: string) => `vis://${projectId}/group/${encodeURIComponent(gid)}`;

  return (
    <Dialog open={true} onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-w-4xl">
        <DialogHeader className="py-3.5">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5 text-xs text-[var(--ink-muted)]">
              <ThoughtStageGlyph stage={block.stage} size={15} />
              <span className="font-mono-num font-medium">{block.code}</span>
              <span>·</span>
              <span className="truncate font-mono-num">{card.path}</span>
              {card.cross_project && <Badge variant="accent">来自 {card.source_project}</Badge>}
            </div>
            {!card.cross_project && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  onClose();
                  onOpenMaintenance(card.path);
                }}
              >
                <Bot className="h-3.5 w-3.5" />
                <span>让 Agent 维护</span>
              </Button>
            )}
          </div>
          <DialogTitle className="mt-1 text-xl">{fm.title}</DialogTitle>
        </DialogHeader>

        <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto overflow-x-hidden md:grid-cols-[minmax(0,1fr)_272px]">
          {/* Left: Human Thought Content + Sub-blocks + Symphony Review Gate */}
          <div className="min-w-0 space-y-6 px-7 py-6">
            {error && (
              <div className="rounded-xl px-3.5 py-2.5 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
                {error}
              </div>
            )}

            {/* Symphony Review Gate Banner when in 'review' */}
            {block.stage === 'review' && (
              <div
                className="space-y-3 rounded-xl border px-4 py-3.5"
                style={{ background: 'var(--status-warn-soft)', borderColor: 'transparent' }}
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="text-[13px] font-medium" style={{ color: 'var(--status-warn)' }}>
                      待你验收（Review Gate）
                    </div>
                    <div className="text-xs text-[var(--ink-secondary)]">
                      {block.reviewReasons.join(' · ')}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => handleStatusChange('doing')}>
                      <RotateCcw className="h-3.5 w-3.5" />继续追查
                    </Button>
                    <Button size="sm" disabled={busy} onClick={() => handleStatusChange('done')}>
                      <CheckCircle2 className="h-3.5 w-3.5" />通过定论
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {/* Hypothesis */}
            {fm.hypothesis && (
              <section className="space-y-1.5">
                <div className="text-xs font-medium text-[var(--ink-muted)]">核心假设</div>
                <p className="text-[15px] leading-relaxed text-[var(--ink-primary)]">{fm.hypothesis}</p>
              </section>
            )}

            {/* Human Markdown Body (Editable with CAS) */}
            <section className="space-y-2.5 border-t border-[var(--border-subtle)] pt-5">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-xs font-medium text-[var(--ink-muted)]">
                  <FileText className="h-3.5 w-3.5" strokeWidth={1.6} />
                  <span>思考正文（人类权威内容，Agent 不直接改写）</span>
                </span>
                {!editingBody ? (
                  <Button variant="ghost" size="sm" onClick={() => setEditingBody(true)}>编辑原文</Button>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <Button variant="ghost" size="sm" onClick={() => setEditingBody(false)}>取消</Button>
                    <Button size="sm" disabled={busy} onClick={handleSaveMarkdown}>
                      <Save className="h-3.5 w-3.5" />保存
                    </Button>
                  </div>
                )}
              </div>

              {editingBody ? (
                <Textarea
                  value={bodyDraft}
                  onChange={e => setBodyDraft(e.target.value)}
                  className="min-h-[240px] font-mono-num text-xs leading-relaxed"
                />
              ) : note ? (
                note.body.trim() ? (
                  <MarkdownView content={note.body} onVisLink={onVisLink} />
                ) : (
                  <p className="text-xs text-[var(--ink-muted)]">暂无正文记录，点击「编辑原文」写下分析与思考。</p>
                )
              ) : (
                <div className="h-20 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
              )}
            </section>

            {/* Pending Agent Proposals targeting this Thought Block */}
            {block.pendingProposals.length > 0 && (
              <section className="space-y-3 border-t border-[var(--border-subtle)] pt-5">
                <div className="text-xs font-medium text-[var(--ink-muted)]">
                  Agent 提议的修改（{block.pendingProposals.length}）
                </div>
                {block.pendingProposals.map(proposal => (
                  <div key={proposal.id} className="overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)]">
                    <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-2.5 text-xs">
                      <span className="font-mono-num text-[var(--ink-secondary)]">
                        {proposal.source} · {proposal.id}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => handleProposalDecision(proposal.id, 'reject')}>
                          拒绝
                        </Button>
                        <Button size="sm" disabled={busy} onClick={() => handleProposalDecision(proposal.id, 'apply')}>
                          <Check className="h-3.5 w-3.5" />审核并应用
                        </Button>
                      </div>
                    </div>
                    <DiffView diff={proposal.diff} />
                  </div>
                ))}
              </section>
            )}

            {/* Sub-blocks */}
            {childBlocks.length > 0 && (
              <section className="space-y-2 border-t border-[var(--border-subtle)] pt-5">
                <div className="text-xs font-medium text-[var(--ink-muted)]">子思维块 ({childBlocks.length})</div>
                <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)]">
                  {childBlocks.map(child => (
                    <button
                      key={child.card.id}
                      type="button"
                      onClick={() => onSelectBlock(child.card.id)}
                      className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left text-[13px] transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <ThoughtStageGlyph stage={child.stage} size={14} />
                        <span className="font-mono-num text-xs text-[var(--ink-muted)]">{child.code}</span>
                        <span className="truncate font-medium">{child.card.frontmatter.title}</span>
                      </div>
                      <span className="text-xs text-[var(--ink-muted)]">{STAGE_META[child.stage].label}</span>
                    </button>
                  ))}
                </div>
              </section>
            )}

            {/* Linked Runs Live Activity */}
            {card.runs.length > 0 && (
              <section className="space-y-2 border-t border-[var(--border-subtle)] pt-5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-[var(--ink-muted)]">关联实验进度（实时自动汇总）</span>
                  {card.progress.fraction !== null && (
                    <span className="font-mono-num text-[var(--ink-secondary)]">
                      {Math.round(card.progress.fraction * 100)}%
                    </span>
                  )}
                </div>
                {card.progress.fraction !== null && (
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-subtle)]">
                    <div
                      className="h-full rounded-full bg-[var(--accent)] transition-all"
                      style={{ width: `${Math.min(100, Math.round(card.progress.fraction * 100))}%` }}
                    />
                  </div>
                )}
                <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)]">
                  {card.runs.map((run, idx) => (
                    <button
                      key={run.address}
                      type="button"
                      onClick={() => onVisLink(run.address)}
                      className="flex w-full items-center justify-between gap-3 px-3.5 py-2 text-left text-xs hover:bg-[var(--bg-hover)] cursor-pointer"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: runColor(run.id, idx) }} />
                        <span className="truncate font-medium">{shortRunLabel(run.name, run.id)}</span>
                        <RunStatusDot status={run.status} />
                      </div>
                      <span className="shrink-0 font-mono-num text-[var(--ink-muted)]">
                        {run.status} · step {run.last_step ?? 0}
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            )}
          </div>

          {/* Right: Full Editable Properties Column (PRD I2) */}
          <aside className="min-w-0 space-y-4 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-5 py-6 text-xs md:border-l md:border-t-0">
            <div className="space-y-1.5">
              <div className="text-[var(--ink-muted)]">状态</div>
              <div className="grid grid-cols-2 gap-1">
                {(['idea', 'doing', 'done', 'dropped'] as IdeaStatus[]).map(st => {
                  const labels: Record<IdeaStatus, string> = { idea: '想法', doing: '验证中', done: '已定论', dropped: '搁置' };
                  const active = fm.status === st;
                  return (
                    <button
                      key={st}
                      type="button"
                      disabled={busy}
                      onClick={() => handleStatusChange(st)}
                      className={`rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer ${
                        active
                          ? 'border-[var(--border-strong)] bg-[var(--bg-surface)] font-medium text-[var(--ink-primary)]'
                          : 'border-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      {labels[st]}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-3 border-t border-[var(--border-subtle)] pt-4">
              <div className="space-y-1">
                <div className="text-[var(--ink-muted)]">标题</div>
                <Input value={titleDraft} onChange={e => setTitleDraft(e.target.value)} className="h-8 text-xs" />
              </div>

              <div className="space-y-1">
                <div className="text-[var(--ink-muted)]">假设</div>
                <Textarea value={hypothesisDraft} onChange={e => setHypothesisDraft(e.target.value)} className="min-h-[60px] text-xs" />
              </div>

              <div className="space-y-1">
                <div className="text-[var(--ink-muted)]">结论摘要</div>
                <Input value={conclusionDraft} onChange={e => setConclusionDraft(e.target.value)} placeholder="一句话记录结论…" className="h-8 text-xs" />
              </div>

              <div className="space-y-1">
                <div className="text-[var(--ink-muted)]">目标步数 (target_steps)</div>
                <Input value={targetStepsDraft} onChange={e => setTargetStepsDraft(e.target.value)} placeholder="用于计算进度条，如 1000" className="h-8 font-mono-num text-xs" />
              </div>

              <div className="space-y-1">
                <div className="flex items-center gap-1 text-[var(--ink-muted)]">
                  <GitBranch className="h-3 w-3" /><span>父思维块</span>
                </div>
                <select
                  value={parentDraft}
                  onChange={e => setParentDraft(e.target.value)}
                  className="h-8 w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-xs"
                >
                  <option value="">无（顶层）</option>
                  {allBlocks.filter(b => b.card.id !== card.id).map(b => (
                    <option key={b.card.id} value={b.card.id}>{b.code} · {b.card.frontmatter.title}</option>
                  ))}
                </select>
                {parentBlock && (
                  <button
                    type="button"
                    onClick={() => onSelectBlock(parentBlock.card.id)}
                    className="text-[11px] text-[var(--accent)] hover:underline cursor-pointer"
                  >
                    跳转到父块 →
                  </button>
                )}
              </div>

              <div className="space-y-1">
                <div className="text-[var(--ink-muted)]">关联 Run 组</div>
                {groups.length === 0 ? (
                  <div className="text-[var(--ink-muted)]">项目暂无 Run 组</div>
                ) : (
                  <div className="max-h-28 space-y-1 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                    {groups.map(grp => {
                      const addr = groupAddressOf(grp.id);
                      const checked = groupsDraft.includes(addr);
                      return (
                        <div key={grp.id} className="flex items-center justify-between gap-1">
                          <label className="flex min-w-0 items-center gap-1.5 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={e => {
                                setGroupsDraft(prev => (e.target.checked ? [...prev, addr] : prev.filter(x => x !== addr)));
                              }}
                            />
                            <span className="truncate">{grp.name}</span>
                          </label>
                          {checked && (
                            <button
                              type="button"
                              onClick={() => { onClose(); onOpenGroupInRuns(grp.id); }}
                              className="text-[var(--accent)] cursor-pointer"
                              title="在 Runs 打开对比"
                            >
                              <ArrowUpRight className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="space-y-1">
                <div className="text-[var(--ink-muted)]">直接关联 Run 地址（每行一个）</div>
                <Textarea
                  value={runsTextDraft}
                  onChange={e => setRunsTextDraft(e.target.value)}
                  placeholder="vis://project/run/..."
                  className="min-h-[56px] font-mono-num text-[11px]"
                />
              </div>

              <Button size="sm" variant="secondary" disabled={busy} onClick={() => void handleSaveProperties()} className="w-full">
                <Save className="h-3.5 w-3.5" />保存属性变更
              </Button>
            </div>

            {card.issues.length > 0 && (
              <div className="space-y-1 rounded-lg p-2.5" style={{ background: 'var(--status-warn-soft)', color: 'var(--status-warn)' }}>
                <div className="font-medium">引用提示</div>
                {card.issues.map((iss, i) => (
                  <div key={i} className="leading-snug">{iss}</div>
                ))}
              </div>
            )}
          </aside>
        </div>
      </DialogContent>
    </Dialog>
  );
}
