import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight, ArrowUpRight, Box, Database, ExternalLink, GitBranch, Search, X,
} from 'lucide-react';
import type {
  Api, ArtifactCatalogEntry, Project, Run, RunArtifactsResult,
} from '../../lib/api';
import type { ArtifactSubTab } from '../../lib/liveRoute';
import {
  buildArtifactLineage, computeLineageHighlight, formatArtifactBytes,
  getArtifactRelatedRuns, lineageNodeKey, splitArtifactsByCategory,
  type LineageSelection,
} from '../../lib/artifacts';
import { runColor, shortRunLabel } from '../../lib/colors';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { useActivityState } from '../../lib/useActivity';
import { useProjectResource } from '../../lib/useResourceStore';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import {
  ResizableTableHead,
  Table,
  TableBody,
  TableCell,
  TableColGroup,
  TableHeader,
  TableRow,
  TableSpacerCell,
  TableSpacerHead,
  useResizableColumns,
  type ColumnSpec,
} from '../../components/ui/table';
import { RunStatusDot } from '../../components/notebook/StatusGlyph';

interface ArtifactsViewProps {
  api: Api;
  project: Project;
  runs: Run[];
  runColorMap?: Map<string, string>;
  revision: number | string;
  activeTab: ArtifactSubTab;
  onChangeTab: (tab: ArtifactSubTab) => void;
  onInspectRun: (runId: string) => void;
  onVisLink: (href: string) => void;
}

const MAX_LINEAGE_RUNS = 24;

function isSameSelection(a: LineageSelection | null, b: LineageSelection): boolean {
  if (!a || a.kind !== b.kind) return false;
  return a.kind === 'run' && b.kind === 'run' ? a.runId === b.runId : 'key' in a && 'key' in b && a.key === b.key;
}

