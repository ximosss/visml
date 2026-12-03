import { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Layers, MessageSquareText, Sparkles, Wrench, X } from 'lucide-react';
import type {
  Api, EpisodeDetail, EpisodeStatus, EpisodeSummary, Run,
} from '../../lib/api';
import { formatCompactNumber, shortRunLabel } from '../../lib/colors';
import { cn } from '../../lib/cn';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs';

interface EpisodesViewProps {
  api: Api;
  projectId: string;
  runs: Run[];
  initialRunId?: string | null;
  initialStep?: number | null;
  initialEpisodeId?: string | null;
}

function tokenBgColor(value: number, minVal: number, maxVal: number): string {
  if (!Number.isFinite(value)) return 'transparent';
  const maxAbs = Math.max(Math.abs(minVal), Math.abs(maxVal), 1e-9);
  if (minVal < 0 && maxVal > 0) {
    const intensity = Math.min(0.65, (Math.abs(value) / maxAbs) * 0.65);
    return value >= 0
      ? `rgba(22, 163, 74, ${intensity.toFixed(3)})`
      : `rgba(220, 38, 38, ${intensity.toFixed(3)})`;
  }
  const span = Math.max(maxVal - minVal, 1e-9);
  const norm = Math.max(0, Math.min(1, (value - minVal) / span));
  return `rgba(37, 99, 235, ${(0.08 + norm * 0.55).toFixed(3)})`;
}

