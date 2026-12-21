import type { JsonObject, MetricPoint, Run } from './api';
import type { GroupAggMode, GroupShadingMode, PointAggregationMethod, SmoothMethod } from './extendedTypes';

export const METRIC_QUERY_LIMITS = {
  maxRuns: 200,
  maxKeys: 200,
  minPoints: 2,
  maxPoints: 10_000,
  maxBudget: 200_000,
} as const;

export const MAX_RUNS_PER_QUERY: number = METRIC_QUERY_LIMITS.maxRuns;

export function chunkRunIds(runIds: string[], maxRuns: number = MAX_RUNS_PER_QUERY): string[][] {
  if (runIds.length === 0) return [];
  const step = Math.max(1, maxRuns);
  const chunks: string[][] = [];
  for (let i = 0; i < runIds.length; i += step) {
    chunks.push(runIds.slice(i, i + step));
  }
  return chunks;
}

export interface MetricBatchPlan {
  metricKeys: string[];
  maxPoints: number;
}

/**
 * Splits a multi-run, multi-metric query into batches that strictly obey Vis-ML's
 * backend budget:
 *   run_ids.length * metric_keys.length * max_points <= METRIC_QUERY_LIMITS.maxBudget
 *   1 <= metric_keys.length <= METRIC_QUERY_LIMITS.maxKeys
 *   METRIC_QUERY_LIMITS.minPoints <= max_points <= METRIC_QUERY_LIMITS.maxPoints
 */
export function planMetricBatches(
  runCount: number,
  metricKeys: string[],
  desiredMaxPoints = 500,
  preferredBatchSize = 12,
): MetricBatchPlan[] {
  const unique = [...new Set(metricKeys)].filter(Boolean);
  if (runCount <= 0 || unique.length === 0) return [];

  const maxBudget = METRIC_QUERY_LIMITS.maxBudget;
  const maxPoints = Math.max(
    METRIC_QUERY_LIMITS.minPoints,
    Math.min(desiredMaxPoints, METRIC_QUERY_LIMITS.maxPoints, Math.floor(maxBudget / runCount)),
  );
  const maxKeysPerBatch = Math.max(
    1,
    Math.min(
      METRIC_QUERY_LIMITS.maxKeys,
      preferredBatchSize,
      Math.floor(maxBudget / (runCount * maxPoints)),
    ),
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
  let rest: string;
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
    if (!rest.includes('.')) return undefined;
    let best = '';
    for (const k in obj) {
      if (
        Object.hasOwn(obj, k)
        && rest.length > k.length
        && rest.charCodeAt(k.length) === 46
        && rest.startsWith(k)
        && k.length > best.length
      ) {
        best = k;
      }
    }
    if (!best) return undefined;
    value = obj[best];
    rest = rest.slice(best.length + 1);
  }
  return undefined;
}

interface ColumnAcc {
  seenCount: number;
  lastRunIdx: number;
  firstToken: string | number | boolean | null;
  hasFirst: boolean;
  differs: boolean;
  hasNum: boolean;
  hasOther: boolean;
}

function accumulateLeafEntries(
  obj: JsonObject | undefined,
  prefix: string,
  acc: Map<string, ColumnAcc>,
  runIdx: number,
  depth = 0,
): void {
  if (!obj || depth > 4) return;
  for (const k in obj) {
    if (!Object.hasOwn(obj, k)) continue;
    if (depth === 0 && k.charCodeAt(0) === 95) continue; // skip '_' prefixed keys
    const v = obj[k];
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const inner = v as JsonObject;
      const keys = Object.keys(inner);
      if (keys.length === 0 || (keys.length === 1 && Object.hasOwn(inner, 'nonfinite'))) {
        recordLeafValue(acc, full, inner, runIdx);
      } else {
        accumulateLeafEntries(inner, full, acc, runIdx, depth + 1);
      }
    } else {
      recordLeafValue(acc, full, v, runIdx);
    }
  }
}