export function ArtifactsView({
  api,
  project,
  runs,
  runColorMap,
  revision,
  activeTab,
  onChangeTab,
  onInspectRun,
  onVisLink,
}: ArtifactsViewProps) {
  const { locale, t } = useI18n();
  const zh = locale === 'zh-CN';
  const isActive = useActivityState() === 'active';

  const artifactsRes = useProjectResource(project.id, 'artifactsCatalog');
  const artifacts = useMemo<ArtifactCatalogEntry[]>(() => artifactsRes.data ?? [], [artifactsRes.data]);
  const loading = artifactsRes.status === 'loading' && artifacts.length === 0;
  const error = artifactsRes.error;
  const [search, setSearch] = useState('');
  const [includeOthers, setIncludeOthers] = useState(true);
  const [selectedArtifactName, setSelectedArtifactName] = useState<string | null>(null);

  // Lineage state: per-run input/output artifacts (shared between Lineage tab & detail drawer)
  const [runArtifactsMap, setRunArtifactsMap] = useState<Record<string, RunArtifactsResult>>({});
  const [lineageLoading, setLineageLoading] = useState(false);
  const loadedLineageKeyRef = useRef<string>('');
  const [lineageSelection, setLineageSelection] = useState<LineageSelection | null>(null);

  const runsSlice = useMemo(() => runs.slice(0, MAX_LINEAGE_RUNS), [runs]);
  const lineageCacheKey = useMemo(
    () => `${project.id}:${revision}:${runsSlice.map(r => r.id).join(',')}`,
    [project.id, revision, runsSlice],
  );

  // Reset per-project selection when switching projects
  useEffect(() => {
    setSelectedArtifactName(null);
    setLineageSelection(null);
    setRunArtifactsMap({});
    loadedLineageKeyRef.current = '';
  }, [project.id]);

  // Lazily fetch run input/output links when Lineage tab is open or an artifact detail drawer is inspected
  const needsLineageData = isActive && (activeTab === 'lineage' || selectedArtifactName !== null);
  useEffect(() => {
    if (!needsLineageData || runsSlice.length === 0) return;
    if (loadedLineageKeyRef.current === lineageCacheKey) return;
    const ctrl = new AbortController();
    setLineageLoading(true);
    Promise.all(
      runsSlice.map(r =>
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
        loadedLineageKeyRef.current = lineageCacheKey;
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLineageLoading(false);
      });
    return () => ctrl.abort();
  }, [api, project.id, needsLineageData, runsSlice, lineageCacheKey]);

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

  const relatedRuns = useMemo(
    () => (selectedArtifact ? getArtifactRelatedRuns(selectedArtifact.name, lineage) : null),
    [selectedArtifact, lineage],
  );

  const lineageHighlight = useMemo(
    () => computeLineageHighlight(lineage, lineageSelection),
    [lineage, lineageSelection],
  );

  const visibleEdges = useMemo(() => {
    if (!lineageHighlight) return lineage.edges;
    return lineage.edges.filter((_, idx) => lineageHighlight.edgeIndices.has(idx));
  }, [lineage.edges, lineageHighlight]);

  const runIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    runs.forEach((r, idx) => map.set(r.id, idx));
    return map;
  }, [runs]);

  function toggleLineageSelection(next: LineageSelection) {
    setLineageSelection(prev => (isSameSelection(prev, next) ? null : next));
  }

  function jumpArtifactToLineage(art: ArtifactCatalogEntry) {
    const key = lineageNodeKey(art.type, art.name);
    if (lineage.outputs.some(n => n.key === key)) {
      setLineageSelection({ kind: 'output', key });
    } else if (lineage.inputs.some(n => n.key === key)) {
      setLineageSelection({ kind: 'input', key });
    } else {
      setLineageSelection(null);
    }
    onChangeTab('lineage');
  }

  const selectionLabel = useMemo(() => {
    if (!lineageSelection) return null;
    if (lineageSelection.kind === 'run') {
      const r = lineage.runs.find(item => item.id === lineageSelection.runId);
      return r ? shortRunLabel(r.name, r.id) : lineageSelection.runId;
    }
    const list = lineageSelection.kind === 'input' ? lineage.inputs : lineage.outputs;
    const node = list.find(item => item.key === lineageSelection.key);
    return node ? `${node.name} (${node.type})` : lineageSelection.key;
  }, [lineageSelection, lineage]);

  const subTabs: { id: ArtifactSubTab; label: string; icon: typeof Box; count?: number }[] = [
    { id: 'model', label: t('artifacts.model'), icon: Box, count: models.length },
    { id: 'dataset', label: t('artifacts.dataset'), icon: Database, count: datasets.length + (includeOthers ? others.length : 0) },
    { id: 'lineage', label: t('artifacts.lineage'), icon: GitBranch, count: lineage.edges.length > 0 ? lineage.edges.length : undefined },
  ];

  const catalogColSpecs = useMemo<ColumnSpec[]>(
    () => [
      { id: 'name', defaultWidth: 240, minWidth: 120, maxWidth: 800 },
      { id: 'type', defaultWidth: 110, minWidth: 76, maxWidth: 260 },
      { id: 'versions', defaultWidth: 110, minWidth: 76, maxWidth: 260 },
      { id: 'aliases', defaultWidth: 150, minWidth: 84, maxWidth: 420 },
      { id: 'size', defaultWidth: 110, minWidth: 76, maxWidth: 260 },
      { id: 'lineage', defaultWidth: 180, minWidth: 100, maxWidth: 520 },
    ],
    [],
  );
  const catalogResize = useResizableColumns(catalogColSpecs, 'artifacts:catalog');

  const lineageColSpecs = useMemo<ColumnSpec[]>(
    () => [
      { id: 'dir', defaultWidth: 100, minWidth: 72, maxWidth: 220 },
      { id: 'art', defaultWidth: 230, minWidth: 110, maxWidth: 720 },
      { id: 'ver', defaultWidth: 96, minWidth: 68, maxWidth: 220 },
      { id: 'run', defaultWidth: 220, minWidth: 110, maxWidth: 720 },
      { id: 'size', defaultWidth: 110, minWidth: 76, maxWidth: 260 },
    ],
    [],
  );
  const lineageResize = useResizableColumns(lineageColSpecs, 'artifacts:lineage');

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Top Horizontal Sub-Tab Bar: model | dataset | lineage */}
      <div className="@container shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <div className="flex h-11 items-center justify-between gap-3 overflow-x-auto px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div className="flex shrink-0 items-center gap-1.5">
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
          <div className="flex shrink-0 items-center gap-2">
            {activeTab === 'dataset' && others.length > 0 && (
              <label className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[11px] text-[var(--ink-secondary)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeOthers}
                  onChange={e => setIncludeOthers(e.target.checked)}
                />
                <span>{zh ? `含其他类型 (${others.length})` : `Include other types (${others.length})`}</span>
              </label>
            )}
            <div className="flex w-36 min-w-[8rem] max-w-52 items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2.5 py-1 @[42rem]:w-52">
              <Search className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
              <input
                type="text"
                size={1}
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder={zh ? '筛选名称 / 别名…' : 'Filter by name or alias…'}
                className="w-full min-w-0 bg-transparent text-xs focus:outline-none"
              />
              {search && (
                <button type="button" onClick={() => setSearch('')} className="shrink-0 text-[var(--ink-muted)] hover:text-[var(--ink-primary)] cursor-pointer">
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>
        )}
        </div>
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
                <div className="mx-auto mt-14 max-w-md px-6 py-8 text-center space-y-2">
                  {activeTab === 'model' ? (
                    <Box className="mx-auto h-6 w-6 text-[var(--ink-muted)]" strokeWidth={1.5} />
                  ) : (
                    <Database className="mx-auto h-6 w-6 text-[var(--ink-muted)]" strokeWidth={1.5} />
                  )}
                  <div className="text-sm font-medium text-[var(--ink-primary)]">
                    {zh
                      ? (activeTab === 'model' ? '暂无模型' : '暂无数据集')
                      : (activeTab === 'model' ? 'No models yet' : 'No datasets yet')}
                  </div>
                  <p className="text-xs leading-relaxed text-[var(--ink-muted)]">
                    {zh
                      ? '在训练脚本中登记模型或数据集后将显示在此处。'
                      : 'Models and datasets logged from your training scripts will appear here.'}
                  </p>
                </div>
              ) : (
                <div className="overflow-x-auto rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]" style={{ boxShadow: 'var(--shadow-card)' }}>
                  <Table className="table-fixed" style={catalogResize.tableStyle}>
                    <TableColGroup columns={catalogColSpecs} widths={catalogResize.widths} />
                    <TableHeader>
                      <TableRow>
                        <ResizableTableHead colId="name" resize={catalogResize}>{zh ? '名称' : 'Name'}</ResizableTableHead>
                        <ResizableTableHead colId="type" resize={catalogResize}>{zh ? '类型' : 'Type'}</ResizableTableHead>
                        <ResizableTableHead colId="versions" resize={catalogResize}>{zh ? '版本' : 'Versions'}</ResizableTableHead>
                        <ResizableTableHead colId="aliases" resize={catalogResize}>{zh ? '别名' : 'Aliases'}</ResizableTableHead>
                        <ResizableTableHead colId="size" resize={catalogResize}>{zh ? '大小' : 'Size'}</ResizableTableHead>
                        <ResizableTableHead colId="lineage" resize={catalogResize}>{zh ? '来源 / 血缘' : 'Source / Lineage'}</ResizableTableHead>
                        <TableSpacerHead />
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
                            <TableCell title={art.name}>
                              <div className="truncate font-mono-num text-xs font-medium text-[var(--ink-primary)]">{art.name}</div>
                              {art.description && <div className="truncate text-[11px] text-[var(--ink-muted)]">{art.description}</div>}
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
                                  onClick={e => { e.stopPropagation(); jumpArtifactToLineage(art); }}
                                  className="text-[11px] text-[var(--ink-muted)] hover:text-[var(--accent)] hover:underline cursor-pointer"
                                >
                                  {zh ? '查看血缘 →' : 'View lineage →'}
                                </button>
                              )}
                            </TableCell>
                            <TableSpacerCell />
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
                        {zh
                          ? `${selectedArtifact.num_versions} 个版本`
                          : `${selectedArtifact.num_versions} ${selectedArtifact.num_versions === 1 ? 'version' : 'versions'}`}
                      </span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button size="icon-sm" variant="ghost" onClick={() => setSelectedArtifactName(null)}>
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>

                {selectedArtifact.description && (
                  <p className="leading-relaxed text-[var(--ink-secondary)]">{selectedArtifact.description}</p>
                )}

                <dl className="space-y-2 border-t border-[var(--border-subtle)] pt-3 font-mono-num">
                  <div className="flex justify-between">
                    <dt className="text-[var(--ink-muted)]">{zh ? '最新版本' : 'Latest version'}</dt>
                    <dd>{selectedArtifact.latest_version !== null ? `v${selectedArtifact.latest_version}` : '—'}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-[var(--ink-muted)]">{zh ? '大小' : 'Size'}</dt>
                    <dd>{formatArtifactBytes(selectedArtifact.size_bytes)}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="shrink-0 text-[var(--ink-muted)]">{zh ? '创建时间' : 'Created'}</dt>
                    <dd
                      className="truncate text-right"
                      title={selectedArtifact.created_at ?? undefined}
                    >
                      {selectedArtifact.created_at
                        ? selectedArtifact.created_at.replace('T', ' ').replace(/\.\d+(?:Z|\+00:00)?$/, '').replace(/Z$/, '')
                        : '—'}
                    </dd>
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

                {/* Linked Runs (Producers & Consumers) */}
                <div className="space-y-3 border-t border-[var(--border-subtle)] pt-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-[var(--ink-muted)]">
                      {zh ? '关联实验' : 'Linked Runs'}
                    </span>
                    <button
                      type="button"
                      onClick={() => jumpArtifactToLineage(selectedArtifact)}
                      className="text-[11px] text-[var(--accent)] hover:underline cursor-pointer"
                    >
                      {zh ? '在血缘中查看 →' : 'View in lineage →'}
                    </button>
                  </div>

                  {lineageLoading && !relatedRuns?.producers.length && !relatedRuns?.consumers.length ? (
                    <div className="h-12 animate-pulse rounded-lg bg-[var(--bg-subtle)]" />
                  ) : (
                    <>
                      <div className="space-y-1.5">
                        <div className="text-xs font-medium text-[var(--ink-muted)]">
                          {zh ? `产出实验 (${relatedRuns?.producers.length ?? 0})` : `Produced by (${relatedRuns?.producers.length ?? 0})`}
                        </div>
                        {relatedRuns && relatedRuns.producers.length > 0 ? (
                          <div className="space-y-1">
                            {relatedRuns.producers.map(link => (
                              <button
                                key={`prod-${link.runId}`}
                                type="button"
                                onClick={() => onInspectRun(link.runId)}
                                className="flex w-full items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-left transition-colors hover:border-[var(--accent)] cursor-pointer"
                              >
                                <span className="flex min-w-0 items-center gap-1.5">
                                  <span
                                    className="h-2 w-2 shrink-0 rounded-full"
                                    style={{ background: runColorMap?.get(link.runId) ?? runColor(link.runId, runIndexMap.get(link.runId) ?? 0) }}
                                  />
                                  <span className="truncate font-mono-num text-[11px] font-medium text-[var(--ink-primary)]">
                                    {shortRunLabel(link.runName, link.runId)}
                                  </span>
                                </span>
                                <span className="flex shrink-0 items-center gap-1.5 font-mono-num text-[10.5px] text-[var(--ink-muted)]">
                                  <span>v{link.versions.join(', v')}</span>
                                  <RunStatusDot status={link.status} />
                                </span>
                              </button>
                            ))}
                          </div>
                        ) : (
                          <div className="text-[11px] text-[var(--ink-muted)]">
                            {zh ? '无记录' : 'None recorded'}
                          </div>
                        )}
                      </div>

                      <div className="space-y-1.5">
                        <div className="text-xs font-medium text-[var(--ink-muted)]">
                          {zh ? `使用实验 (${relatedRuns?.consumers.length ?? 0})` : `Used by (${relatedRuns?.consumers.length ?? 0})`}
                        </div>
                        {relatedRuns && relatedRuns.consumers.length > 0 ? (
                          <div className="space-y-1">
                            {relatedRuns.consumers.map(link => (
                              <button
                                key={`cons-${link.runId}`}
                                type="button"
                                onClick={() => onInspectRun(link.runId)}
                                className="flex w-full items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-left transition-colors hover:border-[var(--accent)] cursor-pointer"
                              >
                                <span className="flex min-w-0 items-center gap-1.5">
                                  <span
                                    className="h-2 w-2 shrink-0 rounded-full"
                                    style={{ background: runColorMap?.get(link.runId) ?? runColor(link.runId, runIndexMap.get(link.runId) ?? 0) }}
                                  />
                                  <span className="truncate font-mono-num text-[11px] font-medium text-[var(--ink-primary)]">
                                    {shortRunLabel(link.runName, link.runId)}
                                  </span>
                                </span>
                                <span className="flex shrink-0 items-center gap-1.5 font-mono-num text-[10.5px] text-[var(--ink-muted)]">
                                  <span>v{link.versions.join(', v')}</span>
                                  <RunStatusDot status={link.status} />
                                </span>
                              </button>
                            ))}
                          </div>
                        ) : (
                          <div className="text-[11px] text-[var(--ink-muted)]">
                            {zh ? '无记录' : 'None recorded'}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </div>

                {selectedArtifact.moved_producers && selectedArtifact.moved_producers.length > 0 && (
                  <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
                    <div className="text-[11px] font-medium text-[var(--ink-muted)]">
                      {zh ? '原始来源' : 'Original source'}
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
                    {zh ? '产物血缘' : 'Lineage'}
                  </h2>
                  {runs.length > MAX_LINEAGE_RUNS && (
                    <p className="text-xs text-[var(--ink-muted)]">
                      {zh ? `展示最近 ${MAX_LINEAGE_RUNS} 个实验` : `Showing latest ${MAX_LINEAGE_RUNS} runs`}
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  {lineageSelection && selectionLabel && (
                    <button
                      type="button"
                      onClick={() => setLineageSelection(null)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent)] bg-[var(--accent-soft)] px-2.5 py-1 text-xs font-medium text-[var(--accent)] cursor-pointer"
                    >
                      <span className="max-w-[220px] truncate font-mono-num">{selectionLabel}</span>
                      <X className="h-3 w-3 shrink-0" />
                    </button>
                  )}
                  <span className="font-mono-num text-xs text-[var(--ink-muted)]">
                    {zh
                      ? `${lineage.inputs.length} 项输入 · ${lineage.runs.length} 个实验 · ${lineage.outputs.length} 项产出`
                      : `${lineage.inputs.length} inputs · ${lineage.runs.length} runs · ${lineage.outputs.length} outputs`}
                  </span>
                </div>
              </div>

              {lineageLoading ? (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  {[1, 2, 3].map(i => <div key={i} className="h-44 animate-pulse rounded-2xl bg-[var(--bg-subtle)]" />)}
                </div>
              ) : lineage.edges.length === 0 ? (
                <div className="mx-auto mt-10 max-w-md px-6 py-8 text-center space-y-2">
                  <GitBranch className="mx-auto h-6 w-6 text-[var(--ink-muted)]" strokeWidth={1.5} />
                  <div className="text-sm font-medium text-[var(--ink-primary)]">
                    {zh ? '暂无血缘关系' : 'No lineage yet'}
                  </div>
                  <p className="mx-auto max-w-md text-xs leading-relaxed text-[var(--ink-muted)]">
                    {zh
                      ? '当实验记录输入或产出产物后，此处会显示对应的关联关系。'
                      : 'Connections between datasets, runs, and models will appear here once logged.'}
                  </p>
                </div>
              ) : (
                <>
                  {/* 3-Column Visual Flow: Inputs -> Runs -> Outputs */}
                  <div className="grid grid-cols-1 items-start gap-4 md:grid-cols-[1fr_24px_1fr_24px_1fr]">
                    <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                      <div className="text-xs font-medium text-[var(--ink-secondary)]">
                        {zh ? `输入 (${lineage.inputs.length})` : `Inputs (${lineage.inputs.length})`}
                      </div>
                      {lineage.inputs.length === 0 ? (
                        <div className="py-4 text-xs text-[var(--ink-muted)]">
                          {zh ? '无输入' : 'No inputs'}
                        </div>
                      ) : (
                        lineage.inputs.map(node => {
                          const isSelected = lineageSelection?.kind === 'input' && lineageSelection.key === node.key;
                          const isRelated = !lineageHighlight || lineageHighlight.inputKeys.has(node.key);
                          return (
                            <button
                              key={`in-${node.key}`}
                              type="button"
                              onClick={() => toggleLineageSelection({ kind: 'input', key: node.key })}
                              className={cn(
                                'w-full rounded-xl border bg-[var(--bg-canvas)] p-2.5 text-left text-xs transition-all cursor-pointer',
                                isSelected
                                  ? 'border-[var(--accent)] ring-1 ring-[var(--accent)]'
                                  : isRelated
                                  ? 'border-[var(--border-subtle)] hover:border-[var(--accent)]'
                                  : 'border-[var(--border-subtle)] opacity-35 hover:opacity-75',
                              )}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate font-mono-num font-medium">{node.name}</span>
                                <Badge variant="neutral">{node.type}</Badge>
                              </div>
                              <div className="mt-1 font-mono-num text-[11px] text-[var(--ink-muted)]">
                                {zh
                                  ? `v${node.versions.join(', v')} · 被 ${node.runs.length} 个实验使用`
                                  : `v${node.versions.join(', v')} · used by ${node.runs.length} run${node.runs.length === 1 ? '' : 's'}`}
                              </div>
                            </button>
                          );
                        })
                      )}
                    </div>

                    <div className="hidden h-full items-center justify-center pt-12 text-[var(--ink-muted)] md:flex">
                      <ArrowRight className="h-4 w-4" />
                    </div>

                    <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                      <div className="text-xs font-medium text-[var(--ink-secondary)]">
                        {zh ? `实验 (${lineage.runs.length})` : `Runs (${lineage.runs.length})`}
                      </div>
                      {lineage.runs.map((r, idx) => {
                        const isSelected = lineageSelection?.kind === 'run' && lineageSelection.runId === r.id;
                        const isRelated = !lineageHighlight || lineageHighlight.runIds.has(r.id);
                        return (
                          <div
                            key={r.id}
                            className={cn(
                              'flex w-full items-center justify-between gap-1.5 rounded-xl border bg-[var(--bg-canvas)] p-2.5 text-xs transition-all',
                              isSelected
                                ? 'border-[var(--accent)] ring-1 ring-[var(--accent)]'
                                : isRelated
                                ? 'border-[var(--border-subtle)] hover:border-[var(--accent)]'
                                : 'border-[var(--border-subtle)] opacity-35 hover:opacity-75',
                            )}
                          >
                            <button
                              type="button"
                              onClick={() => toggleLineageSelection({ kind: 'run', runId: r.id })}
                              title={r.name || r.id}
                              className="flex min-w-0 flex-1 flex-col gap-0.5 text-left cursor-pointer"
                            >
                              <span className="flex min-w-0 items-center gap-1.5">
                                <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: runColorMap?.get(r.id) ?? runColor(r.id, runIndexMap.get(r.id) ?? idx) }} />
                                <span className="truncate font-mono-num font-medium">{shortRunLabel(r.name, r.id)}</span>
                              </span>
                              <span className="pl-3.5 font-mono-num text-[10.5px] text-[var(--ink-muted)]">
                                {zh ? `${r.inputCount} 入 / ${r.outputCount} 出` : `${r.inputCount} in / ${r.outputCount} out`}
                              </span>
                            </button>
                            <button
                              type="button"
                              onClick={() => onInspectRun(r.id)}
                              title={zh ? '查看实验详情' : 'Inspect run details'}
                              aria-label={zh ? '查看实验详情' : 'Inspect run details'}
                              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                            >
                              <ArrowUpRight className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        );
                      })}
                    </div>

                    <div className="hidden h-full items-center justify-center pt-12 text-[var(--ink-muted)] md:flex">
                      <ArrowRight className="h-4 w-4" />
                    </div>

                    <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                      <div className="text-xs font-medium text-[var(--ink-secondary)]">
                        {zh ? `产出 (${lineage.outputs.length})` : `Outputs (${lineage.outputs.length})`}
                      </div>
                      {lineage.outputs.length === 0 ? (
                        <div className="py-4 text-xs text-[var(--ink-muted)]">
                          {zh ? '无产出' : 'No outputs'}
                        </div>
                      ) : (
                        lineage.outputs.map(node => {
                          const isSelected = lineageSelection?.kind === 'output' && lineageSelection.key === node.key;
                          const isRelated = !lineageHighlight || lineageHighlight.outputKeys.has(node.key);
                          return (
                            <button
                              key={`out-${node.key}`}
                              type="button"
                              onClick={() => toggleLineageSelection({ kind: 'output', key: node.key })}
                              className={cn(
                                'w-full rounded-xl border bg-[var(--bg-canvas)] p-2.5 text-left text-xs transition-all cursor-pointer',
                                isSelected
                                  ? 'border-[var(--accent)] ring-1 ring-[var(--accent)]'
                                  : isRelated
                                  ? 'border-[var(--border-subtle)] hover:border-[var(--accent)]'
                                  : 'border-[var(--border-subtle)] opacity-35 hover:opacity-75',
                              )}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate font-mono-num font-medium">{node.name}</span>
                                <Badge variant="accent">{node.type}</Badge>
                              </div>
                              <div className="mt-1 font-mono-num text-[11px] text-[var(--ink-muted)]">
                                v{node.versions.join(', v')} · {formatArtifactBytes(node.sizeBytes)}
                              </div>
                            </button>
                          );
                        })
                      )}
                    </div>
                  </div>

                  {/* Detailed Edges Table */}
                  <div className="overflow-x-auto rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]" style={{ boxShadow: 'var(--shadow-card)' }}>
                    {lineageHighlight && (
                      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-2 text-xs text-[var(--ink-muted)]">
                        <span>
                          {zh
                            ? `已筛选关联：${visibleEdges.length} / ${lineage.edges.length}`
                            : `Filtered connections: ${visibleEdges.length} / ${lineage.edges.length}`}
                        </span>
                        <button
                          type="button"
                          onClick={() => setLineageSelection(null)}
                          className="text-[var(--accent)] hover:underline cursor-pointer"
                        >
                          {zh ? '显示全部' : 'Show all'}
                        </button>
                      </div>
                    )}
                    <Table className="table-fixed" style={lineageResize.tableStyle}>
                      <TableColGroup columns={lineageColSpecs} widths={lineageResize.widths} />
                      <TableHeader>
                        <TableRow>
                          <ResizableTableHead colId="dir" resize={lineageResize}>{zh ? '方向' : 'Direction'}</ResizableTableHead>
                          <ResizableTableHead colId="art" resize={lineageResize}>{zh ? '产物' : 'Artifact'}</ResizableTableHead>
                          <ResizableTableHead colId="ver" resize={lineageResize}>{zh ? '版本' : 'Version'}</ResizableTableHead>
                          <ResizableTableHead colId="run" resize={lineageResize}>{zh ? '实验' : 'Run'}</ResizableTableHead>
                          <ResizableTableHead colId="size" resize={lineageResize}>{zh ? '大小' : 'Size'}</ResizableTableHead>
                          <TableSpacerHead />
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {visibleEdges.map((edge, idx) => (
                          <TableRow key={`${edge.direction}-${edge.runId}-${edge.artifactName}-${edge.version}-${idx}`}>
                            <TableCell>
                              <Badge variant={edge.direction === 'output' ? 'ok' : 'accent'}>
                                {zh ? (edge.direction === 'output' ? '产出' : '输入') : edge.direction}
                              </Badge>
                            </TableCell>
                            <TableCell className="truncate font-mono-num text-xs" title={`${edge.artifactName} (${edge.artifactType})`}>
                              {edge.artifactName} <span className="text-[var(--ink-muted)]">({edge.artifactType})</span>
                            </TableCell>
                            <TableCell className="truncate font-mono-num text-xs">v{edge.version}</TableCell>
                            <TableCell title={shortRunLabel(edge.runName, edge.runId)}>
                              <button
                                type="button"
                                onClick={() => onInspectRun(edge.runId)}
                                className="block max-w-full truncate font-mono-num text-xs text-[var(--accent)] hover:underline cursor-pointer"
                              >
                                {shortRunLabel(edge.runName, edge.runId)}
                              </button>
                            </TableCell>
                            <TableCell className="truncate font-mono-num text-xs text-[var(--ink-muted)]">
                              {formatArtifactBytes(edge.sizeBytes)}
                            </TableCell>
                            <TableSpacerCell />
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
      </div>
    </div>
  );
}
