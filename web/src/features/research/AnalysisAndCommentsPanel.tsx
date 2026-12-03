import { useEffect, useState } from 'react';
import { AlertTriangle, Bookmark, MessageSquarePlus, Pencil, Trash2 } from 'lucide-react';
import type {
  AnalysisRecord, AnalysisStatusResult, Api, ChartComment, SaveAnswerResult,
} from '../../lib/api';
import { formatRelativeTime } from '../../lib/colors';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input, Textarea } from '../../components/ui/input';
import { DiffView } from '../../components/notebook/DiffView';

interface AnalysisAndCommentsPanelProps {
  api: Api;
  projectId: string;
  pageId: string;
  metricKey: string;
  runIds: string[];
  analyses: AnalysisRecord[];
  selection: [number, number] | null;
  revision: number;
  onHighlightRange: (range: [number, number] | null) => void;
  onEvidenceRanges: (ranges: { range: [number, number]; label?: string }[]) => void;
  onProposalCreated: () => void;
}

export function AnalysisAndCommentsPanel({
  api,
  projectId,
  pageId,
  metricKey,
  runIds,
  analyses,
  selection,
  revision,
  onHighlightRange,
  onEvidenceRanges,
  onProposalCreated,
}: AnalysisAndCommentsPanelProps) {
  const [analysisStatus, setAnalysisStatus] = useState<AnalysisStatusResult | null>(null);
  const [analysisError, setAnalysisError] = useState<string | null>(null);

  // Save analysis as note proposal dialog
  const [saveOpen, setSaveOpen] = useState(false);
  const [savePath, setSavePath] = useState(`projects/${projectId}/notes/analysis-summary.md`);
  const [saveBindings, setSaveBindings] = useState('[]');
  const [allowUnverified, setAllowUnverified] = useState(false);
  const [saveResult, setSaveResult] = useState<SaveAnswerResult | null>(null);
  const [saveBusy, setSaveBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Chart comments state (PRD M11)
  const [comments, setComments] = useState<ChartComment[]>([]);
  const [commentRunId, setCommentRunId] = useState(runIds[0] ?? '');
  const [commentStepRange, setCommentStepRange] = useState('');
  const [commentBody, setCommentBody] = useState('');
  const [commentBusy, setCommentBusy] = useState(false);
  const [commentError, setCommentError] = useState<string | null>(null);
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [editingCommentBody, setEditingCommentBody] = useState('');

  const latestAnalysisId = analyses.length > 0 ? analyses[analyses.length - 1].id : null;
  const runsKey = runIds.join('\0');

  useEffect(() => {
    setCommentRunId(prev => (prev && runIds.includes(prev) ? prev : runIds[0] ?? ''));
  }, [runsKey]);

  useEffect(() => {
    if (selection) {
      const a = Math.max(0, Math.round(selection[0]));
      const b = Math.max(0, Math.round(selection[1]));
      setCommentStepRange(a === b ? String(a) : `${Math.min(a, b)}..${Math.max(a, b)}`);
    }
  }, [selection]);

  // Fetch latest analysis + staleness check (PRD M6 / M7)
  useEffect(() => {
    if (!latestAnalysisId) {
      setAnalysisStatus(null);
      onEvidenceRanges([]);
      return;
    }
    const ctrl = new AbortController();
    setAnalysisError(null);
    api
      .analysisStatus(projectId, latestAnalysisId, ctrl.signal)
      .then(res => {
        setAnalysisStatus(res);
        const ranges: { range: [number, number]; label?: string }[] = [];
        for (const ev of res.payload.evidence ?? []) {
          if (Array.isArray(ev.range) && ev.range.length === 2 && Number.isFinite(ev.range[0]) && Number.isFinite(ev.range[1])) {
            ranges.push({ range: [ev.range[0], ev.range[1]], label: ev.run_id });
          }
        }
        onEvidenceRanges(ranges);
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setAnalysisError(err instanceof Error ? err.message : '加载趋势判断失败');
      });
    return () => ctrl.abort();
  }, [api, projectId, latestAnalysisId, revision]);

  // Fetch page comments (PRD M11)
  useEffect(() => {
    const ctrl = new AbortController();
    api
      .comments(projectId, pageId, 100, 0, ctrl.signal)
      .then(list => setComments(list))
      .catch(() => { /* ignore transient comment load error */ });
    return () => ctrl.abort();
  }, [api, projectId, pageId, revision]);

  async function handleAddComment(event: React.FormEvent) {
    event.preventDefault();
    const selector = commentStepRange.trim();
    const body = commentBody.trim();
    if (!commentRunId || !selector || !body) return;
    setCommentBusy(true);
    setCommentError(null);
    try {
      const target = `vis://${projectId}/run/${encodeURIComponent(commentRunId)}/metric/${encodeURIComponent(metricKey)}@${selector}`;
      const created = await api.createComment(projectId, pageId, { target, body });
      setComments(prev => [...prev, created]);
      setCommentBody('');
    } catch (err) {
      setCommentError(err instanceof Error ? err.message : '创建评论失败（需对应已存在的存储 step 区间）');
    } finally {
      setCommentBusy(false);
    }
  }

  async function handleSaveEditComment(comment: ChartComment) {
    const body = editingCommentBody.trim();
    if (!body) return;
    setCommentBusy(true);
    setCommentError(null);
    try {
      const updated = await api.updateComment(projectId, comment.id, {
        expected_revision: comment.revision,
        body,
      });
      setComments(prev => prev.map(c => (c.id === updated.id ? updated : c)));
      setEditingCommentId(null);
    } catch (err) {
      setCommentError(err instanceof Error ? err.message : '更新评论失败');
    } finally {
      setCommentBusy(false);
    }
  }

  async function handleDeleteComment(comment: ChartComment) {
    setCommentBusy(true);
    setCommentError(null);
    try {
      await api.deleteComment(projectId, comment.id, comment.revision);
      setComments(prev => prev.filter(c => c.id !== comment.id));
    } catch (err) {
      setCommentError(err instanceof Error ? err.message : '删除评论失败');
    } finally {
      setCommentBusy(false);
    }
  }

  async function handleSaveAnalysis(previewOnly: boolean) {
    if (!analysisStatus) return;
    setSaveBusy(true);
    setSaveError(null);
    try {
      const parsed: unknown = JSON.parse(saveBindings);
      if (!Array.isArray(parsed)) throw new Error('Bindings 必须是 JSON 数组');
      const res = await api.saveAnalysisNote(projectId, analysisStatus.id, {
        path: savePath.trim(),
        bindings: parsed,
        preview: previewOnly,
        require_complete: !allowUnverified,
        allow_unverified: allowUnverified,
      });
      setSaveResult(res);
      if (res.saved) onProposalCreated();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : '保存趋势判断失败');
    } finally {
      setSaveBusy(false);
    }
  }

  const payload = analysisStatus?.payload;
  const uncertainties = Array.isArray(payload?.uncertainties)
    ? payload.uncertainties
    : Array.isArray(payload?.uncertainty)
    ? payload.uncertainty
    : typeof payload?.uncertainty === 'string'
    ? [payload.uncertainty]
    : [];
  const nextChecks = Array.isArray(payload?.next_checks)
    ? payload.next_checks
    : Array.isArray(payload?.suggestions)
    ? payload.suggestions
    : [];

  return (
    <div className="space-y-6">
      {/* Trend Judgment / Analysis Panel (PRD M6 & M7) */}
      {(analysisStatus || analysisError) && (
        <section className="space-y-3 border-t border-[var(--border-subtle)] pt-5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-[14px] font-medium">趋势判断</span>
              {analysisStatus?.stale ? (
                <Badge variant="warn">
                  <AlertTriangle className="h-3 w-3" />
                  <span>已过期</span>
                </Badge>
              ) : (
                <Badge variant="ok">已冻结核验</Badge>
              )}
            </div>
            {analysisStatus && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setSaveOpen(true);
                  setSaveResult(null);
                  setSaveError(null);
                }}
              >
                <Bookmark className="h-3.5 w-3.5" />
                <span>存为笔记提案</span>
              </Button>
            )}
          </div>

          {analysisError && (
            <div className="rounded-xl px-3.5 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
              {analysisError}
            </div>
          )}

          {analysisStatus?.stale && (
            <div className="space-y-1 rounded-xl p-3 text-xs" style={{ background: 'var(--status-warn-soft)', color: 'var(--status-warn)' }}>
              <div className="font-medium">数据或上下文已变化（未自动重算）：</div>
              {Object.entries(analysisStatus.data_changes).map(([rid, ch]) => (
                <div key={rid} className="font-mono-num">
                  • {rid}: {ch.added_steps !== null ? `新增 ${ch.added_steps} 步` : '数据变更'}
                  {ch.added_rows !== null ? `（+${ch.added_rows} 行）` : ''}
                </div>
              ))}
              {analysisStatus.reasons.map((r, i) => (
                <div key={i}>• {r}</div>
              ))}
            </div>
          )}

          {payload && (
            <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4 text-xs">
              {(payload.conclusion || payload.summary) && (
                <div className="space-y-1">
                  <div className="font-medium text-[var(--ink-muted)]">结论</div>
                  <p className="text-[13.5px] leading-relaxed text-[var(--ink-primary)]">
                    {payload.conclusion || payload.summary}
                  </p>
                </div>
              )}

              {(payload.evidence?.length ?? 0) > 0 && (
                <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
                  <div className="font-medium text-[var(--ink-muted)]">依据（悬停高亮曲线区间）</div>
                  <div className="space-y-1">
                    {payload.evidence!.map((ev, idx) => (
                      <div
                        key={idx}
                        onMouseEnter={() => {
                          if (Array.isArray(ev.range) && ev.range.length === 2) {
                            onHighlightRange([ev.range[0], ev.range[1]]);
                          }
                        }}
                        onMouseLeave={() => onHighlightRange(null)}
                        className="flex items-center justify-between gap-3 rounded-lg bg-[var(--bg-surface)] px-3 py-1.5 font-mono-num"
                      >
                        <span className="truncate">{ev.claim || `${ev.run_id}${ev.range ? ` @ ${ev.range[0]}..${ev.range[1]}` : ''}`}</span>
                        {ev.value !== undefined && <span className="shrink-0 font-semibold">{String(ev.value)}</span>}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {uncertainties.length > 0 && (
                <div className="space-y-1 border-t border-[var(--border-subtle)] pt-3">
                  <div className="font-medium text-[var(--ink-muted)]">不确定性</div>
                  {uncertainties.map((u, idx) => <div key={idx} className="text-[var(--ink-secondary)]">• {u}</div>)}
                </div>
              )}

              {nextChecks.length > 0 && (
                <div className="space-y-1 border-t border-[var(--border-subtle)] pt-3">
                  <div className="font-medium text-[var(--ink-muted)]">建议查看</div>
                  {nextChecks.map((s, idx) => <div key={idx} className="text-[var(--ink-secondary)]">• {s}</div>)}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* Chart Comments Section (PRD M11) */}
      <section className="space-y-3 border-t border-[var(--border-subtle)] pt-5">
        <div className="flex items-center justify-between text-xs">
          <span className="text-[14px] font-medium text-[var(--ink-primary)]">图上评论 ({comments.length})</span>
          <span className="text-[var(--ink-muted)]">评论会自动进入下一次 Agent 上下文</span>
        </div>

        {commentError && (
          <div className="rounded-xl px-3.5 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
            {commentError}
          </div>
        )}

        <form onSubmit={handleAddComment} className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 text-xs">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <select
              value={commentRunId}
              onChange={e => setCommentRunId(e.target.value)}
              className="h-8 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 font-mono-num text-xs"
            >
              {runIds.map(id => <option key={id} value={id}>{id}</option>)}
            </select>
            <Input
              value={commentStepRange}
              onChange={e => setCommentStepRange(e.target.value)}
              placeholder="存储步数或区间，如 300 或 300..450"
              className="h-8 font-mono-num text-xs"
            />
          </div>
          <div className="flex items-center gap-2">
            <Input
              value={commentBody}
              onChange={e => setCommentBody(e.target.value)}
              placeholder="针对该点/区间写下观察或怀疑（Agent 下次提问可见）…"
              className="h-8 text-xs"
            />
            <Button type="submit" size="sm" disabled={commentBusy || !commentStepRange.trim() || !commentBody.trim()}>
              <MessageSquarePlus className="h-3.5 w-3.5" />
              <span>添加</span>
            </Button>
          </div>
        </form>

        {comments.length > 0 && (
          <div className="space-y-2">
            {comments.map(c => {
              const stepMatch = c.target.match(/@(\d+)(?:\.\.(\d+))?$/);
              const range: [number, number] | null = stepMatch
                ? [Number(stepMatch[1]), Number(stepMatch[2] ?? stepMatch[1])]
                : null;
              return (
                <div
                  key={c.id}
                  onMouseEnter={() => range && onHighlightRange(range)}
                  onMouseLeave={() => onHighlightRange(null)}
                  className="space-y-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono-num text-[11px] text-[var(--accent)]" title={c.target}>
                      {c.target.replace(/^vis:\/\/[^/]+\//, '')}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <span className="text-[11px] text-[var(--ink-muted)]">{formatRelativeTime(c.updated_at)}</span>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        onClick={() => {
                          setEditingCommentId(c.id);
                          setEditingCommentBody(c.body);
                        }}
                        title="编辑评论"
                      >
                        <Pencil className="h-3 w-3" />
                      </Button>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        disabled={commentBusy}
                        onClick={() => void handleDeleteComment(c)}
                        title="删除评论"
                      >
                        <Trash2 className="h-3 w-3" />
                      </Button>
                    </div>
                  </div>
                  {editingCommentId === c.id ? (
                    <div className="flex items-center gap-1.5">
                      <Input
                        value={editingCommentBody}
                        onChange={e => setEditingCommentBody(e.target.value)}
                        className="h-7 text-xs"
                      />
                      <Button size="sm" disabled={commentBusy} onClick={() => void handleSaveEditComment(c)}>保存</Button>
                      <Button size="sm" variant="ghost" onClick={() => setEditingCommentId(null)}>取消</Button>
                    </div>
                  ) : (
                    <p className="text-[var(--ink-primary)] leading-relaxed">{c.body}</p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Save Analysis to Note Proposal Dialog */}
      <Dialog open={saveOpen} onOpenChange={setSaveOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>将趋势判断存为笔记提案</DialogTitle>
            <DialogDescription>按冻结数据核验数值并生成待审提案，绝不自动应用。</DialogDescription>
          </DialogHeader>
          <div className="flex-1 space-y-4 overflow-y-auto p-6">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[var(--ink-secondary)]">目标笔记路径</label>
              <Input value={savePath} onChange={e => setSavePath(e.target.value)} className="font-mono-num text-xs" />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[var(--ink-secondary)]">显式数值绑定 (JSON 数组)</label>
              <Textarea value={saveBindings} onChange={e => setSaveBindings(e.target.value)} className="font-mono-num text-xs" />
            </div>
            <label className="flex items-center gap-2 text-xs text-[var(--ink-secondary)]">
              <input type="checkbox" checked={allowUnverified} onChange={e => setAllowUnverified(e.target.checked)} />
              <span>显式放行未核验数值（将在提案中附带警告）</span>
            </label>
            {saveError && <p className="text-xs" style={{ color: 'var(--status-err)' }}>{saveError}</p>}
            {saveResult && (
              <div className="space-y-2">
                <Badge variant={saveResult.saved ? 'ok' : saveResult.complete ? 'ok' : 'warn'}>
                  {saveResult.saved ? '已创建待审提案' : saveResult.complete ? '核验通过' : '存在歧义或未匹配数值'}
                </Badge>
                {saveResult.proposal && (
                  <div className="overflow-hidden rounded-xl border border-[var(--border-subtle)]">
                    <DiffView diff={saveResult.proposal.diff} />
                  </div>
                )}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" disabled={saveBusy} onClick={() => void handleSaveAnalysis(true)}>核验预览</Button>
              <Button size="sm" disabled={saveBusy} onClick={() => void handleSaveAnalysis(false)}>创建待审提案</Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
