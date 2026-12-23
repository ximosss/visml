/** Projects, runs, groups, scalar metrics, comparisons, artifacts, and imports. */

import type { JsonObject, JsonValue } from './common';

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
  total_bytes?: number;
  revision: number;
  summary: JsonObject;
  tags: string[];
  notes: string;
  groups: string[];
  source: string;
  provenance: JsonObject;
}

export interface RunFilter {
  field: string;
  op: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'contains' | 'exists';
  value?: JsonValue;
}

export interface RunQueryRequest {
  filters?: RunFilter[];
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

export interface RunGroup {
  id: string;
  name: string;
  kind?: string | null;
  source?: 'recorded' | 'manual';
  objective_metric?: string | null;
  goal?: 'min' | 'max' | null;
  objective_goal?: 'min' | 'max' | null;
  replicate_key?: string | null;
  runs: string[];
  meta?: JsonObject;
  created_at?: number;
}

export interface RunGroupSaveRequest {
  name: string;
  id?: string | null;
  objective_metric?: string | null;
  goal?: 'min' | 'max' | null;
  replicate_key?: string | null;
  meta?: JsonObject;
}

export interface RunSystemLogItem {
  id: number;
  timestamp: string;
  data: Record<string, JsonValue>;
}

export interface RunSystemLogsResult {
  items: RunSystemLogItem[];
  next_cursor: number | null;
}

export interface RunConsoleResult {
  text: string;
  next_offset: number;
  available: boolean;
}

export interface RunResourceRecord {
  id: string;
  manifest_id?: string;
  kind?: string;
  name?: string;
  status: string;
  sha256?: string;
  size_bytes?: number;
  managed_path?: string;
  source?: string;
  record_id?: number | null;
  step?: number | null;
  content_type?: string;
  [key: string]: JsonValue | undefined;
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

export interface RunCompareRequest {
  left_run_id: string;
  right_run_id: string;
  metric_keys: string[];
  x_axis?: 'step' | 'timestamp' | 'defined';
  max_points?: number;
  x_range?: [number, number] | null;
  include_code?: boolean;
  max_diff_bytes?: number;
}

export interface RunCompareMetricStats {
  n: number;
  mean: number | null;
  std: number | null;
  min: number | null;
  max: number | null;
  raw_observations?: number;
  invalid_or_missing_axis?: number;
}

export interface RunCompareMetricItem {
  metric_key: string;
  definition_status: 'same' | 'different' | 'unknown';
  left_definition: { status: string; value: JsonValue };
  right_definition: { status: string; value: JsonValue };
  left: RunCompareMetricStats;
  right: RunCompareMetricStats;
  common_x_count?: number;
  total_common_x_count?: number;
  x_bounds?: [number, number] | null;
  downsampled?: boolean;
  truncated?: boolean;
  delta_summary?: RunCompareMetricStats;
  final_common?: { x: number; left: number; right: number; delta: number } | null;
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
  left: { id: string; version_flags: string[]; provenance: JsonObject; config: JsonObject };
  right: { id: string; version_flags: string[]; provenance: JsonObject; config: JsonObject };
  config_diff: {
    key: string;
    left_present: boolean;
    right_present: boolean;
    left: JsonValue;
    right: JsonValue;
  }[];
  metrics: RunCompareMetricItem[];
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
  x_range?: [number, number] | null;
  partial_metrics?: boolean;
}

export interface GroupAggregatePoint {
  x: number;
  n: number;
  mean: number | null;
  std: number | null;
  min: number | null;
  max: number | null;
}

export interface GroupAggregateResult {
  group_id: string;
  replicate_key: string;
  replicates: { value: JsonValue; run_id: string }[];
  metrics: {
    metric_key: string;
    common_x_count: number;
    total_common_x_count?: number;
    x_bounds?: [number, number] | null;
    downsampled?: boolean;
    truncated: boolean;
    mean_summary?: RunCompareMetricStats;
    final_common?: GroupAggregatePoint | null;
    peak_std?: GroupAggregatePoint | null;
    sampling?: {
      method: 'adaptive_band_v1';
      original_count: number;
      returned_count: number;
      budget: number;
      downsampled: boolean;
    };
    points: GroupAggregatePoint[];
    stored_summary: {
      n: number;
      mean: number | null;
      std: number | null;
      min: number | null;
      max: number | null;
      missing_or_nonnumeric: number;
      semantics: string;
    };
  }[];
  x_axis: string;
  alignment: string;
  warnings: string[];
  skipped_metrics?: { metric_key: string; reason: string }[];
}

export interface ArtifactMovedProducer {
  name: string;
  version: number;
  target_project: string;
  target_run_id: string;
  address: string;
  [key: string]: JsonValue | undefined;
}

export interface ArtifactCatalogEntry {
  name: string;
  type: string;
  description: string | null;
  num_versions: number;
  latest_version: number | null;
  size_bytes: number | null;
  aliases: string[];
  created_at: string | null;
  moved_producers?: ArtifactMovedProducer[];
}

export interface RunArtifactLink {
  name: string;
  type: string;
  version: number;
  project?: string;
  aliases?: string[];
  size_bytes?: number | null;
  [key: string]: JsonValue | undefined;
}

export interface RunArtifactsResult {
  input: RunArtifactLink[];
  output: RunArtifactLink[];
}

export interface ImportJobRecord {
  id: string;
  project?: string;
  run_id?: string;
  source?: string;
  status: string;
  imported_rows?: number;
  total_rows?: number | null;
  error?: string | null;
  created_at?: number;
  updated_at?: number;
  [key: string]: JsonValue | undefined;
}
