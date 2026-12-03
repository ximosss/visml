export type LiveSection = 'overview' | 'runs' | 'run' | 'idea' | 'history' | 'episodes' | 'research';
export interface LiveRoute { project: string; page: LiveSection; pageId?: string; runId?: string }

export function parseLiveRoute(hash: string): LiveRoute {
  const match = /^#\/p\/([^/]+)\/(?:(overview|runs|idea|history|episodes)|page\/([^/]+)|run\/([^/]+))$/.exec(hash);
  try {
    if (match) {
      const project = decodeURIComponent(match[1]);
      if (match[3]) {
        return { project, page: 'research', pageId: decodeURIComponent(match[3]) };
      }
      if (match[4]) {
        return { project, page: 'run', runId: decodeURIComponent(match[4]) };
      }
      return { project, page: match[2] as LiveSection };
    }
  } catch { /* Malformed URL escapes must not crash the application. */ }
  return { project: '', page: 'overview' };
}

export function liveHref(project: string, page: LiveSection, id?: string): string {
  if (page === 'research' && !id) throw new Error('A research route requires a page ID');
  if (page === 'run' && !id) throw new Error('A run route requires a run ID');
  if (page === 'research') return `#/p/${encodeURIComponent(project)}/page/${encodeURIComponent(id!)}`;
  if (page === 'run') return `#/p/${encodeURIComponent(project)}/run/${encodeURIComponent(id!)}`;
  return `#/p/${encodeURIComponent(project)}/${page}`;
}
