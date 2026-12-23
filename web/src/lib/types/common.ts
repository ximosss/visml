/** Shared JSON, filter, connection, and live-event primitives (zero internal imports). */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export type StructuredFilterOp = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains';

export interface StructuredFilterRule {
  id: string;
  field: string;
  op: StructuredFilterOp;
  value: string;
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
