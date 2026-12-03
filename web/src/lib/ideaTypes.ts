import type { JsonObject, Run } from './api';
import type { NoteProposal } from './researchTypes';

export type IdeaStatus = 'idea' | 'doing' | 'done' | 'dropped';

export interface RunGroup {
  id: string;
  name: string;
  kind?: string | null;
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

export interface IdeaProgress {
  run_count: number;
  status_counts: Record<string, number>;
  known_target_count?: number;
  fraction: number | null;
  runs?: {
    address: string;
    current: number | null;
    target: number | null;
    fraction: number | null;
  }[];
  [key: string]: unknown;
}

export interface IdeaReference {
  address: string;
  project?: string;
  kind: 'group' | 'run';
  id?: string;
  status: 'resolved' | 'missing' | 'invalid';
  data?: JsonObject | null;
  error?: string;
  progress?: IdeaProgress;
  run_references?: IdeaReference[];
}

export interface IdeaFrontmatter {
  id: string;
  project: string;
  title: string;
  status: IdeaStatus;
  hypothesis?: string;
  conclusion?: string;
  groups?: string[];
  runs?: string[];
  parent?: string | null;
  target_steps?: number | null;
  [key: string]: unknown;
}

export interface IdeaCard {
  path: string;
  hash: string;
  frontmatter: IdeaFrontmatter;
  id: string;
  source_project: string;
  cross_project: boolean;
  references: IdeaReference[];
  runs: (Run & { address: string })[];
  progress: IdeaProgress;
  issues: string[];
}

export interface IdeaLineage {
  nodes: { id: string; path: string; issues: string[] }[];
  edges: { parent: string; child: string; path: string; status: 'resolved' | 'missing' }[];
  orphan_runs: Run[];
}

export interface NoteTreeEntry {
  path: string;
  kind: 'directory' | 'file';
  hash?: string;
  parse_error?: string | null;
}

export interface NoteSearchHit {
  path: string;
  hash: string;
  parse_error: string | null;
  matching_lines: { line: number; text: string }[];
}

export interface IdeaSnapshot {
  project: string;
  cards: IdeaCard[];
  lineage: IdeaLineage;
  files: NoteTreeEntry[];
  revision: string;
}

export interface NoteFile {
  path: string;
  text: string;
  body: string;
  frontmatter: JsonObject;
  hash: string;
  parse_error: string | null;
}

export interface IdeaCreateRequest {
  title: string;
  hypothesis?: string;
  groups?: string[];
  runs?: string[];
  parent?: string | null;
  target_steps?: number | null;
}

export interface IdeaUpdateRequest {
  path: string;
  expected_hash: string;
  patch: Partial<Pick<IdeaFrontmatter, 'title' | 'hypothesis' | 'status' | 'conclusion' | 'groups' | 'runs' | 'parent' | 'target_steps'>>;
}

export interface IdeaProposalRequest {
  path: string;
  base_hash: string;
  patch: Partial<Pick<IdeaFrontmatter, 'status' | 'conclusion' | 'groups' | 'runs' | 'parent' | 'target_steps'>>;
}

export interface NoteProposalCreateRequest {
  path: string;
  text: string;
  base_hash: string | null;
}

export interface ProjectPatchRequest {
  name?: string | null;
  brief?: string | null;
  repo?: string | null;
  primary_metric?: string | null;
  target?: number | null;
  baseline_run?: string | null;
}

export interface MetricCardCitation {
  file: string;
  start_line: number;
  end_line: number;
  role?: string;
  blob_hash?: string;
  excerpt?: string;
}

export interface MetricCardChainGraph {
  nodes: {
    id: string;
    kind: 'metric' | 'code' | 'episodes';
    label: string;
    citation_index?: number;
    metric_key?: string;
  }[];
  edges: { from: string; to: string }[];
}

export interface MetricCardPayload {
  metric_key: string;
  commit: string | null;
  sections: {
    definition?: string;
    code?: string;
    chain?: string;
    reading?: string;
    [key: string]: unknown;
  };
  citations: MetricCardCitation[];
  chain?: MetricCardChainGraph | null;
  [key: string]: unknown;
}

/** Matches visml/research.py get_card / cards() response shape. */
export interface MetricCardRecord {
  id: string;
  metric_key: string;
  commit_hash?: string | null;
  payload: MetricCardPayload;
  created_at?: number;
}

export interface CardSelectionEntry {
  run_id: string;
  metric_key: string;
  status: string;
  card: MetricCardRecord | null;
  applicability?: {
    status: string;
    reason?: string;
    changed_files?: string[];
    [key: string]: unknown;
  };
  candidates?: unknown[];
  reason?: string;
}

/** Matches visml/research.py card_selection(): keyed directly by run_id. */
export type CardSelectionResult = Record<string, CardSelectionEntry>;

export interface MaintenanceSession {
  id: string;
  thread_id: string;
  title: string;
  idea_path: string | null;
  status: 'open' | 'closed';
  revision: number;
  created_at: number;
}

export interface MaintenanceCompileRequest {
  session_id: string;
  message: string;
  agent: string;
  references?: string[];
}

export type ProjectProposal = NoteProposal;
