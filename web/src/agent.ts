import { CARD_SOURCE, makeCard } from './data/cards';
import { METRIC_BY_KEY, PROJECT } from './data/sample';
import { metricAddr } from './lib/address';
import { diffSnapshot, snapshotOf } from './lib/context';
import { buildCompare, buildExplain, buildRegion, buildTrend } from './lib/reports';
import { getState, markClosed, nextId, setState, updatePage } from './store';
import type { ThreadEvent } from './types';

export type Intent = 'trend' | 'explain' | 'compare' | 'region' | 'card' | 'other';

type Step =
  | { t: 'tool'; title: string; result: string; ms: number; fail?: boolean }
  | { t: 'perm'; title: string; detail: string }
  | { t: 'text'; text: string }
  | { t: 'fx'; run: () => void };

const turns = new Map<string, number>();
const waiters = new Map<string, (ok: boolean) => void>();

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const pageOf = (id: string) => getState().pages.find(p => p.id === id);

function push(pageId: string, ev: ThreadEvent) {
  updatePage(pageId, p => ({ ...p, events: [...p.events, ev] }));
}

function patch(pageId: string, evId: string, fn: (e: ThreadEvent) => ThreadEvent) {
  updatePage(pageId, p => ({ ...p, events: p.events.map(e => (e.id === evId ? fn(e) : e)) }));
}

function route(text: string, hasSel: boolean): Intent {
  if (/指标卡|生成/.test(text)) return 'card';
  if (/为什么|这段|选区|区间|这一段/.test(text)) return hasSel ? 'region' : 'region';
  if (/比较|对比|基线|哪个|compare/i.test(text)) return 'compare';
  if (/定义|是什么|含义|解释|怎么算|意思|explain/i.test(text)) return 'explain';
  if (/趋势|好坏|正常|怎么样|下降|上升|trend/i.test(text)) return 'trend';
  return 'other';
}

function buildFlow(intent: Intent, pageId: string): Step[] {
  const st = getState();
  const p = pageOf(pageId)!;
  const m = METRIC_BY_KEY[p.metricKey];
  const card = st.cards[m.key];
  const ctx = { liveStep: st.liveStep, card, agent: p.agent };
  const runs = p.runIds.join(',');

  if (intent === 'trend') {
    const r = buildTrend(p, ctx);
    return [
      { t: 'tool', title: `vis show ${metricAddr(m.key)} --runs ${runs} --full`, result: `读取 ${p.runIds.length} 个 run 的完整序列,共 ${r.points} 个点`, ms: 700 },
      { t: 'tool', title: 'python:首末窗口均值、去趋势后的标准差、回落区间', result: '计算完成', ms: 900 },
      { t: 'fx', run: () => updatePage(pageId, q => ({ ...q, trend: r.trend })) },
      { t: 'text', text: r.markdown },
    ];
  }

  if (intent === 'compare')
    return [
      { t: 'tool', title: `vis show ${metricAddr(m.key)} --runs ${runs} --summary`, result: `读取 ${p.runIds.length} 个 run 的摘要`, ms: 600 },
      { t: 'text', text: buildCompare(p, ctx) },
    ];

  if (intent === 'explain')
    return [
      { t: 'tool', title: `vis card show ${m.key}`, result: card ? `指标卡存在,基于 commit ${card.commit}` : '没有指标卡', ms: 400 },
      { t: 'text', text: buildExplain(p, card) },
    ];

  if (intent === 'region') {
    if (!p.selection) return [{ t: 'text', text: '请先在左侧的图上按住鼠标拖出一段区间。选区会出现在上下文里,然后我就能针对这一段来分析。' }];
    const sel = p.selection;
    return [
      { t: 'tool', title: `vis show ${metricAddr(m.key)} --runs ${runs} --range ${sel.from}..${sel.to}`, result: '读取选区内外的数据', ms: 600 },
      { t: 'tool', title: `vis show --runs ${runs} --range ${sel.from}..${sel.to} --keys 'train/.*|entropy/.*|optim/.*'`, result: '读取同一区间的相关指标', ms: 800 },
      { t: 'text', text: buildRegion(p, sel, ctx) },
    ];
  }

  if (intent === 'card') {
    if (card) return [{ t: 'text', text: `指标卡已经存在,基于 commit ${card.commit}。它引用的文件没有变化,不需要重新生成。` }];
    const src = CARD_SOURCE[m.key];
    const logRef = src.code[src.code.length - 1];
    const bad = src.code[0];
    return [
      { t: 'tool', title: `rg -n "${m.key}" src/`, result: `${logRef.file}:${logRef.lines[0] + 2}(log() 的调用位置)`, ms: 500 },
      ...src.code.map((c): Step => ({ t: 'tool', title: `read ${c.file} L${c.lines[0]}–${c.lines[1]}`, result: c.role, ms: 450 })),
      { t: 'perm', title: '允许 agent 写入指标卡吗?', detail: `vis card set --metric ${m.key} --from /tmp/card.json` },
      { t: 'tool', title: `vis card set --metric ${m.key}`, result: `校验失败:${bad.file}:L${bad.lines[1] + 140} 不存在(文件只有 ${bad.lines[1] + 62} 行)`, ms: 600, fail: true },
      { t: 'text', text: '有一处行号写错了,校验没有通过。我重新核对后再写入。' },
      { t: 'tool', title: `read ${bad.file} L${bad.lines[0]}–${bad.lines[1]}`, result: '已核对行号', ms: 450 },
      { t: 'tool', title: `vis card set --metric ${m.key}`, result: `校验通过:${src.code.length} 处代码引用存在,${src.chain.length} 个链路节点的位置可解析`, ms: 600 },
      { t: 'fx', run: () => setState(s => ({ ...s, cards: { ...s.cards, [m.key]: makeCard(m.key, p.agent, Date.now()) } })) },
      { t: 'text', text: `指标卡已写入,左侧 1 到 4 段已更新。\n\n**一句话**:${src.summary}\n\n它基于 commit ${PROJECT.head}。其他 commit 的 run 能否沿用这张卡,见第 2 段下方的版本对比。` },
    ];
  }

  return [
    {
      t: 'text',
      text: '这是演示用的脚本化回复,没有接真实的 agent,所以我只能响应几类问题:\n\n- 判断趋势\n- 解释这个指标\n- 比较这些 run\n- 在图上刷选一段后问“这段为什么下降”\n- 生成指标卡\n\n接上真实 agent 后,这里会按你的原话回答。',
    },
  ];
}

