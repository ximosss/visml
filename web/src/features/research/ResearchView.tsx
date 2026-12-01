import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp, Bookmark, ChevronDown, ChevronRight, Eye, Paperclip, ShieldAlert, SlidersHorizontal, Square, X,
} from 'lucide-react';
import type {
  AgentProfile, Api, ContextSnapshot, MetricCardRecord, MetricQueryResult,
  PageRecord, PermissionOption, Run, SaveAnswerResult, ThreadEvent, XAxis,
} from '../../lib/api';
import {
  contiguousSeq, errorText, isActive, reconcileEvents, turnStates,
} from '../../lib/researchState';
import { formatCompactNumber, runColor, shortRunLabel } from '../../lib/colors';
import { cn } from '../../lib/cn';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../components/ui/collapsible';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { Slider } from '../../components/ui/slider';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { NotebookChart, type NotebookSeries } from '../../components/notebook/NotebookChart';
import { MarkdownView } from '../../components/notebook/MarkdownView';
import { DiffView } from '../../components/notebook/DiffView';

interface ResearchViewProps {
  api: Api;
  projectId: string;
  pageId: string;
  runs: Run[];
  revision: number;
  theme: 'light' | 'dark';
  onPageUpdated: (page: PageRecord) => void;
  onProposalCreated: () => void;
}

interface TurnViewModel {
  id: string;
  status: string;
  userText: string;
  agentText: string;
  tools: { id: string; title: string; status?: string; detail?: string }[];
  permissions: {
    id: string;
    title: string;
    options: PermissionOption[];
    resolved?: string | null;
  }[];
  error?: string;
}

function projectTurns(events: ThreadEvent[]): TurnViewModel[] {
  const states = turnStates(events);
  const order: string[] = [];
  const byTurn = new Map<string, TurnViewModel>();

  const ensure = (turnId: string): TurnViewModel => {
    let item = byTurn.get(turnId);
    if (!item) {
      item = {
        id: turnId,
        status: states.get(turnId) ?? 'running',
        userText: '',
        agentText: '',
        tools: [],
        permissions: [],
      };
      byTurn.set(turnId, item);
      order.push(turnId);
    }
    return item;
  };

  for (const ev of events) {
    if (!ev.turn_id) continue;
    const item = ensure(ev.turn_id);
    const p = ev.payload;

    if (ev.type === 'user.message' && typeof p.message === 'string') {
      item.userText = p.message;
    } else if (ev.type === 'agent.chunk' && typeof p.text === 'string') {
      item.agentText += p.text;
    } else if (ev.type === 'agent.message' && typeof p.text === 'string' && !item.agentText) {
      item.agentText = p.text;
    } else if (ev.type === 'tool.call' || ev.type === 'tool.update') {
      const toolId = String(p.tool_call_id ?? p.id ?? ev.seq);
      const title = String(p.title ?? p.name ?? p.command ?? '工具调用');
      const status = typeof p.status === 'string' ? p.status : undefined;
      const detail = typeof p.output === 'string' ? p.output : typeof p.raw_input === 'string' ? p.raw_input : undefined;
      const existing = item.tools.find(t => t.id === toolId);
      if (existing) {
        if (title) existing.title = title;
        if (status) existing.status = status;
        if (detail) existing.detail = detail;
      } else {
        item.tools.push({ id: toolId, title, status, detail });
      }
    } else if (ev.type === 'permission.requested') {
      const permId = String(p.id ?? p.permission_id ?? ev.seq);
      const title = String(p.title ?? p.tool_title ?? '请求执行操作');
      const rawOpts = Array.isArray(p.options) ? (p.options as unknown as PermissionOption[]) : [];
      if (!item.permissions.some(x => x.id === permId)) {
        item.permissions.push({ id: permId, title, options: rawOpts });
      }
    } else if (ev.type === 'permission.resolved') {
      const permId = String(p.id ?? p.permission_id ?? '');
      const match = item.permissions.find(x => x.id === permId);
      if (match) match.resolved = typeof p.decision === 'string' ? p.decision : 'resolved';
    } else if (ev.type === 'turn.failed') {
      item.error = typeof p.error === 'string' ? p.error : '回合执行失败';
    }
  }

  return order.map(id => byTurn.get(id)!);
}

