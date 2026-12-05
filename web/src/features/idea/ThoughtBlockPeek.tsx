import { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight, Bot, Check, GitBranch, History, RotateCcw, Save, SlidersHorizontal, X,
} from 'lucide-react';
import type { Api, NoteFile, NoteProposal, RunGroup } from '../../lib/api';
import type { ThoughtBlock } from '../../lib/thoughtBlocks';
import type { BoardColumn } from '../../lib/boards';
import { replaceNoteBody, splitFrontmatter } from '../../lib/boards';
import { runColor, shortRunLabel } from '../../lib/colors';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '../../components/ui/dialog';
import { Input, Textarea } from '../../components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { RunStatusDot } from '../../components/notebook/StatusGlyph';
import { MarkdownView } from '../../components/notebook/MarkdownView';
import { DiffView } from '../../components/notebook/DiffView';

interface ThoughtBlockPeekProps {
  api: Api;
  projectId: string;
  block: ThoughtBlock | null;
  allBlocks: ThoughtBlock[];
  groups: RunGroup[];
  proposals: NoteProposal[];
  columns: BoardColumn[];
  currentColumnId: string | null;
  onMoveColumn: (cardId: string, columnId: string) => void;
  onClose: () => void;
  onSelectBlock: (cardId: string) => void;
  onChanged: () => void;
  onOpenGroupInRuns: (groupId: string) => void;
  onCollaborate: (ideaPath: string, title: string) => void;
  onVisLink: (href: string) => void;
}

/**
 * First-principles Thought Block modal (Notion-inspired):
 * Single spacious Markdown document canvas. Zero frontmatter clutter.
 * Optional properties & change history live cleanly inside quiet popovers.
 */
