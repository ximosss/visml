import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Api, ApiError, type ConnectionStatus, type EpisodeDetail, type IdeaSnapshot, type MaintenanceSession,
  type Metric, type NoteProposal, type PageRecord, type Project, type ProjectPatchRequest,
  type Run, type RunGroup, type XAxis,
} from '../../lib/api';
import { formatRolloutSessionTitle } from '../../lib/history';
import {
  liveHref, parseLiveRoute, resolveWorkspaceTab,
  type ArtifactSubTab, type LiveHrefOptions, type LiveRoute, type LiveSection, type WorkspaceTab,
} from '../../lib/liveRoute';
import { runColor } from '../../lib/colors';
import {
  fontScalePx, I18nProvider, translate, type FontScaleId, type Locale,
} from '../../lib/i18n';
import { TooltipProvider } from '../../components/ui/tooltip';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { NotebookErrorBoundary } from '../../components/notebook/ErrorBoundary';
import { TopBar, type StaticTabId } from './TopBar';
import { AllProjectsPage, FrontPage } from './FrontPage';
import { SettingsDialog, type SettingsTabId } from './SettingsDialog';

const OverviewView = lazy(() => import('../overview/OverviewView').then(module => ({ default: module.OverviewView })));
const WorkspaceView = lazy(() => import('../workspace/WorkspaceView').then(module => ({ default: module.WorkspaceView })));
const RunDetailPeek = lazy(() => import('../runs/RunDetailPeek').then(module => ({ default: module.RunDetailPeek })));
const RunWorkspacePage = lazy(() => import('../runs/RunDetailPeek').then(module => ({ default: module.RunWorkspacePage })));
const ResearchView = lazy(() => import('../research/ResearchView').then(module => ({ default: module.ResearchView })));
const IdeaView = lazy(() => import('../idea/IdeaView').then(module => ({ default: module.IdeaView })));
const CollabTabView = lazy(() => import('../idea/CollabTabView').then(module => ({ default: module.CollabTabView })));
const HistoryView = lazy(() => import('../history/HistoryView').then(module => ({ default: module.HistoryView })));

interface ClosedConflictState {
  project: string;
  metricKey: string;
  runIds: string[];
  opts: { xAxis: XAxis; smooth: number; range: [number, number] | null };
}

