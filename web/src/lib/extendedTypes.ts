import type { JsonObject, JsonValue, MetricQueryResult, XAxis } from './coreTypes';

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

export type SmoothMethod = 'ema' | 'running_avg' | 'gaussian';
export type ChartStyle = 'line' | 'area' | 'stacked_area';
export type GroupAggMode = 'mean' | 'min' | 'max';
export type PanelGroupAggMode = 'none' | GroupAggMode;
export type GroupShadingMode = 'minmax' | 'std' | 'stderr' | 'none';
export type TooltipMode = 'all' | 'closest';
export type LegendPosition = 'north' | 'south' | 'east' | 'west';
export type ChartFontSize = 'small' | 'medium' | 'large' | 'auto';
export type PointAggregationMethod = 'full' | 'random';

export interface LayoutPanel {
  id: string;
  metric_keys: string[];
  title?: string;
  section?: string;
  pinned?: boolean;
  custom?: boolean;
  hidden?: boolean;
  x_axis?: XAxis;
  x_metric?: string;
  x_min?: number | null;
  x_max?: number | null;
  y_min?: number | null;
  y_max?: number | null;
  x_label?: string;
  y_label?: string;
  log_x?: boolean;
  log_y?: boolean;
  smooth?: number;
  smooth_method?: SmoothMethod;
  chart_type?: 'auto' | 'line' | 'bar';
  chart_style?: ChartStyle;
  ignore_outliers?: boolean;
  max_runs?: number;
  group_agg?: PanelGroupAggMode;
  group_shading?: GroupShadingMode;
  show_legend?: boolean;
  legend_position?: LegendPosition;
  font_size?: ChartFontSize;
  color_by_metric?: boolean;
}

