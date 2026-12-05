import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight, Box, Code2, Database, ExternalLink, FileCode2, GitBranch,
  GitCommit, GitCompare, Search, Terminal, X,
} from 'lucide-react';
import type {
  Api, ArtifactCatalogEntry, Project, Run, RunArtifactsResult, RunCompareResult, RunDetail,
} from '../../lib/api';
import type { ArtifactSubTab } from '../../lib/liveRoute';
import {
  buildArtifactLineage, formatArtifactBytes, groupRunsByCodeCommit, splitArtifactsByCategory,
} from '../../lib/artifacts';
import { runColor, shortRunLabel } from '../../lib/colors';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table';
import { DiffView } from '../../components/notebook/DiffView';
import { RunStatusDot } from '../../components/notebook/StatusGlyph';

interface ArtifactsViewProps {
  api: Api;
  project: Project;
  runs: Run[];
  revision: number;
  activeTab: ArtifactSubTab;
  onChangeTab: (tab: ArtifactSubTab) => void;
  onInspectRun: (runId: string) => void;
  onVisLink: (href: string) => void;
}

const MAX_LINEAGE_RUNS = 24;

export function ArtifactsView({
  api,
  project,
  runs,
  revision,
  activeTab,
  onChangeTab,
  onInspectRun,
  onVisLink,
}: ArtifactsViewProps) {
  const { locale } = useI18n();
  const zh = locale === 'zh-CN';
  const zhRef = useRef(zh);
  zhRef.current = zh;

  const [artifacts, setArtifacts] = useState<ArtifactCatalogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [includeOthers, setIncludeOthers] = useState(true);
  const [selectedArtifactName, setSelectedArtifactName] = useState<string | null>(null);

  // Lineage state: per-run input/output artifacts
  const [runArtifactsMap, setRunArtifactsMap] = useState<Record<string, RunArtifactsResult>>({});
  const [lineageLoading, setLineageLoading] = useState(false);

  // Code tab state: selected run detail (origins + dirty diff) & 2-run code compare
  const [selectedCodeRunId, setSelectedCodeRunId] = useState<string | null>(() => runs[0]?.id ?? null);
  const [codeRunDetail, setCodeRunDetail] = useState<RunDetail | null>(null);
  const [codeRunLoading, setCodeRunLoading] = useState(false);
  const [compareLeftId, setCompareLeftId] = useState<string>('');
  const [compareRightId, setCompareRightId] = useState<string>('');
  const [codeCompare, setCodeCompare] = useState<RunCompareResult | null>(null);
  const [codeCompareLoading, setCodeCompareLoading] = useState(false);
  const [codeCompareError, setCodeCompareError] = useState<string | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    api
      .artifacts(project.id, ctrl.signal)
      .then(list => {
        setArtifacts(list);
      })
      .catch(err => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : (zhRef.current ? '加载产物列表失败' : 'Failed to load artifacts'));
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [api, project.id, revision]);

  // Lazily fetch run input/output links when Lineage tab or artifact detail needs it
  useEffect(() => {
    if (activeTab !== 'lineage' || runs.length === 0) return;
    const ctrl = new AbortController();
    setLineageLoading(true);
    const slice = runs.slice(0, MAX_LINEAGE_RUNS);
    Promise.all(
      slice.map(r =>
        api
          .runArtifacts(project.id, r.id, ctrl.signal)
          .then(res => [r.id, res] as const)
          .catch(() => [r.id, { input: [], output: [] } as RunArtifactsResult] as const),
      ),
    )
      .then(entries => {
        if (ctrl.signal.aborted) return;
        const map: Record<string, RunArtifactsResult> = {};
        for (const [id, res] of entries) map[id] = res;
        setRunArtifactsMap(map);
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLineageLoading(false);
      });
    return () => ctrl.abort();
  }, [api, project.id, activeTab, runs, revision]);

  // Keep a valid selectedCodeRunId when runs update
  useEffect(() => {
    if (runs.length === 0) {
      setSelectedCodeRunId(null);
      return;
    }
    if (!selectedCodeRunId || !runs.some(r => r.id === selectedCodeRunId)) {
      setSelectedCodeRunId(runs[0].id);
    }
    if (!compareLeftId && runs[0]) setCompareLeftId(runs[0].id);
    if (!compareRightId && runs[1]) setCompareRightId(runs[1].id);
  }, [runs, selectedCodeRunId, compareLeftId, compareRightId]);

  // Fetch selected run detail for Code tab (origins, provenance, git diff)
  useEffect(() => {
    if (activeTab !== 'code' || !selectedCodeRunId) {
      setCodeRunDetail(null);
      return;
    }
    const ctrl = new AbortController();
    setCodeRunLoading(true);
    api
      .run(project.id, selectedCodeRunId, ctrl.signal)
      .then(detail => setCodeRunDetail(detail))
      .catch(() => {
        if (!ctrl.signal.aborted) setCodeRunDetail(null);
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setCodeRunLoading(false);
      });
    return () => ctrl.abort();
  }, [api, project.id, activeTab, selectedCodeRunId, revision]);

  const { models, datasets, others } = useMemo(
    () => splitArtifactsByCategory(artifacts),
    [artifacts],
  );

  const visibleCatalog = useMemo(() => {
    const base =
      activeTab === 'model'
        ? models
        : activeTab === 'dataset'
        ? (includeOthers ? [...datasets, ...others] : datasets)
        : artifacts;
    const q = search.trim().toLowerCase();
    if (!q) return base;
    return base.filter(a =>
      a.name.toLowerCase().includes(q)
      || a.type.toLowerCase().includes(q)
      || (a.description ?? '').toLowerCase().includes(q)
      || a.aliases.some(al => al.toLowerCase().includes(q)),
    );
  }, [activeTab, models, datasets, others, artifacts, includeOthers, search]);

  const selectedArtifact = useMemo(
    () => (selectedArtifactName ? artifacts.find(a => a.name === selectedArtifactName) ?? null : null),
    [artifacts, selectedArtifactName],
  );

  const lineage = useMemo(
    () => buildArtifactLineage(runs, runArtifactsMap),
    [runs, runArtifactsMap],
  );

  const commitGroups = useMemo(() => groupRunsByCodeCommit(runs), [runs]);

  async function handleRunCodeCompare() {
    if (!compareLeftId || !compareRightId || compareLeftId === compareRightId) return;
    setCodeCompareLoading(true);
    setCodeCompareError(null);
    try {
      const res = await api.compareRuns(project.id, {
        left_run_id: compareLeftId,
        right_run_id: compareRightId,
        metric_keys: [],
        include_code: true,
        max_diff_bytes: 200000,
      });
      setCodeCompare(res);
    } catch (err) {
      setCodeCompareError(err instanceof Error ? err.message : (zhRef.current ? '代码对比失败' : 'Failed to compare code'));
    } finally {
      setCodeCompareLoading(false);
    }
  }

  const subTabs: { id: ArtifactSubTab; label: string; icon: typeof Box; count?: number }[] = [
    { id: 'model', label: zh ? '模型' : 'Model', icon: Box, count: models.length },
    { id: 'dataset', label: zh ? '数据集' : 'Dataset', icon: Database, count: datasets.length + (includeOthers ? others.length : 0) },
    { id: 'lineage', label: zh ? '血缘' : 'Lineage', icon: GitBranch, count: lineage.edges.length > 0 ? lineage.edges.length : undefined },
    { id: 'code', label: zh ? '代码' : 'Code', icon: Code2, count: commitGroups.length },
  ];

  const provRecord = (codeRunDetail?.provenance ?? {}) as Record<string, unknown>;
  const dirtyDiff = typeof provRecord.git_diff === 'string'
    ? provRecord.git_diff
    : typeof provRecord.diff === 'string'
    ? provRecord.diff
    : null;
  const runCommand = typeof provRecord.command === 'string'
    ? provRecord.command
    : typeof provRecord.cmd === 'string'
    ? provRecord.cmd
    : null;
  const runCommit = typeof provRecord.git_commit === 'string'
    ? provRecord.git_commit
    : typeof provRecord.commit === 'string'
    ? provRecord.commit
    : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Sketch 7 Top Horizontal Sub-Tab Bar: model | dataset | lineage | code -> */}
      <div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4">
        <div className="flex items-center gap-1.5 overflow-x-auto">
          {subTabs.map(tab => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => onChangeTab(tab.id)}
                className={cn(
                  'inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-3 py-1 text-xs font-medium transition-colors cursor-pointer',
                  active
                    ? 'border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--ink-primary)]'
                    : 'border-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                )}
              >
                <Icon className="h-3.5 w-3.5" strokeWidth={1.65} />
                <span>{tab.label}</span>
                {tab.count !== undefined && (
                  <span className="font-mono-num text-[11px] text-[var(--ink-muted)]">{tab.count}</span>
                )}
              </button>
            );
          })}
        </div>

        {(activeTab === 'model' || activeTab === 'dataset') && (
          <div className="flex items-center gap-2">
            {activeTab === 'dataset' && others.length > 0 && (
              <label className="flex items-center gap-1.5 text-[11px] text-[var(--ink-secondary)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeOthers}
                  onChange={e => setIncludeOthers(e.target.checked)}
                />
                <span>{zh ? `含其他类型 (${others.length})` : `Include other types (${others.length})`}</span>
              </label>
            )}
            <div className="flex w-52 items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2.5 py-1">
              <Search className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
              <input
                type="text"
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder={zh ? '筛选名称 / 别名…' : 'Filter by name or alias…'}
                className="w-full bg-transparent text-xs focus:outline-none"
              />
              {search && (
                <button type="button" onClick={() => setSearch('')} className="text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer">
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Main Content Area */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {error && (
          <div className="m-4 rounded-xl px-4 py-2.5 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
            {error}
          </div>
        )}

        {/* Model / Dataset Tab */}
        {(activeTab === 'model' || activeTab === 'dataset') && (
          <div className="flex min-h-0 flex-1 overflow-hidden">
            <div className="flex-1 overflow-y-auto p-5">
              {loading && artifacts.length === 0 ? (
                <div className="space-y-2">
                  {[1, 2, 3].map(i => <div key={i} className="h-14 animate-pulse rounded-xl bg-[var(--bg-subtle)]" />)}
                </div>
              ) : visibleCatalog.length === 0 ? (
                <div className="mx-auto mt-10 max-w-lg rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-8 py-12 text-center space-y-2.5" style={{ boxShadow: 'var(--shadow-card)' }}>
                  {activeTab === 'model' ? (
                    <Box className="mx-auto h-7 w-7 text-[var(--ink-muted)]" strokeWidth={1.5} />
                  ) : (
                    <Database className="mx-auto h-7 w-7 text-[var(--ink-muted)]" strokeWidth={1.5} />
                  )}
                  <div className="text-sm font-medium text-[var(--ink-primary)]">
                    {zh
                      ? (activeTab === 'model' ? '暂无模型引用记录' : '暂无数据集引用记录')
                      : (activeTab === 'model' ? 'No model references yet' : 'No dataset references yet')}
                  </div>
                  <p className="text-xs leading-relaxed text-[var(--ink-muted)]">
                    {zh
                      ? 'Vis-ML 仅登记本地模型权重与数据集的引用、版本与别名，不复制原始大文件。在训练脚本中登记产物后即可自动显示。'
                      : 'Vis-ML records references, versions, and aliases for local model weights and datasets without copying large raw files. Register artifacts in your training script to see them here.'}
                  </p>
                </div>
              ) : (
                <div className="overflow-x-auto rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]" style={{ boxShadow: 'var(--shadow-card)' }}>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{zh ? '名称' : 'Name'}</TableHead>
                        <TableHead>{zh ? '类型' : 'Type'}</TableHead>
                        <TableHead>{zh ? '版本' : 'Versions'}</TableHead>
                        <TableHead>{zh ? '别名' : 'Aliases'}</TableHead>
                        <TableHead>{zh ? '大小' : 'Size'}</TableHead>
                        <TableHead>{zh ? '来源 / 血缘' : 'Source / Lineage'}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {visibleCatalog.map(art => {
                        const selected = selectedArtifactName === art.name;
                        return (
                          <TableRow
                            key={art.name}
                            onClick={() => setSelectedArtifactName(prev => (prev === art.name ? null : art.name))}
                            className={cn('cursor-pointer', selected && 'bg-[var(--bg-subtle)]/75')}
                          >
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
                            <TableCell className="font-mono-num text-xs text-[var(--ink-secondary)]">
                              {formatArtifactBytes(art.size_bytes)}
                            </TableCell>
                            <TableCell className="text-xs">
                              {art.moved_producers && art.moved_producers.length > 0 ? (
                                <div className="flex flex-wrap gap-1">
                                  {art.moved_producers.map((mp, idx) => (
                                    <button
                                      key={idx}
                                      type="button"
                                      onClick={e => { e.stopPropagation(); onVisLink(mp.address); }}
                                      className="font-mono-num text-[11px] text-[var(--accent)] hover:underline cursor-pointer"
                                    >
                                      {mp.target_project}/{mp.target_run_id}
                                    </button>
                                  ))}
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={e => { e.stopPropagation(); onChangeTab('lineage'); }}
                                  className="text-[11px] text-[var(--ink-muted)] hover:text-[var(--accent)] hover:underline cursor-pointer"
                                >
                                  {zh ? '查看血缘 →' : 'View lineage →'}
                                </button>
                              )}
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>

            {/* Right Detail Drawer for Selected Artifact */}
            {selectedArtifact && (
              <aside className="w-80 shrink-0 overflow-y-auto border-l border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 text-xs space-y-4">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate font-mono-num text-sm font-semibold text-[var(--ink-primary)]">
                      {selectedArtifact.name}
                    </div>
                    <div className="mt-1 flex items-center gap-1.5">
                      <Badge variant="neutral">{selectedArtifact.type}</Badge>
                      <span className="font-mono-num text-[11px] text-[var(--ink-muted)]">
                        {zh ? `${selectedArtifact.num_versions} 个版本` : `${selectedArtifact.num_versions} versions`}
                      </span>
                    </div>
                  </div>
                  <Button size="icon-sm" variant="ghost" onClick={() => setSelectedArtifactName(null)}>
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>

                {selectedArtifact.description && (
                  <p className="leading-relaxed text-[var(--ink-secondary)]">{selectedArtifact.description}</p>
                )}

                <dl className="space-y-2 border-t border-[var(--border-subtle)] pt-3 font-mono-num">
                  <div className="flex justify-between">
                    <dt className="text-[var(--ink-muted)]">{zh ? '最新版本' : 'latest version'}</dt>
                    <dd>{selectedArtifact.latest_version !== null ? `v${selectedArtifact.latest_version}` : '—'}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-[var(--ink-muted)]">{zh ? '大小' : 'size'}</dt>
                    <dd>{formatArtifactBytes(selectedArtifact.size_bytes)}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-[var(--ink-muted)]">{zh ? '创建时间' : 'created'}</dt>
                    <dd className="truncate max-w-[160px]">{selectedArtifact.created_at ?? '—'}</dd>
                  </div>
                </dl>

                <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
                  <div className="text-[11px] font-medium text-[var(--ink-muted)]">{zh ? '别名' : 'Aliases'}</div>
                  <div className="flex flex-wrap gap-1">
                    {selectedArtifact.aliases.length > 0
                      ? selectedArtifact.aliases.map(al => <Badge key={al} variant="accent">{al}</Badge>)
                      : <span className="text-[var(--ink-muted)]">{zh ? '无别名' : 'No aliases'}</span>}
                  </div>
                </div>

                {selectedArtifact.moved_producers && selectedArtifact.moved_producers.length > 0 && (
                  <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
                    <div className="text-[11px] font-medium text-[var(--ink-muted)]">
                      {zh ? '已迁移来源' : 'Moved Producers'}
                    </div>
                    {selectedArtifact.moved_producers.map((mp, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => onVisLink(mp.address)}
                        className="flex w-full items-center justify-between rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 font-mono-num text-[11px] text-[var(--accent)] hover:bg-[var(--bg-hover)] cursor-pointer"
                      >
                        <span className="truncate">v{mp.version} · {mp.target_project}/{mp.target_run_id}</span>
                        <ExternalLink className="h-3 w-3 shrink-0" />
                      </button>
                    ))}
                  </div>
                )}
              </aside>
            )}
          </div>
        )}

        {/* Lineage Tab (Input Artifacts -> Runs -> Output Artifacts) */}
        {activeTab === 'lineage' && (
          <div className="flex-1 overflow-y-auto p-6">
            <div className="mx-auto max-w-5xl space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-[var(--ink-primary)]">
                    {zh ? '产物血缘' : 'Artifact Lineage'}
                  </h2>
                  <p className="text-xs text-[var(--ink-muted)]">
                    {zh
                      ? `展示数据集与上游输入 → 实验 → 产出模型与检查点的完整引用链路${runs.length > MAX_LINEAGE_RUNS ? `（当前展示最近 ${MAX_LINEAGE_RUNS} 个实验）` : ''}。`
                      : `Trace how input datasets and upstream artifacts flow through runs into output models and checkpoints${runs.length > MAX_LINEAGE_RUNS ? ` (showing latest ${MAX_LINEAGE_RUNS} runs)` : ''}.`}
                  </p>
                </div>
                <span className="font-mono-num text-xs text-[var(--ink-muted)]">
                  {zh
                    ? `${lineage.inputs.length} 项输入 · ${lineage.runs.length} 个实验 · ${lineage.outputs.length} 项产出`
                    : `${lineage.inputs.length} inputs · ${lineage.runs.length} runs · ${lineage.outputs.length} outputs`}
                </span>
              </div>

              {lineageLoading ? (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  {[1, 2, 3].map(i => <div key={i} className="h-44 animate-pulse rounded-2xl bg-[var(--bg-subtle)]" />)}
                </div>
              ) : lineage.edges.length === 0 ? (
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-8 py-12 text-center space-y-2.5" style={{ boxShadow: 'var(--shadow-card)' }}>
                  <GitBranch className="mx-auto h-7 w-7 text-[var(--ink-muted)]" strokeWidth={1.5} />
                  <div className="text-sm font-medium text-[var(--ink-primary)]">
                    {zh ? '暂无实验与产物血缘关系' : 'No run-to-artifact lineage yet'}
                  </div>
                  <p className="mx-auto max-w-md text-xs leading-relaxed text-[var(--ink-muted)]">
                    {zh ? (
                      <>当实验通过 <code className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-num">run.use_artifact(...)</code> 或 <code className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-num">run.log_artifact(...)</code> 登记输入与产出时，此处自动绘制三段血缘图与明细表。</>
                    ) : (
                      <>When runs register inputs or outputs via <code className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-num">run.use_artifact(...)</code> or <code className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-num">run.log_artifact(...)</code>, the three-stage lineage graph and edge table appear here automatically.</>
                    )}
                  </p>
                </div>
              ) : (
                <>
                  {/* 3-Column Visual Flow: Inputs -> Runs -> Outputs */}
                  <div className="grid grid-cols-1 items-start gap-4 md:grid-cols-[1fr_24px_1fr_24px_1fr]">
                    <div className="space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4" style={{ boxShadow: 'var(--shadow-card)' }}>
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
                        {zh ? `输入产物 (${lineage.inputs.length})` : `Input Artifacts (${lineage.inputs.length})`}
                      </div>
                      {lineage.inputs.length === 0 ? (
                        <div className="py-4 text-xs text-[var(--ink-muted)]">
                          {zh ? '无输入产物' : 'No input artifacts'}
                        </div>
                      ) : (
                        lineage.inputs.map(node => (
                          <div key={`in-${node.type}-${node.name}`} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-xs">
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate font-mono-num font-medium">{node.name}</span>
                              <Badge variant="neutral">{node.type}</Badge>
                            </div>
                            <div className="mt-1 font-mono-num text-[11px] text-[var(--ink-muted)]">
                              {zh
                                ? `v${node.versions.join(', v')} · 被 ${node.runs.length} 个实验使用`
                                : `v${node.versions.join(', v')} · used by ${node.runs.length} run${node.runs.length === 1 ? '' : 's'}`}
                            </div>
                          </div>
                        ))
                      )}
                    </div>

                    <div className="hidden h-full items-center justify-center pt-12 text-[var(--ink-muted)] md:flex">
                      <ArrowRight className="h-4 w-4" />
                    </div>

                    <div className="space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4" style={{ boxShadow: 'var(--shadow-card)' }}>
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
                        {zh ? `实验 (${lineage.runs.length})` : `Runs (${lineage.runs.length})`}
                      </div>
                      {lineage.runs.map((r, idx) => (
                        <button
                          key={r.id}
                          type="button"
                          onClick={() => onInspectRun(r.id)}
                          className="flex w-full items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-left text-xs transition-colors hover:border-[var(--accent)] cursor-pointer"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: runColor(r.id, idx) }} />
                            <span className="truncate font-mono-num font-medium">{shortRunLabel(r.name, r.id)}</span>
                          </div>
                          <span className="shrink-0 font-mono-num text-[10.5px] text-[var(--ink-muted)]">
                            {zh ? `${r.inputCount} 输入 / ${r.outputCount} 产出` : `${r.inputCount} in / ${r.outputCount} out`}
                          </span>
                        </button>
                      ))}
                    </div>

                    <div className="hidden h-full items-center justify-center pt-12 text-[var(--ink-muted)] md:flex">
                      <ArrowRight className="h-4 w-4" />
                    </div>

                    <div className="space-y-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4" style={{ boxShadow: 'var(--shadow-card)' }}>
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
                        {zh ? `产出产物 (${lineage.outputs.length})` : `Output Artifacts (${lineage.outputs.length})`}
                      </div>
                      {lineage.outputs.length === 0 ? (
                        <div className="py-4 text-xs text-[var(--ink-muted)]">
                          {zh ? '无产出产物' : 'No output artifacts'}
                        </div>
                      ) : (
                        lineage.outputs.map(node => (
                          <div key={`out-${node.type}-${node.name}`} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-xs">
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate font-mono-num font-medium">{node.name}</span>
                              <Badge variant="accent">{node.type}</Badge>
                            </div>
                            <div className="mt-1 font-mono-num text-[11px] text-[var(--ink-muted)]">
                              v{node.versions.join(', v')} · {formatArtifactBytes(node.sizeBytes)}
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>

                  {/* Detailed Edges Table */}
                  <div className="overflow-x-auto rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]" style={{ boxShadow: 'var(--shadow-card)' }}>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>{zh ? '方向' : 'Direction'}</TableHead>
                          <TableHead>{zh ? '产物' : 'Artifact'}</TableHead>
                          <TableHead>{zh ? '版本' : 'Version'}</TableHead>
                          <TableHead>{zh ? '实验' : 'Run'}</TableHead>
                          <TableHead>{zh ? '大小' : 'Size'}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {lineage.edges.map((edge, idx) => (
                          <TableRow key={`${edge.direction}-${edge.runId}-${edge.artifactName}-${edge.version}-${idx}`}>
                            <TableCell>
                              <Badge variant={edge.direction === 'output' ? 'ok' : 'accent'}>
                                {zh ? (edge.direction === 'output' ? '产出' : '输入') : edge.direction}
                              </Badge>
                            </TableCell>
                            <TableCell className="font-mono-num text-xs">
                              {edge.artifactName} <span className="text-[var(--ink-muted)]">({edge.artifactType})</span>
                            </TableCell>
                            <TableCell className="font-mono-num text-xs">v{edge.version}</TableCell>
                            <TableCell>
                              <button
                                type="button"
                                onClick={() => onInspectRun(edge.runId)}
                                className="font-mono-num text-xs text-[var(--accent)] hover:underline cursor-pointer"
                              >
                                {shortRunLabel(edge.runName, edge.runId)}
                              </button>
                            </TableCell>
                            <TableCell className="font-mono-num text-xs text-[var(--ink-muted)]">
                              {formatArtifactBytes(edge.sizeBytes)}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {/* Code Tab (Commits, Commands, Dirty Diffs, Metric Origins, 2-Run Code Compare) */}
        {activeTab === 'code' && (
          <div className="flex min-h-0 flex-1 overflow-hidden">
            {/* Left: Commits & Runs Index */}
            <aside className="flex w-[300px] shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-surface)]">
              <div className="border-b border-[var(--border-subtle)] px-4 py-3 text-xs">
                <div className="font-medium text-[var(--ink-primary)]">
                  {zh ? '代码版本与实验来源' : 'Code Versions & Run Provenance'}
                </div>
                <div className="mt-0.5 truncate font-mono-num text-[11px] text-[var(--ink-muted)]">
                  {zh ? `仓库：${project.repo || '未登记'}` : `repo: ${project.repo || 'Not set'}`}
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-3 space-y-3">
                {commitGroups.length === 0 ? (
                  <div className="py-8 text-center text-xs text-[var(--ink-muted)]">
                    {zh ? '暂无实验代码来源记录' : 'No run code provenance recorded'}
                  </div>
                ) : (
                  commitGroups.map(group => (
                    <div key={group.commit} className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2 px-1 text-[11px]">
                        <span className="flex items-center gap-1 font-mono-num font-medium text-[var(--ink-secondary)]">
                          <GitCommit className="h-3.5 w-3.5 text-[var(--accent)]" />
                          <span>{group.shortCommit}</span>
                        </span>
                        <div className="flex items-center gap-1">
                          {group.dirtyCount > 0 && (
                            <Badge variant="warn">
                              {zh ? `未提交 ×${group.dirtyCount}` : `dirty ×${group.dirtyCount}`}
                            </Badge>
                          )}
                          <span className="font-mono-num text-[var(--ink-muted)]">
                            {zh ? `${group.runs.length} 个实验` : `${group.runs.length} run${group.runs.length === 1 ? '' : 's'}`}
                          </span>
                        </div>
                      </div>
                      <div className="space-y-0.5">
                        {group.runs.map((run, idx) => {
                          const active = selectedCodeRunId === run.id;
                          return (
                            <button
                              key={run.id}
                              type="button"
                              onClick={() => setSelectedCodeRunId(run.id)}
                              className={cn(
                                'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer',
                                active
                                  ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]'
                                  : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]',
                              )}
                            >
                              <span className="flex min-w-0 items-center gap-2">
                                <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: runColor(run.id, idx) }} />
                                <span className="truncate font-mono-num">{shortRunLabel(run.name, run.id)}</span>
                              </span>
                              <RunStatusDot status={run.status} />
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </aside>

            {/* Right: Selected Run Code Snapshot + 2-Run Code Diff */}
            <div className="flex-1 overflow-y-auto p-6 space-y-6">
              {codeRunLoading && !codeRunDetail ? (
                <div className="h-40 animate-pulse rounded-2xl bg-[var(--bg-subtle)]" />
              ) : codeRunDetail ? (
                <section className="space-y-4 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5" style={{ boxShadow: 'var(--shadow-card)' }}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-2">
                        <FileCode2 className="h-4 w-4 text-[var(--accent)]" />
                        <span className="font-mono-num text-sm font-semibold text-[var(--ink-primary)]">
                          {codeRunDetail.name || codeRunDetail.id}
                        </span>
                        {runCommit && <Badge variant="neutral">{runCommit.slice(0, 12)}</Badge>}
                        {provRecord.git_dirty === true && (
                          <Badge variant="warn">{zh ? '存在未提交改动' : 'dirty working tree'}</Badge>
                        )}
                      </div>
                      <div className="text-xs text-[var(--ink-muted)]">
                        {zh ? (
                          <>启动命令、未提交差异与 <code className="font-mono-num">log()</code> 指标源码调用位置</>
                        ) : (
                          <>Startup command, uncommitted diff, and <code className="font-mono-num">log()</code> metric source call sites</>
                        )}
                      </div>
                    </div>
                    <Button size="sm" variant="outline" onClick={() => onInspectRun(codeRunDetail.id)}>
                      {zh ? '打开实验完整详情' : 'Open full run details'}
                    </Button>
                  </div>

                  {runCommand && (
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--code-bg)] p-3 font-mono-num text-xs">
                      <div className="mb-1 flex items-center gap-1.5 text-[10.5px] text-[var(--ink-muted)]">
                        <Terminal className="h-3 w-3" />
                        <span>{zh ? '启动命令' : 'Startup Command'}</span>
                      </div>
                      <pre className="overflow-x-auto whitespace-pre-wrap">{runCommand}</pre>
                    </div>
                  )}

                  {dirtyDiff ? (
                    <div className="space-y-1.5">
                      <div className="text-xs font-medium text-[var(--ink-secondary)]">
                        {zh ? '未提交代码差异' : 'Uncommitted Git Diff'}
                      </div>
                      <DiffView diff={dirtyDiff} />
                    </div>
                  ) : (
                    <div className="rounded-xl bg-[var(--bg-subtle)]/55 px-4 py-3 text-xs text-[var(--ink-muted)]">
                      {runCommit
                        ? (zh ? '该实验未记录未提交代码改动（工作区干净或未捕获差异）。' : 'No uncommitted changes recorded for this run (clean working tree or diff not captured).')
                        : (zh ? '该实验无版本信息（非代码仓库或外部导入数据）。' : 'No version info recorded for this run (not a Git repository or imported externally).')}
                    </div>
                  )}

                  {codeRunDetail.origins && codeRunDetail.origins.length > 0 && (
                    <div className="space-y-2 border-t border-[var(--border-subtle)] pt-4">
                      <div className="text-xs font-medium text-[var(--ink-secondary)]">
                        {zh ? (
                          <>指标 <code className="font-mono-num">log()</code> 调用位置 ({codeRunDetail.origins.length})</>
                        ) : (
                          <>Metric <code className="font-mono-num">log()</code> call sites ({codeRunDetail.origins.length})</>
                        )}
                      </div>
                      <div className="max-h-56 overflow-y-auto rounded-xl border border-[var(--border-subtle)]">
                        <Table>
                          <TableHeader>
                            <TableRow>
                              <TableHead>{zh ? '指标键' : 'Metric Key'}</TableHead>
                              <TableHead>{zh ? '源文件 : 行号' : 'Source File : Line'}</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {codeRunDetail.origins.slice(0, 60).map((origin, idx) => (
                              <TableRow key={`${origin.metric_key}-${idx}`}>
                                <TableCell className="font-mono-num text-xs">{origin.metric_key}</TableCell>
                                <TableCell className="font-mono-num text-xs text-[var(--ink-secondary)]">
                                  {origin.file ? `${origin.file}${origin.line !== null ? `:${origin.line}` : ''}` : '—'}
                                </TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
                      </div>
                    </div>
                  )}
                </section>
              ) : (
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-8 py-10 text-center text-xs text-[var(--ink-muted)]">
                  {zh
                    ? '选择左侧实验以查看代码版本、启动命令、未提交差异与指标调用位置。'
                    : 'Select a run on the left to inspect its code version, startup command, uncommitted diff, and metric call sites.'}
                </div>
              )}

              {/* 2-Run Code Diff Comparer (W&B Code Comparer) */}
              {runs.length >= 2 && (
                <section className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5" style={{ boxShadow: 'var(--shadow-card)' }}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--ink-primary)]">
                      <GitCompare className="h-3.5 w-3.5 text-[var(--accent)]" />
                      <span>{zh ? '代码对比 · 比较两个实验的代码差异' : 'Code Comparer · Diff two runs'}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <select
                        value={compareLeftId}
                        onChange={e => setCompareLeftId(e.target.value)}
                        className="h-7 rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2 font-mono-num text-xs"
                      >
                        {runs.map(r => <option key={r.id} value={r.id}>{shortRunLabel(r.name, r.id)}</option>)}
                      </select>
                      <span className="text-[var(--ink-muted)]">{zh ? '对比' : 'vs'}</span>
                      <select
                        value={compareRightId}
                        onChange={e => setCompareRightId(e.target.value)}
                        className="h-7 rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2 font-mono-num text-xs"
                      >
                        {runs.map(r => <option key={r.id} value={r.id}>{shortRunLabel(r.name, r.id)}</option>)}
                      </select>
                      <Button
                        size="sm"
                        disabled={codeCompareLoading || !compareLeftId || !compareRightId || compareLeftId === compareRightId}
                        onClick={() => void handleRunCodeCompare()}
                      >
                        {codeCompareLoading ? (zh ? '对比中…' : 'Comparing…') : (zh ? '对比代码' : 'Compare code')}
                      </Button>
                    </div>
                  </div>

                  {codeCompareError && (
                    <div className="rounded-lg px-3 py-2 text-xs" style={{ background: 'var(--status-err-soft)', color: 'var(--status-err)' }}>
                      {codeCompareError}
                    </div>
                  )}

                  {codeCompare && (
                    <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3 text-xs">
                      <div className="flex flex-wrap items-center gap-2 font-mono-num">
                        <Badge variant="neutral">
                          {zh ? `状态：${codeCompare.code.status}` : `status: ${codeCompare.code.status}`}
                        </Badge>
                        {codeCompare.code.commits && codeCompare.code.commits.length > 0 && (
                          <span className="text-[var(--ink-muted)]">
                            {zh ? '提交：' : 'commits: '}
                            {codeCompare.code.commits.map(c => c.slice(0, 10)).join(' → ')}
                          </span>
                        )}
                      </div>
                      {codeCompare.code.diff ? (
                        <DiffView diff={codeCompare.code.diff} />
                      ) : (
                        <div className="rounded-lg bg-[var(--bg-subtle)]/55 px-3 py-2.5 text-[var(--ink-muted)]">
                          {zh
                            ? '两个实验的历史提交之间无可用文本差异（可能提交相同、缺少本地仓库或为外部导入实验）。'
                            : 'No text diff available between these two runs (commits may match, local Git repo may be missing, or runs were imported).'}
                        </div>
                      )}
                    </div>
                  )}
                </section>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
