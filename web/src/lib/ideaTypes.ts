import type { JsonObject, Run } from './api';
import type { NoteProposal } from './researchTypes';

export type IdeaStatus = 'idea' | 'doing' | 'done' | 'dropped';

export interface RunGroup {
  id: string;
  name: string;
  kind?: string | null;
  objective_metric?: string | null;
  objective_goal?: 'min' | 'max' | null;
  replicate_key?: string | null;
  runs: string[];
  meta?: JsonObject;
}

export interface IdeaProgress {
  run_count: number;
  status_counts: Record<string, number>;
  known_target_count?: number;
  fraction: number | null;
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
}

export interface MetricCardRecord {
  id: string;
  metric_key: string;
  commit_hash: string | null;
  sections: {
    definition?: string;
    code?: string;
    chain?: string;
    reading?: string;
    [key: string]: unknown;
  };
  citations: MetricCardCitation[];
  chain?: {
    nodes?: { id: string; kind: string; label: string; citation_index?: number; metric_key?: string }[];
    edges?: { from: string; to: string }[];
  } | null;
  author?: string | null;
  created_at?: number;
}

export interface CardSelectionResult {
  metric_key: string;
  runs: Record<string, {
    status: string;
    card_id: string | null;
    reason?: string;
    commit?: string | null;
  }>;
}

export type ProjectProposal = NoteProposal;
