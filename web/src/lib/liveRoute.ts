import type { MetricQueryResult } from './coreTypes';
import type { MetricJumpIntent, ResolveResult } from './extendedTypes';
import type { IdeaCard } from './ideaTypes';

const CANONICAL_PROJECT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface IdeaCardJumpIntent {
  seq: number;
  projectId: string;
  cardId?: string | null;
  cardPath?: string | null;
  sessionKey?: string | null;
}

export interface DraftRecoveryResolution {
  projectId: string | null;
  cardId: string | null;
  cardPath: string | null;
  reason?: 'projects_loading' | 'project_not_found';
}

function validProjectString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || !CANONICAL_PROJECT_RE.test(trimmed)) return null;
  return trimmed;
}

export function matchIdeaCard<T extends Pick<IdeaCard, 'id' | 'path'>>(
  cards: readonly T[],
  intent: Pick<IdeaCardJumpIntent, 'cardId' | 'cardPath'>,
): T | null {
  if (intent.cardPath) {
    const byPath = cards.find(c => c.path === intent.cardPath);
    if (!byPath) return null;
    if (intent.cardId && byPath.id !== intent.cardId) return null;
    return byPath;
  }
  if (intent.cardId) {
    const matches = cards.filter(c => c.id === intent.cardId);
    return matches.length === 1 ? matches[0] : null;
  }
  return null;
}

export function resolveDraftRecoveryTarget(opts: {
  frontmatterProject: unknown;
  ownerProject: string | null;
  openedProject: string | null;
  currentProjectId: string;
  currentProjectCards?: readonly Pick<IdeaCard, 'id' | 'path'>[] | null;
  knownProjectIds: ReadonlySet<string> | null;
  cardId: unknown;
  cardPath: string | null;
}): DraftRecoveryResolution {
  const cardId = typeof opts.cardId === 'string' && opts.cardId.trim() ? opts.cardId : null;
  const cardPath = typeof opts.cardPath === 'string' && opts.cardPath.trim() ? opts.cardPath : null;

  // 1. Prefer the current project if it already visibly contains this exact card.
  const currentValid = validProjectString(opts.currentProjectId);
  if (currentValid && opts.currentProjectCards && matchIdeaCard(opts.currentProjectCards, { cardId, cardPath })) {
    return { projectId: currentValid, cardId, cardPath };
  }

  // Wait if the project directory has not finished loading yet.
  if (opts.knownProjectIds === null) {
    return { projectId: null, cardId, cardPath, reason: 'projects_loading' };
  }

  // 2. Otherwise prefer a valid existing owner project, then the project where the user opened it.
  const candidates = [
    validProjectString(opts.frontmatterProject),
    validProjectString(opts.ownerProject),
    validProjectString(opts.openedProject),
  ];
  for (const cand of candidates) {
    if (cand && opts.knownProjectIds.has(cand)) {
      return { projectId: cand, cardId, cardPath };
    }
  }
  return { projectId: null, cardId, cardPath, reason: 'project_not_found' };
}

export function metricJumpSelection({ range, step, runId }: MetricJumpIntent) {
  const applied: [number, number] | null = range ?? (step == null ? null : [step, step]);
  return {
    applied,
    draft: [String(applied?.[0] ?? ''), String(applied?.[1] ?? '')] as [string, string],
    clicked: step == null ? null : { step, runId: runId ?? undefined },
  };
}