export interface LayoutPayload {
  panels: LayoutPanel[];
  viz_panels?: JsonObject[];
  custom_sections?: string[];
  collapsed_sections?: string[];
  section_order?: string[];
  pinned_sections?: string[];
  hidden_metrics?: string[];
  global_smooth?: number;
  global_smooth_method?: SmoothMethod;
  global_log_y?: boolean;
  ignore_outliers?: boolean;
  point_aggregation?: PointAggregationMethod;
  max_runs?: number;
  use_grouping?: boolean;
  group_by?: string;
  group_agg?: GroupAggMode;
  group_shading?: GroupShadingMode;
  show_legend?: boolean;
  sync_crosshair?: boolean;
  tooltip_mode?: TooltipMode;
  relative_time?: boolean;
  grid_cols?: 1 | 2 | 3 | 4;
  x_axis?: XAxis;
  filter_regex?: string;
  run_colors?: Record<string, string>;
  pinned_runs?: string[];
  table_section_overrides?: Record<string, string>;
  summary_table_order?: string[];
  section_renames?: Record<string, string>;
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

export interface ExplorerPrefsPayload {
  pinned_runs?: string[];
  run_colors?: Record<string, string>;
  group_by?: string;
}

export interface ExplorerPrefsRecord {
  id: string;
  revision: number;
  updated_at: number | null;
  generated: boolean;
  payload: ExplorerPrefsPayload;
}

export interface ExplorerPrefsSaveRequest {
  payload: ExplorerPrefsPayload;
  expected_revision: number;
}

export type ContextSearchKind =
  | 'run'
  | 'group'
  | 'metric'
  | 'note'
  | 'idea'
  | 'config'
  | 'code'
  | 'episode'
  | 'table';

export interface ContextSearchRequest {
  query?: string;
  kinds?: ContextSearchKind[] | null;
  limit?: number;
}

export interface ContextSearchItem {
  kind: ContextSearchKind;
  title: string;
  address: string;
  run_id?: string;
  step?: number;
  path?: string;
  hash?: string;
  commit?: string;
  source_project?: string;
}

export interface ContextSearchResult {
  items: ContextSearchItem[];
  total: number;
  revision: string;
  index_mode: string;
  total_is_lower_bound: boolean;
}

export type EpisodeStatus = 'unknown' | 'normal' | 'error' | 'timeout' | 'truncated';

export type MediaKind = 'image' | 'audio' | 'video';

export interface MediaRef {
  _type?: 'vis.media';
  type?: 'media';
  kind: MediaKind;
  path?: string;
  resource_id?: string;
  mime?: string;
  caption?: string | null;
  meta?: Record<string, JsonValue>;
}

export type EpisodeContentPart =
  | { type: 'text'; text: string }
  | ({ type: 'media' } & MediaRef);

export type EpisodeContent = string | EpisodeContentPart[];

export type StructuredFilterOp = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains';

export interface StructuredFilterRule {
  id: string;
  field: string;
  op: StructuredFilterOp;
  value: string;
}

export interface EpisodeSummary {
  source?: 'visml' | 'trackio';
  id: string;
  run_id: string;
  step: number;
  split: string;
  sample_id: string;
  sampling_group: string | null;
  sample_index: number;
  reward: number | null;
  reward_components: Record<string, number>;
  scores?: Record<string, number | boolean | string>;
  status: EpisodeStatus;
  num_turns: number;
  num_tokens: number;
  created_at: number;
  address?: string;
}

export interface EpisodeMessage {
  turn: number;
  role: string;
  content: EpisodeContent;
  [key: string]: JsonValue | EpisodeContent | undefined;
}

export interface EpisodeToolEvent {
  turn: number;
  type?: 'tool_call' | 'tool_result' | string;
  call_id?: string;
  name?: string;
  kind?: string;
  content?: EpisodeContent;
  input?: JsonValue;
  output?: JsonValue;
  arguments?: JsonValue;
  result?: JsonValue;
  status?: string;
  [key: string]: JsonValue | EpisodeContent | undefined;
}

export interface EpisodeDetail extends EpisodeSummary {
  native?: { key: string; id: string; metadata: JsonValue; messages: JsonValue; spans: JsonValue };
  scores?: Record<string, number | boolean | string>;
  messages: EpisodeMessage[];
  tool_events: EpisodeToolEvent[];
  tokens: string[];
  streams: Record<string, number[]>;
}

export interface EpisodeQueryRequest {
  live?: boolean;
  snapshot?: string;
  include_native?: boolean;
  search_content?: boolean;
  run_id?: string | null;
  run_ids?: string[] | null;
  step?: number | null;
  step_min?: number | null;
  step_max?: number | null;
  sample_id?: string | null;
  split?: string | null;
  sampling_group?: string | null;
  status?: EpisodeStatus | null;
  reward_min?: number | null;
  reward_max?: number | null;
  search?: string | null;
  filters?: Array<{ field: string; op: StructuredFilterOp; value: string }> | null;
  sort_by?: string;
  descending?: boolean;
  limit?: number;
  offset?: number;
}

export interface EpisodeQueryResult {
  snapshot?: string;
  items: EpisodeSummary[];
  total: number;
  limit: number;
  offset: number;
}

export interface EpisodeWriteRequest {
  step: number;
  sample_id: string;
  episode_id?: string | null;
  split?: string;
  sampling_group?: string | null;
  sample_index?: number;
  reward?: number | null;
  reward_components?: Record<string, number>;
  scores?: Record<string, number | boolean | string> | null;
  status?: EpisodeStatus;
  num_turns?: number | null;
  num_tokens?: number | null;
  messages?: EpisodeMessage[] | null;
  tool_events?: EpisodeToolEvent[] | null;
  tokens?: string[] | null;
  streams?: Record<string, number[]>;
}

export type TableCellValue = JsonValue | MediaRef | MediaRef[];

export interface TableCatalogEntry {
  key: string;
  section: string;
  kind: 'table' | 'media';
  category?: 'sample' | 'summary';
  media_kinds: MediaKind[];
  runs: string[];
  count: number;
  columns: string[];
  steps_by_run: Record<string, number[]>;
  revision?: string;
}

export interface TableRowRecord {
  id: string;
  run_id: string;
  step: number;
  key: string;
  record_id: number;
  timestamp: string | null;
  row_index: number;
  cells: Record<string, TableCellValue>;
}

export type TableFieldScope = 'cell' | 'meta';

export interface TableFilterRulePayload {
  field: string;
  scope?: TableFieldScope;
  op: StructuredFilterOp;
  value: string;
}

export interface TableQueryRequest {
  live?: boolean;
  snapshot?: string;
  compact?: boolean;
  run_ids?: string[] | null;
  keys?: string[] | null;
  row_ids?: string[] | null;
  record_id?: number | null;
  step?: number | null;
  step_min?: number | null;
  step_max?: number | null;
  search?: string | null;
  filters?: TableFilterRulePayload[] | null;
  sort_by?: string;
  sort_scope?: TableFieldScope;
  descending?: boolean;
  limit?: number;
  offset?: number;
}

export interface TableQueryResult {
  snapshot?: string;
  items: TableRowRecord[];
  total: number;
  columns: string[];
  steps: number[];
  limit: number;
  offset: number;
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

export interface DiagnosticsReport {
  data_dir: string;
  exists: boolean;
  healthy?: boolean;
  service?: string;
  move_state?: string;
  action?: string;
  disk?: { total: number; used: number; free: number };
  inbox?: { files: number; bytes: number; truncated: boolean; symlinks_skipped: number };
  databases?: {
    project?: string;
    path?: string;
    size_bytes?: number;
    integrity?: string;
    [key: string]: unknown;
  }[];
  [key: string]: unknown;
}

export interface ResolveRequest {
  address: string;
  run_ids?: string[] | null;
  max_points?: number;
}

export interface MetricJumpIntent {
  series: MetricQueryResult['series'];
  selector?: string | null;
  seq: number;
  projectId: string;
  metricKey: string;
  runId?: string | null;
  groupId?: string | null;
  range?: [number, number] | null;
  step?: number | null;
}

export interface ResolveResult {
  address: string;
  requested_address?: string;
  project: string;
  kind: string;
  id?: string;
  run_id?: string;
  metric_key?: string;
  selector?: string | null;
  commit?: string;
  file?: string;
  key?: string;
  index?: number;
  redirects?: JsonObject[];
  data: JsonValue | MetricQueryResult;
}

export interface ProjectStateResult {
  project: string;
  revision: string;
  [key: string]: JsonValue | undefined;
}

export interface ProjectOverviewRecord {
  project: JsonObject;
  head_commit: string | null;
  counts: {
    runs: number;
    runs_by_status: Record<string, number>;
    groups: number;
    metrics: number;
    tables: number;
    episodes: number;
    ideas: number;
    notes: number;
  };
  recent_runs: JsonObject[];
  metric_keys: string[];
  groups: JsonObject[];
  ideas: JsonObject[];
  notes: { path: string; title: string }[];
  tables: JsonObject[];
}
