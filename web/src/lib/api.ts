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

const base = '/api/vis/v1';
const projectPath = (project: string) => `/projects/${encodeURIComponent(project)}`;

/** Same-origin client. Credentials live only in this instance, never in browser storage. */
export class Api {
  constructor(private readonly token: string = '') {}

  private async request<T>(path: string, signal?: AbortSignal, body?: MetricQuery | RunPageQuery): Promise<T> {
    const response = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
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
      const page = await this.request<RunQueryResult>(`${projectPath(project)}/runs/query`, signal, {
        offset, limit: 500, sort_by: 'id',
      });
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

  subscribe(project: string, onChange: () => void, onStatus: (status: ConnectionStatus) => void): () => void {
    let stopped = false;
    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let reconnecting = false;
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
        current.send(JSON.stringify({ token: this.token, project }));
        // Refresh even if changes happened while disconnected (including initial connection).
        onChange();
      };
      current.onmessage = event => {
        if (!active()) return;
        let message: unknown;
        try { message = JSON.parse(event.data); } catch { return; }
        if (!message || typeof message !== 'object' || !('type' in message)) return;
        if (message.type !== 'metrics.changed' && message.type !== 'workspace.changed') return;
        if ('project' in message && message.project !== project) return;
        if (!live) {
          live = true;
          failures = 0; // Only authenticated traffic resets backoff, not a TCP open.
          onStatus('live');
        }
        onChange();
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
