import type { JsonObject, Run } from './coreTypes';

export type IdeaStatus = 'idea' | 'doing' | 'done' | 'dropped';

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

export interface IdeaRelatedCard {
  ref: string;
  id: string | null;
  project: string | null;
  path: string | null;
  title: string;
  status: 'resolved' | 'missing' | 'invalid';
  cross_project: boolean;
  address: string | null;
  error?: string;
}

export interface IdeaRelatedNote {
  ref: string;
  path: string | null;
  project: string | null;
  title: string;
  status: 'resolved' | 'missing' | 'invalid';
  cross_project: boolean;
  address: string | null;
  error?: string;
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
  related_cards?: string[];
  related_notes?: string[];
  parent?: string | null;
  target_steps?: number | null;
  [key: string]: unknown;
}

export interface IdeaCard {
  draft_scope: string;
  path: string;
  hash: string;
  frontmatter: IdeaFrontmatter;
  id: string;
  source_project: string;
  cross_project: boolean;
  references: IdeaReference[];
  runs: (Run & { address: string })[];
  related_cards?: IdeaRelatedCard[];
  related_notes?: IdeaRelatedNote[];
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
  frontmatter?: JsonObject;
  parse_error: string | null;
  matching_lines: (number | { line: number; text: string })[];
}

export interface NoteListItem {
  path: string;
  hash: string;
  frontmatter: JsonObject;
  parse_error: string | null;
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

export interface NoteDeleteResult {
  path: string;
  deleted: boolean;
}

export interface NoteAssetUpload {
  path: string;
  relative_path: string;
  sha256: string;
  mime: string;
  size_bytes: number;
}

export interface NoteAssetItem {
  path: string;
  project: string | null;
  name: string;
  mime: string;
  size_bytes: number;
  mtime: number;
  referenced_by: string[];
}

export interface NoteAssetRenameResult {
  path: string;
  old_path: string;
  updated_notes: string[];
}

export interface NoteAssetDeleteResult {
  path: string;
  deleted: boolean;
}

export interface IdeaCreateRequest {
  title: string;
  hypothesis?: string;
  groups?: string[];
  runs?: string[];
  related_cards?: string[];
  related_notes?: string[];
  parent?: string | null;
  target_steps?: number | null;
}

export interface IdeaUpdateRequest {
  body?: string;
  path: string;
  expected_hash: string;
  patch: Partial<Pick<IdeaFrontmatter, 'title' | 'hypothesis' | 'status' | 'conclusion' | 'groups' | 'runs' | 'related_cards' | 'related_notes' | 'parent' | 'target_steps'>>;
}

export interface ProjectPatchRequest {
  name?: string | null;
  brief?: string | null;
  repo?: string | null;
  primary_metric?: string | null;
  target?: number | null;
  baseline_run?: string | null;
}
