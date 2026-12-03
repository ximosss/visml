export type LiveSection =
  | 'overview'
  | 'runs'
  | 'table'
  | 'run'
  | 'compare'
  | 'groups'
  | 'artifacts'
  | 'episodes'
  | 'ideas'
  | 'history'
  | 'research';

export interface LiveRoute {
  project: string;
  page: LiveSection;
  pageId?: string;
  runId?: string;
  runTab?: RunDetailTab;
  compareLeft?: string;
  compareRight?: string;
}

export type RunDetailTab = 'overview' | 'charts' | 'system' | 'logs' | 'artifacts' | 'episodes';

const RUN_TABS = new Set<string>(['overview', 'charts', 'system', 'logs', 'artifacts', 'episodes']);

export function parseLiveRoute(hash: string): LiveRoute {
  const [rawPath, rawQuery = ''] = hash.split('?');
  const match =
    /^#\/p\/([^/]+)\/(?:(overview|runs|table|compare|groups|artifacts|episodes|ideas|history)|page\/([^/]+)|run\/([^/]+)(?:\/([^/]+))?)$/.exec(
      rawPath,
    );
  try {
    if (match) {
      const project = decodeURIComponent(match[1]);
      if (match[3]) {
        return { project, page: 'research', pageId: decodeURIComponent(match[3]) };
      }
      if (match[4]) {
        const runId = decodeURIComponent(match[4]);
        const tabRaw = match[5] ? decodeURIComponent(match[5]) : undefined;
        if (tabRaw && !RUN_TABS.has(tabRaw)) {
          return { project: '', page: 'overview' };
        }
        return {
          project,
          page: 'run',
          runId,
          ...(tabRaw ? { runTab: tabRaw as RunDetailTab } : {}),
        };
      }
      const section = match[2] as LiveSection;
      if (section === 'compare' && rawQuery) {
        const params = new URLSearchParams(rawQuery);
        const left = params.get('left') || undefined;
        const right = params.get('right') || undefined;
        return {
          project,
          page: 'compare',
          ...(left ? { compareLeft: left } : {}),
          ...(right ? { compareRight: right } : {}),
        };
      }
      return { project, page: section };
    }
  } catch {
    /* Malformed URL escapes must not crash the application. */
  }
  return { project: '', page: 'overview' };
}

export function liveHref(
  project: string,
  page: LiveSection,
  id?: string,
  extra?: { runTab?: RunDetailTab; compareLeft?: string; compareRight?: string },
): string {
  if (page === 'research' && !id) throw new Error('A research route requires a page ID');
  if (page === 'run' && !id) throw new Error('A run detail route requires a run ID');
  const base = `#/p/${encodeURIComponent(project)}`;
  if (page === 'research') return `${base}/page/${encodeURIComponent(id!)}`;
  if (page === 'run') {
    const tab = extra?.runTab && extra.runTab !== 'overview' ? `/${encodeURIComponent(extra.runTab)}` : '';
    return `${base}/run/${encodeURIComponent(id!)}${tab}`;
  }
  if (page === 'compare' && (extra?.compareLeft || extra?.compareRight)) {
    const params = new URLSearchParams();
    if (extra.compareLeft) params.set('left', extra.compareLeft);
    if (extra.compareRight) params.set('right', extra.compareRight);
    return `${base}/compare?${params.toString()}`;
  }
  return `${base}/${page}`;
}