function recordLeafValue(acc: Map<string, ColumnAcc>, key: string, val: unknown, runIdx: number): void {
  let entry = acc.get(key);
  if (!entry) {
    entry = {
      seenCount: 0,
      lastRunIdx: -1,
      firstToken: null,
      hasFirst: false,
      differs: false,
      hasNum: false,
      hasOther: false,
    };
    acc.set(key, entry);
  }
  if (entry.lastRunIdx !== runIdx) {
    entry.seenCount += 1;
    entry.lastRunIdx = runIdx;
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    entry.hasNum = true;
  } else if (val !== undefined && val !== null) {
    entry.hasOther = true;
  }
  if (!entry.differs) {
    const token: string | number | boolean | null =
      val === null || typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean'
        ? val
        : JSON.stringify(val);
    if (!entry.hasFirst) {
      entry.firstToken = token;
      entry.hasFirst = true;
    } else if (!Object.is(entry.firstToken, token)) {
      entry.differs = true;
    }
  }
}

export function extractRunColumns(runs: Run[]): {
  configCols: RunColumnDescriptor[];
  summaryCols: RunColumnDescriptor[];
} {
  const cfgAcc = new Map<string, ColumnAcc>();
  const sumAcc = new Map<string, ColumnAcc>();
  const totalRuns = runs.length;
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    accumulateLeafEntries(run.config, '', cfgAcc, i);
    accumulateLeafEntries(run.summary, '', sumAcc, i);
  }

  const build = (acc: Map<string, ColumnAcc>, group: 'config' | 'summary'): RunColumnDescriptor[] => {
    const keys = [...acc.keys()].sort();
    const list: RunColumnDescriptor[] = new Array(keys.length);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const entry = acc.get(key)!;
      list[i] = {
        key,
        path: `${group}.${key}`,
        group,
        numeric: entry.hasNum && !entry.hasOther,
        differs: entry.differs || entry.seenCount < totalRuns,
      };
    }
    return list;
  };

  return {
    configCols: build(cfgAcc, 'config'),
    summaryCols: build(sumAcc, 'summary'),
  };
}

/** Return field keys that appear more than once (e.g. in both config and summary). */
export function findDuplicateFieldKeys(fields: readonly { key: string }[]): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const field of fields) {
    if (seen.has(field.key)) duplicates.add(field.key);
    else seen.add(field.key);
  }
  return duplicates;
}

/**
 * Strip a leading namespace prefix (e.g. `config.` / `summary.`) unless another
 * distinct path in `peerPaths` strips to the same bare key.
 */
export function formatDisambiguatedPath(
  path: string,
  peerPaths: readonly (string | undefined)[],
  prefixPattern: RegExp = /^(config|summary)\./,
): string {
  const stripped = path.replace(prefixPattern, '');
  if (stripped === path) return path;
  for (const peer of peerPaths) {
    if (peer && peer !== path && peer.replace(prefixPattern, '') === stripped) {
      return path;
    }
  }
  return stripped;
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
      section?: string;
      xPath: string;
      yPath: string;
      colorPath?: string;
      sizePath?: string;
      logX?: boolean;
      logY?: boolean;
      showTrendline?: boolean;
    }
  | {
      id: string;
      kind: 'bar';
      title: string;
      section?: string;
      yPath: string;
      orientation?: 'horizontal' | 'vertical';
      groupBy?: string;
      sort?: 'desc' | 'asc' | 'none';
    }
  | {
      id: string;
      kind: 'parallel';
      title: string;
      section?: string;
      dimensions: string[];
      colorPath: string;
    }
  | {
      id: string;
      kind: 'pie';
      title: string;
      section?: string;
      mode: 'count' | 'metric';
      groupBy?: string;
      valuePath?: string;
      donut?: boolean;
    }
  | {
      id: string;
      kind: 'histogram';
      title: string;
      section?: string;
      valuePath: string;
      bins?: number;
    }
  | {
      id: string;
      kind: 'boxplot';
      title: string;
      section?: string;
      valuePath: string;
      groupBy?: string;
    }
  | {
      id: string;
      kind: 'heatmap';
      title: string;
      section?: string;
      xPath: string;
      yPath: string;
      valuePath: string;
    }
  | {
      id: string;
      kind: 'radar';
      title: string;
      section?: string;
      metricPaths: string[];
      normalize?: boolean;
    }
  | {
      id: string;
      kind: 'importance';
      title: string;
      section?: string;
      targetPath: string;
      method?: 'pearson' | 'spearman';
    };

