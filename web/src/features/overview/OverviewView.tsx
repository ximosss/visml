import { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight, Box, Check, Copy, Database, FolderPlus, Layers, Lightbulb,
  MoreHorizontal, Pencil, Plus, Terminal, Trash2, X,
} from 'lucide-react';
import type {
  Api, ArtifactCatalogEntry, IdeaSnapshot, Metric, NoteProposal,
  Project, ProjectPatchRequest, Run, RunGroup,
} from '../../lib/api';
import type { ArtifactSubTab } from '../../lib/liveRoute';
import { formatArtifactBytes, splitArtifactsByCategory } from '../../lib/artifacts';
import { buildThoughtBlocks, STAGE_META } from '../../lib/thoughtBlocks';
import { formatCompactNumber, runColor } from '../../lib/colors';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu';
import { Input, Textarea } from '../../components/ui/input';
import { RunStatusDot, ThoughtStageGlyph } from '../../components/notebook/StatusGlyph';

interface OverviewViewProps {
  api: Api;
  project: Project;
  runs: Run[];
  groups: RunGroup[];
  catalog: Metric[];
  ideaSnapshot: IdeaSnapshot | null;
  proposals: NoteProposal[];
  revision: number;
  onSaveProject: (patch: ProjectPatchRequest) => Promise<void>;
  onRefresh: () => void;
  onOpenWorkspaceMetrics: (groupId: string | null) => void;
  onOpenWorkspaceArtifacts: (subTab: ArtifactSubTab) => void;
  onOpenIdea: () => void;
  onInspectRun: (runId: string) => void;
  onOpenRunPage: (runId: string) => void;
  onVisLink: (href: string) => void;
}

