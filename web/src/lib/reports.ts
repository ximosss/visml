import type { MetricCard } from '../data/cards';
import { CHANGED_SINCE, METRICS, METRIC_BY_KEY, PROJECT, RUN_BY_ID, getSeries, runStatus, runStep, type MetricDef, type Pt, type Run } from '../data/sample';
import type { Page, Selection, Trend, TrendRange } from '../types';
import { analyze, ema, findDip, inRange, mean, type Analysis } from './stats';

export interface ReportCtx {
  liveStep: number;
  card?: MetricCard;
  agent: string;
}

export function fmtMetric(m: MetricDef, v: number): string {
  if (!Number.isFinite(v)) return '—';
  return m.digits === 0 ? Math.round(v).toLocaleString('en-US') : v.toFixed(m.digits);
}

const signed = (m: MetricDef, v: number) => (v >= 0 ? '+' : '−') + fmtMetric(m, Math.abs(v));

interface Row {
  run: Run;
  step: number;
  s: Pt[];
  a: Analysis | null;
}

function rowsOf(page: Page, ctx: ReportCtx): Row[] {
  return page.runIds.map(id => {
    const run = RUN_BY_ID[id];
    const step = runStep(run, ctx.liveStep);
    const s = getSeries(id, page.metricKey, step);
    return { run, step, s, a: analyze(s) };
  });
}

function compareLast(rows: Row[], m: MetricDef): string[] {
  const ok = rows.filter(r => r.a);
  if (ok.length < 2 || m.goal === 'none') return [];
  const sorted = [...ok].sort((x, y) => (m.goal === 'max' ? y.a!.last - x.a!.last : x.a!.last - y.a!.last));
  const best = sorted[0];
  const word = m.goal === 'max' ? '高' : '低';
  return sorted.slice(1).map(o => {
    const diff = Math.abs(best.a!.last - o.a!.last);
    const se = Math.sqrt(best.a!.noise ** 2 / best.a!.nw + o.a!.noise ** 2 / o.a!.nw) || 1e-9;
    const sig = diff > 3 * se;
    return `末段均值 ${best.run.id} 比 ${o.run.id} ${word} ${fmtMetric(m, diff)},${sig ? '超过统计误差' : '在统计误差之内,不能说谁更好'}。`;
  });
}

function codeCaveats(rows: Row[], card?: MetricCard): string[] {
  if (!card) return [];
  const out: string[] = [];
  for (const r of rows) {
    if (r.run.commit === card.commit) continue;
    const changed = (CHANGED_SINCE[r.run.commit] ?? []).filter(f => card.citedFiles.includes(f));
    if (changed.length)
      out.push(
        `${r.run.id} 的代码版本不同(${r.run.commit}),其中 ${changed.map(f => f.replace(/^.*\//, '')).join('、')} 有改动,而这个指标的定义引用了它。它和其他 run 的数值口径可能不一致。`,
      );
  }
  return out;
}

