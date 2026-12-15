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
  childIds: string[];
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
  const childrenMap = new Map<string, string[]>();
  for (const card of cards) {
    const parent = card.frontmatter.parent;
    if (typeof parent === 'string' && parent) {
      const list = childrenMap.get(parent) ?? [];
      list.push(card.id);
      childrenMap.set(parent, list);
    }
  }

  const sorted = [...cards].sort((a, b) => a.id.localeCompare(b.id));
  return sorted.map((card, idx) => {
    const { stage } = deriveThoughtStage(card);
    return {
      card,
      code: `THO-${String(idx + 1).padStart(2, '0')}`,
      stage,
      childIds: childrenMap.get(card.id) ?? [],
    };
  });
}
