/** Workspace layouts, explorer preferences, search, vis:// resolution, and ops views. */

import type { JsonObject, JsonValue } from './common';
import type { MetricQueryResult, XAxis } from './tracking';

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
