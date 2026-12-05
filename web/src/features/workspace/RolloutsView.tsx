import { useEffect, useMemo, useRef, useState } from 'react';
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
import { useI18n } from '../../lib/i18n';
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
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const [systemOpen, setSystemOpen] = useState(defaultSystemExpanded);
  const [viewMode, setViewMode] = useState<'conversation' | 'tokens'>('conversation');
  const streamNames = useMemo(() => Object.keys(detail.streams ?? {}), [detail.streams]);
  const [activeStream, setActiveStream] = useState<string>(() => streamNames[0] ?? '');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const statusLabel = (status: string) => {
    if (!zh) return status;
    if (status === 'normal') return '正常';
    if (status === 'error') return '错误';
    if (status === 'timeout') return '超时';
    if (status === 'truncated') return '截断';
    return status;
  };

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
            {statusLabel(detail.status)}
          </Badge>
          <span className="text-[var(--ink-muted)]">{zh ? `第 ${detail.step} 步` : `step ${detail.step}`}</span>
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
                {zh ? '对话' : 'Conversation'}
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
                <span>{zh ? `词元 (${detail.tokens.length})` : `Tokens (${detail.tokens.length})`}</span>
              </button>
            </div>
          )}

          <Button
            size="sm"
            variant="ghost"
            onClick={() => onCompareSample(detail.sample_id)}
            title={zh ? '筛选同一题目的跨步与跨实验结果' : 'Filter across steps and runs for the same sample'}
          >
            <Layers className="h-3.5 w-3.5" />
            <span>{zh ? '同题对比' : 'Compare sample'}</span>
          </Button>

          {onPopUp && (
            <Button
              size="sm"
              variant="outline"
              onClick={onPopUp}
              title={zh ? '弹出大窗查看完整对话' : 'Open full conversation in dialog'}
            >
              <Maximize2 className="h-3.5 w-3.5" />
              <span>{zh ? '弹窗查看' : 'Pop up'}</span>
            </Button>
          )}
        </div>
      </div>

      {/* Sketch 6 Two-Column Body: Left "info" column + Right Conversation Timeline */}
      <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-[var(--border-subtle)] overflow-hidden lg:grid-cols-[230px_1fr] lg:divide-x lg:divide-y-0">
        {/* Left Column: info */}
        <aside className="space-y-4 overflow-y-auto bg-[var(--bg-canvas)]/55 p-4 text-xs">
          <div className="space-y-2">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
              {zh ? '基本信息' : 'Info'}
            </div>
            <dl className="space-y-1.5 font-mono-num">
              <div className="flex items-center justify-between gap-2">
                <dt className="text-[var(--ink-muted)]">{zh ? '奖励' : 'reward'}</dt>
                <dd className="font-semibold text-[var(--ink-primary)]">
                  {detail.reward !== null ? formatCompactNumber(detail.reward, 4) : '—'}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-[var(--ink-muted)]">{zh ? '步数' : 'step'}</dt>
                <dd>{detail.step}</dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-[var(--ink-muted)]">{zh ? '划分' : 'split'}</dt>
                <dd>{detail.split || '—'}</dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-[var(--ink-muted)]">{zh ? '样本序号' : 'sample #'}</dt>
                <dd>{detail.sample_index}</dd>
              </div>
              {detail.sampling_group && (
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-[var(--ink-muted)]">{zh ? '分组' : 'group'}</dt>
                  <dd className="truncate">{detail.sampling_group}</dd>
                </div>
              )}
              <div className="flex items-center justify-between gap-2">
                <dt className="text-[var(--ink-muted)]">{zh ? '轮数 / 词元' : 'turns / tok'}</dt>
                <dd>{detail.num_turns} / {detail.num_tokens}</dd>
              </div>
            </dl>
          </div>

          {rewardEntries.length > 0 && (
            <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
                {zh ? '奖励分量' : 'Reward Components'}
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
                {zh ? '词元数值流' : 'Token Stream'}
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
                    <div className="text-[var(--ink-muted)]">{zh ? '最小' : 'min'}</div>
                    <div>{formatCompactNumber(streamStats.min, 3)}</div>
                  </div>
                  <div>
                    <div className="text-[var(--ink-muted)]">{zh ? '均值' : 'mean'}</div>
                    <div>{formatCompactNumber(streamStats.mean, 3)}</div>
                  </div>
                  <div>
                    <div className="text-[var(--ink-muted)]">{zh ? '最大' : 'max'}</div>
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
              <span>{zh ? '查看实验配置与日志' : 'View run config & logs'}</span>
            </button>
          </div>
        </aside>

        {/* Right Column: Sketch 6 Conversation Timeline or Token Heatmap */}
        <div className="overflow-y-auto bg-[var(--bg-surface)] p-5">
          {viewMode === 'tokens' && detail.tokens.length > 0 ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--ink-muted)]">
                {zh ? (
                  <span>
                    着色流：<code className="font-mono-num font-medium text-[var(--ink-primary)]">{activeStream || '无'}</code>
                    （悬停单个词元查看精确数值）
                  </span>
                ) : (
                  <span>
                    Stream: <code className="font-mono-num font-medium text-[var(--ink-primary)]">{activeStream || 'none'}</code>{' '}
                    (hover a token for exact value)
                  </span>
                )}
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
                    <span>{zh ? '系统提示词' : 'System prompt'}</span>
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
                          title={zh ? '复制' : 'Copy'}
                        >
                          {copiedId === `sys-${idx}` ? (zh ? '已复制' : 'Copied') : <Copy className="h-3 w-3" />}
                        </button>
                      </div>
                      <div className="pt-2 text-right font-mono-num text-[11px] font-medium text-[var(--ink-muted)]">
                        {zh ? '系统' : 'system'}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Chronological User / Assistant / Tools / Tool response blocks (Sketch 6 exact layout) */}
              {structured.blocks.length === 0 ? (
                <div className="py-10 text-center text-xs text-[var(--ink-muted)]">
                  {zh ? '该采样记录未包含逐轮消息或工具事件。' : 'No per-turn messages or tool events recorded for this rollout.'}
                </div>
              ) : (
                <div className="space-y-3">
                  {structured.blocks.map(block => {
                    const isTool = block.kind === 'tool_call' || block.kind === 'tool_response';
                    const isAssistant = block.kind === 'assistant';
                    const roleDisplay = zh
                      ? (block.kind === 'assistant'
                        ? '助手'
                        : block.kind === 'tool_call'
                        ? '工具调用'
                        : block.kind === 'tool_response'
                        ? '工具返回'
                        : '用户')
                      : block.roleLabel;
                    const headingDisplay = block.heading === 'Tasks' ? (zh ? '任务' : 'Tasks') : block.heading;
                    return (
                      <div key={block.id} className="space-y-1">
                        {headingDisplay && (
                          <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--ink-secondary)]">
                            {block.kind === 'tool_call' && <Wrench className="h-3 w-3 text-[var(--accent)]" />}
                            <span>{headingDisplay}</span>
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
                              title={zh ? '复制' : 'Copy'}
                            >
                              {copiedId === block.id ? (zh ? '已复制' : 'Copied') : <Copy className="h-3 w-3" />}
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
                              {roleDisplay}
                            </span>
                            <span className="text-[10px] text-[var(--ink-muted)]">
                              {zh ? `第 ${block.turn} 轮` : `turn ${block.turn}`}
                            </span>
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
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const zhRef = useRef(zh);
  zhRef.current = zh;

  const statusLabel = (status: string) => {
    if (!zh) return status;
    if (status === 'normal') return '正常';
    if (status === 'error') return '错误';
    if (status === 'timeout') return '超时';
    if (status === 'truncated') return '截断';
    return status;
  };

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
        setError(err instanceof Error ? err.message : (zhRef.current ? '加载采样记录失败' : 'Failed to load rollouts'));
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
        setError(err instanceof Error ? err.message : (zhRef.current ? '加载采样详情失败' : 'Failed to load rollout details'));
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
            <span className="font-medium text-[var(--ink-muted)]">{zh ? '实验' : 'Runs'}</span>
            <span className="font-mono-num text-[var(--ink-muted)]">
              {selectedRunIds.size === 0
                ? (zh ? `全部 (${runs.length})` : `All (${runs.length})`)
                : `${selectedRunIds.size}/${runs.length}`}
            </span>
          </div>
          {selectedRunIds.size > 0 && (
            <button
              type="button"
              onClick={() => { setSelectedRunIds(new Set()); setOffset(0); }}
              className="text-[11px] text-[var(--accent)] hover:underline cursor-pointer"
            >
              {zh ? '全部' : 'All'}
            </button>
          )}
        </div>

        <div className="border-b border-[var(--border-subtle)] px-2.5 py-2">
          <Input
            value={runSearch}
            onChange={e => setRunSearch(e.target.value)}
            placeholder={zh ? '筛选实验…' : 'Filter runs…'}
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
            <span>{zh ? '全部实验' : 'All Runs'}</span>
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
                      {zh ? `第 ${run.last_step ?? 0} 步` : `step ${run.last_step ?? 0}`}
                    </div>
                  </div>
                </button>
                <div className="flex shrink-0 items-center gap-0.5">
                  <RunStatusDot status={run.status} />
                  <button
                    type="button"
                    onClick={() => onInspectRun(run.id)}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] opacity-0 transition-opacity hover:bg-[var(--bg-active)] hover:text-[var(--ink-primary)] group-hover:opacity-100 cursor-pointer"
                    title={zh ? '查看实验详情' : 'Inspect run details'}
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
                placeholder={zh ? '按样本编号筛选或跨步对比…' : 'Filter by sample ID or compare across steps…'}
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
              placeholder={zh ? '步数' : 'step'}
              className="h-7 w-20 font-mono-num text-xs"
            />

            <select
              value={statusFilter}
              onChange={e => { setStatusFilter(e.target.value as EpisodeStatus | ''); setOffset(0); }}
              aria-label={zh ? '采样状态' : 'Rollout status'}
              className="h-7 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-xs"
            >
              <option value="">{zh ? '全部状态' : 'All statuses'}</option>
              <option value="normal">{zh ? '正常' : 'normal'}</option>
              <option value="error">{zh ? '错误' : 'error'}</option>
              <option value="timeout">{zh ? '超时' : 'timeout'}</option>
              <option value="truncated">{zh ? '截断' : 'truncated'}</option>
            </select>

            <select
              value={sortBy}
              onChange={e => { setSortBy(e.target.value as 'step' | 'reward' | 'num_turns' | 'num_tokens'); setOffset(0); }}
              aria-label={zh ? '排序字段' : 'Sort by'}
              className="h-7 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-xs"
            >
              <option value="step">{zh ? '按步数' : 'By step'}</option>
              <option value="reward">{zh ? '按奖励' : 'By reward'}</option>
              <option value="num_turns">{zh ? '按轮数' : 'By turns'}</option>
              <option value="num_tokens">{zh ? '按词元数' : 'By tokens'}</option>
            </select>

            <Button size="icon-sm" variant="ghost" onClick={() => setDescending(d => !d)} title={zh ? '切换升序或降序' : 'Toggle sort order'}>
              {descending ? <ArrowDown className="h-3.5 w-3.5" /> : <ArrowUp className="h-3.5 w-3.5" />}
            </Button>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span className="font-mono-num text-[11px] text-[var(--ink-muted)]">
              {zh ? `共 ${total} 条采样` : `${total} rollouts`}
            </span>
            <Popover>
              <PopoverTrigger asChild>
                <Button size="sm" variant="outline" aria-label={zh ? '采样设置' : 'Rollout settings'}>
                  <MoreHorizontal className="h-3.5 w-3.5" />
                  <span>{zh ? '设置' : 'Settings'}</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-64 space-y-3 text-xs">
                <div className="font-medium text-[var(--ink-primary)]">{zh ? '查看选项' : 'View options'}</div>
                <label className="flex items-center justify-between gap-2 cursor-pointer">
                  <span className="text-[var(--ink-secondary)]">
                    {zh ? '默认展开系统提示词' : 'Expand system prompt by default'}
                  </span>
                  <input
                    type="checkbox"
                    checked={defaultSystemExpanded}
                    onChange={e => setDefaultSystemExpanded(e.target.checked)}
                  />
                </label>
                <div className="border-t border-[var(--border-subtle)] pt-2 text-[11px] text-[var(--ink-muted)]">
                  {zh ? (
                    <>点击任意一行内联展开对话与工具流；点击右上角 <b>弹窗查看</b> 可弹出大窗阅读。</>
                  ) : (
                    <>Click any row to expand the conversation inline; click <b>Pop up</b> in the top right for a full dialog view.</>
                  )}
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
              <div className="text-sm font-medium text-[var(--ink-primary)]">
                {zh ? '暂无匹配的采样记录' : 'No matching rollouts'}
              </div>
              <p className="text-xs leading-relaxed text-[var(--ink-muted)]">
                {zh ? (
                  <>训练脚本调用 <code className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-num">visml.log_episode(...)</code> 记录多轮对话、工具调用、奖励分量与逐词元数值流后，可在此按实验筛选并展开查看。</>
                ) : (
                  <>Call <code className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-num">visml.log_episode(...)</code> in your training script to log multi-turn conversations, tool calls, reward components, and per-token streams, then filter and inspect them here.</>
                )}
              </p>
            </div>
          ) : (
            <div className="overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]" style={{ boxShadow: 'var(--shadow-card)' }}>
              {/* Table Header */}
              <div className="grid grid-cols-[28px_minmax(150px,1.5fr)_minmax(110px,1fr)_72px_100px_86px_110px] items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/55 px-3.5 py-2 text-[11px] font-medium text-[var(--ink-muted)]">
                <span />
                <span>{zh ? '样本 / 任务' : 'Sample / Task'}</span>
                <span>{zh ? '实验' : 'Run'}</span>
                <span className="text-right">{zh ? '步数' : 'Step'}</span>
                <span className="text-right">{zh ? '奖励' : 'Reward'}</span>
                <span className="text-center">{zh ? '状态' : 'Status'}</span>
                <span className="text-right">{zh ? '轮数 / 词元' : 'Turns / Tok'}</span>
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
                            {statusLabel(ep.status)}
                          </Badge>
                        </div>
                        <span className="text-right font-mono-num text-[11px] text-[var(--ink-muted)]">
                          {zh ? `${ep.num_turns} 轮 · ${formatCompactNumber(ep.num_tokens, 0)}` : `${ep.num_turns}t · ${formatCompactNumber(ep.num_tokens, 0)}`}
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
                              <div className="p-8 text-center text-xs text-[var(--ink-muted)]">
                                {zh ? '正在加载采样对话与词元流…' : 'Loading rollout conversation and token streams…'}
                              </div>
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
                              <div className="p-8 text-center text-xs text-[var(--ink-muted)]">
                                {zh ? '无法加载采样详情。' : 'Unable to load rollout details.'}
                              </div>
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
                    {zh ? `第 ${currentPage} / ${pageCount} 页 · 共 ${total} 条` : `Page ${currentPage} of ${pageCount} · ${total} total`}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <Button size="sm" variant="outline" disabled={offset === 0} onClick={() => setOffset(o => Math.max(0, o - PAGE_SIZE))}>
                      {zh ? '上一页' : 'Previous'}
                    </Button>
                    <Button size="sm" variant="outline" disabled={offset + PAGE_SIZE >= total} onClick={() => setOffset(o => o + PAGE_SIZE)}>
                      {zh ? '下一页' : 'Next'}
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
            <DialogTitle>{expandedDetail?.sample_id ?? (zh ? '采样检视器' : 'Rollout Inspector')}</DialogTitle>
            <DialogDescription>
              {zh ? '完整采样对话、工具调用与逐词元数值流' : 'Full rollout conversation, tool calls, and per-token streams'}
            </DialogDescription>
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
