import { useState } from 'react';
import { ArrowRight, Check, Pencil, X } from 'lucide-react';
import type { Project, ProjectPatchRequest, Run, RunGroup } from '../../lib/api';
import { formatCompactNumber, runColor } from '../../lib/colors';
import { Button } from '../../components/ui/button';
import { Input, Textarea } from '../../components/ui/input';
import { RunStatusDot } from '../../components/notebook/StatusGlyph';

interface OverviewViewProps {
  project: Project;
  runs: Run[];
  groups: RunGroup[];
  onSaveProject: (patch: ProjectPatchRequest) => Promise<void>;
  onOpenRunsWithGroup: (groupId: string | null) => void;
  onInspectRun: (runId: string) => void;
}

export function OverviewView({
  project,
  runs,
  groups,
  onSaveProject,
  onOpenRunsWithGroup,
  onInspectRun,
}: OverviewViewProps) {
  const [editing, setEditing] = useState(false);
  const [brief, setBrief] = useState(project.brief ?? '');
  const [repo, setRepo] = useState(project.repo ?? '');
  const [primaryMetric, setPrimaryMetric] = useState(project.primary_metric ?? '');
  const [target, setTarget] = useState(project.target !== null && project.target !== undefined ? String(project.target) : '');
  const [baselineRun, setBaselineRun] = useState(project.baseline_run ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const runningCount = runs.filter(r => r.status === 'running').length;
  const totalRows = runs.reduce((acc, r) => acc + (r.row_count || 0), 0);

  function startEdit() {
    setBrief(project.brief ?? '');
    setRepo(project.repo ?? '');
    setPrimaryMetric(project.primary_metric ?? '');
    setTarget(project.target !== null && project.target !== undefined ? String(project.target) : '');
    setBaselineRun(project.baseline_run ?? '');
    setError(null);
    setEditing(true);
  }

  async function handleSave(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const parsedTarget = target.trim() ? Number(target.trim()) : null;
      await onSaveProject({
        brief: brief.trim() || null,
        repo: repo.trim() || null,
        primary_metric: primaryMetric.trim() || null,
        target: parsedTarget !== null && Number.isFinite(parsedTarget) ? parsedTarget : null,
        baseline_run: baselineRun.trim() || null,
      });
      setEditing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex-1 overflow-y-auto px-8 py-10">
      <div className="mx-auto max-w-3xl space-y-9">
        {/* Editorial Cover Header */}
        <section className="space-y-3">
          <div className="flex items-start justify-between gap-4">
            <h1 className="text-2xl font-semibold tracking-tight">{project.name || project.id}</h1>
            <div className="flex items-center gap-1.5">
              {!editing && (
                <Button variant="ghost" size="sm" onClick={startEdit}>
                  <Pencil className="h-3.5 w-3.5" strokeWidth={1.6} />
                  <span>编辑元信息</span>
                </Button>
              )}
              <Button size="sm" onClick={() => onOpenRunsWithGroup(null)}>
                <span>进入 Runs</span>
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.7} />
              </Button>
            </div>
          </div>

          {editing ? (
            <form onSubmit={handleSave} className="space-y-4 rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5" style={{ boxShadow: 'var(--shadow-card)' }}>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[var(--ink-secondary)]">项目简介（自动成为 Agent 默认上下文）</label>
                <Textarea value={brief} onChange={e => setBrief(e.target.value)} placeholder="描述研究任务、基座模型、奖励定义与核心目标…" />
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-[var(--ink-secondary)]">代码仓库路径</label>
                  <Input value={repo} onChange={e => setRepo(e.target.value)} placeholder="~/code/project" className="font-mono-num text-xs" />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-[var(--ink-secondary)]">基线 Run</label>
                  <Input value={baselineRun} onChange={e => setBaselineRun(e.target.value)} placeholder="baseline-run-id" className="font-mono-num text-xs" />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-[var(--ink-secondary)]">主指标键</label>
                  <Input value={primaryMetric} onChange={e => setPrimaryMetric(e.target.value)} placeholder="eval/avg@1" className="font-mono-num text-xs" />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-[var(--ink-secondary)]">目标值</label>
                  <Input value={target} onChange={e => setTarget(e.target.value)} placeholder="0.78" className="font-mono-num text-xs" />
                </div>
              </div>
              {error && <p className="text-xs" style={{ color: 'var(--status-err)' }}>{error}</p>}
              <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>
                  <X className="h-3.5 w-3.5" />取消
                </Button>
                <Button type="submit" size="sm" disabled={saving}>
                  <Check className="h-3.5 w-3.5" />{saving ? '保存中…' : '保存'}
                </Button>
              </div>
            </form>
          ) : (
            <p className="max-w-[64ch] text-[15px] leading-relaxed text-[var(--ink-secondary)]">
              {project.brief || '尚未填写项目简介。点击右上角「编辑元信息」补充目标值、基线与代码仓库，Agent 解读曲线时会自动以此为参照。'}
            </p>
          )}
        </section>

        {/* Quiet 3-column Metric Strip */}
        <section className="grid grid-cols-1 gap-6 border-y border-[var(--border-subtle)] py-5 sm:grid-cols-3">
          <div>
            <div className="text-xs text-[var(--ink-muted)]">实验规模</div>
            <div className="mt-1 flex items-baseline gap-2 font-mono-num">
              <span className="text-xl font-semibold">{runs.length}</span>
              <span className="text-xs text-[var(--ink-muted)]">
                Runs{runningCount > 0 ? ` · ${runningCount} 运行中` : ''} · {formatCompactNumber(totalRows, 0)} 行
              </span>
            </div>
          </div>
          <div>
            <div className="text-xs text-[var(--ink-muted)]">主指标与目标</div>
            <div className="mt-1 font-mono-num">
              <div className="truncate text-[14px] font-medium">
                {project.primary_metric || '未设定'}
              </div>
              {project.target !== null && project.target !== undefined && (
                <div className="text-xs text-[var(--ink-muted)]">目标 {project.target}</div>
              )}
            </div>
          </div>
          <div>
            <div className="text-xs text-[var(--ink-muted)]">代码仓库与基线</div>
            <div className="mt-1 font-mono-num">
              <div className="truncate text-[13.5px] font-medium">{project.repo || '未登记'}</div>
              {project.baseline_run && (
                <div className="text-xs text-[var(--ink-muted)]">基线 {project.baseline_run}</div>
              )}
            </div>
          </div>
        </section>

        {/* Run Groups */}
        {groups.length > 0 && (
          <section className="space-y-3">
            <h2 className="text-xs font-medium text-[var(--ink-muted)]">Run 组</h2>
            <div className="space-y-2">
              {groups.map(group => (
                <button
                  key={group.id}
                  type="button"
                  onClick={() => onOpenRunsWithGroup(group.id)}
                  className="group flex w-full items-center justify-between gap-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 text-left transition-colors hover:border-[var(--border-default)] cursor-pointer"
                  style={{ boxShadow: 'var(--shadow-card)' }}
                >
                  <div className="min-w-0">
                    <div className="text-[14px] font-medium text-[var(--ink-primary)]">{group.name}</div>
                    {group.objective_metric && (
                      <div className="mt-0.5 truncate font-mono-num text-xs text-[var(--ink-muted)]">
                        {group.objective_metric}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2 text-xs text-[var(--ink-muted)]">
                    <span className="font-mono-num">{group.runs.length} runs</span>
                    <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" strokeWidth={1.6} />
                  </div>
                </button>
              ))}
            </div>
          </section>
        )}

        {/* Recent Runs Quiet List */}
        {runs.length > 0 && (
          <section className="space-y-3">
            <h2 className="text-xs font-medium text-[var(--ink-muted)]">最近实验</h2>
            <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]" style={{ boxShadow: 'var(--shadow-card)' }}>
              {runs.slice(0, 8).map((run, idx) => (
                <button
                  key={run.id}
                  type="button"
                  onClick={() => onInspectRun(run.id)}
                  className="flex w-full items-center justify-between gap-4 px-4 py-2.5 text-left transition-colors hover:bg-[var(--bg-hover)]/65 cursor-pointer"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: runColor(run.id, idx) }} />
                    <span className="truncate text-[13.5px] font-medium">{run.name || run.id}</span>
                    <RunStatusDot status={run.status} />
                  </div>
                  <span className="shrink-0 font-mono-num text-xs text-[var(--ink-muted)]">
                    step {run.last_step ?? 0}
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