export function ThoughtBlockPeek({
  api,
  projectId,
  block,
  allBlocks,
  groups,
  proposals,
  columns,
  currentColumnId,
  onMoveColumn,
  onClose,
  onSelectBlock,
  onChanged,
  onOpenGroupInRuns,
  onCollaborate,
  onVisLink,
}: ThoughtBlockPeekProps) {
  const { t } = useI18n();
  const [note, setNote] = useState<NoteFile | null>(null);
  const [editing, setEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [bodyDraft, setBodyDraft] = useState('');

  // Optional metadata tucked inside Properties popover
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
      setEditing(false);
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
    setEditing(false);

    const ctrl = new AbortController();
    api
      .readNote(block.card.path, ctrl.signal)
      .then(file => {
        setNote(file);
        const cleanBody = splitFrontmatter(file.text).body;
        setBodyDraft(cleanBody);
        // Open directly in edit mode when the card has no body yet
        if (!cleanBody.trim()) setEditing(true);
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Failed to load card');
      });
    return () => ctrl.abort();
  }, [api, block]);

  const cardChanges = useMemo(
    () => (block ? proposals.filter(p => p.path === block.card.path) : []),
    [proposals, block],
  );
  const pendingChanges = useMemo(
    () => cardChanges.filter(p => p.status === 'proposed'),
    [cardChanges],
  );

  if (!block) return null;
  const { card } = block;
  const fm = card.frontmatter;
  const parentBlock = fm.parent ? allBlocks.find(b => b.card.id === fm.parent) : null;
  const childBlocks = allBlocks.filter(b => block.childIds.includes(b.card.id));
  const cleanOriginalBody = note ? splitFrontmatter(note.text).body : '';
  const bodyDirty = note ? bodyDraft !== cleanOriginalBody : false;
  const titleDirty = titleDraft.trim() !== '' && titleDraft.trim() !== (fm.title ?? '');

  async function handleSaveDocument() {
    if (!note) return;
    setBusy(true);
    setError(null);
    try {
      let currentNote = note;
      if (titleDirty) {
        const updatedCard = await api.updateIdea({
          path: card.path,
          expected_hash: currentNote.hash,
          patch: { title: titleDraft.trim() },
        });
        currentNote = await api.readNote(updatedCard.path);
      }
      if (bodyDirty) {
        const nextFull = replaceNoteBody(currentNote.text, bodyDraft);
        currentNote = await api.writeNote(card.path, nextFull, currentNote.hash);
      }
      setNote(currentNote);
      setBodyDraft(splitFrontmatter(currentNote.text).body);
      setEditing(false);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save');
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
        expected_hash: note?.hash ?? card.hash,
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
      const fresh = await api.readNote(card.path);
      setNote(fresh);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save properties');
    } finally {
      setBusy(false);
    }
  }

  async function handleApplyChange(id: string) {
    setBusy(true);
    setError(null);
    try {
      await api.applyNoteChange(id);
      const fresh = await api.readNote(card.path);
      setNote(fresh);
      setBodyDraft(splitFrontmatter(fresh.text).body);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to apply change');
    } finally {
      setBusy(false);
    }
  }

  async function handleUndoChange(id: string) {
    setBusy(true);
    setError(null);
    try {
      const rev = await api.revertNoteChange(id);
      await api.applyNoteChange(rev.id);
      const fresh = await api.readNote(card.path);
      setNote(fresh);
      setBodyDraft(splitFrontmatter(fresh.text).body);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to undo change');
    } finally {
      setBusy(false);
    }
  }

  const groupAddressOf = (gid: string) => `vis://${projectId}/group/${encodeURIComponent(gid)}`;

  return (
    <Dialog open={true} onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-w-3xl">
        {/* Quiet Notion-like Top Bar */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-5 py-2.5 pr-12">
          <div className="flex min-w-0 items-center gap-2">
            {columns.length > 0 && (
              <select
                value={currentColumnId ?? columns[0].id}
                onChange={e => onMoveColumn(card.id, e.target.value)}
                aria-label={t('block.boardColumn')}
                className="h-7 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-2.5 text-xs font-medium text-[var(--ink-secondary)] hover:border-[var(--border-default)] focus:outline-none cursor-pointer"
              >
                {columns.map(col => (
                  <option key={col.id} value={col.id}>{col.title}</option>
                ))}
              </select>
            )}
            {card.cross_project && <Badge variant="accent">{card.source_project}</Badge>}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {/* Inline History / Undo Popover */}
            <Popover>
              <PopoverTrigger asChild>
                <Button size="sm" variant="ghost" title={t('block.history')}>
                  <History className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">{t('block.history')}</span>
                  {cardChanges.length > 0 && (
                    <span className="font-mono-num text-xs text-[var(--ink-muted)]">({cardChanges.length})</span>
                  )}
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-96 max-h-96 overflow-y-auto space-y-2.5 text-xs">
                <div className="font-medium text-[var(--ink-secondary)]">{t('block.recentChanges')}</div>
                {cardChanges.length === 0 ? (
                  <p className="py-3 text-center text-[var(--ink-muted)]">{t('block.noChanges')}</p>
                ) : (
                  cardChanges.map(p => (
                    <div key={p.id} className="overflow-hidden rounded-xl border border-[var(--border-subtle)]">
                      <div className="flex items-center justify-between gap-2 bg-[var(--bg-subtle)] px-3 py-2">
                        <Badge variant={p.status === 'applied' ? 'ok' : p.status === 'proposed' ? 'warn' : 'neutral'}>
                          {p.status === 'applied' ? t('changes.status.applied') : p.status === 'proposed' ? t('changes.status.proposed') : t('changes.status.rejected')}
                        </Badge>
                        <div className="flex items-center gap-1">
                          {p.status === 'proposed' && (
                            <Button size="sm" disabled={busy} onClick={() => void handleApplyChange(p.id)}>
                              <Check className="h-3 w-3" />{t('block.applyChange')}
                            </Button>
                          )}
                          {p.status === 'applied' && (
                            <Button size="sm" variant="outline" disabled={busy} onClick={() => void handleUndoChange(p.id)}>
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

            {/* Optional Properties Popover (progressive disclosure!) */}
            <Popover>
              <PopoverTrigger asChild>
                <Button size="sm" variant="ghost" title={t('block.properties')}>
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">{t('block.properties')}</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-80 max-h-[70vh] overflow-y-auto space-y-3 text-xs">
                <div className="space-y-1">
                  <div className="text-[var(--ink-muted)]">{t('block.hypothesis')}</div>
                  <Textarea value={hypothesisDraft} onChange={e => setHypothesisDraft(e.target.value)} className="min-h-[56px] text-xs" />
                </div>
                <div className="space-y-1">
                  <div className="text-[var(--ink-muted)]">{t('block.conclusion')}</div>
                  <Input value={conclusionDraft} onChange={e => setConclusionDraft(e.target.value)} className="h-8 text-xs" />
                </div>
                <div className="space-y-1">
                  <div className="text-[var(--ink-muted)]">{t('block.targetSteps')}</div>
                  <Input value={targetStepsDraft} onChange={e => setTargetStepsDraft(e.target.value)} placeholder="e.g. 1000" className="h-8 font-mono-num text-xs" />
                </div>
                <div className="space-y-1">
                  <div className="flex items-center gap-1 text-[var(--ink-muted)]">
                    <GitBranch className="h-3 w-3" /><span>{t('block.parentCard')}</span>
                  </div>
                  <select
                    value={parentDraft}
                    onChange={e => setParentDraft(e.target.value)}
                    className="h-8 w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-xs"
                  >
                    <option value="">{t('common.none')}</option>
                    {allBlocks.filter(b => b.card.id !== card.id).map(b => (
                      <option key={b.card.id} value={b.card.id}>{b.card.frontmatter.title}</option>
                    ))}
                  </select>
                  {parentBlock && (
                    <button
                      type="button"
                      onClick={() => onSelectBlock(parentBlock.card.id)}
                      className="text-xs text-[var(--accent)] hover:underline cursor-pointer"
                    >
                      {parentBlock.card.frontmatter.title} →
                    </button>
                  )}
                </div>
                {groups.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[var(--ink-muted)]">{t('block.linkedGroups')}</div>
                    <div className="max-h-28 space-y-1 overflow-y-auto rounded-lg border border-[var(--border-subtle)] p-2">
                      {groups.map(grp => {
                        const addr = groupAddressOf(grp.id);
                        const checked = groupsDraft.includes(addr);
                        return (
                          <div key={grp.id} className="flex items-center justify-between gap-1">
                            <label className="flex min-w-0 items-center gap-1.5 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={e => setGroupsDraft(prev => (e.target.checked ? [...prev, addr] : prev.filter(x => x !== addr)))}
                              />
                              <span className="truncate">{grp.name}</span>
                            </label>
                            {checked && (
                              <button
                                type="button"
                                onClick={() => { onClose(); onOpenGroupInRuns(grp.id); }}
                                className="text-[var(--accent)] cursor-pointer"
                              >
                                <ArrowUpRight className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
                <div className="space-y-1">
                  <div className="text-[var(--ink-muted)]">{t('block.directRuns')}</div>
                  <Textarea
                    value={runsTextDraft}
                    onChange={e => setRunsTextDraft(e.target.value)}
                    placeholder="vis://project/run/..."
                    className="min-h-[52px] font-mono-num text-xs"
                  />
                </div>
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => void handleSaveProperties()} className="w-full">
                  <Save className="h-3.5 w-3.5" />{t('block.saveProperties')}
                </Button>
              </PopoverContent>
            </Popover>

            {!card.cross_project && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  onClose();
                  onCollaborate(card.path, titleDraft.trim() || fm.title);
                }}
              >
                <Bot className="h-3.5 w-3.5" />
                <span>{t('block.collaborate')}</span>
              </Button>
            )}
          </div>
        </div>

        {/* Clean Single-Column Document Canvas */}
        <div className="flex-1 overflow-y-auto px-8 py-7 sm:px-12">
          <div className="mx-auto max-w-[65ch] space-y-5">
            {error && (
              <div className="rounded-xl px-3.5 py-2.5 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
                {error}
              </div>
            )}

            {/* Pending Agent Edit Banner */}
            {pendingChanges.length > 0 && (
              <div className="overflow-hidden rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)]">
                <div className="flex items-center justify-between gap-2 px-4 py-2.5 text-xs">
                  <span className="font-medium text-[var(--accent)]">{t('block.agentUpdatedBanner')}</span>
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void api.rejectNoteChange(pendingChanges[0].id).then(onChanged)}
                    >
                      <X className="h-3.5 w-3.5" />{t('changes.dismiss')}
                    </Button>
                    <Button size="sm" disabled={busy} onClick={() => void handleApplyChange(pendingChanges[0].id)}>
                      <Check className="h-3.5 w-3.5" />{t('block.applyChange')}
                    </Button>
                  </div>
                </div>
                <div className="max-h-48 overflow-y-auto bg-[var(--bg-surface)]">
                  <DiffView diff={pendingChanges[0].diff} />
                </div>
              </div>
            )}

            {/* Editable Title */}
            <DialogTitle className="sr-only">{fm.title}</DialogTitle>
            <input
              type="text"
              value={titleDraft}
              onChange={e => setTitleDraft(e.target.value)}
              onBlur={() => { if (titleDirty && !busy && !editing) void handleSaveDocument(); }}
              placeholder={t('idea.untitled')}
              className="w-full bg-transparent text-2xl font-semibold tracking-tight text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
            />

            {/* Subtle Edit/Preview & Save Row */}
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2 text-xs">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setEditing(true)}
                  className={`rounded-md px-2 py-1 cursor-pointer transition-colors ${editing ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]' : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'}`}
                >
                  {t('block.editMarkdown')}
                </button>
                <button
                  type="button"
                  onClick={() => setEditing(false)}
                  className={`rounded-md px-2 py-1 cursor-pointer transition-colors ${!editing ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]' : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]'}`}
                >
                  {t('block.previewMarkdown')}
                </button>
              </div>
              {(bodyDirty || titleDirty) && (
                <Button size="sm" disabled={busy} onClick={() => void handleSaveDocument()}>
                  <Save className="h-3.5 w-3.5" />
                  <span>{busy ? t('common.saving') : t('common.save')}</span>
                </Button>
              )}
            </div>

            {/* Pure Markdown Canvas (Frontmatter is completely hidden!) */}
            {!note ? (
              <div className="h-40 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
            ) : editing ? (
              <textarea
                value={bodyDraft}
                onChange={e => setBodyDraft(e.target.value)}
                onKeyDown={e => {
                  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                    e.preventDefault();
                    if ((bodyDirty || titleDirty) && !busy) void handleSaveDocument();
                  }
                }}
                placeholder={t('block.markdownPlaceholder')}
                className="min-h-[340px] w-full resize-y bg-transparent text-base leading-relaxed text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
              />
            ) : bodyDraft.trim() ? (
              <div onClick={() => setEditing(true)} className="min-h-[260px] cursor-text">
                <MarkdownView content={bodyDraft} onVisLink={onVisLink} />
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setEditing(true)}
                className="block min-h-[220px] w-full text-left text-sm text-[var(--ink-muted)] cursor-text"
              >
                {t('block.emptyBody')}
              </button>
            )}

            {/* Quiet Linked Runs / Sub-cards Footer (only shown when populated) */}
            {(card.runs.length > 0 || childBlocks.length > 0) && (
              <div className="space-y-4 border-t border-[var(--border-subtle)] pt-5">
                {card.runs.length > 0 && (
                  <div className="space-y-2">
                    <div className="text-xs font-medium text-[var(--ink-muted)]">{t('block.linkedRuns')}</div>
                    <div className="flex flex-wrap gap-1.5">
                      {card.runs.map((run, idx) => (
                        <button
                          key={run.address}
                          type="button"
                          onClick={() => onVisLink(run.address)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 text-xs hover:border-[var(--border-default)] cursor-pointer"
                        >
                          <span className="h-2 w-2 rounded-full" style={{ background: runColor(run.id, idx) }} />
                          <span className="font-medium">{shortRunLabel(run.name, run.id)}</span>
                          <RunStatusDot status={run.status} />
                          <span className="font-mono-num text-[var(--ink-muted)]">step {run.last_step ?? 0}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {childBlocks.length > 0 && (
                  <div className="space-y-2">
                    <div className="text-xs font-medium text-[var(--ink-muted)]">{t('block.subBlocks')}</div>
                    <div className="flex flex-wrap gap-1.5">
                      {childBlocks.map(child => (
                        <button
                          key={child.card.id}
                          type="button"
                          onClick={() => onSelectBlock(child.card.id)}
                          className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                        >
                          {child.card.frontmatter.title}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
