import { useEffect, useMemo, useState } from 'react';
import {
  ArrowDown, ArrowUp, ChevronDown, ChevronRight, Copy, ExternalLink, Info,
  Layers, Maximize2, MessageSquareText, MoreHorizontal, Search, Sparkles, Wrench, X,
} from 'lucide-react';
import type {
  Api, EpisodeDetail, EpisodeStatus, EpisodeSummary, Run,
} from '../../lib/api';
import {
  computeTokenStreamStats, structureRolloutConversation, tokenStreamBgColor,
} from '../../lib/rollouts';
import { formatCompactNumber, runColor, shortRunLabel } from '../../lib/colors';
import { cn } from '../../lib/cn';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { RunStatusDot } from '../../components/notebook/StatusGlyph';

interface RolloutsViewProps {
  api: Api;
  projectId: string;
  runs: Run[];
  revision: number;
  initialRunId?: string | null;
  initialStep?: number | null;
  initialEpisodeId?: string | null;
  onInspectRun: (runId: string) => void;
}

const PAGE_SIZE = 40;

interface RolloutInspectorBodyProps {
  detail: EpisodeDetail;
  runLabel: string;
  runDotColor: string;
  defaultSystemExpanded: boolean;
  onCompareSample: (sampleId: string) => void;
  onInspectRun: (runId: string) => void;
  onPopUp?: () => void;
}

