import { lazy, Suspense, useState } from 'react';
import {
  ChevronsLeft, ChevronsRight, GitBranch, GitCompare, LineChart,
  MessageSquareText, Package, Plus, Sparkles,
} from 'lucide-react';
import type { Api, EpisodeDetail, Metric, Project, Run, RunGroup, XAxis } from '../../lib/api';
import type { ArtifactSubTab, WorkspaceTab } from '../../lib/liveRoute';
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
  groups: RunGroup[];
  catalog: Metric[];
  revision: number;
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
  onOpenResearch: (metricKey: string, runIds: string[], opts: { xAxis: XAxis; smooth: number; range: [number, number] | null }) => void;
  onCollaborateRollout?: (detail: EpisodeDetail, runLabel: string) => void;
  onVisLink: (href: string) => void;
}

export function WorkspaceView({
  api,
  project,
  runs,
  groups,
  catalog,
  revision,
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
  onOpenResearch,
  onCollaborateRollout,
  onVisLink,
}: WorkspaceViewProps) {
  const { t } = useI18n();
  // Default collapsed for generous horizontal canvas space
  const [railCollapsed, setRailCollapsed] = useState(true);
  const [plusOpen, setPlusOpen] = useState(false);
  const [addPanelSignal, setAddPanelSignal] = useState(0);
  const [compareSignal, setCompareSignal] = useState(0);

  const railItems: { id: WorkspaceTab; label: string; icon: typeof LineChart }[] = [
    { id: 'metrics', label: t('ws.metrics'), icon: LineChart },
    { id: 'rollouts', label: t('ws.rollouts'), icon: MessageSquareText },
    { id: 'artifacts', label: t('ws.artifacts'), icon: Package },
  ];

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Compact Collapsible Left Workspace Rail (default collapsed, tight width when expanded) */}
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
              revision={revision}
              theme={theme}
              activeGroupId={activeGroupId}
              onSelectGroup={onSelectGroup}
              onInspectRun={onInspectRun}
              onOpenRunPage={onOpenRunPage}
              onOpenRunRollouts={onOpenRunRollouts}
              onOpenRolloutsAt={onOpenRolloutsAt}
              onGroupsChanged={onGroupsChanged}
              openAddPanelSignal={addPanelSignal}
              openCompareSignal={compareSignal}
              onOpenResearch={onOpenResearch}
            />
          ) : activeTab === 'rollouts' ? (
            <RolloutsView
              api={api}
              projectId={project.id}
              runs={runs}
              groups={groups}
              catalog={catalog}
              revision={revision}
              theme={theme}
              activeGroupId={activeGroupId}
              initialRunId={episodeFilter.runId}
              initialStep={episodeFilter.step}
              initialEpisodeId={episodeFilter.episodeId}
              initialRolloutTab={episodeFilter.rolloutTab}
              onSelectGroup={onSelectGroup}
              onGroupsChanged={onGroupsChanged}
              onInspectRun={onInspectRun}
              onCollaborateRollout={onCollaborateRollout}
            />
          ) : (
            <ArtifactsView
              api={api}
              project={project}
              runs={runs}
              revision={revision}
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