/**
 * Resolves a run field or built-in categorical attribute (`status`, `groups`, `config.*`, `summary.*`).
 */
export function resolveRunCategory(run: Run, path: string): string {
  if (!path) return 'All';
  if (path === 'status') return run.status || 'unknown';
  if (path === 'groups') return run.groups.length > 0 ? run.groups.join(', ') : '(ungrouped)';
  const val = resolveRunField(run, path);
  if (val === undefined || val === null || val === '') return '(missing)';
  if (typeof val === 'object') return JSON.stringify(val);
  return String(val);
}

/**
 * W&B-style single-point detection: returns true when every series (or band series)
 * has at most 1 observed finite point so a horizontal bar chart is far clearer than lonely dots.
 */
export function shouldAutoBarChart(
  seriesList: { points: { y: number | null }[]; original_count?: number }[],
  bandList: { points: { mean: number }[] }[] = [],
): boolean {
  if (bandList.length > 0) {
    const nonEmpty = bandList.filter(b => b.points.length > 0);
    return nonEmpty.length > 0 && nonEmpty.every(b => b.points.length === 1);
  }
  const nonEmpty = seriesList.filter(s => s.points.some(p => p.y !== null && Number.isFinite(p.y)));
  if (nonEmpty.length === 0) return false;
  return nonEmpty.every(s => {
    const finiteCount = s.points.filter(p => p.y !== null && Number.isFinite(p.y)).length;
    const orig = s.original_count ?? finiteCount;
    return finiteCount === 1 && orig <= 1;
  });
}

export interface GroupedBarItem {
  key: string;
  label: string;
  value: number;
  std: number | null;
  min: number;
  max: number;
  count: number;
  runIds: string[];
}

export function computeGroupedBarData(
  runs: Run[],
  yPath: string,
  groupBy = '',
  sort: 'desc' | 'asc' | 'none' = 'none',
  labelForRun?: (run: Run) => string,
): GroupedBarItem[] {
  const items: GroupedBarItem[] = [];
  if (!groupBy) {
    for (const run of runs) {
      const y = resolveRunField(run, yPath);
      if (typeof y !== 'number' || !Number.isFinite(y)) continue;
      items.push({
        key: run.id,
        label: labelForRun ? labelForRun(run) : (run.name || run.id),
        value: y,
        std: null,
        min: y,
        max: y,
        count: 1,
        runIds: [run.id],
      });
    }
  } else {
    const buckets = new Map<string, { values: number[]; runIds: string[] }>();
    for (const run of runs) {
      const y = resolveRunField(run, yPath);
      if (typeof y !== 'number' || !Number.isFinite(y)) continue;
      const cat = resolveRunCategory(run, groupBy);
      const entry = buckets.get(cat) ?? { values: [], runIds: [] };
      entry.values.push(y);
      entry.runIds.push(run.id);
      buckets.set(cat, entry);
    }
    for (const [cat, { values, runIds }] of buckets.entries()) {
      const mean = values.reduce((a, b) => a + b, 0) / values.length;
      const std =
        values.length > 1
          ? Math.sqrt(values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (values.length - 1))
          : null;
      items.push({
        key: cat,
        label: cat,
        value: mean,
        std,
        min: Math.min(...values),
        max: Math.max(...values),
        count: values.length,
        runIds,
      });
    }
  }
  if (sort === 'desc') items.sort((a, b) => b.value - a.value);
  else if (sort === 'asc') items.sort((a, b) => a.value - b.value);
  return items;
}

export interface HistogramBin {
  x0: number;
  x1: number;
  count: number;
}

export interface HistogramResult {
  bins: HistogramBin[];
  count: number;
  mean: number;
  median: number;
  min: number;
  max: number;
}

