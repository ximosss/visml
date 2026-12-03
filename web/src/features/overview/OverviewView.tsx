import { useEffect, useState } from 'react';
import {
  Activity, ArrowRight, Check, Database, FolderPlus, Layers, Pencil, Plus, RefreshCw, X,
} from 'lucide-react';
import type {
  Api, ArtifactCatalogEntry, DiagnosticsReport, ImportJobRecord, Metric,
  Project, ProjectPatchRequest, Run, RunGroup,
} from '../../lib/api';
import { formatCompactNumber, runColor } from '../../lib/colors';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input, Textarea } from '../../components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table';
import { RunStatusDot } from '../../components/notebook/StatusGlyph';

interface OverviewViewProps {
  api: Api;
  project: Project;
  runs: Run[];
  groups: RunGroup[];
  catalog: Metric[];
  revision: number;
  onSaveProject: (patch: ProjectPatchRequest) => Promise<void>;
  onRefresh: () => void;
  onOpenRunsWithGroup: (groupId: string | null) => void;
  onInspectRun: (runId: string) => void;
  onVisLink: (href: string) => void;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return '—';
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function OverviewView({
  api,
  project,
  runs,
  groups,
  catalog,
  revision,
  onSaveProject,
  onRefresh,
  onOpenRunsWithGroup,
  onInspectRun,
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

  // Registry (Artifacts), Imports, Diagnostics
  const [artifacts, setArtifacts] = useState<ArtifactCatalogEntry[]>([]);
  const [artifactsError, setArtifactsError] = useState<string | null>(null);
  const [imports, setImports] = useState<ImportJobRecord[]>([]);
  const [diagnostics, setDiagnostics] = useState<DiagnosticsReport | null>(null);
  const [diagBusy, setDiagBusy] = useState(false);

  // Group Create / Edit Member Dialog (PRD B4)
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
        setArtifactsError(err instanceof Error ? err.message : '加载 Registry 失败');
      });
    api
      .importJobs(project.id, ctrl.signal)
      .then(list => setImports(list))
      .catch(() => { /* optional */ });
    return () => ctrl.abort();
  }, [api, project.id, revision]);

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

  async function handleRunDiagnostics(checkStorage: boolean) {
    setDiagBusy(true);
    try {
      const rep = await api.diagnostics(checkStorage);
      setDiagnostics(rep);
    } catch (err) {
      setError(err instanceof Error ? err.message : '诊断读取失败');
    } finally {
      setDiagBusy(false);
    }
  }

  async function handleCancelImport(jobId: string) {
    try {
      await api.cancelImportJob(project.id, jobId);
      const list = await api.importJobs(project.id);
      setImports(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : '取消导入任务失败');
    }
  }

  return (
    <div className="flex-1 overflow-y-auto px-8 py-10">
      <div className="mx-auto max-w-4xl space-y-10">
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

          {error && (
            <div className="rounded-xl px-4 py-2.5 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
              {error}
            </div>
          )}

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
            <p className="max-w-[68ch] text-[15px] leading-relaxed text-[var(--ink-secondary)]">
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

        {/* Run Groups with Create & Member Editing (PRD B4 & O2) */}
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-xs font-medium text-[var(--ink-muted)]">
              <Layers className="h-3.5 w-3.5" />
              <span>Run 组 ({groups.length})</span>
            </h2>
            <Button size="sm" variant="outline" onClick={() => setGroupDialogOpen(true)}>
              <FolderPlus className="h-3.5 w-3.5" />
              <span>新建 Run 组</span>
            </Button>
          </div>
          {groups.length === 0 ? (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-6 text-center text-xs text-[var(--ink-muted)]">
              暂无 Run 组。新建组可按消融/多种子聚合对比实验。
            </div>
          ) : (
            <div className="space-y-2.5">
              {groups.map(group => (
                <div
                  key={group.id}
                  className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.5"
                  style={{ boxShadow: 'var(--shadow-card)' }}
                >
                  <div className="flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-[14px] font-medium text-[var(--ink-primary)]">{group.name}</span>
                        {group.replicate_key && <Badge variant="neutral">replicate: {group.replicate_key}</Badge>}
                        {(group.goal || group.objective_goal) && (
                          <Badge variant="neutral">goal: {group.goal || group.objective_goal}</Badge>
                        )}
                      </div>
                      {group.objective_metric && (
                        <div className="mt-0.5 truncate font-mono-num text-xs text-[var(--ink-muted)]">
                          目标指标：{group.objective_metric}
                        </div>
                      )}
                    </div>
                    <Button size="sm" variant="outline" onClick={() => onOpenRunsWithGroup(group.id)}>
                      <span>打开对比 ({group.runs.length})</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                  {runs.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 border-t border-[var(--border-subtle)] pt-2">
                      {runs.slice(0, 12).map(r => {
                        const inGroup = group.runs.includes(r.id);
                        return (
                          <button
                            key={r.id}
                            type="button"
                            onClick={() => void handleToggleGroupMember(group, r.id)}
                            className={`rounded-md border px-2 py-0.5 font-mono-num text-[11px] transition-colors cursor-pointer ${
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
          )}
        </section>

        {/* Registry (Local Artifacts / Models / Datasets, PRD O3) */}
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-xs font-medium text-[var(--ink-muted)]">
              <Database className="h-3.5 w-3.5" />
              <span>Registry · 本地模型与数据集引用 ({artifacts.length})</span>
            </h2>
            <span className="text-[11px] text-[var(--ink-muted)]">只登记本地引用，不复制权重文件</span>
          </div>

          {artifactsError && (
            <div className="rounded-xl px-4 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
              {artifactsError}
            </div>
          )}

          {artifacts.length === 0 ? (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-6 text-center text-xs text-[var(--ink-muted)]">
              暂无已登记的模型或数据集 Artifact。训练脚本通过 Trackio/Vis-ML 登记引用后会自动出现在这里。
            </div>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]" style={{ boxShadow: 'var(--shadow-card)' }}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>名称</TableHead>
                    <TableHead>类型</TableHead>
                    <TableHead>版本</TableHead>
                    <TableHead>别名</TableHead>
                    <TableHead>大小</TableHead>
                    <TableHead>来源 / 迁移血缘</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {artifacts.map(art => (
                    <TableRow key={art.name}>
                      <TableCell>
                        <div className="font-mono-num text-xs font-medium text-[var(--ink-primary)]">{art.name}</div>
                        {art.description && <div className="text-[11px] text-[var(--ink-muted)]">{art.description}</div>}
                      </TableCell>
                      <TableCell><Badge variant="neutral">{art.type}</Badge></TableCell>
                      <TableCell className="font-mono-num text-xs">
                        {art.latest_version !== null ? `v${art.latest_version}` : '—'} ({art.num_versions})
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap gap-1">
                          {art.aliases.length > 0
                            ? art.aliases.map(al => <Badge key={al} variant="accent">{al}</Badge>)
                            : <span className="text-xs text-[var(--ink-muted)]">—</span>}
                        </div>
                      </TableCell>
                      <TableCell className="font-mono-num text-xs text-[var(--ink-secondary)]">{formatBytes(art.size_bytes)}</TableCell>
                      <TableCell className="text-xs">
                        {art.moved_producers && art.moved_producers.length > 0 ? (
                          <div className="flex flex-wrap gap-1">
                            {art.moved_producers.map((mp, idx) => (
                              <button
                                key={idx}
                                type="button"
                                onClick={() => onVisLink(mp.address)}
                                className="font-mono-num text-[11px] text-[var(--accent)] hover:underline cursor-pointer"
                              >
                                {mp.target_project}/{mp.target_run_id}
                              </button>
                            ))}
                          </div>
                        ) : (
                          <span className="text-[var(--ink-muted)]">本项目</span>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </section>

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

        {/* Import Jobs & Storage Diagnostics */}
        <section className="space-y-3 border-t border-[var(--border-subtle)] pt-6">
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-xs font-medium text-[var(--ink-muted)]">
              <Activity className="h-3.5 w-3.5" />
              <span>导入任务与存储诊断</span>
            </h2>
            <div className="flex items-center gap-1.5">
              <Button size="sm" variant="ghost" disabled={diagBusy} onClick={() => void handleRunDiagnostics(false)}>
                <RefreshCw className="h-3.5 w-3.5" />快速诊断
              </Button>
              <Button size="sm" variant="outline" disabled={diagBusy} onClick={() => void handleRunDiagnostics(true)}>
                完整性体检
              </Button>
            </div>
          </div>

          {imports.length > 0 && (
            <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs">
              {imports.map(job => (
                <div key={job.id} className="flex items-center justify-between gap-3 px-4 py-2.5">
                  <div className="min-w-0 font-mono-num">
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{job.id}</span>
                      <Badge variant={job.status === 'completed' ? 'ok' : job.status === 'failed' ? 'err' : 'warn'}>{job.status}</Badge>
                    </div>
                    <div className="text-[11px] text-[var(--ink-muted)]">
                      run {job.run_id ?? '—'} · rows {job.imported_rows ?? 0}
                      {job.error ? ` · ${job.error}` : ''}
                    </div>
                  </div>
                  {(job.status === 'pending' || job.status === 'running') && (
                    <Button size="sm" variant="outline" onClick={() => void handleCancelImport(job.id)}>取消</Button>
                  )}
                </div>
              ))}
            </div>
          )}

          {diagnostics && (
            <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 font-mono-num text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={diagnostics.healthy === false ? 'err' : 'ok'}>
                  {diagnostics.healthy === false ? '存在异常' : '存储正常'}
                </Badge>
                <span>service: {diagnostics.service ?? '—'}</span>
                <span>dir: {diagnostics.data_dir}</span>
                {diagnostics.inbox && <span>inbox: {diagnostics.inbox.files} files</span>}
              </div>
              {diagnostics.action && <div style={{ color: 'var(--status-warn)' }}>{diagnostics.action}</div>}
            </div>
          )}
        </section>
      </div>

      {/* Create Run Group Dialog */}
      <Dialog open={groupDialogOpen} onOpenChange={setGroupDialogOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>新建 Run 组</DialogTitle>
            <DialogDescription>将一组实验归为对比组，设置 replicate_key 后可在 Runs 中按种子聚合均值与标准差。</DialogDescription>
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
                    <label key={r.id} className="flex items-center gap-2 px-1.5 py-1 hover:bg-[var(--bg-hover)] rounded cursor-pointer">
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
    </div>
  );
}
