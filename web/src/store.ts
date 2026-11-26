import { useSyncExternalStore } from 'react';
import { PREGENERATED, makeCard, type MetricCard } from './data/cards';
import { NOTES } from './data/notes';
import { GROUPS, METRIC_BY_KEY, PROJECT, RUN_BY_ID } from './data/sample';
import { parseAddress } from './lib/address';
import { snapshotOf } from './lib/context';
import { buildCompare, buildTrend } from './lib/reports';
import type { Page, Selection, State, Tab, ThreadEvent } from './types';

let uid = 0;
export const nextId = (p: string) => `${p}-${Date.now().toString(36)}${(uid++).toString(36)}`;

function newPage(metricKey: string, runIds: string[], selection: Selection | null, id = nextId('pg')): Page {
  return {
    id,
    metricKey,
    runIds,
    smooth: 0.9,
    selection,
    extraChips: [],
    removedAuto: [],
    events: [],
    draft: '',
    agent: 'Claude Code',
    running: false,
    session: 'none',
    status: 'open',
    openedAt: Date.now(),
  };
}

function seed(): State {
  const now = Date.now();
  const cards: Record<string, MetricCard> = {};
  for (const k of PREGENERATED) cards[k] = makeCard(k, 'Claude Code', now - 3 * 86400e3);
  const base: State = {
    route: { view: 'front' },
    visibleRuns: ['v4-pilot40', 'v3', 'lr2e-5-s1'],
    runsSmooth: 0.9,
    liveStep: 800,
    pages: [],
    cards,
    notes: { ...NOTES },
    idea: { sub: 'plan', path: 'STATUS.md' },
    pendingOpen: null,
    toast: null,
  };

  const p1 = newPage('train/reward/effective/mean', ['v4-pilot40', 'v3'], null, 'pg-reward');
  p1.openedAt = now - 50 * 60e3;
  const t = buildTrend(p1, { liveStep: base.liveStep, card: cards[p1.metricKey], agent: p1.agent });
  p1.trend = { ...t.trend, createdAt: now - 47 * 60e3 };
  p1.session = 'live';
  const e1: ThreadEvent[] = [
    { id: 'seed-1', ts: now - 48 * 60e3, type: 'notice', text: `已启动 Claude Code 会话 · 工作目录 ${PROJECT.repo}` },
    { id: 'seed-2', ts: now - 48 * 60e3, type: 'user', text: '判断一下这两个 run 的趋势', context: snapshotOf(p1, base), changes: [] },
    { id: 'seed-3', ts: now - 48 * 60e3, type: 'tool', title: `vis show vis://${PROJECT.id}/metric/${p1.metricKey} --runs v4-pilot40,v3 --full`, result: `读取 2 个 run 的完整序列,共 ${t.points} 个点`, status: 'done' },
    { id: 'seed-4', ts: now - 47 * 60e3, type: 'tool', title: 'python:首末窗口均值、去趋势后的标准差、回落区间', result: '计算完成', status: 'done' },
    { id: 'seed-5', ts: now - 47 * 60e3, type: 'agent', text: t.markdown, streaming: false },
  ];
  p1.events = e1;

  const p2 = newPage('eval/bird-validation/avg@1', ['v4-pilot40', 'v3', 'lr2e-5-s1'], null, 'pg-val');
  p2.openedAt = now - 26 * 3600e3;
  p2.closedAt = now - 25 * 3600e3;
  p2.status = 'closed';
  p2.session = 'ended';
  p2.agent = 'Codex';
  p2.events = [
    { id: 'seed-6', ts: now - 26 * 3600e3, type: 'notice', text: `已启动 Codex 会话 · 工作目录 ${PROJECT.repo}` },
    { id: 'seed-7', ts: now - 26 * 3600e3, type: 'user', text: '和基线比较', context: snapshotOf(p2, base), changes: [] },
    { id: 'seed-8', ts: now - 26 * 3600e3, type: 'agent', text: buildCompare(p2, { liveStep: 560, card: cards[p2.metricKey], agent: 'Codex' }), streaming: false },
  ];

  return { ...base, pages: [p1, p2] };
}

let state: State = seed();
const listeners = new Set<() => void>();

export const getState = () => state;