export function computeHistogramBins(values: number[], requestedBins?: number): HistogramResult | null {
  const finite = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  const n = finite.length;
  if (n === 0) return null;
  const min = finite[0];
  const max = finite[n - 1];
  const mean = finite.reduce((a, b) => a + b, 0) / n;
  const median = n % 2 === 1 ? finite[(n - 1) / 2] : (finite[n / 2 - 1] + finite[n / 2]) / 2;

  if (min === max) {
    return {
      bins: [{ x0: min, x1: max, count: n }],
      count: n,
      mean,
      median,
      min,
      max,
    };
  }

  let binCount = requestedBins;
  if (!binCount || !Number.isFinite(binCount)) {
    const q1 = finite[Math.floor((n - 1) * 0.25)];
    const q3 = finite[Math.floor((n - 1) * 0.75)];
    const iqr = q3 - q1;
    if (iqr > 0 && n >= 4) {
      const h = 2 * iqr * Math.pow(n, -1 / 3);
      binCount = Math.ceil((max - min) / h);
    } else {
      binCount = Math.ceil(Math.log2(n) + 1);
    }
  }
  binCount = Math.max(2, Math.min(40, Math.round(binCount)));
  const width = (max - min) / binCount;
  const bins: HistogramBin[] = Array.from({ length: binCount }, (_, i) => ({
    x0: min + i * width,
    x1: i === binCount - 1 ? max : min + (i + 1) * width,
    count: 0,
  }));
  for (const v of finite) {
    const idx = v === max ? binCount - 1 : Math.min(binCount - 1, Math.floor((v - min) / width));
    bins[idx].count += 1;
  }
  return { bins, count: n, mean, median, min, max };
}

export interface BoxPlotGroupStats {
  label: string;
  box: [number, number, number, number, number]; // [min, q1, median, q3, max] (whisker ends)
  outliers: number[];
  count: number;
  mean: number;
}

