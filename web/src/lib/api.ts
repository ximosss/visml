import type {
  AgentProfile, CancelTurnResult, ContextCompileRequest, ContextSnapshot, NoteProposal,
  PageDeleteResult, PageOpenRequest, PageOpenResult, PagePatchRequest, PageRecord,
  PermissionDecisionResult, SaveAnswerRequest, SaveAnswerResult, ThreadEvent,
  ThreadSubscription, Turn, TurnStartRequest,
} from './researchTypes';
import type {
  CardSelectionResult, IdeaCard, IdeaCreateRequest, IdeaLineage, IdeaProposalRequest,
  IdeaSnapshot, IdeaStatus, IdeaUpdateRequest, MaintenanceCompileRequest, MaintenanceSession,
  MetricCardRecord, NoteFile, NoteProposalCreateRequest, NoteSearchHit, NoteTreeEntry,
  ProjectPatchRequest, RunGroup, RunGroupSaveRequest,
} from './ideaTypes';
import type {
  AnalysisSaveNoteRequest, AnalysisStatusResult, ArtifactCatalogEntry, CardApplicabilityResult,
  CardChainResult, CardCitationContent, ChartComment, ChartCommentCreateRequest,
  ChartCommentPatchRequest, ContextSearchRequest, ContextSearchResult, DiagnosticsReport,
  EpisodeDetail, EpisodeQueryRequest, EpisodeQueryResult, EpisodeWriteRequest,
  GroupAggregateRequest, GroupAggregateResult, ImportJobRecord, LayoutRecord, LayoutSaveRequest,
  NoteVerifyResult, ProjectStateResult, ResolveRequest, ResolveResult, RunArtifactsResult,
  RunCompareRequest, RunCompareResult, RunConsoleResult, RunQueryRequest, RunResourceRecord,
  RunSystemLogsResult, TableCatalogEntry, TableQueryRequest, TableQueryResult,
} from './extendedTypes';
export type * from './researchTypes';
export type * from './ideaTypes';
export type * from './extendedTypes';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export interface Project {
  id: string;
  name?: string | null;
  brief?: string | null;
  repo?: string | null;
  primary_metric?: string | null;
  target?: number | null;
  baseline_run?: string | null;
  last_opened_at: number | null;
}

export interface Producer {
  id: string;
  run_id: string;
  label: string;
  pid: number;
  identity: string;
  is_primary: number;
  is_finisher: number;
  status: string;
  started_at: number;
  last_seen: number;
  finished_at: number | null;
  write_failures: number;
  alive: boolean;
  config?: JsonObject;
  provenance?: JsonObject;
}

export interface Run {
  id: string;
  name: string;
  config: JsonObject;
  status: string;
  shared: {
    producers: Producer[];
    active_count: number;
    finish_requested: boolean;
    canonical_config_owner: 'primary';
    interrupted_attempts: number;
  } | null;
  exit_code: number | null;
  last_step: number | null;
  last_timestamp: string | null;
  row_count: number;
  revision: number;
  summary: JsonObject;
  tags: string[];
  notes: string;
  groups: string[];
  source: string;
  provenance: JsonObject;
}

export interface RunQueryResult {
  items: Run[];
  total: number;
  groups: Record<string, string[]> | null;
}

interface RunPageQuery {
  offset: number;
  limit: number;
  sort_by: 'id';
}

export interface RunDetail extends Run {
  origins: { metric_key: string; file: string | null; line: number | null }[];
  attempts: { id: number; started_at: number; provenance: JsonObject }[];
}

export interface Metric {
  key: string;
  section: string;
  runs: string[];
  count: number;
  numeric: boolean;
}

export type XAxis = 'step' | 'timestamp' | 'record' | 'defined';
export interface MetricQuery {
  run_ids: string[];
  metric_keys: string[];
  x_axis: XAxis;
  max_points: number;
  smooth?: number;
  range?: [number, number] | null;
}

export interface MetricPoint {
  x: number;
  y: number | null;
  step: number;
  record_id: number;
  timestamp: string;
  nonfinite?: 'NaN' | 'Infinity' | '-Infinity';
  producer_id?: string;
  raw_y?: number;
}

