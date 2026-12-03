import type { ChartComment, IdeaSnapshot, MetricCardMatch, NoteFile } from './ideaTypes';
import type {
  AgentProfile, CancelTurnResult, ContextCompileRequest, ContextSnapshot, NoteProposal,
  PageDeleteResult, PageOpenRequest, PageOpenResult, PagePatchRequest, PageRecord,
  PermissionDecisionResult, SaveAnswerRequest, SaveAnswerResult, ThreadEvent,
  ThreadSubscription, Turn, TurnStartRequest,
} from './researchTypes';
export type * from './researchTypes';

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

export interface ProjectCreateRequest {
  id: string;
  name?: string | null;
  brief?: string;
  repo?: string | null;
  primary_metric?: string | null;
  target?: number | null;
  baseline_run?: string | null;
}

export interface ProjectPatchRequest {
  name?: string | null;
  brief?: string | null;
  repo?: string | null;
  primary_metric?: string | null;
  target?: number | null;
  baseline_run?: string | null;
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

export interface RunFilterSpec {
  field: string;
  op: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'contains' | 'exists';
  value?: JsonValue;
}

export interface RunQueryRequest {
  filters?: RunFilterSpec[];
  sort_by?: string;
  descending?: boolean;
  offset?: number;
  limit?: number;
  group_id?: string | null;
  group_by?: string | null;
}

export interface RunQueryResult {
  items: Run[];
  total: number;
  groups: Record<string, string[]> | null;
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
  after?: number;
  raw?: boolean;
  producer_ids?: string[] | null;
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

export interface MetricSeries {
  run_id: string;
  metric_key: string;
  revision: number;
  points: MetricPoint[];
  original_count: number;
  downsampled: boolean;
  algorithm: 'minmax' | 'none';
  next_cursor: number | null;
  statistics: { count: number; min: number | null; max: number | null; mean: number | null };
}

export interface MetricQueryResult {
  series: MetricSeries[];
  watermark: Record<string, number>;
  x_axis: XAxis;
  axis_definitions: Record<string, Record<string, string | null>> | null;
  producer_ids: string[] | null;
  smooth: number;
  read_at: number;
}

export interface RunGroup {
  id: string;
  name: string;
  objective_metric: string | null;
  goal: 'min' | 'max' | null;
  replicate_key: string | null;
  meta: JsonObject;
  created_at: number;
  runs: string[];
}

export interface GroupSaveRequest {
  name: string;
  id?: string | null;
  objective_metric?: string | null;
  goal?: 'min' | 'max' | null;
  replicate_key?: string | null;
  meta?: JsonObject;
}

export interface LayoutPanelSpec {
  id: string;
  metric_keys: string[];
  title?: string;
  pinned?: boolean;
  x_axis?: XAxis;
  smooth?: number;
  log_y?: boolean;
}

export interface LayoutPayload {
  panels: LayoutPanelSpec[];
  collapsed_sections: string[];
  global_smooth: number;
  filter_regex: string;
}

export interface LayoutRecord {
  id: string;
  revision: number;
  updated_at: number | null;
  generated: boolean;
  payload: LayoutPayload;
  new_metrics: string[];
  missing_metrics: string[];
}

export interface LayoutSaveRequest {
  payload: LayoutPayload;
  expected_revision: number;
}

export interface RunCompareRequest {
  left_run_id: string;
  right_run_id: string;
  metric_keys: string[];
  x_axis?: 'step' | 'timestamp' | 'defined';
  max_points?: number;
  include_code?: boolean;
  max_diff_bytes?: number;
}

export interface RunCompareConfigRow {
  key: string;
  left_present: boolean;
  right_present: boolean;
  left: JsonValue;
  right: JsonValue;
}

export interface RunCompareMetricStats {
  n: number;
  mean: number | null;
  std: number | null;
  min: number | null;
  max: number | null;
  raw_observations: number;
  invalid_or_missing_axis: number;
}

export interface RunCompareMetricRow {
  metric_key: string;
  definition_status: 'same' | 'different' | 'unknown';
  left_definition: { status: string; value: JsonObject };
  right_definition: { status: string; value: JsonObject };
  left: RunCompareMetricStats;
  right: RunCompareMetricStats;
  common_x_count?: number;
  truncated?: boolean;
  delta_points: { x: number; left: number; right: number; delta: number }[];
  stored_summary: {
    left_present: boolean;
    right_present: boolean;
    left: JsonValue;
    right: JsonValue;
    delta: number | null;
  };
}

export interface RunCompareResult {
  left: { id: string; source: string; version_flags: string[]; config: JsonObject; provenance: JsonObject };
  right: { id: string; source: string; version_flags: string[]; config: JsonObject; provenance: JsonObject };
  config_diff: RunCompareConfigRow[];
  metrics: RunCompareMetricRow[];
  code: {
    status: string;
    left_flags: string[];
    right_flags: string[];
    commits?: string[];
    diff?: string;
    truncated?: boolean;
    historical_only?: boolean;
  };
  x_axis: string;
  alignment: string;
  limits: JsonObject;
}

export interface GroupAggregateRequest {
  metric_keys: string[];
  x_axis?: 'step' | 'timestamp' | 'defined';
  max_points?: number;
}

export interface GroupAggregatePoint {
  x: number;
  n: number;
  mean: number | null;
  std: number | null;
  min: number | null;
  max: number | null;
}

export interface GroupAggregateMetric {
  metric_key: string;
  definition: { status: string; value: JsonObject };
  common_x_count: number;
  truncated: boolean;
  points: GroupAggregatePoint[];
  coverage: { run_id: string; raw_observations: number; invalid_or_missing_axis: number; finite_points: number; excluded_noncommon_x: number }[];
  stored_summary: { n: number; mean: number | null; std: number | null; min: number | null; max: number | null; missing_or_nonnumeric: number; semantics: string };
}

export interface GroupAggregateResult {
  group_id: string;
  replicate_key: string;
  replicates: { value: JsonValue; run_id: string }[];
  metrics: GroupAggregateMetric[];
  x_axis: string;
  alignment: string;
  warnings: string[];
}

export interface SystemLogEntry {
  id: number;
  timestamp: string;
  data: JsonObject;
}

export interface SystemLogsResult {
  items: SystemLogEntry[];
  next_cursor: number | null;
}

export interface ConsoleLogsResult {
  text: string;
  next_offset: number;
  available: boolean;
}

export interface ProjectArtifact {
  name: string;
  type: string;
  description: string | null;
  num_versions: number;
  latest_version: string | number | null;
  size_bytes: number | null;
  aliases: string[];
  created_at: string | null;
  moved_producers?: JsonObject[];
}

export interface RunArtifactLinks {
  input: JsonObject[];
  output: JsonObject[];
}

export interface RunResourceItem {
  id: string;
  type: string;
  step: number | null;
  key: string | null;
  size?: number | null;
  sha256?: string | null;
  mime?: string | null;
  manifest_id?: string;
  bound_record_id?: number | null;
  metric_key?: string | null;
  [k: string]: JsonValue | undefined;
}

export interface EpisodeSummary {
  id: string;
  run_id: string;
  step: number;
  split: string;
  sample_id: string;
  sampling_group: string | null;
  sample_index: number;
  reward: number | null;
  reward_components: Record<string, number>;
  status: 'normal' | 'error' | 'timeout' | 'truncated';
  num_turns: number | null;
  num_tokens: number | null;
  created_at: number;
}

export interface EpisodeDetail extends EpisodeSummary {
  messages?: JsonObject[];
  tool_events?: JsonObject[];
  tokens?: string[];
  streams?: Record<string, number[]>;
}

export interface EpisodeQueryRequest {
  run_id?: string | null;
  run_ids?: string[] | null;
  step?: number | null;
  step_min?: number | null;
  step_max?: number | null;
  sample_id?: string | null;
  split?: string | null;
  sampling_group?: string | null;
  status?: 'normal' | 'error' | 'timeout' | 'truncated' | null;
  reward_min?: number | null;
  reward_max?: number | null;
  sort_by?: 'step' | 'reward' | 'created_at' | 'num_turns' | 'num_tokens';
  descending?: boolean;
  limit?: number;
  offset?: number;
}

export interface EpisodeQueryResult {
  items: EpisodeSummary[];
  total: number;
  limit: number;
  offset: number;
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

