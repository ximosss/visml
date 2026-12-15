/** Leaf DTO types shared across API, extended, and idea type modules (zero imports). */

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

export interface IndexingProgress {
  project: string;
  active: boolean;
  phase: 'idle' | 'catalog' | 'materializing' | string;
  runs_done: number;
  runs_total: number;
  rows_scanned: number;
  rows_total: number | null;
  started_at: number | null;
  updated_at: number | null;
  seq: number;
}

export const WORKSPACE_SECTION_KEYS = [
  'project',
  'runs',
  'groups',
  'episodes',
  'samples',
  'imports',
  'layouts',
  'resources',
  'notes',
  'ideas',
] as const;

export type WorkspaceSectionKey = (typeof WORKSPACE_SECTION_KEYS)[number];
export type WorkspaceSections = Partial<Record<WorkspaceSectionKey, string>> & Record<string, string | undefined>;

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
      sections?: WorkspaceSections;
      degraded?: string[];
    }
  | ({
      type: 'indexing.progress';
    } & IndexingProgress);