export interface MetricQueryResult {
  series: {
    run_id: string;
    metric_key: string;
    revision: number;
    points: MetricPoint[];
    original_count: number;
    downsampled: boolean;
    algorithm: 'minmax' | 'none';
    next_cursor: number | null;
    statistics: { count: number; min: number | null; max: number | null; mean: number | null };
  }[];
  watermark: Record<string, number>;
  x_axis: XAxis;
  axis_definitions: Record<string, Record<string, string | null>> | null;
  producer_ids: string[] | null;
  smooth: number;
  read_at: number;
}

export type ConnectionStatus = 'connecting' | 'live' | 'reconnecting' | 'unauthorized';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details: unknown = null,
    public readonly request_id: string | null = null,
  ) {
    super(`HTTP ${status} (${code}): ${message}`);
    this.name = 'ApiError';
  }
}

function isThreadEvent(value: unknown): value is ThreadEvent {
  if (!value || typeof value !== 'object') return false;
  const event = value as Partial<ThreadEvent>;
  return typeof event.thread_id === 'string' && Number.isSafeInteger(event.seq) && (event.seq ?? 0) > 0
    && (event.turn_id === null || typeof event.turn_id === 'string')
    && typeof event.type === 'string' && typeof event.ts === 'number'
    && !!event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload);
}

const base = '/api/vis/v1';
const projectPath = (project: string) => `/projects/${encodeURIComponent(project)}`;

/** Same-origin client. Credentials live only in this instance, never in browser storage. */
export class Api {
  constructor(private readonly token: string = '') {}

  private async request<T>(path: string, signal?: AbortSignal, body?: unknown, method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'): Promise<T> {
    const response = await fetch(base + path, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      signal,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const text = await response.text(); // Preserve AbortError, including while reading the body.
      let payload: unknown;
      try { payload = JSON.parse(text); } catch { /* Proxies may return plain text/HTML. */ }
      const error = payload && typeof payload === 'object' && 'error' in payload ? payload.error : null;
      const fields = error && typeof error === 'object' ? error : {};
      throw new ApiError(
        response.status,
        'code' in fields && typeof fields.code === 'string' ? fields.code : 'http_error',
        'message' in fields && typeof fields.message === 'string'
          ? fields.message : text.trim().slice(0, 500) || response.statusText || 'Request failed',
        'details' in fields ? fields.details : null,
        'request_id' in fields && typeof fields.request_id === 'string'
          ? fields.request_id : response.headers.get('X-Request-ID'),
      );
    }
    return response.json() as Promise<T>;
  }

  projects(signal?: AbortSignal): Promise<Project[]> {
    return this.request('/projects', signal);
  }

  async runs(project: string, signal?: AbortSignal): Promise<Run[]> {
    const runs: Run[] = [];
    let offset = 0;
    while (true) {
      const query: RunPageQuery = { offset, limit: 500, sort_by: 'id' };
      const page = await this.request<RunQueryResult>(`${projectPath(project)}/runs/query`, signal, query);
      runs.push(...page.items);
      offset += page.items.length;
      // An empty page also terminates if runs were removed between requests.
      if (offset >= page.total || page.items.length === 0) return runs;
    }
  }

  run(project: string, rid: string, signal?: AbortSignal): Promise<RunDetail> {
    return this.request(`${projectPath(project)}/runs/${encodeURIComponent(rid)}`, signal);
  }

  catalog(project: string, signal?: AbortSignal): Promise<Metric[]> {
    return this.request(`${projectPath(project)}/metrics/catalog`, signal);
  }

  query(project: string, query: MetricQuery, signal?: AbortSignal): Promise<MetricQueryResult> {
    return this.request(`${projectPath(project)}/metrics/query`, signal, query);
  }

  tableCatalog(project: string, signal?: AbortSignal): Promise<TableCatalogEntry[]> {
    return this.request(`${projectPath(project)}/tables/catalog`, signal);
  }

  queryTables(project: string, query: TableQueryRequest, signal?: AbortSignal): Promise<TableQueryResult> {
    return this.request(`${projectPath(project)}/tables/query`, signal, query, 'POST');
  }

  async fetchProjectMedia(project: string, relativePath: string, signal?: AbortSignal): Promise<Blob> {
    const response = await fetch(
      `${base}${projectPath(project)}/media?path=${encodeURIComponent(relativePath)}`,
      { headers: { Authorization: `Bearer ${this.token}` }, signal },
    );
    if (!response.ok) {
      throw new ApiError(response.status, 'http_error', response.statusText || 'Media download failed');
    }
    return response.blob();
  }

  pages(project: string, signal?: AbortSignal): Promise<PageRecord[]> {
    return this.request(`${projectPath(project)}/pages`, signal);
  }