  private async request<T>(
    path: string,
    signal?: AbortSignal,
    body?: unknown,
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  ): Promise<T> {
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

  createProject(body: ProjectCreateRequest, signal?: AbortSignal): Promise<Project> {
    return this.request('/projects', signal, body, 'POST');
  }

  patchProject(project: string, patch: ProjectPatchRequest, signal?: AbortSignal): Promise<Project> {
    return this.request(projectPath(project), signal, patch, 'PATCH');
  }

  queryRuns(project: string, body: RunQueryRequest, signal?: AbortSignal): Promise<RunQueryResult> {
    return this.request(`${projectPath(project)}/runs/query`, signal, body, 'POST');
  }

  async runs(project: string, signal?: AbortSignal): Promise<Run[]> {
    const runs: Run[] = [];
    let offset = 0;
    while (true) {
      const page = await this.queryRuns(project, { offset, limit: 500, sort_by: 'id' }, signal);
      runs.push(...page.items);
      offset += page.items.length;
      // An empty page also terminates if runs were removed between requests.
      if (offset >= page.total || page.items.length === 0) return runs;
    }
  }

  run(project: string, rid: string, signal?: AbortSignal): Promise<RunDetail> {
    return this.request(`${projectPath(project)}/runs/${encodeURIComponent(rid)}`, signal);
  }

  compareRuns(project: string, body: RunCompareRequest, signal?: AbortSignal): Promise<RunCompareResult> {
    return this.request(`${projectPath(project)}/runs/compare`, signal, body, 'POST');
  }

  groups(project: string, signal?: AbortSignal): Promise<RunGroup[]> {
    return this.request(`${projectPath(project)}/groups`, signal);
  }

  saveGroup(project: string, body: GroupSaveRequest, signal?: AbortSignal): Promise<RunGroup> {
    return this.request(`${projectPath(project)}/groups`, signal, body, 'POST');
  }

  setGroupMember(project: string, groupId: string, runId: string, add: boolean, signal?: AbortSignal): Promise<{ group_id: string; run_id: string; member: boolean }> {
    return this.request(
      `${projectPath(project)}/groups/${encodeURIComponent(groupId)}/runs/${encodeURIComponent(runId)}`,
      signal,
      undefined,
      add ? 'PUT' : 'DELETE',
    );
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

  systemLogs(project: string, rid: string, after = 0, limit = 500, signal?: AbortSignal): Promise<SystemLogsResult> {
    return this.request(
      `${projectPath(project)}/runs/${encodeURIComponent(rid)}/logs?after=${encodeURIComponent(after)}&limit=${encodeURIComponent(limit)}`,
      signal,
    );
  }

  consoleLogs(project: string, rid: string, stream: 'stdout' | 'stderr' = 'stderr', offset = 0, limit = 65536, signal?: AbortSignal): Promise<ConsoleLogsResult> {
    return this.request(
      `${projectPath(project)}/runs/${encodeURIComponent(rid)}/console?stream=${encodeURIComponent(stream)}&offset=${encodeURIComponent(offset)}&limit=${encodeURIComponent(limit)}`,
      signal,
    );
  }

  projectArtifacts(project: string, signal?: AbortSignal): Promise<ProjectArtifact[]> {
    return this.request(`${projectPath(project)}/artifacts`, signal);
  }

  runArtifacts(project: string, rid: string, signal?: AbortSignal): Promise<RunArtifactLinks> {
    return this.request(`${projectPath(project)}/runs/${encodeURIComponent(rid)}/artifacts`, signal);
  }

  runResources(project: string, rid: string, signal?: AbortSignal): Promise<{ imports: JsonObject[]; resources: RunResourceItem[] }> {
    return this.request(`${projectPath(project)}/runs/${encodeURIComponent(rid)}/resources`, signal);
  }

  async fetchResourceBlob(project: string, rid: string, identity: string, signal?: AbortSignal): Promise<Blob> {
    const response = await fetch(
      `${base}${projectPath(project)}/runs/${encodeURIComponent(rid)}/resources/${encodeURIComponent(identity)}`,
      { headers: { Authorization: `Bearer ${this.token}` }, signal },
    );
    if (!response.ok) throw new ApiError(response.status, 'http_error', response.statusText || 'Failed to load resource');
    return response.blob();
  }

  queryEpisodes(project: string, body: EpisodeQueryRequest, signal?: AbortSignal): Promise<EpisodeQueryResult> {
    return this.request(`${projectPath(project)}/episodes/query`, signal, body, 'POST');
  }

  episodeDetail(project: string, identity: string, runId?: string, signal?: AbortSignal): Promise<EpisodeDetail> {
    const suffix = runId
      ? `/runs/${encodeURIComponent(runId)}/episodes/${encodeURIComponent(identity)}`
      : `/episodes/${encodeURIComponent(identity)}`;
    return this.request(`${projectPath(project)}${suffix}`, signal);
  }

  catalog(project: string, signal?: AbortSignal): Promise<Metric[]> {
    return this.request(`${projectPath(project)}/metrics/catalog`, signal);
  }

  query(project: string, query: MetricQuery, signal?: AbortSignal): Promise<MetricQueryResult> {
    return this.request(`${projectPath(project)}/metrics/query`, signal, query);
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

  ideas(project: string, signal?: AbortSignal): Promise<IdeaSnapshot> {
    return this.request(`${projectPath(project)}/ideas`, signal);
  }

  createIdea(project: string, body: { title: string; hypothesis: string; parent?: string; runs?: string[]; groups?: string[] }, signal?: AbortSignal): Promise<NoteFile> {
    return this.request(`${projectPath(project)}/ideas`, signal, body);
  }

  setIdeaStatus(path: string, status: string, expectedHash: string, signal?: AbortSignal): Promise<NoteFile> {
    return this.request('/ideas/status', signal, { path, status, expected_hash: expectedHash });
  }

  note(path: string, signal?: AbortSignal): Promise<NoteFile> {
    return this.request(`/notes/${path.split('/').map(encodeURIComponent).join('/')}`, signal);
  }

  noteProposals(project: string, signal?: AbortSignal): Promise<NoteProposal[]> {
    return this.request(`${projectPath(project)}/note-changes`, signal);
  }

  reviewNoteProposal(id: string, action: 'apply' | 'reject', signal?: AbortSignal): Promise<NoteProposal> {
    return this.request(`/note-changes/${encodeURIComponent(id)}/${action}`, signal, undefined, 'POST');
  }

  metricCards(project: string, metric: string, runIds: string[], signal?: AbortSignal): Promise<Record<string, MetricCardMatch>> {
    return this.request(`${projectPath(project)}/cards/selection`, signal, { metric_key: metric, run_ids: runIds });
  }

  chartComments(project: string, page: string, offset: number, signal?: AbortSignal): Promise<ChartComment[]> {
    return this.request(`${projectPath(project)}/pages/${encodeURIComponent(page)}/comments?offset=${offset}`, signal);
  }

  addChartComment(project: string, page: string, target: string, body: string, signal?: AbortSignal): Promise<ChartComment> {
    return this.request(`${projectPath(project)}/pages/${encodeURIComponent(page)}/comments`, signal, { target, body });
  }

  noteProposal(id: string, signal?: AbortSignal): Promise<NoteProposal> {
    return this.request(`/note-changes/${encodeURIComponent(id)}`, signal);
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
        socket.onclose = null;
        socket = undefined;
      }
    };
  }
}