export function computeBoxPlotStats(label: string, values: number[]): BoxPlotGroupStats | null {
  const sorted = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return null;
  const quantile = (p: number) => {
    const pos = p * (n - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  };
  const q1 = quantile(0.25);
  const median = quantile(0.5);
  const q3 = quantile(0.75);
  const iqr = q3 - q1;
  const loFence = q1 - 1.5 * iqr;
  const hiFence = q3 + 1.5 * iqr;
  const inliers = sorted.filter(v => v >= loFence && v <= hiFence);
  const outliers = sorted.filter(v => v < loFence || v > hiFence);
  const whiskerMin = inliers.length > 0 ? inliers[0] : sorted[0];
  const whiskerMax = inliers.length > 0 ? inliers[inliers.length - 1] : sorted[n - 1];
  const mean = sorted.reduce((a, b) => a + b, 0) / n;
  return {
    label,
    box: [whiskerMin, q1, median, q3, whiskerMax],
    outliers,
    count: n,
    mean,
  };
}

export interface HeatmapGridData {
  xLabels: string[];
  yLabels: string[];
  cells: { xi: number; yi: number; value: number; count: number }[];
  min: number;
  max: number;
}

function smartSortLabels(labels: string[]): string[] {
  const allNumeric = labels.length > 0 && labels.every(l => l !== '' && Number.isFinite(Number(l)));
  if (allNumeric) return [...labels].sort((a, b) => Number(a) - Number(b));
  return [...labels].sort((a, b) => a.localeCompare(b));
}

export function computeHeatmapGrid(
  runs: Run[],
  xPath: string,
  yPath: string,
  valuePath: string,
): HeatmapGridData | null {
  const xSet = new Set<string>();
  const ySet = new Set<string>();
  const buckets = new Map<string, number[]>();

  for (const run of runs) {
    const xRaw = resolveRunField(run, xPath);
    const yRaw = resolveRunField(run, yPath);
    const v = resolveRunField(run, valuePath);
    if (xRaw === undefined || xRaw === null || yRaw === undefined || yRaw === null) continue;
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    const xl = typeof xRaw === 'object' ? JSON.stringify(xRaw) : String(xRaw);
    const yl = typeof yRaw === 'object' ? JSON.stringify(yRaw) : String(yRaw);
    xSet.add(xl);
    ySet.add(yl);
    const key = `${xl}\u0000${yl}`;
    const list = buckets.get(key) ?? [];
    list.push(v);
    buckets.set(key, list);
  }
  if (buckets.size === 0) return null;

  const xLabels = smartSortLabels([...xSet]);
  const yLabels = smartSortLabels([...ySet]);
  const xIdx = new Map(xLabels.map((l, i) => [l, i]));
  const yIdx = new Map(yLabels.map((l, i) => [l, i]));

  const cells: { xi: number; yi: number; value: number; count: number }[] = [];
  let min = Infinity;
  let max = -Infinity;
  for (const [key, vals] of buckets.entries()) {
    const [xl, yl] = key.split('\u0000');
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    min = Math.min(min, mean);
    max = Math.max(max, mean);
    cells.push({ xi: xIdx.get(xl)!, yi: yIdx.get(yl)!, value: mean, count: vals.length });
  }
  return { xLabels, yLabels, cells, min, max };
}

function rankArray(values: number[]): number[] {
  const indexed = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Array<number>(values.length);
  let i = 0;
  while (i < indexed.length) {
    let j = i;
    while (j + 1 < indexed.length && indexed[j + 1].v === indexed[i].v) j++;
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[indexed[k].i] = avgRank;
    i = j + 1;
  }
  return ranks;
}

export interface LinearCorrelationResult {
  n: number;
  r: number;
  rho: number;
  slope: number;
  intercept: number;
}

export function computeLinearCorrelation(xs: number[], ys: number[]): LinearCorrelationResult | null {
  const pairs: [number, number][] = [];
  for (let i = 0; i < Math.min(xs.length, ys.length); i++) {
    if (Number.isFinite(xs[i]) && Number.isFinite(ys[i])) pairs.push([xs[i], ys[i]]);
  }
  const n = pairs.length;
  if (n < 3) return null;

  const xVals = pairs.map(p => p[0]);
  const yVals = pairs.map(p => p[1]);
  const pearson = (a: number[], b: number[]) => {
    const ma = a.reduce((s, v) => s + v, 0) / n;
    const mb = b.reduce((s, v) => s + v, 0) / n;
    let num = 0;
    let da = 0;
    let db = 0;
    for (let i = 0; i < n; i++) {
      const xa = a[i] - ma;
      const yb = b[i] - mb;
      num += xa * yb;
      da += xa * xa;
      db += yb * yb;
    }
    if (da <= 0 || db <= 0) return { r: 0, slope: 0, intercept: mb };
    const r = Math.max(-1, Math.min(1, num / Math.sqrt(da * db)));
    const slope = num / da;
    const intercept = mb - slope * ma;
    return { r, slope, intercept };
  };

  const lin = pearson(xVals, yVals);
  const sp = pearson(rankArray(xVals), rankArray(yVals));
  return { n, r: lin.r, rho: sp.r, slope: lin.slope, intercept: lin.intercept };
}

export interface ParameterImportanceItem {
  path: string;
  label: string;
  correlation: number;
  importance: number; // 0..1 normalized |corr| share
  n: number;
}

export function computeParameterImportance(
  runs: Run[],
  targetPath: string,
  method: 'pearson' | 'spearman' = 'pearson',
): ParameterImportanceItem[] {
  const { configCols } = extractRunColumns(runs);
  const candidates = configCols.filter(c => c.numeric && c.differs);
  const raw: { path: string; label: string; correlation: number; n: number }[] = [];

  for (const col of candidates) {
    const xs: number[] = [];
    const ys: number[] = [];
    for (const run of runs) {
      const x = resolveRunField(run, col.path);
      const y = resolveRunField(run, targetPath);
      if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) {
        xs.push(x);
        ys.push(y);
      }
    }
    const corr = computeLinearCorrelation(xs, ys);
    if (!corr) continue;
    const val = method === 'spearman' ? corr.rho : corr.r;
    if (!Number.isFinite(val)) continue;
    raw.push({ path: col.path, label: col.key, correlation: val, n: corr.n });
  }

  const totalAbs = raw.reduce((s, item) => s + Math.abs(item.correlation), 0);
  return raw
    .map(item => ({
      ...item,
      importance: totalAbs > 0 ? Math.abs(item.correlation) / totalAbs : 0,
    }))
    .sort((a, b) => Math.abs(b.correlation) - Math.abs(a.correlation));
}

export interface PieSliceItem {
  name: string;
  value: number;
  runId?: string;
}

