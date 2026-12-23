/** Rollout episodes, native traces, multimodal media references, and sample tables. */

import type { JsonValue, StructuredFilterOp } from './common';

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
