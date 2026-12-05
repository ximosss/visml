import type { ThoughtStage } from '../../lib/thoughtBlocks';

export function ThoughtStageGlyph({ stage, size = 15 }: { stage: ThoughtStage; size?: number }) {
  switch (stage) {
    case 'backlog':
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-label="Idea">
          <circle cx="8" cy="8" r="5.5" stroke="var(--ink-muted)" strokeWidth="1.4" strokeDasharray="2.3 2.1" />
        </svg>
      );
    case 'active':
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-label="Active">
          <circle cx="8" cy="8" r="5.5" stroke="var(--accent)" strokeWidth="1.4" opacity="0.35" />
          <path d="M8 2.5A5.5 5.5 0 0 1 13.5 8" stroke="var(--accent)" strokeWidth="1.7" strokeLinecap="round" />
          <circle cx="8" cy="8" r="2.1" fill="var(--accent)" />
        </svg>
      );
    case 'review':
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-label="Review">
          <circle cx="8" cy="8" r="5.7" stroke="var(--status-warn)" strokeWidth="1.4" />
          <circle cx="8" cy="8" r="2.7" fill="var(--status-warn)" />
        </svg>
      );
    case 'concluded':
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-label="Done">
          <circle cx="8" cy="8" r="6" fill="var(--status-ok-soft)" stroke="var(--status-ok)" strokeWidth="1.35" />
          <path d="M5.4 8.2 7.2 10 10.7 6.2" stroke="var(--status-ok)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case 'archived':
      return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-label="Archived">
          <circle cx="8" cy="8" r="5.5" stroke="var(--ink-muted)" strokeWidth="1.35" opacity="0.7" />
          <path d="M5.5 10.5 10.5 5.5" stroke="var(--ink-muted)" strokeWidth="1.35" strokeLinecap="round" opacity="0.7" />
        </svg>
      );
  }
}

export function RunStatusDot({ status }: { status: string }) {
  const s = status.toLowerCase();
  if (s === 'running' || s === 'active') {
    return (
      <span
        className="inline-block h-1.5 w-1.5 shrink-0 rounded-full animate-pulse"
        style={{ background: 'var(--status-ok)' }}
        title="Running"
      />
    );
  }
  if (s === 'failed' || s === 'crashed' || s === 'error') {
    return (
      <span
        className="inline-block h-1.5 w-1.5 shrink-0 rounded-full"
        style={{ background: 'var(--status-err)' }}
        title="Failed"
      />
    );
  }
  return null;
}
