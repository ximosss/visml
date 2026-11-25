import { GROUPS, METRICS, METRIC_BY_KEY, PROJECT, REPO_FILES, RUNS, RUN_BY_ID, getSeries, runStatus, runStep } from '../data/sample';
import type { ChipRef, ContextSnapshot, Page, State } from '../types';
import { groupAddr, metricAddr, noteAddr, pageAddr, runAddr, runMetricAddr } from './address';
import { cardsForRuns, listCards, noteTitle } from './notes';
import { STATUS_WORD, fmtMetric } from './reports';
import { analyze } from './stats';

export interface Chip extends ChipRef {
  removable: boolean;
  auto: boolean;
}

function relatedNotes(page: Page, st: State): string[] {
  return Object.keys(st.notes).filter(p => !p.startsWith('cards/') && st.notes[p].includes(page.metricKey));
}

function ideaCards(page: Page, st: State) {
  return cardsForRuns(st.notes, page.runIds)
    .filter(c => c.status !== 'idea')
    .slice(0, 3);
}

export function pageChips(page: Page, st: State): Chip[] {
  const m = METRIC_BY_KEY[page.metricKey];
  const auto: Chip[] = [
    { id: 'metric', kind: 'metric', label: `指标 ${m.title}`, address: metricAddr(m.key), removable: false, auto: true },
    ...page.runIds.map(id => ({ id: `run:${id}`, kind: 'run', label: `run ${id}`, address: runAddr(id), removable: false, auto: true })),
    { id: 'view', kind: 'view', label: `视图 平滑 ${page.smooth}`, removable: false, auto: true },
  ];
  if (page.selection)
    auto.push({ id: 'selection', kind: 'selection', label: `选区 ${page.selection.from}..${page.selection.to}`, address: runMetricAddr(page.runIds[0], m.key, page.selection), removable: true, auto: true });
  auto.push(
    { id: 'code', kind: 'code', label: `代码 ${PROJECT.repo}`, removable: true, auto: true },
    { id: 'card', kind: 'card', label: st.cards[m.key] ? '指标卡' : '指标卡(未生成)', address: metricAddr(m.key), removable: true, auto: true },
    { id: 'brief', kind: 'brief', label: '项目简介', removable: true, auto: true },
  );
  for (const c of ideaCards(page, st)) auto.push({ id: `idea:${c.path}`, kind: 'idea', label: `想法 ${c.title}`, address: noteAddr(c.path), removable: true, auto: true });
  const rel = relatedNotes(page, st);
  if (rel.length) auto.push({ id: 'notes', kind: 'notes', label: `相关笔记 ×${rel.length}(仅标题)`, removable: true, auto: true });
  const extra: Chip[] = page.extraChips.map(c => ({ ...c, removable: true, auto: false }));
  return [...auto.filter(c => !page.removedAuto.includes(c.id)), ...extra];
}

export function snapshotOf(page: Page, st: State): ContextSnapshot {
  return { labels: pageChips(page, st).map(c => c.label) };
}

export function diffSnapshot(prev: ContextSnapshot, cur: ContextSnapshot): string[] {
  const out: string[] = [];
  for (const l of cur.labels) if (!prev.labels.includes(l)) out.push(`+ ${l}`);
  for (const l of prev.labels) if (!cur.labels.includes(l)) out.push(`− ${l}`);
  return out;
}

export interface Block {
  type: 'text' | 'resource_link';
  title: string;
  body: string;
  address?: string;
}

const LIMIT = 1200;