  openPage(project: string, body: PageOpenRequest, signal?: AbortSignal): Promise<PageOpenResult> {
    return this.request(`${projectPath(project)}/pages/open`, signal, body);
  }

  page(project: string, id: string, signal?: AbortSignal): Promise<PageRecord> {
    return this.request(`${projectPath(project)}/pages/${encodeURIComponent(id)}`, signal);
  }

  patchPage(project: string, id: string, body: PagePatchRequest, signal?: AbortSignal): Promise<PageRecord> {
    return this.request(`${projectPath(project)}/pages/${encodeURIComponent(id)}`, signal, body, 'PATCH');
  }

  deletePage(project: string, id: string, signal?: AbortSignal): Promise<PageDeleteResult> {
    return this.request(`${projectPath(project)}/pages/${encodeURIComponent(id)}`, signal, undefined, 'DELETE');
  }

  agents(signal?: AbortSignal): Promise<AgentProfile[]> {
    return this.request('/agents', signal);
  }

  compileContext(project: string, body: ContextCompileRequest, signal?: AbortSignal): Promise<ContextSnapshot> {
    return this.request(`${projectPath(project)}/contexts/compile`, signal, body);
  }

  startTurn(project: string, thread: string, body: TurnStartRequest, signal?: AbortSignal): Promise<Turn> {
    return this.request(`${projectPath(project)}/threads/${encodeURIComponent(thread)}/turns`, signal, body);
  }

  /** Drain HTTP cursor pages; seq is a thread-local cursor, not an array offset. */
  async events(project: string, thread: string, after = 0, signal?: AbortSignal): Promise<ThreadEvent[]> {
    const result: ThreadEvent[] = [];
    let cursor = after;
    while (true) {
      const batch = await this.request<ThreadEvent[]>(`${projectPath(project)}/threads/${encodeURIComponent(thread)}/events?after=${encodeURIComponent(cursor)}&limit=500`, signal);
      result.push(...batch);
      if (batch.length < 500) return result;
      const next = Math.max(...batch.map(event => event.seq));
      if (next <= cursor) throw new Error('Thread event cursor did not advance');
      cursor = next;
    }
  }

  cancelTurn(project: string, _thread: string, turn: string, signal?: AbortSignal): Promise<CancelTurnResult> {
    return this.request(`${projectPath(project)}/turns/${encodeURIComponent(turn)}/cancel`, signal, undefined, 'POST');
  }

  decidePermission(project: string, _thread: string, permission: string, optionId: string | null, signal?: AbortSignal): Promise<PermissionDecisionResult> {
    return this.request(`${projectPath(project)}/permissions/${encodeURIComponent(permission)}/decision`, signal, { option_id: optionId });
  }

  saveAnswer(project: string, thread: string, turn: string, body: SaveAnswerRequest, signal?: AbortSignal): Promise<SaveAnswerResult> {
    return this.request(`${projectPath(project)}/threads/${encodeURIComponent(thread)}/turns/${encodeURIComponent(turn)}/note`, signal, body);
  }

  noteProposal(id: string, signal?: AbortSignal): Promise<NoteProposal> {
    return this.request(`/note-changes/${encodeURIComponent(id)}`, signal);
  }

  createProject(body: { id: string } & ProjectPatchRequest, signal?: AbortSignal): Promise<Project> {
    return this.request('/projects', signal, body, 'POST');
  }

  updateProject(project: string, body: ProjectPatchRequest, signal?: AbortSignal): Promise<Project> {
    return this.request(`${projectPath(project)}`, signal, body, 'PATCH');
  }

  openProject(project: string, signal?: AbortSignal): Promise<Project> {
    return this.request(`${projectPath(project)}/open`, signal, {}, 'POST');
  }

  groups(project: string, signal?: AbortSignal): Promise<RunGroup[]> {
    return this.request(`${projectPath(project)}/groups`, signal);
  }

  ideas(project: string, signal?: AbortSignal): Promise<IdeaSnapshot> {
    return this.request(`${projectPath(project)}/ideas`, signal);
  }

  createIdea(project: string, body: IdeaCreateRequest, signal?: AbortSignal): Promise<IdeaCard> {
    return this.request(`${projectPath(project)}/ideas`, signal, body, 'POST');
  }

  updateIdea(body: IdeaUpdateRequest, signal?: AbortSignal): Promise<IdeaCard> {
    return this.request('/ideas/properties', signal, body, 'PATCH');
  }

