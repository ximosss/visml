export type Pt = [number, number];

export const PROJECT = {
  id: 'bird-text2sql-rl',
  brief:
    '用 RL(RLVR)微调 Qwen3-4B 做 BIRD text-to-SQL。奖励是生成的 SQL 执行结果是否与标准答案一致。主要指标是验证集 avg@1,目标 0.78,基线是 promptfmt-v3。',
  repo: '~/code/bird-revisql',
  head: 'a3f9c1e',
  primaryMetric: 'eval/bird-validation/avg@1',
  target: 0.78,
  baselineRun: 'v3',
  maxStep: 1300,
};

export type RunStatus = 'finished' | 'running' | 'failed';

export interface Run {
  id: string;
  name: string;
  status: RunStatus;
  color: string;
  commit: string;
  dirty: boolean;
  finalStep: number;
  created: string;
  config: Record<string, string | number>;
}

export const RUNS: Run[] = [
  {
    id: 'v4-pilot40',
    name: 'revisql-qwen3-4b-promptfmt-v4-pilot40',
    status: 'finished',
    color: '#4c8df6',
    commit: 'a3f9c1e',
    dirty: false,
    finalStep: 1300,
    created: '11-13',
    config: { 'optimizer.lr': 1e-5, prompt_format: 'v4', group_size: 8, problems_per_step: 40, seed: 42, max_steps: 1300 },
  },
  {
    id: 'v3',
    name: 'revisql-qwen3-4b-promptfmt-v3',
    status: 'finished',
    color: '#f0883e',
    commit: '9d2e77b',
    dirty: false,
    finalStep: 1300,
    created: '11-09',
    config: { 'optimizer.lr': 1e-5, prompt_format: 'v3', group_size: 8, problems_per_step: 40, seed: 42, max_steps: 1300 },
  },
  {
    id: 'lr2e-5-s1',
    name: 'revisql-qwen3-4b-lr2e-5-seed1',
    status: 'running',
    color: '#b07cc6',
    commit: 'a3f9c1e',
    dirty: true,
    finalStep: 1300,
    created: '11-21',
    config: { 'optimizer.lr': 2e-5, prompt_format: 'v4', group_size: 8, problems_per_step: 40, seed: 1, max_steps: 1300 },
  },
  {
    id: 'entbonus',
    name: 'revisql-qwen3-4b-entropy-bonus',
    status: 'failed',
    color: '#2bb3a3',
    commit: 'c41b0d2',
    dirty: false,
    finalStep: 420,
    created: '11-17',
    config: { 'optimizer.lr': 1e-5, prompt_format: 'v4', group_size: 8, problems_per_step: 40, seed: 42, max_steps: 1300, entropy_coef: 0.02 },
  },
];

export const RUN_BY_ID: Record<string, Run> = Object.fromEntries(RUNS.map(r => [r.id, r]));

export const CHANGED_SINCE: Record<string, string[]> = {
  a3f9c1e: [],
  '9d2e77b': ['src/revisql/env/prompt.py', 'src/revisql/orchestrator/batch.py'],
  c41b0d2: ['src/revisql/trainer/loss.py'],
};

export const REPO_FILES = [
  'src/revisql/env/reward.py',
  'src/revisql/env/prompt.py',
  'src/revisql/orchestrator/batch.py',
  'src/revisql/orchestrator/metrics.py',
  'src/revisql/orchestrator/sampler.py',
  'src/revisql/trainer/loss.py',
  'src/revisql/trainer/train.py',
  'src/revisql/eval/run_eval.py',
  'configs/rl/promptfmt_v4.toml',
];

export interface Group {
  id: string;
  name: string;
  kind: string;
  runs: string[];
  objective: string;
  goal: 'max' | 'min';
}

export const GROUPS: Group[] = [
  { id: 'promptfmt', name: 'promptfmt v3 对 v4', kind: 'ablation', runs: ['v3', 'v4-pilot40'], objective: 'eval/bird-validation/avg@1', goal: 'max' },
  { id: 'lr-sweep', name: '学习率 1e-5 对 2e-5', kind: 'sweep', runs: ['v4-pilot40', 'lr2e-5-s1'], objective: 'eval/bird-validation/avg@1', goal: 'max' },
  { id: 'entropy-bonus', name: '熵奖励', kind: 'ablation', runs: ['v4-pilot40', 'entbonus'], objective: 'eval/bird-validation/avg@1', goal: 'max' },
];

