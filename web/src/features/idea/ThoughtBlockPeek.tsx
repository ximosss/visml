import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2, FileText, Layers, Link2, RotateCcw, Save, XCircle,
} from 'lucide-react';
import type { Api, IdeaStatus, NoteFile, RunGroup } from '../../lib/api';
import type { ThoughtBlock } from '../../lib/thoughtBlocks';
import { replaceNoteBody, splitFrontmatter } from '../../lib/boards';
import { runColor, shortRunLabel } from '../../lib/colors';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '../../components/ui/dialog';
import { RunStatusDot } from '../../components/notebook/StatusGlyph';
import { LiveMarkdownEditor } from '../../components/notebook/LiveMarkdownEditor';

const VIS_URI_PATTERN = /vis:\/\/[^\s)\]"'>`]+/g;
const TRAILING_PUNCTUATION = /[.,;:!?。，；：！？]+$/;

function extractVisLinks(text: string): string[] {
  const matches = text.match(VIS_URI_PATTERN);
  if (!matches) return [];
  const cleaned = matches
    .map(raw => raw.replace(TRAILING_PUNCTUATION, ''))
    .filter(uri => uri.length > 'vis://'.length);
  return [...new Set(cleaned)];
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

interface ThoughtBlockPeekProps {
  api: Api;
  block: ThoughtBlock | null;
  allBlocks: ThoughtBlock[];
  groups: RunGroup[];
  runColorMap?: Map<string, string>;
  onClose: () => void;
  onSelectBlock: (cardId: string) => void;
  onOpenNote: (path: string) => void;
  onChanged: () => void;
  onOpenGroupInRuns: (groupId: string) => void;
  onVisLink: (href: string) => void;
}

interface UnifiedCardLink {
  key: string;
  id: string | null;
  path: string | null;
  title: string;
  project: string | null;
  crossProject: boolean;
  relation?: 'parent' | 'sub';
  missing?: boolean;
  address?: string | null;
}

/**
 * Minimalist Thought Card modal:
 * Humans edit title + freeform Markdown while agent-linked runs, cards, and notes
 * surface as clickable context pills.
 */
export function ThoughtBlockPeek({
  api,
  block,
  allBlocks,
  groups,
  runColorMap,
  onClose,
  onSelectBlock,
  onOpenNote,
  onChanged,
  onOpenGroupInRuns,
  onVisLink,
}: ThoughtBlockPeekProps) {
  const { t } = useI18n();
  const [note, setNote] = useState<NoteFile | null>(null);
  const [titleDraft, setTitleDraft] = useState('');
  const [hypothesisDraft, setHypothesisDraft] = useState('');
  const [conclusionDraft, setConclusionDraft] = useState('');
  const [bodyDraft, setBodyDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cardPath = block?.card.path ?? null;
  const cardHash = block?.card.hash ?? null;
  const loadedCardPathRef = useRef<string | null>(null);
  const loadedCardHashRef = useRef<string | null>(null);
  const isDirtyRef = useRef(false);
  const savingRef = useRef(false);

  useEffect(() => {
    if (!block || !cardPath) {
      loadedCardPathRef.current = null;
      loadedCardHashRef.current = null;
      setNote(null);
      setBodyDraft('');
      return;
    }
    const switchedCard = loadedCardPathRef.current !== cardPath;
    if (!switchedCard) {
      // Avoid clobbering unsaved edits or re-fetching our own just-saved hash.
      if (cardHash && cardHash === loadedCardHashRef.current) return;
      if (isDirtyRef.current || savingRef.current) return;
    } else {
      // Immediately clear previous card's NoteFile so in-flight clicks cannot reuse Card A's hash/body.
      loadedCardPathRef.current = cardPath;
      loadedCardHashRef.current = null;
      setNote(null);
      setBodyDraft('');
      setTitleDraft(asText(block.card.frontmatter.title));
      setHypothesisDraft(asText(block.card.frontmatter.hypothesis));
      setConclusionDraft(asText(block.card.frontmatter.conclusion));
      setError(null);
    }

    const ctrl = new AbortController();
    api
      .readNote(cardPath, ctrl.signal)
      .then(file => {
        if (ctrl.signal.aborted) return;
        loadedCardPathRef.current = cardPath;
        loadedCardHashRef.current = file.hash;
        setNote(file);
        setTitleDraft(asText(file.frontmatter.title));
        setHypothesisDraft(asText(file.frontmatter.hypothesis));
        setConclusionDraft(asText(file.frontmatter.conclusion));
        setBodyDraft(splitFrontmatter(file.text).body);
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Failed to load card');
      });
    return () => ctrl.abort();
  }, [api, cardPath, cardHash]);

  const groupNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const grp of groups) map.set(grp.id, grp.name);
    return map;
  }, [groups]);

  const relatedCardLinks = useMemo<UnifiedCardLink[]>(() => {
    if (!block) return [];
    const { card } = block;
    const fm = card.frontmatter;
    const seen = new Set<string>();
    const items: UnifiedCardLink[] = [];

    const add = (item: UnifiedCardLink) => {
      const dedupeKey = item.path || item.id || item.key;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      items.push(item);
    };

    if (fm.parent) {
      const parentBlock = allBlocks.find(b => b.card.id === fm.parent);
      if (parentBlock) {
        add({
          key: `parent:${parentBlock.card.id}`,
          id: parentBlock.card.id,
          path: parentBlock.card.path,
          title: parentBlock.card.frontmatter.title || parentBlock.card.id,
          project: parentBlock.card.source_project,
          crossProject: parentBlock.card.cross_project,
          relation: 'parent',
        });
      }
    }

    for (const childId of block.childIds) {
      const child = allBlocks.find(b => b.card.id === childId);
      if (child) {
        add({
          key: `child:${child.card.id}`,
          id: child.card.id,
          path: child.card.path,
          title: child.card.frontmatter.title || child.card.id,
          project: child.card.source_project,
          crossProject: child.card.cross_project,
          relation: 'sub',
        });
      }
    }

    for (const ref of card.related_cards ?? []) {
      add({
        key: `rel:${ref.path || ref.ref}`,
        id: ref.id,
        path: ref.path,
        title: ref.title || ref.ref,
        project: ref.project,
        crossProject: ref.cross_project,
        missing: ref.status !== 'resolved',
        address: ref.address,
      });
    }

    return items;
  }, [block, allBlocks]);

  if (!block) return null;
  const { card } = block;
  const fm = card.frontmatter;
  const cleanOriginalBody = note ? splitFrontmatter(note.text).body : '';
  const bodyDirty = note ? bodyDraft !== cleanOriginalBody : false;
  const savedTitle = typeof note?.frontmatter?.title === 'string' ? note.frontmatter.title : asText(fm.title);
  const savedHypothesis = typeof note?.frontmatter?.hypothesis === 'string' ? note.frontmatter.hypothesis : asText(fm.hypothesis);
  const savedConclusion = typeof note?.frontmatter?.conclusion === 'string' ? note.frontmatter.conclusion : asText(fm.conclusion);
  const savedStatus: IdeaStatus =
    note && typeof note.frontmatter.status === 'string'
    && (note.frontmatter.status === 'idea' || note.frontmatter.status === 'doing' || note.frontmatter.status === 'done' || note.frontmatter.status === 'dropped')
      ? note.frontmatter.status
      : fm.status;
  const effectiveStage: ThoughtBlock['stage'] =
    savedStatus === 'done'
      ? 'concluded'
      : savedStatus === 'dropped'
        ? 'archived'
        : block.stage === 'review'
          ? 'review'
          : 'active';
  const titleDirty = titleDraft.trim() !== '' && titleDraft.trim() !== savedTitle;
  const hypothesisDirty = hypothesisDraft !== savedHypothesis;
  const conclusionDirty = conclusionDraft !== savedConclusion;
  const frontmatterDirty = titleDirty || hypothesisDirty || conclusionDirty;
  const isDirty = bodyDirty || frontmatterDirty;
  isDirtyRef.current = isDirty;

  const hypothesisLinks = extractVisLinks(hypothesisDraft);
  const conclusionLinks = extractVisLinks(conclusionDraft);

  const linkedGroups = card.references.filter(r => r.kind === 'group' && r.status === 'resolved');
  const relatedNotes = card.related_notes ?? [];
  const hasAnyAgentLinks =
    card.runs.length > 0
    || linkedGroups.length > 0
    || relatedCardLinks.length > 0
    || relatedNotes.length > 0;

  async function handleSaveDocument(statusOverride?: IdeaStatus) {
    if (!note || savingRef.current) return;
    savingRef.current = true;
    setBusy(true);
    setError(null);
    try {
      let currentNote = note;
      if (frontmatterDirty || statusOverride) {
        const updatedCard = await api.updateIdea({
          path: card.path,
          expected_hash: currentNote.hash,
          patch: {
            ...(titleDirty ? { title: titleDraft.trim() } : {}),
            ...(hypothesisDirty ? { hypothesis: hypothesisDraft } : {}),
            ...(conclusionDirty ? { conclusion: conclusionDraft } : {}),
            ...(statusOverride ? { status: statusOverride } : {}),
          },
        });
        currentNote = await api.readNote(updatedCard.path);
        // Commit updated hash immediately so a subsequent writeNote failure never leaves a stale hash.
        loadedCardHashRef.current = currentNote.hash;
        setNote(currentNote);
      }
      if (bodyDirty) {
        const nextFull = replaceNoteBody(currentNote.text, bodyDraft);
        currentNote = await api.writeNote(card.path, nextFull, currentNote.hash);
        loadedCardHashRef.current = currentNote.hash;
        setNote(currentNote);
      }
      setTitleDraft(asText(currentNote.frontmatter.title));
      setHypothesisDraft(asText(currentNote.frontmatter.hypothesis));
      setConclusionDraft(asText(currentNote.frontmatter.conclusion));
      setBodyDraft(splitFrontmatter(currentNote.text).body);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save');
    } finally {
      savingRef.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog open={true} onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-w-3xl">
        {/* Minimal Top Bar */}
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4">
          <div className="flex min-w-0 items-center gap-2">
            {card.cross_project && <Badge variant="accent">{card.source_project}</Badge>}
            {effectiveStage === 'review' && <Badge variant="warn">{t('block.stageReview')}</Badge>}
            {effectiveStage === 'concluded' && <Badge variant="ok">{t('block.stageConcluded')}</Badge>}
            {effectiveStage === 'archived' && <Badge variant="neutral">{t('block.stageDropped')}</Badge>}
            <span className="truncate font-mono-num text-[11px] text-[var(--ink-muted)]">
              {card.path}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {(savedStatus === 'done' || savedStatus === 'dropped') && (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy || !note}
                onMouseDown={e => e.preventDefault()}
                onClick={() => void handleSaveDocument('doing')}
                className="h-7 px-2 text-xs"
              >
                <RotateCcw className="h-3 w-3" />
                <span>{t('block.keepActive')}</span>
              </Button>
            )}
            {isDirty && (
              <Button
                size="icon-sm"
                variant="default"
                disabled={busy || !note}
                onMouseDown={e => e.preventDefault()}
                onClick={() => void handleSaveDocument()}
                title={busy ? t('common.saving') : t('common.save')}
                aria-label={t('common.save')}
              >
                <Save className="h-3.5 w-3.5" strokeWidth={1.7} />
              </Button>
            )}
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

            {/* Human-Review Decision Bar when linked runs finished or conclusion is ready */}
            {(effectiveStage === 'review' || (savedStatus === 'doing' && conclusionDraft.trim() !== '')) && (
              <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/75 px-3.5 py-2.5 text-xs">
                <span className="text-[var(--ink-secondary)]">
                  {effectiveStage === 'review' ? t('block.reviewPrompt') : t('block.conclusion')}
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="default"
                    disabled={busy || !note}
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => void handleSaveDocument('done')}
                    className="h-7 px-2.5 text-xs"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span>{t('block.markConcluded')}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || !note}
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => void handleSaveDocument('dropped')}
                    className="h-7 px-2.5 text-xs"
                  >
                    <XCircle className="h-3.5 w-3.5" />
                    <span>{t('block.markDropped')}</span>
                  </Button>
                </div>
              </div>
            )}

            {/* Editable Title */}
            <DialogTitle className="sr-only">{asText(fm.title)}</DialogTitle>
            <input
              type="text"
              value={titleDraft}
              onChange={e => setTitleDraft(e.target.value)}
              onBlur={() => { if (titleDirty && !busy) void handleSaveDocument(); }}
              onKeyDown={e => {
                if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                  e.preventDefault();
                  if (isDirty && !busy) void handleSaveDocument();
                }
              }}
              placeholder={t('idea.untitled')}
              className="w-full bg-transparent text-2xl font-semibold tracking-tight text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
            />

            {/* Structured Hypothesis & Conclusion (synced with YAML frontmatter) */}
            <div className="grid grid-cols-1 gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/40 p-3.5">
              <div className="space-y-1">
                <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--ink-muted)]">
                  {t('block.hypothesis')}
                </div>
                <textarea
                  rows={2}
                  value={hypothesisDraft}
                  onChange={e => setHypothesisDraft(e.target.value)}
                  onBlur={() => { if (hypothesisDirty && !busy) void handleSaveDocument(); }}
                  onKeyDown={e => {
                    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                      e.preventDefault();
                      if (isDirty && !busy) void handleSaveDocument();
                    }
                  }}
                  placeholder={t('block.hypothesisPlaceholder')}
                  className="w-full resize-y rounded-lg bg-transparent text-xs leading-relaxed text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
                />
                {hypothesisLinks.length > 0 && (
                  <div className="flex flex-wrap gap-1 pt-0.5">
                    {hypothesisLinks.map(uri => (
                      <button
                        key={uri}
                        type="button"
                        onClick={() => onVisLink(uri)}
                        className="inline-flex max-w-full items-center gap-1 truncate rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 font-mono-num text-[11px] text-[var(--accent)] hover:opacity-85 cursor-pointer"
                      >
                        <Link2 className="h-2.5 w-2.5 shrink-0" />
                        <span className="truncate">{uri}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="space-y-1 border-t border-[var(--border-subtle)] pt-2.5">
                <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--ink-muted)]">
                  {t('block.conclusion')}
                </div>
                <textarea
                  rows={2}
                  value={conclusionDraft}
                  onChange={e => setConclusionDraft(e.target.value)}
                  onBlur={() => { if (conclusionDirty && !busy) void handleSaveDocument(); }}
                  onKeyDown={e => {
                    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                      e.preventDefault();
                      if (isDirty && !busy) void handleSaveDocument();
                    }
                  }}
                  placeholder={t('block.conclusionPlaceholder')}
                  className="w-full resize-y rounded-lg bg-transparent text-xs leading-relaxed text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
                />
                {conclusionLinks.length > 0 && (
                  <div className="flex flex-wrap gap-1 pt-0.5">
                    {conclusionLinks.map(uri => (
                      <button
                        key={uri}
                        type="button"
                        onClick={() => onVisLink(uri)}
                        className="inline-flex max-w-full items-center gap-1 truncate rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 font-mono-num text-[11px] text-[var(--accent)] hover:opacity-85 cursor-pointer"
                      >
                        <Link2 className="h-2.5 w-2.5 shrink-0" />
                        <span className="truncate">{uri}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Real-time Live Preview Markdown Canvas */}
            {!note ? (
              <div className="h-40 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
            ) : (
              <LiveMarkdownEditor
                value={bodyDraft}
                onChange={setBodyDraft}
                onSave={() => { if (isDirty && !busy) void handleSaveDocument(); }}
                onVisLink={onVisLink}
                placeholder={t('block.markdownPlaceholder')}
                minHeight={240}
              />
            )}

            {/* Linked Runs, Cards, and Notes */}
            {hasAnyAgentLinks && (
            <div className="space-y-4 border-t border-[var(--border-subtle)] pt-5">
                  {(card.runs.length > 0 || linkedGroups.length > 0) && (
                    <div className="space-y-2">
                      <div className="text-xs font-medium text-[var(--ink-muted)]">{t('block.linkedRuns')}</div>
                      <div className="flex flex-wrap gap-1.5">
                        {linkedGroups.map(ref => (
                          <button
                            key={ref.address}
                            type="button"
                            onClick={() => {
                              if (ref.id) {
                                onClose();
                                onOpenGroupInRuns(ref.id);
                              } else {
                                onVisLink(ref.address);
                              }
                            }}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-2.5 py-1 text-xs text-[var(--ink-secondary)] hover:border-[var(--border-default)] hover:text-[var(--ink-primary)] cursor-pointer"
                          >
                            <Layers className="h-3 w-3 text-[var(--ink-muted)]" />
                            <span>{(ref.id && groupNameMap.get(ref.id)) || ref.id || ref.address}</span>
                          </button>
                        ))}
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

                  {relatedCardLinks.length > 0 && (
                    <div className="space-y-2">
                      <div className="text-xs font-medium text-[var(--ink-muted)]">{t('block.relatedCards')}</div>
                      <div className="flex flex-wrap gap-1.5">
                        {relatedCardLinks.map(item => (
                          <button
                            key={item.key}
                            type="button"
                            disabled={item.missing}
                            onClick={() => {
                              if (item.id && !item.crossProject && allBlocks.some(b => b.card.id === item.id)) {
                                onSelectBlock(item.id);
                              } else if (item.path) {
                                onOpenNote(item.path);
                              } else if (item.address) {
                                onVisLink(item.address);
                              }
                            }}
                            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-colors ${
                              item.missing
                                ? 'border-dashed border-[var(--border-subtle)] text-[var(--ink-muted)] opacity-60'
                                : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] font-medium text-[var(--ink-secondary)] hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer'
                            }`}
                          >
                            <Link2 className="h-3 w-3 shrink-0 opacity-60" />
                            <span>{item.title}</span>
                            {item.relation && (
                              <span className="text-[11px] font-normal text-[var(--ink-muted)]">
                                {item.relation === 'parent' ? t('block.relationParent') : t('block.relationSub')}
                              </span>
                            )}
                            {item.crossProject && item.project && (
                              <Badge variant="neutral">{item.project}</Badge>
                            )}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {relatedNotes.length > 0 && (
                    <div className="space-y-2">
                      <div className="text-xs font-medium text-[var(--ink-muted)]">{t('block.relatedNotes')}</div>
                      <div className="flex flex-wrap gap-1.5">
                        {relatedNotes.map(noteRef => (
                          <button
                            key={noteRef.path || noteRef.ref}
                            type="button"
                            disabled={noteRef.status !== 'resolved' || !noteRef.path}
                            onClick={() => {
                              if (noteRef.path) onOpenNote(noteRef.path);
                            }}
                            title={noteRef.path ?? noteRef.ref}
                            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-colors ${
                              noteRef.status !== 'resolved'
                                ? 'border-dashed border-[var(--border-subtle)] text-[var(--ink-muted)] opacity-60'
                                : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] font-medium text-[var(--ink-secondary)] hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer'
                            }`}
                          >
                            <FileText className="h-3 w-3 shrink-0 opacity-60" />
                            <span>{noteRef.title}</span>
                            {noteRef.cross_project && noteRef.project && (
                              <Badge variant="neutral">{noteRef.project}</Badge>
                            )}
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
