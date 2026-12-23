import { FileText, Link2 } from 'lucide-react';
import { runColor, shortRunLabel } from '../../lib/colors';
import { useI18n } from '../../lib/i18n';
import type { ThoughtBlock } from '../../lib/thoughtBlocks';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';

export function LineageBranch({
  block,
  allBlocks,
  runColorMap,
  depth,
  onSelect,
  onOpenNote,
  onVisLink,
}: {
  block: ThoughtBlock;
  allBlocks: ThoughtBlock[];
  runColorMap?: Map<string, string>;
  depth: number;
  onSelect: (key: string) => void;
  onOpenNote: (path: string) => void;
  onVisLink: (href: string) => void;
}) {
  const { t } = useI18n();
  const children = allBlocks.filter(b => b.parentKey === block.key);
  const groupRefs = block.card.references.filter(r => r.kind === 'group');
  const relatedCards = (block.card.related_cards ?? []).filter(c => c.status === 'resolved');
  const relatedNotes = (block.card.related_notes ?? []).filter(n => n.status === 'resolved' && n.path);
  const hasLinks = groupRefs.length > 0 || block.card.runs.length > 0 || relatedCards.length > 0 || relatedNotes.length > 0;
  const summaryText =
    (typeof block.card.frontmatter.conclusion === 'string' && block.card.frontmatter.conclusion.trim())
    || (typeof block.card.frontmatter.hypothesis === 'string' && block.card.frontmatter.hypothesis.trim())
    || '';

  return (
    <div style={{ paddingLeft: depth > 0 ? 22 : 0 }}>
      <button
        type="button"
        onClick={() => onSelect(block.key)}
        className="flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer"
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium">{block.card.frontmatter.title}</span>
            {block.stage === 'review' && <Badge variant="warn">{t('block.stageReview')}</Badge>}
            {block.stage === 'concluded' && <Badge variant="ok">{t('block.stageConcluded')}</Badge>}
          </div>
          {summaryText && (
            <p className="mt-0.5 truncate text-xs text-[var(--ink-secondary)]">{summaryText}</p>
          )}
        </div>
      </button>

      {hasLinks && (
        <div className="mb-1.5 ml-6 flex flex-wrap gap-1.5 border-l border-[var(--border-subtle)] py-1 pl-3">
          {groupRefs.map(ref => (
            <button
              key={ref.address}
              type="button"
              onClick={() => onVisLink(ref.address)}
              className="rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 font-mono-num text-xs text-[var(--ink-secondary)] hover:text-[var(--accent)] cursor-pointer"
            >
              {ref.id || ref.address}
            </button>
          ))}
          {block.card.runs.map((r, i) => (
            <button
              key={r.address}
              type="button"
              onClick={() => onVisLink(r.address)}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 py-0.5 font-mono-num text-xs text-[var(--ink-secondary)] hover:border-[var(--accent)] cursor-pointer"
            >
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: runColorMap?.get(r.id) ?? runColor(r.id, i) }} />
              <span>{shortRunLabel(r.name, r.id)}</span>
            </button>
          ))}
          {relatedCards.map(rel => (
            <button
              key={rel.path || rel.ref}
              type="button"
              onClick={() => {
                const target = allBlocks.find(b => b.card.path === rel.path && b.card.id === rel.id);
                if (target) {
                  onSelect(target.key);
                } else if (rel.path) {
                  onOpenNote(rel.path);
                }
              }}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 py-0.5 text-xs text-[var(--ink-secondary)] hover:border-[var(--accent)] cursor-pointer"
            >
              <Link2 className="h-3 w-3 opacity-60" />
              <span>{rel.title}</span>
            </button>
          ))}
          {relatedNotes.map(rel => (
            <button
              key={rel.path || rel.ref}
              type="button"
              onClick={() => { if (rel.path) onOpenNote(rel.path); }}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 py-0.5 text-xs text-[var(--ink-secondary)] hover:border-[var(--accent)] cursor-pointer"
            >
              <FileText className="h-3 w-3 opacity-60" />
              <span>{rel.title}</span>
            </button>
          ))}
        </div>
      )}

      {children.length > 0 && (
        <div className="ml-4 border-l border-[var(--border-default)] pl-1">
          {children.map(child => (
            <LineageBranch
              key={child.key}
              block={child}
              allBlocks={allBlocks}
              runColorMap={runColorMap}
              depth={depth + 1}
              onSelect={onSelect}
              onOpenNote={onOpenNote}
              onVisLink={onVisLink}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function EmptyBlocks({ onCreate }: { onCreate: () => void }) {
  const { t } = useI18n();
  return (
    <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-8 py-14 text-center" style={{ boxShadow: 'var(--shadow-card)' }}>
      <p className="text-base font-medium">{t('idea.emptyBoardTitle')}</p>
      <p className="mx-auto max-w-md text-sm text-[var(--ink-secondary)]">{t('idea.emptyBoardDesc')}</p>
      <div className="pt-1">
        <Button variant="outline" size="sm" onClick={onCreate}>{t('idea.createFirstCard')}</Button>
      </div>
    </div>
  );
}
