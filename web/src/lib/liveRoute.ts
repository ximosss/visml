export type WorkspaceTab = 'metrics' | 'rollouts' | 'artifacts';
export type ArtifactSubTab = 'model' | 'dataset' | 'lineage';
export type LiveSection =
  | 'overview'
  | 'projects'
  | 'idea'
  | 'workspace'
  | 'run'
  | 'runs'
  | 'episodes'
  | 'view';

/** One table/sample row, addressable without in-memory state so a tab survives reloads. */
export interface SampleRowRef {
  runId: string;
  key: string;
  step: number;
  rowIndex: number;
}

/** Content that can be opened as an in-app tab next to Overview / Ideas / Workspace. */
export type ViewTarget =
  | { kind: 'panel'; panel: 'logged' | 'custom' | 'viz'; id: string }
  | { kind: 'table'; key: string }
  | { kind: 'trace'; episodeId: string }
  | { kind: 'sample'; row: SampleRowRef }
  | { kind: 'compare-runs'; left: string; right: string }
  | { kind: 'compare-samples'; rows: SampleRowRef[] }
  | { kind: 'compare-traces'; episodeIds: string[] };

export type ViewKind = ViewTarget['kind'];

export interface LiveRoute {
  project: string;
  page: LiveSection;
  workspaceTab?: WorkspaceTab;
  artifactTab?: ArtifactSubTab;
  runId?: string;
  view?: ViewTarget;
  viewTitle?: string;
}

export interface LiveHrefOptions {
  workspaceTab?: WorkspaceTab;
  artifactTab?: ArtifactSubTab;
}

const WORKSPACE_TABS = new Set<WorkspaceTab>(['metrics', 'rollouts', 'artifacts']);
const ARTIFACT_TABS = new Set<ArtifactSubTab>(['model', 'dataset', 'lineage']);

export function parseLiveRoute(hash: string): LiveRoute {
  if (hash === '#/projects') {
    return { project: '', page: 'projects' };
  }

  const wsMatch = /^#\/p\/([^/]+)\/workspace(?:\/(metrics|rollouts|artifacts)(?:\/(model|dataset|lineage))?)?$/.exec(hash);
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

    const viewMatch = /^#\/p\/([^/?]+)\/view\/([a-z-]+)\?(.*)$/.exec(hash);
    if (viewMatch) {
      const params = new URLSearchParams(viewMatch[3]);
      const view = parseViewTarget(viewMatch[2], params);
      if (view) {
        const title = params.get('t');
        return {
          project: decodeURIComponent(viewMatch[1]),
          page: 'view',
          view,
          ...(title ? { viewTitle: title } : {}),
        };
      }
      return { project: '', page: 'overview' };
    }

    const match = /^#\/p\/([^/]+)\/(?:(overview|runs|idea|episodes)|run\/([^/]+))$/.exec(hash);
    if (match) {
      const project = decodeURIComponent(match[1]);
      if (match[3]) {
        return { project, page: 'run', runId: decodeURIComponent(match[3]) };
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
  if (page === 'run') {
    if (typeof idOrOpts !== 'string' || !idOrOpts) throw new Error('A run route requires a run ID');
    return `#/p/${encodedProject}/run/${encodeURIComponent(idOrOpts)}`;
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

function isSampleRowRef(value: unknown): value is [string, string, number, number] {
  return (
    Array.isArray(value)
    && value.length === 4
    && typeof value[0] === 'string' && value[0] !== ''
    && typeof value[1] === 'string' && value[1] !== ''
    && Number.isInteger(value[2])
    && Number.isInteger(value[3])
  );
}

function parseJsonList(raw: string | null): unknown[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function parseViewTarget(kind: string, params: URLSearchParams): ViewTarget | null {
  const req = (name: string) => params.get(name) || null;
  switch (kind) {
    case 'panel': {
      const panel = req('p');
      const id = req('id');
      return id && (panel === 'logged' || panel === 'custom' || panel === 'viz') ? { kind, panel, id } : null;
    }
    case 'table': {
      const key = req('key');
      return key ? { kind, key } : null;
    }
    case 'trace': {
      const episodeId = req('ep');
      return episodeId ? { kind, episodeId } : null;
    }
    case 'sample': {
      const ref = [req('run'), req('key'), Number(req('step') ?? NaN), Number(req('row') ?? NaN)];
      return isSampleRowRef(ref) ? { kind, row: { runId: ref[0], key: ref[1], step: ref[2], rowIndex: ref[3] } } : null;
    }
    case 'compare-runs': {
      const left = req('a');
      const right = req('b');
      return left && right ? { kind, left, right } : null;
    }
    case 'compare-samples': {
      const list = parseJsonList(params.get('rows'));
      if (!list || !list.every(isSampleRowRef)) return null;
      return { kind, rows: list.map(([runId, key, step, rowIndex]) => ({ runId, key, step, rowIndex })) };
    }
    case 'compare-traces': {
      const list = parseJsonList(params.get('eps'));
      if (!list || !list.every(id => typeof id === 'string' && id !== '')) return null;
      return { kind, episodeIds: list as string[] };
    }
    default:
      return null;
  }
}

function viewTargetParams(target: ViewTarget): Record<string, string> {
  switch (target.kind) {
    case 'panel':
      return { p: target.panel, id: target.id };
    case 'table':
      return { key: target.key };
    case 'trace':
      return { ep: target.episodeId };
    case 'sample':
      return { run: target.row.runId, key: target.row.key, step: String(target.row.step), row: String(target.row.rowIndex) };
    case 'compare-runs':
      return { a: target.left, b: target.right };
    case 'compare-samples':
      return { rows: JSON.stringify(target.rows.map(r => [r.runId, r.key, r.step, r.rowIndex])) };
    case 'compare-traces':
      return { eps: JSON.stringify(target.episodeIds) };
  }
}

/** Stable identity of a view tab (title excluded), used to de-duplicate open tabs. */
export function viewTabKey(project: string, target: ViewTarget): string {
  return viewHref(project, target);
}

export function viewHref(project: string, target: ViewTarget, title?: string): string {
  const params = new URLSearchParams(viewTargetParams(target));
  if (title) params.set('t', title);
  return `#/p/${encodeURIComponent(project)}/view/${target.kind}?${params.toString()}`;
}

/** Panel and metrics-table tabs render inside the live workspace so they follow its run selection and settings. */
export function isWorkspaceFocusView(target: ViewTarget | undefined): target is Extract<ViewTarget, { kind: 'panel' | 'table' }> {
  return target?.kind === 'panel' || target?.kind === 'table';
}

export function resolveWorkspaceTab(route: LiveRoute): WorkspaceTab {
  if (route.page === 'episodes') return 'rollouts';
  if (route.page === 'runs') return 'metrics';
  return route.workspaceTab ?? 'metrics';
}
