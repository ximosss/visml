import type { Project } from './coreTypes';

export const FRONT_PAGE_MAX_PROJECTS = 5;

export function sortProjectsByLatest(projects: readonly Project[]): Project[] {
  return [...projects].sort((a, b) => {
    const ta = a.last_opened_at ?? 0;
    const tb = b.last_opened_at ?? 0;
    if (tb !== ta) return tb - ta;
    return (a.name || a.id).localeCompare(b.name || b.id);
  });
}

export function selectRecentProjects(
  projects: readonly Project[],
  limit = FRONT_PAGE_MAX_PROJECTS,
): Project[] {
  return sortProjectsByLatest(projects).slice(0, Math.max(0, limit));
}