  setIdeaStatus(path: string, status: IdeaStatus, expectedHash: string, signal?: AbortSignal): Promise<IdeaCard> {
    return this.request('/ideas/status', signal, { path, status, expected_hash: expectedHash }, 'POST');
  }

  readNote(path: string, signal?: AbortSignal): Promise<NoteFile> {
    return this.request(`/notes/${path.split('/').map(encodeURIComponent).join('/')}`, signal);
  }

  writeNote(path: string, text: string, expectedHash?: string | null, signal?: AbortSignal): Promise<NoteFile> {
    return this.request(
      `/notes/${path.split('/').map(encodeURIComponent).join('/')}`,
      signal,
      { text, ...(expectedHash ? { expected_hash: expectedHash } : {}) },
      'PUT',
    );
  }

  noteChanges(project: string, status?: 'proposed' | 'applied' | 'rejected', signal?: AbortSignal): Promise<NoteProposal[]> {
    const query = status ? `?status=${encodeURIComponent(status)}` : '';
    return this.request(`${projectPath(project)}/note-changes${query}`, signal);
  }

  applyNoteChange(id: string, signal?: AbortSignal): Promise<NoteProposal> {
    return this.request(`/note-changes/${encodeURIComponent(id)}/apply`, signal, {}, 'POST');
  }

  rejectNoteChange(id: string, signal?: AbortSignal): Promise<NoteProposal> {
    return this.request(`/note-changes/${encodeURIComponent(id)}/reject`, signal, {}, 'POST');
  }

  cardSelection(project: string, metricKey: string, runIds: string[], signal?: AbortSignal): Promise<CardSelectionResult> {
    return this.request(`${projectPath(project)}/cards/selection`, signal, { metric_key: metricKey, run_ids: runIds }, 'POST');
  }

  cards(project: string, metricKey?: string, signal?: AbortSignal): Promise<MetricCardRecord[]> {
    const query = metricKey ? `?metric_key=${encodeURIComponent(metricKey)}` : '';
    return this.request(`${projectPath(project)}/cards${query}`, signal);
  }

  proposeCard(project: string, payload: JsonObject, signal?: AbortSignal): Promise<MetricCardRecord> {
    return this.request(`${projectPath(project)}/cards/proposals`, signal, { payload }, 'POST');
  }

  getCard(project: string, cardId: string, signal?: AbortSignal): Promise<MetricCardRecord> {
    return this.request(`${projectPath(project)}/cards/${encodeURIComponent(cardId)}`, signal);
  }

  cardCitation(project: string, cardId: string, index: number, signal?: AbortSignal): Promise<CardCitationContent> {
    return this.request(`${projectPath(project)}/cards/${encodeURIComponent(cardId)}/citations/${index}`, signal);
  }

  cardApplicability(project: string, cardId: string, runId: string, signal?: AbortSignal): Promise<CardApplicabilityResult> {
    return this.request(`${projectPath(project)}/cards/${encodeURIComponent(cardId)}/runs/${encodeURIComponent(runId)}`, signal);
  }

  resolveCardChain(project: string, cardId: string, body: { run_id: string; step?: number | null }, signal?: AbortSignal): Promise<CardChainResult> {
    return this.request(`${projectPath(project)}/cards/${encodeURIComponent(cardId)}/chain`, signal, body, 'POST');
  }

  diagnostics(checkStorage = false, signal?: AbortSignal): Promise<DiagnosticsReport> {
    return this.request(`/diagnostics${checkStorage ? '?check_storage=1' : ''}`, signal);
  }

  projectInfo(project: string, signal?: AbortSignal): Promise<Project> {
    return this.request(`${projectPath(project)}`, signal);
  }

  projectState(project: string, signal?: AbortSignal): Promise<ProjectStateResult> {
    return this.request(`${projectPath(project)}/state`, signal);
  }

  queryRuns(project: string, query: RunQueryRequest, signal?: AbortSignal): Promise<RunQueryResult> {
    return this.request(`${projectPath(project)}/runs/query`, signal, query, 'POST');
  }

  compareRuns(project: string, body: RunCompareRequest, signal?: AbortSignal): Promise<RunCompareResult> {
    return this.request(`${projectPath(project)}/runs/compare`, signal, body, 'POST');
  }

