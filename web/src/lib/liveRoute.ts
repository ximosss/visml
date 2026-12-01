export type LiveSection = 'overview' | 'runs' | 'idea' | 'history' | 'research';
export interface LiveRoute { project: string; page: LiveSection; pageId?: string }

export function parseLiveRoute(hash: string): LiveRoute {
  const match = /^#\/p\/([^/]+)\/(?:(overview|runs|idea|history)|page\/([^/]+))$/.exec(hash);
  try {
    if (match) {
      return {
        project: decodeURIComponent(match[1]),
        page: match[3] ? 'research' : (match[2] as LiveSection),
        ...(match[3] ? { pageId: decodeURIComponent(match[3]) } : {}),
      };
    }
  } catch { /* Malformed URL escapes must not crash the application. */ }
  return { project: '', page: 'overview' };
}

export function liveHref(project: string, page: LiveSection, pageId?: string): string {
  if (page === 'research' && !pageId) throw new Error('A research route requires a page ID');
  return `#/p/${encodeURIComponent(project)}/${page === 'research' ? `page/${encodeURIComponent(pageId!)}` : page}`;
}