export function computePieSlices(
  runs: Run[],
  opts: { mode: 'count' | 'metric'; groupBy?: string; valuePath?: string; labelForRun?: (run: Run) => string },
): PieSliceItem[] {
  if (opts.mode === 'count') {
    const counts = new Map<string, number>();
    const field = opts.groupBy || 'status';
    for (const run of runs) {
      const cat = resolveRunCategory(run, field);
      counts.set(cat, (counts.get(cat) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([name, value]) => ({ name, value }))
      .sort((a, b) => b.value - a.value);
  }
  const path = opts.valuePath || '';
  if (!path) return [];
  const slices: PieSliceItem[] = [];
  for (const run of runs) {
    const v = resolveRunField(run, path);
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      slices.push({
        name: opts.labelForRun ? opts.labelForRun(run) : (run.name || run.id),
        value: v,
        runId: run.id,
      });
    }
  }
  return slices.sort((a, b) => b.value - a.value);
}

export function parseSavedVizPanels(raw: unknown): CustomVizPanel[] {
  if (!Array.isArray(raw)) return [];
  const validKinds = new Set<string>([
    'scatter',
    'bar',
    'parallel',
    'pie',
    'histogram',
    'boxplot',
    'heatmap',
    'radar',
    'importance',
  ]);
  const out: CustomVizPanel[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== 'string' || typeof obj.title !== 'string' || typeof obj.kind !== 'string') continue;
    if (!validKinds.has(obj.kind)) continue;
    out.push(obj as unknown as CustomVizPanel);
  }
  return out;
}

/**
 * Aligns two time-series metrics for the same run by matching step (or record_id / X coordinate),
 * producing (x = xMetric.y, y = yMetric.y) points sorted by x.
 * Powers W&B-style custom X-axis metric plots.
 */
export function alignMetricXYSeries(
  xPoints: MetricPoint[],
  yPoints: MetricPoint[],
): MetricPoint[] {
  if (xPoints.length === 0 || yPoints.length === 0) return [];
  const xByStep = new Map<number, number>();
  const xByRecord = new Map<number, number>();
  for (const pt of xPoints) {
    if (pt.y === null || !Number.isFinite(pt.y)) continue;
    if (pt.step !== null && Number.isFinite(pt.step)) xByStep.set(pt.step, pt.y);
    if (pt.record_id !== null && Number.isFinite(pt.record_id)) xByRecord.set(pt.record_id, pt.y);
  }
  const aligned: MetricPoint[] = [];
  for (const pt of yPoints) {
    if (pt.y === null || !Number.isFinite(pt.y)) continue;
    let xv: number | undefined;
    if (pt.step !== null && xByStep.has(pt.step)) xv = xByStep.get(pt.step);
    else if (pt.record_id !== null && xByRecord.has(pt.record_id)) xv = xByRecord.get(pt.record_id);
    if (xv === undefined || !Number.isFinite(xv)) continue;
    aligned.push({
      ...pt,
      x: xv,
      y: pt.y,
      ...(pt.raw_y !== undefined ? { raw_y: pt.raw_y } : {}),
    });
  }
  aligned.sort((a, b) => a.x - b.x);
  return aligned;
}

/**
 * Applies client-side smoothing (Time-weighted EMA, Running average, or Gaussian kernel)
 * while preserving the unsmoothed `raw_y` for background ghost lines.
 */