export function assemble(page: Page, st: State): Block[] {
  const m = METRIC_BY_KEY[page.metricKey];
  const card = st.cards[m.key];
  const blocks: Block[] = [];
  for (const c of pageChips(page, st)) {
    switch (c.kind) {
      case 'metric':
        blocks.push({ type: 'resource_link', title: c.label, address: c.address, body: `${m.key} · ${m.goal === 'max' ? '越大越好' : m.goal === 'min' ? '越小越好' : '没有好坏方向'} · 每 ${m.every} 步记录一次` });
        break;
      case 'run': {
        const id = c.id.slice(4);
        const run = RUN_BY_ID[id];
        if (!run) {
          blocks.push({ type: 'resource_link', title: c.label, address: c.address, body: '只给地址,agent 需要时用 vis show 读取。' });
          break;
        }
        const step = runStep(run, st.liveStep);
        const s = getSeries(id, m.key, step);
        const a = analyze(s);
        const stride = Math.max(1, Math.ceil(s.length / 200));
        const sample = s.filter((_, i) => i % stride === 0);
        blocks.push({
          type: 'text',
          title: c.label,
          address: runMetricAddr(id, m.key),
          body: [
            `${run.name} · ${STATUS_WORD[runStatus(run, st.liveStep)]} · step ${step} · commit ${run.commit}${run.dirty ? '(有未提交改动,diff 已保存)' : ''}`,
            a ? `${s.length} 个点 · 首段均值 ${fmtMetric(m, a.first)} · 末段均值 ${fmtMetric(m, a.last)} · 最小 ${fmtMetric(m, a.min[1])} @${a.min[0]} · 最大 ${fmtMetric(m, a.max[1])} @${a.max[0]}` : `${s.length} 个点`,
            `降采样序列 ${sample.length} 点:${sample.slice(0, 6).map(p => `[${p[0]}, ${fmtMetric(m, p[1])}]`).join(' ')} …(预览里省略其余)`,
            `完整数据:vis show ${runMetricAddr(id, m.key)} --full`,
          ].join('\n'),
        });
        break;
      }
      case 'view':
        blocks.push({ type: 'text', title: '当前视图', body: `平滑系数 ${page.smooth};x 轴为训练步;图上显示 ${page.runIds.length} 个 run。` });
        break;
      case 'selection':
        blocks.push({ type: 'resource_link', title: c.label, address: c.address, body: `用户在图上刷选了 step ${page.selection!.from}–${page.selection!.to}。` });
        break;
      case 'code': {
        const commits = [...new Set(page.runIds.map(id => RUN_BY_ID[id].commit))];
        const loc = card ? card.code[card.code.length - 1] : null;
        blocks.push({
          type: 'text',
          title: '实验代码',
          body: [
            `会话的工作目录:${PROJECT.repo}(当前 HEAD ${PROJECT.head})`,
            `这些 run 记录的 commit:${commits.join('、')}${commits.some(c2 => c2 !== PROJECT.head) ? '。其中有的与当前 HEAD 不同,读代码时注意版本。' : ''}`,
            `log() 的调用位置:${loc ? `${loc.file}:L${loc.lines[0]}` : `未知,先用 rg "${m.key}" 查找`}`,
            '代码内容不放进提示词,由 agent 在工作目录里自己读。',
          ].join('\n'),
        });
        break;
      }
      case 'card':
        blocks.push({
          type: 'text',
          title: '指标卡',
          address: c.address,
          body: card ? `基于 commit ${card.commit},由 ${card.author} 生成。\n一句话:${card.summary}\n四段正文共约 ${(card.definition + card.reading + card.chain.map(n => n.desc).join('')).length} 字,随提示词发送。` : '尚未生成。',
        });
        break;
      case 'brief':
        blocks.push({ type: 'text', title: '项目简介', body: PROJECT.brief });
        break;
      case 'idea': {
        const path = (c.address ?? '').replace('vis://workspace/note/', '');
        const ic = listCards(st.notes).find(x => x.path === path);
        blocks.push({ type: 'resource_link', title: c.label, address: c.address, body: ic ? `状态:${ic.status}${ic.verdict ? ` · 结论:${ic.verdict}` : ''}\n假设:${ic.hypothesis}\n关联的 run 组:${ic.groups.join('、') || '无'}` : '' });
        break;
      }
      case 'notes':
        blocks.push({ type: 'text', title: '提到这个指标的笔记', body: relatedNotes(page, st).map(p => `${noteTitle(p, st.notes[p])} · ${noteAddr(p)}`).join('\n') + '\n只给标题和地址,正文不发送。' });
        break;
      case 'thread':
        blocks.push({ type: 'resource_link', title: c.label, address: c.address, body: '只带这段对话的摘要,不带全文。' });
        break;
      case 'note':
        blocks.push({ type: 'resource_link', title: c.label, address: c.address, body: 'agent 声明了内嵌资源能力时,正文随提示词发送;否则只给地址。' });
        break;
      default:
        blocks.push({ type: 'resource_link', title: c.label, address: c.address, body: '只给地址,agent 需要时用 vis show 读取。' });
    }
  }
  return blocks.map(b => (b.body.length > LIMIT ? { ...b, body: b.body.slice(0, LIMIT) + '\n…(超过上限,已截断,只保留地址)' } : b));
}

