import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Api, ApiError, type ConnectionStatus, type IdeaSnapshot, type Metric,
  type NoteProposal, type PageRecord, type Project, type ProjectPatchRequest,
  type Run, type RunGroup, type XAxis,
} from '../../lib/api';
import { liveHref, parseLiveRoute, type LiveRoute, type LiveSection } from '../../lib/liveRoute';
import { buildThoughtBlocks } from '../../lib/thoughtBlocks';
import { runColor } from '../../lib/colors';
import { TooltipProvider } from '../../components/ui/tooltip';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { TopBar } from './TopBar';
import { FrontPage } from './FrontPage';
import { OverviewView } from '../overview/OverviewView';
import { RunsView } from '../runs/RunsView';
import { RunDetailPeek } from '../runs/RunDetailPeek';
import { ResearchView } from '../research/ResearchView';
import { IdeaView } from '../idea/IdeaView';
import { HistoryView } from '../history/HistoryView';

interface ClosedConflictState {
  metricKey: string;
  runIds: string[];
  opts: { xAxis: XAxis; smooth: number; range: [number, number] | null };
}

export function NotebookApp() {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [token, setToken] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [route, setRoute] = useState<LiveRoute>(() => parseLiveRoute(window.location.hash));
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('connecting');

  // Data state (100% live from backend API)
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [projectsError, setProjectsError] = useState<string | null>(null);

  const [runs, setRuns] = useState<Run[]>([]);
  const [groups, setGroups] = useState<RunGroup[]>([]);
  const [catalog, setCatalog] = useState<Metric[]>([]);
  const [pages, setPages] = useState<PageRecord[]>([]);
  const [ideaSnapshot, setIdeaSnapshot] = useState<IdeaSnapshot | null>(null);
  const [proposals, setProposals] = useState<NoteProposal[]>([]);
  const [revision, setRevision] = useState(0);

  // Cross-view UI state
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [inspectRunId, setInspectRunId] = useState<string | null>(null);
  const [historyBusyId, setHistoryBusyId] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [closedConflict, setClosedConflict] = useState<ClosedConflictState | null>(null);

  const api = useMemo(() => new Api(token), [token]);

  // Apply theme to root element (memory-only, zero localStorage)
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  // Sync browser hash navigation
  useEffect(() => {
    const onHash = () => setRoute(parseLiveRoute(window.location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const navigateHash = useCallback((project: string, page: LiveSection, pageId?: string) => {
    const nextHash = project ? liveHref(project, page, pageId) : '#/';
    if (window.location.hash !== nextHash) {
      window.location.hash = nextHash;
    } else {
      setRoute(parseLiveRoute(nextHash));
    }
  }, []);

  // Load projects list
  const loadProjects = useCallback(async (signal?: AbortSignal) => {
    setProjectsLoading(true);
    try {
      const list = await api.projects(signal);
      setProjects(list);
      setProjectsError(null);
      setAuthError(null);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setConnectionStatus('unauthorized');
        setAuthError('服务需要有效的 Service Token 才能读取数据。');
      } else {
        setProjectsError(err instanceof Error ? err.message : '无法加载项目列表');
      }
    } finally {
      if (!signal?.aborted) setProjectsLoading(false);
    }
  }, [api]);

  useEffect(() => {
    const ctrl = new AbortController();
    void loadProjects(ctrl.signal);
    return () => ctrl.abort();
  }, [loadProjects]);

  const activeProject = useMemo(
    () => (route.project ? projects.find(p => p.id === route.project) ?? { id: route.project, last_opened_at: null } : null),
    [projects, route.project],
  );

  // Load all project-scoped data (runs, groups, catalog, pages, ideas, proposals)
  const loadProjectData = useCallback(async (projectId: string, signal?: AbortSignal) => {
    try {
      const [runList, groupList, metricCatalog, pageList, ideaData, proposalList] = await Promise.all([
        api.runs(projectId, signal),
        api.groups(projectId, signal).catch(() => [] as RunGroup[]),
        api.catalog(projectId, signal),
        api.pages(projectId, signal),
        api.ideas(projectId, signal).catch(() => null),
        api.noteChanges(projectId).catch(() => [] as NoteProposal[]),
      ]);
      if (signal?.aborted) return;
      setRuns(runList);
      setGroups(groupList);
      setCatalog(metricCatalog);
      setPages(pageList);
      setIdeaSnapshot(ideaData);
      setProposals(proposalList);
      setRevision(r => r + 1);
      setAuthError(null);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setConnectionStatus('unauthorized');
        setAuthError('鉴权失败，请检查并输入正确的 Service Token。');
      }
    }
  }, [api]);

  // Subscribe to live WS updates for the active project
  useEffect(() => {
    if (!route.project) {
      setRuns([]);
      setGroups([]);
      setCatalog([]);
      setPages([]);
      setIdeaSnapshot(null);
      setProposals([]);
      return;
    }
    const projectId = route.project;
    let ctrl = new AbortController();
    const refresh = () => {
      ctrl.abort();
      ctrl = new AbortController();
      void loadProjectData(projectId, ctrl.signal);
    };
    refresh();
    const unsub = api.subscribe(
      projectId,
      refresh,
      status => {
        setConnectionStatus(status);
        if (status === 'unauthorized') setAuthError('Live 鉴权失败，请输入 Service Token。');
        else if (status === 'live') setAuthError(null);
      },
    );
    return () => {
      ctrl.abort();
      unsub();
    };
  }, [api, route.project, loadProjectData]);

  const openPages = useMemo(
    () => pages.filter(p => p.status === 'open').sort((a, b) => a.position - b.position),
    [pages],
  );
  const closedPages = useMemo(
    () => pages.filter(p => p.status === 'closed').sort((a, b) => (b.closed_at ?? 0) - (a.closed_at ?? 0)),
    [pages],
  );

  // Symphony review counter for subtle Idea badge
  const reviewCount = useMemo(() => {
    const blocks = buildThoughtBlocks(ideaSnapshot?.cards ?? [], proposals);
    const reviewBlocks = blocks.filter(b => b.stage === 'review').length;
    const standalonePending = proposals.filter(
      p => p.status === 'proposed' && !blocks.some(b => b.card.path === p.path),
    ).length;
    return reviewBlocks + standalonePending;
  }, [ideaSnapshot, proposals]);

  async function handleSelectProject(id: string) {
    setActiveGroupId(null);
    try {
      await api.openProject(id);
    } catch { /* Non-blocking last_opened tracking */ }
    navigateHash(id, 'runs');
    void loadProjects();
  }

  async function handleCreateProject(payload: { id: string; brief?: string; repo?: string; primary_metric?: string; target?: number | null }) {
    const created = await api.createProject(payload);
    await loadProjects();
    navigateHash(created.id, 'overview');
  }

  async function handleSaveProject(patch: ProjectPatchRequest) {
    if (!route.project) return;
    await api.updateProject(route.project, patch);
    await loadProjects();
  }

  async function handleOpenResearch(
    metricKey: string,
    runIds: string[],
    opts: { xAxis: XAxis; smooth: number; range: [number, number] | null },
    choice?: 'restore' | 'new',
  ) {
    if (!route.project) return;
    try {
      const opened = await api.openPage(route.project, {
        metric_key: metricKey,
        run_ids: runIds,
        ...(choice ? { choice } : {}),
        view: { x_axis: opts.xAxis, smooth: opts.smooth, selection: opts.range },
      });
      setClosedConflict(null);
      setPages(prev => [opened, ...prev.filter(p => p.id !== opened.id)]);
      navigateHash(route.project, 'research', opened.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && !choice) {
        setClosedConflict({ metricKey, runIds, opts });
        return;
      }
      setHistoryError(err instanceof Error ? err.message : '无法打开研究页');
    }
  }

  async function handleClosePage(page: PageRecord) {
    if (!route.project) return;
    try {
      const closed = await api.patchPage(route.project, page.id, {
        expected_revision: page.revision,
        status: 'closed',
      });
      setPages(prev => prev.map(p => (p.id === closed.id ? closed : p)));
      if (route.page === 'research' && route.pageId === page.id) {
        navigateHash(route.project, 'runs');
      }
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : '关闭页面失败');
    }
  }

  async function handleRestoreHistory(page: PageRecord) {
    if (!route.project) return;
    setHistoryBusyId(page.id);
    setHistoryError(null);
    try {
      const restored = await api.patchPage(route.project, page.id, {
        expected_revision: page.revision,
        status: 'open',
      });
      setPages(prev => prev.map(p => (p.id === restored.id ? restored : p)));
      navigateHash(route.project, 'research', restored.id);
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : '恢复页面失败');
    } finally {
      setHistoryBusyId(null);
    }
  }

  async function handleDeleteHistory(page: PageRecord) {
    if (!route.project) return;
    setHistoryBusyId(page.id);
    setHistoryError(null);
    try {
      await api.deletePage(route.project, page.id);
      setPages(prev => prev.filter(p => p.id !== page.id));
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : '移除历史失败');
    } finally {
      setHistoryBusyId(null);
    }
  }

  function handleVisLink(href: string) {
    if (!route.project) return;
    let decoded = href;
    try { decoded = decodeURI(href); } catch { /* keep raw */ }

    const runMetric = decoded.match(/^vis:\/\/[^/]+\/run\/([^/]+)\/metric\/(.+?)(?:@(-?\d+(?:\.\d+)?)\.\.(-?\d+(?:\.\d+)?))?$/);
    if (runMetric) {
      const range: [number, number] | null = runMetric[3] && runMetric[4] ? [Number(runMetric[3]), Number(runMetric[4])] : null;
      void handleOpenResearch(runMetric[2], [decodeURIComponent(runMetric[1])], { xAxis: 'defined', smooth: 0, range });
      return;
    }

    const groupMetric = decoded.match(/^vis:\/\/[^/]+\/group\/([^/]+)\/metric\/(.+?)(?:@(-?\d+(?:\.\d+)?)\.\.(-?\d+(?:\.\d+)?))?$/);
    if (groupMetric) {
      const grp = groups.find(g => g.id === decodeURIComponent(groupMetric[1]));
      const targetRuns = grp?.runs.length ? grp.runs : runs.slice(0, 4).map(r => r.id);
      const range: [number, number] | null = groupMetric[3] && groupMetric[4] ? [Number(groupMetric[3]), Number(groupMetric[4])] : null;
      if (targetRuns.length > 0) {
        void handleOpenResearch(groupMetric[2], targetRuns, { xAxis: 'defined', smooth: 0, range });
      }
      return;
    }

    const metricOnly = decoded.match(/^vis:\/\/[^/]+\/metric\/(.+?)(?:@(-?\d+(?:\.\d+)?)\.\.(-?\d+(?:\.\d+)?))?$/);
    if (metricOnly) {
      const targetRuns = runs.slice(0, 4).map(r => r.id);
      const range: [number, number] | null = metricOnly[2] && metricOnly[3] ? [Number(metricOnly[2]), Number(metricOnly[3])] : null;
      if (targetRuns.length > 0) {
        void handleOpenResearch(metricOnly[1], targetRuns, { xAxis: 'defined', smooth: 0, range });
      }
      return;
    }

    const runOnly = decoded.match(/^vis:\/\/[^/]+\/run\/([^/]+)$/);
    if (runOnly) {
      setInspectRunId(decodeURIComponent(runOnly[1]));
      return;
    }

    const groupOnly = decoded.match(/^vis:\/\/[^/]+\/group\/([^/]+)$/);
    if (groupOnly) {
      setActiveGroupId(decodeURIComponent(groupOnly[1]));
      navigateHash(route.project, 'runs');
    }
  }

  const inspectRunColor = useMemo(() => {
    if (!inspectRunId) return '#2563eb';
    const idx = runs.findIndex(r => r.id === inspectRunId);
    return runColor(inspectRunId, idx >= 0 ? idx : 0);
  }, [inspectRunId, runs]);

  return (
    <TooltipProvider delayDuration={250}>
      <div className="flex h-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
        <TopBar
          project={activeProject}
          projects={projects}
          activeSection={route.page}
          activePageId={route.pageId ?? null}
          openPages={openPages}
          runs={runs}
          reviewCount={reviewCount}
          connectionStatus={connectionStatus}
          token={token}
          authError={authError}
          theme={theme}
          onToggleTheme={() => setTheme(t => (t === 'light' ? 'dark' : 'light'))}
          onSelectProject={id => void handleSelectProject(id)}
          onShowAllProjects={() => navigateHash('', 'overview')}
          onNavigate={sec => route.project && navigateHash(route.project, sec)}
          onSelectPage={pageId => route.project && navigateHash(route.project, 'research', pageId)}
          onClosePage={p => void handleClosePage(p)}
          onApplyToken={nextToken => {
            setToken(nextToken);
            setAuthError(null);
          }}
          onRefresh={() => {
            void loadProjects();
            if (route.project) void loadProjectData(route.project);
          }}
        />

        <main className="flex min-h-0 flex-1 overflow-hidden">
          {!activeProject ? (
            <FrontPage
              projects={projects}
              loading={projectsLoading}
              error={projectsError ?? authError}
              onOpenProject={id => void handleSelectProject(id)}
              onCreateProject={handleCreateProject}
            />
          ) : route.page === 'overview' ? (
            <OverviewView
              project={activeProject}
              runs={runs}
              groups={groups}
              onSaveProject={handleSaveProject}
              onOpenRunsWithGroup={gid => {
                setActiveGroupId(gid);
                navigateHash(activeProject.id, 'runs');
              }}
              onInspectRun={rid => setInspectRunId(rid)}
            />
          ) : route.page === 'runs' ? (
            <RunsView
              api={api}
              projectId={activeProject.id}
              runs={runs}
              groups={groups}
              catalog={catalog}
              revision={revision}
              theme={theme}
              activeGroupId={activeGroupId}
              onSelectGroup={setActiveGroupId}
              onInspectRun={rid => setInspectRunId(rid)}
              onOpenResearch={(metricKey, runIds, opts) => void handleOpenResearch(metricKey, runIds, opts)}
            />
          ) : route.page === 'idea' ? (
            <IdeaView
              api={api}
              projectId={activeProject.id}
              snapshot={ideaSnapshot}
              proposals={proposals}
              groups={groups}
              onRefresh={() => void loadProjectData(activeProject.id)}
              onOpenGroupInRuns={gid => {
                setActiveGroupId(gid);
                navigateHash(activeProject.id, 'runs');
              }}
              onVisLink={handleVisLink}
            />
          ) : route.page === 'history' ? (
            <HistoryView
              closedPages={closedPages}
              openPages={openPages}
              busyId={historyBusyId}
              error={historyError}
              onRestore={p => void handleRestoreHistory(p)}
              onOpenExisting={pid => navigateHash(activeProject.id, 'research', pid)}
              onDelete={p => void handleDeleteHistory(p)}
            />
          ) : route.page === 'research' && route.pageId ? (
            <ResearchView
              api={api}
              projectId={activeProject.id}
              pageId={route.pageId}
              runs={runs}
              revision={revision}
              theme={theme}
              onPageUpdated={updated => setPages(prev => prev.map(p => (p.id === updated.id ? updated : p)))}
              onProposalCreated={() => void loadProjectData(activeProject.id)}
            />
          ) : null}
        </main>

        {/* Global Run Inspector Center Peek */}
        {activeProject && (
          <RunDetailPeek
            api={api}
            projectId={activeProject.id}
            runId={inspectRunId}
            color={inspectRunColor}
            onClose={() => setInspectRunId(null)}
          />
        )}

        {/* History Restore vs New Research Page Conflict Dialog (PRD Q6) */}
        <Dialog open={closedConflict !== null} onOpenChange={open => { if (!open) setClosedConflict(null); }}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>History 中已有同一研究页</DialogTitle>
              <DialogDescription>
                该指标与 Run 集合之前已研究过并保存在 History 中，选择恢复原对话还是新建独立页。
              </DialogDescription>
            </DialogHeader>
            <div className="flex justify-end gap-2 p-6">
              <Button
                variant="outline"
                onClick={() => {
                  if (!closedConflict) return;
                  void handleOpenResearch(closedConflict.metricKey, closedConflict.runIds, closedConflict.opts, 'new');
                }}
              >
                新建独立页
              </Button>
              <Button
                onClick={() => {
                  if (!closedConflict) return;
                  void handleOpenResearch(closedConflict.metricKey, closedConflict.runIds, closedConflict.opts, 'restore');
                }}
              >
                恢复原历史页
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </TooltipProvider>
  );
}
