import { lazy, Suspense, useState } from 'react';
import {
  ChevronsLeft, ChevronsRight, GitBranch, GitCompare, LineChart,
  MessageSquareText, Package, Plus, Sparkles,
} from 'lucide-react';
import type { Api, Metric, Project, Run, RunGroup, XAxis } from '../../lib/api';
import type { ArtifactSubTab, WorkspaceTab } from '../../lib/liveRoute';
import { cn } from '../../lib/cn';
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
  episodeFilter: { runId?: string | null; step?: number | null; episodeId?: string | null };
  onChangeTab: (tab: WorkspaceTab, artifactTab?: ArtifactSubTab) => void;
  onSelectGroup: (groupId: string | null) => void;
  onInspectRun: (runId: string) => void;
  onOpenRunPage: (runId: string) => void;
  onOpenRunRollouts: (runId: string) => void;
  onGroupsChanged: () => void;
  onOpenResearch: (metricKey: string, runIds: string[], opts: { xAxis: XAxis; smooth: number; range: [number, number] | null }) => void;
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
  onGroupsChanged,
  onOpenResearch,
  onVisLink,
}: WorkspaceViewProps) {
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  const [addPanelSignal, setAddPanelSignal] = useState(0);
  const [compareSignal, setCompareSignal] = useState(0);

  const railItems: { id: WorkspaceTab; label: string; icon: typeof LineChart; hint: string }[] = [
    { id: 'metrics', label: 'metrics', icon: LineChart, hint: 'Metrics & Runs 图表工作区' },
    { id: 'rollouts', label: 'rollouts', icon: MessageSquareText, hint: 'LLM Rollouts 对话与 Token 流' },
    { id: 'artifacts', label: 'artifacts', icon: Package, hint: 'Model / Dataset / Lineage / Code' },
  ];

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Sketch 3 Left Collapsible Workspace Rail (<<< | metrics | rollouts | artifacts | +) */}
      <nav
        aria-label="Workspace 子导航"
        className={cn(
          'flex shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] transition-[width] duration-150 select-none',
          railCollapsed ? 'w-12' : 'w-[144px]',
        )}
      >
        {/* Top <<< Collapse Toggle Row */}
        <div className={cn(
          'flex h-11 shrink-0 items-center border-b border-[var(--border-subtle)] px-2',
          railCollapsed ? 'justify-center' : 'justify-between pl-3',
        )}>
          {!railCollapsed && (
            <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
              Workspace
            </span>
          )}
          <button
            type="button"
            onClick={() => setRailCollapsed(v => !v)}
            className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
            title={railCollapsed ? '展开 Workspace 侧栏' : '收起 Workspace 侧栏'}
            aria-label={railCollapsed ? '展开 Workspace 侧栏' : '收起 Workspace 侧栏'}
          >
            {railCollapsed
              ? <ChevronsRight className="h-4 w-4" strokeWidth={1.65} />
              : <ChevronsLeft className="h-4 w-4" strokeWidth={1.65} />}
          </button>
        </div>

        {/* Main Rail Items: metrics, rollouts, artifacts */}
        <div className="flex flex-col gap-1 p-1.5">
          {railItems.map(item => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onChangeTab(item.id, item.id === 'artifacts' ? artifactTab : undefined)}
                title={item.hint}
                className={cn(
                  'flex items-center rounded-xl py-2.5 text-[13px] transition-colors cursor-pointer',
                  railCollapsed ? 'justify-center px-0' : 'gap-2.5 px-3',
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

          {/* Sketch 3 "+" Action Slot */}
          <div className="mt-1 border-t border-[var(--border-subtle)] pt-1.5">
            <Popover open={plusOpen} onOpenChange={setPlusOpen}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  title="新建面板或快捷操作"
                  aria-label="添加工作区面板或视图"
                  className={cn(
                    'flex w-full items-center rounded-xl border border-dashed border-[var(--border-default)] py-2 text-xs text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer',
                    railCollapsed ? 'justify-center px-0' : 'justify-center gap-1.5 px-2.5',
                  )}
                >
                  <Plus className="h-4 w-4 shrink-0" strokeWidth={1.7} />
                  {!railCollapsed && <span>添加</span>}
                </button>
              </PopoverTrigger>
              <PopoverContent side="right" align="start" className="w-60 space-y-1 p-1.5 text-xs">
                <div className="px-2 py-1 text-[11px] font-medium text-[var(--ink-muted)]">
                  快捷添加 / 扩展视图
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
                    <div className="font-medium text-[var(--ink-primary)]">自定义图表 Panel</div>
                    <div className="text-[11px] text-[var(--ink-muted)]">折线 / 散点 / 柱状 / 平行坐标</div>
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
                    <div className="font-medium text-[var(--ink-primary)]">对比两个 Run</div>
                    <div className="text-[11px] text-[var(--ink-muted)]">Config / 指标差 / 代码 Diff</div>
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
                    <div className="font-medium text-[var(--ink-primary)]">查看 Artifact 血缘</div>
                    <div className="text-[11px] text-[var(--ink-muted)]">Dataset → Run → Model</div>
                  </div>
                </button>
              </PopoverContent>
            </Popover>
          </div>
        </div>
      </nav>

      {/* Active Workspace Sub-view */}
      <div className="flex min-w-0 flex-1 overflow-hidden">
        <Suspense fallback={<div className="p-5 text-xs text-[var(--ink-muted)]" role="status">正在加载 Workspace…</div>}>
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
              baselineRun={project.baseline_run}
              onSelectGroup={onSelectGroup}
              onInspectRun={onInspectRun}
              onOpenRunPage={onOpenRunPage}
              onOpenRunRollouts={onOpenRunRollouts}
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
              revision={revision}
              initialRunId={episodeFilter.runId}
              initialStep={episodeFilter.step}
              initialEpisodeId={episodeFilter.episodeId}
              onInspectRun={onInspectRun}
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