export function applySeriesSmoothing(
  points: MetricPoint[],
  amount: number,
  method: SmoothMethod = 'ema',
): MetricPoint[] {
  if (!Number.isFinite(amount) || amount <= 0 || points.length < 2) return points;
  const clamped = Math.min(0.99, Math.max(0, amount));
  const rawVals = points.map(p => (p.raw_y !== undefined && Number.isFinite(p.raw_y) ? p.raw_y : p.y));

  if (method === 'ema') {
    let acc = 0;
    let weight = 0;
    let prevX: number | null = null;
    const xs = points.map(p => p.x).filter(Number.isFinite);
    const meanDx = xs.length >= 2 ? Math.max(1e-9, (xs[xs.length - 1] - xs[0]) / (xs.length - 1)) : 1;
    return points.map((pt, i) => {
      const y = rawVals[i];
      if (y === null || !Number.isFinite(y)) return pt;
      let decay = clamped;
      if (prevX !== null && Number.isFinite(pt.x) && pt.x > prevX) {
        const dt = (pt.x - prevX) / meanDx;
        decay = Math.pow(clamped, Math.min(10, Math.max(0.1, dt)));
      }
      prevX = pt.x;
      acc = acc * decay + y * (1 - decay);
      weight = weight * decay + (1 - decay);
      return { ...pt, raw_y: y, y: weight > 0 ? acc / weight : y };
    });
  }

  const radius = Math.max(1, Math.round(clamped * Math.min(40, Math.max(4, points.length * 0.25))));
  if (method === 'running_avg') {
    return points.map((pt, i) => {
      const y = rawVals[i];
      if (y === null || !Number.isFinite(y)) return pt;
      const lo = Math.max(0, i - radius);
      const hi = Math.min(points.length - 1, i + radius);
      let sum = 0;
      let count = 0;
      for (let j = lo; j <= hi; j++) {
        const v = rawVals[j];
        if (v !== null && Number.isFinite(v)) {
          sum += v;
          count++;
        }
      }
      return { ...pt, raw_y: y, y: count > 0 ? sum / count : y };
    });
  }

  // Gaussian kernel smoothing
  const sigma = Math.max(0.5, radius / 2);
  const twoSigmaSq = 2 * sigma * sigma;
  return points.map((pt, i) => {
    const y = rawVals[i];
    if (y === null || !Number.isFinite(y)) return pt;
    const lo = Math.max(0, i - radius);
    const hi = Math.min(points.length - 1, i + radius);
    let wSum = 0;
    let vSum = 0;
    for (let j = lo; j <= hi; j++) {
      const v = rawVals[j];
      if (v === null || !Number.isFinite(v)) continue;
      const d = j - i;
      const w = Math.exp(-(d * d) / twoSigmaSq);
      wSum += w;
      vSum += v * w;
    }
    return { ...pt, raw_y: y, y: wSum > 0 ? vSum / wSum : y };
  });
}

/**
 * Deterministic downsampling when `point_aggregation === 'random'` and a series has > 1,000 points.
 */
export function applyPointSampling(
  points: MetricPoint[],
  mode: PointAggregationMethod,
  threshold = 1000,
): MetricPoint[] {
  if (mode !== 'random' || points.length <= threshold) return points;
  const out: MetricPoint[] = [];
  const step = (points.length - 1) / (threshold - 1);
  for (let i = 0; i < threshold; i++) {
    out.push(points[Math.min(points.length - 1, Math.round(i * step))]);
  }
  return out;
}

export interface AggregatedBandPoint {
  x: number;
  mean: number;
  std: number | null;
  low?: number;
  high?: number;
  n?: number;
}

/**
 * Shifts a series' timestamp X coordinates to elapsed seconds from the first finite X.
 */
export function toRelativeTimePoints(points: MetricPoint[]): MetricPoint[] {
  const firstFinite = points.find(p => Number.isFinite(p.x));
  if (!firstFinite) return points;
  const origin = firstFinite.x;
  return points.map(p => ({ ...p, x: Number.isFinite(p.x) ? Math.max(0, p.x - origin) : p.x }));
}

/**
 * Aggregates multiple aligned series across runs/metrics into a single Mean / Min / Max curve
 * with a configurable shaded envelope band (`minmax`, `std`, `stderr`, or `none`).
 */
export function computeAggregatedBandPoints(
  seriesPointsList: MetricPoint[][],
  mode: GroupAggMode = 'mean',
  shading: GroupShadingMode = 'minmax',
): AggregatedBandPoint[] {
  const buckets = new Map<number, number[]>();
  for (const pts of seriesPointsList) {
    for (const p of pts) {
      if (p.y === null || !Number.isFinite(p.y) || !Number.isFinite(p.x)) continue;
      const arr = buckets.get(p.x) ?? [];
      arr.push(p.y);
      buckets.set(p.x, arr);
    }
  }
  const xs = [...buckets.keys()].sort((a, b) => a - b);
  return xs.map(x => {
    const vals = buckets.get(x)!;
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const variance = vals.length > 1
      ? vals.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / (vals.length - 1)
      : 0;
    const std = vals.length > 1 ? Math.sqrt(variance) : null;
    const center = mode === 'min' ? min : mode === 'max' ? max : mean;
    let low: number | undefined;
    let high: number | undefined;
    if (shading === 'minmax') {
      low = min;
      high = max;
    } else if (shading === 'std' && std !== null) {
      low = center - std;
      high = center + std;
    } else if (shading === 'stderr' && std !== null) {
      const se = std / Math.sqrt(vals.length);
      low = center - se;
      high = center + se;
    }
    return {
      x,
      mean: center,
      std,
      ...(low !== undefined ? { low } : {}),
      ...(high !== undefined ? { high } : {}),
      n: vals.length,
    };
  });
}

