import { FileText, Link2 } from 'lucide-react';
import { runColor } from '../../lib/colors';
import { useI18n } from '../../lib/i18n';
import type { ThoughtBlock } from '../../lib/thoughtBlocks';
import { Badge } from '../../components/ui/badge';

/** Minimalist board card displaying title, hypothesis/conclusion summary, and linked badges. */
export function ThoughtCard({
  block,
  runColorMap,
  onClick,
  onDragStart,
}: {
  block: ThoughtBlock;
  runColorMap?: Map<string, string>;
  onClick: () => void;
  onDragStart: () => void;
}) {
  const { t } = useI18n();
  const { card } = block;
  const fm = card.frontmatter;
  const summaryText =
    (typeof fm.conclusion === 'string' && fm.conclusion.trim())
    || (typeof fm.hypothesis === 'string' && fm.hypothesis.trim())
    || '';
  const relCardsCount = (card.related_cards?.length ?? 0) + block.childKeys.length + (block.parentKey ? 1 : 0);
  const relNotesCount = card.related_notes?.length ?? 0;
  const hasStageBadge = block.stage === 'review' || block.stage === 'concluded';
  const hasFooter = hasStageBadge || card.runs.length > 0 || relCardsCount > 0 || relNotesCount > 0 || card.cross_project;

  return (
    <button
      type="button"
      draggable
      onDragStart={onDragStart}
      onClick={onClick}
      className="group flex w-full flex-col gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-3 text-left transition-all hover:border-[var(--border-default)] cursor-pointer"
      style={{ boxShadow: 'var(--shadow-card)' }}
    >
      <div className="text-sm font-medium leading-snug text-[var(--ink-primary)]">{fm.title}</div>
      {summaryText && (
        <p className="line-clamp-2 text-xs leading-relaxed text-[var(--ink-secondary)]">
          {summaryText}
        </p>
      )}
      {hasFooter && (
        <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px] text-[var(--ink-muted)]">
          {block.stage === 'review' && <Badge variant="warn">{t('block.stageReview')}</Badge>}
          {block.stage === 'concluded' && <Badge variant="ok">{t('block.stageConcluded')}</Badge>}
          {card.runs.length > 0 && (
            <div className="flex items-center -space-x-1">
              {card.runs.slice(0, 4).map((r, i) => (
                <span
                  key={r.address}
                  className="h-2 w-2 rounded-full ring-2 ring-[var(--bg-surface)]"
                  style={{ background: runColorMap?.get(r.id) ?? runColor(r.id, i) }}
                />
              ))}
            </div>
          )}
          {relCardsCount > 0 && (
            <span className="inline-flex items-center gap-1 font-mono-num">
              <Link2 className="h-3 w-3 opacity-70" />
              {relCardsCount}
            </span>
          )}
          {relNotesCount > 0 && (
            <span className="inline-flex items-center gap-1 font-mono-num">
              <FileText className="h-3 w-3 opacity-70" />
              {relNotesCount}
            </span>
          )}
          {card.cross_project && (
            <span>{card.source_project}</span>
          )}
        </div>
      )}
    </button>
  );
}
