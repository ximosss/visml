import type { JsonObject } from './api';

interface IdeaCard {
  path: string;
  hash: string;
  id: string | null;
  frontmatter: JsonObject;
  source_project: string | null;
  cross_project: boolean;
  issues: string[];
  progress: { run_count: number; fraction: number | null };
  references: { address?: string; status: string; error?: string }[];
}

export interface IdeaSnapshot {
  cards: IdeaCard[];
  files: { path: string; kind: 'file' | 'directory'; parse_error?: string | null }[];
  lineage: {
    nodes: { id: string; path: string }[];
    edges: { parent: string; child: string; path: string; status: string }[];
    orphan_runs: { id: string; name: string }[];
  };
}

export interface NoteFile {
  path: string;
  text: string;
  hash: string;
  body: string;
  frontmatter: JsonObject;
  parse_error: string | null;
}

export interface ChartComment {
  id: string;
  target: string;
  author: string;
  body: string;
  created_at: number;
  revision: number;
}

export interface MetricCardMatch {
  run_id: string;
  status: 'selected' | 'missing' | 'unverifiable';
  reason?: string;
  card: { id: string; payload: JsonObject } | null;
  applicability?: JsonObject;
  candidates: JsonObject[];
}