function readPrimaryMetricValue(run: Run, key: string | null | undefined): number | null {
  if (!key) return null;
  const val = run.summary?.[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

export function OverviewView({
  api,
  project,
  runs,
  groups,
  catalog,
  ideaSnapshot,
  proposals,
  revision,
  onSaveProject,
  onRefresh,
  onOpenWorkspaceMetrics,
  onOpenWorkspaceArtifacts,
  onOpenIdea,
  onInspectRun,
  onOpenRunPage,
  onVisLink,
}: OverviewViewProps) {
  const [editing, setEditing] = useState(false);
  const [brief, setBrief] = useState(project.brief ?? '');
  const [repo, setRepo] = useState(project.repo ?? '');
  const [primaryMetric, setPrimaryMetric] = useState(project.primary_metric ?? '');
  const [target, setTarget] = useState(project.target !== null && project.target !== undefined ? String(project.target) : '');
  const [baselineRun, setBaselineRun] = useState(project.baseline_run ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Delete project guidance modal (safe CLI boundary)
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [copiedDeleteCmd, setCopiedDeleteCmd] = useState(false);

  // Registry (Artifacts: Models / Datasets)
  const [artifacts, setArtifacts] = useState<ArtifactCatalogEntry[]>([]);
  const [artifactsError, setArtifactsError] = useState<string | null>(null);

  // Group Create Dialog (PRD B4)
  const [groupDialogOpen, setGroupDialogOpen] = useState(false);
  const [groupName, setGroupName] = useState('');
  const [groupObjective, setGroupObjective] = useState('');
  const [groupGoal, setGroupGoal] = useState<'max' | 'min' | ''>('max');
  const [groupReplicateKey, setGroupReplicateKey] = useState('');
  const [groupSelectedRuns, setGroupSelectedRuns] = useState<Set<string>>(new Set());
  const [groupSaving, setGroupSaving] = useState(false);
  const [groupError, setGroupError] = useState<string | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    api
      .artifacts(project.id, ctrl.signal)
      .then(list => {
        setArtifacts(list);
        setArtifactsError(null);
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setArtifactsError(err instanceof Error ? err.message : '加载 Dataset / Model 注册表失败');
      });
    return () => ctrl.abort();
  }, [api, project.id, revision]);

  const stats = useMemo(() => {
    const running = runs.filter(r => r.status === 'running').length;
    const finished = runs.filter(r => r.status === 'finished' || r.status === 'completed').length;
    const failed = runs.filter(r => r.status === 'failed' || r.status === 'crashed' || r.status === 'interrupted').length;
    const totalRows = runs.reduce((acc, r) => acc + (r.row_count || 0), 0);

    let bestPrimary: { run: Run; value: number } | null = null;
    if (project.primary_metric) {
      for (const r of runs) {
        const val = readPrimaryMetricValue(r, project.primary_metric);
        if (val !== null && (!bestPrimary || val > bestPrimary.value)) {
          bestPrimary = { run: r, value: val };
        }
      }
    }
    return { running, finished, failed, totalRows, bestPrimary };
  }, [runs, project.primary_metric]);

  const thoughtBlocks = useMemo(
    () => buildThoughtBlocks(ideaSnapshot?.cards ?? [], proposals),
    [ideaSnapshot, proposals],
  );

  const stageCounts = useMemo(() => {
    const counts = { review: 0, active: 0, backlog: 0, concluded: 0, archived: 0 };
    for (const block of thoughtBlocks) {
      counts[block.stage] += 1;
    }
    return counts;
  }, [thoughtBlocks]);

  const highlightedBlocks = useMemo(() => {
    const priority = { review: 0, active: 1, backlog: 2, concluded: 3, archived: 4 };
    return [...thoughtBlocks]
      .filter(b => b.stage !== 'archived')
      .sort((a, b) => priority[a.stage] - priority[b.stage])
      .slice(0, 5);
  }, [thoughtBlocks]);

  const { models, datasets, others } = useMemo(
    () => splitArtifactsByCategory(artifacts),
    [artifacts],
  );

  const groupNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of groups) map.set(g.id, g.name);
    return map;
  }, [groups]);

  const baselineRunLabel = useMemo(() => {
    if (!project.baseline_run) return '—';
    const found = runs.find(r => r.id === project.baseline_run);
    return found ? (found.name || found.id) : project.baseline_run;
  }, [project.baseline_run, runs]);

  const recentRuns = useMemo(() => {
    return [...runs]
      .sort((a, b) => {
        const ta = a.last_timestamp ? Date.parse(a.last_timestamp) : 0;
        const tb = b.last_timestamp ? Date.parse(b.last_timestamp) : 0;
        if (tb !== ta) return tb - ta;
        return (b.last_step ?? 0) - (a.last_step ?? 0);
      })
      .slice(0, 8);
  }, [runs]);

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
      setError(err instanceof Error ? err.message : '保存项目元信息失败');
    } finally {
      setSaving(false);
    }
  }

  async function handleCreateGroup(event: React.FormEvent) {
    event.preventDefault();
    if (!groupName.trim()) return;
    setGroupSaving(true);
    setGroupError(null);
    try {
      const created = await api.saveGroup(project.id, {
        name: groupName.trim(),
        objective_metric: groupObjective.trim() || null,
        goal: groupGoal || null,
        replicate_key: groupReplicateKey.trim() || null,
      });
      for (const rid of groupSelectedRuns) {
        await api.addGroupRun(project.id, created.id, rid);
      }
      setGroupDialogOpen(false);
      setGroupName('');
      setGroupObjective('');
      setGroupReplicateKey('');
      setGroupSelectedRuns(new Set());
      onRefresh();
    } catch (err) {
      setGroupError(err instanceof Error ? err.message : '创建 Run 组失败');
    } finally {
      setGroupSaving(false);
    }
  }

  async function handleToggleGroupMember(group: RunGroup, runId: string) {
    try {
      if (group.runs.includes(runId)) {
        await api.removeGroupRun(project.id, group.id, runId);
      } else {
        await api.addGroupRun(project.id, group.id, runId);
      }
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新组成员失败');
    }
  }

  const deleteCmd = `python -c "import trackio; trackio.delete_project(${JSON.stringify(project.id)}, force=True)"`;

  return (
    <div className="flex-1 overflow-y-auto px-6 py-8 sm:px-10">
      <div className="mx-auto max-w-4xl space-y-6">
        {error && (
          <div className="rounded-xl px-4 py-2.5 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
            {error}
          </div>
        )}

        {/* Section 1 (Sketch 2): Project Header Card with [...] -> edit / delete */}
        <section
          className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6"
          style={{ boxShadow: 'var(--shadow-card)' }}
        >
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 space-y-2">
              <div className="flex flex-wrap items-center gap-2.5">
                <h1 className="text-2xl font-semibold tracking-tight text-[var(--ink-primary)]">
                  {project.name || project.id}
                </h1>
                {project.name && project.name !== project.id && (
                  <span className="rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 font-mono-num text-xs text-[var(--ink-muted)]">
                    {project.id}
                  </span>
                )}
              </div>

              {!editing && (
                <>
                  <p className="max-w-[68ch] text-[14.5px] leading-relaxed text-[var(--ink-secondary)]">
                    {project.brief || '尚未填写研究简介。点击右上角「··· → Edit」补充目标值、基线 Run 与代码仓库路径，Agent 解读指标时会自动以此为上下文。'}
                  </p>
                  <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 pt-1 font-mono-num text-xs text-[var(--ink-muted)]">
                    <span>
                      repo: <span className="text-[var(--ink-primary)]">{project.repo || '—'}</span>
                    </span>
                    <span>
                      primary: <span className="text-[var(--ink-primary)]">{project.primary_metric || '—'}</span>
                    </span>
                    <span>
                      target: <span className="text-[var(--ink-primary)]">{project.target ?? '—'}</span>
                    </span>
                    <span>
                      baseline: <span className="text-[var(--ink-primary)]">{baselineRunLabel}</span>
                    </span>
                  </div>
                </>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <Button size="sm" onClick={() => onOpenWorkspaceMetrics(null)}>
                <span>Workspace</span>
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.7} />
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="icon-sm" aria-label="项目操作">
                    <MoreHorizontal className="h-4 w-4" strokeWidth={1.65} />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-44">
                  <DropdownMenuItem onSelect={startEdit}>
                    <Pencil className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
                    <span>Edit · 编辑项目</span>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onSelect={() => {
                      setCopiedDeleteCmd(false);
                      setDeleteDialogOpen(true);
                    }}
                    className="text-[var(--status-err)] focus:text-[var(--status-err)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Delete · 删除项目</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>

          {editing && (
            <form onSubmit={handleSave} className="mt-5 space-y-4 border-t border-[var(--border-subtle)] pt-4">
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
                  <Input
                    value={baselineRun}
                    onChange={e => setBaselineRun(e.target.value)}
                    list="overview-runs-list"
                    placeholder="baseline-run-id"
                    className="font-mono-num text-xs"
                  />
                  <datalist id="overview-runs-list">
                    {runs.slice(0, 50).map(r => <option key={r.id} value={r.id}>{r.name || r.id}</option>)}
                  </datalist>
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-[var(--ink-secondary)]">主指标键</label>
                  <Input
                    value={primaryMetric}
                    onChange={e => setPrimaryMetric(e.target.value)}
                    list="overview-metrics-list"
                    placeholder="eval/avg@1"
                    className="font-mono-num text-xs"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-[var(--ink-secondary)]">目标值</label>
                  <Input value={target} onChange={e => setTarget(e.target.value)} placeholder="0.78" className="font-mono-num text-xs" />
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>
                  <X className="h-3.5 w-3.5" />取消
                </Button>
                <Button type="submit" size="sm" disabled={saving}>
                  <Check className="h-3.5 w-3.5" />{saving ? '保存中…' : '保存'}
                </Button>
              </div>
            </form>
          )}
        </section>

        {/* Section 2 (Sketch 2): Some Metainfo / Metadata Statistics + Run Groups */}
        <section
          className="space-y-5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6"
          style={{ boxShadow: 'var(--shadow-card)' }}
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
              Metadata & Statistics
            </h2>
            <Button size="sm" variant="outline" onClick={() => setGroupDialogOpen(true)}>
              <FolderPlus className="h-3.5 w-3.5" />
              <span>新建 Run 组</span>
            </Button>
          </div>

          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <div className="rounded-xl bg-[var(--bg-subtle)]/65 p-3.5">
              <div className="text-[11px] text-[var(--ink-muted)]">实验数量</div>
              <div className="mt-1 font-mono-num text-xl font-semibold text-[var(--ink-primary)]">{runs.length}</div>
              <div className="mt-1 flex flex-wrap gap-1.5 font-mono-num text-[11px] text-[var(--ink-muted)]">
                {stats.running > 0 && <span style={{ color: 'var(--status-ok)' }}>{stats.running} active</span>}
                <span>{stats.finished} done</span>
                {stats.failed > 0 && <span style={{ color: 'var(--status-err)' }}>{stats.failed} err</span>}
              </div>
            </div>

            <div className="rounded-xl bg-[var(--bg-subtle)]/65 p-3.5">
              <div className="text-[11px] text-[var(--ink-muted)]">记录规模</div>
              <div className="mt-1 font-mono-num text-xl font-semibold text-[var(--ink-primary)]">
                {formatCompactNumber(stats.totalRows, 0)}
              </div>
              <div className="mt-1 font-mono-num text-[11px] text-[var(--ink-muted)]">
                {catalog.length} 个已发现指标
              </div>
            </div>

            <div className="rounded-xl bg-[var(--bg-subtle)]/65 p-3.5">
              <div className="text-[11px] text-[var(--ink-muted)]">最佳主指标</div>
              <div className="mt-1 font-mono-num text-xl font-semibold text-[var(--ink-primary)]">
                {stats.bestPrimary ? formatCompactNumber(stats.bestPrimary.value, 4) : '—'}
              </div>
              <div className="mt-1 truncate font-mono-num text-[11px] text-[var(--ink-muted)]">
                {project.target !== null && project.target !== undefined
                  ? `目标 ${project.target}${stats.bestPrimary ? ` · ${stats.bestPrimary.run.name || stats.bestPrimary.run.id}` : ''}`
                  : (project.primary_metric || '未设定主指标')}
              </div>
            </div>

            <div className="rounded-xl bg-[var(--bg-subtle)]/65 p-3.5">
              <div className="text-[11px] text-[var(--ink-muted)]">对比组 / 思维块</div>
              <div className="mt-1 font-mono-num text-xl font-semibold text-[var(--ink-primary)]">
                {groups.length} <span className="text-sm font-normal text-[var(--ink-muted)]">/ {thoughtBlocks.length}</span>
              </div>
              <div className="mt-1 font-mono-num text-[11px] text-[var(--ink-muted)]">
                {stageCounts.review > 0 ? `${stageCounts.review} 块待验收` : `${artifacts.length} 个本地产物`}
              </div>
            </div>
          </div>

          {groups.length > 0 && (
            <div className="space-y-2 border-t border-[var(--border-subtle)] pt-4">
              <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--ink-secondary)]">
                <Layers className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
                <span>Run Groups ({groups.length})</span>
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {groups.map(group => (
                  <div
                    key={group.id}
                    className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-[13px] font-medium text-[var(--ink-primary)]">{group.name}</span>
                          {group.replicate_key && <Badge variant="neutral">rep:{group.replicate_key}</Badge>}
                        </div>
                        {group.objective_metric && (
                          <div className="truncate font-mono-num text-[11px] text-[var(--ink-muted)]">
                            {group.objective_metric}
                          </div>
                        )}
                      </div>
                      <Button size="sm" variant="outline" onClick={() => onOpenWorkspaceMetrics(group.id)}>
                        <span>对比 ({group.runs.length})</span>
                        <ArrowRight className="h-3 w-3" />
                      </Button>
                    </div>
                    {runs.length > 0 && (
                      <div className="flex flex-wrap gap-1 border-t border-[var(--border-subtle)] pt-2">
                        {runs.slice(0, 8).map(r => {
                          const inGroup = group.runs.includes(r.id);
                          return (
                            <button
                              key={r.id}
                              type="button"
                              onClick={() => void handleToggleGroupMember(group, r.id)}
                              className={`rounded-md border px-1.5 py-0.5 font-mono-num text-[10.5px] transition-colors cursor-pointer ${
                                inGroup
                                  ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                                  : 'border-[var(--border-subtle)] text-[var(--ink-muted)] hover:border-[var(--border-default)]'
                              }`}
                            >
                              {inGroup ? '✓ ' : '+ '}{r.name || r.id}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>

        {/* Section 3 (Sketch 2): Recent Runs */}
        <section
          className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6"
          style={{ boxShadow: 'var(--shadow-card)' }}
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
              Recent Runs ({runs.length})
            </h2>
            <Button size="sm" variant="ghost" onClick={() => onOpenWorkspaceMetrics(null)}>
              <span>在 Workspace 打开全部</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </Button>
          </div>

          {recentRuns.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border-default)] px-5 py-8 text-center text-xs text-[var(--ink-muted)]">
              暂无实验记录。在训练脚本中调用 <code className="font-mono-num">trackio.init(project=&quot;{project.id}&quot;)</code> 即可自动同步。
            </div>
          ) : (
            <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)]">
              {recentRuns.map((run, idx) => {
                const primaryVal = readPrimaryMetricValue(run, project.primary_metric);
                return (
                  <div
                    key={run.id}
                    className="group flex items-center justify-between gap-4 px-4 py-2.5 transition-colors hover:bg-[var(--bg-hover)]/65"
                  >
                    <button
                      type="button"
                      onClick={() => onInspectRun(run.id)}
                      className="flex min-w-0 flex-1 items-center gap-2.5 text-left cursor-pointer"
                    >
                      <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: runColor(run.id, idx) }} />
                      <span className="min-w-[100px] truncate text-[13.5px] font-medium text-[var(--ink-primary)]">
                        {run.name || run.id}
                      </span>
                      <RunStatusDot status={run.status} />
                      {project.baseline_run === run.id && <Badge variant="accent" className="shrink-0">baseline</Badge>}
                      {run.groups.slice(0, 2).map(gid => (
                        <Badge key={gid} variant="neutral" className="hidden max-w-[160px] shrink-0 truncate sm:inline-flex">
                          {groupNameMap.get(gid) ?? gid}
                        </Badge>
                      ))}
                    </button>

                    <div className="flex shrink-0 items-center gap-3 font-mono-num text-xs">
                      {primaryVal !== null && (
                        <span className="font-semibold text-[var(--ink-primary)]" title={project.primary_metric ?? ''}>
                          {formatCompactNumber(primaryVal, 4)}
                        </span>
                      )}
                      <span className="text-[var(--ink-muted)]">step {run.last_step ?? 0}</span>
                      <button
                        type="button"
                        onClick={() => onOpenRunPage(run.id)}
                        className="rounded-md px-2 py-0.5 text-[11px] text-[var(--ink-secondary)] opacity-0 transition-opacity hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] group-hover:opacity-100 cursor-pointer"
                      >
                        详情页
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Section 4 (Sketch 2): Thinking Block (Thought Blocks summary) */}
        <section
          className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6"
          style={{ boxShadow: 'var(--shadow-card)' }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h2 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
                <Lightbulb className="h-3.5 w-3.5" />
                <span>Thinking Blocks ({thoughtBlocks.length})</span>
              </h2>
              <div className="flex items-center gap-1.5 text-[11px] font-mono-num">
                {stageCounts.review > 0 && <Badge variant="warn">{stageCounts.review} 待验收</Badge>}
                {stageCounts.active > 0 && <Badge variant="accent">{stageCounts.active} 验证中</Badge>}
                {stageCounts.concluded > 0 && <Badge variant="ok">{stageCounts.concluded} 已定论</Badge>}
              </div>
            </div>
            <Button size="sm" variant="ghost" onClick={onOpenIdea}>
              <span>进入 Idea 看板</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </Button>
          </div>

          {highlightedBlocks.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border-default)] px-5 py-7 text-center text-xs text-[var(--ink-muted)]">
              暂无思维块。在 <button type="button" onClick={onOpenIdea} className="font-medium text-[var(--accent)] hover:underline cursor-pointer">Idea</button> 中记录实验假设、关联 Run 组并审阅 Agent 整理的实验结论。
            </div>
          ) : (
            <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)]">
              {highlightedBlocks.map(block => (
                <button
                  key={block.card.id}
                  type="button"
                  onClick={onOpenIdea}
                  className="flex w-full items-center justify-between gap-4 px-4 py-3 text-left transition-colors hover:bg-[var(--bg-hover)]/65 cursor-pointer"
                >
                  <div className="flex min-w-0 items-start gap-2.5">
                    <span className="mt-0.5 shrink-0">
                      <ThoughtStageGlyph stage={block.stage} />
                    </span>
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="font-mono-num text-[11px] text-[var(--ink-muted)]">{block.code}</span>
                        <span className="truncate text-[13.5px] font-medium text-[var(--ink-primary)]">
                          {block.card.frontmatter.title || block.card.id}
                        </span>
                        <Badge variant={block.stage === 'review' ? 'warn' : block.stage === 'concluded' ? 'ok' : 'neutral'}>
                          {STAGE_META[block.stage].label}
                        </Badge>
                      </div>
                      {block.card.frontmatter.hypothesis && (
                        <p className="line-clamp-1 text-xs text-[var(--ink-secondary)]">
                          {block.card.frontmatter.hypothesis}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="shrink-0 font-mono-num text-xs text-[var(--ink-muted)]">
                    {block.card.progress.fraction !== null
                      ? `${Math.round(block.card.progress.fraction * 100)}%`
                      : `${block.card.progress.run_count} runs`}
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>

        {/* Section 5 (Sketch 2): Dataset / Model */}
        <section
          className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6"
          style={{ boxShadow: 'var(--shadow-card)' }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
              <Database className="h-3.5 w-3.5" />
              <span>Dataset & Model ({artifacts.length})</span>
            </h2>
            <div className="flex items-center gap-1">
              <Button size="sm" variant="ghost" onClick={() => onOpenWorkspaceArtifacts('model')}>
                <span>Models ({models.length})</span>
              </Button>
              <Button size="sm" variant="ghost" onClick={() => onOpenWorkspaceArtifacts('dataset')}>
                <span>Datasets ({datasets.length})</span>
              </Button>
              <Button size="sm" variant="ghost" onClick={() => onOpenWorkspaceArtifacts('lineage')}>
                <span>Lineage</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>

          {artifactsError && (
            <div className="rounded-xl px-4 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
              {artifactsError}
            </div>
          )}

          {artifacts.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border-default)] px-5 py-7 text-center text-xs text-[var(--ink-muted)]">
              暂无登记的本地 Model 或 Dataset 引用。训练脚本登记 Artifact 引用后会自动显示在这里（仅记引用，不复制权重文件）。
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 p-3.5">
                <div className="flex items-center justify-between text-xs font-medium text-[var(--ink-secondary)]">
                  <span className="flex items-center gap-1.5"><Box className="h-3.5 w-3.5 text-[var(--accent)]" />Models ({models.length})</span>
                  <button type="button" onClick={() => onOpenWorkspaceArtifacts('model')} className="text-[11px] text-[var(--accent)] hover:underline cursor-pointer">
                    查看全部
                  </button>
                </div>
                {models.length === 0 ? (
                  <p className="py-2 text-xs text-[var(--ink-muted)]">暂无 Model 产物</p>
                ) : (
                  <div className="space-y-1.5">
                    {models.slice(0, 4).map(art => (
                      <div key={art.name} className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)] px-2.5 py-2 text-xs">
                        <div className="min-w-0">
                          <div className="truncate font-mono-num font-medium text-[var(--ink-primary)]">{art.name}</div>
                          <div className="flex flex-wrap items-center gap-1 pt-0.5">
                            <span className="font-mono-num text-[10.5px] text-[var(--ink-muted)]">
                              {art.latest_version !== null ? `v${art.latest_version}` : '—'} · {formatArtifactBytes(art.size_bytes)}
                            </span>
                            {art.aliases.slice(0, 2).map(al => <Badge key={al} variant="accent">{al}</Badge>)}
                          </div>
                        </div>
                        {art.moved_producers && art.moved_producers.length > 0 && (
                          <button
                            type="button"
                            onClick={() => onVisLink(art.moved_producers![0].address)}
                            className="shrink-0 font-mono-num text-[10.5px] text-[var(--accent)] hover:underline cursor-pointer"
                          >
                            来源
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 p-3.5">
                <div className="flex items-center justify-between text-xs font-medium text-[var(--ink-secondary)]">
                  <span className="flex items-center gap-1.5"><Database className="h-3.5 w-3.5 text-[var(--status-ok)]" />Datasets & Other ({datasets.length + others.length})</span>
                  <button type="button" onClick={() => onOpenWorkspaceArtifacts('dataset')} className="text-[11px] text-[var(--accent)] hover:underline cursor-pointer">
                    查看全部
                  </button>
                </div>
                {datasets.length + others.length === 0 ? (
                  <p className="py-2 text-xs text-[var(--ink-muted)]">暂无 Dataset 产物</p>
                ) : (
                  <div className="space-y-1.5">
                    {[...datasets, ...others].slice(0, 4).map(art => (
                      <div key={art.name} className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)] px-2.5 py-2 text-xs">
                        <div className="min-w-0">
                          <div className="truncate font-mono-num font-medium text-[var(--ink-primary)]">{art.name}</div>
                          <div className="flex flex-wrap items-center gap-1 pt-0.5">
                            <Badge variant="neutral">{art.type}</Badge>
                            <span className="font-mono-num text-[10.5px] text-[var(--ink-muted)]">
                              {art.latest_version !== null ? `v${art.latest_version}` : '—'} · {formatArtifactBytes(art.size_bytes)}
                            </span>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      </div>

      {/* Create Run Group Dialog */}
      <Dialog open={groupDialogOpen} onOpenChange={setGroupDialogOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>新建 Run 组</DialogTitle>
            <DialogDescription>将一组实验归为对比组，设置 replicate_key 后可在 Workspace 中按种子聚合均值与标准差。</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateGroup} className="space-y-4 p-6">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[var(--ink-secondary)]">组名称</label>
              <Input value={groupName} onChange={e => setGroupName(e.target.value)} placeholder="例如：LR 消融 / 3-seed GRPO" required />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[var(--ink-secondary)]">目标指标（可选）</label>
                <Input
                  value={groupObjective}
                  onChange={e => setGroupObjective(e.target.value)}
                  list="overview-metrics-list"
                  placeholder="eval/avg@1"
                  className="font-mono-num text-xs"
                />
                <datalist id="overview-metrics-list">
                  {catalog.slice(0, 60).map(m => <option key={m.key} value={m.key} />)}
                </datalist>
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[var(--ink-secondary)]">目标方向</label>
                <select
                  value={groupGoal}
                  onChange={e => setGroupGoal(e.target.value as 'max' | 'min' | '')}
                  className="h-8 w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs"
                >
                  <option value="max">越大越好 (max)</option>
                  <option value="min">越小越好 (min)</option>
                  <option value="">不指定</option>
                </select>
              </div>
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[var(--ink-secondary)]">重复维度 Config 键 (replicate_key，可选)</label>
              <Input value={groupReplicateKey} onChange={e => setGroupReplicateKey(e.target.value)} placeholder="如 seed" className="font-mono-num text-xs" />
            </div>
            {runs.length > 0 && (
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[var(--ink-secondary)]">初始成员 Runs ({groupSelectedRuns.size})</label>
                <div className="max-h-36 space-y-1 overflow-y-auto rounded-xl border border-[var(--border-subtle)] p-2 text-xs">
                  {runs.map(r => (
                    <label key={r.id} className="flex items-center gap-2 rounded px-1.5 py-1 hover:bg-[var(--bg-hover)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={groupSelectedRuns.has(r.id)}
                        onChange={e => {
                          setGroupSelectedRuns(prev => {
                            const next = new Set(prev);
                            if (e.target.checked) next.add(r.id);
                            else next.delete(r.id);
                            return next;
                          });
                        }}
                      />
                      <span className="truncate font-mono-num">{r.name || r.id}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}
            {groupError && <p className="text-xs" style={{ color: 'var(--status-err)' }}>{groupError}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setGroupDialogOpen(false)}>取消</Button>
              <Button type="submit" disabled={groupSaving || !groupName.trim()}>
                <Plus className="h-3.5 w-3.5" />{groupSaving ? '创建中…' : '创建组'}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Safe Delete Project Guidance Dialog (Sketch 2 ... -> delete) */}
      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-[var(--status-err)]">
              <Trash2 className="h-4 w-4" />
              <span>删除项目 · {project.name || project.id}</span>
            </DialogTitle>
            <DialogDescription>
              为防止误删实验历史与跨项目移动别名，Vis-ML 不通过 HTTP 接口直接销毁项目数据库。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 p-6 text-xs">
            <p className="leading-relaxed text-[var(--ink-secondary)]">
              如需安全删除该项目，请先停止该项目的写入进程与服务，然后在终端执行受 <code className="font-mono-num">visml.lifecycle.project_deletion</code> 准入保护的命令（若项目保留了历史移动依赖，删除会被自动拦截）：
            </p>
            <div className="relative rounded-xl border border-[var(--border-subtle)] bg-[var(--code-bg)] p-3 font-mono-num text-[11.5px]">
              <div className="flex items-center gap-1.5 pb-1.5 text-[10.5px] text-[var(--ink-muted)]">
                <Terminal className="h-3 w-3" />
                <span>Local CLI</span>
              </div>
              <pre className="overflow-x-auto whitespace-pre-wrap">{deleteCmd}</pre>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="mt-2.5"
                onClick={() => {
                  void navigator.clipboard?.writeText(deleteCmd);
                  setCopiedDeleteCmd(true);
                }}
              >
                {copiedDeleteCmd ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copiedDeleteCmd ? '已复制命令' : '复制删除命令'}</span>
              </Button>
            </div>
            <div className="flex justify-end">
              <Button variant="ghost" onClick={() => setDeleteDialogOpen(false)}>关闭</Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