  runSystemLogs(project: string, rid: string, after = 0, limit = 200, signal?: AbortSignal): Promise<RunSystemLogsResult> {
    return this.request(`${projectPath(project)}/runs/${encodeURIComponent(rid)}/logs?after=${encodeURIComponent(after)}&limit=${encodeURIComponent(limit)}`, signal);
  }

  runConsole(project: string, rid: string, stream: 'stderr' | 'stdout' = 'stderr', offset = 0, limit = 65536, signal?: AbortSignal): Promise<RunConsoleResult> {
    return this.request(`${projectPath(project)}/runs/${encodeURIComponent(rid)}/console?stream=${encodeURIComponent(stream)}&offset=${encodeURIComponent(offset)}&limit=${encodeURIComponent(limit)}`, signal);
  }

  runResources(project: string, rid: string, signal?: AbortSignal): Promise<RunResourceRecord[]> {
    return this.request(`${projectPath(project)}/runs/${encodeURIComponent(rid)}/resources`, signal);
  }

  async fetchRunResource(project: string, rid: string, resourceId: string, signal?: AbortSignal): Promise<Blob> {
    const response = await fetch(
      `${base}${projectPath(project)}/runs/${encodeURIComponent(rid)}/resources/${encodeURIComponent(resourceId)}`,
      { headers: { Authorization: `Bearer ${this.token}` }, signal },
    );
    if (!response.ok) {
      throw new ApiError(response.status, 'http_error', response.statusText || 'Resource download failed');
    }
    return response.blob();
  }

  saveGroup(project: string, body: RunGroupSaveRequest, signal?: AbortSignal): Promise<RunGroup> {
    return this.request(`${projectPath(project)}/groups`, signal, body, 'POST');
  }

  addGroupRun(project: string, groupId: string, runId: string, signal?: AbortSignal): Promise<RunGroup> {
    return this.request(`${projectPath(project)}/groups/${encodeURIComponent(groupId)}/runs/${encodeURIComponent(runId)}`, signal, undefined, 'PUT');
  }

  removeGroupRun(project: string, groupId: string, runId: string, signal?: AbortSignal): Promise<RunGroup> {
    return this.request(`${projectPath(project)}/groups/${encodeURIComponent(groupId)}/runs/${encodeURIComponent(runId)}`, signal, undefined, 'DELETE');
  }

  aggregateGroup(project: string, groupId: string, body: GroupAggregateRequest, signal?: AbortSignal): Promise<GroupAggregateResult> {
    return this.request(`${projectPath(project)}/groups/${encodeURIComponent(groupId)}/aggregate`, signal, body, 'POST');
  }

  getLayout(project: string, name = 'runs', signal?: AbortSignal): Promise<LayoutRecord> {
    return this.request(`${projectPath(project)}/layouts/${encodeURIComponent(name)}`, signal);
  }

  saveLayout(project: string, name: string, body: LayoutSaveRequest, signal?: AbortSignal): Promise<LayoutRecord> {
    return this.request(`${projectPath(project)}/layouts/${encodeURIComponent(name)}`, signal, body, 'PUT');
  }

  resolve(body: ResolveRequest, signal?: AbortSignal): Promise<ResolveResult> {
    return this.request('/resolve', signal, body, 'POST');
  }

  searchContext(project: string, body: ContextSearchRequest, signal?: AbortSignal): Promise<ContextSearchResult> {
    return this.request(`${projectPath(project)}/contexts/search`, signal, body, 'POST');
  }

  contextSnapshot(project: string, id: string, signal?: AbortSignal): Promise<ContextSnapshot> {
    return this.request(`${projectPath(project)}/contexts/${encodeURIComponent(id)}`, signal);
  }

  comments(project: string, pageId: string, limit = 100, offset = 0, signal?: AbortSignal): Promise<ChartComment[]> {
    return this.request(`${projectPath(project)}/pages/${encodeURIComponent(pageId)}/comments?limit=${encodeURIComponent(limit)}&offset=${encodeURIComponent(offset)}`, signal);
  }

  createComment(project: string, pageId: string, body: ChartCommentCreateRequest, signal?: AbortSignal): Promise<ChartComment> {
    return this.request(`${projectPath(project)}/pages/${encodeURIComponent(pageId)}/comments`, signal, body, 'POST');
  }

  updateComment(project: string, commentId: string, body: ChartCommentPatchRequest, signal?: AbortSignal): Promise<ChartComment> {
    return this.request(`${projectPath(project)}/comments/${encodeURIComponent(commentId)}`, signal, body, 'PATCH');
  }

