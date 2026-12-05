export type WorkspaceTab = 'metrics' | 'rollouts' | 'artifacts';
export type ArtifactSubTab = 'model' | 'dataset' | 'lineage' | 'code';
export type LiveSection =
  | 'overview'
  | 'projects'
  | 'idea'
  | 'workspace'
  | 'history'
  | 'research'
  | 'run'
  | 'collab'
  | 'runs'
  | 'episodes';

export interface LiveRoute {
  project: string;
  page: LiveSection;
  workspaceTab?: WorkspaceTab;
  artifactTab?: ArtifactSubTab;
  pageId?: string;
  runId?: string;
  collabId?: string;
}

export interface LiveHrefOptions {
  workspaceTab?: WorkspaceTab;
  artifactTab?: ArtifactSubTab;
}

const WORKSPACE_TABS = new Set<WorkspaceTab>(['metrics', 'rollouts', 'artifacts']);
const ARTIFACT_TABS = new Set<ArtifactSubTab>(['model', 'dataset', 'lineage', 'code']);

export function parseLiveRoute(hash: string): LiveRoute {
  if (hash === '#/projects') {
    return { project: '', page: 'projects' };
  }

  const wsMatch = /^#\/p\/([^/]+)\/workspace(?:\/(metrics|rollouts|artifacts)(?:\/(model|dataset|lineage|code))?)?$/.exec(hash);
  try {
    if (wsMatch) {
      const project = decodeURIComponent(wsMatch[1]);
      const wsTab = (wsMatch[2] as WorkspaceTab | undefined) ?? 'metrics';
      const artTab = wsMatch[3] as ArtifactSubTab | undefined;
      if (artTab && wsTab !== 'artifacts') {
        return { project: '', page: 'overview' };
      }
      return {
        project,
        page: 'workspace',
        workspaceTab: WORKSPACE_TABS.has(wsTab) ? wsTab : 'metrics',
        ...(wsTab === 'artifacts' ? { artifactTab: artTab && ARTIFACT_TABS.has(artTab) ? artTab : 'model' } : {}),
      };
    }

    const match = /^#\/p\/([^/]+)\/(?:(overview|runs|idea|history|episodes)|page\/([^/]+)|run\/([^/]+)|collab\/([^/]+))$/.exec(hash);
    if (match) {
      const project = decodeURIComponent(match[1]);
      if (match[3]) {
        return { project, page: 'research', pageId: decodeURIComponent(match[3]) };
      }
      if (match[4]) {
        return { project, page: 'run', runId: decodeURIComponent(match[4]) };
      }
      if (match[5]) {
        return { project, page: 'collab', collabId: decodeURIComponent(match[5]) };
      }
      return { project, page: match[2] as LiveSection };
    }
  } catch { /* Malformed URL escapes must not crash the application. */ }
  return { project: '', page: 'overview' };
}

export function liveHref(project: string, page: LiveSection, idOrOpts?: string | LiveHrefOptions): string {
  if (!project) {
    return page === 'projects' ? '#/projects' : '#/';
  }
  const encodedProject = encodeURIComponent(project);
  if (page === 'research') {
    if (typeof idOrOpts !== 'string' || !idOrOpts) throw new Error('A research route requires a page ID');
    return `#/p/${encodedProject}/page/${encodeURIComponent(idOrOpts)}`;
  }
  if (page === 'run') {
    if (typeof idOrOpts !== 'string' || !idOrOpts) throw new Error('A run route requires a run ID');
    return `#/p/${encodedProject}/run/${encodeURIComponent(idOrOpts)}`;
  }
  if (page === 'collab') {
    if (typeof idOrOpts !== 'string' || !idOrOpts) throw new Error('A collab route requires a session ID');
    return `#/p/${encodedProject}/collab/${encodeURIComponent(idOrOpts)}`;
  }
  if (page === 'workspace') {
    const opts = typeof idOrOpts === 'object' && idOrOpts ? idOrOpts : {};
    const wsTab = opts.workspaceTab ?? 'metrics';
    if (wsTab === 'artifacts' && opts.artifactTab) {
      return `#/p/${encodedProject}/workspace/artifacts/${opts.artifactTab}`;
    }
    return `#/p/${encodedProject}/workspace/${wsTab}`;
  }
  return `#/p/${encodedProject}/${page}`;
}

export function resolveWorkspaceTab(route: LiveRoute): WorkspaceTab {
  if (route.page === 'episodes') return 'rollouts';
  if (route.page === 'runs') return 'metrics';
  return route.workspaceTab ?? 'metrics';
}