export function EpisodesView({
  api,
  projectId,
  runs,
  initialRunId = null,
  initialStep = null,
  initialEpisodeId = null,
}: EpisodesViewProps) {
  const [runFilter, setRunFilter] = useState(initialRunId ?? '');
  const [sampleFilter, setSampleFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<EpisodeStatus | ''>('');
  const [stepFilter, setStepFilter] = useState(initialStep !== null && initialStep !== undefined ? String(initialStep) : '');
  const [sortBy, setSortBy] = useState<'step' | 'reward' | 'num_turns' | 'num_tokens'>('step');
  const [descending, setDescending] = useState(true);

  const [items, setItems] = useState<EpisodeSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(initialEpisodeId);
  const [detail, setDetail] = useState<EpisodeDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [activeStream, setActiveStream] = useState<string>('');

  useEffect(() => {
    if (initialRunId !== null) setRunFilter(initialRunId);
  }, [initialRunId]);

  useEffect(() => {
    if (initialStep !== null && initialStep !== undefined) setStepFilter(String(initialStep));
  }, [initialStep]);

  useEffect(() => {
    if (initialEpisodeId) setSelectedId(initialEpisodeId);
  }, [initialEpisodeId]);

  const runNameMap = useMemo(() => {
    const m = new Map<string, string>();
    runs.forEach(r => m.set(r.id, shortRunLabel(r.name, r.id)));
    return m;
  }, [runs]);

  // Query episodes (POST /episodes/query, PRD L1 & L4)
  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    const parsedStep = stepFilter.trim() !== '' && Number.isInteger(Number(stepFilter)) && Number(stepFilter) >= 0
      ? Number(stepFilter)
      : null;

    api
      .queryEpisodes(
        projectId,
        {
          run_id: runFilter || null,
          sample_id: sampleFilter.trim() || null,
          status: statusFilter || null,
          step: parsedStep,
          sort_by: sortBy,
          descending,
          limit: 100,
          offset: 0,
        },
        ctrl.signal,
      )
      .then(res => {
        setItems(res.items);
        setTotal(res.total);
        if (!selectedId && res.items.length > 0) {
          setSelectedId(res.items[0].id);
        }
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : '加载 Episodes 失败');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [api, projectId, runFilter, sampleFilter, statusFilter, stepFilter, sortBy, descending]);

  // Load selected episode detail (GET /episodes/{id}, PRD L2 & L3)
  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    const ctrl = new AbortController();
    setDetailLoading(true);
    api
      .getEpisode(projectId, selectedId, ctrl.signal)
      .then(ep => {
        setDetail(ep);
        const streamNames = Object.keys(ep.streams ?? {});
        setActiveStream(prev => (prev && streamNames.includes(prev) ? prev : streamNames[0] ?? ''));
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : '读取 Episode 详情失败');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setDetailLoading(false);
      });
    return () => ctrl.abort();
  }, [api, projectId, selectedId]);

  const turnsGrouped = useMemo(() => {
    if (!detail) return [];
    const map = new Map<number, { messages: EpisodeDetail['messages']; tools: EpisodeDetail['tool_events'] }>();
    for (const m of detail.messages) {
      const entry = map.get(m.turn) ?? { messages: [], tools: [] };
      entry.messages.push(m);
      map.set(m.turn, entry);
    }
    for (const t of detail.tool_events) {
      const entry = map.get(t.turn) ?? { messages: [], tools: [] };
      entry.tools.push(t);
      map.set(t.turn, entry);
    }
    return [...map.entries()].sort((a, b) => a[0] - b[0]);
  }, [detail]);

  const streamStats = useMemo(() => {
    if (!detail || !activeStream || !detail.streams[activeStream]) return null;
    const vals = detail.streams[activeStream];
    if (vals.length === 0) return null;
    let min = Infinity;
    let max = -Infinity;
    for (const v of vals) {
      if (v < min) min = v;
      if (v > max) max = v;
    }
    return { vals, min, max };
  }, [detail, activeStream]);

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Left: Filterable Episode List (PRD L1 & L4) */}
      <aside className="flex w-[360px] shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <div className="space-y-2 border-b border-[var(--border-subtle)] p-3 text-xs">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 font-medium text-[var(--ink-primary)]">
              <MessageSquareText className="h-3.5 w-3.5 text-[var(--accent)]" />
              <span>Episodes ({total})</span>
            </span>
            <div className="flex items-center gap-1">
              <select
                value={sortBy}
                onChange={e => setSortBy(e.target.value as 'step' | 'reward' | 'num_turns' | 'num_tokens')}
                className="h-7 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 text-xs"
              >
                <option value="step">按步数</option>
                <option value="reward">按奖励</option>
                <option value="num_turns">按轮数</option>
                <option value="num_tokens">按 Tokens</option>
              </select>
              <Button size="icon-sm" variant="ghost" onClick={() => setDescending(d => !d)} title="切换升降序">
                {descending ? <ArrowDown className="h-3.5 w-3.5" /> : <ArrowUp className="h-3.5 w-3.5" />}
              </Button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <select
              value={runFilter}
              onChange={e => setRunFilter(e.target.value)}
              className="h-7 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 font-mono-num text-xs"
            >
              <option value="">全部 Runs</option>
              {runs.map(r => <option key={r.id} value={r.id}>{shortRunLabel(r.name, r.id)}</option>)}
            </select>
            <select
              value={statusFilter}
              onChange={e => setStatusFilter(e.target.value as EpisodeStatus | '')}
              className="h-7 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-xs"
            >
              <option value="">全部状态</option>
              <option value="normal">normal</option>
              <option value="error">error</option>
              <option value="timeout">timeout</option>
              <option value="truncated">truncated</option>
            </select>
          </div>

          <div className="flex items-center gap-1.5">
            <Input
              value={sampleFilter}
              onChange={e => setSampleFilter(e.target.value)}
              placeholder="按题目 sample_id 跨步对比…"
              className="h-7 font-mono-num text-xs"
            />
            <Input
              value={stepFilter}
              onChange={e => setStepFilter(e.target.value)}
              placeholder="step"
              className="h-7 w-20 font-mono-num text-xs"
            />
            {(runFilter || sampleFilter || statusFilter || stepFilter) && (
              <Button
                size="icon-sm"
                variant="ghost"
                onClick={() => {
                  setRunFilter('');
                  setSampleFilter('');
                  setStatusFilter('');
                  setStepFilter('');
                }}
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {error && (
            <div className="rounded-lg px-3 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
              {error}
            </div>
          )}
          {loading && items.length === 0 ? (
            <div className="space-y-2 p-2">
              {[1, 2, 3].map(i => <div key={i} className="h-16 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />)}
            </div>
          ) : items.length === 0 ? (
            <div className="px-4 py-10 text-center text-xs text-[var(--ink-muted)]">
              暂无匹配的 Episode 记录。训练中调用 <code className="font-mono-num">visml.log_episode(...)</code> 后即可在此查看对话与逐 Token 流。
            </div>
          ) : (
            items.map(ep => {
              const active = selectedId === ep.id;
              return (
                <button
                  key={ep.id}
                  type="button"
                  onClick={() => setSelectedId(ep.id)}
                  className={cn(
                    'flex w-full flex-col gap-1 rounded-xl border px-3 py-2.5 text-left text-xs transition-colors cursor-pointer',
                    active
                      ? 'border-[var(--border-strong)] bg-[var(--bg-subtle)]'
                      : 'border-transparent hover:bg-[var(--bg-hover)]',
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono-num font-medium text-[var(--ink-primary)]">{ep.sample_id}</span>
                    <Badge variant={ep.status === 'normal' ? 'ok' : ep.status === 'error' ? 'err' : 'warn'}>
                      {ep.status}
                    </Badge>
                  </div>
                  <div className="flex items-center justify-between gap-2 font-mono-num text-[11px] text-[var(--ink-muted)]">
                    <span className="truncate">{runNameMap.get(ep.run_id) ?? ep.run_id} · step {ep.step}</span>
                    <span className="shrink-0 font-semibold text-[var(--ink-primary)]">
                      R={ep.reward !== null ? formatCompactNumber(ep.reward, 3) : '—'}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 font-mono-num text-[10px] text-[var(--ink-muted)]">
                    <span>{ep.num_turns} turns</span>
                    <span>· {ep.num_tokens} tok</span>
                    {ep.sampling_group && <span>· grp {ep.sampling_group}</span>}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Right: Episode Conversation + Tool Viewer + Token Stream Coloring (PRD L2, L3, L4) */}
      <section className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
        {detailLoading && !detail ? (
          <div className="flex flex-1 items-center justify-center text-sm text-[var(--ink-muted)]">加载 Episode 详情…</div>
        ) : !detail ? (
          <div className="flex flex-1 items-center justify-center text-sm text-[var(--ink-muted)]">
            选择左侧 Episode 查看多轮对话、工具调用和逐 Token 数值流着色
          </div>
        ) : (
          <>
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-6 py-3.5 text-xs">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2">
                  <span className="font-mono-num text-[15px] font-semibold">{detail.sample_id}</span>
                  <Badge variant={detail.status === 'normal' ? 'ok' : detail.status === 'error' ? 'err' : 'warn'}>
                    {detail.status}
                  </Badge>
                  <span className="font-mono-num text-[var(--ink-muted)]">
                    step {detail.step} · {runNameMap.get(detail.run_id) ?? detail.run_id} · #{detail.sample_index}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-3 font-mono-num text-[11px] text-[var(--ink-secondary)]">
                  <span>总奖励: <b>{detail.reward !== null ? formatCompactNumber(detail.reward, 4) : '—'}</b></span>
                  {Object.entries(detail.reward_components).map(([k, v]) => (
                    <span key={k}>{k}={formatCompactNumber(v, 4)}</span>
                  ))}
                  <span className="text-[var(--ink-muted)]">{detail.num_turns} 轮 · {detail.num_tokens} tokens</span>
                </div>
              </div>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setRunFilter('');
                  setStepFilter('');
                  setSampleFilter(detail.sample_id);
                }}
              >
                <Layers className="h-3.5 w-3.5" />
                <span>对比同题跨步/跨 Run</span>
              </Button>
            </div>

            <div className="flex-1 overflow-y-auto px-6 py-5">
              <Tabs defaultValue="conversation" className="mx-auto max-w-4xl space-y-4">
                <TabsList>
                  <TabsTrigger value="conversation">对话与工具 ({detail.messages.length} 消息 / {detail.tool_events.length} 工具)</TabsTrigger>
                  <TabsTrigger value="tokens">
                    <Sparkles className="mr-1 h-3.5 w-3.5" />
                    逐 Token 数值流 ({detail.tokens.length} tok / {Object.keys(detail.streams).length} 流)
                  </TabsTrigger>
                </TabsList>

                {/* Conversation & Tool Viewer (PRD L2) */}
                <TabsContent value="conversation" className="space-y-4">
                  {turnsGrouped.length === 0 ? (
                    <p className="py-8 text-center text-xs text-[var(--ink-muted)]">该 Episode 未记录逐轮消息。</p>
                  ) : (
                    turnsGrouped.map(([turnNo, group]) => (
                      <div key={turnNo} className="space-y-2.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4" style={{ boxShadow: 'var(--shadow-card)' }}>
                        <div className="font-mono-num text-[11px] font-medium text-[var(--ink-muted)]">Turn {turnNo}</div>
                        {group.messages.map((m, idx) => (
                          <div key={idx} className="space-y-1">
                            <Badge variant={m.role === 'assistant' ? 'accent' : 'neutral'}>{m.role}</Badge>
                            <pre className="whitespace-pre-wrap rounded-xl bg-[var(--bg-canvas)] p-3 text-[13px] leading-relaxed font-sans">
                              {m.content}
                            </pre>
                          </div>
                        ))}
                        {group.tools.map((t, idx) => (
                          <div key={idx} className="space-y-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--code-bg)] p-3 font-mono-num text-xs">
                            <div className="flex items-center gap-2 font-medium">
                              <Wrench className="h-3.5 w-3.5 text-[var(--accent)]" />
                              <span>{t.name || t.kind || 'tool'}</span>
                              {t.status && <Badge variant="neutral">{t.status}</Badge>}
                            </div>
                            {(t.input !== undefined || t.arguments !== undefined) && (
                              <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-[11px] text-[var(--ink-secondary)]">
                                {JSON.stringify(t.input ?? t.arguments, null, 2)}
                              </pre>
                            )}
                            {(t.output !== undefined || t.result !== undefined) && (
                              <pre className="max-h-48 overflow-auto whitespace-pre-wrap border-t border-[var(--border-subtle)] pt-1.5 text-[11px]">
                                {JSON.stringify(t.output ?? t.result, null, 2)}
                              </pre>
                            )}
                          </div>
                        ))}
                      </div>
                    ))
                  )}
                </TabsContent>

                {/* Token Stream Coloring Viewer (PRD L3) */}
                <TabsContent value="tokens" className="space-y-4">
                  {detail.tokens.length === 0 ? (
                    <p className="py-8 text-center text-xs text-[var(--ink-muted)]">该 Episode 未记录逐 Token 数据。</p>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 text-xs">
                        <div className="flex items-center gap-2">
                          <span className="text-[var(--ink-muted)]">着色数值流：</span>
                          <select
                            value={activeStream}
                            onChange={e => setActiveStream(e.target.value)}
                            className="h-7 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 font-mono-num text-xs"
                          >
                            {Object.keys(detail.streams).length === 0 && <option value="">无数值流</option>}
                            {Object.keys(detail.streams).map(name => (
                              <option key={name} value={name}>{name}</option>
                            ))}
                          </select>
                        </div>
                        {streamStats && (
                          <div className="font-mono-num text-[11px] text-[var(--ink-muted)]">
                            min {formatCompactNumber(streamStats.min, 4)} · max {formatCompactNumber(streamStats.max, 4)}
                          </div>
                        )}
                      </div>

                      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 font-mono-num text-[13px] leading-8">
                        {detail.tokens.map((tok, i) => {
                          const val = streamStats?.vals[i];
                          const bg = val !== undefined && streamStats
                            ? tokenBgColor(val, streamStats.min, streamStats.max)
                            : 'transparent';
                          return (
                            <span
                              key={i}
                              style={{ background: bg }}
                              title={val !== undefined ? `#${i} ${activeStream}=${val}` : `#${i}`}
                              className="inline whitespace-pre-wrap rounded-xs px-0.5 transition-opacity hover:ring-1 hover:ring-[var(--accent)]"
                            >
                              {tok}
                            </span>
                          );
                        })}
                      </div>
                    </>
                  )}
                </TabsContent>
              </Tabs>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