async function streamText(pageId: string, text: string, alive: () => boolean) {
  const id = nextId('ev');
  push(pageId, { id, ts: Date.now(), type: 'agent', text: '', streaming: true });
  for (let i = 0; i < text.length; i += 6) {
    await sleep(14);
    if (!alive()) return;
    const part = text.slice(0, i + 6);
    patch(pageId, id, e => ({ ...e, text: part }) as ThreadEvent);
  }
  patch(pageId, id, e => ({ ...e, text, streaming: false }) as ThreadEvent);
}

async function exec(pageId: string, s: Step, alive: () => boolean): Promise<boolean> {
  if (s.t === 'tool') {
    const id = nextId('ev');
    push(pageId, { id, ts: Date.now(), type: 'tool', title: s.title, status: 'running' });
    await sleep(s.ms);
    if (!alive()) return false;
    patch(pageId, id, e => ({ ...e, status: s.fail ? 'error' : 'done', result: s.result }) as ThreadEvent);
    return true;
  }
  if (s.t === 'perm') {
    const id = nextId('ev');
    push(pageId, { id, ts: Date.now(), type: 'permission', title: s.title, detail: s.detail, status: 'pending' });
    const ok = await new Promise<boolean>(r => waiters.set(id, r));
    waiters.delete(id);
    if (!alive()) return false;
    patch(pageId, id, e => ({ ...e, status: ok ? 'allowed' : 'denied' }) as ThreadEvent);
    if (!ok) {
      await streamText(pageId, '已拒绝写入,指标卡没有改动。', alive);
      return false;
    }
    return true;
  }
  if (s.t === 'text') {
    await streamText(pageId, s.text, alive);
    return alive();
  }
  s.run();
  return true;
}

export function resolvePermission(evId: string, ok: boolean) {
  waiters.get(evId)?.(ok);
}

export async function runTurn(pageId: string, text: string, intent?: Intent) {
  const p0 = pageOf(pageId);
  if (!p0 || p0.running) return;
  const st = getState();
  if (p0.session !== 'live') {
    const prior = p0.events.filter(e => e.type === 'user' || e.type === 'agent').length;
    push(pageId, {
      id: nextId('ev'),
      ts: Date.now(),
      type: 'notice',
      text: prior ? `已开启新的 ${p0.agent} 会话,带入此前 ${prior} 条消息的摘要。` : `已启动 ${p0.agent} 会话 · 工作目录 ${PROJECT.repo}`,
    });
  }
  const snap = snapshotOf(p0, st);
  const prevUser = [...p0.events].reverse().find(e => e.type === 'user');
  const changes = prevUser && prevUser.type === 'user' ? diffSnapshot(prevUser.context, snap) : [];
  push(pageId, { id: nextId('ev'), ts: Date.now(), type: 'user', text, context: snap, changes });
  const my = (turns.get(pageId) ?? 0) + 1;
  turns.set(pageId, my);
  updatePage(pageId, p => ({ ...p, running: true, session: 'live', draft: '' }));
  const alive = () => turns.get(pageId) === my;
  try {
    const steps = buildFlow(intent ?? route(text, !!p0.selection), pageId);
    await sleep(350);
    for (const s of steps) {
      if (!alive()) return;
      if (!(await exec(pageId, s, alive))) break;
    }
  } finally {
    if (alive()) updatePage(pageId, p => ({ ...p, running: false }));
  }
}

export function cancelTurn(pageId: string, note = '已停止这一回合。') {
  const p = pageOf(pageId);
  if (!p || !p.running) return;
  turns.set(pageId, (turns.get(pageId) ?? 0) + 1);
  for (const e of p.events) if (e.type === 'permission' && e.status === 'pending') waiters.get(e.id)?.(false);
  updatePage(pageId, q => ({
    ...q,
    running: false,
    events: [
      ...q.events.map((e): ThreadEvent => {
        if (e.type === 'agent' && e.streaming) return { ...e, streaming: false };
        if (e.type === 'tool' && e.status === 'running') return { ...e, status: 'cancelled' };
        if (e.type === 'permission' && e.status === 'pending') return { ...e, status: 'denied' };
        return e;
      }),
      { id: nextId('ev'), ts: Date.now(), type: 'notice', text: note },
    ],
  }));
}

export function closePage(pageId: string) {
  cancelTurn(pageId, '关闭页面时,进行中的回合已取消。');
  markClosed(pageId);
}

export function switchAgent(pageId: string, agent: string) {
  const p = pageOf(pageId);
  if (!p || p.agent === agent) return;
  cancelTurn(pageId, '切换 agent 时,进行中的回合已取消。');
  updatePage(pageId, q => ({
    ...q,
    agent,
    session: q.session === 'none' ? 'none' : 'ended',
    events: q.events.some(e => e.type === 'user')
      ? [...q.events, { id: nextId('ev'), ts: Date.now(), type: 'notice', text: `已切换到 ${agent}。下一条消息会开启新会话,并带入此前对话的摘要。` }]
      : q.events,
  }));
}
