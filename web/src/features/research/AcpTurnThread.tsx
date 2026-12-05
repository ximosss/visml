import { useEffect, useState } from 'react';
import { Bookmark, ChevronDown, ShieldAlert, Wrench } from 'lucide-react';
import type { ProjectedPermission, ProjectedTurn } from '../../lib/acpTurns';
import { isActive } from '../../lib/researchState';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../components/ui/collapsible';
import { MarkdownView } from '../../components/notebook/MarkdownView';
import { useI18n } from '../../lib/i18n';

interface AcpTurnThreadProps {
  turns: ProjectedTurn[];
  onPermission: (permissionId: string, optionId: string | null) => Promise<void>;
  onSaveAnswer?: (turnId: string) => void;
  onVisLink?: (href: string) => void;
  emptyTitle?: string;
  emptySubtitle?: string;
}

export function AcpTurnThread({
  turns,
  onPermission,
  onSaveAnswer,
  onVisLink,
  emptyTitle,
  emptySubtitle,
}: AcpTurnThreadProps) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const resolvedEmptyTitle = emptyTitle ?? (zh ? '对着左侧曲线直接提问' : 'Ask directly about the chart on the left');
  const resolvedEmptySubtitle = emptySubtitle ?? (zh
    ? '提问前会自动冻结当前曲线的精确统计、选区与项目目标。发送前可预览完整冻结发送文本。'
    : 'Before sending, exact chart statistics, brushed selection, and project goals are frozen automatically. You can preview the exact frozen prompt before sending.');

  if (turns.length === 0) {
    return (
      <div className="mx-auto max-w-md py-16 text-center space-y-2">
        <p className="text-[14px] font-medium text-[var(--ink-primary)]">{resolvedEmptyTitle}</p>
        <p className="text-xs leading-relaxed text-[var(--ink-muted)]">{resolvedEmptySubtitle}</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {turns.map(turn => {
        const active = isActive(turn.status);
        return (
          <div key={turn.id} className="space-y-4">
            {turn.userText && (
              <div className="flex flex-col items-end gap-1">
                <div
                  className="max-w-[86%] rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5 text-[14px] leading-relaxed"
                  style={{ boxShadow: 'var(--shadow-card)' }}
                >
                  {turn.userText}
                </div>
                {(turn.contextChanges || turn.snapshotId) && (
                  <Collapsible className="max-w-[86%]">
                    <CollapsibleTrigger asChild>
                      <button type="button" className="inline-flex items-center gap-1 text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer">
                        <span>
                          {turn.contextChanges
                            ? (zh ? '查看上下文变化与快照回执' : 'View context changes & snapshot receipt')
                            : (zh ? `快照 ${turn.snapshotId?.slice(0, 14)}` : `Snapshot ${turn.snapshotId?.slice(0, 14)}`)}
                        </span>
                        <ChevronDown className="h-3 w-3" />
                      </button>
                    </CollapsibleTrigger>
                    <CollapsibleContent className="mt-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 font-mono-num text-[11px] text-[var(--ink-secondary)]">
                      {turn.snapshotId && <div>{zh ? '快照' : 'snapshot'}: {turn.snapshotId}</div>}
                      {turn.promptHash && <div>{zh ? '提示词摘要' : 'prompt sha256'}: {turn.promptHash.slice(0, 16)}</div>}
                      {turn.contextChanges && (
                        <pre className="mt-1.5 overflow-x-auto whitespace-pre-wrap text-[11px]">
                          {JSON.stringify(turn.contextChanges, null, 2)}
                        </pre>
                      )}
                    </CollapsibleContent>
                  </Collapsible>
                )}
              </div>
            )}

            <div className="max-w-[66ch] space-y-3">
              {/* Session continuation mode indicator (PRD A8) */}
              {turn.session && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--ink-muted)]">
                  {turn.session.agent && <Badge variant="neutral">{turn.session.agent}</Badge>}
                  {turn.session.continuation && (
                    <Badge variant={turn.session.continuation.includes('native') ? 'ok' : 'warn'} title={turn.session.continuation}>
                      {turn.session.continuation.includes('native')
                        ? (zh ? '原生恢复会话' : 'Resumed session (native)')
                        : turn.session.continuation === 'fresh'
                        ? (zh ? '新会话' : 'New session')
                        : (zh ? '带摘要开启新会话' : `New session with summary (${turn.session.continuation})`)}
                    </Badge>
                  )}
                  {turn.session.promptHash && (
                    <span className="font-mono-num">
                      {zh ? '摘要：' : 'sha256:'}{turn.session.promptHash.slice(0, 10)}
                    </span>
                  )}
                </div>
              )}

              {/* Collapsible thought stream */}
              {turn.thoughtText && (
                <Collapsible>
                  <CollapsibleTrigger asChild>
                    <button type="button" className="inline-flex items-center gap-1.5 text-xs text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer">
                      <span>{zh ? '查看思考过程' : 'View reasoning'}</span>
                      <ChevronDown className="h-3 w-3" />
                    </button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="mt-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-xs leading-relaxed text-[var(--ink-secondary)] whitespace-pre-wrap">
                    {turn.thoughtText}
                  </CollapsibleContent>
                </Collapsible>
              )}

              {/* Collapsible Tool Calls with Input & Output (PRD A2) */}
              {turn.tools.length > 0 && (
                <Collapsible>
                  <CollapsibleTrigger asChild>
                    <button type="button" className="inline-flex items-center gap-1.5 text-xs text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer">
                      <Wrench className="h-3.5 w-3.5" />
                      <span>
                        {zh
                          ? `已执行 ${turn.tools.length} 项工具调用`
                          : `${turn.tools.length} tool ${turn.tools.length === 1 ? 'call' : 'calls'}`}
                      </span>
                      <ChevronDown className="h-3 w-3" />
                    </button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="mt-2 space-y-2">
                    {turn.tools.map(t => (
                      <div key={t.id} className="space-y-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 font-mono-num text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-[var(--ink-primary)]">{t.title}</span>
                          {t.status && <Badge variant="neutral">{t.status}</Badge>}
                        </div>
                        {t.rawInput && (
                          <div>
                            <div className="text-[11px] text-[var(--ink-muted)]">{zh ? '输入' : 'Input'}</div>
                            <pre className="mt-0.5 max-h-40 overflow-auto whitespace-pre-wrap rounded-lg bg-[var(--code-bg)] p-2 text-[11px]">{t.rawInput}</pre>
                          </div>
                        )}
                        {t.rawOutput && (
                          <div>
                            <div className="text-[11px] text-[var(--ink-muted)]">{zh ? '输出' : 'Output'}</div>
                            <pre className="mt-0.5 max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-[var(--code-bg)] p-2 text-[11px]">{t.rawOutput}</pre>
                          </div>
                        )}
                      </div>
                    ))}
                  </CollapsibleContent>
                </Collapsible>
              )}

              {/* Inline ACP Permission Requests with live timeout (PRD A4) */}
              {turn.permissions.map(perm => (
                <PermissionCard key={perm.id} perm={perm} active={active} onDecide={onPermission} />
              ))}

              {/* Agent Markdown Output */}
              {turn.agentText && (
                <div className="group space-y-2">
                  <MarkdownView content={turn.agentText} onVisLink={onVisLink} />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    {/* Usage & Stop Reason (PRD A9) */}
                    {(turn.usage || turn.stopReason) && (
                      <div className="flex flex-wrap items-center gap-2 font-mono-num text-[11px] text-[var(--ink-muted)]">
                        {turn.stopReason && <span>{zh ? '停止原因' : 'stop'}: {turn.stopReason}</span>}
                        {turn.usage && (
                          <span>
                            {zh ? '用量' : 'usage'}: {Object.entries(turn.usage).map(([k, v]) => `${k}=${String(v)}`).join(' · ')}
                          </span>
                        )}
                      </div>
                    )}
                    {turn.status === 'completed' && onSaveAnswer && (
                      <Button size="sm" variant="ghost" onClick={() => onSaveAnswer(turn.id)}>
                        <Bookmark className="h-3.5 w-3.5" strokeWidth={1.6} />
                        <span>{zh ? '存为笔记提案' : 'Save as note proposal'}</span>
                      </Button>
                    )}
                  </div>
                </div>
              )}

              {active && (
                <div className="flex items-center gap-2 text-xs text-[var(--ink-muted)]">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--accent)]" />
                  <span>
                    {turn.status === 'waiting_permission'
                      ? (zh ? '等待你的授权…' : 'Waiting for your approval…')
                      : turn.status === 'cancelling'
                      ? (zh ? '正在停止…' : 'Stopping…')
                      : (zh ? '正在思考与查询数据…' : 'Thinking and querying data…')}
                  </span>
                </div>
              )}

              {turn.status === 'cancelled' && (
                <div className="text-xs text-[var(--ink-muted)]">
                  {zh ? '已停止生成，已有内容已保留。' : 'Generation stopped. Partial output has been preserved.'}
                </div>
              )}

              {turn.error && (
                <div className="rounded-xl px-3.5 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
                  {turn.error}
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function PermissionCard({
  perm,
  active,
  onDecide,
}: {
  perm: ProjectedPermission;
  active: boolean;
  onDecide: (permissionId: string, optionId: string | null) => Promise<void>;
}) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [now, setNow] = useState(Date.now());
  const expiryMs = perm.expiresAt ? perm.expiresAt * 1000 : 0;

  useEffect(() => {
    if (perm.resolved || !active || !expiryMs) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [perm.resolved, active, expiryMs]);

  const expired = expiryMs > 0 && now >= expiryMs;
  const remainingSec = expiryMs > 0 ? Math.max(0, Math.ceil((expiryMs - now) / 1000)) : null;
  const disabled = busy || submitted || perm.resolved !== null || !active || expired;

  async function choose(optionId: string | null) {
    setBusy(true);
    try {
      await onDecide(perm.id, optionId);
      setSubmitted(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="space-y-2.5 rounded-xl border p-3.5 text-xs"
      style={{ background: 'var(--status-warn-soft)', borderColor: 'transparent' }}
    >
      <div className="flex items-center justify-between gap-2 font-medium" style={{ color: 'var(--status-warn)' }}>
        <div className="flex items-center gap-2">
          <ShieldAlert className="h-4 w-4 shrink-0" />
          <span>{zh ? `助手请求授权：${perm.title}` : `Agent requested permission: ${perm.title}`}</span>
        </div>
        {!perm.resolved && active && remainingSec !== null && (
          <span className="font-mono-num text-[11px]">
            {expired ? (zh ? '已超时拒绝' : 'Timed out') : (zh ? `${remainingSec} 秒后超时` : `Expires in ${remainingSec}s`)}
          </span>
        )}
      </div>

      {perm.toolCall && (
        <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded-lg bg-[var(--bg-surface)]/80 p-2 font-mono-num text-[11px] text-[var(--ink-secondary)]">
          {JSON.stringify(perm.toolCall, null, 2)}
        </pre>
      )}

      {perm.resolved ? (
        <div className="font-mono-num text-[var(--ink-secondary)]">
          {zh ? '已处理：' : 'Resolved: '}
          {perm.resolved.allowed ? (zh ? '已允许' : 'Allowed') : (zh ? '已拒绝' : 'Denied')}
          {perm.resolved.optionId ? ` (${perm.resolved.optionId})` : ''}
        </div>
      ) : !active ? (
        <div className="text-[var(--ink-muted)]">{zh ? '回合已结束' : 'Turn ended'}</div>
      ) : expired ? (
        <div className="text-[var(--ink-muted)]">{zh ? '授权请求已超时并自动拒绝' : 'Permission request timed out and was automatically denied'}</div>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {perm.options.map(opt => (
            <Button
              key={opt.optionId}
              size="sm"
              disabled={disabled}
              variant={opt.kind.includes('allow') ? 'default' : 'outline'}
              onClick={() => void choose(opt.optionId)}
            >
              {opt.name}
            </Button>
          ))}
          <Button size="sm" variant="ghost" disabled={disabled} onClick={() => void choose(null)}>
            {zh ? '拒绝' : 'Deny'}
          </Button>
        </div>
      )}
    </div>
  );
}
