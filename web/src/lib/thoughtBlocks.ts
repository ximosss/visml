import type { IdeaCard, IdeaStatus } from './ideaTypes';
import type { NoteProposal } from './researchTypes';

/**
 * OpenAI Symphony + Linear inspired Thought Block workflow stages.
 * Persisted statuses remain canonical backend IdeaStatus ('idea' | 'doing' | 'done' | 'dropped').
 * 'review' is an explicit Symphony Human-Review gate derived from pending Agent proposals
 * or active blocks whose linked runs have all completed and await human verdict.
 */
export type ThoughtStage = 'backlog' | 'active' | 'review' | 'concluded' | 'archived';

export interface ThoughtBlock {
  card: IdeaCard;
  code: string; // Stable short display code like THO-01
  stage: ThoughtStage;
  reviewReasons: string[];
  pendingProposals: NoteProposal[];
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
    description: '已关联实验或正在推进中的思维块',
    backendStatus: 'doing',
  },
  review: {
    label: '待验收',
    shortLabel: 'Review',
    description: '实验已结束或 Agent 提交了提案，等待你的判断',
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

export function deriveThoughtStage(card: IdeaCard, pendingProposals: NoteProposal[]): {
  stage: ThoughtStage;
  reviewReasons: string[];
} {
  const status = card.frontmatter.status;
  const reasons: string[] = [];

  if (pendingProposals.length > 0) {
    reasons.push(`${pendingProposals.length} 份 Agent 提案待审核`);
  }

  if (status === 'done') {
    return pendingProposals.length > 0
      ? { stage: 'review', reviewReasons: reasons }
      : { stage: 'concluded', reviewReasons: [] };
  }
  if (status === 'dropped') {
    return { stage: 'archived', reviewReasons: [] };
  }
  if (status === 'idea') {
    return pendingProposals.length > 0
      ? { stage: 'review', reviewReasons: reasons }
      : { stage: 'backlog', reviewReasons: [] };
  }

  // status === 'doing'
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

export function buildThoughtBlocks(cards: IdeaCard[], proposals: NoteProposal[]): ThoughtBlock[] {
  const pendingByPath = new Map<string, NoteProposal[]>();
  for (const proposal of proposals) {
    if (proposal.status !== 'proposed') continue;
    const list = pendingByPath.get(proposal.path) ?? [];
    list.push(proposal);
    pendingByPath.set(proposal.path, list);
  }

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
    const pending = pendingByPath.get(card.path) ?? [];
    const { stage, reviewReasons } = deriveThoughtStage(card, pending);
    return {
      card,
      code: `THO-${String(idx + 1).padStart(2, '0')}`,
      stage,
      reviewReasons,
      pendingProposals: pending,
      childIds: childrenMap.get(card.id) ?? [],
    };
  });
}
