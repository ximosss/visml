import { cardKey } from './boards';
import type { IdeaCard } from './ideaTypes';

/**
 * Thought Block workflow stages.
 * Persisted statuses remain canonical backend IdeaStatus ('idea' | 'doing' | 'done' | 'dropped').
 * 'review' flags active blocks whose linked runs have all completed and await a human conclusion.
 */
export type ThoughtStage = 'backlog' | 'active' | 'review' | 'concluded' | 'archived';

export interface ThoughtBlock {
  card: IdeaCard;
  code: string; // Stable short display code like THO-01
  stage: ThoughtStage;
  key: string;
  parentKey: string | null;
  childKeys: string[];
}

export function deriveThoughtStage(card: IdeaCard): { stage: ThoughtStage } {
  const status = card.frontmatter.status;
  if (status === 'done') return { stage: 'concluded' };
  if (status === 'dropped') return { stage: 'archived' };
  if (status === 'idea') return { stage: 'backlog' };

  const statusCounts = card.progress?.status_counts ?? {};
  const totalRuns = card.progress?.run_count ?? card.runs?.length ?? 0;
  const runningCount = statusCounts.running ?? 0;
  const completedCount = (statusCounts.finished ?? 0) + (statusCounts.failed ?? 0) + (statusCounts.crashed ?? 0);
  if (totalRuns > 0 && runningCount === 0 && completedCount === totalRuns) {
    return { stage: 'review' };
  }
  return { stage: 'active' };
}

export function buildThoughtBlocks(cards: IdeaCard[]): ThoughtBlock[] {
  // Bare parent IDs are scoped to their source project. Ambiguous IDs
  // cannot establish a safe link, even when one card happens to sort first.
  const byOwner = new Map<string, string | null>();
  for (const card of cards) {
    const ref = JSON.stringify([card.source_project, card.id]);
    byOwner.set(ref, byOwner.has(ref) ? null : cardKey(card));
  }
  const parents = new Map<string, string>();
  const children = new Map<string, string[]>();
  for (const card of cards) {
    const parent = card.frontmatter.parent;
    if (!parent) continue;
    const parentKey = byOwner.get(JSON.stringify([card.source_project, parent]));
    const key = cardKey(card);
    if (!parentKey || parentKey === key) continue;
    parents.set(key, parentKey);
    const list = children.get(parentKey) ?? [];
    list.push(key);
    children.set(parentKey, list);
  }

  const sorted = [...cards].sort((a, b) => a.id.localeCompare(b.id));
  return sorted.map((card, idx) => {
    const { stage } = deriveThoughtStage(card);
    const key = cardKey(card);
    return {
      card,
      key,
      code: `THO-${String(idx + 1).padStart(2, '0')}`,
      stage,
      parentKey: parents.get(key) ?? null,
      childKeys: children.get(key) ?? [],
    };
  });
}
