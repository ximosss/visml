import type {
  IdeaCard, IdeaCreateRequest, IdeaLineage,
  IdeaSnapshot, IdeaStatus, IdeaUpdateRequest,
  NoteDeleteResult, NoteFile, NoteListItem, NoteSearchHit, NoteTreeEntry,
  ProjectPatchRequest, RunGroup, RunGroupSaveRequest,
} from './ideaTypes';
import type {
  ArtifactCatalogEntry, ContextSearchRequest, ContextSearchResult, DiagnosticsReport,
  EpisodeDetail, EpisodeQueryRequest, EpisodeQueryResult, EpisodeWriteRequest,
  ExplorerPrefsRecord, ExplorerPrefsSaveRequest,
  GroupAggregateRequest, GroupAggregateResult, ImportJobRecord, LayoutRecord, LayoutSaveRequest,
  ProjectOverviewRecord, ProjectStateResult, ResolveRequest, ResolveResult,
  RunArtifactsResult, RunCompareRequest, RunCompareResult, RunConsoleResult, RunQueryRequest,
  RunResourceRecord, RunSystemLogsResult, TableCatalogEntry, TableQueryRequest, TableQueryResult,
} from './extendedTypes';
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
  total_bytes?: number;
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

export type ConnectionStatus = 'connecting' | 'live' | 'reconnecting' | 'forbidden';

export type ProjectEvent =
  | {
      type: 'connected';
      project?: string;
      reconnect?: boolean;
    }
  | {
      type: 'metrics.changed';
      project?: string;
      revisions?: Record<string, number>;
    }
  | {
      type: 'workspace.changed';
      project?: string;
      revision?: string;
      sections?: Record<string, string>;
    };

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

const base = '/api/vis/v1';
const projectPath = (project: string) => `/projects/${encodeURIComponent(project)}`;

