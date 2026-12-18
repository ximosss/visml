import { useEffect, useMemo, useState } from 'react';
import {
  Check, ChevronDown, ChevronRight, Copy, ExternalLink, Hash,
} from 'lucide-react';
import type { Api, EpisodeContentPart, EpisodeDetail } from '../../lib/api';
import {
  buildRawTraceEntries, computeTokenStreamStats, tokenStreamBgColor, type TraceEntry,
} from '../../lib/rollouts';
import { formatCompactNumber } from '../../lib/colors';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { OpenInTabButton } from './OpenInTabButton';
import { Select } from '../ui/select';
import { MediaAsset } from './MediaAsset';

function roleTagClasses(kind: TraceEntry['kind']): string {
  if (kind === 'system') return 'text-[var(--ink-muted)]';
  if (kind === 'user') return 'text-[#b45309] dark:text-[#eab308]';
  if (kind === 'assistant') return 'text-[var(--accent)]';
  if (kind === 'tool_call') return 'text-[#0f766e] dark:text-[#34d399]';
  return 'text-[var(--series-5)]';
}

function renderRawParts(
  parts: EpisodeContentPart[],
  opts: { api: Api; projectId: string; runId: string; compactMedia?: boolean },
) {
  return (
    <div className="space-y-2">
      {parts.map((part, idx) => {
        if (part.type === 'media') {
          return (
            <MediaAsset
              key={`m-${idx}-${part.path ?? part.resource_id ?? ''}`}
              api={opts.api}
              projectId={opts.projectId}
              runId={opts.runId}
              media={part}
              compact={opts.compactMedia}
            />
          );
        }
        return (
          <pre
            key={`t-${idx}`}
            className="m-0 whitespace-pre-wrap break-words font-mono-num text-[12px] leading-relaxed text-[var(--ink-primary)]"
          >
            {part.text}
          </pre>
        );
      })}
    </div>
  );
}

export interface TraceStreamPanelProps {
  api: Api;
  projectId: string;
  detail: EpisodeDetail;
  defaultSystemExpanded?: boolean;
  viewMode?: 'messages' | 'tokens';
  activeStream?: string;
  compactMedia?: boolean;
  collapseAllSignal?: number;
  expandAllSignal?: number;
}

/**
 * Prime-RL inspired compact collapsible trace list.
 * 100% raw verbatim display — zero markdown rendering, zero formatter, zero tag rewriting.
 */