// /resolve already selected the observations in a single read snapshot.
// Preserve each run's record IDs, even if its extrema occur at different steps.
export function metricEvidence(result: ResolveResult, seq: number): MetricJumpIntent {
  const { project, kind, selector, metric_key: key, id } = result;
  const data = result.data as MetricQueryResult;
  if (!key || !Array.isArray(data?.series) || data.x_axis !== 'step') throw new Error('Invalid metric resolution');
  const dynamic = selector === 'min' || selector === 'max' || selector === 'final';
  const series = data.series.filter(s => s.metric_key === key && s.points.length).map(s => {
    if (!dynamic) return s;
    const value = s.points[0].y;
    return { ...s, original_count: 1, downsampled: false,
      statistics: { count: value === null ? 0 : 1, min: value, mean: value, max: value } };
  });
  if (!series.length) throw new Error('No observations for address');
  let range: [number, number] | null = null;
  if (selector && !dynamic) {
    const [lo, hi = lo] = selector.split('..').map(Number);
    if (![lo, hi].every(Number.isSafeInteger) || lo > hi) throw new Error('Invalid metric step');
    range = [lo, hi];
  } else if (dynamic) {
    const first = series[0].points[0].step;
    if (series.every(s => s.points[0].step === first)) range = [first, first];
  }
  return {
    seq, projectId: project, metricKey: key, selector, series, range,
    runId: kind === 'run_metric' ? id : undefined, groupId: kind === 'group_metric' ? id : undefined,
    step: range && range[0] === range[1] ? range[0] : null,
  };
}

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
  rowId?: string;
  recordId?: number;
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

type RawSampleRowTuple =
  | [string, string, number, number]
  | [string, string, number, number, string]
  | [string, string, number, number, string, number];

function isSampleRowRef(value: unknown): value is RawSampleRowTuple {
  if (!Array.isArray(value) || value.length < 4 || value.length > 6) return false;
  if (
    typeof value[0] !== 'string' || value[0] === ''
    || typeof value[1] !== 'string' || value[1] === ''
    || !Number.isInteger(value[2])
    || !Number.isInteger(value[3])
  ) {
    return false;
  }
  if (value.length >= 5 && (typeof value[4] !== 'string' || value[4] === '')) {
    return false;
  }
  if (value.length === 6 && (!Number.isInteger(value[5]) || (value[5] as number) < 1)) {
    return false;
  }
  return true;
}

function parseSampleRowTuple(tuple: RawSampleRowTuple): SampleRowRef {
  const ref: SampleRowRef = {
    runId: tuple[0],
    key: tuple[1],
    step: tuple[2],
    rowIndex: tuple[3],
  };
  if (tuple.length >= 5) ref.rowId = tuple[4];
  if (tuple.length === 6) ref.recordId = tuple[5];
  return ref;
}

function encodeSampleRowTuple(row: SampleRowRef): RawSampleRowTuple {
  if (row.rowId) {
    if (typeof row.recordId === 'number' && Number.isInteger(row.recordId) && row.recordId >= 1) {
      return [row.runId, row.key, row.step, row.rowIndex, row.rowId, row.recordId];
    }
    return [row.runId, row.key, row.step, row.rowIndex, row.rowId];
  }
  return [row.runId, row.key, row.step, row.rowIndex];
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
      const ref: unknown[] = [req('run'), req('key'), Number(req('step') ?? NaN), Number(req('row') ?? NaN)];
      const rid = req('rid');
      const recRaw = req('rec');
      if (rid) {
        ref.push(rid);
        if (recRaw !== null) ref.push(Number(recRaw));
      } else if (recRaw !== null) {
        return null;
      }
      return isSampleRowRef(ref) ? { kind, row: parseSampleRowTuple(ref) } : null;
    }
    case 'compare-runs': {
      const left = req('a');
      const right = req('b');
      return left && right ? { kind, left, right } : null;
    }
    case 'compare-samples': {
      const list = parseJsonList(params.get('rows'));
      if (!list || !list.every(isSampleRowRef)) return null;
      return { kind, rows: list.map(parseSampleRowTuple) };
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
    case 'sample': {
      const out: Record<string, string> = {
        run: target.row.runId,
        key: target.row.key,
        step: String(target.row.step),
        row: String(target.row.rowIndex),
      };
      if (target.row.rowId) {
        out.rid = target.row.rowId;
        if (typeof target.row.recordId === 'number' && Number.isInteger(target.row.recordId) && target.row.recordId >= 1) {
          out.rec = String(target.row.recordId);
        }
      }
      return out;
    }
    case 'compare-runs':
      return { a: target.left, b: target.right };
    case 'compare-samples':
      return { rows: JSON.stringify(target.rows.map(encodeSampleRowTuple)) };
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
