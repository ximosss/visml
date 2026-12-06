import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowUp, AtSign, Eye, Paperclip, RefreshCw, SlidersHorizontal, Square, X,
} from 'lucide-react';
import {
  ApiError, type AgentProfile, type Api, type ContextSearchItem, type ContextSnapshot,
  type JsonObject, type MetricQueryResult, type PageRecord, type Run,
  type SaveAnswerResult, type ThreadEvent, type XAxis,
} from '../../lib/api';
import { projectAcpTurns } from '../../lib/acpTurns';
import {
  boundsValid, contiguousSeq, errorText, isActive, reconcileEvents, uncertainSend,
} from '../../lib/researchState';
import { formatCompactNumber, runColor, shortRunLabel } from '../../lib/colors';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input, Textarea } from '../../components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { Select } from '../../components/ui/select';
import { Slider } from '../../components/ui/slider';
import { Tabs, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { NotebookChart, type ChartRangeMark, type NotebookSeries } from '../../components/notebook/NotebookChart';
import { DiffView } from '../../components/notebook/DiffView';
import { MetricCardPanel } from './MetricCardPanel';
import { AnalysisAndCommentsPanel } from './AnalysisAndCommentsPanel';
import { AcpTurnThread } from './AcpTurnThread';

interface ResearchViewProps {
  api: Api;
  projectId: string;
  pageId: string;
  runs: Run[];
  revision: number;
  theme: 'light' | 'dark';
  onPageUpdated: (page: PageRecord) => void;
  onProposalCreated: () => void;
  onVisLink?: (href: string) => void;
  onOpenEpisodes?: (runId: string, step?: number | null) => void;
}

const REMOVABLE_CONTEXTS = ['code', 'brief', 'card', 'notes', 'ideas', 'comments'] as const;

function makeRequestKey(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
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
  onVisLink,
  onOpenEpisodes,
}: ResearchViewProps) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';

  const [page, setPage] = useState<PageRecord | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [externalChanged, setExternalChanged] = useState(false);
  const [metricData, setMetricData] = useState<MetricQueryResult | null>(null);

  // View controls (synced with persisted page.view via CAS)
  const [smooth, setSmooth] = useState(0);
  const [xAxis, setXAxis] = useState<XAxis>('defined');
  const [logY, setLogY] = useState(false);
  const [showLegend, setShowLegend] = useState(true);
  const [selection, setSelection] = useState<[number, number] | null>(null);
  const [boundsDraft, setBoundsDraft] = useState<[string, string]>(['', '']);
  const [highlightRange, setHighlightRange] = useState<[number, number] | null>(null);
  const [evidenceRanges, setEvidenceRanges] = useState<ChartRangeMark[]>([]);
  const [savingView, setSavingView] = useState(false);

  // Agent, context (@ references + removed), and conversation state
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [selectedAgent, setSelectedAgent] = useState('');
  const [events, setEvents] = useState<ThreadEvent[]>([]);
  const [draft, setDraft] = useState('');
  const [references, setReferences] = useState<{ address: string; title: string; kind: string }[]>([]);
  const [removed, setRemoved] = useState<string[]>([]);
  const [snapshot, setSnapshot] = useState<ContextSnapshot | null>(null);
  const [staleSnapshot, setStaleSnapshot] = useState(false);
  const [requestKey, setRequestKey] = useState<string>(makeRequestKey);
  const [sendPending, setSendPending] = useState(false);
  const [compiling, setCompiling] = useState(false);
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [promptPeekOpen, setPromptPeekOpen] = useState(false);
  const [promptBranch, setPromptBranch] = useState<'native' | 'fallback'>('native');
  const [overflowPreview, setOverflowPreview] = useState<{ address: string; data: unknown } | null>(null);

  // @ Context search popover state (PRD C2 / C3)
  const [atOpen, setAtOpen] = useState(false);
  const [atQuery, setAtQuery] = useState('');
  const [atResults, setAtResults] = useState<ContextSearchItem[]>([]);
  const [atLoading, setAtLoading] = useState(false);

  // Save answer to note proposal dialog (strict numeric verification, PRD I6)
  const [saveTurnId, setSaveTurnId] = useState<string | null>(null);
  const [savePath, setSavePath] = useState(`projects/${projectId}/notes/research-summary.md`);
  const [saveBindings, setSaveBindings] = useState('[]');
  const [allowUnverified, setAllowUnverified] = useState(false);
  const [saveResult, setSaveResult] = useState<SaveAnswerResult | null>(null);
  const [saveBusy, setSaveBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const chatEndRef = useRef<HTMLDivElement>(null);
  const onPageUpdatedRef = useRef(onPageUpdated);
  onPageUpdatedRef.current = onPageUpdated;
  const pageRef = useRef<PageRecord | null>(null);
  const eventsRef = useRef<ThreadEvent[]>([]);
  const snapshotRef = useRef<ContextSnapshot | null>(null);

  const runMap = useMemo(() => {
    const map = new Map<string, { label: string; color: string; run: Run }>();
    runs.forEach((r, idx) => map.set(r.id, { label: shortRunLabel(r.name, r.id), color: runColor(r.id, idx), run: r }));
    return map;
  }, [runs]);

  const invalidateSnapshot = useCallback(() => {
    if (sendPending) return;
    setSnapshot(null);
    snapshotRef.current = null;
    setStaleSnapshot(false);
  }, [sendPending]);

  // 1. Load persisted page record
  const loadPage = useCallback(async (signal?: AbortSignal) => {
    try {
      const record = await api.page(projectId, pageId, signal);
      pageRef.current = record;
      setPage(record);
      setSmooth(record.view.smooth ?? 0);
      setXAxis(record.view.x_axis ?? 'defined');
      const sel = record.view.selection ?? record.view.range ?? null;
      setSelection(sel);
      setBoundsDraft(sel ? [String(sel[0]), String(sel[1])] : ['', '']);
      setExternalChanged(false);
      setPageError(null);
      onPageUpdatedRef.current(record);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      setPageError(errorText(err));
    }
  }, [api, projectId, pageId]);

  useEffect(() => {
    const ctrl = new AbortController();
    pageRef.current = null;
    eventsRef.current = [];
    snapshotRef.current = null;
    setPage(null);
    setEvents([]);
    setSnapshot(null);
    setStaleSnapshot(false);
    setSendPending(false);
    setExternalChanged(false);
    setEvidenceRanges([]);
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
          max_points: 1000,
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

  // 4. Load & subscribe to thread events via HTTP catch-up loop + WS (matches ResearchPage durability)
  const threadId = page?.thread_id;
  useEffect(() => {
    if (!threadId) return;
    let stopped = false;
    let syncing = false;
    let again = false;
    const ctrl = new AbortController();

    function merge(batch: ThreadEvent[]) {
      if (stopped) return;
      eventsRef.current = reconcileEvents(eventsRef.current, batch, threadId!);
      setEvents(eventsRef.current);
    }

    async function catchup() {
      if (syncing) {
        again = true;
        return;
      }
      syncing = true;
      try {
        do {
          again = false;
          let batch: ThreadEvent[];
          do {
            const after = contiguousSeq(eventsRef.current);
            batch = await api.events(projectId, threadId!, after, ctrl.signal);
            if (stopped) return;
            merge(batch);
            if (batch.length > 0 && contiguousSeq(eventsRef.current) === after) {
              break;
            }
          } while (batch.length === 500);
        } while (again && !stopped);

        const latest = await api.page(projectId, pageId, ctrl.signal);
        if (!stopped && pageRef.current && latest.revision !== pageRef.current.revision) {
          pageRef.current = latest;
          setPage(latest);
          setExternalChanged(true);
          if (snapshotRef.current && latest.revision !== snapshotRef.current.payload.page_revision) {
            setStaleSnapshot(true);
          }
        }
      } catch (err) {
        if (!stopped && !(err instanceof Error && err.name === 'AbortError')) {
          setChatError(errorText(err));
        }
      } finally {
        syncing = false;
      }
    }

    const unsub = api.subscribe(
      projectId,
      () => { void catchup(); },
      status => { if (status !== 'unauthorized') void catchup(); },
      {
        threadId,
        after: contiguousSeq(eventsRef.current),
        onEvent: incoming => {
          merge([incoming]);
          void catchup();
        },
      },
    );

    void catchup();
    const timer = setInterval(() => { void catchup(); }, 4000);
    return () => {
      stopped = true;
      ctrl.abort();
      clearInterval(timer);
      unsub();
    };
  }, [api, projectId, pageId, threadId]);

  // 5. @ Context search (PRD C2 / C3)
  useEffect(() => {
    if (!atOpen) return;
    const ctrl = new AbortController();
    setAtLoading(true);
    api
      .searchContext(projectId, { query: atQuery, limit: 40 }, ctrl.signal)
      .then(res => setAtResults(res.items))
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setAtResults([]);
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setAtLoading(false);
      });
    return () => ctrl.abort();
  }, [api, projectId, atOpen, atQuery]);

  // Code version warnings across runs on this page (PRD M9)
  const versionWarnings = useMemo(() => {
    if (!page) return [];
    const warns: string[] = [];
    const commits = new Set<string>();
    for (const rid of page.runs) {
      const r = runMap.get(rid)?.run;
      if (!r) continue;
      const prov = r.provenance ?? {};
      const commit = typeof prov.commit === 'string' ? prov.commit : null;
      if (!commit) {
        warns.push(zh
          ? `${shortRunLabel(r.name, r.id)}：缺少代码版本信息`
          : `${shortRunLabel(r.name, r.id)}: missing Git commit metadata`);
      } else {
        commits.add(commit);
        if (prov.dirty === true) {
          warns.push(zh
            ? `${shortRunLabel(r.name, r.id)}：存在未提交改动（${commit.slice(0, 8)}）`
            : `${shortRunLabel(r.name, r.id)}: uncommitted changes (${commit.slice(0, 8)} dirty)`);
        }
      }
    }
    if (commits.size > 1) {
      warns.push(zh
        ? `当前对比的实验来自 ${commits.size} 个不同代码提交，请核对指标口径一致性`
        : `Compared runs come from ${commits.size} different Git commits; verify metric definitions match.`);
    }
    return warns;
  }, [page, runMap, zh]);

  // Persist view changes via CAS PATCH
  async function persistView(next: { smooth?: number; x_axis?: XAxis; selection?: [number, number] | null }) {
    if (!page) return;
    if (externalChanged) {
      setPageError(zh
        ? '页面已被外部修改，请先点击「重新加载页面」再保存视图。'
        : 'Page was modified externally. Click "Reload page" before saving view changes.');
      return;
    }
    setSavingView(true);
    invalidateSnapshot();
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
      pageRef.current = updated;
      setPage(updated);
      onPageUpdated(updated);
      setPageError(null);
    } catch (err) {
      setPageError(errorText(err));
    } finally {
      setSavingView(false);
    }
  }

  function applyBoundsDraft() {
    const [a, b] = boundsDraft;
    if (!a.trim() && !b.trim()) {
      setSelection(null);
      void persistView({ selection: null });
      return;
    }
    if (!boundsValid(a, b)) {
      setPageError(zh ? '选区起止必须为有序的有限数值（起 ≤ 止）。' : 'Selection bounds must be ordered finite numbers (start ≤ end).');
      return;
    }
    const range: [number, number] = [Number(a), Number(b)];
    setSelection(range);
    void persistView({ selection: range });
  }

  async function compileSnapshot(messageText: string): Promise<ContextSnapshot | null> {
    if (!page || !selectedAgent) {
      setChatError(zh ? '请先在服务端配置至少一个可用的助手配置' : 'Configure at least one available agent profile on the server first.');
      return null;
    }
    if (externalChanged) {
      setChatError(zh ? '页面已被外部修改，请先重新加载页面再编译上下文。' : 'Page was modified externally. Reload the page before compiling context.');
      return null;
    }
    setCompiling(true);
    setChatError(null);
    try {
      const snap = await api.compileContext(projectId, {
        page_id: page.id,
        message: messageText,
        agent: selectedAgent,
        references: references.map(r => r.address),
        removed,
      });
      const latest = await api.page(projectId, pageId);
      pageRef.current = latest;
      setPage(latest);
      setSnapshot(snap);
      snapshotRef.current = snap;
      const changed = latest.revision !== snap.payload.page_revision;
      setStaleSnapshot(changed);
      setExternalChanged(changed);
      setRequestKey(makeRequestKey());
      return snap;
    } catch (err) {
      setChatError(errorText(err));
      return null;
    } finally {
      setCompiling(false);
    }
  }

  async function sendFrozenSnapshot(snap: ContextSnapshot, key: string) {
    if (!page) return;
    setSending(true);
    setChatError(null);
    let attemptedStart = false;
    try {
      // Pre-send CAS freshness verification (prevents sending stale frozen preview)
      const latest = await api.page(projectId, pageId);
      pageRef.current = latest;
      setPage(latest);
      if (latest.revision !== snap.payload.page_revision || latest.status !== 'open') {
        setStaleSnapshot(true);
        setExternalChanged(true);
        throw new Error(zh
          ? '页面状态已在外部变更，请重新编译并预览上下文后再发送。'
          : 'Page state changed externally. Recompile and preview context before sending.');
      }
      attemptedStart = true;
      await api.startTurn(projectId, page.thread_id, {
        snapshot_id: snap.id,
        request_key: key,
      });
      setSendPending(false);
      setDraft('');
      setSnapshot(null);
      snapshotRef.current = null;
      setStaleSnapshot(false);
      setRequestKey(makeRequestKey());
      setTimeout(() => chatEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 60);
    } catch (err) {
      if (uncertainSend(attemptedStart, err instanceof ApiError ? err.status : undefined)) {
        setSendPending(true);
      } else {
        setSendPending(false);
        if (err instanceof ApiError && err.status === 409) setStaleSnapshot(true);
      }
      setChatError(errorText(err));
    } finally {
      setSending(false);
    }
  }

  async function handleSend(event: React.FormEvent) {
    event.preventDefault();
    if (!page) return;
    if (sendPending && snapshot) {
      await sendFrozenSnapshot(snapshot, requestKey);
      return;
    }
    const text = draft.trim();
    if (!text) return;
    let snap = snapshot;
    const refsKey = references.map(r => r.address).join('\0');
    const snapRefs = (snap?.payload.references ?? []).map(r => String(r.requested_address ?? r.address ?? '')).join('\0');
    if (
      !snap
      || staleSnapshot
      || snap.payload.message !== text
      || snap.payload.agent !== selectedAgent
      || snapRefs !== refsKey
    ) {
      snap = await compileSnapshot(text);
    }
    if (!snap) return;
    await sendFrozenSnapshot(snap, requestKey);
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
      const parsed: unknown = JSON.parse(saveBindings);
      if (!Array.isArray(parsed) || parsed.some(x => !x || typeof x !== 'object' || Array.isArray(x))) {
        throw new Error(zh
          ? '数值绑定必须是对象数组格式，例如 [{"ordinal": 0, "run_id": "...", "metric_key": "...", "statistic": "mean"}]'
          : 'Bindings must be a JSON array of objects, e.g. [{"ordinal": 0, "run_id": "...", "metric_key": "...", "statistic": "mean"}]');
      }
      const res = await api.saveAnswer(projectId, page.thread_id, saveTurnId, {
        path: savePath.trim(),
        bindings: parsed as JsonObject[],
        preview: previewOnly,
        require_complete: !allowUnverified,
        allow_unverified: allowUnverified,
        allow_partial: allowUnverified,
      });
      setSaveResult(res);
      if (res.saved) onProposalCreated();
    } catch (err) {
      setSaveError(errorText(err));
    } finally {
      setSaveBusy(false);
    }
  }

  async function handleResolveOverflow(blockIndex: string) {
    if (!snapshot) return;
    const address = `vis://${projectId}/context/${encodeURIComponent(snapshot.id)}/block/${blockIndex}`;
    try {
      const resolved = await api.resolve({ address });
      setOverflowPreview({ address, data: resolved.data });
    } catch (err) {
      setChatError(errorText(err));
    }
  }

  const turns = useMemo(() => projectAcpTurns(events), [events]);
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
        {pageError ? <span style={{ color: 'var(--status-err)' }}>{pageError}</span> : (zh ? '正在加载研究页…' : 'Loading research page…')}
      </div>
    );
  }

  const shortTitle = page.metric_key.split('/').slice(-2).join(' / ');
  const overflowKeys = snapshot ? Object.keys(snapshot.payload.overflow_blocks ?? {}) : [];
  const xAxisLabel = (axis: XAxis) => {
    if (axis === 'timestamp') return zh ? '时间' : 'time';
    if (axis === 'record') return zh ? '记录' : 'record';
    if (axis === 'step') return zh ? '步数' : 'step';
    return zh ? '默认' : 'defined';
  };
  const chartXLabel = xAxis === 'timestamp'
    ? (zh ? '时间' : 'time')
    : xAxis === 'record'
    ? (zh ? '记录' : 'record')
    : (zh ? '步数' : 'step');
  const contextKindLabel = (kind: (typeof REMOVABLE_CONTEXTS)[number]) => {
    if (!zh) return kind;
    switch (kind) {
      case 'code': return '代码';
      case 'brief': return '简介';
      case 'card': return '指标卡';
      case 'notes': return '笔记';
      case 'ideas': return '想法';
      case 'comments': return '评论';
    }
  };

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* LEFT COLUMN: Sticky Brushable Chart + Trend Judgment + Metric Card + Comments */}
      <div className="flex w-[56%] min-w-[420px] flex-col overflow-hidden border-r border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        {/* Quiet Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 px-7 pb-3 pt-5">
          <div className="flex min-w-0 items-center gap-3">
            <h1 className="truncate text-[17px] font-semibold tracking-tight" title={page.metric_key}>
              {shortTitle}
            </h1>
            <span className="shrink-0 font-mono-num text-[11px] text-[var(--ink-muted)]">
              {zh ? `版本 ${page.revision}` : `rev ${page.revision}`}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {externalChanged && (
              <Button size="sm" variant="outline" onClick={() => void loadPage()}>
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{zh ? '重新加载页面' : 'Reload page'}</span>
              </Button>
            )}
            <Popover>
              <PopoverTrigger asChild>
                <Button variant="ghost" size="icon-sm" title={zh ? '图表视图选项' : 'Chart view options'}>
                  <SlidersHorizontal className="h-3.5 w-3.5" strokeWidth={1.6} />
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-72 space-y-3.5 text-xs">
                <div className="space-y-1.5">
                  <div className="flex justify-between">
                    <span className="text-[var(--ink-secondary)]">{zh ? '平滑系数' : 'EMA smoothing'}</span>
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
                  <div className="text-[var(--ink-secondary)]">{zh ? '横轴' : 'X axis'}</div>
                  <div className="grid grid-cols-2 gap-1">
                    {(['defined', 'step', 'record', 'timestamp'] as XAxis[]).map(axis => (
                      <button
                        key={axis}
                        type="button"
                        onClick={() => {
                          setXAxis(axis);
                          setSelection(null);
                          setBoundsDraft(['', '']);
                          void persistView({ x_axis: axis, selection: null });
                        }}
                        className={cn(
                          'rounded-md px-2 py-1 font-mono-num text-xs cursor-pointer',
                          xAxis === axis
                            ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]'
                            : 'text-[var(--ink-muted)] hover:bg-[var(--bg-hover)]',
                        )}
                      >
                        {xAxisLabel(axis)}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="flex items-center justify-between border-t border-[var(--border-subtle)] pt-3">
                  <span className="text-[var(--ink-secondary)]">{zh ? '对数纵轴' : 'Log Y axis'}</span>
                  <input type="checkbox" checked={logY} onChange={e => setLogY(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" />
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[var(--ink-secondary)]">{zh ? '显示图例' : 'Show legend'}</span>
                  <input type="checkbox" checked={showLegend} onChange={e => setShowLegend(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" />
                </div>
                <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
                  <div className="text-[var(--ink-secondary)]">
                    {zh ? `精确选区（${xAxisLabel(xAxis)}）` : `Exact range (${xAxisLabel(xAxis)})`}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Input
                      value={boundsDraft[0]}
                      onChange={e => setBoundsDraft([e.target.value, boundsDraft[1]])}
                      placeholder={zh ? '起' : 'Start'}
                      className="h-7 font-mono-num text-xs"
                    />
                    <span>–</span>
                    <Input
                      value={boundsDraft[1]}
                      onChange={e => setBoundsDraft([boundsDraft[0], e.target.value])}
                      placeholder={zh ? '止' : 'End'}
                      className="h-7 font-mono-num text-xs"
                    />
                    <Button size="sm" variant="secondary" onClick={applyBoundsDraft}>
                      {zh ? '应用' : 'Apply'}
                    </Button>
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
              height={224}
              theme={theme}
              logY={logY}
              showLegend={showLegend}
              enableZoom
              brushRange={selection}
              highlightRange={highlightRange}
              evidenceRanges={evidenceRanges}
              onBrush={range => {
                setSelection(range);
                setBoundsDraft([String(range[0]), String(range[1])]);
                void persistView({ selection: range });
              }}
              xLabel={chartXLabel}
            />
          </div>

          <div className="mt-2 flex min-h-[20px] items-center justify-between text-xs">
            {selection ? (
              <div className="flex items-center gap-2">
                <span className="font-mono-num" style={{ color: 'var(--accent)' }}>
                  {zh
                    ? `已刷选 ${selection[0]}..${selection[1]}（${xAxisLabel(xAxis)}）`
                    : `Brushed ${selection[0]}..${selection[1]} (${xAxisLabel(xAxis)})`}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setSelection(null);
                    setBoundsDraft(['', '']);
                    void persistView({ selection: null });
                  }}
                  className="text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer"
                >
                  {zh ? '清除' : 'Clear'}
                </button>
              </div>
            ) : (
              <span className="text-[var(--ink-muted)]">
                {zh
                  ? '在曲线上拖选区间或滚轮缩放，选区自动进入右侧上下文'
                  : 'Drag across the chart to brush a range or scroll to zoom; selection attaches to the prompt context'}
              </span>
            )}
            {savingView && <span className="text-[var(--ink-muted)]">{zh ? '保存视图中…' : 'Saving view…'}</span>}
          </div>
        </div>

        {/* Scrollable Editorial Body */}
        <div className="flex-1 space-y-6 overflow-y-auto px-7 py-6">
          {externalChanged && (
            <div className="flex items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-xs" style={{ background: 'var(--status-warn-soft)', color: 'var(--status-warn)' }}>
              <span>
                {zh
                  ? '检测到页面被外部修改（版本变更），旧上下文预览已失效，请重新加载。'
                  : 'Page was modified externally (revision changed). Previous context preview is stale; please reload.'}
              </span>
              <Button size="sm" variant="outline" onClick={() => void loadPage()}>
                {zh ? '重新加载' : 'Reload'}
              </Button>
            </div>
          )}

          {pageError && (
            <div className="rounded-xl px-3.5 py-2.5 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
              {pageError}
            </div>
          )}

          {/* Code Version Warnings (PRD M9) */}
          {versionWarnings.length > 0 && (
            <div className="space-y-1 rounded-xl p-3 text-xs" style={{ background: 'var(--status-warn-soft)', color: 'var(--status-warn)' }}>
              <div className="flex items-center gap-1.5 font-medium">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>{zh ? '代码版本提示' : 'Code version warnings'}</span>
              </div>
              {versionWarnings.map((w, i) => <div key={i}>• {w}</div>)}
            </div>
          )}

          {/* Clean Statistics Summary */}
          {metricData && metricData.series.length > 0 && (
            <section className="space-y-2.5">
              <div className="flex items-center justify-between text-xs text-[var(--ink-muted)]">
                <span>{zh ? '数据摘要（未平滑原始观测统计）' : 'Summary statistics (unsmoothed raw observations)'}</span>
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
                        <span>{zh ? '均值' : 'mean'} <b className="text-[var(--ink-primary)]">{formatCompactNumber(s.statistics.mean, 4)}</b></span>
                        <span>{zh ? '最小' : 'min'} {formatCompactNumber(s.statistics.min, 3)}</span>
                        <span>{zh ? '最大' : 'max'} {formatCompactNumber(s.statistics.max, 3)}</span>
                        <span className="text-[var(--ink-muted)]">{zh ? `${s.original_count} 个点` : `${s.original_count} pts`}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Trend Judgment / Analyses + Chart Comments (PRD M6, M7, M11) */}
          <AnalysisAndCommentsPanel
            api={api}
            projectId={projectId}
            pageId={page.id}
            metricKey={page.metric_key}
            runIds={page.runs}
            analyses={page.analyses ?? []}
            selection={selection}
            revision={revision}
            onHighlightRange={setHighlightRange}
            onEvidenceRanges={setEvidenceRanges}
            onProposalCreated={onProposalCreated}
          />

          {/* Metric Card + Citation Source Viewer + Structured Chain (PRD M1, M3, M10, M12) */}
          <MetricCardPanel
            api={api}
            projectId={projectId}
            metricKey={page.metric_key}
            runIds={page.runs}
            onVisLink={onVisLink}
            onOpenEpisodes={onOpenEpisodes}
          />
        </div>
      </div>

      {/* RIGHT COLUMN: Calm Collaborative Agent Notebook */}
      <div className="flex min-w-[340px] flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
        <div className="flex-1 overflow-y-auto px-7 py-6">
          <AcpTurnThread
            turns={turns}
            onPermission={handlePermission}
            onSaveAnswer={tid => {
              setSaveTurnId(tid);
              setSaveBindings('[]');
              setAllowUnverified(false);
              setSaveResult(null);
              setSaveError(null);
            }}
            onVisLink={onVisLink}
          />
          <div ref={chatEndRef} />
        </div>

        {/* Quiet Rounded Composer */}
        <div className="shrink-0 px-6 pb-5 pt-2">
          {chatError && (
            <div className="mb-2 rounded-xl px-3.5 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
              {chatError}
            </div>
          )}

          {sendPending && (
            <div className="mb-2 flex items-center justify-between gap-2 rounded-xl px-3.5 py-2 text-xs" style={{ background: 'var(--status-warn-soft)', color: 'var(--status-warn)' }}>
              <span>
                {zh
                  ? '发送结果不确定，已锁定编辑。请重试同一冻结请求（不会创建重复回合）。'
                  : 'Send outcome uncertain; editing is locked. Retry the same frozen request (will not create duplicate turns).'}
              </span>
              <Button size="sm" variant="outline" disabled={sending} onClick={() => snapshot && void sendFrozenSnapshot(snapshot, requestKey)}>
                {zh ? '重试原发送' : 'Retry send'}
              </Button>
            </div>
          )}

          <form
            onSubmit={handleSend}
            className="space-y-2.5 rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 transition-colors focus-within:border-[var(--border-strong)]"
            style={{ boxShadow: 'var(--shadow-card)' }}
          >
            {/* Active selection + @ referenced context chips (PRD C2 / C3 / C6) */}
            {(selection || references.length > 0) && (
              <div className="flex flex-wrap items-center gap-1.5">
                {selection && (
                  <span
                    className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono-num text-xs"
                    style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                  >
                    {zh ? `@选区 ${selection[0]}..${selection[1]}` : `@range ${selection[0]}..${selection[1]}`}
                    <button
                      type="button"
                      disabled={sendPending}
                      onClick={() => {
                        setSelection(null);
                        setBoundsDraft(['', '']);
                        void persistView({ selection: null });
                      }}
                      className="cursor-pointer hover:opacity-70"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                )}
                {references.map(ref => (
                  <span
                    key={ref.address}
                    className="inline-flex max-w-[240px] items-center gap-1 rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 text-xs text-[var(--ink-secondary)]"
                    title={ref.address}
                  >
                    <span className="font-mono-num text-[10px] uppercase text-[var(--ink-muted)]">{ref.kind}</span>
                    <span className="truncate">{ref.title}</span>
                    <button
                      type="button"
                      disabled={sendPending}
                      onClick={() => {
                        setReferences(prev => prev.filter(x => x.address !== ref.address));
                        invalidateSnapshot();
                      }}
                      className="cursor-pointer hover:text-[var(--ink-primary)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <textarea
              rows={2}
              value={draft}
              disabled={sendPending}
              onChange={e => {
                setDraft(e.target.value);
                invalidateSnapshot();
              }}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend(e);
                }
              }}
              placeholder={
                agents.length === 0
                  ? (zh ? '服务端未配置助手配置（可通过启动参数启用）' : 'No agent profiles configured on server (enable via vis serve --agent-profiles)')
                  : (zh ? '基于左侧曲线提问…（可点击下方引用按钮添加对象，按回车发送）' : 'Ask about the chart on the left… (click Reference below to attach context, Enter to send)')
              }
              className="w-full resize-none bg-transparent px-1 text-[14px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none disabled:opacity-60"
            />

            <div className="flex items-center justify-between pt-1">
              <div className="flex flex-wrap items-center gap-1">
                {/* @ Context Search Picker (PRD C2 & C3) */}
                <Popover open={atOpen} onOpenChange={setAtOpen}>
                  <PopoverTrigger asChild>
                    <Button type="button" variant="ghost" size="sm" disabled={sendPending}>
                      <AtSign className="h-3.5 w-3.5" strokeWidth={1.6} />
                      <span>{zh ? '引用' : 'Reference'}</span>
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="start" className="w-80 space-y-2.5 text-xs">
                    <Input
                      value={atQuery}
                      onChange={e => setAtQuery(e.target.value)}
                      placeholder={zh ? '搜索实验 / 分组 / 指标 / 笔记 / 想法 / 代码 / 轨迹 / 对话…' : 'Search runs, groups, metrics, notes, ideas, code, episodes, threads…'}
                      className="h-8 text-xs"
                      autoFocus
                    />
                    <div className="max-h-64 space-y-1 overflow-y-auto">
                      {atLoading ? (
                        <div className="py-4 text-center text-[var(--ink-muted)]">{zh ? '搜索中…' : 'Searching…'}</div>
                      ) : atResults.length === 0 ? (
                        <div className="py-4 text-center text-[var(--ink-muted)]">{zh ? '没有匹配项' : 'No matches found'}</div>
                      ) : (
                        atResults.map(item => {
                          const exists = references.some(r => r.address === item.address);
                          return (
                            <button
                              key={item.address}
                              type="button"
                              disabled={exists}
                              onClick={() => {
                                setReferences(prev => [...prev, { address: item.address, title: item.title, kind: item.kind }]);
                                invalidateSnapshot();
                                setAtOpen(false);
                              }}
                              className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-45 cursor-pointer"
                            >
                              <div className="min-w-0">
                                <div className="truncate font-medium text-[var(--ink-primary)]">{item.title}</div>
                                <div className="truncate font-mono-num text-[10px] text-[var(--ink-muted)]">{item.address}</div>
                              </div>
                              <Badge variant="neutral">{item.kind}</Badge>
                            </button>
                          );
                        })
                      )}
                    </div>
                  </PopoverContent>
                </Popover>

                {/* Context Controls & Preview */}
                <Popover>
                  <PopoverTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      title={zh ? '上下文' : 'Context'}
                      aria-label={zh ? '上下文' : 'Context'}
                    >
                      <Paperclip className="h-3.5 w-3.5" strokeWidth={1.6} />
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="start" className="w-80 space-y-3 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-[var(--ink-primary)]">
                        {zh ? '默认上下文与裁剪' : 'Default context & pruning'}
                      </span>
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        disabled={compiling || !selectedAgent || sendPending}
                        title={compiling ? (zh ? '编译中…' : 'Compiling…') : (zh ? '预览发送文本' : 'Preview prompt')}
                        aria-label={zh ? '预览发送文本' : 'Preview prompt'}
                        onClick={async () => {
                          const s = await compileSnapshot(draft.trim() || (zh ? '预览当前上下文' : 'Preview current context'));
                          if (s) setPromptPeekOpen(true);
                        }}
                      >
                        <Eye className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                    <div className="space-y-1 text-[var(--ink-secondary)]">
                      <div>• {zh ? '指标' : 'Metric'}: {page.metric_key}</div>
                      <div>
                        • {zh
                          ? `实验：${page.runs.length} 个（含精确原始统计）`
                          : `Runs: ${page.runs.length} (with exact raw statistics)`}
                      </div>
                      <div>
                        • {zh
                          ? `视图：${xAxisLabel(xAxis)} · 平滑 ${smooth.toFixed(2)}${selection ? ` · 选区 ${selection[0]}..${selection[1]}` : ''}`
                          : `View: ${xAxisLabel(xAxis)} · EMA ${smooth.toFixed(2)}${selection ? ` · range ${selection[0]}..${selection[1]}` : ''}`}
                      </div>
                    </div>
                    <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2.5">
                      <div className="text-[var(--ink-muted)]">
                        {zh ? '可选移除的默认块：' : 'Optional blocks to exclude:'}
                      </div>
                      <div className="grid grid-cols-3 gap-1.5">
                        {REMOVABLE_CONTEXTS.map(kind => (
                          <label key={kind} className="flex items-center gap-1.5 cursor-pointer">
                            <input
                              type="checkbox"
                              disabled={sendPending}
                              checked={removed.includes(kind)}
                              onChange={e => {
                                setRemoved(prev => (e.target.checked ? [...prev, kind] : prev.filter(x => x !== kind)));
                                invalidateSnapshot();
                              }}
                            />
                            <span className="font-mono-num">{contextKindLabel(kind)}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  </PopoverContent>
                </Popover>

                {agents.length > 0 && (
                  <Select
                    size="sm"
                    value={selectedAgent}
                    disabled={sendPending}
                    onValueChange={v => {
                      setSelectedAgent(v);
                      invalidateSnapshot();
                    }}
                    ariaLabel={zh ? '选择助手' : 'Select agent'}
                    options={agents.map(a => ({
                      value: a.id,
                      label: `${a.label}${!a.available ? (zh ? '（不可用）' : ' (unavailable)') : ''}`,
                      disabled: !a.enabled || !a.available,
                    }))}
                    className="max-w-[180px] border-transparent bg-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]"
                  />
                )}
              </div>

              {activeTurn ? (
                <Button type="button" size="icon" variant="destructive" onClick={() => void handleCancelTurn(activeTurn.id)} title={zh ? '停止生成' : 'Stop generation'}>
                  <Square className="h-3.5 w-3.5 fill-current" />
                </Button>
              ) : (
                <Button
                  type="submit"
                  size="icon"
                  disabled={sending || compiling || (!sendPending && !draft.trim()) || !selectedAgent || externalChanged}
                  title={sendPending ? (zh ? '重试冻结发送' : 'Retry frozen send') : (zh ? '发送' : 'Send')}
                >
                  <ArrowUp className="h-4 w-4" strokeWidth={1.8} />
                </Button>
              )}
            </div>
          </form>
        </div>
      </div>

      {/* Frozen Prompt Preview Center Peek (PRD C4: exact text, budget, overflow blocks, v3 branches) */}
      <Dialog open={promptPeekOpen && snapshot !== null} onOpenChange={setPromptPeekOpen}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>{zh ? '冻结发送内容预览' : 'Frozen prompt preview'}</DialogTitle>
            <DialogDescription className="font-mono-num">
              {zh
                ? `快照 ${snapshot?.id} · 版本 ${snapshot?.payload.page_revision} · 摘要 ${snapshot?.payload.prompt_hash.slice(0, 14)}`
                : `snapshot ${snapshot?.id} · rev ${snapshot?.payload.page_revision} · sha256 ${snapshot?.payload.prompt_hash.slice(0, 14)}`}
            </DialogDescription>
          </DialogHeader>
          {snapshot && (
            <div className="flex-1 space-y-4 overflow-y-auto p-6 text-xs">
              <div className="flex flex-wrap items-center gap-3 rounded-xl bg-[var(--bg-subtle)] px-3.5 py-2.5 font-mono-num text-[var(--ink-secondary)]">
                <span>
                  {zh ? '实际' : 'actual'}: {snapshot.payload.budget.actual_bytes} B / {snapshot.payload.budget.max_total_bytes} B
                </span>
                <span>{zh ? '提示词' : 'prompt'}: {snapshot.payload.budget.prompt_bytes} B</span>
                <span>{zh ? '渲染版本' : 'render'}: v{snapshot.payload.render_version}</span>
                {staleSnapshot && <Badge variant="warn">{zh ? '已过期' : 'Stale'}</Badge>}
              </div>

              {overflowKeys.length > 0 && (
                <div className="space-y-1.5 rounded-xl border border-[var(--border-subtle)] p-3">
                  <div className="font-medium text-[var(--ink-primary)]">
                    {zh
                      ? '超预算转为地址的上下文块（点击可解析核验）'
                      : 'Overflow context blocks converted to addresses (click to resolve & verify)'}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {overflowKeys.map(k => (
                      <Button key={k} size="sm" variant="outline" onClick={() => void handleResolveOverflow(k)}>
                        {zh ? `分块 #${k}` : `block #${k}`}
                      </Button>
                    ))}
                  </div>
                  {overflowPreview && (
                    <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded-lg bg-[var(--code-bg)] p-2.5 font-mono-num text-[11px]">
                      {overflowPreview.address}{'\n'}{JSON.stringify(overflowPreview.data, null, 2)}
                    </pre>
                  )}
                </div>
              )}

              {snapshot.payload.continuation_plan && (
                <div className="space-y-2">
                  <p className="text-[var(--ink-muted)]">{snapshot.payload.continuation_plan.memory_boundary}</p>
                  <Tabs value={promptBranch} onValueChange={v => setPromptBranch(v as 'native' | 'fallback')}>
                    <TabsList>
                      <TabsTrigger value="native">
                        {zh
                          ? `原生续接（${snapshot.payload.continuation_plan.native.prompt_hash.slice(0, 10)}）`
                          : `native (sha ${snapshot.payload.continuation_plan.native.prompt_hash.slice(0, 10)})`}
                      </TabsTrigger>
                      <TabsTrigger value="fallback">
                        {zh
                          ? `摘要回退（${snapshot.payload.continuation_plan.fallback.prompt_hash.slice(0, 10)}）`
                          : `fallback (sha ${snapshot.payload.continuation_plan.fallback.prompt_hash.slice(0, 10)})`}
                      </TabsTrigger>
                    </TabsList>
                  </Tabs>
                </div>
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

      {/* Save Answer as Verified Note Proposal Dialog (Strict Bindings, PRD I6) */}
      <Dialog open={saveTurnId !== null} onOpenChange={open => { if (!open) setSaveTurnId(null); }}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{zh ? '存为笔记提案（带冻结数值核验）' : 'Save as note proposal (frozen numeric verification)'}</DialogTitle>
            <DialogDescription>
              {zh
                ? '默认要求严格核对回答中的数字并绑定冻结证据地址；仅创建待审提案，绝不自动应用。'
                : 'Strictly verifies numbers in the answer against frozen evidence addresses by default; creates a pending proposal only and never auto-applies.'}
            </DialogDescription>
          </DialogHeader>
          <div className="flex-1 space-y-4 overflow-y-auto p-6">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[var(--ink-secondary)]">
                {zh ? '目标笔记路径' : 'Target note path'}
              </label>
              <Input
                value={savePath}
                onChange={e => {
                  setSavePath(e.target.value);
                  setSaveResult(null);
                }}
                className="font-mono-num text-xs"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[var(--ink-secondary)]">
                {zh
                  ? '显式数值绑定（先点「核验预览」查看各数值序号与候选项）'
                  : 'Explicit numeric bindings JSON (click "Preview verification" first to inspect token ordinals and candidates)'}
              </label>
              <Textarea
                value={saveBindings}
                onChange={e => {
                  setSaveBindings(e.target.value);
                  setSaveResult(null);
                }}
                className="min-h-[84px] font-mono-num text-xs"
              />
            </div>

            <label className="flex items-center gap-2 text-xs text-[var(--ink-secondary)] cursor-pointer">
              <input
                type="checkbox"
                checked={allowUnverified}
                onChange={e => {
                  setAllowUnverified(e.target.checked);
                  setSaveResult(null);
                }}
              />
              <span>
                {zh
                  ? '显式放行未核验或歧义数值（提案中将附带完整核验警告回执）'
                  : 'Explicitly allow unverified or ambiguous numbers (proposal will include full verification warnings)'}
              </span>
            </label>

            {saveError && (
              <div className="rounded-xl px-3.5 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
                {saveError}
              </div>
            )}

            {saveResult && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <Badge variant={saveResult.saved ? 'ok' : saveResult.complete ? 'ok' : 'warn'}>
                    {saveResult.saved
                      ? (zh ? '已创建待审提案（未自动应用）' : 'Pending proposal created (not auto-applied)')
                      : saveResult.complete
                      ? (zh ? '严格核验通过，可提交提案' : 'Strict verification passed; ready to submit')
                      : (zh ? '存在歧义或未匹配数值，请补充数值绑定后重试' : 'Ambiguous or unmatched numbers; add bindings and retry')}
                  </Badge>
                  <span className="font-mono-num text-[var(--ink-muted)]">
                    {zh
                      ? `冻结候选数：${saveResult.report.frozen_candidate_count} · 数值项：${saveResult.report.tokens.length}`
                      : `Frozen candidates: ${saveResult.report.frozen_candidate_count} · tokens: ${saveResult.report.tokens.length}`}
                  </span>
                </div>

                {saveResult.report.tokens.length > 0 && (
                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-xl border border-[var(--border-subtle)] bg-[var(--code-bg)] p-3 font-mono-num text-[11px]">
                    {JSON.stringify(saveResult.report.tokens, null, 2)}
                  </pre>
                )}

                {saveResult.proposal && (
                  <div className="overflow-hidden rounded-xl border border-[var(--border-subtle)]">
                    <DiffView diff={saveResult.proposal.diff} />
                  </div>
                )}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <Button variant="outline" size="sm" disabled={saveBusy || !savePath.trim()} onClick={() => void handleSaveAnswer(true)}>
                {zh ? '核验预览' : 'Preview verification'}
              </Button>
              <Button
                size="sm"
                disabled={saveBusy || !savePath.trim() || (!allowUnverified && !saveResult?.complete)}
                onClick={() => void handleSaveAnswer(false)}
              >
                {zh ? '创建待审提案' : 'Create proposal'}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