export function TraceStreamPanel({
  api,
  projectId,
  detail,
  defaultSystemExpanded = false,
  viewMode = 'messages',
  activeStream = '',
  compactMedia = false,
  collapseAllSignal = 0,
  expandAllSignal = 0,
}: TraceStreamPanelProps) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const entries = useMemo(() => buildRawTraceEntries(detail), [detail]);

  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    if (!defaultSystemExpanded) {
      for (const e of entries) {
        if (e.kind === 'system') initial.add(e.id);
      }
    }
    return initial;
  });
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    const next = new Set<string>();
    if (!defaultSystemExpanded) {
      for (const e of entries) {
        if (e.kind === 'system') next.add(e.id);
      }
    }
    setCollapsedIds(next);
  }, [detail.id, defaultSystemExpanded, entries]);

  useEffect(() => {
    if (collapseAllSignal > 0) {
      setCollapsedIds(new Set(entries.map(e => e.id)));
    }
  }, [collapseAllSignal, entries]);

  useEffect(() => {
    if (expandAllSignal > 0) {
      setCollapsedIds(new Set());
    }
  }, [expandAllSignal]);

  const streamVals = activeStream ? detail.streams?.[activeStream] : undefined;
  const streamStats = useMemo(() => computeTokenStreamStats(streamVals), [streamVals]);

  function toggleEntry(id: string) {
    setCollapsedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function handleCopy(id: string, text: string) {
    void navigator.clipboard?.writeText(text);
    setCopiedId(id);
    window.setTimeout(() => setCopiedId(curr => (curr === id ? null : curr)), 1200);
  }

  const [tokenPage, setTokenPage] = useState(0);
  useEffect(() => setTokenPage(0), [detail.id]);
  const tokenWindow = 1024;
  const start = tokenWindow * tokenPage;
  if (viewMode === 'tokens' && detail.tokens.length > 0) {
    return (
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--ink-muted)]">
          <span>
            {zh ? '着色流：' : 'Stream: '}
            <code className="font-mono-num font-medium text-[var(--ink-primary)]">{activeStream || '—'}</code>
          </span>
          {detail.tokens.length > tokenWindow && (
            <div className="flex items-center gap-2 font-mono-num">
              <Button size="sm" variant="outline" disabled={!tokenPage} onClick={() => setTokenPage(i => i - 1)}>{zh ? '上一段' : 'Previous chunk'}</Button>
              {start + 1}–{Math.min(start + tokenWindow, detail.tokens.length)} / {detail.tokens.length}
              <Button size="sm" variant="outline" disabled={start + tokenWindow >= detail.tokens.length} onClick={() => setTokenPage(i => i + 1)}>{zh ? '下一段' : 'Next chunk'}</Button>
            </div>
          )}
          {streamStats && (
            <span className="font-mono-num">
              [{formatCompactNumber(streamStats.min, 4)}, {formatCompactNumber(streamStats.max, 4)}]
            </span>
          )}
        </div>
        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 font-mono-num text-[12px] leading-7">
          {detail.tokens.slice(start, start + tokenWindow).map((tok, index) => {
            const idx = start + index;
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
    );
  }

  if (entries.length === 0) {
    return (
      <div className="py-10 text-center text-xs text-[var(--ink-muted)]">
        {zh ? '该轨迹未记录逐轮消息或工具事件。' : 'No per-turn messages or tool events recorded for this trace.'}
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      {entries.map(entry => {
        const collapsed = collapsedIds.has(entry.id);
        const seqStr = String(entry.seq).padStart(2, '0');
        const copyPayload = entry.kind === 'tool_call' && entry.toolName
          ? `${entry.toolName}(${entry.rawText})`
          : entry.rawText;

        return (
          <div
            key={entry.id}
            className={cn(
              'overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 transition-colors',
              entry.kind === 'tool_call' && 'border-[#0f766e]/25 dark:border-[#34d399]/25',
            )}
          >
            {/* Compact Single-Line Accordion Header */}
            <div className="flex min-h-[32px] items-center gap-2 px-2.5 py-1 text-xs">
              <button
                type="button"
                onClick={() => toggleEntry(entry.id)}
                className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
              >
                <span className="shrink-0 font-mono-num text-[11px] text-[var(--ink-muted)]">
                  {seqStr}
                </span>
                <span className={cn('shrink-0 font-mono-num text-[11px] font-semibold tracking-wide', roleTagClasses(entry.kind))}>
                  {entry.roleTag}
                </span>
                {entry.toolName && (
                  <span className="shrink-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.2 font-mono-num text-[10.5px] text-[var(--ink-secondary)]">
                    {entry.toolName}
                  </span>
                )}
                {collapsed && (
                  <span className="min-w-0 flex-1 truncate font-mono-num text-[11.5px] text-[var(--ink-muted)]">
                    {entry.preview}
                  </span>
                )}
              </button>

              <div className="flex shrink-0 items-center gap-1.5 font-mono-num text-[10.5px] text-[var(--ink-muted)]">
                {entry.status && (
                  <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.2 text-[10px]">
                    {entry.status}
                  </span>
                )}
                {entry.kind !== 'system' && (
                  <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.2 text-[10px]">
                    t{entry.turn}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => handleCopy(entry.id, copyPayload)}
                  className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                  title={zh ? '复制' : 'Copy'}
                  aria-label={zh ? '复制' : 'Copy'}
                >
                  {copiedId === entry.id ? <Check className="h-3 w-3 text-[var(--status-ok)]" /> : <Copy className="h-3 w-3" />}
                </button>
                <button
                  type="button"
                  onClick={() => toggleEntry(entry.id)}
                  className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                  aria-label={collapsed ? (zh ? '展开' : 'Expand') : (zh ? '折叠' : 'Collapse')}
                >
                  {collapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                </button>
              </div>
            </div>

            {/* 100% Raw Verbatim Body */}
            {!collapsed && (
              <div
                className={cn(
                  'border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5',
                  entry.kind === 'tool_call' && 'bg-[var(--code-bg)]',
                )}
              >
                {entry.kind === 'tool_call' && entry.toolName && entry.parts.every(p => p.type === 'text') ? (
                  <pre className="m-0 whitespace-pre-wrap break-words font-mono-num text-[12px] leading-relaxed text-[#0f766e] dark:text-[#6ee7b7]">
                    {`${entry.toolName}(${entry.rawText})`}
                  </pre>
                ) : (
                  renderRawParts(entry.parts, {
                    api,
                    projectId,
                    runId: detail.run_id,
                    compactMedia,
                  })
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export interface TraceInspectorProps {
  api: Api;
  projectId: string;
  detail: EpisodeDetail;
  runLabel: string;
  runDotColor: string;
  defaultSystemExpanded: boolean;
  onInspectRun: (runId: string) => void;
  /** Called after the trace was opened as an in-app tab (e.g. to close the hosting dialog). */
  onOpenedInTab?: () => void;
}

export function TraceInspector({
  api,
  projectId,
  detail,
  runLabel,
  runDotColor,
  defaultSystemExpanded,
  onInspectRun,
  onOpenedInTab,
}: TraceInspectorProps) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const [showNative, setShowNative] = useState(false);
  const [viewMode, setViewMode] = useState<'messages' | 'tokens'>('messages');
  const streamNames = useMemo(() => Object.keys(detail.streams ?? {}), [detail.streams]);
  const [activeStream, setActiveStream] = useState<string>(() => streamNames[0] ?? '');
  const [collapseSignal, setCollapseSignal] = useState(0);
  const [expandSignal, setExpandSignal] = useState(0);

  useEffect(() => {
    setActiveStream(prev => (prev && streamNames.includes(prev) ? prev : streamNames[0] ?? ''));
  }, [streamNames]);

  const statusLabel = (status: string) => {
    if (status === 'unknown') return zh ? '未记录' : 'Unknown';
    if (status === 'normal') return zh ? '正常' : 'Normal';
    if (status === 'error') return zh ? '错误' : 'Error';
    if (status === 'timeout') return zh ? '超时' : 'Timeout';
    if (status === 'truncated') return zh ? '截断' : 'Truncated';
    return status;
  };

  const streamVals = activeStream ? detail.streams?.[activeStream] : undefined;
  const streamStats = useMemo(() => computeTokenStreamStats(streamVals), [streamVals]);
  const rewardEntries = useMemo(() => Object.entries(detail.reward_components ?? {}), [detail.reward_components]);
  const scoreEntries = useMemo(() => Object.entries(detail.scores ?? {}), [detail.scores]);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Compact Header Strip: Identity left + Collapse/Expand + Open in tab right */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/55 px-3.5 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2 font-mono-num">
          <span className="h-2 w-2 rounded-full" style={{ background: runDotColor }} />
          <button
            type="button"
            onClick={() => onInspectRun(detail.run_id)}
            className="font-medium text-[var(--ink-primary)] hover:text-[var(--accent)] cursor-pointer"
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

        <div className="flex items-center gap-1">
          {detail.tokens.length > 0 && (
            <div className="mr-1 inline-flex rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setViewMode('messages')}
                className={cn(
                  'rounded-md px-2 py-0.5 transition-colors cursor-pointer',
                  viewMode === 'messages'
                    ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]'
                    : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
                )}
              >
                {zh ? '消息' : 'Messages'}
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
                <Hash className="h-3 w-3" />
                <span>Tokens</span>
                <span className="font-mono-num text-[10px] opacity-75">{detail.tokens.length}</span>
              </button>
            </div>
          )}

          {viewMode === 'messages' && (
            <>
              <Button
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-[11px]"
                onClick={() => setCollapseSignal(s => s + 1)}
              >
                {zh ? '全部折叠' : 'Collapse'}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-[11px]"
                onClick={() => setExpandSignal(s => s + 1)}
              >
                {zh ? '全部展开' : 'Expand'}
              </Button>
            </>
          )}

          <OpenInTabButton
            separated
            target={{ kind: 'trace', episodeId: detail.id }}
            title={detail.sample_id || detail.id}
            onOpened={onOpenedInTab}
          />
        </div>
      </div>

      {/* Two-Column Body: Left Info Column + Right Prime-RL Raw Trace Viewer */}
      <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,40%)_minmax(0,1fr)] divide-y divide-[var(--border-subtle)] overflow-hidden lg:grid-cols-[224px_1fr] lg:grid-rows-1 lg:divide-x lg:divide-y-0">
        <aside className="min-h-0 space-y-4 overflow-y-auto bg-[var(--bg-canvas)]/55 p-4 text-xs">
          <div className="space-y-2">
            <div className="text-xs font-medium text-[var(--ink-secondary)]">
              {zh ? '基本信息' : 'Details'}
            </div>
            <dl className="space-y-1.5 font-mono-num">
              <div className="flex items-center justify-between gap-2">
                <dt className="text-[var(--ink-muted)]">{zh ? '奖励' : 'Reward'}</dt>
                <dd className="font-semibold text-[var(--ink-primary)]">
                  {detail.reward !== null ? formatCompactNumber(detail.reward, 4) : '—'}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-[var(--ink-muted)]">{zh ? '步数' : 'Step'}</dt>
                <dd>{detail.step}</dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-[var(--ink-muted)]">{zh ? '划分' : 'Split'}</dt>
                <dd>{detail.split || '—'}</dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-[var(--ink-muted)]">{zh ? '样本序号' : 'Sample #'}</dt>
                <dd>{detail.sample_index}</dd>
              </div>
              {detail.sampling_group && (
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-[var(--ink-muted)]">{zh ? '分组' : 'Group'}</dt>
                  <dd className="truncate">{detail.sampling_group}</dd>
                </div>
              )}
              <div className="flex items-center justify-between gap-2">
                <dt className="text-[var(--ink-muted)]">{zh ? '轮数 / Token' : 'Turns / Tokens'}</dt>
                <dd>{detail.num_turns} / {detail.num_tokens}</dd>
              </div>
            </dl>
          </div>

          {rewardEntries.length > 0 && (
            <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
              <div className="text-xs font-medium text-[var(--ink-secondary)]">
                {zh ? '奖励分量' : 'Reward Components'}
              </div>
              <div className="space-y-1.5">
                {rewardEntries.map(([name, val]) => (
                  <div key={name} className="flex items-center justify-between gap-2 font-mono-num text-[11px]">
                    <span className="truncate text-[var(--ink-secondary)]" title={name}>{name}</span>
                    <span className="font-medium text-[var(--ink-primary)]">{formatCompactNumber(val, 4)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {scoreEntries.length > 0 && (
            <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
              <div className="text-xs font-medium text-[var(--ink-secondary)]">
                {zh ? '样本指标' : 'Scores'}
              </div>
              <div className="space-y-1.5">
                {scoreEntries.map(([name, val]) => (
                  <div key={name} className="flex items-center justify-between gap-2 font-mono-num text-[11px]">
                    <span className="truncate text-[var(--ink-secondary)]" title={name}>{name}</span>
                    <span className="font-medium text-[var(--ink-primary)]">
                      {typeof val === 'number' ? formatCompactNumber(val, 4) : String(val)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {detail.native && (
            <details onToggle={event => setShowNative(event.currentTarget.open)}>
              <summary className="cursor-pointer break-all text-[var(--ink-secondary)]">
                {detail.native.key || (zh ? '原始记录' : 'Raw record')}
              </summary>
              {showNative && <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(detail.native, null, 2)}</pre>}
            </details>
          )}
          {streamNames.length > 0 && (
            <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
              <div className="text-xs font-medium text-[var(--ink-secondary)]">
                {zh ? 'Token 数值流' : 'Token Stream'}
              </div>
              <Select
                size="sm"
                mono
                value={activeStream}
                onValueChange={v => {
                  setActiveStream(v);
                  setViewMode('tokens');
                }}
                options={streamNames.map(s => ({ value: s, label: s }))}
                className="w-full"
              />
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
              className="inline-flex items-center gap-1.5 text-[11px] text-[var(--accent)] cursor-pointer"
            >
              <ExternalLink className="h-3 w-3" />
              <span>{zh ? '查看实验配置与日志' : 'View run config & logs'}</span>
            </button>
          </div>
        </aside>

        <div className="min-h-0 overflow-y-auto bg-[var(--bg-surface)] p-3.5">
          <TraceStreamPanel
            api={api}
            projectId={projectId}
            detail={detail}
            defaultSystemExpanded={defaultSystemExpanded}
            viewMode={viewMode}
            activeStream={activeStream}
            collapseAllSignal={collapseSignal}
            expandAllSignal={expandSignal}
          />
        </div>
      </div>
    </div>
  );
}
