import type { MetricCard } from './data/cards';

export interface Selection {
  from: number;
  to: number;
}

export interface ChipRef {
  id: string;
  kind: string;
  label: string;
  address?: string;
}

export interface ContextSnapshot {
  labels: string[];
}

export type ThreadEvent =
  | { id: string; ts: number; type: 'user'; text: string; context: ContextSnapshot; changes: string[] }
  | { id: string; ts: number; type: 'agent'; text: string; streaming: boolean }
  | { id: string; ts: number; type: 'tool'; title: string; result?: string; status: 'running' | 'done' | 'error' | 'cancelled' }
  | { id: string; ts: number; type: 'permission'; title: string; detail: string; status: 'pending' | 'allowed' | 'denied' }
  | { id: string; ts: number; type: 'notice'; text: string };

export interface TrendRange {
  runId: string;
  from: number;
  to: number;
  label: string;
}

export interface Trend {
  conclusion: string;
  evidence: string[];
  uncertain: string[];
  next: string[];
  ranges: TrendRange[];
  fingerprint: Record<string, number>;
  author: string;
  createdAt: number;
}

export interface Page {
  id: string;
  metricKey: string;
  runIds: string[];
  smooth: number;
  selection: Selection | null;
  extraChips: ChipRef[];
  removedAuto: string[];
  events: ThreadEvent[];
  draft: string;
  agent: string;
  running: boolean;
  session: 'none' | 'live' | 'ended';
  status: 'open' | 'closed';
  openedAt: number;
  closedAt?: number;
  trend?: Trend;
}

export type Tab = 'overview' | 'runs' | 'idea' | 'history' | `page:${string}`;

export type Route = { view: 'front' } | { view: 'project'; tab: Tab };

export interface State {
  route: Route;
  visibleRuns: string[];
  runsSmooth: number;
  liveStep: number;
  pages: Page[];
  cards: Record<string, MetricCard>;
  notes: Record<string, string>;
  idea: { sub: 'plan' | 'progress' | 'notes'; path: string };
  pendingOpen: null | { metricKey: string; runIds: string[]; selection: Selection | null; closedId: string };
  toast: string | null;
}

export const AGENTS = ['Claude Code', 'Codex', 'OpenCode', 'Antigravity', 'Pi'];