function RolloutInspectorBody({
  detail,
  runLabel,
  runDotColor,
  defaultSystemExpanded,
  onCompareSample,
  onInspectRun,
  onPopUp,
}: RolloutInspectorBodyProps) {
  const [systemOpen, setSystemOpen] = useState(defaultSystemExpanded);
  const [viewMode, setViewMode] = useState<'conversation' | 'tokens'>('conversation');
  const streamNames = useMemo(() => Object.keys(detail.streams ?? {}), [detail.streams]);
  const [activeStream, setActiveStream] = useState<string>(() => streamNames[0] ?? '');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    setSystemOpen(defaultSystemExpanded);
  }, [detail.id, defaultSystemExpanded]);

  useEffect(() => {
    setActiveStream(prev => (prev && streamNames.includes(prev) ? prev : streamNames[0] ?? ''));
  }, [streamNames]);

  const structured = useMemo(() => structureRolloutConversation(detail), [detail]);
  const streamVals = activeStream ? detail.streams?.[activeStream] : undefined;
  const streamStats = useMemo(() => computeTokenStreamStats(streamVals), [streamVals]);
  const rewardEntries = useMemo(() => Object.entries(detail.reward_components ?? {}), [detail.reward_components]);

  function handleCopy(id: string, text: string) {
    void navigator.clipboard?.writeText(text);
    setCopiedId(id);
    window.setTimeout(() => setCopiedId(curr => (curr === id ? null : curr)), 1200);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Top Action Strip with Pop up button (Sketch 6 top-right) */}
      <div className={cn(
        'flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/55 px-4 py-2 text-xs',
        !onPopUp && 'pr-12',
      )}>
        <div className="flex flex-wrap items-center gap-2 font-mono-num">
          <span className="h-2 w-2 rounded-full" style={{ background: runDotColor }} />
          <button
            type="button"
            onClick={() => onInspectRun(detail.run_id)}
            className="font-medium text-[var(--ink-primary)] hover:text-[var(--accent)] hover:underline cursor-pointer"
          >
            {runLabel}
          </button>
          <span className="text-[var(--ink-muted)]">/</span>
          <span className="font-semibold text-[var(--ink-primary)]">{detail.sample_id}</span>
          <Badge variant={detail.status === 'normal' ? 'ok' : detail.status === 'error' ? 'err' : 'warn'}>
            {detail.status}
          </Badge>
          <span className="text-[var(--ink-muted)]">step {detail.step}</span>
        </div>

        <div className="flex items-center gap-1.5">
          {detail.tokens.length > 0 && (
            <div className="inline-flex rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setViewMode('conversation')}
                className={cn(
                  'rounded-md px-2 py-0.5 transition-colors cursor-pointer',
                  viewMode === 'conversation'
                    ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]'
                    : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
                )}
              >
                Conversation
              </button>
              <button
                type="button"
                onClick={() => setViewMode('tokens')}
                className={cn(
                  'inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors cursor-pointer',
                  viewMode === 'tokens'
                    ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]'
                    : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
                )}
              >
                <Sparkles className="h-3 w-3" />
                <span>Tokens ({detail.tokens.length})</span>
              </button>
            </div>
          )}

          <Button size="sm" variant="ghost" onClick={() => onCompareSample(detail.sample_id)} title="筛选同一题目的跨步/跨 Run 结果">
            <Layers className="h-3.5 w-3.5" />
            <span>同题对比</span>
          </Button>

          {onPopUp && (
            <Button size="sm" variant="outline" onClick={onPopUp} title="弹出大窗查看完整对话">
              <Maximize2 className="h-3.5 w-3.5" />
              <span>Pop up</span>
            </Button>
          )}
        </div>
      </div>

      {/* Sketch 6 Two-Column Body: Left "info" column + Right Conversation Timeline */}
      <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-[var(--border-subtle)] overflow-hidden lg:grid-cols-[230px_1fr] lg:divide-x lg:divide-y-0">
        {/* Left Column: info */}
        <aside className="space-y-4 overflow-y-auto bg-[var(--bg-canvas)]/55 p-4 text-xs">
          <div className="space-y-2">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">Info</div>
            <dl className="space-y-1.5 font-mono-num">
              <div className="flex items-center justify-between gap-2">
                <dt className="text-[var(--ink-muted)]">reward</dt>
                <dd className="font-semibold text-[var(--ink-primary)]">
                  {detail.reward !== null ? formatCompactNumber(detail.reward, 4) : '—'}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-[var(--ink-muted)]">step</dt>
                <dd>{detail.step}</dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-[var(--ink-muted)]">split</dt>
                <dd>{detail.split || '—'}</dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-[var(--ink-muted)]">sample #</dt>
                <dd>{detail.sample_index}</dd>
              </div>
              {detail.sampling_group && (
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-[var(--ink-muted)]">group</dt>
                  <dd className="truncate">{detail.sampling_group}</dd>
                </div>
              )}
              <div className="flex items-center justify-between gap-2">
                <dt className="text-[var(--ink-muted)]">turns / tok</dt>
                <dd>{detail.num_turns} / {detail.num_tokens}</dd>
              </div>
            </dl>
          </div>

          {rewardEntries.length > 0 && (
            <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
                Reward Components
              </div>
              <div className="space-y-1.5">
                {rewardEntries.map(([name, val]) => (
                  <div key={name} className="space-y-0.5 font-mono-num text-[11px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[var(--ink-secondary)]" title={name}>{name}</span>
                      <span className="font-medium text-[var(--ink-primary)]">{formatCompactNumber(val, 4)}</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {streamNames.length > 0 && (
            <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
                Token Stream
              </div>
              <select
                value={activeStream}
                onChange={e => {
                  setActiveStream(e.target.value);
                  setViewMode('tokens');
                }}
                className="h-7 w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 font-mono-num text-[11px]"
              >
                {streamNames.map(s => <option key={s} value={s}>{s}</option>)}
              </select>
              {streamStats && (
                <div className="grid grid-cols-3 gap-1 rounded-lg bg-[var(--bg-subtle)] p-2 text-center font-mono-num text-[10px]">
                  <div>
                    <div className="text-[var(--ink-muted)]">min</div>
                    <div>{formatCompactNumber(streamStats.min, 3)}</div>
                  </div>
                  <div>
                    <div className="text-[var(--ink-muted)]">mean</div>
                    <div>{formatCompactNumber(streamStats.mean, 3)}</div>
                  </div>
                  <div>
                    <div className="text-[var(--ink-muted)]">max</div>
                    <div>{formatCompactNumber(streamStats.max, 3)}</div>
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="border-t border-[var(--border-subtle)] pt-3">
            <button
              type="button"
              onClick={() => onInspectRun(detail.run_id)}
              className="inline-flex items-center gap-1.5 text-[11px] text-[var(--accent)] hover:underline cursor-pointer"
            >
              <ExternalLink className="h-3 w-3" />
              <span>查看 Run 配置与日志</span>
            </button>
          </div>
        </aside>

        {/* Right Column: Sketch 6 Conversation Timeline or Token Heatmap */}
        <div className="overflow-y-auto bg-[var(--bg-surface)] p-5">
          {viewMode === 'tokens' && detail.tokens.length > 0 ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--ink-muted)]">
                <span>
                  着色流：<code className="font-mono-num font-medium text-[var(--ink-primary)]">{activeStream || 'none'}</code>
                  （悬停单个 Token 查看精确数值）
                </span>
                {streamStats && (
                  <span className="font-mono-num text-[11px]">
                    [{formatCompactNumber(streamStats.min, 4)}, {formatCompactNumber(streamStats.max, 4)}]
                  </span>
                )}
              </div>
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4 font-mono-num text-[13px] leading-8">
                {detail.tokens.map((tok, idx) => {
                  const val = streamVals?.[idx];
                  const bg = val !== undefined && streamStats
                    ? tokenStreamBgColor(val, streamStats.min, streamStats.max)
                    : 'transparent';
                  return (
                    <span
                      key={idx}
                      style={{ background: bg }}
                      title={val !== undefined ? `#${idx} ${activeStream}=${val}` : `#${idx}`}
                      className="inline whitespace-pre-wrap rounded-xs px-0.5 hover:ring-1 hover:ring-[var(--accent)]"
                    >
                      {tok}
                    </span>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Collapsible LLM system prompt (Sketch 6 top block) */}
              {structured.systemPrompts.length > 0 && (
                <div className="space-y-2">
                  <button
                    type="button"
                    onClick={() => setSystemOpen(v => !v)}
                    className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer"
                  >
                    {systemOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                    <span>LLM system prompt</span>
                    <span className="font-mono-num text-[11px] font-normal text-[var(--ink-muted)]">
                      ({structured.systemPrompts.length})
                    </span>
                  </button>

                  {systemOpen && structured.systemPrompts.map((msg, idx) => (
                    <div key={`sys-${idx}`} className="grid grid-cols-[1fr_104px] items-start gap-3">
                      <div className="group relative rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                        <pre className="whitespace-pre-wrap font-sans text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                          {msg.content}
                        </pre>
                        <button
                          type="button"
                          onClick={() => handleCopy(`sys-${idx}`, msg.content)}
                          className="absolute right-2 top-2 rounded-md bg-[var(--bg-surface)] px-1.5 py-1 text-[10px] text-[var(--ink-muted)] opacity-0 shadow-xs transition-opacity hover:text-[var(--ink-primary)] group-hover:opacity-100 cursor-pointer"
                          title="复制"
                        >
                          {copiedId === `sys-${idx}` ? '已复制' : <Copy className="h-3 w-3" />}
                        </button>
                      </div>
                      <div className="pt-2 text-right font-mono-num text-[11px] font-medium text-[var(--ink-muted)]">
                        system
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Chronological User / Assistant / Tools / Tool response blocks (Sketch 6 exact layout) */}
              {structured.blocks.length === 0 ? (
                <div className="py-10 text-center text-xs text-[var(--ink-muted)]">
                  该 Rollout 未记录逐轮消息与工具事件。
                </div>
              ) : (
                <div className="space-y-3">
                  {structured.blocks.map(block => {
                    const isTool = block.kind === 'tool_call' || block.kind === 'tool_response';
                    const isAssistant = block.kind === 'assistant';
                    return (
                      <div key={block.id} className="space-y-1">
                        {block.heading && (
                          <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--ink-secondary)]">
                            {block.kind === 'tool_call' && <Wrench className="h-3 w-3 text-[var(--accent)]" />}
                            <span>{block.heading}</span>
                            {block.status && <Badge variant="neutral">{block.status}</Badge>}
                          </div>
                        )}
                        <div className="grid grid-cols-[1fr_104px] items-start gap-3">
                          <div
                            className={cn(
                              'group relative rounded-xl border p-3.5',
                              isTool
                                ? 'border-[var(--border-subtle)] bg-[var(--code-bg)]'
                                : isAssistant
                                ? 'border-[var(--accent-border)] bg-[var(--bg-surface)]'
                                : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]',
                            )}
                          >
                            <pre
                              className={cn(
                                'max-h-96 overflow-auto whitespace-pre-wrap leading-relaxed',
                                isTool ? 'font-mono-num text-[12px] text-[var(--ink-primary)]' : 'font-sans text-[13px] text-[var(--ink-primary)]',
                              )}
                            >
                              {block.content}
                            </pre>
                            <button
                              type="button"
                              onClick={() => handleCopy(block.id, block.content)}
                              className="absolute right-2 top-2 rounded-md bg-[var(--bg-surface)] px-1.5 py-1 text-[10px] text-[var(--ink-muted)] opacity-0 shadow-xs transition-opacity hover:text-[var(--ink-primary)] group-hover:opacity-100 cursor-pointer"
                              title="复制"
                            >
                              {copiedId === block.id ? '已复制' : <Copy className="h-3 w-3" />}
                            </button>
                          </div>

                          <div className="flex flex-col items-end gap-1 pt-2 font-mono-num text-[11px]">
                            <span
                              className={cn(
                                'rounded-md px-1.5 py-0.5 font-medium',
                                block.kind === 'assistant'
                                  ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                                  : block.kind === 'tool_call'
                                  ? 'bg-[var(--status-warn-soft)] text-[var(--status-warn)]'
                                  : block.kind === 'tool_response'
                                  ? 'bg-[var(--status-ok-soft)] text-[var(--status-ok)]'
                                  : 'bg-[var(--bg-subtle)] text-[var(--ink-secondary)]',
                              )}
                            >
                              {block.roleLabel}
                            </span>
                            <span className="text-[10px] text-[var(--ink-muted)]">turn {block.turn}</span>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function RolloutsView({
  api,
  projectId,
  runs,
  revision,
  initialRunId = null,
  initialStep = null,
  initialEpisodeId = null,
  onInspectRun,
}: RolloutsViewProps) {
  // Left Runs sidebar selection (empty set = All Runs)
  const [selectedRunIds, setSelectedRunIds] = useState<Set<string>>(() => (initialRunId ? new Set([initialRunId]) : new Set()));
  const [runSearch, setRunSearch] = useState('');

  // Top filter bar state
  const [sampleFilter, setSampleFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<EpisodeStatus | ''>('');
  const [stepFilter, setStepFilter] = useState(initialStep !== null && initialStep !== undefined ? String(initialStep) : '');
  const [sortBy, setSortBy] = useState<'step' | 'reward' | 'num_turns' | 'num_tokens'>('step');
  const [descending, setDescending] = useState(true);
  const [offset, setOffset] = useState(0);

  // Settings popover options (Sketch 3/5 top-right ...)
  const [defaultSystemExpanded, setDefaultSystemExpanded] = useState(true);

  // Data state
  const [items, setItems] = useState<EpisodeSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Inline expanded row (Sketch 6) + Pop up modal (Sketch 6 top-right button)
  const [expandedId, setExpandedId] = useState<string | null>(initialEpisodeId);
  const [popUpOpen, setPopUpOpen] = useState(false);
  const [detailCache, setDetailCache] = useState<Record<string, EpisodeDetail>>({});
  const [detailLoadingId, setDetailLoadingId] = useState<string | null>(null);

  useEffect(() => {
    if (initialRunId) {
      setSelectedRunIds(new Set([initialRunId]));
      setOffset(0);
    }
  }, [initialRunId]);

  useEffect(() => {
    if (initialStep !== null && initialStep !== undefined) {
      setStepFilter(String(initialStep));
      setOffset(0);
    }
  }, [initialStep]);

  useEffect(() => {
    if (initialEpisodeId) {
      setExpandedId(initialEpisodeId);
    }
  }, [initialEpisodeId]);

  const runMetaMap = useMemo(() => {
    const map = new Map<string, { label: string; color: string }>();
    runs.forEach((r, idx) => {
      map.set(r.id, { label: shortRunLabel(r.name, r.id), color: runColor(r.id, idx) });
    });
    return map;
  }, [runs]);

  const filteredSidebarRuns = useMemo(() => {
    const q = runSearch.trim().toLowerCase();
    if (!q) return runs;
    return runs.filter(r => (r.name || '').toLowerCase().includes(q) || r.id.toLowerCase().includes(q));
  }, [runs, runSearch]);

  const selectedRunList = useMemo(() => [...selectedRunIds], [selectedRunIds]);

  // Fetch rollouts list (POST /episodes/query)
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
          run_ids: selectedRunList.length > 0 ? selectedRunList : null,
          sample_id: sampleFilter.trim() || null,
          status: statusFilter || null,
          step: parsedStep,
          sort_by: sortBy,
          descending,
          limit: PAGE_SIZE,
          offset,
        },
        ctrl.signal,
      )
      .then(res => {
        setItems(res.items);
        setTotal(res.total);
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : '加载 Rollouts 失败');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [api, projectId, selectedRunList, sampleFilter, statusFilter, stepFilter, sortBy, descending, offset, revision]);

  // Fetch expanded rollout detail on demand (GET /episodes/{id})
  useEffect(() => {
    if (!expandedId) return;
    if (detailCache[expandedId]) return;
    const ctrl = new AbortController();
    setDetailLoadingId(expandedId);
    api
      .getEpisode(projectId, expandedId, ctrl.signal)
      .then(ep => {
        setDetailCache(prev => ({ ...prev, [ep.id]: ep }));
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : '加载 Rollout 详情失败');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setDetailLoadingId(curr => (curr === expandedId ? null : curr));
      });
    return () => ctrl.abort();
  }, [api, projectId, expandedId, detailCache]);

  function toggleRunSelection(runId: string) {
    setOffset(0);
    setSelectedRunIds(prev => {
      const next = new Set(prev);
      if (next.has(runId)) next.delete(runId);
      else next.add(runId);
      return next;
    });
  }

  const expandedDetail = expandedId ? detailCache[expandedId] ?? null : null;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Inner Left Runs Sidebar (Sketch 5: runs 1, runs 2, ...) */}
      <aside className="flex w-[248px] shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3.5">
          <div className="flex items-center gap-1.5 text-xs">
            <span className="font-medium text-[var(--ink-muted)]">Runs</span>
            <span className="font-mono-num text-[var(--ink-muted)]">
              {selectedRunIds.size === 0 ? `全部 (${runs.length})` : `${selectedRunIds.size}/${runs.length}`}
            </span>
          </div>
          {selectedRunIds.size > 0 && (
            <button
              type="button"
              onClick={() => { setSelectedRunIds(new Set()); setOffset(0); }}
              className="text-[11px] text-[var(--accent)] hover:underline cursor-pointer"
            >
              全部
            </button>
          )}
        </div>

        <div className="border-b border-[var(--border-subtle)] px-2.5 py-2">
          <Input
            value={runSearch}
            onChange={e => setRunSearch(e.target.value)}
            placeholder="筛选 Run…"
            className="h-7 text-xs"
          />
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-0.5">
          <button
            type="button"
            onClick={() => { setSelectedRunIds(new Set()); setOffset(0); }}
            className={cn(
              'flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer',
              selectedRunIds.size === 0
                ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]'
                : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]',
            )}
          >
            <span>All Runs</span>
            <span className="font-mono-num text-[11px] text-[var(--ink-muted)]">{runs.length}</span>
          </button>

          {filteredSidebarRuns.map((run, idx) => {
            const active = selectedRunIds.has(run.id);
            const color = runMetaMap.get(run.id)?.color ?? runColor(run.id, idx);
            return (
              <div
                key={run.id}
                className={cn(
                  'group flex items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 transition-colors',
                  active ? 'bg-[var(--bg-subtle)]' : 'hover:bg-[var(--bg-hover)]',
                )}
              >
                <button
                  type="button"
                  onClick={() => toggleRunSelection(run.id)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
                >
                  <span
                    className="h-2.5 w-2.5 shrink-0 rounded-full transition-opacity"
                    style={{ background: color, opacity: selectedRunIds.size === 0 || active ? 1 : 0.25 }}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] text-[var(--ink-primary)]" title={run.name || run.id}>
                      {shortRunLabel(run.name, run.id)}
                    </div>
                    <div className="font-mono-num text-[11px] text-[var(--ink-muted)]">
                      step {run.last_step ?? 0}
                    </div>
                  </div>
                </button>
                <div className="flex shrink-0 items-center gap-0.5">
                  <RunStatusDot status={run.status} />
                  <button
                    type="button"
                    onClick={() => onInspectRun(run.id)}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] opacity-0 transition-opacity hover:bg-[var(--bg-active)] hover:text-[var(--ink-primary)] group-hover:opacity-100 cursor-pointer"
                    title="检视 Run 详情"
                  >
                    <Info className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </aside>

      {/* Right Main Rollouts Table + Inline Expandable Inspector (Sketches 5 & 6) */}
      <section className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
        {/* Top Toolbar */}
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 text-xs">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <div className="flex max-w-xs flex-1 items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2.5 py-1">
              <Search className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
              <input
                type="text"
                value={sampleFilter}
                onChange={e => { setSampleFilter(e.target.value); setOffset(0); }}
                placeholder="按 sample_id 筛选或跨步对比…"
                className="w-full bg-transparent font-mono-num text-xs focus:outline-none"
              />
              {sampleFilter && (
                <button type="button" onClick={() => { setSampleFilter(''); setOffset(0); }} className="text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer">
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>

            <Input
              value={stepFilter}
              onChange={e => { setStepFilter(e.target.value); setOffset(0); }}
              placeholder="step"
              className="h-7 w-20 font-mono-num text-xs"
            />

            <select
              value={statusFilter}
              onChange={e => { setStatusFilter(e.target.value as EpisodeStatus | ''); setOffset(0); }}
              aria-label="Rollout 状态"
              className="h-7 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-xs"
            >
              <option value="">全部状态</option>
              <option value="normal">normal</option>
              <option value="error">error</option>
              <option value="timeout">timeout</option>
              <option value="truncated">truncated</option>
            </select>

            <select
              value={sortBy}
              onChange={e => { setSortBy(e.target.value as 'step' | 'reward' | 'num_turns' | 'num_tokens'); setOffset(0); }}
              aria-label="排序字段"
              className="h-7 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-xs"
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

          <div className="flex shrink-0 items-center gap-2">
            <span className="font-mono-num text-[11px] text-[var(--ink-muted)]">{total} rollouts</span>
            <Popover>
              <PopoverTrigger asChild>
                <Button size="sm" variant="outline" aria-label="Rollouts 设置">
                  <MoreHorizontal className="h-3.5 w-3.5" />
                  <span>Settings</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-64 space-y-3 text-xs">
                <div className="font-medium text-[var(--ink-primary)]">Rollouts 查看选项</div>
                <label className="flex items-center justify-between gap-2 cursor-pointer">
                  <span className="text-[var(--ink-secondary)]">默认展开 System Prompt</span>
                  <input
                    type="checkbox"
                    checked={defaultSystemExpanded}
                    onChange={e => setDefaultSystemExpanded(e.target.checked)}
                  />
                </label>
                <div className="border-t border-[var(--border-subtle)] pt-2 text-[11px] text-[var(--ink-muted)]">
                  点击任意一行内联展开对话与工具流；点击右上角 <b>Pop up</b> 可弹出大窗阅读。
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </div>

        {/* Rows List with Sketch 6 Inline Expansion */}
        <div className="flex-1 overflow-y-auto p-4">
          {error && (
            <div className="mb-3 rounded-xl px-4 py-2.5 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
              {error}
            </div>
          )}

          {loading && items.length === 0 ? (
            <div className="space-y-2">
              {[1, 2, 3, 4, 5].map(i => (
                <div key={i} className="h-12 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
              ))}
            </div>
          ) : items.length === 0 ? (
            <div className="mx-auto mt-10 max-w-lg rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-8 py-12 text-center space-y-2.5" style={{ boxShadow: 'var(--shadow-card)' }}>
              <MessageSquareText className="mx-auto h-7 w-7 text-[var(--ink-muted)]" strokeWidth={1.5} />
              <div className="text-sm font-medium text-[var(--ink-primary)]">暂无匹配的 Rollout 记录</div>
              <p className="text-xs leading-relaxed text-[var(--ink-muted)]">
                训练脚本调用 <code className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-num">visml.log_episode(...)</code> 记录多轮对话、工具调用、奖励分量与逐 Token 数值流后，可在此按 Run 筛选并展开检视。
              </p>
            </div>
          ) : (
            <div className="overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]" style={{ boxShadow: 'var(--shadow-card)' }}>
              {/* Table Header */}
              <div className="grid grid-cols-[28px_minmax(150px,1.5fr)_minmax(110px,1fr)_72px_100px_86px_110px] items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/55 px-3.5 py-2 text-[11px] font-medium text-[var(--ink-muted)]">
                <span />
                <span>Sample / Task</span>
                <span>Run</span>
                <span className="text-right">Step</span>
                <span className="text-right">Reward</span>
                <span className="text-center">Status</span>
                <span className="text-right">Turns / Tok</span>
              </div>

              <div className="divide-y divide-[var(--border-subtle)]">
                {items.map(ep => {
                  const isExpanded = expandedId === ep.id;
                  const meta = runMetaMap.get(ep.run_id) ?? { label: ep.run_id, color: '#2563eb' };
                  const detail = detailCache[ep.id];
                  const isDetailLoading = detailLoadingId === ep.id;

                  return (
                    <div key={ep.id} className={cn(isExpanded && 'bg-[var(--bg-canvas)]/40')}>
                      {/* Compact Rollout Row (Sketch 5) */}
                      <button
                        type="button"
                        onClick={() => setExpandedId(prev => (prev === ep.id ? null : ep.id))}
                        className={cn(
                          'grid w-full grid-cols-[28px_minmax(150px,1.5fr)_minmax(110px,1fr)_72px_100px_86px_110px] items-center gap-2 px-3.5 py-2.5 text-left text-xs transition-colors cursor-pointer',
                          isExpanded ? 'bg-[var(--bg-subtle)]/75' : 'hover:bg-[var(--bg-hover)]/60',
                        )}
                      >
                        <span className="inline-flex items-center justify-center text-[var(--ink-muted)]">
                          {isExpanded ? <ChevronDown className="h-4 w-4 text-[var(--accent)]" /> : <ChevronRight className="h-4 w-4" />}
                        </span>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-mono-num font-medium text-[var(--ink-primary)]">{ep.sample_id}</span>
                            {ep.sampling_group && (
                              <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-num text-[10px] text-[var(--ink-muted)]">
                                {ep.sampling_group}
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: meta.color }} />
                          <span className="truncate font-mono-num text-[11.5px] text-[var(--ink-secondary)]">{meta.label}</span>
                        </div>
                        <span className="text-right font-mono-num text-[var(--ink-secondary)]">{ep.step}</span>
                        <span className="text-right font-mono-num font-semibold text-[var(--ink-primary)]">
                          {ep.reward !== null ? formatCompactNumber(ep.reward, 3) : '—'}
                        </span>
                        <div className="flex justify-center">
                          <Badge variant={ep.status === 'normal' ? 'ok' : ep.status === 'error' ? 'err' : 'warn'}>
                            {ep.status}
                          </Badge>
                        </div>
                        <span className="text-right font-mono-num text-[11px] text-[var(--ink-muted)]">
                          {ep.num_turns}t · {formatCompactNumber(ep.num_tokens, 0)}
                        </span>
                      </button>

                      {/* Inline Expanded Card with Downward Connector (Sketch 6) */}
                      {isExpanded && (
                        <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-4 pb-4 pt-2">
                          <div className="mb-2 flex items-center justify-center">
                            <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-[var(--bg-subtle)] text-[var(--ink-muted)]">
                              <ArrowDown className="h-3 w-3" />
                            </span>
                          </div>
                          <div
                            className="flex max-h-[540px] flex-col overflow-hidden rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)]"
                            style={{ boxShadow: 'var(--shadow-card)' }}
                          >
                            {isDetailLoading && !detail ? (
                              <div className="p-8 text-center text-xs text-[var(--ink-muted)]">正在加载 Rollout 对话与 Token 流…</div>
                            ) : detail ? (
                              <RolloutInspectorBody
                                detail={detail}
                                runLabel={meta.label}
                                runDotColor={meta.color}
                                defaultSystemExpanded={defaultSystemExpanded}
                                onCompareSample={sid => { setSampleFilter(sid); setOffset(0); }}
                                onInspectRun={onInspectRun}
                                onPopUp={() => setPopUpOpen(true)}
                              />
                            ) : (
                              <div className="p-8 text-center text-xs text-[var(--ink-muted)]">无法加载 Rollout 详情。</div>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Pagination Footer */}
              {total > PAGE_SIZE && (
                <div className="flex items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/40 px-4 py-2 text-xs">
                  <span className="font-mono-num text-[var(--ink-muted)]">
                    第 {currentPage} / {pageCount} 页 · 共 {total} 条
                  </span>
                  <div className="flex items-center gap-1.5">
                    <Button size="sm" variant="outline" disabled={offset === 0} onClick={() => setOffset(o => Math.max(0, o - PAGE_SIZE))}>
                      上一页
                    </Button>
                    <Button size="sm" variant="outline" disabled={offset + PAGE_SIZE >= total} onClick={() => setOffset(o => o + PAGE_SIZE)}>
                      下一页
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      {/* Pop-up Full Dialog Inspector (Sketch 6 top-right "pop up" button) */}
      <Dialog open={popUpOpen && expandedDetail !== null} onOpenChange={setPopUpOpen}>
        <DialogContent className="flex h-[88vh] max-w-5xl flex-col overflow-hidden p-0">
          <DialogHeader className="sr-only">
            <DialogTitle>{expandedDetail?.sample_id ?? 'Rollout Inspector'}</DialogTitle>
            <DialogDescription>完整 Rollout 对话、工具调用与逐 Token 数值流</DialogDescription>
          </DialogHeader>
          {expandedDetail && (
            <RolloutInspectorBody
              detail={expandedDetail}
              runLabel={runMetaMap.get(expandedDetail.run_id)?.label ?? expandedDetail.run_id}
              runDotColor={runMetaMap.get(expandedDetail.run_id)?.color ?? '#2563eb'}
              defaultSystemExpanded={defaultSystemExpanded}
              onCompareSample={sid => {
                setSampleFilter(sid);
                setOffset(0);
                setPopUpOpen(false);
              }}
              onInspectRun={rid => {
                setPopUpOpen(false);
                onInspectRun(rid);
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