function makeRequestKey(): string {
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

export function ResearchView({
  api,
  projectId,
  pageId,
  runs,
  revision,
  theme,
  onPageUpdated,
  onProposalCreated,
}: ResearchViewProps) {
  const [page, setPage] = useState<PageRecord | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [metricData, setMetricData] = useState<MetricQueryResult | null>(null);
  const [metricCard, setMetricCard] = useState<MetricCardRecord | null>(null);
  const [cardOpen, setCardOpen] = useState(false);

  // View controls (synced with persisted page.view)
  const [smooth, setSmooth] = useState(0);
  const [xAxis, setXAxis] = useState<XAxis>('defined');
  const [selection, setSelection] = useState<[number, number] | null>(null);
  const [highlightRange, setHighlightRange] = useState<[number, number] | null>(null);
  const [savingView, setSavingView] = useState(false);

  // Agent & conversation state
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [selectedAgent, setSelectedAgent] = useState('');
  const [events, setEvents] = useState<ThreadEvent[]>([]);
  const [draft, setDraft] = useState('');
  const [snapshot, setSnapshot] = useState<ContextSnapshot | null>(null);
  const [requestKey, setRequestKey] = useState<string>(makeRequestKey);
  const [compiling, setCompiling] = useState(false);
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [promptPeekOpen, setPromptPeekOpen] = useState(false);
  const [promptBranch, setPromptBranch] = useState<'native' | 'fallback'>('native');

  // Save answer to note proposal dialog
  const [saveTurnId, setSaveTurnId] = useState<string | null>(null);
  const [savePath, setSavePath] = useState(`projects/${projectId}/notes/research-summary.md`);
  const [saveResult, setSaveResult] = useState<SaveAnswerResult | null>(null);
  const [saveBusy, setSaveBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const chatEndRef = useRef<HTMLDivElement>(null);
  const onPageUpdatedRef = useRef(onPageUpdated);
  onPageUpdatedRef.current = onPageUpdated;

  const runMap = useMemo(() => {
    const map = new Map<string, { label: string; color: string }>();
    runs.forEach((r, idx) => map.set(r.id, { label: shortRunLabel(r.name, r.id), color: runColor(r.id, idx) }));
    return map;
  }, [runs]);

  // 1. Load persisted page record
  const loadPage = useCallback(async (signal?: AbortSignal) => {
    try {
      const record = await api.page(projectId, pageId, signal);
      setPage(record);
      setSmooth(record.view.smooth ?? 0);
      setXAxis(record.view.x_axis ?? 'defined');
      setSelection(record.view.selection ?? record.view.range ?? null);
      setPageError(null);
      onPageUpdatedRef.current(record);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      setPageError(errorText(err));
    }
  }, [api, projectId, pageId]);

  useEffect(() => {
    const ctrl = new AbortController();
    setPage(null);
    setEvents([]);
    setSnapshot(null);
    setMetricCard(null);
    void loadPage(ctrl.signal);
    return () => ctrl.abort();
  }, [loadPage]);

  // 2. Load available Agent profiles
  useEffect(() => {
    const ctrl = new AbortController();
    api
      .agents(ctrl.signal)
      .then(list => {
        setAgents(list);
        const firstReady = list.find(a => a.enabled && a.available) ?? list[0];
        if (firstReady) setSelectedAgent(prev => prev || firstReady.id);
      })
      .catch(() => { /* Agents are optional when backend runs without profiles. */ });
    return () => ctrl.abort();
  }, [api]);

  // 3. Load live metric curve for page
  const pageRunsKey = page ? page.runs.join('\0') : '';
  useEffect(() => {
    if (!page || page.runs.length === 0) return;
    const ctrl = new AbortController();
    api
      .query(
        projectId,
        {
          run_ids: page.runs,
          metric_keys: [page.metric_key],
          x_axis: xAxis,
          max_points: 500,
          smooth,
          range: null,
        },
        ctrl.signal,
      )
      .then(res => setMetricData(res))
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setPageError(errorText(err));
      });
    return () => ctrl.abort();
  }, [api, projectId, page?.metric_key, pageRunsKey, xAxis, smooth, revision]);

  // 4. Load applicable Metric Card (for the collapsed-by-default card drawer)
  useEffect(() => {
    if (!page || page.runs.length === 0) return;
    const ctrl = new AbortController();
    api
      .cardSelection(projectId, page.metric_key, page.runs, ctrl.signal)
      .then(sel => {
        const cardId = Object.values(sel.runs).find(r => r.card_id)?.card_id;
        if (!cardId) return null;
        return api.getCard(projectId, cardId, ctrl.signal);
      })
      .then(card => {
        if (card) setMetricCard(card);
      })
      .catch(() => { /* Metric card is optional until generated. */ });
    return () => ctrl.abort();
  }, [api, projectId, page?.metric_key, pageRunsKey]);

  // 5. Load & subscribe to thread events via HTTP catch-up + WS
  useEffect(() => {
    if (!page) return;
    const ctrl = new AbortController();
    let unsub: (() => void) | undefined;
    api
      .events(projectId, page.thread_id, 0, ctrl.signal)
      .then(initial => {
        setEvents(reconcileEvents([], initial, page.thread_id));
        const after = contiguousSeq(initial);
        unsub = api.subscribe(
          projectId,
          () => { /* Project changes handled by shell */ },
          () => { /* Status handled by shell */ },
          {
            threadId: page.thread_id,
            after,
            onEvent: incoming => {
              setEvents(prev => reconcileEvents(prev, [incoming], page.thread_id));
            },
          },
        );
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setChatError(errorText(err));
      });
    return () => {
      ctrl.abort();
      unsub?.();
    };
  }, [api, projectId, page?.thread_id]);

  // Persist view changes via CAS PATCH
  async function persistView(next: { smooth?: number; x_axis?: XAxis; selection?: [number, number] | null }) {
    if (!page) return;
    setSavingView(true);
    setSnapshot(null); // Editing view invalidates compiled frozen snapshot
    try {
      const updated = await api.patchPage(projectId, page.id, {
        expected_revision: page.revision,
        view: {
          ...page.view,
          smooth: next.smooth ?? smooth,
          x_axis: next.x_axis ?? xAxis,
          selection: next.selection !== undefined ? next.selection : selection,
        },
      });
      setPage(updated);
      onPageUpdated(updated);
    } catch (err) {
      setPageError(errorText(err));
    } finally {
      setSavingView(false);
    }
  }

  async function compileSnapshot(messageText: string): Promise<ContextSnapshot | null> {
    if (!page || !selectedAgent) {
      setChatError('请先在服务端配置至少一个可用的 Agent Profile');
      return null;
    }
    setCompiling(true);
    setChatError(null);
    try {
      const snap = await api.compileContext(projectId, {
        page_id: page.id,
        message: messageText,
        agent: selectedAgent,
      });
      setSnapshot(snap);
      setRequestKey(makeRequestKey());
      return snap;
    } catch (err) {
      setChatError(errorText(err));
      return null;
    } finally {
      setCompiling(false);
    }
  }

  async function handleSend(event: React.FormEvent) {
    event.preventDefault();
    if (!page) return;
    const text = draft.trim();
    if (!text) return;
    setChatError(null);

    let snap = snapshot;
    if (!snap || snap.payload.message !== text || snap.payload.agent !== selectedAgent) {
      snap = await compileSnapshot(text);
    }
    if (!snap) return;

    setSending(true);
    try {
      await api.startTurn(projectId, page.thread_id, {
        snapshot_id: snap.id,
        request_key: requestKey,
      });
      setDraft('');
      setSnapshot(null);
      setRequestKey(makeRequestKey());
      setTimeout(() => chatEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 60);
    } catch (err) {
      setChatError(errorText(err));
    } finally {
      setSending(false);
    }
  }

  async function handleCancelTurn(turnId: string) {
    if (!page) return;
    try {
      await api.cancelTurn(projectId, page.thread_id, turnId);
    } catch (err) {
      setChatError(errorText(err));
    }
  }

  async function handlePermission(permissionId: string, optionId: string | null) {
    if (!page) return;
    try {
      await api.decidePermission(projectId, page.thread_id, permissionId, optionId);
    } catch (err) {
      setChatError(errorText(err));
    }
  }

  async function handleSaveAnswer(previewOnly: boolean) {
    if (!page || !saveTurnId) return;
    setSaveBusy(true);
    setSaveError(null);
    try {
      const res = await api.saveAnswer(projectId, page.thread_id, saveTurnId, {
        path: savePath.trim(),
        preview: previewOnly,
        require_complete: false,
        allow_unverified: !previewOnly,
      });
      setSaveResult(res);
      if (res.saved) onProposalCreated();
    } catch (err) {
      setSaveError(errorText(err));
    } finally {
      setSaveBusy(false);
    }
  }

  const turns = useMemo(() => projectTurns(events), [events]);
  const activeTurn = useMemo(() => turns.find(t => isActive(t.status)) ?? null, [turns]);
  const chartSeries: NotebookSeries[] = useMemo(() => {
    if (!metricData) return [];
    return metricData.series.map(s => {
      const meta = runMap.get(s.run_id);
      return {
        runId: s.run_id,
        label: meta?.label ?? s.run_id,
        color: meta?.color ?? runColor(s.run_id),
        points: s.points,
      };
    });
  }, [metricData, runMap]);

  if (!page) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-sm text-[var(--ink-muted)]">
        {pageError ? <span style={{ color: 'var(--status-err)' }}>{pageError}</span> : '正在加载研究页…'}
      </div>
    );
  }

  const shortTitle = page.metric_key.split('/').slice(-2).join(' / ');

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* LEFT COLUMN: Sticky Brushable Chart + Editorial Summary + Collapsed Metric Card */}
      <div className="flex w-[56%] min-w-[420px] flex-col overflow-hidden border-r border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        {/* Quiet Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 px-7 pb-3 pt-5">
          <div className="flex min-w-0 items-center gap-3">
            <h1 className="truncate text-[17px] font-semibold tracking-tight" title={page.metric_key}>
              {shortTitle}
            </h1>
            <div className="hidden items-center gap-2.5 text-xs text-[var(--ink-secondary)] lg:flex">
              {page.runs.map(id => {
                const meta = runMap.get(id);
                return (
                  <span key={id} className="inline-flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full" style={{ background: meta?.color ?? runColor(id) }} />
                    <span className="max-w-[110px] truncate">{meta?.label ?? id}</span>
                  </span>
                );
              })}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <Popover>
              <PopoverTrigger asChild>
                <Button variant="ghost" size="icon-sm" title="图表视图选项">
                  <SlidersHorizontal className="h-3.5 w-3.5" strokeWidth={1.6} />
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-64 space-y-3.5 text-xs">
                <div className="space-y-1.5">
                  <div className="flex justify-between">
                    <span className="text-[var(--ink-secondary)]">EMA 平滑</span>
                    <span className="font-mono-num">{smooth.toFixed(2)}</span>
                  </div>
                  <Slider
                    min={0}
                    max={0.95}
                    step={0.05}
                    value={[smooth]}
                    onValueChange={([v]) => setSmooth(v ?? 0)}
                    onValueCommit={([v]) => void persistView({ smooth: v ?? 0 })}
                  />
                </div>
                <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
                  <div className="text-[var(--ink-secondary)]">横轴</div>
                  <div className="grid grid-cols-2 gap-1">
                    {(['defined', 'step', 'record', 'timestamp'] as XAxis[]).map(axis => (
                      <button
                        key={axis}
                        type="button"
                        onClick={() => {
                          setXAxis(axis);
                          void persistView({ x_axis: axis });
                        }}
                        className={cn(
                          'rounded-md px-2 py-1 font-mono-num text-xs cursor-pointer',
                          xAxis === axis
                            ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]'
                            : 'text-[var(--ink-muted)] hover:bg-[var(--bg-hover)]',
                        )}
                      >
                        {axis}
                      </button>
                    ))}
                  </div>
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </div>

        {/* Sticky Brushable ECharts Canvas */}
        <div className="shrink-0 border-b border-[var(--border-subtle)] px-7 pb-5">
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5">
            <NotebookChart
              series={chartSeries}
              height={210}
              theme={theme}
              brushRange={selection}
              highlightRange={highlightRange}
              onBrush={range => {
                setSelection(range);
                void persistView({ selection: range });
              }}
              xLabel={xAxis}
            />
          </div>

          <div className="mt-2 flex min-h-[20px] items-center justify-between text-xs">
            {selection ? (
              <div className="flex items-center gap-2">
                <span className="font-mono-num" style={{ color: 'var(--accent)' }}>
                  已刷选 {selection[0]}..{selection[1]}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setSelection(null);
                    void persistView({ selection: null });
                  }}
                  className="text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  清除
                </button>
              </div>
            ) : (
              <span className="text-[var(--ink-muted)]">在曲线上拖选区间，即可作为右侧提问焦点</span>
            )}
            {savingView && <span className="text-[var(--ink-muted)]">保存视图中…</span>}
          </div>
        </div>

        {/* Scrollable Editorial Body */}
        <div className="flex-1 space-y-6 overflow-y-auto px-7 py-6">
          {pageError && (
            <div className="rounded-xl px-3.5 py-2.5 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
              {pageError}
            </div>
          )}

          {/* Clean Statistics Summary (Editorial rhythm, no boxed clutter) */}
          {metricData && metricData.series.length > 0 && (
            <section className="space-y-2.5">
              <div className="flex items-center justify-between text-xs text-[var(--ink-muted)]">
                <span>数据摘要</span>
                <span className="font-mono-num">{page.metric_key}</span>
              </div>
              <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)]">
                {metricData.series.map(s => {
                  const meta = runMap.get(s.run_id);
                  return (
                    <div
                      key={s.run_id}
                      onMouseEnter={() => selection && setHighlightRange(selection)}
                      onMouseLeave={() => setHighlightRange(null)}
                      className="flex items-center justify-between gap-4 px-4 py-2.5 text-xs"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: meta?.color ?? runColor(s.run_id) }} />
                        <span className="truncate font-medium text-[var(--ink-primary)]">{meta?.label ?? s.run_id}</span>
                      </div>
                      <div className="flex shrink-0 items-center gap-4 font-mono-num text-[var(--ink-secondary)]">
                        <span>mean <b className="text-[var(--ink-primary)]">{formatCompactNumber(s.statistics.mean, 4)}</b></span>
                        <span>min {formatCompactNumber(s.statistics.min, 3)}</span>
                        <span>max {formatCompactNumber(s.statistics.max, 3)}</span>
                        <span className="text-[var(--ink-muted)]">{s.original_count} pts</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Collapsed-by-default Metric Card (L2/L3 on user demand) */}
          <Collapsible open={cardOpen} onOpenChange={setCardOpen} className="border-t border-[var(--border-subtle)] pt-5">
            <CollapsibleTrigger asChild>
              <button type="button" className="flex w-full items-center justify-between py-1 text-left cursor-pointer">
                <div className="flex items-center gap-2">
                  {cardOpen ? <ChevronDown className="h-4 w-4 text-[var(--ink-muted)]" /> : <ChevronRight className="h-4 w-4 text-[var(--ink-muted)]" />}
                  <span className="text-[14px] font-medium">指标卡 · 定义、源码与发生链路</span>
                </div>
                <span className="text-xs text-[var(--ink-muted)]">
                  {metricCard ? (cardOpen ? '收起' : '按需展开') : '尚未生成'}
                </span>
              </button>
            </CollapsibleTrigger>

            <CollapsibleContent className="mt-4">
              {metricCard ? (
                <Tabs defaultValue="definition" className="space-y-3">
                  <TabsList>
                    <TabsTrigger value="definition">定义与意义</TabsTrigger>
                    <TabsTrigger value="code">定义代码</TabsTrigger>
                    <TabsTrigger value="chain">发生链路</TabsTrigger>
                    <TabsTrigger value="reading">读图指南</TabsTrigger>
                  </TabsList>
                  <TabsContent value="definition">
                    <MarkdownView content={String(metricCard.sections.definition ?? '暂无内容')} />
                  </TabsContent>
                  <TabsContent value="code" className="space-y-3">
                    {metricCard.sections.code ? <MarkdownView content={String(metricCard.sections.code)} /> : null}
                    {metricCard.citations.map((cit, idx) => (
                      <div key={idx} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--code-bg)] px-3.5 py-2.5 font-mono-num text-xs">
                        {cit.file}:{cit.start_line}–{cit.end_line}
                      </div>
                    ))}
                  </TabsContent>
                  <TabsContent value="chain">
                    <MarkdownView content={String(metricCard.sections.chain ?? '暂无发生链路描述')} />
                  </TabsContent>
                  <TabsContent value="reading">
                    <MarkdownView content={String(metricCard.sections.reading ?? '暂无读图说明')} />
                  </TabsContent>
                </Tabs>
              ) : (
                <p className="text-xs leading-relaxed text-[var(--ink-muted)]">
                  该指标尚未生成指标卡。可在右侧直接向 Agent 提问“请读代码并为该指标生成指标卡”，经历史源码校验后会自动关联到此页面。
                </p>
              )}
            </CollapsibleContent>
          </Collapsible>
        </div>
      </div>

      {/* RIGHT COLUMN: Calm Collaborative Agent Notebook */}
      <div className="flex min-w-[340px] flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
        <div className="flex-1 space-y-6 overflow-y-auto px-7 py-6">
          {turns.length === 0 ? (
            <div className="mx-auto max-w-md py-16 text-center space-y-2">
              <p className="text-[14px] font-medium text-[var(--ink-primary)]">对着左侧曲线直接提问</p>
              <p className="text-xs leading-relaxed text-[var(--ink-muted)]">
                提问前会自动冻结当前曲线的精确统计、选区与项目目标。发送前可随时点左下角「上下文」预览完整发送文本。
              </p>
            </div>
          ) : (
            turns.map(turn => (
              <div key={turn.id} className="space-y-4">
                {turn.userText && (
                  <div className="flex justify-end">
                    <div className="max-w-[86%] rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5 text-[14px] leading-relaxed" style={{ boxShadow: 'var(--shadow-card)' }}>
                      {turn.userText}
                    </div>
                  </div>
                )}

                <div className="max-w-[62ch] space-y-3">
                  {/* Quiet collapsed tool traces */}
                  {turn.tools.length > 0 && (
                    <Collapsible>
                      <CollapsibleTrigger asChild>
                        <button type="button" className="inline-flex items-center gap-1.5 text-xs text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer">
                          <span>已执行 {turn.tools.length} 项数据核查</span>
                          <ChevronDown className="h-3 w-3" />
                        </button>
                      </CollapsibleTrigger>
                      <CollapsibleContent className="mt-2 space-y-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 font-mono-num text-xs">
                        {turn.tools.map(t => (
                          <div key={t.id}>
                            <div className="text-[var(--ink-primary)]">{t.title}</div>
                            {t.detail && <div className="mt-0.5 truncate text-[var(--ink-muted)]">{t.detail}</div>}
                          </div>
                        ))}
                      </CollapsibleContent>
                    </Collapsible>
                  )}

                  {/* Inline ACP Permission Requests */}
                  {turn.permissions.map(perm => (
                    <div
                      key={perm.id}
                      className="space-y-2.5 rounded-xl border p-3.5 text-xs"
                      style={{ background: 'var(--status-warn-soft)', borderColor: 'transparent' }}
                    >
                      <div className="flex items-center gap-2 font-medium" style={{ color: 'var(--status-warn)' }}>
                        <ShieldAlert className="h-4 w-4 shrink-0" />
                        <span>Agent 请求授权：{perm.title}</span>
                      </div>
                      {perm.resolved ? (
                        <div className="font-mono-num text-[var(--ink-secondary)]">已处理：{perm.resolved}</div>
                      ) : (
                        <div className="flex flex-wrap gap-1.5">
                          {perm.options.map(opt => (
                            <Button
                              key={opt.optionId}
                              size="sm"
                              variant={opt.kind.includes('allow') ? 'default' : 'outline'}
                              onClick={() => void handlePermission(perm.id, opt.optionId)}
                            >
                              {opt.name}
                            </Button>
                          ))}
                          <Button size="sm" variant="ghost" onClick={() => void handlePermission(perm.id, null)}>
                            拒绝
                          </Button>
                        </div>
                      )}
                    </div>
                  ))}

                  {turn.agentText && (
                    <div className="group space-y-2">
                      <MarkdownView content={turn.agentText} />
                      {turn.status === 'completed' && (
                        <div className="opacity-0 transition-opacity group-hover:opacity-100">
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              setSaveTurnId(turn.id);
                              setSaveResult(null);
                              setSaveError(null);
                            }}
                          >
                            <Bookmark className="h-3.5 w-3.5" strokeWidth={1.6} />
                            <span>存为笔记提案</span>
                          </Button>
                        </div>
                      )}
                    </div>
                  )}

                  {isActive(turn.status) && (
                    <div className="flex items-center gap-2 text-xs text-[var(--ink-muted)]">
                      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--accent)]" />
                      <span>{turn.status === 'waiting_permission' ? '等待你的授权…' : '正在思考与查询数据…'}</span>
                    </div>
                  )}

                  {turn.error && (
                    <p className="text-xs" style={{ color: 'var(--status-err)' }}>{turn.error}</p>
                  )}
                </div>
              </div>
            ))
          )}
          <div ref={chatEndRef} />
        </div>

        {/* Quiet Rounded Composer */}
        <div className="shrink-0 px-6 pb-5 pt-2">
          {chatError && (
            <div className="mb-2 rounded-xl px-3.5 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
              {chatError}
            </div>
          )}

          <form
            onSubmit={handleSend}
            className="space-y-2.5 rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 transition-colors focus-within:border-[var(--border-strong)]"
            style={{ boxShadow: 'var(--shadow-card)' }}
          >
            {selection && (
              <div className="flex items-center gap-1.5">
                <span
                  className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono-num text-xs"
                  style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                >
                  @选区 {selection[0]}..{selection[1]}
                  <button
                    type="button"
                    onClick={() => {
                      setSelection(null);
                      void persistView({ selection: null });
                    }}
                    className="cursor-pointer hover:opacity-70"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              </div>
            )}

            <textarea
              rows={2}
              value={draft}
              onChange={e => {
                setDraft(e.target.value);
                setSnapshot(null);
              }}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend(e);
                }
              }}
              placeholder={
                agents.length === 0
                  ? '服务端未配置 Agent profile（可用 vis serve --agent-profiles 启用）'
                  : '基于左侧曲线提问…（Enter 发送，Shift+Enter 换行）'
              }
              className="w-full resize-none bg-transparent px-1 text-[14px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
            />

            <div className="flex items-center justify-between pt-1">
              <div className="flex items-center gap-1">
                <Popover>
                  <PopoverTrigger asChild>
                    <Button type="button" variant="ghost" size="sm">
                      <Paperclip className="h-3.5 w-3.5" strokeWidth={1.6} />
                      <span>上下文</span>
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="start" className="w-80 space-y-3 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-[var(--ink-primary)]">自动组装的默认上下文</span>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={compiling || !selectedAgent}
                        onClick={async () => {
                          const s = await compileSnapshot(draft.trim() || '预览当前上下文');
                          if (s) setPromptPeekOpen(true);
                        }}
                      >
                        <Eye className="h-3.5 w-3.5" />
                        <span>{compiling ? '编译中…' : '预览发送文本'}</span>
                      </Button>
                    </div>
                    <div className="space-y-1 text-[var(--ink-secondary)]">
                      <div>• 指标：{page.metric_key}</div>
                      <div>• Runs：{page.runs.length} 个（含精确原始统计）</div>
                      <div>• 视图：{xAxis} · EMA {smooth.toFixed(2)}{selection ? ` · 选区 ${selection[0]}..${selection[1]}` : ''}</div>
                      <div>• 关联的指标卡、项目目标与相关笔记标题</div>
                    </div>
                  </PopoverContent>
                </Popover>

                {agents.length > 0 && (
                  <select
                    value={selectedAgent}
                    onChange={e => {
                      setSelectedAgent(e.target.value);
                      setSnapshot(null);
                    }}
                    className="h-7 rounded-lg bg-transparent px-2 text-xs text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] focus:outline-none cursor-pointer"
                    aria-label="选择 Agent"
                  >
                    {agents.map(a => (
                      <option key={a.id} value={a.id} disabled={!a.enabled || !a.available}>
                        {a.label}{!a.available ? ' (不可用)' : ''}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {activeTurn ? (
                <Button type="button" size="icon" variant="destructive" onClick={() => void handleCancelTurn(activeTurn.id)} title="停止生成">
                  <Square className="h-3.5 w-3.5 fill-current" />
                </Button>
              ) : (
                <Button type="submit" size="icon" disabled={sending || compiling || !draft.trim() || !selectedAgent} title="发送">
                  <ArrowUp className="h-4 w-4" strokeWidth={1.8} />
                </Button>
              )}
            </div>
          </form>
        </div>
      </div>

      {/* Frozen Prompt Preview Center Peek (v2 & v3 native/fallback) */}
      <Dialog open={promptPeekOpen && snapshot !== null} onOpenChange={setPromptPeekOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>冻结发送内容预览</DialogTitle>
            <DialogDescription className="font-mono-num">
              snapshot {snapshot?.id} · sha256 {snapshot?.payload.prompt_hash.slice(0, 14)}
            </DialogDescription>
          </DialogHeader>
          {snapshot && (
            <div className="flex-1 space-y-3 overflow-y-auto p-6">
              {snapshot.payload.continuation_plan && (
                <Tabs value={promptBranch} onValueChange={v => setPromptBranch(v as 'native' | 'fallback')}>
                  <TabsList>
                    <TabsTrigger value="native">native (load_session)</TabsTrigger>
                    <TabsTrigger value="fallback">fallback (冻结摘录)</TabsTrigger>
                  </TabsList>
                </Tabs>
              )}
              <pre className="whitespace-pre-wrap rounded-xl border border-[var(--border-subtle)] bg-[var(--code-bg)] p-4 font-mono-num text-xs leading-relaxed">
                {snapshot.payload.continuation_plan
                  ? promptBranch === 'native'
                    ? snapshot.payload.continuation_plan.native.prompt
                    : snapshot.payload.continuation_plan.fallback.prompt
                  : snapshot.payload.prompt}
              </pre>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Save Answer as Verified Note Proposal Dialog */}
      <Dialog open={saveTurnId !== null} onOpenChange={open => { if (!open) setSaveTurnId(null); }}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>存为笔记提案（带冻结数值核验）</DialogTitle>
            <DialogDescription>创建待审核提案，不会自动覆写人类笔记。</DialogDescription>
          </DialogHeader>
          <div className="flex-1 space-y-4 overflow-y-auto p-6">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[var(--ink-secondary)]">目标笔记路径</label>
              <Input value={savePath} onChange={e => setSavePath(e.target.value)} className="font-mono-num text-xs" />
            </div>

            {saveError && (
              <div className="rounded-xl px-3.5 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
                {saveError}
              </div>
            )}

            {saveResult && (
              <div className="space-y-3">
                <div className="flex items-center gap-2 text-xs">
                  <Badge variant={saveResult.saved ? 'ok' : 'warn'}>
                    {saveResult.saved ? '已创建待审提案' : saveResult.complete ? '核验通过，可提交提案' : '存在待核对数值'}
                  </Badge>
                  <span className="font-mono-num text-[var(--ink-muted)]">
                    冻结候选数：{saveResult.report.frozen_candidate_count}
                  </span>
                </div>
                {saveResult.proposal && (
                  <div className="overflow-hidden rounded-xl border border-[var(--border-subtle)]">
                    <DiffView diff={saveResult.proposal.diff} />
                  </div>
                )}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <Button variant="outline" size="sm" disabled={saveBusy} onClick={() => void handleSaveAnswer(true)}>
                核验预览
              </Button>
              <Button size="sm" disabled={saveBusy} onClick={() => void handleSaveAnswer(false)}>
                创建待审提案
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
