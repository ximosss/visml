import { useEffect, useState } from 'react';
import {
  ArrowUpRight, GitBranch, Save, SlidersHorizontal,
} from 'lucide-react';
import type { Api, NoteFile, RunGroup } from '../../lib/api';
import type { ThoughtBlock } from '../../lib/thoughtBlocks';
import { replaceNoteBody, splitFrontmatter } from '../../lib/boards';
import { runColor, shortRunLabel } from '../../lib/colors';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '../../components/ui/dialog';
import { Input, Textarea } from '../../components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { Select } from '../../components/ui/select';
import { RunStatusDot } from '../../components/notebook/StatusGlyph';
import { LiveMarkdownEditor } from '../../components/notebook/LiveMarkdownEditor';

interface ThoughtBlockPeekProps {
  api: Api;
  projectId: string;
  block: ThoughtBlock | null;
  allBlocks: ThoughtBlock[];
  groups: RunGroup[];
  runColorMap?: Map<string, string>;
  onClose: () => void;
  onSelectBlock: (cardId: string) => void;
  onChanged: () => void;
  onOpenGroupInRuns: (groupId: string) => void;
  onVisLink: (href: string) => void;
}

/**
 * First-principles Thought Block modal:
 * Single spacious live-preview Markdown canvas. Zero frontmatter clutter, zero Edit/Preview split.
 * Universal icon-only top bar; dismiss by clicking outside or pressing Escape.
 */
export function ThoughtBlockPeek({
  api,
  projectId,
  block,
  allBlocks,
  groups,
  runColorMap,
  onClose,
  onSelectBlock,
  onChanged,
  onOpenGroupInRuns,
  onVisLink,
}: ThoughtBlockPeekProps) {
  const { t } = useI18n();
  const [note, setNote] = useState<NoteFile | null>(null);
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

    const ctrl = new AbortController();
    api
      .readNote(block.card.path, ctrl.signal)
      .then(file => {
        setNote(file);
        setBodyDraft(splitFrontmatter(file.text).body);
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Failed to load card');
      });
    return () => ctrl.abort();
  }, [api, block]);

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

  const groupAddressOf = (gid: string) => `vis://${projectId}/group/${encodeURIComponent(gid)}`;

  return (
    <Dialog open={true} onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-w-3xl">
        {/* Quiet Notion-like Top Bar: icon-only controls */}
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4">
          <div className="flex min-w-0 items-center gap-2">
            {card.cross_project && <Badge variant="accent">{card.source_project}</Badge>}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {(bodyDirty || titleDirty) && (
              <Button
                size="icon-sm"
                variant="default"
                disabled={busy}
                onClick={() => void handleSaveDocument()}
                title={busy ? t('common.saving') : t('common.save')}
                aria-label={t('common.save')}
              >
                <Save className="h-3.5 w-3.5" strokeWidth={1.7} />
              </Button>
            )}

            {/* Optional Properties Popover */}
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  title={t('block.properties')}
                  aria-label={t('block.properties')}
                >
                  <SlidersHorizontal className="h-4 w-4" strokeWidth={1.65} />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-80 p-0 text-xs overflow-hidden">
                <div className="max-h-[70vh] space-y-3 overflow-y-auto p-3.5">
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
                    <Select
                      value={parentDraft}
                      onValueChange={setParentDraft}
                      options={[
                        { value: '', label: t('common.none') },
                        ...allBlocks.filter(b => b.card.id !== card.id).map(b => ({ value: b.card.id, label: b.card.frontmatter.title })),
                      ]}
                      className="w-full"
                    />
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
                      <div className="max-h-28 space-y-1 overflow-y-auto rounded-lg border border-[var(--border-subtle)] p-2 pr-2.5">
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
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </div>

        {/* Clean Single-Column Live Markdown Document Canvas */}
        <div className="flex-1 overflow-y-auto px-8 py-7 sm:px-12">
          <div className="mx-auto max-w-[65ch] space-y-5">
            {error && (
              <div className="rounded-xl px-3.5 py-2.5 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
                {error}
              </div>
            )}

            {/* Editable Title */}
            <DialogTitle className="sr-only">{fm.title}</DialogTitle>
            <input
              type="text"
              value={titleDraft}
              onChange={e => setTitleDraft(e.target.value)}
              onBlur={() => { if (titleDirty && !busy) void handleSaveDocument(); }}
              onKeyDown={e => {
                if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                  e.preventDefault();
                  if ((bodyDirty || titleDirty) && !busy) void handleSaveDocument();
                }
              }}
              placeholder={t('idea.untitled')}
              className="w-full bg-transparent text-2xl font-semibold tracking-tight text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
            />

            {/* Real-time Live Preview Markdown Canvas */}
            {!note ? (
              <div className="h-40 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
            ) : (
              <LiveMarkdownEditor
                value={bodyDraft}
                onChange={setBodyDraft}
                onSave={() => { if ((bodyDirty || titleDirty) && !busy) void handleSaveDocument(); }}
                onVisLink={onVisLink}
                placeholder={t('block.markdownPlaceholder')}
                minHeight={280}
              />
            )}

            {/* Quiet Linked Runs / Sub-cards Footer */}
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
                          <span className="h-2 w-2 rounded-full" style={{ background: runColorMap?.get(run.id) ?? runColor(run.id, idx) }} />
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
