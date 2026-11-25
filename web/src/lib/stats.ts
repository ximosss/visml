import type { Pt } from '../data/sample';

export function ema(vals: number[], w: number): number[] {
  if (w <= 0) return vals.slice();
  const out: number[] = [];
  let last = 0;
  for (let i = 0; i < vals.length; i++) {
    last = last * w + (1 - w) * vals[i];
    out.push(last / (1 - Math.pow(w, i + 1)));
  }
  return out;
}

export const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);

export function std(a: number[]): number {
  const m = mean(a);
  return Math.sqrt(mean(a.map(v => (v - m) ** 2)));
}

export function inRange(s: Pt[], from: number, to: number): number[] {
  return s.filter(p => p[0] >= from && p[0] <= to).map(p => p[1]);
}

export interface Analysis {
  n: number;
  nw: number;
  first: number;
  last: number;
  delta: number;
  noise: number;
  z: number;
  min: Pt;
  max: Pt;
}

export function analyze(s: Pt[]): Analysis | null {
  if (s.length < 10) return null;
  const v = s.map(p => p[1]);
  const nw = Math.max(5, Math.floor(s.length * 0.1));
  const first = mean(v.slice(0, nw));
  const last = mean(v.slice(-nw));
  const sm = ema(v, 0.9);
  const noise = std(v.map((x, i) => x - sm[i]));
  const se = noise * Math.sqrt(2 / nw) || 1e-9;
  let min = s[0];
  let max = s[0];
  for (const p of s) {
    if (p[1] < min[1]) min = p;
    if (p[1] > max[1]) max = p;
  }
  return { n: s.length, nw, first, last, delta: last - first, noise, z: (last - first) / se, min, max };
}

export interface Dip {
  from: number;
  to: number;
  depth: number;
}

export function findDip(s: Pt[], noise: number): Dip | null {
  if (s.length < 200) return null;
  const sm = ema(s.map(p => p[1]), 0.97);
  const start = Math.floor(s.length * 0.1);
  let peak = sm[start];
  let peakI = start;
  let best = 0;
  let bi = -1;
  let bp = start;
  for (let i = start; i < sm.length; i++) {
    if (sm[i] > peak) {
      peak = sm[i];
      peakI = i;
    }
    const dd = peak - sm[i];
    if (dd > best) {
      best = dd;
      bi = i;
      bp = peakI;
    }
  }
  if (bi < 0 || best < noise * 0.95) return null;
  const thr = sm[bp] - best * 0.35;
  let a = bi;
  while (a > bp && sm[a] < thr) a--;
  let b = bi;
  while (b < sm.length - 1 && sm[b] < thr) b++;
  if (b >= sm.length - 1) return null;
  return { from: s[a][0], to: s[b][0], depth: best };
}