  deleteComment(project: string, commentId: string, expectedRevision: number, signal?: AbortSignal): Promise<ChartComment> {
    return this.request(`${projectPath(project)}/comments/${encodeURIComponent(commentId)}`, signal, { expected_revision: expectedRevision }, 'DELETE');
  }

  proposeAnalysis(project: string, payload: JsonObject, signal?: AbortSignal): Promise<{ id: string; payload: JsonObject }> {
    return this.request(`${projectPath(project)}/analyses/proposals`, signal, { payload }, 'POST');
  }

  analysisStatus(project: string, analysisId: string, signal?: AbortSignal): Promise<AnalysisStatusResult> {
    return this.request(`${projectPath(project)}/analyses/${encodeURIComponent(analysisId)}`, signal);
  }

  saveAnalysisNote(project: string, analysisId: string, body: AnalysisSaveNoteRequest, signal?: AbortSignal): Promise<SaveAnswerResult> {
    return this.request(`${projectPath(project)}/analyses/${encodeURIComponent(analysisId)}/note`, signal, body, 'POST');
  }

  listNotes(project?: string, signal?: AbortSignal): Promise<NoteFile[]> {
    const query = project ? `?project=${encodeURIComponent(project)}` : '';
    return this.request(`/notes${query}`, signal);
  }

  notesTree(project: string, signal?: AbortSignal): Promise<NoteTreeEntry[]> {
    return this.request(`${projectPath(project)}/notes/tree`, signal);
  }

  searchNotes(project: string, q: string, limit = 100, signal?: AbortSignal): Promise<NoteSearchHit[]> {
    return this.request(`${projectPath(project)}/notes/search?q=${encodeURIComponent(q)}&limit=${encodeURIComponent(limit)}`, signal);
  }

  verifyNote(project: string, path: string, requests?: JsonObject[] | null, signal?: AbortSignal): Promise<NoteVerifyResult> {
    return this.request(`${projectPath(project)}/notes/verify`, signal, { path, ...(requests !== undefined ? { requests } : {}) }, 'POST');
  }

  proposeNoteChange(body: NoteProposalCreateRequest, signal?: AbortSignal): Promise<NoteProposal> {
    return this.request('/note-changes', signal, body, 'POST');
  }

  revertNoteChange(id: string, signal?: AbortSignal): Promise<NoteProposal> {
    return this.request(`/note-changes/${encodeURIComponent(id)}/revert`, signal, {}, 'POST');
  }

  ideaLineage(project: string, signal?: AbortSignal): Promise<IdeaLineage> {
    return this.request(`${projectPath(project)}/ideas/lineage`, signal);
  }

  proposeIdeaUpdate(project: string, body: IdeaProposalRequest, signal?: AbortSignal): Promise<NoteProposal> {
    return this.request(`${projectPath(project)}/ideas/proposals`, signal, body, 'POST');
  }

  maintenanceSessions(project: string, signal?: AbortSignal): Promise<MaintenanceSession[]> {
    return this.request(`${projectPath(project)}/maintenance`, signal);
  }

  createMaintenanceSession(project: string, body: { title?: string; idea_path?: string | null }, signal?: AbortSignal): Promise<MaintenanceSession> {
    return this.request(`${projectPath(project)}/maintenance`, signal, body, 'POST');
  }

  getMaintenanceSession(project: string, id: string, signal?: AbortSignal): Promise<MaintenanceSession> {
    return this.request(`${projectPath(project)}/maintenance/${encodeURIComponent(id)}`, signal);
  }

  patchMaintenanceSession(project: string, id: string, body: { expected_revision: number; status: 'open' | 'closed' }, signal?: AbortSignal): Promise<MaintenanceSession> {
    return this.request(`${projectPath(project)}/maintenance/${encodeURIComponent(id)}`, signal, body, 'PATCH');
  }

  compileMaintenanceContext(project: string, body: MaintenanceCompileRequest, signal?: AbortSignal): Promise<ContextSnapshot> {
    return this.request(`${projectPath(project)}/maintenance/contexts/compile`, signal, body, 'POST');
  }

  queryEpisodes(project: string, body: EpisodeQueryRequest, signal?: AbortSignal): Promise<EpisodeQueryResult> {
    return this.request(`${projectPath(project)}/episodes/query`, signal, body, 'POST');
  }

