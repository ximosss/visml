import type { Run, XAxis } from './api';

export const MAX_PLOTTED_RUNS = 8;

const RUN_PALETTE = [
  '#5642cc', '#00846b', '#a95516', '#b63e6c',
  '#126ca3', '#7963a9', '#617b2a', '#14838f',
  '#9a5031', '#575f99', '#9c346a', '#17784a',
  '#375ec2', '#7b611c', '#9b44a0', '#a02f2f',
];
export function buildRunColorMap(runs: Pick<Run, 'id'>[]): Map<string, string> {
  const map = new Map<string, string>();
  runs.forEach((run, idx) => {
    map.set(run.id, RUN_PALETTE[idx % RUN_PALETTE.length]);
  });
  return map;
}

export interface CompiledRegex {
  regex: RegExp | null;
  error: string;
}

export function compileMetricFilter(pattern: string): CompiledRegex {
  const trimmed = pattern.trim();
  if (!trimmed) return { regex: null, error: '' };
  try {
    return { regex: new RegExp(trimmed, 'i'), error: '' };
  } catch (e) {
    return { regex: null, error: e instanceof Error ? e.message : 'Invalid regular expression' };
  }
}

export interface MetricBatchPlan {
  metricKeys: string[];
  maxPoints: number;
}

/**
 * Plans batched POST /metrics/query requests that strictly respect the backend budget:
 *   run_ids.length * metric_keys.length * max_points <= 200_000
 *   1 <= metric_keys.length <= 200
 *   2 <= max_points <= 10_000
 */
export function planMetricBatches(
  runCount: number,
  metricKeys: string[],
  desiredMaxPoints = 500,
  preferredBatchSize = 12,
): MetricBatchPlan[] {
  const uniqueKeys = [...new Set(metricKeys)].filter(Boolean);
  if (runCount <= 0 || !uniqueKeys.length) return [];

  const maxBudget = 200_000;
  // Cap per-series points so even a single metric with many runs stays in budget.
  const maxPoints = Math.max(2, Math.min(desiredMaxPoints, Math.floor(maxBudget / runCount)));
  const maxKeysPerBatch = Math.max(
    1,
    Math.min(200, preferredBatchSize, Math.floor(maxBudget / (runCount * maxPoints))),
  );

  const batches: MetricBatchPlan[] = [];
  for (let i = 0; i < uniqueKeys.length; i += maxKeysPerBatch) {
    batches.push({
      metricKeys: uniqueKeys.slice(i, i + maxKeysPerBatch),
      maxPoints,
    });
  }
  return batches;
}

export function formatMetricValue(value: unknown, digits = 4): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return String(value);
    const abs = Math.abs(value);
    if (abs === 0) return '0';
    if (abs < 1e-4 || abs >= 1e7) return value.toExponential(2);
    if (Number.isInteger(value)) return value.toLocaleString('en-US');
    return Number(value.toPrecision(Math.max(3, digits))).toString();
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.nonfinite === 'string') return obj.nonfinite;
    return JSON.stringify(value);
  }
  return String(value);
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val.toFixed(val >= 100 ? 0 : val >= 10 ? 1 : 2)} ${units[i]}`;
}

export function formatAxisLabel(axis: XAxis): string {
  switch (axis) {
    case 'defined': return 'Defined Axis';
    case 'step': return 'Step (_step)';
    case 'record': return 'Record ID';
    case 'timestamp': return 'Wall Time (s)';
  }
}

export function statusColorClass(status: string): string {
  switch (status) {
    case 'running': return 'status-running';
    case 'finished': return 'status-finished';
    case 'failed':
    case 'crashed': return 'status-failed';
    case 'stale':
    case 'interrupted': return 'status-stale';
    default: return 'status-unknown';
  }
}
