import type { JsonObject, JsonValue, MetricQueryResult, XAxis } from './api';

/** Wire contracts from visml/research.py, agents.py and note_evidence.py. */
export interface PageView {
  smooth?: number;
  selection?: [number, number] | null;
  range?: [number, number] | null;
  x_axis?: XAxis;
  producer_ids?: string[] | null;
}
export interface AnalysisRecord {
  id: string;
  page_id: string;
  snapshot_id: string;
  payload: JsonObject;
  created_at: number;
}
export interface PageRecord {
  id: string;
  metric_key: string;
  identity: string;
  runs: string[];
  view: PageView;
  thread_id: string;
  status: 'open' | 'closed' | 'deleted';
  position: number;
  revision: number;
  opened_at: number;
  closed_at: number | null;
  /** List responses and already-open results omit analyses. */
  analyses?: AnalysisRecord[];
}
/** Open returns the page directly, not an envelope; closed history yields HTTP 409. */
export type PageOpenResult = PageRecord;
export interface PageOpenRequest {
  metric_key: string;
  run_ids: string[];
  choice?: 'new' | 'restore';
  view?: PageView;
}
export interface PagePatchRequest {
  expected_revision: number;
  view?: PageView;
  status?: 'open' | 'closed';
  position?: number;
}
export interface PageDeleteResult { id: string; status: 'deleted'; retained: string }
export interface ContextCompileRequest {
  page_id: string;
  message: string;
  agent: string;
  references?: string[];
  removed?: string[];
}
export interface ContextBlock {
  kind: string;
  address?: string;
  content?: JsonValue;
  [key: string]: JsonValue | undefined;
}
export interface ContextPayload {
  page_id: string;
  page_revision: number;
  message: string;
  agent: string;
  blocks: ContextBlock[];
  overflow_blocks: Record<string, { from?: string; block?: ContextBlock }>;
  data: MetricQueryResult;
  view: PageView;
  project: JsonObject;
  cards: string[];
  card_selection: JsonObject;
  run_ranges: Record<string, { last_step: number | null; row_count: number; revision: number }>;
  comments_revision: string;
  related_notes: { path: string; hash: string }[];
  related_ideas: { path: string; hash: string }[];
  references: JsonObject[];
  removed: string[];
  budget: { max_block_bytes: number; max_total_bytes: number; actual_bytes: number; prompt_bytes: number };
  render_version: number;
  changes: JsonObject;
  prompt: string;
  prompt_hash: string;
  continuation_plan?: {
    candidate: JsonObject;
    native: { prompt: string; prompt_hash: string };
    fallback: { prompt: string; prompt_hash: string };
    memory_boundary: string;
  };
}
export interface ContextSnapshot {
  id: string;
  hash: string;
  payload: ContextPayload;
  page_id?: string;
  created_at?: number;
}
export interface AgentProfile {
  id: string;
  label: string;
  enabled: boolean;
  available: boolean;
  reason: 'disabled' | 'executable_found' | 'executable_not_found';
  capabilities: { native_resume: string; usage: string; [key: string]: JsonValue };
}
export type TurnStatus = 'queued' | 'starting' | 'running' | 'waiting_permission' | 'cancelling' | 'completed' | 'cancelled' | 'failed' | 'interrupted';
/** Fresh start returns only these required fields; idempotent replay returns the full row. */
export interface Turn {
  id: string;
  thread_id: string;
  status: TurnStatus;
  snapshot_id: string;
  request_key?: string;
  agent?: string;
  created_at?: number;
  finished_at?: number | null;
}
export interface TurnStartRequest { snapshot_id: string; request_key: string }
export interface ThreadEvent {
  thread_id: string;
  seq: number;
  turn_id: string | null;
  type: string;
  payload: JsonObject;
  ts: number;
}
export interface ThreadSubscription {
  threadId: string;
  after?: number;
  /** Replayed duplicates are delivered; deduplicate using (thread_id, seq). */
  onEvent: (event: ThreadEvent) => void;
}
export interface PermissionOption { optionId: string; name: string; kind: string }
export interface PermissionDecisionResult { id: string; decision: string | null }
export interface CancelTurnResult { id: string; status: TurnStatus }
export interface SaveAnswerRequest {
  path: string;
  preview?: boolean;
  bindings?: JsonObject[];
  require_complete?: boolean;
  allow_unverified?: boolean;
  allow_partial?: boolean;
}
export interface NoteProposal {
  id: string;
  path: string;
  status: string;
  before_text: string | null;
  after_text: string;
  base_hash: string | null;
  source: string;
  created_at: number;
  applied_hash: string | null;
  operation: 'write' | 'delete';
  diff: string;
  [key: string]: JsonValue;
}
export interface SaveAnswerResult {
  text: string;
  complete: boolean;
  report: {
    snapshot_id: string;
    tokens: JsonObject[];
    excluded: JsonObject[];
    frozen_candidate_count: number;
    policy: string;
    thread_id: string;
    turn_id: string;
    turn_status: TurnStatus;
  };
  /** saved means a pending proposal, never an applied note. */
  saved: boolean;
  proposal: NoteProposal | null;
  partial: string | null;
}