  getEpisode(project: string, episodeId: string, signal?: AbortSignal): Promise<EpisodeDetail> {
    return this.request(`${projectPath(project)}/episodes/${encodeURIComponent(episodeId)}`, signal);
  }

  getRunEpisode(project: string, runId: string, episodeId: string, signal?: AbortSignal): Promise<EpisodeDetail> {
    return this.request(`${projectPath(project)}/runs/${encodeURIComponent(runId)}/episodes/${encodeURIComponent(episodeId)}`, signal);
  }

  recordEpisode(project: string, runId: string, body: EpisodeWriteRequest, signal?: AbortSignal): Promise<EpisodeDetail> {
    return this.request(`${projectPath(project)}/runs/${encodeURIComponent(runId)}/episodes`, signal, body, 'POST');
  }

  importJobs(project: string, signal?: AbortSignal): Promise<ImportJobRecord[]> {
    return this.request(`${projectPath(project)}/imports`, signal);
  }

  getImportJob(project: string, jobId: string, signal?: AbortSignal): Promise<ImportJobRecord> {
    return this.request(`${projectPath(project)}/imports/${encodeURIComponent(jobId)}`, signal);
  }

  cancelImportJob(project: string, jobId: string, signal?: AbortSignal): Promise<ImportJobRecord> {
    return this.request(`${projectPath(project)}/imports/${encodeURIComponent(jobId)}/cancel`, signal, {}, 'POST');
  }

  artifacts(project: string, signal?: AbortSignal): Promise<ArtifactCatalogEntry[]> {
    return this.request(`${projectPath(project)}/artifacts`, signal);
  }

  runArtifacts(project: string, runId: string, signal?: AbortSignal): Promise<RunArtifactsResult> {
    return this.request(`${projectPath(project)}/runs/${encodeURIComponent(runId)}/artifacts`, signal);
  }

  subscribe(project: string, onChange: () => void, onStatus: (status: ConnectionStatus) => void, options?: ThreadSubscription): () => void {
    let stopped = false;
    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let reconnecting = false;
    let after = options?.after ?? 0;
    const connect = () => {
      if (stopped) return;
      onStatus(reconnecting ? 'reconnecting' : 'connecting');
      const url = new URL(`${base}/events`, window.location.href);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const retry = () => {
        if (stopped) return;
        reconnecting = true;
        onStatus('reconnecting');
        // Deterministic exponential backoff, capped at 30 seconds, one timer per socket.
        timer = setTimeout(connect, Math.min(1000 * 2 ** Math.min(failures++, 5), 30000));
      };
      let current: WebSocket;
      try { current = new WebSocket(url.href); } catch { retry(); return; }
      socket = current;
      let live = false;
      const active = () => !stopped && socket === current;
      current.onopen = () => {
        if (!active()) return;
        current.send(JSON.stringify({ token: this.token, project, ...(options ? { thread_id: options.threadId, after } : {}) }));
        // Refresh even if changes happened while disconnected (including initial connection).
        onChange();
      };
      current.onmessage = event => {
        if (!active()) return;
        let message: unknown;
        try { message = JSON.parse(event.data); } catch { return; }
        if (!message || typeof message !== 'object' || !('type' in message)) return;
        if (message.type !== 'metrics.changed' && message.type !== 'workspace.changed' && message.type !== 'thread.event') return;
        let threadEvent: ThreadEvent | undefined;
        if (message.type === 'thread.event') {
          if (!options || !('event' in message) || !isThreadEvent(message.event) || message.event.thread_id !== options.threadId) return;
          threadEvent = message.event;
        }
        if ('project' in message && message.project !== project) return;
        if (!live) {
          live = true;
          failures = 0; // Only authenticated traffic resets backoff, not a TCP open.
          onStatus('live');
        }
        if (threadEvent && options) {
          after = Math.max(after, threadEvent.seq);
          // Deliver duplicates too: consumers own transcript deduplication.
          options.onEvent(threadEvent);
        } else {
          onChange();
        }
      };
      current.onerror = () => {
        // Browsers follow transport errors with close; retry there to avoid duplicate timers.
      };
      current.onclose = event => {
        if (!active()) return;
        socket = undefined;
        if (event.code === 4403) {
          stopped = true;
          onStatus('unauthorized');
          return;
        }
        retry();
      };
    };
    connect();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      if (socket) {
        socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
        socket.close();
        socket = undefined;
      }
    };
  }
}