/**
 * Exports chart series (or aggregated band series) as RFC 4180 CSV.
 */
export function seriesToCsv(
  series: ReadonlyArray<{ label: string; points: ReadonlyArray<{ x: number; y: number | null; raw_y?: number }> }>,
  bandSeries: ReadonlyArray<{ label: string; points: ReadonlyArray<AggregatedBandPoint> }> = [],
  xHeader = 'step',
): string {
  if (bandSeries.length > 0 && series.length === 0) {
    const headers = [xHeader];
    const xSet = new Set<number>();
    const maps: Map<number, AggregatedBandPoint>[] = [];
    for (const band of bandSeries) {
      headers.push(band.label, `${band.label} (low)`, `${band.label} (high)`);
      const m = new Map<number, AggregatedBandPoint>();
      for (const p of band.points) {
        xSet.add(p.x);
        m.set(p.x, p);
      }
      maps.push(m);
    }
    const xs = [...xSet].sort((a, b) => a - b);
    const lines = [headers.map(escapeCsvCell).join(',')];
    for (const x of xs) {
      const row: unknown[] = [x];
      for (const m of maps) {
        const pt = m.get(x);
        row.push(pt?.mean ?? '', pt?.low ?? '', pt?.high ?? '');
      }
      lines.push(row.map(escapeCsvCell).join(','));
    }
    return lines.join('\n');
  }

  const headers = [xHeader, ...series.map(s => s.label)];
  const xSet = new Set<number>();
  const maps = series.map(s => {
    const m = new Map<number, number | null>();
    for (const p of s.points) {
      xSet.add(p.x);
      m.set(p.x, p.y);
    }
    return m;
  });
  const xs = [...xSet].sort((a, b) => a - b);
  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const x of xs) {
    const row: unknown[] = [x, ...maps.map(m => m.get(x) ?? '')];
    lines.push(row.map(escapeCsvCell).join(','));
  }
  return lines.join('\n');
}

/**
 * Exports any CustomVizPanel's underlying run data as RFC 4180 CSV.
 */
export function vizPanelToCsv(panel: CustomVizPanel, runs: ReadonlyArray<Run>): string {
  const fields: string[] = [];
  const pushField = (f?: string) => {
    if (f && !fields.includes(f)) fields.push(f);
  };
  switch (panel.kind) {
    case 'scatter':
      pushField(panel.xPath);
      pushField(panel.yPath);
      pushField(panel.colorPath);
      pushField(panel.sizePath);
      break;
    case 'bar':
      pushField(panel.groupBy);
      pushField(panel.yPath);
      break;
    case 'parallel':
      panel.dimensions.forEach(pushField);
      pushField(panel.colorPath);
      break;
    case 'pie':
      pushField(panel.groupBy);
      pushField(panel.valuePath);
      break;
    case 'histogram':
      pushField(panel.valuePath);
      break;
    case 'boxplot':
      pushField(panel.groupBy);
      pushField(panel.valuePath);
      break;
    case 'heatmap':
      pushField(panel.xPath);
      pushField(panel.yPath);
      pushField(panel.valuePath);
      break;
    case 'radar':
      panel.metricPaths.forEach(pushField);
      break;
    case 'importance':
      pushField(panel.targetPath);
      break;
  }
  const headers = ['run_id', 'run_name', ...fields];
  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const run of runs) {
    const vals = fields.map(f => {
      if (f === 'status' || f === 'groups') return resolveRunCategory(run, f);
      return resolveRunField(run, f) ?? '';
    });
    lines.push([run.id, run.name || run.id, ...vals].map(escapeCsvCell).join(','));
  }
  return lines.join('\n');
}