export function NotebookApp() {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [locale, setLocale] = useState<Locale>('en');
  const [fontScale, setFontScale] = useState<FontScaleId>('md');
  const [token, setToken] = useState('');
  const [session, setSession] = useState(0);
  const [authError, setAuthError] = useState<string | null>(null);
  const [route, setRoute] = useState<LiveRoute>(() => parseLiveRoute(window.location.hash));
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('connecting');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [pendingUpdates, setPendingUpdates] = useState(false);
  const autoRefreshRef = useRef(autoRefresh);
  autoRefreshRef.current = autoRefresh;
  const projectRequest = useRef<AbortController | null>(null);
  const projectScope = useRef({ projectId: '', session: 0 });
  projectScope.current = { projectId: route.project, session };
  const dirtyRef = useRef(false);

  const t = useCallback(
    (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) =>
      translate(locale, key, params),
    [locale],
  );

  // Global dialogs
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>('general');
  const [aboutOpen, setAboutOpen] = useState(false);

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
  const [maintenanceSessions, setMaintenanceSessions] = useState<MaintenanceSession[]>([]);
  const [revision, setRevision] = useState(0);

  // Cross-view UI state
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [inspectRunId, setInspectRunId] = useState<string | null>(null);
  const [openRunTabIds, setOpenRunTabIds] = useState<string[]>([]);
  const [openCollabTabIds, setOpenCollabTabIds] = useState<string[]>([]);
  const [lastWorkspaceTab, setLastWorkspaceTab] = useState<WorkspaceTab>('metrics');
  const [lastArtifactTab, setLastArtifactTab] = useState<ArtifactSubTab>('model');
  const [pendingIdeaNotePath, setPendingIdeaNotePath] = useState<string | null>(null);
  const [episodeFilter, setEpisodeFilter] = useState<{ runId?: string | null; step?: number | null; episodeId?: string | null; rolloutTab?: 'traces' | 'samples' | null }>({});
  const [resolvedModal, setResolvedModal] = useState<{ title: string; content: string } | null>(null);
  const [historyBusyId, setHistoryBusyId] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [closedConflict, setClosedConflict] = useState<ClosedConflictState | null>(null);

  const api = useMemo(() => new Api(token), [token]);

  // Apply theme & font scale to root element (memory-only, zero localStorage)
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    document.documentElement.style.setProperty('--app-font-size', `${fontScalePx(fontScale)}px`);
  }, [fontScale]);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  // Sync browser hash navigation
  useEffect(() => {
    const onHash = () => setRoute(parseLiveRoute(window.location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Track last workspace sub-tab & open dynamic tabs
  useEffect(() => {
    if (route.page === 'workspace' || route.page === 'runs' || route.page === 'episodes') {
      setLastWorkspaceTab(resolveWorkspaceTab(route));
      if (route.artifactTab) setLastArtifactTab(route.artifactTab);
    }
    if (route.page === 'run' && route.runId) {
      setOpenRunTabIds(prev => (prev.includes(route.runId!) ? prev : [...prev, route.runId!]));
    }
    if (route.page === 'collab' && route.collabId) {
      setOpenCollabTabIds(prev => (prev.includes(route.collabId!) ? prev : [...prev, route.collabId!]));
    }
  }, [route]);

  const navigateHash = useCallback((project: string, page: LiveSection, idOrOpts?: string | LiveHrefOptions) => {
    const nextHash = liveHref(project, page, idOrOpts);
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
      if (signal?.aborted) return;
      setProjects(list);
      setProjectsError(null);
      setAuthError(null);
      if (!projectScope.current.projectId && token) {
        setConnectionStatus('live');
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setConnectionStatus('unauthorized');
        setAuthError(translate(locale, 'conn.authRequiredError'));
      } else {
        setProjectsError(err instanceof Error ? err.message : 'Failed to load projects');
      }
    } finally {
      if (!signal?.aborted) setProjectsLoading(false);
    }
  }, [api, locale, token]);

  useEffect(() => {
    const ctrl = new AbortController();
    void loadProjects(ctrl.signal);
    return () => ctrl.abort();
  }, [loadProjects]);

  const activeProject = useMemo(
    () => (route.project ? projects.find(p => p.id === route.project) ?? { id: route.project, last_opened_at: null } : null),
    [projects, route.project],
  );

  function clearProjectData() {
    setRuns([]);
    setGroups([]);
    setCatalog([]);
    setPages([]);
    setIdeaSnapshot(null);
    setProposals([]);
    setMaintenanceSessions([]);
    setPendingUpdates(false);
    setInspectRunId(null);
    setOpenRunTabIds([]);
    setOpenCollabTabIds([]);
  }

  const loadProjectData = useCallback(async (projectId: string) => {
    if (projectScope.current.projectId !== projectId || projectScope.current.session !== session) return;
    projectRequest.current?.abort();
    const ctrl = new AbortController();
    projectRequest.current = ctrl;
    const { signal } = ctrl;
    const current = () => !signal.aborted && projectScope.current.session === session && projectScope.current.projectId === projectId;
    try {
      const [runList, groupList, metricCatalog, pageList] = await Promise.all([
        token ? api.runs(projectId, signal) : Promise.resolve([] as Run[]),
        api.groups(projectId, signal).catch(() => [] as RunGroup[]),
        api.catalog(projectId, signal),
        token ? api.pages(projectId, signal) : Promise.resolve([] as PageRecord[]),
      ]);
      if (!current()) return;
      setRuns(runList);
      setGroups(groupList);
      setCatalog(metricCatalog);
      setPages(pageList);
      setRevision(value => value + 1);
      setPendingUpdates(false);
      setAuthError(null);

      if (token) {
        const [ideaData, proposalList, sessionList] = await Promise.all([
          api.ideas(projectId, signal).catch(() => null),
          api.noteChanges(projectId, undefined, signal).catch(() => [] as NoteProposal[]),
          api.maintenanceSessions(projectId, signal).catch(() => [] as MaintenanceSession[]),
        ]);
        if (current()) {
          setIdeaSnapshot(ideaData);
          setProposals(proposalList);
          setMaintenanceSessions(sessionList);
        }
      }
    } catch (err) {
      if (!current()) return;
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setConnectionStatus('unauthorized');
        setAuthError(translate(locale, 'conn.authFailedError'));
      } else {
        setAuthError(err instanceof Error ? err.message : 'Failed to load project data');
      }
    } finally {
      if (projectRequest.current === ctrl) projectRequest.current = null;
    }
  }, [api, locale, session, token]);

  useEffect(() => {
    clearProjectData();
    setAuthError(null);
    if (!route.project) return;
    const projectId = route.project;
    dirtyRef.current = false;
    void loadProjectData(projectId);
    if (!token) {
      setConnectionStatus('unauthorized');
      return () => projectRequest.current?.abort();
    }

    const coalesceTimer = window.setInterval(() => {
      if (dirtyRef.current && autoRefreshRef.current && !projectRequest.current) {
        dirtyRef.current = false;
        void loadProjectData(projectId);
      }
    }, 700);

    const unsub = api.subscribe(
      projectId,
      () => {
        dirtyRef.current = true;
        if (!autoRefreshRef.current) setPendingUpdates(true);
      },
      status => {
        setConnectionStatus(status);
        if (status === 'unauthorized') setAuthError(translate(locale, 'conn.authFailedError'));
        else if (status === 'live') { setAuthError(null); dirtyRef.current = true; }
      },
    );
    return () => {
      window.clearInterval(coalesceTimer);
      projectRequest.current?.abort();
      unsub();
    };
  }, [api, locale, route.project, loadProjectData, token]);

  const openPages = useMemo(
    () => pages.filter(p => p.status === 'open').sort((a, b) => a.position - b.position),
    [pages],
  );
  const closedPages = useMemo(
    () => pages.filter(p => p.status === 'closed').sort((a, b) => (b.closed_at ?? 0) - (a.closed_at ?? 0)),
    [pages],
  );

  const openRunTabs = useMemo(() => {
    const byId = new Map(runs.map(r => [r.id, r]));
    return openRunTabIds.map(id => byId.get(id) ?? {
      id,
      name: id,
      config: {},
      status: 'unknown',
      shared: null,
      exit_code: null,
      last_step: null,
      last_timestamp: null,
      row_count: 0,
      revision: 0,
      summary: {},
      tags: [],
      notes: '',
      groups: [],
      source: '',
      provenance: {},
    });
  }, [openRunTabIds, runs]);

  const openCollabTabs = useMemo(() => {
    const byId = new Map(maintenanceSessions.map(s => [s.id, s]));
    return openCollabTabIds
      .map(id => byId.get(id))
      .filter((s): s is MaintenanceSession => Boolean(s));
  }, [openCollabTabIds, maintenanceSessions]);

  const activeCollabSession = useMemo(
    () => (route.collabId ? maintenanceSessions.find(s => s.id === route.collabId) ?? null : null),
    [maintenanceSessions, route.collabId],
  );

  async function handleSelectProject(id: string) {
    setActiveGroupId(null);
    setPendingIdeaNotePath(null);
    try {
      await api.openProject(id);
    } catch { /* Non-blocking last_opened tracking */ }
    navigateHash(id, 'overview');
    void loadProjects();
  }

  async function handleCreateProject(payload: { id: string; brief?: string; repo?: string }) {
    const created = await api.createProject(payload);
    await loadProjects();
    navigateHash(created.id, 'overview');
  }

  async function handleSaveProject(patch: ProjectPatchRequest) {
    if (!route.project) return;
    await api.updateProject(route.project, patch);
    await loadProjects();
  }

  function handleNavigateStatic(sec: StaticTabId) {
    if (!route.project) return;
    if (sec === 'workspace') {
      navigateHash(route.project, 'workspace', {
        workspaceTab: lastWorkspaceTab,
        ...(lastWorkspaceTab === 'artifacts' ? { artifactTab: lastArtifactTab } : {}),
      });
    } else {
      navigateHash(route.project, sec);
    }
  }

  function handleCloseRunTab(runId: string) {
    setOpenRunTabIds(prev => prev.filter(id => id !== runId));
    if (route.project && route.page === 'run' && route.runId === runId) {
      navigateHash(route.project, 'workspace', { workspaceTab: lastWorkspaceTab });
    }
  }

  function handleOpenCollabTab(sess: MaintenanceSession) {
    if (!route.project) return;
    setMaintenanceSessions(prev => (prev.some(s => s.id === sess.id) ? prev : [sess, ...prev]));
    setOpenCollabTabIds(prev => (prev.includes(sess.id) ? prev : [...prev, sess.id]));
    navigateHash(route.project, 'collab', sess.id);
  }

  function handleCloseCollabTab(sessionId: string) {
    setOpenCollabTabIds(prev => prev.filter(id => id !== sessionId));
    if (route.project && route.page === 'collab' && route.collabId === sessionId) {
      navigateHash(route.project, 'idea');
    }
  }

  async function handleStartCollabForPath(docPath: string, title: string) {
    if (!route.project) return;
    const existing = maintenanceSessions.find(s => s.idea_path === docPath && s.status === 'open');
    if (existing) {
      handleOpenCollabTab(existing);
      return;
    }
    try {
      const created = await api.createMaintenanceSession(route.project, {
        title: title || docPath.split('/').pop() || 'Collab',
        idea_path: docPath,
      });
      handleOpenCollabTab(created);
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : 'Failed to start collaboration');
    }
  }

  async function handleStartCollabForRollout(detail: EpisodeDetail, runLabel: string) {
    if (!route.project) return;
    const title = formatRolloutSessionTitle(detail.sample_id, detail.step, runLabel);
    const existing = maintenanceSessions.find(
      s => s.idea_path === null && s.title === title && s.status === 'open',
    );
    if (existing) {
      handleOpenCollabTab(existing);
      return;
    }
    try {
      const created = await api.createMaintenanceSession(route.project, {
        title,
        idea_path: null,
      });
      handleOpenCollabTab(created);
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : 'Failed to start rollout collaboration');
    }
  }

  async function handleOpenResearch(
    metricKey: string,
    runIds: string[],
    opts: { xAxis: XAxis; smooth: number; range: [number, number] | null },
    choice?: 'restore' | 'new',
    targetProject?: string,
  ) {
    const proj = targetProject ?? route.project;
    if (!proj) return;
    try {
      if (!token || !runIds.length) return;
      const view = { x_axis: opts.xAxis, smooth: opts.smooth, selection: opts.range, range: opts.range };
      let opened = await api.openPage(proj, { metric_key: metricKey, run_ids: runIds, ...(choice ? { choice } : {}), view });
      const nextView = { ...opened.view, ...view };
      if (JSON.stringify(nextView) !== JSON.stringify(opened.view)) {
        opened = await api.patchPage(proj, opened.id, { expected_revision: opened.revision, view: nextView });
      }
      setClosedConflict(null);
      setHistoryError(null);
      if (proj === route.project) {
        setPages(prev => [opened, ...prev.filter(p => p.id !== opened.id)]);
      }
      navigateHash(proj, 'research', opened.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.message.includes('choose new or restore') && !choice) {
        setClosedConflict({ project: proj, metricKey, runIds, opts });
        return;
      }
      setHistoryError(err instanceof Error ? err.message : 'Failed to open research page');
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
        navigateHash(route.project, 'workspace', { workspaceTab: 'metrics' });
      }
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : 'Failed to close page');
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
      setHistoryError(err instanceof Error ? err.message : 'Failed to restore page');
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
      setHistoryError(err instanceof Error ? err.message : 'Failed to delete history entry');
    } finally {
      setHistoryBusyId(null);
    }
  }

  async function handleVisLink(href: string) {
    let decoded = href;
    try { decoded = decodeURI(href); } catch { /* keep raw */ }
    try {
      const resolved = await api.resolve({ address: decoded });
      const targetProj = resolved.project;
      if (resolved.kind === 'run' && resolved.id) {
        if (targetProj !== route.project) navigateHash(targetProj, 'workspace', { workspaceTab: 'metrics' });
        setInspectRunId(resolved.id);
        return;
      }
      if (resolved.kind === 'group' && resolved.id) {
        setActiveGroupId(resolved.id);
        navigateHash(targetProj, 'workspace', { workspaceTab: 'metrics' });
        return;
      }
      if (resolved.kind === 'page' && resolved.id) {
        navigateHash(targetProj, 'research', resolved.id);
        return;
      }
      if (resolved.kind === 'episode' && resolved.id) {
        setEpisodeFilter({ runId: resolved.run_id ?? null, episodeId: resolved.id, step: null });
        navigateHash(targetProj, 'workspace', { workspaceTab: 'rollouts' });
        return;
      }
      if ((resolved.kind === 'run_metric' || resolved.kind === 'group_metric' || resolved.kind === 'metric') && resolved.metric_key) {
        let range: [number, number] | null = null;
        if (resolved.selector && /^\d+(?:\.\.\d+)?$/.test(resolved.selector)) {
          const parts = resolved.selector.split('..').map(Number);
          range = [parts[0], parts[parts.length - 1]];
        }
        let targetRuns: string[] = [];
        if (resolved.kind === 'run_metric' && resolved.id) {
          targetRuns = [resolved.id];
        } else if (resolved.kind === 'group_metric' && resolved.id) {
          const grp = groups.find(g => g.id === resolved.id);
          targetRuns = grp?.runs ?? [];
        } else {
          targetRuns = runs.slice(0, 4).map(r => r.id);
        }
        if (targetRuns.length > 0) {
          await handleOpenResearch(resolved.metric_key, targetRuns, { xAxis: 'step', smooth: 0, range }, undefined, targetProj);
          return;
        }
      }
      if (resolved.kind === 'note' || resolved.kind === 'idea') {
        if (
          resolved.kind === 'note'
          && typeof resolved.data === 'object'
          && resolved.data !== null
          && 'path' in resolved.data
          && typeof resolved.data.path === 'string'
        ) {
          setPendingIdeaNotePath(resolved.data.path);
        }
        navigateHash(targetProj, 'idea');
        return;
      }
      setResolvedModal({
        title: decoded,
        content: typeof resolved.data === 'object' && resolved.data && 'text' in resolved.data && typeof resolved.data.text === 'string'
          ? resolved.data.text
          : JSON.stringify(resolved.data, null, 2),
      });
    } catch (err) {
      setResolvedModal({
        title: decoded,
        content: err instanceof Error ? err.message : 'Unable to resolve address',
      });
    }
  }

  const inspectRunColor = useMemo(() => {
    const targetId = inspectRunId ?? route.runId;
    if (!targetId) return '#2563eb';
    const idx = runs.findIndex(r => r.id === targetId);
    return runColor(targetId, idx >= 0 ? idx : 0);
  }, [inspectRunId, route.runId, runs]);

  const isWorkspaceRoute = route.page === 'workspace' || route.page === 'runs' || route.page === 'episodes';

  return (
    <I18nProvider locale={locale} onChangeLocale={setLocale}>
      <TooltipProvider delayDuration={250}>
        <div className="flex h-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
          <TopBar
            project={activeProject}
            projects={projects}
            activeSection={route.page}
            activePageId={route.pageId ?? null}
            activeRunId={route.runId ?? null}
            activeCollabId={route.collabId ?? null}
            openPages={openPages}
            openRunTabs={openRunTabs}
            openCollabTabs={openCollabTabs}
            runs={runs}
            connectionStatus={connectionStatus}
            autoRefresh={autoRefresh}
            pendingUpdates={pendingUpdates}
            token={token}
            authError={authError}
            theme={theme}
            onToggleTheme={() => setTheme(curr => (curr === 'light' ? 'dark' : 'light'))}
            onToggleAutoRefresh={() => {
              setAutoRefresh(prev => {
                const next = !prev;
                if (next && route.project && dirtyRef.current) {
                  dirtyRef.current = false;
                  void loadProjectData(route.project);
                }
                return next;
              });
            }}
            onSelectProject={id => void handleSelectProject(id)}
            onGoHome={() => navigateHash('', 'overview')}
            onShowAllProjects={() => navigateHash('', 'projects')}
            onOpenAbout={() => setAboutOpen(true)}
            onNavigate={handleNavigateStatic}
            onSelectPage={pageId => route.project && navigateHash(route.project, 'research', pageId)}
            onClosePage={p => void handleClosePage(p)}
            onSelectRunTab={rid => route.project && navigateHash(route.project, 'run', rid)}
            onCloseRunTab={handleCloseRunTab}
            onSelectCollabTab={sid => route.project && navigateHash(route.project, 'collab', sid)}
            onCloseCollabTab={handleCloseCollabTab}
            onOpenSettings={tab => {
              setSettingsTab(tab ?? 'general');
              setSettingsOpen(true);
            }}
            onApplyToken={nextToken => {
              projectRequest.current?.abort();
              clearProjectData();
              setSession(value => value + 1);
              setToken(nextToken);
              setAuthError(null);
            }}
            onRefresh={() => {
              void loadProjects();
              if (route.project) void loadProjectData(route.project);
            }}
          />

          <Suspense fallback={<div className="p-5 text-xs text-[var(--ink-muted)]" role="status">{t('common.loading')}</div>}>
            <main className="flex min-h-0 flex-1 overflow-hidden">
              <NotebookErrorBoundary key={JSON.stringify([route.project, session])}>
                {!activeProject ? (
                  route.page === 'projects' ? (
                    <AllProjectsPage
                      projects={projects}
                      loading={projectsLoading}
                      error={projectsError ?? authError}
                      onOpenProject={id => void handleSelectProject(id)}
                    />
                  ) : (
                    <FrontPage
                      projects={projects}
                      loading={projectsLoading}
                      error={projectsError ?? authError}
                      onOpenProject={id => void handleSelectProject(id)}
                      onShowAllProjects={() => navigateHash('', 'projects')}
                      onCreateProject={handleCreateProject}
                      onRefresh={() => void loadProjects()}
                    />
                  )
                ) : route.page === 'overview' ? (
                  <OverviewView
                    api={api}
                    project={activeProject}
                    runs={runs}
                    groups={groups}
                    catalog={catalog}
                    ideaSnapshot={ideaSnapshot}
                    proposals={proposals}
                    revision={revision}
                    onSaveProject={handleSaveProject}
                    onRefresh={() => void loadProjectData(activeProject.id)}
                    onOpenWorkspaceMetrics={gid => {
                      setActiveGroupId(gid);
                      navigateHash(activeProject.id, 'workspace', { workspaceTab: 'metrics' });
                    }}
                    onOpenWorkspaceArtifacts={subTab => {
                      navigateHash(activeProject.id, 'workspace', { workspaceTab: 'artifacts', artifactTab: subTab });
                    }}
                    onOpenIdea={() => navigateHash(activeProject.id, 'idea')}
                    onOpenIdeaNote={notePath => {
                      setPendingIdeaNotePath(notePath);
                      navigateHash(activeProject.id, 'idea');
                    }}
                    onInspectRun={rid => setInspectRunId(rid)}
                    onOpenRunPage={rid => navigateHash(activeProject.id, 'run', rid)}
                    onVisLink={href => void handleVisLink(href)}
                  />
                ) : isWorkspaceRoute ? (
                  <WorkspaceView
                    api={api}
                    project={activeProject}
                    runs={runs}
                    groups={groups}
                    catalog={catalog}
                    revision={revision}
                    theme={theme}
                    activeTab={resolveWorkspaceTab(route)}
                    artifactTab={route.artifactTab ?? lastArtifactTab}
                    activeGroupId={activeGroupId}
                    episodeFilter={episodeFilter}
                    onChangeTab={(tab, artTab) => {
                      navigateHash(activeProject.id, 'workspace', {
                        workspaceTab: tab,
                        ...(tab === 'artifacts' ? { artifactTab: artTab ?? lastArtifactTab } : {}),
                      });
                    }}
                    onSelectGroup={setActiveGroupId}
                    onInspectRun={rid => setInspectRunId(rid)}
                    onOpenRunPage={rid => navigateHash(activeProject.id, 'run', rid)}
                    onOpenRunRollouts={rid => {
                      setEpisodeFilter({ runId: rid, step: null, episodeId: null, rolloutTab: null });
                      navigateHash(activeProject.id, 'workspace', { workspaceTab: 'rollouts' });
                    }}
                    onOpenRolloutsAt={opts => {
                      setEpisodeFilter({
                        runId: opts.runId ?? null,
                        step: opts.step ?? null,
                        episodeId: null,
                        rolloutTab: opts.rolloutTab ?? null,
                      });
                      navigateHash(activeProject.id, 'workspace', { workspaceTab: 'rollouts' });
                    }}
                    onGroupsChanged={() => void loadProjectData(activeProject.id)}
                    onOpenResearch={(metricKey, runIds, opts) => void handleOpenResearch(metricKey, runIds, opts)}
                    onCollaborateRollout={(detail, label) => void handleStartCollabForRollout(detail, label)}
                    onVisLink={href => void handleVisLink(href)}
                  />
                ) : route.page === 'run' && route.runId ? (
                  <RunWorkspacePage
                    api={api}
                    projectId={activeProject.id}
                    key={route.runId}
                    runId={route.runId}
                    color={inspectRunColor}
                    catalog={catalog}
                    revision={revision}
                    theme={theme}
                    onBackToRuns={() => navigateHash(activeProject.id, 'workspace', { workspaceTab: 'metrics' })}
                    onOpenEpisodes={runId => {
                      setEpisodeFilter({ runId, step: null, episodeId: null });
                      navigateHash(activeProject.id, 'workspace', { workspaceTab: 'rollouts' });
                    }}
                    onOpenResearch={(metricKey, runIds, opts) => void handleOpenResearch(metricKey, runIds, opts)}
                  />
                ) : route.page === 'idea' ? (
                  <IdeaView
                    api={api}
                    projectId={activeProject.id}
                    project={activeProject}
                    initialNotePath={pendingIdeaNotePath}
                    onConsumedInitialNote={() => setPendingIdeaNotePath(null)}
                    snapshot={ideaSnapshot}
                    proposals={proposals}
                    groups={groups}
                    onRefresh={() => void loadProjectData(activeProject.id)}
                    onOpenGroupInRuns={gid => {
                      setActiveGroupId(gid);
                      navigateHash(activeProject.id, 'workspace', { workspaceTab: 'metrics' });
                    }}
                    onStartCollabForPath={handleStartCollabForPath}
                    onVisLink={href => void handleVisLink(href)}
                  />
                ) : route.page === 'collab' && activeCollabSession ? (
                  <CollabTabView
                    key={activeCollabSession.id}
                    api={api}
                    projectId={activeProject.id}
                    session={activeCollabSession}
                    cards={ideaSnapshot?.cards ?? []}
                    proposals={proposals}
                    onSessionUpdated={updated =>
                      setMaintenanceSessions(prev => prev.map(s => (s.id === updated.id ? updated : s)))
                    }
                    onChanged={() => void loadProjectData(activeProject.id)}
                    onVisLink={href => void handleVisLink(href)}
                  />
                ) : route.page === 'history' ? (
                  <HistoryView
                    api={api}
                    projectId={activeProject.id}
                    closedPages={closedPages}
                    openPages={openPages}
                    sessions={maintenanceSessions}
                    busyId={historyBusyId}
                    error={historyError}
                    onRestore={p => void handleRestoreHistory(p)}
                    onOpenExisting={pid => navigateHash(activeProject.id, 'research', pid)}
                    onDelete={p => void handleDeleteHistory(p)}
                    onOpenCollabSession={handleOpenCollabTab}
                    onVisLink={href => void handleVisLink(href)}
                  />
                ) : route.page === 'research' && route.pageId ? (
                  <ResearchView
                    api={api}
                    projectId={activeProject.id}
                    key={route.pageId}
                    pageId={route.pageId}
                    runs={runs}
                    revision={revision}
                    theme={theme}
                    onPageUpdated={updated => setPages(prev => prev.map(p => (p.id === updated.id ? updated : p)))}
                    onProposalCreated={() => void loadProjectData(activeProject.id)}
                    onVisLink={href => void handleVisLink(href)}
                    onOpenEpisodes={(runId, step) => {
                      setEpisodeFilter({ runId, step: step ?? null, episodeId: null });
                      navigateHash(activeProject.id, 'workspace', { workspaceTab: 'rollouts' });
                    }}
                  />
                ) : null}
              </NotebookErrorBoundary>
            </main>

            {/* Global Run Inspector Center Peek */}
            {activeProject && (
              <RunDetailPeek
                api={api}
                projectId={activeProject.id}
                runId={inspectRunId}
                color={inspectRunColor}
                catalog={catalog}
                revision={revision}
                theme={theme}
                onClose={() => setInspectRunId(null)}
                onOpenFullPage={rid => navigateHash(activeProject.id, 'run', rid)}
                onOpenEpisodes={runId => {
                  setEpisodeFilter({ runId, step: null, episodeId: null });
                  navigateHash(activeProject.id, 'workspace', { workspaceTab: 'rollouts' });
                }}
                onOpenResearch={(metricKey, runIds, opts) => void handleOpenResearch(metricKey, runIds, opts)}
              />
            )}
          </Suspense>

          {/* Global Settings Modal */}
          <SettingsDialog
            open={settingsOpen}
            initialTab={settingsTab}
            onOpenChange={setSettingsOpen}
            api={api}
            project={activeProject}
            runs={runs}
            connectionStatus={connectionStatus}
            autoRefresh={autoRefresh}
            pendingUpdates={pendingUpdates}
            token={token}
            authError={authError}
            theme={theme}
            fontScale={fontScale}
            onToggleTheme={next => setTheme(curr => next ?? (curr === 'light' ? 'dark' : 'light'))}
            onChangeLocale={setLocale}
            onChangeFontScale={setFontScale}
            onToggleAutoRefresh={() => {
              setAutoRefresh(prev => {
                const next = !prev;
                if (next && route.project && dirtyRef.current) {
                  dirtyRef.current = false;
                  void loadProjectData(route.project);
                }
                return next;
              });
            }}
            onApplyToken={nextToken => {
              projectRequest.current?.abort();
              clearProjectData();
              setSession(value => value + 1);
              setToken(nextToken);
              setAuthError(null);
            }}
            onRefresh={() => {
              void loadProjects();
              if (route.project) void loadProjectData(route.project);
            }}
          />

          {/* About Dialog */}
          <Dialog open={aboutOpen} onOpenChange={setAboutOpen}>
            <DialogContent className="max-w-md">
              <DialogHeader>
                <DialogTitle>{t('brand.aboutTitle')}</DialogTitle>
                <DialogDescription>{t('brand.slogan')}</DialogDescription>
              </DialogHeader>
              <div className="space-y-3 p-6 text-sm leading-relaxed text-[var(--ink-secondary)]">
                <p>{t('brand.aboutBody')}</p>
                <p className="text-xs text-[var(--ink-muted)]">{t('brand.aboutStorage')}</p>
                <div className="flex justify-end pt-2">
                  <Button variant="ghost" size="sm" onClick={() => setAboutOpen(false)}>{t('common.close')}</Button>
                </div>
              </div>
            </DialogContent>
          </Dialog>

          {/* Resolved vis:// Object Peek */}
          <Dialog open={resolvedModal !== null} onOpenChange={open => { if (!open) setResolvedModal(null); }}>
            <DialogContent className="max-w-2xl">
              <DialogHeader>
                <DialogTitle className="truncate font-mono-num text-sm">{resolvedModal?.title}</DialogTitle>
                <DialogDescription>{t('resolve.desc')}</DialogDescription>
              </DialogHeader>
              <div className="flex-1 overflow-auto p-6">
                <pre className="whitespace-pre-wrap rounded-xl border border-[var(--border-subtle)] bg-[var(--code-bg)] p-4 font-mono-num text-xs leading-relaxed">
                  {resolvedModal?.content}
                </pre>
              </div>
            </DialogContent>
          </Dialog>

          {/* History Restore vs New Research Page Conflict Dialog */}
          <Dialog open={closedConflict !== null} onOpenChange={open => { if (!open) setClosedConflict(null); }}>
            <DialogContent className="max-w-md">
              <DialogHeader>
                <DialogTitle>{t('conflict.title')}</DialogTitle>
                <DialogDescription>{t('conflict.desc')}</DialogDescription>
              </DialogHeader>
              <div className="flex justify-end gap-2 p-6">
                <Button
                  variant="outline"
                  onClick={() => {
                    if (!closedConflict) return;
                    void handleOpenResearch(closedConflict.metricKey, closedConflict.runIds, closedConflict.opts, 'new', closedConflict.project);
                  }}
                >
                  {t('conflict.newPage')}
                </Button>
                <Button
                  onClick={() => {
                    if (!closedConflict) return;
                    void handleOpenResearch(closedConflict.metricKey, closedConflict.runIds, closedConflict.opts, 'restore', closedConflict.project);
                  }}
                >
                  {t('conflict.restorePage')}
                </Button>
              </div>
            </DialogContent>
          </Dialog>
        </div>
      </TooltipProvider>
    </I18nProvider>
  );
}