/** Same-origin local API client. */
export class Api {
  private async request<T>(path: string, signal?: AbortSignal, body?: unknown, method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'): Promise<T> {
    const response = await fetch(base + path, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      signal,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const text = await response.text();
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

  projectOverview(project: string, signal?: AbortSignal): Promise<ProjectOverviewRecord> {
    return this.request(`${projectPath(project)}/overview`, signal);
  }

  async runs(project: string, signal?: AbortSignal): Promise<Run[]> {
    const runs: Run[] = [];
    let offset = 0;
    while (true) {
      const query: RunPageQuery = { offset, limit: 500, sort_by: 'id' };
      const page = await this.request<RunQueryResult>(`${projectPath(project)}/runs/query`, signal, query);
      runs.push(...page.items);
      offset += page.items.length;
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

  tableCatalog(project: string, signal?: AbortSignal, compact = false): Promise<TableCatalogEntry[]> {
    return this.request(`${projectPath(project)}/tables/catalog` + (compact ? '?compact=1' : ''), signal);
  }

  queryTables(project: string, query: TableQueryRequest, signal?: AbortSignal): Promise<TableQueryResult> {
    return this.request(`${projectPath(project)}/tables/query`, signal, query, 'POST');
  }

  projectMediaUrl(
    project: string,
    relativePath: string,
    opts?: { preview?: 'poster'; maxWidth?: number },
  ): string {
    const params = new URLSearchParams({ path: relativePath });
    if (opts?.preview) params.set('preview', opts.preview);
    if (opts?.maxWidth) params.set('max_width', String(opts.maxWidth));
    return `${base}${projectPath(project)}/media?${params.toString()}`;
  }

  runResourceContentUrl(project: string, runId: string, resourceId: string): string {
    return `${base}${projectPath(project)}/runs/${encodeURIComponent(runId)}/resources/${encodeURIComponent(resourceId)}/content`;
  }

  async fetchProjectMedia(project: string, relativePath: string, signal?: AbortSignal): Promise<Blob> {
    const response = await fetch(
      this.projectMediaUrl(project, relativePath),
      { signal },
    );
    if (!response.ok) {
      throw new ApiError(response.status, 'http_error', response.statusText || 'Media download failed');
    }
    return response.blob();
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

  setIdeaStatus(path: string, status: IdeaStatus, expectedHash?: string | null, signal?: AbortSignal): Promise<IdeaCard> {
    return this.request(
      '/ideas/status',
      signal,
      { path, status, ...(expectedHash ? { expected_hash: expectedHash } : {}) },
      'POST',
    );
  }

  readNote(path: string, signal?: AbortSignal): Promise<NoteFile> {
    return this.request(`/notes/${path.split('/').map(encodeURIComponent).join('/')}`, signal);
  }

  writeNote(path: string, text: string, expectedHash?: string | null, signal?: AbortSignal): Promise<NoteFile> {
    return this.request(
      `/notes/${path.split('/').map(encodeURIComponent).join('/')}`,
      signal,
      { text, ...(expectedHash !== undefined ? { expected_hash: expectedHash } : {}) },
      'PUT',
    );
  }

  deleteNote(path: string, signal?: AbortSignal): Promise<NoteDeleteResult> {
    return this.request(`/notes/${path.split('/').map(encodeURIComponent).join('/')}`, signal, undefined, 'DELETE');
  }

  renameNote(oldPath: string, newPath: string, signal?: AbortSignal): Promise<NoteFile> {
    return this.request('/notes/rename', signal, { old_path: oldPath, new_path: newPath }, 'POST');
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
      { signal },
    );
    if (!response.ok) {
      throw new ApiError(response.status, 'http_error', response.statusText || 'Resource download failed');
    }
    return response.blob();
  }

  saveGroup(project: string, body: RunGroupSaveRequest, signal?: AbortSignal): Promise<RunGroup> {
    return this.request(`${projectPath(project)}/groups`, signal, body, 'POST');
  }

  deleteGroup(project: string, groupId: string, signal?: AbortSignal): Promise<{ id: string; deleted: boolean }> {
    return this.request(`${projectPath(project)}/groups/${encodeURIComponent(groupId)}`, signal, undefined, 'DELETE');
  }

  updateGroupRuns(
    project: string,
    groupId: string,
    body: { add?: string[]; remove?: string[] },
    signal?: AbortSignal,
  ): Promise<RunGroup> {
    return this.request(`${projectPath(project)}/groups/${encodeURIComponent(groupId)}/runs`, signal, body, 'POST');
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

  getSavedLayout(
    project: string,
    name = 'runs',
    signal?: AbortSignal,
  ): Promise<Omit<LayoutRecord, 'payload' | 'new_metrics' | 'missing_metrics'> & { payload: LayoutRecord['payload'] | null }> {
    return this.request(`${projectPath(project)}/layouts/${encodeURIComponent(name)}?include_catalog=false`, signal);
  }

  saveLayout(project: string, name: string, body: LayoutSaveRequest, signal?: AbortSignal): Promise<LayoutRecord> {
    return this.request(`${projectPath(project)}/layouts/${encodeURIComponent(name)}`, signal, body, 'PUT');
  }

  commitLayout(
    project: string,
    name: string,
    body: LayoutSaveRequest,
    signal?: AbortSignal,
  ): Promise<Omit<LayoutRecord, 'new_metrics' | 'missing_metrics'>> {
    return this.request(
      `${projectPath(project)}/layouts/${encodeURIComponent(name)}?include_catalog=false`,
      signal,
      body,
      'PUT',
    );
  }

  getExplorerPrefs(project: string, signal?: AbortSignal): Promise<ExplorerPrefsRecord> {
    return this.request(`${projectPath(project)}/layouts/explorer?include_catalog=false`, signal);
  }

  commitExplorerPrefs(
    project: string,
    body: ExplorerPrefsSaveRequest,
    signal?: AbortSignal,
  ): Promise<ExplorerPrefsRecord> {
    return this.request(
      `${projectPath(project)}/layouts/explorer?include_catalog=false`,
      signal,
      body,
      'PUT',
    );
  }

  resolve(body: ResolveRequest, signal?: AbortSignal): Promise<ResolveResult> {
    return this.request('/resolve', signal, body, 'POST');
  }

  searchContext(project: string, body: ContextSearchRequest, signal?: AbortSignal): Promise<ContextSearchResult> {
    return this.request(`${projectPath(project)}/contexts/search`, signal, body, 'POST');
  }

  listNotes(project?: string, signal?: AbortSignal): Promise<NoteListItem[]> {
    const query = project ? `?project=${encodeURIComponent(project)}` : '';
    return this.request(`/notes${query}`, signal);
  }

  searchAllNotes(q: string, project?: string, limit = 100, signal?: AbortSignal): Promise<NoteSearchHit[]> {
    const params = new URLSearchParams({ q, limit: String(limit) });
    if (project) params.set('project', project);
    return this.request(`/notes/search?${params.toString()}`, signal);
  }

  notesTree(project: string, signal?: AbortSignal): Promise<NoteTreeEntry[]> {
    return this.request(`${projectPath(project)}/notes/tree`, signal);
  }

  searchNotes(project: string, q: string, limit = 100, signal?: AbortSignal): Promise<NoteSearchHit[]> {
    return this.request(`${projectPath(project)}/notes/search?q=${encodeURIComponent(q)}&limit=${encodeURIComponent(limit)}`, signal);
  }

  ideaLineage(project: string, signal?: AbortSignal): Promise<IdeaLineage> {
    return this.request(`${projectPath(project)}/ideas/lineage`, signal);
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

  subscribe(
    project: string,
    onChange: (event: ProjectEvent) => void,
    onStatus: (status: ConnectionStatus) => void,
  ): () => void {
    let stopped = false;
    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    let failures = 0;
    let reconnecting = false;
    let lastActivityAt = Date.now();
    const STALE_AFTER_MS = 45_000;

    const clearHeartbeat = () => {
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
    };

    const connect = () => {
      if (stopped) return;
      clearHeartbeat();
      onStatus(reconnecting ? 'reconnecting' : 'connecting');
      const url = new URL(`${base}/events`, window.location.href);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const retry = () => {
        if (stopped) return;
        clearHeartbeat();
        reconnecting = true;
        onStatus('reconnecting');
        timer = setTimeout(connect, Math.min(1000 * 2 ** Math.min(failures++, 5), 30000));
      };
      let current: WebSocket;
      try { current = new WebSocket(url.href); } catch { retry(); return; }
      socket = current;
      let live = false;
      const active = () => !stopped && socket === current;
      current.onopen = () => {
        if (!active()) return;
        lastActivityAt = Date.now();
        current.send(JSON.stringify({ project }));
        onChange({ type: 'connected', project, reconnect: reconnecting });
        if (typeof setInterval === 'function') {
          heartbeatTimer = setInterval(() => {
            if (!active()) return;
            if (live && Date.now() - lastActivityAt > STALE_AFTER_MS) {
              // Half-open TCP/SSH tunnel: force close to trigger immediate reconnect.
              clearHeartbeat();
              socket = undefined;
              try { current.close(); } catch { /* ignore */ }
              retry();
            }
          }, 15_000);
        }
      };
      current.onmessage = event => {
        if (!active()) return;
        let message: unknown;
        try { message = JSON.parse(event.data); } catch { return; }
        if (!message || typeof message !== 'object' || !('type' in message)) return;
        if ('project' in message && message.project !== project) return;
        if (message.type === 'ping') {
          lastActivityAt = Date.now();
          if (!live) {
            live = true;
            failures = 0;
            onStatus('live');
          }
          return;
        }
        if (message.type !== 'metrics.changed' && message.type !== 'workspace.changed') return;
        lastActivityAt = Date.now();
        if (!live) {
          live = true;
          failures = 0;
          onStatus('live');
        }
        onChange(message as ProjectEvent);
      };
      current.onerror = () => {
        // Browsers follow transport errors with close; retry there to avoid duplicate timers.
      };
      current.onclose = event => {
        if (!active()) return;
        clearHeartbeat();
        socket = undefined;
        if (event.code === 4403) {
          stopped = true;
          onStatus('forbidden');
          return;
        }
        retry();
      };
    };

    const wakeReconnect = () => {
      if (stopped || socket) return;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
        failures = 0;
        connect();
      }
    };
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        wakeReconnect();
      }
    };
    const hasWindowEvents = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
    const hasDocEvents = typeof document !== 'undefined' && typeof document.addEventListener === 'function';
    if (hasWindowEvents) window.addEventListener('online', wakeReconnect);
    if (hasDocEvents) document.addEventListener('visibilitychange', onVisibilityChange);

    connect();
    return () => {
      stopped = true;
      clearHeartbeat();
      if (hasWindowEvents) window.removeEventListener('online', wakeReconnect);
      if (hasDocEvents) document.removeEventListener('visibilitychange', onVisibilityChange);
      if (timer !== undefined) clearTimeout(timer);
      if (socket) {
        socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
        socket.close();
        socket = undefined;
      }
    };
  }
}