export function setState(fn: (s: State) => State) {
  const next = fn(state);
  if (next === state) return;
  state = next;
  listeners.forEach(l => l());
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export function useStore<T>(sel: (s: State) => T): T {
  return useSyncExternalStore(subscribe, () => sel(state));
}

export function updatePage(id: string, fn: (p: Page) => Page) {
  setState(s => ({ ...s, pages: s.pages.map(p => (p.id === id ? fn(p) : p)) }));
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function toast(msg: string) {
  setState(s => ({ ...s, toast: msg }));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => setState(s => ({ ...s, toast: null })), 3200);
}

export function navigate(tab: Tab) {
  setState(s => ({ ...s, route: { view: 'project', tab } }));
}

export function goFront() {
  setState(s => ({ ...s, route: { view: 'front' } }));
}

export function toggleRun(id: string) {
  setState(s => ({ ...s, visibleRuns: s.visibleRuns.includes(id) ? s.visibleRuns.filter(x => x !== id) : [...s.visibleRuns, id] }));
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every(x => b.includes(x));

function createPage(metricKey: string, runIds: string[], selection: Selection | null) {
  const page = newPage(metricKey, runIds, selection);
  setState(s => ({ ...s, pages: [...s.pages, page], pendingOpen: null, route: { view: 'project', tab: `page:${page.id}` } }));
}

export function openMetricPage(metricKey: string, runIds: string[], selection: Selection | null = null) {
  if (!METRIC_BY_KEY[metricKey]) return toast(`没有这个指标:${metricKey}`);
  const ids = runIds.filter(id => RUN_BY_ID[id]);
  if (!ids.length) return toast('先在左侧选中至少一个 run');
  const match = (p: Page) => p.metricKey === metricKey && sameSet(p.runIds, ids);
  const open = state.pages.find(p => p.status === 'open' && match(p));
  if (open) {
    setState(s => ({
      ...s,
      pages: s.pages.map(p => (p.id === open.id && selection ? { ...p, selection } : p)),
      route: { view: 'project', tab: `page:${open.id}` },
    }));
    return;
  }
  const closed = state.pages.find(p => p.status === 'closed' && match(p));
  if (closed) {
    setState(s => ({ ...s, pendingOpen: { metricKey, runIds: ids, selection, closedId: closed.id } }));
    return;
  }
  createPage(metricKey, ids, selection);
}

export function restorePage(id: string, selection: Selection | null = null) {
  setState(s => ({
    ...s,
    pendingOpen: null,
    pages: s.pages.map(p => {
      if (p.id !== id) return p;
      const had = p.events.some(e => e.type === 'user');
      const events: ThreadEvent[] = had
        ? [...p.events, { id: nextId('ev'), ts: Date.now(), type: 'notice', text: '页面已从 History 恢复。原来的 agent 会话已结束;继续提问会开启新会话,并带入此前对话的摘要。' }]
        : p.events;
      return { ...p, status: 'open', closedAt: undefined, openedAt: Date.now(), session: 'ended', events, selection: selection ?? p.selection };
    }),
    route: { view: 'project', tab: `page:${id}` },
  }));
}

export function resolvePendingOpen(choice: 'restore' | 'new' | 'cancel') {
  const po = state.pendingOpen;
  if (!po) return;
  if (choice === 'restore') restorePage(po.closedId, po.selection);
  else if (choice === 'new') createPage(po.metricKey, po.runIds, po.selection);
  else setState(s => ({ ...s, pendingOpen: null }));
}

export function markClosed(id: string) {
  setState(s => {
    const onIt = s.route.view === 'project' && s.route.tab === `page:${id}`;
    return {
      ...s,
      pages: s.pages.map(p => (p.id === id ? { ...p, status: 'closed', closedAt: Date.now(), session: p.session === 'none' ? 'none' : 'ended', running: false } : p)),
      route: onIt ? { view: 'project', tab: 'runs' } : s.route,
    };
  });
}

export function deletePage(id: string) {
  setState(s => ({ ...s, pages: s.pages.filter(p => p.id !== id) }));
}

export function setNote(path: string, text: string) {
  setState(s => ({ ...s, notes: { ...s.notes, [path]: text } }));
}

export function openNote(path: string) {
  if (state.notes[path] === undefined) return toast(`没有这篇笔记:${path}`);
  setState(s => ({ ...s, idea: { sub: 'notes', path }, route: { view: 'project', tab: 'idea' } }));
}

export function openAddress(addr: string) {
  const a = parseAddress(addr);
  if (!a) return toast(`演示里不支持打开这个地址:${addr}`);
  if (a.kind === 'note') return openNote(a.path);
  if (a.kind === 'runMetric') return openMetricPage(a.key, [a.runId], a.sel);
  if (a.kind === 'groupMetric') {
    const g = GROUPS.find(x => x.id === a.groupId);
    return g ? openMetricPage(a.key, g.runs) : toast(`没有这个 run 组:${a.groupId}`);
  }
  return openMetricPage(a.key, state.visibleRuns);
}

export function routeToHash(s: State): string {
  if (s.route.view === 'front') return '#/';
  const t = s.route.tab;
  if (t === 'idea') return `#/p/${PROJECT.id}/idea/${s.idea.sub}${s.idea.sub === 'notes' ? `/${s.idea.path}` : ''}`;
  return `#/p/${PROJECT.id}/${t.startsWith('page:') ? `page/${t.slice(5)}` : t}`;
}

export function applyHash(raw: string) {
  let hash: string;
  try {
    hash = decodeURI(raw);
  } catch {
    hash = raw;
  }
  const im = hash.match(/^#\/p\/[^/]+\/idea(?:\/(plan|progress|notes)(?:\/(.+))?)?$/);
  if (im) {
    const sub = (im[1] ?? state.idea.sub) as State['idea']['sub'];
    const path = im[2] && state.notes[im[2]] !== undefined ? im[2] : state.idea.path;
    return setState(s => (s.route.view === 'project' && s.route.tab === 'idea' && s.idea.sub === sub && s.idea.path === path ? s : { ...s, idea: { sub, path }, route: { view: 'project', tab: 'idea' } }));
  }
  const m = hash.match(/^#\/p\/[^/]+\/(overview|runs|idea|history|page\/(.+))$/);
  if (!m) return setState(s => (s.route.view === 'front' ? s : { ...s, route: { view: 'front' } }));
  let tab: Tab = m[2] ? `page:${m[2]}` : (m[1] as Tab);
  if (m[2] && !state.pages.some(p => p.id === m[2] && p.status === 'open')) tab = 'runs';
  setState(s => (s.route.view === 'project' && s.route.tab === tab ? s : { ...s, route: { view: 'project', tab } }));
}

let live: ReturnType<typeof setInterval> | undefined;
export function startLive() {
  clearInterval(live);
  live = setInterval(() => setState(s => (s.liveStep >= PROJECT.maxStep ? s : { ...s, liveStep: s.liveStep + 5 })), 2000);
  return () => clearInterval(live);
}