export function buildTrend(page: Page, ctx: ReportCtx): { trend: Trend; markdown: string; points: number } {
  const m = METRIC_BY_KEY[page.metricKey];
  const rows = rowsOf(page, ctx);
  const evidence: string[] = [];
  const uncertain: string[] = [];
  const next: string[] = [];
  const ranges: TrendRange[] = [];
  const words: string[] = [];
  let good = 0;
  let bad = 0;
  let maxNoise = 0;

  for (const r of rows) {
    if (!r.a) {
      evidence.push(`**${r.run.id}** 只有 ${r.s.length} 个点,不足以判断。`);
      continue;
    }
    const a = r.a;
    maxNoise = Math.max(maxNoise, a.noise);
    const dir = Math.abs(a.z) < 3 ? '无明显趋势' : a.delta > 0 ? '上升' : '下降';
    words.push(`${r.run.id} ${dir}`);
    if (dir !== '无明显趋势' && m.goal !== 'none') {
      if ((m.goal === 'max') === a.delta > 0) good++;
      else bad++;
    }
    evidence.push(
      `**${r.run.id}**:前 ${a.nw} 个点均值 ${fmtMetric(m, a.first)},后 ${a.nw} 个点均值 ${fmtMetric(m, a.last)}(${signed(m, a.delta)}),变化约为统计误差的 ${Math.abs(a.z).toFixed(1)} 倍,判为${dir}。`,
    );
    const dip = m.goal === 'max' ? findDip(r.s, a.noise) : null;
    if (dip) {
      ranges.push({ runId: r.run.id, from: dip.from, to: dip.to, label: `${r.run.id} 回落` });
      evidence.push(`**${r.run.id}** 在 step ${dip.from}–${dip.to} 有一段回落,平滑后比此前的高点低 ${fmtMetric(m, dip.depth)},之后恢复。`);
      next.push(`在图上刷选 step ${dip.from}–${dip.to},再问“这段为什么下降”。`);
    }
  }

  const cmp = compareLast(rows, m);
  evidence.push(...cmp);

  const parts: string[] = [words.join(';') + '。'];
  if (m.goal !== 'none' && good + bad > 0) {
    const goalWord = m.goal === 'max' ? '越大越好' : '越小越好';
    parts.push(bad === 0 ? `按“${goalWord}”看,有趋势的 run 都在向好。` : good === 0 ? `按“${goalWord}”看,有趋势的 run 都在变差。` : `按“${goalWord}”看,${good} 个向好,${bad} 个变差。`);
  }
  if (m.key === PROJECT.primaryMetric) {
    const hit = rows.filter(r => r.a && r.a.last >= PROJECT.target).map(r => r.run.id);
    parts.push(hit.length ? `${hit.join('、')} 的末段均值已达到目标 ${PROJECT.target}。` : `还没有 run 的末段均值达到目标 ${PROJECT.target}。`);
  }

  if (maxNoise > 0) uncertain.push(`单步原始值去掉趋势后的标准差约 ${fmtMetric(m, maxNoise)},读趋势以平滑线为准。`);
  for (const r of rows) {
    const status = runStatus(r.run, ctx.liveStep);
    if (status === 'running') uncertain.push(`${r.run.id} 还在运行(当前 step ${r.step}),结论可能变化。`);
    if (status === 'failed') uncertain.push(`${r.run.id} 在 step ${r.step} 失败,只有这之前的数据。`);
  }
  if (rows.length > 1) uncertain.push('每个配置只有 1 个 seed,run 之间的差距没有重复实验支持。');
  const caveats = codeCaveats(rows, ctx.card);
  uncertain.push(...caveats);
  if (!ctx.card) uncertain.push('这个指标还没有指标卡,我是只按数值判断的,没有核对它的定义。');

  if (caveats.length) next.push('看左侧第 2 段“定义代码”下方的版本对比,确认口径是否一致。');
  if (m.key.startsWith('train/reward')) next.push('对照验证集 avg@1,确认训练奖励的变化在验证集上也成立。');
  if (!next.length) next.push('目前没有需要特别查看的地方。');

  const conclusion = parts.join('');
  const fingerprint: Record<string, number> = {};
  for (const r of rows) fingerprint[r.run.id] = r.step;
  const trend: Trend = { conclusion, evidence, uncertain, next, ranges, fingerprint, author: ctx.agent, createdAt: Date.now() };
  const list = (xs: string[]) => xs.map(x => `- ${x}`).join('\n');
  const markdown = `**结论** ${conclusion}\n\n**依据**\n${list(evidence)}\n\n**不确定**\n${list(uncertain)}\n\n**建议查看**\n${list(next)}\n\n左侧第 5 段已更新${ranges.length ? ',依据里提到的区间已标在图上' : ''}。`;
  return { trend, markdown, points: rows.reduce((n, r) => n + r.s.length, 0) };
}

export function buildCompare(page: Page, ctx: ReportCtx): string {
  const m = METRIC_BY_KEY[page.metricKey];
  const rows = rowsOf(page, ctx);
  if (rows.length < 2) return '这一页只有 1 个 run,没有可比较的对象。可以用 @ 引用另一个 run,或回到 Runs 里多选几个 run 后重新展开。';
  const head = '| run | 状态 | 当前 step | 末段均值 | 平滑后最好值 | commit |\n|---|---|---|---|---|---|';
  const body = rows
    .map(r => {
      const best = !r.a || m.goal === 'none' ? '—' : bestSmoothed(r.s, m);
      return `| ${r.run.id} | ${STATUS_WORD[runStatus(r.run, ctx.liveStep)]} | ${r.step} | ${r.a ? fmtMetric(m, r.a.last) : '—'} | ${best} | ${r.run.commit} |`;
    })
    .join('\n');
  const cmp = compareLast(rows, m);
  const caveats = codeCaveats(rows, ctx.card);
  const lines = [...cmp, ...caveats];
  if (m.goal === 'none') lines.push('这个指标没有“越大越好”或“越小越好”,所以只列数值,不排名。');
  if (rows.some(r => r.step !== rows[0].step)) lines.push('各 run 的当前 step 不同。末段均值取的是各自最后一段,不是同一步上的比较。');
  return `${head}\n${body}\n\n${lines.map(l => `- ${l}`).join('\n')}`;
}

