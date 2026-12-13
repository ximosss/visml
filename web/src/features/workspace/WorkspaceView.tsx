import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronsLeft, ChevronsRight, GitBranch, GitCompare, LineChart,
  MessageSquareText, Package, Plus, Sparkles,
} from 'lucide-react';
import { ApiError, type Api, type LayoutRecord, type Metric, type Project, type Run, type RunGroup } from '../../lib/api';
import { reconcileLayoutConflict, serializeProjectLayoutWrite } from '../../lib/notebookLayout';
import type { ArtifactSubTab, ViewTarget, WorkspaceTab } from '../../lib/liveRoute';
import { buildGroupColorMap, buildRunColorMap } from '../../lib/colors';
import { groupExplorerRuns } from '../../lib/runExplorer';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';

const RunsView = lazy(() => import('../runs/RunsView').then(m => ({ default: m.RunsView })));
const RolloutsView = lazy(() => import('./RolloutsView').then(m => ({ default: m.RolloutsView })));
const ArtifactsView = lazy(() => import('./ArtifactsView').then(m => ({ default: m.ArtifactsView })));

interface WorkspaceViewProps {
  api: Api;
  project: Project;
  runs: Run[];
  runColorMap: Map<string, string>;
  customRunColors: Record<string, string>;
  onSyncCustomRunColors: (next: Record<string, string>) => void;
  groups: RunGroup[];
  catalog: Metric[];
  initialRunsLayout?: LayoutRecord | null;
  initialRunsLayoutLoading?: boolean;
  onSyncRunsLayout?: (record: LayoutRecord) => void;
  revision: number;
  metricsRevision?: number;
  episodesRevision?: number;
  artifactsRevision?: number;
  liveRunRevisions?: ReadonlyMap<string, number>;
  theme: 'light' | 'dark';
  activeTab: WorkspaceTab;
  artifactTab: ArtifactSubTab;
  activeGroupId: string | null;
  episodeFilter: { runId?: string | null; step?: number | null; episodeId?: string | null; rolloutTab?: 'traces' | 'samples' | null };
  onChangeTab: (tab: WorkspaceTab, artifactTab?: ArtifactSubTab) => void;
  onSelectGroup: (groupId: string | null) => void;
  onInspectRun: (runId: string) => void;
  onOpenRunPage: (runId: string) => void;
  onOpenRunRollouts: (runId: string) => void;
  onOpenRolloutsAt?: (opts: { runId?: string | null; step?: number | null; rolloutTab?: 'traces' | 'samples' | null }) => void;
  onGroupsChanged: () => void;
  onVisLink: (href: string) => void;
  /** Panel/table tab: render only that item, but keep the workspace's live selection and layout state. */
  focus?: Extract<ViewTarget, { kind: 'panel' | 'table' }> | null;
}

