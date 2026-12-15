import type { IdeaCard, IdeaStatus } from './ideaTypes';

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
  reviewReasons: string[];
  childIds: string[];
}

export const STAGE_META: Record<ThoughtStage, {
  label: string;
  shortLabel: string;
  description: string;
  backendStatus: IdeaStatus;
}> = {
  backlog: {
    label: '想法',
    shortLabel: 'Backlog',
    description: '离散念头与待验证假设，静默沉淀',
    backendStatus: 'idea',
  },
  active: {
    label: '验证中',
    shortLabel: 'Active',
    description: '已关联实验或正在推进中的想法卡片',
    backendStatus: 'doing',
  },
  review: {
    label: '待验收',
    shortLabel: 'Review',
    description: '关联实验已全部结束，等待总结结论',
    backendStatus: 'doing',
  },
  concluded: {
    label: '已定论',
    shortLabel: 'Concluded',
    description: '已有明确证据支撑的研究结论',
    backendStatus: 'done',
  },
  archived: {
    label: '搁置',
    shortLabel: 'Archived',
    description: '放弃或暂停的分支，保留现场以防重复踩坑',
    backendStatus: 'dropped',
  },
};

export const PRIMARY_STAGES: ThoughtStage[] = ['backlog', 'active', 'review', 'concluded'];
export const ALL_STAGES: ThoughtStage[] = ['backlog', 'active', 'review', 'concluded', 'archived'];

export function deriveThoughtStage(card: IdeaCard): {
  stage: ThoughtStage;
  reviewReasons: string[];
} {
  const status = card.frontmatter.status;
  if (status === 'done') return { stage: 'concluded', reviewReasons: [] };
  if (status === 'dropped') return { stage: 'archived', reviewReasons: [] };
  if (status === 'idea') return { stage: 'backlog', reviewReasons: [] };

  // status === 'doing'
  const reasons: string[] = [];
  const statusCounts = card.progress?.status_counts ?? {};
  const totalRuns = card.progress?.run_count ?? card.runs?.length ?? 0;
  const runningCount = statusCounts.running ?? 0;
  const completedCount = (statusCounts.finished ?? 0) + (statusCounts.failed ?? 0) + (statusCounts.crashed ?? 0);
  if (totalRuns > 0 && runningCount === 0 && completedCount === totalRuns) {
    reasons.push(`关联的 ${totalRuns} 个实验已结束，待下结论`);
  }

  if (reasons.length > 0) {
    return { stage: 'review', reviewReasons: reasons };
  }
  return { stage: 'active', reviewReasons: [] };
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
    const { stage, reviewReasons } = deriveThoughtStage(card);
    return {
      card,
      code: `THO-${String(idx + 1).padStart(2, '0')}`,
      stage,
      reviewReasons,
      childIds: childrenMap.get(card.id) ?? [],
    };
  });
}
