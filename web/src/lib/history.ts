/** Helpers for classifying and naming rollout collaboration sessions in History. */

export function formatRolloutSessionTitle(sampleId: string, step: number, runLabel?: string): string {
  const cleanSample = sampleId.trim() || 'episode';
  return runLabel
    ? `Rollout: ${cleanSample} (${runLabel} · step ${step})`
    : `Rollout: ${cleanSample} · step ${step}`;
}

export function isRolloutSession(session: { title: string; idea_path: string | null }): boolean {
  if (session.idea_path) return false;
  const title = session.title.trim().toLowerCase();
  return (
    title.startsWith('rollout:')
    || title.startsWith('采样:')
    || title.startsWith('采样：')
    || title.includes('/episode/')
  );
}