function bestSmoothed(s: Pt[], m: MetricDef): string {
  const sm = ema(s.map(p => p[1]), 0.9);
  const start = Math.min(20, Math.floor(sm.length / 4));
  let bi = start;
  for (let i = start; i < sm.length; i++) if (m.goal === 'max' ? sm[i] > sm[bi] : sm[i] < sm[bi]) bi = i;
  return `${fmtMetric(m, sm[bi])} @${s[bi][0]}`;
}

export const STATUS_WORD: Record<string, string> = { finished: '完成', running: '运行中', failed: '失败' };

const RELATED = [
  'train/truncation_rate',
  'train/num_total_tokens/effective/mean',
  'train/num_turns/effective/mean',
  'train/error_rate',
  'train/reward/effective/mean',
  'entropy/all/mean',
  'optim/grad_norm',
];

export function buildRegion(page: Page, sel: Selection, ctx: ReportCtx): string {
  const m = METRIC_BY_KEY[page.metricKey];
  const rows = rowsOf(page, ctx);
  const width = sel.to - sel.from;
  const lines: string[] = [];
  let focus: { r: Row; delta: number; z: number } | null = null;
  for (const r of rows) {
    const inside = inRange(r.s, sel.from, sel.to);
    const before = inRange(r.s, Math.max(0, sel.from - width - 1), sel.from - 1);
    if (inside.length < 2 || before.length < 2 || !r.a) {
      lines.push(`**${r.run.id}**:选区内或选区前的数据点不够,无法比较。`);
      continue;
    }
    const d = mean(inside) - mean(before);
    const z = d / (r.a.noise * Math.sqrt(1 / inside.length + 1 / before.length) || 1e-9);
    lines.push(`**${r.run.id}**:选区内均值 ${fmtMetric(m, mean(inside))},此前同样长度的一段均值 ${fmtMetric(m, mean(before))}(${signed(m, d)},约为统计误差的 ${Math.abs(z).toFixed(1)} 倍)。`);
    if (!focus || Math.abs(z) > Math.abs(focus.z)) focus = { r, delta: d, z };
  }
  if (!focus) return `**选区 step ${sel.from}–${sel.to}**\n\n${lines.map(l => `- ${l}`).join('\n')}`;

  const related: string[] = [];
  for (const key of RELATED) {
    if (key === m.key) continue;
    const rm = METRIC_BY_KEY[key];
    const s = getSeries(focus.r.run.id, key, focus.r.step);
    const inside = mean(inRange(s, sel.from, sel.to));
    const before = mean(inRange(s, Math.max(0, sel.from - width - 1), sel.from - 1));
    if (!Number.isFinite(inside) || !Number.isFinite(before) || before === 0) continue;
    const rel = (inside - before) / Math.abs(before);
    if (Math.abs(rel) > 0.2) related.push(`${rm.title}:${fmtMetric(rm, before)} → ${fmtMetric(rm, inside)}(${rel > 0 ? '+' : '−'}${Math.abs(rel * 100).toFixed(0)}%)`);
  }

  const significant = Math.abs(focus.z) >= 3;
  let verdict: string;
  if (!significant) verdict = '选区内外的差别在统计误差之内,这一段的起伏很可能只是噪声。';
  else if (related.length) verdict = `${focus.r.run.id} 在这一段的变化超过了噪声,并且有 ${related.length} 个相关指标在同一区间明显变化,时间上吻合。这只说明相关,是否是原因要看样本。`;
  else verdict = `${focus.r.run.id} 在这一段的变化超过了噪声,但没有找到同一区间明显变化的相关指标。`;

  const out = [`**选区 step ${sel.from}–${sel.to}**`, lines.map(l => `- ${l}`).join('\n')];
  if (related.length) out.push(`**同一区间里变化明显的其他指标**(${focus.r.run.id})`, related.map(l => `- ${l}`).join('\n'));
  out.push(`**判断** ${verdict}`);
  if (significant) out.push('**建议查看** 这一段的 episode 样本,尤其是被截断的那些。第一版不含 episode 查看器,所以这里只能给出步数范围。');
  return out.join('\n\n');
}

export function buildExplain(page: Page, card?: MetricCard): string {
  const m = METRIC_BY_KEY[page.metricKey];
  if (!card) return `**${m.title}** 还没有指标卡,我现在只知道它的名字 \`${m.key}\`。\n\n我可以从 \`log()\` 的调用位置出发,顺着代码找出它的计算过程并写成指标卡。点下方的“生成指标卡”,或直接说“生成指标卡”。`;
  const where = card.code.map(c => `\`${c.file}:L${c.lines[0]}\`(${c.role})`).join('、');
  return `**${m.title}**:${card.summary}\n\n${card.definition}\n\n相关代码在 ${where}。完整的计算链路见左侧第 3 段,怎么读这张图见第 4 段。`;
}

export const metricTitles = () => METRICS.map(m => m.title);