export interface MetricDef {
  key: string;
  title: string;
  section: string;
  every: number;
  goal: 'max' | 'min' | 'none';
  digits: number;
}

export const SECTIONS = ['Reward, validation, tokens', 'Training stability', 'Rollouts', 'Performance'];

export const METRICS: MetricDef[] = [
  { key: 'train/reward/effective/mean', title: 'Training reward (effective)', section: SECTIONS[0], every: 1, goal: 'max', digits: 3 },
  { key: 'eval/bird-validation/avg@1', title: 'Validation avg@1', section: SECTIONS[0], every: 20, goal: 'max', digits: 3 },
  { key: 'train/num_total_tokens/effective/mean', title: 'Training total tokens (effective)', section: SECTIONS[0], every: 1, goal: 'none', digits: 0 },
  { key: 'entropy/all/mean', title: 'Entropy', section: SECTIONS[1], every: 1, goal: 'none', digits: 3 },
  { key: 'mismatch_kl/all/mean', title: 'Mismatch KL', section: SECTIONS[1], every: 1, goal: 'min', digits: 4 },
  { key: 'optim/grad_norm', title: 'Grad norm', section: SECTIONS[1], every: 1, goal: 'none', digits: 3 },
  { key: 'loss/mean', title: 'Loss', section: SECTIONS[1], every: 1, goal: 'min', digits: 3 },
  { key: 'train/num_turns/effective/mean', title: 'Turns per episode', section: SECTIONS[2], every: 1, goal: 'none', digits: 2 },
  { key: 'train/error_rate', title: 'Error rate', section: SECTIONS[2], every: 1, goal: 'min', digits: 3 },
  { key: 'train/truncation_rate', title: 'Truncation rate', section: SECTIONS[2], every: 1, goal: 'min', digits: 3 },
  { key: 'time/step', title: 'Step time (s)', section: SECTIONS[3], every: 1, goal: 'min', digits: 1 },
  { key: 'perf/throughput', title: 'Throughput (tokens/s)', section: SECTIONS[3], every: 1, goal: 'max', digits: 0 },
];

export const METRIC_BY_KEY: Record<string, MetricDef> = Object.fromEntries(METRICS.map(m => [m.key, m]));

export function runStep(run: Run, liveStep: number): number {
  return run.status === 'running' ? Math.min(liveStep, run.finalStep) : run.finalStep;
}

