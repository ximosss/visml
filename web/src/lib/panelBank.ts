import type { JsonObject, MetricPoint, Run } from './api';

export interface MetricBatchPlan {
  metricKeys: string[];
  maxPoints: number;
}

/**
 * Splits a multi-run, multi-metric query into batches that strictly obey Vis-ML's
 * backend budget:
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
  const unique = [...new Set(metricKeys)].filter(Boolean);
  if (runCount <= 0 || unique.length === 0) return [];

  const maxBudget = 200_000;
  const maxPoints = Math.max(2, Math.min(desiredMaxPoints, Math.floor(maxBudget / runCount)));
  const maxKeysPerBatch = Math.max(
    1,
    Math.min(200, preferredBatchSize, Math.floor(maxBudget / (runCount * maxPoints))),
  );

  const batches: MetricBatchPlan[] = [];
  for (let i = 0; i < unique.length; i += maxKeysPerBatch) {
    batches.push({
      metricKeys: unique.slice(i, i + maxKeysPerBatch),
      maxPoints,
    });
  }
  return batches;
}

/**
 * Computes robust Y-axis bounds using P2–P98 / Tukey IQR so single-step spikes
 * don't squash the rest of a training curve (W&B "Ignore Outliers").
 */
export function computeOutlierYBounds(
  values: number[],
  logY = false,
): { min: number; max: number } | null {
  const finite = values
    .filter(v => Number.isFinite(v) && (!logY || v > 0))
    .sort((a, b) => a - b);
  if (finite.length < 8) return null;

  const q = (p: number) => {
    const idx = p * (finite.length - 1);
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    const frac = idx - lo;
    return finite[lo] * (1 - frac) + finite[hi] * frac;
  };

  const q1 = q(0.25);
  const q3 = q(0.75);
  const iqr = q3 - q1;
  if (iqr <= 0) return null;

  const lo = Math.max(finite[0], q(0.02), q1 - 2.0 * iqr);
  const hi = Math.min(finite[finite.length - 1], q(0.98), q3 + 2.0 * iqr);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo >= hi) return null;
  if (logY && lo <= 0) return null;

  const pad = (hi - lo) * 0.06;
  const min = logY ? Math.max(lo * 0.9, finite[0]) : lo - pad;
  const max = hi + pad;
  return { min, max };
}

export function hasNonFinitePoints(pointsList: MetricPoint[][]): boolean {
  for (const pts of pointsList) {
    for (const p of pts) {
      if (p.nonfinite) return true;
    }
  }
  return false;
}

export interface RunColumnDescriptor {
  /** Key relative to config or summary (e.g. `lr` or `eval/accuracy`) */
  key: string;
  /** Prefixed path (e.g. `config.lr` or `summary.eval/accuracy`) */
  path: string;
  group: 'config' | 'summary';
  numeric: boolean;
  /** True when not all runs share the exact same serialized value */
  differs: boolean;
}

/**
 * Resolves a dotted path (`config.*`, `summary.*`, or top-level Run field),
 * matching visml/tracking.py `field()` semantics (exact key preferred, then longest dotted prefix).
 */
export function resolveRunField(run: Run, path: string): unknown {
  let value: unknown;
  let rest = path;
  if (path.startsWith('config.')) {
    value = run.config;
    rest = path.slice(7);
  } else if (path.startsWith('summary.')) {
    value = run.summary;
    rest = path.slice(8);
  } else {
    return (run as unknown as Record<string, unknown>)[path];
  }
  while (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as JsonObject;
    if (Object.hasOwn(obj, rest)) return obj[rest];
    const matches = Object.keys(obj).filter(k => rest.startsWith(`${k}.`));
    if (!matches.length) return undefined;
    const best = matches.reduce((a, b) => (b.length > a.length ? b : a));
    value = obj[best];
    rest = rest.slice(best.length + 1);
  }
  return undefined;
}

function collectLeafKeys(obj: JsonObject | undefined, prefix: string, out: Set<string>, depth = 0): void {
  if (!obj || depth > 4) return;
  for (const [k, v] of Object.entries(obj)) {
    if (depth === 0 && k.startsWith('_')) continue;
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const inner = v as JsonObject;
      if (('nonfinite' in inner && Object.keys(inner).length === 1) || Object.keys(inner).length === 0) {
        out.add(full);
      } else {
        collectLeafKeys(inner, full, out, depth + 1);
      }
    } else {
      out.add(full);
    }
  }
}

export function extractRunColumns(runs: Run[]): {
  configCols: RunColumnDescriptor[];
  summaryCols: RunColumnDescriptor[];
} {
  const cfgKeys = new Set<string>();
  const sumKeys = new Set<string>();
  for (const run of runs) {
    collectLeafKeys(run.config, '', cfgKeys);
    collectLeafKeys(run.summary, '', sumKeys);
  }

  const build = (keys: Set<string>, group: 'config' | 'summary'): RunColumnDescriptor[] => {
    const list: RunColumnDescriptor[] = [];
    for (const key of [...keys].sort()) {
      const path = `${group}.${key}`;
      const distinct = new Set<string>();
      let hasNum = false;
      let hasOther = false;
      for (const run of runs) {
        const val = resolveRunField(run, path);
        distinct.add(val === undefined ? '__MISSING__' : JSON.stringify(val));
        if (typeof val === 'number' && Number.isFinite(val)) hasNum = true;
        else if (val !== undefined && val !== null) hasOther = true;
      }
      list.push({
        key,
        path,
        group,
        numeric: hasNum && !hasOther,
        differs: distinct.size > 1,
      });
    }
    return list;
  };

  return {
    configCols: build(cfgKeys, 'config'),
    summaryCols: build(sumKeys, 'summary'),
  };
}

function escapeCsvCell(value: unknown): string {
  const raw = value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  const str = typeof value === 'string' && /^\s*[=+@-]/.test(raw) ? "'" + raw : raw;
  if (/[",\n\r]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
  return str;
}

export function runsToCsv(runs: Run[], columns: { path: string; label: string }[]): string {
  const header = columns.map(c => escapeCsvCell(c.label)).join(',');
  const rows = runs.map(run => columns.map(c => escapeCsvCell(resolveRunField(run, c.path))).join(','));
  return [header, ...rows].join('\n');
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—';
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

export type CustomVizPanel =
  | {
      id: string;
      kind: 'scatter';
      title: string;
      xPath: string;
      yPath: string;
      logX?: boolean;
      logY?: boolean;
    }
  | {
      id: string;
      kind: 'bar';
      title: string;
      yPath: string;
    }
  | {
      id: string;
      kind: 'parallel';
      title: string;
      dimensions: string[];
      colorPath: string;
    };
