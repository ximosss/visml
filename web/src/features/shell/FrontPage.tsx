import { useState } from 'react';
import { ArrowRight, BookOpen, Plus } from 'lucide-react';
import type { Project } from '../../lib/api';
import { formatRelativeTime } from '../../lib/colors';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input, Textarea } from '../../components/ui/input';

interface FrontPageProps {
  projects: Project[];
  loading: boolean;
  error: string | null;
  onOpenProject: (id: string) => void;
  onCreateProject: (payload: { id: string; brief?: string; repo?: string; primary_metric?: string; target?: number | null }) => Promise<void>;
}

export function FrontPage({ projects, loading, error, onOpenProject, onCreateProject }: FrontPageProps) {
  const [createOpen, setCreateOpen] = useState(false);
  const [projectId, setProjectId] = useState('');
  const [brief, setBrief] = useState('');
  const [repo, setRepo] = useState('');
  const [primaryMetric, setPrimaryMetric] = useState('');
  const [target, setTarget] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  async function handleCreate(event: React.FormEvent) {
    event.preventDefault();
    const id = projectId.trim();
    if (!id) return;
    setSubmitting(true);
    setFormError(null);
    try {
      const parsedTarget = target.trim() ? Number(target.trim()) : null;
      await onCreateProject({
        id,
        brief: brief.trim() || undefined,
        repo: repo.trim() || undefined,
        primary_metric: primaryMetric.trim() || undefined,
        target: parsedTarget !== null && Number.isFinite(parsedTarget) ? parsedTarget : null,
      });
      setCreateOpen(false);
      setProjectId('');
      setBrief('');
      setRepo('');
      setPrimaryMetric('');
      setTarget('');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '创建项目失败');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex-1 overflow-y-auto px-8 py-12">
      <div className="mx-auto max-w-3xl space-y-8">
        <div className="flex items-end justify-between gap-4">
          <div className="space-y-1.5">
            <div className="flex items-center gap-2 text-xs font-medium text-[var(--ink-muted)]">
              <BookOpen className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span>Vis-ML · 研究笔记本</span>
            </div>
            <h1 className="text-2xl font-semibold tracking-tight">项目</h1>
          </div>
          <Button onClick={() => setCreateOpen(true)}>
            <Plus className="h-4 w-4" strokeWidth={1.7} />
            <span>新建项目</span>
          </Button>
        </div>

        {error && (
          <div className="rounded-xl border px-4 py-3 text-sm" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)', borderColor: 'transparent' }}>
            {error}
          </div>
        )}

        {loading && projects.length === 0 ? (
          <div className="space-y-2.5">
            {[1, 2, 3].map(i => (
              <div key={i} className="h-20 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />
            ))}
          </div>
        ) : projects.length === 0 ? (
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-8 py-12 text-center space-y-3" style={{ boxShadow: 'var(--shadow-card)' }}>
            <p className="text-[15px] font-medium">还没有实验项目</p>
            <p className="mx-auto max-w-md text-[13px] text-[var(--ink-secondary)]">
              新建一个项目，或在训练脚本里用 <code className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-num text-xs">import trackio as wandb</code> 开始本地记录，数据会自动出现在这里。
            </p>
            <div className="pt-2">
              <Button variant="outline" onClick={() => setCreateOpen(true)}>创建第一个项目</Button>
            </div>
          </div>
        ) : (
          <div className="space-y-2.5">
            {projects.map(p => (
              <button
                key={p.id}
                type="button"
                onClick={() => onOpenProject(p.id)}
                className="group flex w-full items-center justify-between gap-6 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-4 text-left transition-colors hover:border-[var(--border-default)] cursor-pointer"
                style={{ boxShadow: 'var(--shadow-card)' }}
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2.5">
                    <span className="truncate text-[15px] font-medium text-[var(--ink-primary)]">
                      {p.name || p.id}
                    </span>
                    {p.last_opened_at && (
                      <span className="shrink-0 text-xs text-[var(--ink-muted)]">
                        {formatRelativeTime(p.last_opened_at)}
                      </span>
                    )}
                  </div>
                  {p.brief ? (
                    <p className="line-clamp-1 text-[13.5px] text-[var(--ink-secondary)]">{p.brief}</p>
                  ) : (
                    <p className="text-xs text-[var(--ink-muted)]">点击打开项目封面与实验记录</p>
                  )}
                </div>
                <ArrowRight className="h-4 w-4 shrink-0 text-[var(--ink-muted)] transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--ink-primary)]" strokeWidth={1.6} />
              </button>
            ))}
          </div>
        )}
      </div>

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>新建研究项目</DialogTitle>
            <DialogDescription>项目简介与目标值会成为 Agent 解读指标时的默认参照物。</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreate} className="space-y-4 p-6">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[var(--ink-secondary)]">项目标识 (ID)</label>
              <Input value={projectId} onChange={e => setProjectId(e.target.value)} placeholder="如 bird-text2sql-rl" required />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[var(--ink-secondary)]">研究简介</label>
              <Textarea value={brief} onChange={e => setBrief(e.target.value)} placeholder="任务、基座模型、核心奖励与对照基线…" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[var(--ink-secondary)]">代码仓库路径</label>
                <Input value={repo} onChange={e => setRepo(e.target.value)} placeholder="~/code/my-exp" className="font-mono-num text-xs" />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[var(--ink-secondary)]">主指标与目标值</label>
                <div className="flex gap-2">
                  <Input value={primaryMetric} onChange={e => setPrimaryMetric(e.target.value)} placeholder="eval/avg@1" className="font-mono-num text-xs" />
                  <Input value={target} onChange={e => setTarget(e.target.value)} placeholder="0.78" className="w-20 font-mono-num text-xs" />
                </div>
              </div>
            </div>
            {formError && <p className="text-xs" style={{ color: 'var(--status-err)' }}>{formError}</p>}
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="ghost" onClick={() => setCreateOpen(false)}>取消</Button>
              <Button type="submit" disabled={submitting || !projectId.trim()}>
                {submitting ? '创建中…' : '创建项目'}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