export function runStatus(run: Run, liveStep: number): RunStatus {
  return run.status === 'running' && liveStep >= run.finalStep ? 'finished' : run.status;
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function rnd(seed: number, i: number): number {
  let t = (seed + Math.imul(i + 1, 0x9e3779b1)) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function gauss(seed: number, i: number): number {
  return (rnd(seed, i * 3) + rnd(seed, i * 3 + 1) + rnd(seed, i * 3 + 2) - 1.5) * 2;
}

interface Prof {
  r0: number;
  r1: number;
  rtau: number;
  rn: number;
  dip: number;
  v0: number;
  v1: number;
  vtau: number;
  tok1: number;
  ent1: number;
  kl: number;
}

const PROF: Record<string, Prof> = {
  'v4-pilot40': { r0: 0.55, r1: 0.695, rtau: 260, rn: 0.085, dip: 1, v0: 0.69, v1: 0.782, vtau: 520, tok1: 5200, ent1: 0.62, kl: 0.0021 },
  v3: { r0: 0.52, r1: 0.635, rtau: 320, rn: 0.09, dip: 0, v0: 0.68, v1: 0.748, vtau: 560, tok1: 5600, ent1: 0.66, kl: 0.002 },
  'lr2e-5-s1': { r0: 0.55, r1: 0.715, rtau: 190, rn: 0.095, dip: 0, v0: 0.69, v1: 0.79, vtau: 380, tok1: 5000, ent1: 0.52, kl: 0.0046 },
  entbonus: { r0: 0.53, r1: 0.53, rtau: 300, rn: 0.1, dip: 0, v0: 0.68, v1: 0.69, vtau: 200, tok1: 6000, ent1: 1.05, kl: 0.0024 },
};

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function metricValue(runId: string, key: string, step: number): number {
  const p = PROF[runId];
  const g = gauss(hash(runId + '|' + key), step);
  const bump = p.dip ? Math.exp(-(((step - 375) / 55) ** 2)) : 0;
  const eb = runId === 'entbonus';
  switch (key) {
    case 'train/reward/effective/mean':
      if (eb) return clamp(0.53 - 0.00025 * step + p.rn * g, 0, 1);
      return clamp(p.r1 - (p.r1 - p.r0) * Math.exp(-step / p.rtau) - 0.13 * bump + p.rn * g, 0, 1);
    case 'eval/bird-validation/avg@1':
      if (eb) return 0.68 + 0.012 * (1 - Math.exp(-step / 200)) - 0.00004 * step + 0.006 * g;
      return p.v1 - (p.v1 - p.v0) * Math.exp(-step / p.vtau) + 0.006 * g;
    case 'train/num_total_tokens/effective/mean': {
      const base = eb ? 6000 + 6 * step : p.tok1 + (10500 - p.tok1) * Math.exp(-step / 120);
      return Math.max(500, base + 4500 * bump + 500 * g + 600 * Math.abs(g) ** 3);
    }
    case 'entropy/all/mean':
      if (eb) return 1.05 + 0.0014 * step + 0.03 * g;
      return p.ent1 + (1.05 - p.ent1) * Math.exp(-step / 300) + 0.02 * g;
    case 'mismatch_kl/all/mean':
      return p.kl * (1 + 0.35 * Math.abs(g)) + (eb && step > 330 ? 0.0004 * Math.exp((step - 330) / 40) : 0);
    case 'optim/grad_norm':
      return 0.8 * Math.exp(-step / 400) + 0.35 + 0.08 * Math.abs(g) + (eb && step > 330 ? 0.3 * Math.exp((step - 330) / 22) : 0);
    case 'loss/mean':
      return 0.3 * Math.exp(-step / 300) + 0.05 + 0.03 * g;
    case 'train/num_turns/effective/mean':
      return Math.max(1, 3.2 + 0.8 * Math.exp(-step / 200) + 1.6 * bump + 0.22 * g + (eb ? 0.002 * step : 0));
    case 'train/error_rate':
      return clamp(0.03 + 0.02 * Math.abs(g), 0, 1);
    case 'train/truncation_rate':
      return clamp(0.04 + 0.02 * Math.abs(g) + 0.16 * bump + (eb ? 0.0003 * step : 0), 0, 1);
    case 'time/step':
      return Math.max(5, 38 + 6 * g + 9 * bump);
    case 'perf/throughput':
      return Math.max(500, 5200 + 400 * g);
    default:
      return 0;
  }
}

const cache = new Map<string, Pt[]>();

export function getSeries(runId: string, key: string, upto: number): Pt[] {
  const k = `${runId}|${key}|${upto}`;
  let s = cache.get(k);
  if (s) return s;
  const every = METRIC_BY_KEY[key].every;
  s = [];
  for (let st = every; st <= upto; st += every) s.push([st, metricValue(runId, key, st)]);
  if (cache.size > 800) cache.clear();
  cache.set(k, s);
  return s;
}

export const REGISTRY = {
  models: [
    { name: 'revisql-qwen3-4b', version: 'v7', alias: 'best', ref: 'file:///data/ckpt/revisql/v4-pilot40/step-1300', size: '8.1 GB', producedBy: 'v4-pilot40' },
    { name: 'revisql-qwen3-4b', version: 'v6', alias: 'baseline', ref: 'file:///data/ckpt/revisql/v3/step-1300', size: '8.1 GB', producedBy: 'v3' },
    { name: 'Qwen3-4B', version: 'v0', alias: 'base', ref: 'file:///data/models/Qwen3-4B', size: '8.0 GB', producedBy: '—' },
  ],
  datasets: [
    { name: 'bird-train', version: 'v2', alias: 'latest', ref: 'file:///data/bird/train.parquet', rows: 9428, usedBy: 4 },
    { name: 'bird-platinum-validation', version: 'v1', alias: 'latest', ref: 'file:///data/bird/platinum_validation.parquet', rows: 500, usedBy: 4 },
  ],
};