export interface Candidate {
  kind: string;
  label: string;
  hint?: string;
  address?: string;
}

export function mentionCandidates(page: Page, st: State): Candidate[] {
  const m = METRIC_BY_KEY[page.metricKey];
  const first = RUN_BY_ID[page.runIds[0]];
  const all: Candidate[] = [
    ...RUNS.filter(r => !page.runIds.includes(r.id)).map(r => ({ kind: 'run', label: `run ${r.id}`, hint: r.name, address: runAddr(r.id) })),
    ...GROUPS.map(g => ({ kind: 'group', label: `run 组 ${g.name}`, hint: g.runs.join(' · '), address: groupAddr(g.id) })),
    ...METRICS.filter(x => x.key !== m.key).map(x => ({ kind: 'metric', label: `指标 ${x.title}`, hint: x.key, address: metricAddr(x.key) })),
    page.selection
      ? { kind: 'episode', label: `episode step ${page.selection.from}..${page.selection.to}`, hint: '选区内的样本', address: `vis://${PROJECT.id}/run/${first.id}/episodes@${page.selection.from}..${page.selection.to}` }
      : { kind: 'episode', label: 'episode 最近一步', hint: '最近一步的样本', address: `vis://${PROJECT.id}/run/${first.id}/episodes@final` },
    ...Object.keys(st.notes)
      .filter(p => !p.startsWith('cards/'))
      .map(p => ({ kind: 'note', label: `笔记 ${noteTitle(p, st.notes[p])}`, hint: p, address: noteAddr(p) })),
    ...listCards(st.notes).map(c => ({ kind: 'idea', label: `想法 ${c.title}`, hint: c.hypothesis, address: noteAddr(c.path) })),
    ...st.pages
      .filter(p => p.id !== page.id && p.events.some(e => e.type === 'agent'))
      .map(p => ({ kind: 'thread', label: `对话 ${METRIC_BY_KEY[p.metricKey].title}`, hint: `${p.events.filter(e => e.type === 'user' || e.type === 'agent').length} 条消息 · 只带摘要`, address: pageAddr(p.id) })),
    ...REPO_FILES.map(f => ({ kind: 'file', label: `文件 ${f.replace(/^.*\//, '')}`, hint: f, address: `file://${PROJECT.repo}/${f}` })),
    ...Object.entries(first.config).map(([k, v]) => ({ kind: 'config', label: `配置 ${k}`, hint: `${first.id}: ${v}`, address: `${runAddr(first.id)}/config/${k}` })),
  ];
  const have = new Set(pageChips(page, st).map(c => c.label));
  return all.filter(c => !have.has(c.label));
}

export const KIND_WORD: Record<string, string> = {
  run: 'Run',
  group: 'Run 组',
  metric: '指标',
  episode: 'Episode',
  note: '笔记',
  idea: '想法卡片',
  thread: '以往对话',
  file: '代码文件',
  config: '配置项',
};
