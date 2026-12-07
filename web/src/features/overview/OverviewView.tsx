import { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight, Box, Check, Copy, Database, FileCode2, FolderPlus, Layers, Lightbulb,
  MoreHorizontal, Pencil, Plus, Terminal, Trash2, X,
} from 'lucide-react';
import type {
  Api, ArtifactCatalogEntry, IdeaSnapshot, Metric, NoteProposal,
  Project, ProjectPatchRequest, Run, RunGroup,
} from '../../lib/api';
import type { ArtifactSubTab } from '../../lib/liveRoute';
import { formatArtifactBytes, splitArtifactsByCategory } from '../../lib/artifacts';
import { buildCodeMapTemplate, codeMapNotePath } from '../../lib/codeMap';
import { buildThoughtBlocks } from '../../lib/thoughtBlocks';
import { formatCompactNumber, formatRelativeTime, runColor } from '../../lib/colors';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu';
import { Input, Textarea } from '../../components/ui/input';
import { Select } from '../../components/ui/select';
import { RunStatusDot } from '../../components/notebook/StatusGlyph';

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
  onOpenIdeaNote: (notePath: string) => void;
  onInspectRun: (runId: string) => void;
  onOpenRunPage: (runId: string) => void;
  onVisLink: (href: string) => void;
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
  onOpenIdeaNote,
  onInspectRun,
  onOpenRunPage,
  onVisLink,
}: OverviewViewProps) {
  const { locale, t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(project.name ?? '');
  const [brief, setBrief] = useState(project.brief ?? '');
  const [repo, setRepo] = useState(project.repo ?? '');
  const [saving, setSaving] = useState(false);
  const [creatingCodeMap, setCreatingCodeMap] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Delete project guidance modal (safe CLI boundary)
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [copiedDeleteCmd, setCopiedDeleteCmd] = useState(false);

  // Registry (Artifacts: Models / Datasets)
  const [artifacts, setArtifacts] = useState<ArtifactCatalogEntry[]>([]);
  const [artifactsError, setArtifactsError] = useState<string | null>(null);

  // Group Create Dialog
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
        setArtifactsError(err instanceof Error ? err.message : 'Failed to load artifacts');
      });
    return () => ctrl.abort();
  }, [api, project.id, revision]);

  const stats = useMemo(() => {
    const running = runs.filter(r => r.status === 'running').length;
    const finished = runs.filter(r => r.status === 'finished' || r.status === 'completed').length;
    const failed = runs.filter(r => r.status === 'failed' || r.status === 'crashed' || r.status === 'interrupted').length;
    const totalRows = runs.reduce((acc, r) => acc + (r.row_count || 0), 0);
    return { running, finished, failed, totalRows };
  }, [runs]);

  const thoughtBlocks = useMemo(
    () => buildThoughtBlocks(ideaSnapshot?.cards ?? [], proposals),
    [ideaSnapshot, proposals],
  );

  const highlightedBlocks = useMemo(() => {
    return [...thoughtBlocks].slice(0, 5);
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
    setName(project.name ?? '');
    setBrief(project.brief ?? '');
    setRepo(project.repo ?? '');
    setError(null);
    setEditing(true);
  }

  async function handleSave(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await onSaveProject({
        name: name.trim() || null,
        brief: brief.trim() || null,
        repo: repo.trim() || null,
      });
      setEditing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save project');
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
      setGroupError(err instanceof Error ? err.message : 'Failed to create group');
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
      setError(err instanceof Error ? err.message : 'Failed to update group');
    }
  }

  const codeMapPath = codeMapNotePath(project.id);
  const hasCodeMap = useMemo(
    () => Boolean(ideaSnapshot?.files?.some(f => f.kind === 'file' && f.path === codeMapPath)),
    [ideaSnapshot, codeMapPath],
  );

  async function handleOpenOrCreateCodeMap() {
    if (hasCodeMap) {
      onOpenIdeaNote(codeMapPath);
      return;
    }
    setCreatingCodeMap(true);
    setError(null);
    try {
      await api.writeNote(codeMapPath, buildCodeMapTemplate(project, locale), null);
      onRefresh();
      onOpenIdeaNote(codeMapPath);
    } catch {
      // If the note already exists on disk (race / stale snapshot), open it directly.
      try {
        await api.readNote(codeMapPath);
        onRefresh();
        onOpenIdeaNote(codeMapPath);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to create code map');
      }
    } finally {
      setCreatingCodeMap(false);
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

        {/* Section 1: Project Header & Factual Metadata (no redundant Workspace button, no forced primary/target/baseline) */}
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
                  <p className="max-w-[68ch] text-sm leading-relaxed text-[var(--ink-secondary)]">
                    {project.brief || t('overview.noBrief')}
                  </p>
                  <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 pt-1 font-mono-num text-xs text-[var(--ink-muted)]">
                    <span className="inline-flex items-center gap-2">
                      <span>
                        {t('overview.metaRepo')}: <span className="text-[var(--ink-primary)]">{project.repo || '—'}</span>
                      </span>
                      <button
                        type="button"
                        disabled={creatingCodeMap}
                        onClick={() => void handleOpenOrCreateCodeMap()}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-2 py-0.5 font-sans text-[11px] font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-default)] hover:text-[var(--ink-primary)] disabled:opacity-50 cursor-pointer"
                      >
                        <FileCode2 className="h-3 w-3 text-[var(--accent)]" strokeWidth={1.65} />
                        <span>{hasCodeMap ? t('overview.codeMapOpen') : t('overview.codeMapCreate')}</span>
                      </button>
                    </span>
                    {project.last_opened_at && (
                      <span>
                        {t('overview.metaLastOpened')}: <span className="text-[var(--ink-primary)]">{formatRelativeTime(project.last_opened_at, locale)}</span>
                      </span>
                    )}
                    <span>
                      {t('overview.metaRuns')}: <span className="text-[var(--ink-primary)]">{runs.length}</span>
                    </span>
                    <span>
                      {t('overview.metaMetrics')}: <span className="text-[var(--ink-primary)]">{catalog.length}</span>
                    </span>
                    <span>
                      {t('overview.metaArtifacts')}: <span className="text-[var(--ink-primary)]">{artifacts.length}</span>
                    </span>
                  </div>
                </>
              )}
            </div>

            <div className="flex shrink-0 items-center">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="icon-sm" aria-label={t('common.more')}>
                    <MoreHorizontal className="h-4 w-4" strokeWidth={1.65} />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-36">
                  <DropdownMenuItem onSelect={startEdit}>
                    <Pencil className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
                    <span>{t('common.edit')}</span>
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
                    <span>{t('common.delete')}</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>

          {editing && (
            <form onSubmit={handleSave} className="mt-5 space-y-4 border-t border-[var(--border-subtle)] pt-4">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[var(--ink-secondary)]">
                  {locale === 'zh-CN' ? '项目标题' : 'Project title'}
                </label>
                <Input
                  value={name}
                  onChange={e => setName(e.target.value)}
                  placeholder={project.id}
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[var(--ink-secondary)]">{t('overview.editBriefLabel')}</label>
                <Textarea
                  value={brief}
                  onChange={e => setBrief(e.target.value)}
                  placeholder={t('overview.editBriefPlaceholder')}
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[var(--ink-secondary)]">{t('overview.editRepoLabel')}</label>
                <Input
                  value={repo}
                  onChange={e => setRepo(e.target.value)}
                  placeholder="~/code/project"
                  className="font-mono-num text-xs"
                />
              </div>
              <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>
                  <X className="h-3.5 w-3.5" />{t('common.cancel')}
                </Button>
                <Button type="submit" size="sm" disabled={saving}>
                  <Check className="h-3.5 w-3.5" />{saving ? t('common.saving') : t('common.save')}
                </Button>
              </div>
            </form>
          )}
        </section>

        {/* Section 2: Activity + Run Groups */}
        <section
          className="space-y-5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6"
          style={{ boxShadow: 'var(--shadow-card)' }}
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
              {t('overview.activity')}
            </h2>
            <Button size="sm" variant="outline" onClick={() => setGroupDialogOpen(true)}>
              <FolderPlus className="h-3.5 w-3.5" />
              <span>{t('overview.newGroup')}</span>
            </Button>
          </div>

          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <div className="rounded-xl bg-[var(--bg-subtle)]/65 p-3.5">
              <div className="text-xs text-[var(--ink-muted)]">{t('overview.statRuns')}</div>
              <div className="mt-1 font-mono-num text-xl font-semibold text-[var(--ink-primary)]">{runs.length}</div>
              <div className="mt-1 flex flex-wrap gap-1.5 font-mono-num text-xs text-[var(--ink-muted)]">
                {stats.running > 0 && <span style={{ color: 'var(--status-ok)' }}>{stats.running} active</span>}
                <span>{stats.finished} done</span>
                {stats.failed > 0 && <span style={{ color: 'var(--status-err)' }}>{stats.failed} err</span>}
              </div>
            </div>

            <div className="rounded-xl bg-[var(--bg-subtle)]/65 p-3.5">
              <div className="text-xs text-[var(--ink-muted)]">{t('overview.statRecords')}</div>
              <div className="mt-1 font-mono-num text-xl font-semibold text-[var(--ink-primary)]">
                {formatCompactNumber(stats.totalRows, 0)}
              </div>
              <div className="mt-1 font-mono-num text-xs text-[var(--ink-muted)]">
                {t('overview.statDiscoveredMetrics', { n: catalog.length })}
              </div>
            </div>

            <div className="rounded-xl bg-[var(--bg-subtle)]/65 p-3.5">
              <div className="text-xs text-[var(--ink-muted)]">{t('overview.statArtifacts')}</div>
              <div className="mt-1 font-mono-num text-xl font-semibold text-[var(--ink-primary)]">
                {artifacts.length}
              </div>
              <div className="mt-1 truncate font-mono-num text-xs text-[var(--ink-muted)]">
                {t('overview.statModelsDatasets', { m: models.length, d: datasets.length })}
              </div>
            </div>

            <div className="rounded-xl bg-[var(--bg-subtle)]/65 p-3.5">
              <div className="text-xs text-[var(--ink-muted)]">{t('overview.statGroupsIdeas')}</div>
              <div className="mt-1 font-mono-num text-xl font-semibold text-[var(--ink-primary)]">
                {groups.length} <span className="text-sm font-normal text-[var(--ink-muted)]">/ {thoughtBlocks.length}</span>
              </div>
              <div className="mt-1 font-mono-num text-xs text-[var(--ink-muted)]">
                {t('overview.statGroupsIdeasSub', { g: groups.length, i: thoughtBlocks.length })}
              </div>
            </div>
          </div>

          {groups.length > 0 && (
            <div className="space-y-2 border-t border-[var(--border-subtle)] pt-4">
              <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--ink-secondary)]">
                <Layers className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
                <span>{t('overview.runGroups')} ({groups.length})</span>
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
                          <span className="truncate text-sm font-medium text-[var(--ink-primary)]">{group.name}</span>
                          {group.replicate_key && <Badge variant="neutral">rep:{group.replicate_key}</Badge>}
                        </div>
                        {group.objective_metric && (
                          <div className="truncate font-mono-num text-xs text-[var(--ink-muted)]">
                            {group.objective_metric}
                          </div>
                        )}
                      </div>
                      <Button size="sm" variant="outline" onClick={() => onOpenWorkspaceMetrics(group.id)}>
                        <span>{t('overview.compareCount', { n: group.runs.length })}</span>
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
                              className={`rounded-md border px-1.5 py-0.5 font-mono-num text-xs transition-colors cursor-pointer ${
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

        {/* Section 3: Recent Runs */}
        <section
          className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6"
          style={{ boxShadow: 'var(--shadow-card)' }}
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
              {t('overview.recentRuns')} ({runs.length})
            </h2>
            <Button size="sm" variant="ghost" onClick={() => onOpenWorkspaceMetrics(null)}>
              <span>{t('overview.openAllRuns')}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </Button>
          </div>

          {recentRuns.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border-default)] px-5 py-8 text-center text-xs text-[var(--ink-muted)]">
              {t('overview.noRuns', { project: project.id })}
            </div>
          ) : (
            <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)]">
              {recentRuns.map((run, idx) => (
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
                    <span className="min-w-[100px] truncate text-sm font-medium text-[var(--ink-primary)]">
                      {run.name || run.id}
                    </span>
                    <RunStatusDot status={run.status} />
                    {run.groups.slice(0, 2).map(gid => (
                      <Badge key={gid} variant="neutral" className="hidden max-w-[160px] shrink-0 truncate sm:inline-flex">
                        {groupNameMap.get(gid) ?? gid}
                      </Badge>
                    ))}
                  </button>

                  <div className="flex shrink-0 items-center gap-3 font-mono-num text-xs">
                    <span className="text-[var(--ink-muted)]">step {run.last_step ?? 0}</span>
                    <button
                      type="button"
                      onClick={() => onOpenRunPage(run.id)}
                      className="rounded-md px-2 py-0.5 text-xs text-[var(--ink-secondary)] opacity-0 transition-opacity hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] group-hover:opacity-100 cursor-pointer"
                    >
                      {t('overview.openRunPage')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Section 4: Thinking Blocks */}
        <section
          className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6"
          style={{ boxShadow: 'var(--shadow-card)' }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
              <Lightbulb className="h-3.5 w-3.5" />
              <span>{t('overview.thinkingBlocks')} ({thoughtBlocks.length})</span>
            </h2>
            <Button size="sm" variant="ghost" onClick={onOpenIdea}>
              <span>{t('overview.openIdeaBoard')}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </Button>
          </div>

          {highlightedBlocks.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border-default)] px-5 py-7 text-center text-xs text-[var(--ink-muted)]">
              {t('overview.noBlocks')}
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
                  <div className="min-w-0 space-y-0.5">
                    <div className="truncate text-sm font-medium text-[var(--ink-primary)]">
                      {block.card.frontmatter.title || block.card.id}
                    </div>
                    {block.card.frontmatter.hypothesis && (
                      <p className="line-clamp-1 text-xs text-[var(--ink-secondary)]">
                        {block.card.frontmatter.hypothesis}
                      </p>
                    )}
                  </div>
                  {block.card.progress.run_count > 0 && (
                    <div className="shrink-0 font-mono-num text-xs text-[var(--ink-muted)]">
                      {block.card.progress.fraction !== null
                        ? `${Math.round(block.card.progress.fraction * 100)}%`
                        : `${block.card.progress.run_count} runs`}
                    </div>
                  )}
                </button>
              ))}
            </div>
          )}
        </section>

        {/* Section 5: Datasets & Models */}
        <section
          className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6"
          style={{ boxShadow: 'var(--shadow-card)' }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
              <Database className="h-3.5 w-3.5" />
              <span>{t('overview.datasetAndModel')} ({artifacts.length})</span>
            </h2>
            <div className="flex items-center gap-1">
              <Button size="sm" variant="ghost" onClick={() => onOpenWorkspaceArtifacts('model')}>
                <span>{t('overview.models')} ({models.length})</span>
              </Button>
              <Button size="sm" variant="ghost" onClick={() => onOpenWorkspaceArtifacts('dataset')}>
                <span>{t('overview.datasets')} ({datasets.length})</span>
              </Button>
              <Button size="sm" variant="ghost" onClick={() => onOpenWorkspaceArtifacts('lineage')}>
                <span>{t('overview.lineage')}</span>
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
              {t('overview.noArtifacts')}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 p-3.5">
                <div className="flex items-center justify-between text-xs font-medium text-[var(--ink-secondary)]">
                  <span className="flex items-center gap-1.5"><Box className="h-3.5 w-3.5 text-[var(--accent)]" />{t('overview.models')} ({models.length})</span>
                  <button type="button" onClick={() => onOpenWorkspaceArtifacts('model')} className="text-xs text-[var(--accent)] hover:underline cursor-pointer">
                    {t('overview.viewAll')}
                  </button>
                </div>
                {models.length === 0 ? (
                  <p className="py-2 text-xs text-[var(--ink-muted)]">{t('overview.noModels')}</p>
                ) : (
                  <div className="space-y-1.5">
                    {models.slice(0, 4).map(art => (
                      <div key={art.name} className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)] px-2.5 py-2 text-xs">
                        <div className="min-w-0">
                          <div className="truncate font-mono-num font-medium text-[var(--ink-primary)]">{art.name}</div>
                          <div className="flex flex-wrap items-center gap-1 pt-0.5">
                            <span className="font-mono-num text-xs text-[var(--ink-muted)]">
                              {art.latest_version !== null ? `v${art.latest_version}` : '—'} · {formatArtifactBytes(art.size_bytes)}
                            </span>
                            {art.aliases.slice(0, 2).map(al => <Badge key={al} variant="accent">{al}</Badge>)}
                          </div>
                        </div>
                        {art.moved_producers && art.moved_producers.length > 0 && (
                          <button
                            type="button"
                            onClick={() => onVisLink(art.moved_producers![0].address)}
                            className="shrink-0 font-mono-num text-xs text-[var(--accent)] hover:underline cursor-pointer"
                          >
                            {t('overview.source')}
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 p-3.5">
                <div className="flex items-center justify-between text-xs font-medium text-[var(--ink-secondary)]">
                  <span className="flex items-center gap-1.5"><Database className="h-3.5 w-3.5 text-[var(--status-ok)]" />{t('overview.datasetsOther')} ({datasets.length + others.length})</span>
                  <button type="button" onClick={() => onOpenWorkspaceArtifacts('dataset')} className="text-xs text-[var(--accent)] hover:underline cursor-pointer">
                    {t('overview.viewAll')}
                  </button>
                </div>
                {datasets.length + others.length === 0 ? (
                  <p className="py-2 text-xs text-[var(--ink-muted)]">{t('overview.noDatasets')}</p>
                ) : (
                  <div className="space-y-1.5">
                    {[...datasets, ...others].slice(0, 4).map(art => (
                      <div key={art.name} className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)] px-2.5 py-2 text-xs">
                        <div className="min-w-0">
                          <div className="truncate font-mono-num font-medium text-[var(--ink-primary)]">{art.name}</div>
                          <div className="flex flex-wrap items-center gap-1 pt-0.5">
                            <Badge variant="neutral">{art.type}</Badge>
                            <span className="font-mono-num text-xs text-[var(--ink-muted)]">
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
            <DialogTitle>{t('overview.createGroupTitle')}</DialogTitle>
            <DialogDescription>{t('overview.createGroupDesc')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateGroup} className="space-y-4 p-6">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[var(--ink-secondary)]">{t('overview.groupName')}</label>
              <Input value={groupName} onChange={e => setGroupName(e.target.value)} placeholder={t('overview.groupNamePlaceholder')} required />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[var(--ink-secondary)]">{t('overview.groupObjective')}</label>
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
                <label className="text-xs font-medium text-[var(--ink-secondary)]">{t('overview.groupGoal')}</label>
                <Select
                  value={groupGoal}
                  onValueChange={v => setGroupGoal(v as 'max' | 'min' | '')}
                  options={[
                    { value: 'max', label: t('overview.goalMax') },
                    { value: 'min', label: t('overview.goalMin') },
                    { value: '', label: t('overview.goalNone') },
                  ]}
                  className="w-full"
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-[var(--ink-secondary)]">{t('overview.replicateKey')}</label>
              <Input value={groupReplicateKey} onChange={e => setGroupReplicateKey(e.target.value)} placeholder={t('overview.replicatePlaceholder')} className="font-mono-num text-xs" />
            </div>
            {runs.length > 0 && (
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[var(--ink-secondary)]">{t('overview.groupInitialRuns', { n: groupSelectedRuns.size })}</label>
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
              <Button type="button" variant="ghost" onClick={() => setGroupDialogOpen(false)}>{t('common.cancel')}</Button>
              <Button type="submit" disabled={groupSaving || !groupName.trim()}>
                <Plus className="h-3.5 w-3.5" />{groupSaving ? t('common.creating') : t('overview.createGroupSubmit')}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Safe Delete Project Guidance Dialog */}
      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-[var(--status-err)]">
              <Trash2 className="h-4 w-4" />
              <span>{t('overview.deleteProjectTitle', { name: project.name || project.id })}</span>
            </DialogTitle>
            <DialogDescription>{t('overview.deleteProjectDesc')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 p-6 text-xs">
            <p className="leading-relaxed text-[var(--ink-secondary)]">{t('overview.deleteProjectBody')}</p>
            <div className="relative rounded-xl border border-[var(--border-subtle)] bg-[var(--code-bg)] p-3 font-mono-num text-xs">
              <div className="flex items-center gap-1.5 pb-1.5 text-[var(--ink-muted)]">
                <Terminal className="h-3 w-3" />
                <span>CLI</span>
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
                <span>{copiedDeleteCmd ? t('common.copied') : t('overview.copyDeleteCmd')}</span>
              </Button>
            </div>
            <div className="flex justify-end">
              <Button variant="ghost" onClick={() => setDeleteDialogOpen(false)}>{t('common.close')}</Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