export function WorkspaceView({
  api,
  project,
  runs,
  runColorMap,
  customRunColors,
  onSyncCustomRunColors,
  groups,
  catalog,
  initialRunsLayout = null,
  initialRunsLayoutLoading = false,
  onSyncRunsLayout,
  revision,
  metricsRevision = 0,
  episodesRevision = 0,
  artifactsRevision = 0,
  liveRunRevisions,
  theme,
  activeTab,
  artifactTab,
  activeGroupId,
  episodeFilter,
  onChangeTab,
  onSelectGroup,
  onInspectRun,
  onOpenRunPage,
  onOpenRunRollouts,
  onOpenRolloutsAt,
  onGroupsChanged,
  onVisLink,
  focus = null,
}: WorkspaceViewProps) {
  const { t } = useI18n();
  // Default collapsed for generous horizontal canvas space
  const [railCollapsed, setRailCollapsed] = useState(true);
  const [plusOpen, setPlusOpen] = useState(false);
  const [addPanelSignal, setAddPanelSignal] = useState(0);
  const [compareSignal, setCompareSignal] = useState(0);

  // Shared Run Explorer state across Metrics & Rollouts (single consistent runs sidebar!)
  // Layer 1: Working Set (null = All runs; Set = manually narrowed working set)
  const [workingSetIds, setWorkingSetIds] = useState<Set<string> | null>(null);
  // Layer 3: Eye Visibility (which runs are enabled for plotting on charts/rollouts)
  const [selectedRunIds, setSelectedRunIds] = useState<Set<string>>(() => new Set(runs.map(r => r.id)));
  const selectionInitialized = useRef(runs.length > 0);
  const previousProject = useRef(project.id);
  const previousGroup = useRef<string | null>(null);
  const preGroupSelectionRef = useRef<Set<string> | null>(null);
  const [pinnedRunIds, setPinnedRunIds] = useState<Set<string>>(
    () => new Set(initialRunsLayout?.payload.pinned_runs ?? []),
  );
  const [runGroupBy, setRunGroupBy] = useState(() =>
    initialRunsLayout
      ? (initialRunsLayout.generated && initialRunsLayout.payload.group_by === undefined && groups.length > 0
          ? 'groups'
          : (initialRunsLayout.payload.group_by ?? ''))
      : '',
  );
  const [sidebarWidth, setSidebarWidth] = useState(276);

  const activeGroup = useMemo(
    () => (activeGroupId ? groups.find(g => g.id === activeGroupId) ?? null : null),
    [activeGroupId, groups],
  );
  const groupsCountRef = useRef(groups.length);
  groupsCountRef.current = groups.length;
  const userTouchedGroupByRef = useRef(false);
  const loadedLayoutGeneratedRef = useRef(Boolean(initialRunsLayout?.generated));
  const loadedLayoutHasGroupByRef = useRef(initialRunsLayout?.payload.group_by !== undefined);

  const groupNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of groups) map.set(g.id, g.name);
    return map;
  }, [groups]);

  // Reset shared selection when switching projects
  useEffect(() => {
    if (previousProject.current !== project.id) {
      previousProject.current = project.id;
      previousGroup.current = null;
      preGroupSelectionRef.current = null;
      selectionInitialized.current = runs.length > 0;
      setWorkingSetIds(null);
      setSelectedRunIds(new Set(runs.map(r => r.id)));
      setPinnedRunIds(new Set());
      setRunGroupBy('');
      userTouchedGroupByRef.current = false;
      loadedLayoutGeneratedRef.current = false;
      loadedLayoutHasGroupByRef.current = false;
    }
  }, [project.id, runs]);

  // Keep shared selection synced with runs & activeGroup
  useEffect(() => {
    const prevGid = previousGroup.current;
    const nextGid = activeGroup?.id ?? null;
    const changed = nextGid !== prevGid;
    previousGroup.current = nextGid;
    if (changed) {
      if (activeGroup) {
        if (!prevGid) {
          preGroupSelectionRef.current = new Set(selectedRunIds);
        }
        selectionInitialized.current = true;
        setWorkingSetIds(null);
        setSelectedRunIds(new Set(activeGroup.runs));
        return;
      }
      // Exiting a group: restore pre-group selection (or default runs)
      if (runs.length > 0) {
        const valid = new Set(runs.map(run => run.id));
        const restored = preGroupSelectionRef.current
          ? [...preGroupSelectionRef.current].filter(id => valid.has(id))
          : [];
        preGroupSelectionRef.current = null;
        selectionInitialized.current = true;
        setSelectedRunIds(
          restored.length > 0 ? new Set(restored) : new Set(runs.map(run => run.id)),
        );
        return;
      }
    }
    if (!runs.length) return;
    if (activeGroup) {
      // If active group membership changed (e.g. user added/removed runs in this group), keep valid group runs
      const validGroupRuns = new Set(activeGroup.runs);
      setSelectedRunIds(ids => {
        const kept = [...ids].filter(id => validGroupRuns.has(id));
        if (kept.length === 0 && activeGroup.runs.length > 0) {
          return new Set(activeGroup.runs);
        }
        return kept.length === ids.size ? ids : new Set(kept);
      });
      return;
    }
    const valid = new Set(runs.map(run => run.id));
    const chooseDefaults = !selectionInitialized.current;
    selectionInitialized.current = true;
    setSelectedRunIds(ids => {
      if (chooseDefaults) return new Set(runs.map(run => run.id));
      const kept = [...ids].filter(id => valid.has(id));
      return kept.length === ids.size ? ids : new Set(kept);
    });
  }, [activeGroup, runs]);

  // Hydrate shared sidebar preferences from preloaded initialRunsLayout (no duplicate GET!)
  useEffect(() => {
    if (initialRunsLayout) {
      setPinnedRunIds(new Set(initialRunsLayout.payload.pinned_runs ?? []));
      loadedLayoutGeneratedRef.current = Boolean(initialRunsLayout.generated);
      loadedLayoutHasGroupByRef.current = initialRunsLayout.payload.group_by !== undefined;
      const defaultGrp = initialRunsLayout.generated && initialRunsLayout.payload.group_by === undefined && groupsCountRef.current > 0
        ? 'groups'
        : (initialRunsLayout.payload.group_by ?? '');
      setRunGroupBy(defaultGrp);
      if (initialRunsLayout.payload.run_colors) {
        onSyncCustomRunColors(initialRunsLayout.payload.run_colors);
      }
      return;
    }
    // Avoid firing a duplicate GET /layouts/runs while NotebookApp or RunsView is already loading it.
    if (initialRunsLayoutLoading || activeTab === 'metrics') {
      return;
    }
    const ctrl = new AbortController();
    api
      .getLayout(project.id, 'runs', ctrl.signal)
      .then(record => {
        if (ctrl.signal.aborted) return;
        setPinnedRunIds(new Set(record.payload.pinned_runs ?? []));
        loadedLayoutGeneratedRef.current = Boolean(record.generated);
        loadedLayoutHasGroupByRef.current = record.payload.group_by !== undefined;
        const defaultGrp = record.generated && record.payload.group_by === undefined && groupsCountRef.current > 0
          ? 'groups'
          : (record.payload.group_by ?? '');
        setRunGroupBy(defaultGrp);
        if (record.payload.run_colors) {
          onSyncCustomRunColors(record.payload.run_colors);
        }
        onSyncRunsLayout?.(record);
      })
      .catch(() => {
        // Non-blocking fallback
      });
    return () => ctrl.abort();
  }, [api, project.id, initialRunsLayout, initialRunsLayoutLoading, activeTab, onSyncCustomRunColors, onSyncRunsLayout]);

  // If groups arrive after an auto-generated layout with no saved group_by, default to grouping by Group (W&B UX)
  useEffect(() => {
    if (
      groups.length > 0
      && loadedLayoutGeneratedRef.current
      && !loadedLayoutHasGroupByRef.current
      && !userTouchedGroupByRef.current
      && !runGroupBy
    ) {
      setRunGroupBy('groups');
    }
  }, [groups.length, runGroupBy]);

  const priorityVisibleRunIds = useMemo(() => {
    const active = runs.filter(
      r => (!workingSetIds || workingSetIds.has(r.id)) && selectedRunIds.has(r.id),
    );
    active.sort((a, b) => {
      const aPin = pinnedRunIds.has(a.id) ? 1 : 0;
      const bPin = pinnedRunIds.has(b.id) ? 1 : 0;
      if (aPin !== bPin) return bPin - aPin;
      const ta = a.last_timestamp ? Date.parse(a.last_timestamp) : 0;
      const tb = b.last_timestamp ? Date.parse(b.last_timestamp) : 0;
      if (ta !== tb) return tb - ta;
      return (a.name || a.id).localeCompare(b.name || b.id);
    });
    return active.map(r => r.id);
  }, [runs, workingSetIds, selectedRunIds, pinnedRunIds]);

  const effectiveRunColorMap = useMemo(
    () =>
      runs.length === 0
        ? runColorMap
        : buildRunColorMap(runs, customRunColors, { theme, priorityRunIds: priorityVisibleRunIds }),
    [runColorMap, runs, customRunColors, theme, priorityVisibleRunIds],
  );

  const groupColorMap = useMemo(() => {
    if (!runGroupBy) return new Map<string, string>();
    const labels = groupExplorerRuns(runs, runGroupBy, groupNameMap)
      .map(([label]) => label)
      .filter((label): label is string => label !== null);
    return buildGroupColorMap(labels, theme);
  }, [runs, runGroupBy, groupNameMap, theme]);

  const persistSidebarPatch = useCallback(
    async (patch: { run_colors?: Record<string, string>; pinned_runs?: string[]; group_by?: string }) => {
      try {
        await serializeProjectLayoutWrite(`${project.id}:runs`, async () => {
          const readBase = async (): Promise<LayoutRecord | null> => {
            const raw = await api.getSavedLayout(project.id, 'runs');
            if (raw.payload) {
              return {
                id: raw.id,
                revision: raw.revision,
                updated_at: raw.updated_at,
                generated: raw.generated,
                payload: raw.payload,
                new_metrics: initialRunsLayout?.new_metrics ?? [],
                missing_metrics: initialRunsLayout?.missing_metrics ?? [],
              };
            }
            return api.getLayout(project.id, 'runs');
          };
          const base = await readBase();
          if (!base) return;
          const nextPayload: LayoutRecord['payload'] = { ...base.payload, ...patch };
          let expected = base.revision;
          let candidate = nextPayload;
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              const receipt = await api.commitLayout(project.id, 'runs', {
                expected_revision: expected,
                payload: candidate,
              });
              onSyncRunsLayout?.({
                ...base,
                revision: receipt.revision,
                updated_at: receipt.updated_at,
                generated: receipt.generated,
                payload: receipt.payload,
              });
              return;
            } catch (err) {
              if (err instanceof ApiError && err.status === 409 && attempt === 0) {
                const latest = await readBase();
                if (!latest) return;
                const resolution = reconcileLayoutConflict(base.payload, candidate, latest.payload);
                if (resolution.status === 'already_committed') {
                  onSyncRunsLayout?.(latest);
                  return;
                }
                if (resolution.status === 'merged') {
                  expected = latest.revision;
                  candidate = resolution.payload;
                  continue;
                }
                // Same-field conflict from sidebar edit: abort without clobbering remote edits.
                return;
              }
              throw err;
            }
          }
        });
      } catch {
        // Best-effort sync when edited from Rollouts tab
      }
    },
    [api, project.id, initialRunsLayout, onSyncRunsLayout],
  );

  const handleChangeWorkingSetIds = useCallback(
    (next: Set<string> | null) => {
      if (activeGroupId) {
        onSelectGroup(null);
      }
      setWorkingSetIds(next);
      // If user explicitly enters a Working Set whose runs all currently have Eyes off,
      // turn their Eyes on so they immediately see the chosen runs' sections/charts.
      if (next && next.size > 0) {
        setSelectedRunIds(prev => {
          let anyVisible = false;
          for (const id of next) {
            if (prev.has(id)) {
              anyVisible = true;
              break;
            }
          }
          if (anyVisible) return prev;
          const merged = new Set(prev);
          for (const id of next) merged.add(id);
          return merged;
        });
      }
    },
    [activeGroupId, onSelectGroup],
  );

  // Toggling an individual run stays inside the active group filter!
  const handleToggleRun = useCallback((id: string) => {
    setSelectedRunIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleChangeRunColorFromRollouts = useCallback(
    (runId: string, color: string | null) => {
      const next = { ...customRunColors };
      if (!color) delete next[runId];
      else next[runId] = color;
      onSyncCustomRunColors(next);
      void persistSidebarPatch({ run_colors: next });
    },
    [customRunColors, onSyncCustomRunColors, persistSidebarPatch],
  );

  const handleTogglePinRunFromRollouts = useCallback(
    (runId: string) => {
      setPinnedRunIds(prev => {
        const next = new Set(prev);
        if (next.has(runId)) next.delete(runId);
        else next.add(runId);
        void persistSidebarPatch({ pinned_runs: [...next] });
        return next;
      });
    },
    [persistSidebarPatch],
  );

  const handleChangeRunGroupByFromRollouts = useCallback(
    (field: string) => {
      userTouchedGroupByRef.current = true;
      setRunGroupBy(field);
      void persistSidebarPatch({ group_by: field });
    },
    [persistSidebarPatch],
  );

  const railItems: { id: WorkspaceTab; label: string; icon: typeof LineChart }[] = [
    { id: 'metrics', label: t('ws.metrics'), icon: LineChart },
    { id: 'rollouts', label: t('ws.rollouts'), icon: MessageSquareText },
    { id: 'artifacts', label: t('ws.artifacts'), icon: Package },
  ];

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Compact Collapsible Left Workspace Rail (default collapsed, tight width when expanded) */}
      {!focus && (
      <nav
        aria-label={t('ws.railLabel')}
        className={cn(
          'flex shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] transition-[width] duration-150 select-none',
          railCollapsed ? 'w-11' : 'w-[116px]',
        )}
      >
        <div className={cn(
          'flex h-10 shrink-0 items-center border-b border-[var(--border-subtle)] px-1.5',
          railCollapsed ? 'justify-center' : 'justify-end',
        )}>
          <button
            type="button"
            onClick={() => setRailCollapsed(v => !v)}
            className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
            title={railCollapsed ? t('ws.expandRail') : t('ws.collapseRail')}
            aria-label={railCollapsed ? t('ws.expandRail') : t('ws.collapseRail')}
          >
            {railCollapsed
              ? <ChevronsRight className="h-4 w-4" strokeWidth={1.65} />
              : <ChevronsLeft className="h-4 w-4" strokeWidth={1.65} />}
          </button>
        </div>

        <div className="flex flex-col gap-0.5 p-1">
          {railItems.map(item => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onChangeTab(item.id, item.id === 'artifacts' ? artifactTab : undefined)}
                title={item.label}
                aria-label={item.label}
                className={cn(
                  'flex items-center rounded-lg py-2 text-xs transition-colors cursor-pointer',
                  railCollapsed ? 'justify-center px-0' : 'gap-2 px-2.5',
                  active
                    ? 'bg-[var(--bg-subtle)] font-medium text-[var(--ink-primary)]'
                    : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                )}
              >
                <Icon className={cn('h-4 w-4 shrink-0', active ? 'text-[var(--accent)]' : 'text-[var(--ink-muted)]')} strokeWidth={1.65} />
                {!railCollapsed && <span className="truncate">{item.label}</span>}
              </button>
            );
          })}

          <div className="mt-1 border-t border-[var(--border-subtle)] pt-1">
            <Popover open={plusOpen} onOpenChange={setPlusOpen}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  title={t('ws.quickAdd')}
                  aria-label={t('ws.quickAdd')}
                  className={cn(
                    'flex w-full items-center rounded-lg border border-dashed border-[var(--border-default)] py-1.5 text-xs text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer',
                    railCollapsed ? 'justify-center px-0' : 'justify-center gap-1 px-2',
                  )}
                >
                  <Plus className="h-3.5 w-3.5 shrink-0" strokeWidth={1.7} />
                  {!railCollapsed && <span>{t('ws.addAction')}</span>}
                </button>
              </PopoverTrigger>
              <PopoverContent side="right" align="start" className="w-60 space-y-1 p-1.5 text-xs">
                <div className="px-2 py-1 text-xs font-medium text-[var(--ink-muted)]">
                  {t('ws.quickAdd')}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setPlusOpen(false);
                    onChangeTab('metrics');
                    setAddPanelSignal(s => s + 1);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                  <div>
                    <div className="font-medium text-[var(--ink-primary)]">{t('ws.customPanel')}</div>
                    <div className="text-xs text-[var(--ink-muted)]">{t('ws.customPanelSub')}</div>
                  </div>
                </button>
                <button
                  type="button"
                  disabled={runs.length < 2}
                  onClick={() => {
                    setPlusOpen(false);
                    onChangeTab('metrics');
                    setCompareSignal(s => s + 1);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-[var(--bg-hover)] disabled:opacity-45 cursor-pointer"
                >
                  <GitCompare className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                  <div>
                    <div className="font-medium text-[var(--ink-primary)]">{t('ws.compareRuns')}</div>
                    <div className="text-xs text-[var(--ink-muted)]">{t('ws.compareRunsSub')}</div>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPlusOpen(false);
                    onChangeTab('artifacts', 'lineage');
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-[var(--bg-hover)] cursor-pointer"
                >
                  <GitBranch className="h-3.5 w-3.5 text-[var(--ink-secondary)]" />
                  <div>
                    <div className="font-medium text-[var(--ink-primary)]">{t('ws.artifactLineage')}</div>
                    <div className="text-xs text-[var(--ink-muted)]">{t('ws.artifactLineageSub')}</div>
                  </div>
                </button>
              </PopoverContent>
            </Popover>
          </div>
        </div>
      </nav>
      )}

      {/* Active Workspace Sub-view */}
      <div className="flex min-w-0 flex-1 overflow-hidden">
        <Suspense fallback={<div className="p-5 text-xs text-[var(--ink-muted)]" role="status">{t('common.loading')}</div>}>
          {activeTab === 'metrics' ? (
            <RunsView
              api={api}
              projectId={project.id}
              runs={runs}
              groups={groups}
              catalog={catalog}
              initialLayout={initialRunsLayout}
              initialLayoutLoading={initialRunsLayoutLoading}
              onSyncLayout={onSyncRunsLayout}
              revision={revision}
              metricsRevision={metricsRevision}
              liveRunRevisions={liveRunRevisions}
              theme={theme}
              activeGroupId={activeGroupId}
              workingSetIds={workingSetIds}
              onChangeWorkingSetIds={handleChangeWorkingSetIds}
              selectedRunIds={selectedRunIds}
              onSetSelectedRunIds={setSelectedRunIds}
              onToggleRun={handleToggleRun}
              runColorMap={effectiveRunColorMap}
              groupColorMap={groupColorMap}
              customRunColors={customRunColors}
              onSyncCustomRunColors={onSyncCustomRunColors}
              pinnedRunIds={pinnedRunIds}
              onSyncPinnedRunIds={setPinnedRunIds}
              runGroupBy={runGroupBy}
              onSyncRunGroupBy={field => {
                userTouchedGroupByRef.current = true;
                setRunGroupBy(field);
              }}
              sidebarWidth={sidebarWidth}
              onChangeSidebarWidth={setSidebarWidth}
              onSelectGroup={onSelectGroup}
              onInspectRun={onInspectRun}
              onOpenRunPage={onOpenRunPage}
              onOpenRunRollouts={onOpenRunRollouts}
              onOpenRolloutsAt={onOpenRolloutsAt}
              onGroupsChanged={onGroupsChanged}
              openAddPanelSignal={addPanelSignal}
              openCompareSignal={compareSignal}
              focus={focus}
            />
          ) : activeTab === 'rollouts' ? (
            <RolloutsView
              api={api}
              projectId={project.id}
              runs={runs}
              groups={groups}
              catalog={catalog}
              revision={revision}
              episodesRevision={episodesRevision}
              theme={theme}
              activeGroupId={activeGroupId}
              workingSetIds={workingSetIds}
              onChangeWorkingSetIds={handleChangeWorkingSetIds}
              selectedRunIds={selectedRunIds}
              onSetSelectedRunIds={setSelectedRunIds}
              onToggleRun={handleToggleRun}
              runColorMap={effectiveRunColorMap}
              groupColorMap={groupColorMap}
              customRunColors={customRunColors}
              onChangeRunColor={handleChangeRunColorFromRollouts}
              pinnedRunIds={pinnedRunIds}
              onTogglePinRun={handleTogglePinRunFromRollouts}
              runGroupBy={runGroupBy}
              onChangeRunGroupBy={handleChangeRunGroupByFromRollouts}
              sidebarWidth={sidebarWidth}
              onChangeSidebarWidth={setSidebarWidth}
              initialRunId={episodeFilter.runId}
              initialStep={episodeFilter.step}
              initialEpisodeId={episodeFilter.episodeId}
              initialRolloutTab={episodeFilter.rolloutTab}
              onSelectGroup={onSelectGroup}
              onGroupsChanged={onGroupsChanged}
              onInspectRun={onInspectRun}
            />
          ) : (
            <ArtifactsView
              api={api}
              project={project}
              runs={runs}
              runColorMap={effectiveRunColorMap}
              revision={artifactsRevision}
              activeTab={artifactTab}
              onChangeTab={next => onChangeTab('artifacts', next)}
              onInspectRun={onInspectRun}
              onVisLink={onVisLink}
            />
          )}
        </Suspense>
      </div>
    </div>
  );
}
