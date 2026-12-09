import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Api, type ConnectionStatus,
  type IdeaSnapshot, type Metric,
  type Project, type ProjectPatchRequest, type Run, type RunGroup,
} from '../../lib/api';
import {
  isWorkspaceFocusView, liveHref, parseLiveRoute, resolveWorkspaceTab, viewHref, viewTabKey,
  type ArtifactSubTab, type LiveHrefOptions, type LiveRoute, type LiveSection, type WorkspaceTab,
} from '../../lib/liveRoute';
import { OpenTabContext, type OpenTabApi, type TabTarget } from '../../lib/openTab';
import { buildRunColorMap, runColor, shortRunLabel } from '../../lib/colors';
import {
  fontScalePx, I18nProvider, translate, type FontScaleId, type Locale,
} from '../../lib/i18n';
import { TooltipProvider } from '../../components/ui/tooltip';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { NotebookErrorBoundary } from '../../components/notebook/ErrorBoundary';
import { TopBar, type StaticTabId, type TopBarTab } from './TopBar';
import { AllProjectsPage, FrontPage } from './FrontPage';
import { SettingsDialog, type SettingsTabId } from './SettingsDialog';

const OverviewView = lazy(() => import('../overview/OverviewView').then(module => ({ default: module.OverviewView })));
const WorkspaceView = lazy(() => import('../workspace/WorkspaceView').then(module => ({ default: module.WorkspaceView })));
const RunDetailPeek = lazy(() => import('../runs/RunDetailPeek').then(module => ({ default: module.RunDetailPeek })));
const RunWorkspacePage = lazy(() => import('../runs/RunDetailPeek').then(module => ({ default: module.RunWorkspacePage })));
const ViewTabPage = lazy(() => import('./ViewTabPage').then(module => ({ default: module.ViewTabPage })));
const IdeaView = lazy(() => import('../idea/IdeaView').then(module => ({ default: module.IdeaView })));

interface OpenTabEntry {
  key: string;
  target: TabTarget;
  title: string;
}

function tabKeyOf(project: string, target: TabTarget): string {
  return target.kind === 'run' ? liveHref(project, 'run', target.runId) : viewTabKey(project, target);
}

function tabHrefOf(project: string, target: TabTarget, title: string): string {
  return target.kind === 'run' ? liveHref(project, 'run', target.runId) : viewHref(project, target, title);
}

function routeTabTarget(route: LiveRoute): TabTarget | null {
  if (route.page === 'run' && route.runId) return { kind: 'run', runId: route.runId };
  if (route.page === 'view' && route.view) return route.view;
  return null;
}

export function NotebookApp() {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [locale, setLocale] = useState<Locale>('en');
  const [fontScale, setFontScale] = useState<FontScaleId>('md');
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [route, setRoute] = useState<LiveRoute>(() => parseLiveRoute(window.location.hash));
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('connecting');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [pendingUpdates, setPendingUpdates] = useState(false);
  const autoRefreshRef = useRef(autoRefresh);
  autoRefreshRef.current = autoRefresh;
  const projectRequest = useRef<AbortController | null>(null);
  const projectScope = useRef({ projectId: '' });
  projectScope.current = { projectId: route.project };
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
  const [ideaSnapshot, setIdeaSnapshot] = useState<IdeaSnapshot | null>(null);
  const [customRunColors, setCustomRunColors] = useState<Record<string, string>>({});
  const [revision, setRevision] = useState(0);

  // Cross-view UI state
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [inspectRunId, setInspectRunId] = useState<string | null>(null);
  const [openTabs, setOpenTabs] = useState<OpenTabEntry[]>([]);
  const [lastWorkspaceTab, setLastWorkspaceTab] = useState<WorkspaceTab>('metrics');
  const [lastArtifactTab, setLastArtifactTab] = useState<ArtifactSubTab>('model');
  const [pendingIdeaNotePath, setPendingIdeaNotePath] = useState<string | null>(null);
  const [episodeFilter, setEpisodeFilter] = useState<{ runId?: string | null; step?: number | null; episodeId?: string | null; rolloutTab?: 'traces' | 'samples' | null }>({});
  const [resolvedModal, setResolvedModal] = useState<{ title: string; content: string } | null>(null);

  const api = useMemo(() => new Api(), []);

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
    // A metrics → rollouts jump is a one-shot intent: once the user leaves Rollouts it must not be re-applied.
    const onRollouts = route.page === 'episodes' || (route.page === 'workspace' && resolveWorkspaceTab(route) === 'rollouts');
    if (!onRollouts) setEpisodeFilter(prev => (Object.keys(prev).length > 0 ? {} : prev));
    const target = routeTabTarget(route);
    if (target && route.project) {
      const key = tabKeyOf(route.project, target);
      const title = route.viewTitle ?? '';
      setOpenTabs(prev =>
        prev.some(tab => tab.key === key)
          ? prev.map(tab => (tab.key === key && title && tab.title !== title ? { ...tab, title } : tab))
          : [...prev, { key, target, title }],
      );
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
      setConnectionError(null);
      if (!projectScope.current.projectId) {
        setConnectionStatus('live');
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      setProjectsError(err instanceof Error ? err.message : 'Failed to load projects');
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

  function clearProjectData() {
    setRuns([]);
    setGroups([]);
    setCatalog([]);
    setIdeaSnapshot(null);
    setCustomRunColors({});
    setPendingUpdates(false);
    setInspectRunId(null);
    // Tabs are per project; keep the ones of the project being opened (e.g. the tab restored from the URL).
    const projectPrefix = route.project ? `#/p/${encodeURIComponent(route.project)}/` : null;
    setOpenTabs(prev => (projectPrefix ? prev.filter(tab => tab.key.startsWith(projectPrefix)) : []));
  }

  const loadProjectData = useCallback(async (projectId: string) => {
    if (projectScope.current.projectId !== projectId) return;
    projectRequest.current?.abort();
    const ctrl = new AbortController();
    projectRequest.current = ctrl;
    const { signal } = ctrl;
    const current = () => !signal.aborted && projectScope.current.projectId === projectId;
    try {
      const [runList, groupList, metricCatalog, runsLayout] = await Promise.all([
        api.runs(projectId, signal),
        api.groups(projectId, signal).catch(() => [] as RunGroup[]),
        api.catalog(projectId, signal),
        api.getLayout(projectId, 'runs', signal).catch(() => null),
      ]);
      if (!current()) return;
      setRuns(runList);
      setGroups(groupList);
      setCatalog(metricCatalog);
      if (runsLayout?.payload.run_colors) {
        setCustomRunColors(runsLayout.payload.run_colors);
      }
      setRevision(value => value + 1);
      setPendingUpdates(false);
      setConnectionError(null);

      const ideaData = await api.ideas(projectId, signal).catch(() => null);
      if (current()) {
        setIdeaSnapshot(ideaData);
      }
    } catch (err) {
      if (!current()) return;
      setConnectionError(err instanceof Error ? err.message : 'Failed to load project data');
    } finally {
      if (projectRequest.current === ctrl) projectRequest.current = null;
    }
  }, [api]);

  useEffect(() => {
    clearProjectData();
    setConnectionError(null);
    if (!route.project) return;
    const projectId = route.project;
    dirtyRef.current = false;
    void loadProjectData(projectId);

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
        if (status === 'live') {
          setConnectionError(null);
          dirtyRef.current = true;
        }
      },
    );
    return () => {
      window.clearInterval(coalesceTimer);
      projectRequest.current?.abort();
      unsub();
    };
  }, [api, route.project, loadProjectData]);

  const currentTabTarget = routeTabTarget(route);
  const currentTabKey = currentTabTarget && route.project ? tabKeyOf(route.project, currentTabTarget) : null;

  const topBarTabs = useMemo<TopBarTab[]>(() => {
    const byId = new Map(runs.map(r => [r.id, r]));
    return openTabs.map(tab => {
      const run = tab.target.kind === 'run' ? byId.get(tab.target.runId) : undefined;
      return {
        key: tab.key,
        kind: tab.target.kind,
        label: tab.target.kind === 'run' ? shortRunLabel(run?.name ?? tab.target.runId, tab.target.runId) : tab.title,
        hint: tab.target.kind === 'run' ? (run?.name || tab.target.runId) : tab.title,
        active: tab.key === currentTabKey,
      };
    });
  }, [openTabs, runs, currentTabKey]);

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

  function handleSelectTab(key: string) {
    const tab = openTabs.find(item => item.key === key);
    if (!tab || !route.project) return;
    const nextHash = tabHrefOf(route.project, tab.target, tab.title);
    if (window.location.hash !== nextHash) window.location.hash = nextHash;
  }

  function handleCloseTab(key: string) {
    setOpenTabs(prev => prev.filter(tab => tab.key !== key));
    if (route.project && key === currentTabKey) {
      navigateHash(route.project, 'workspace', { workspaceTab: lastWorkspaceTab });
    }
  }

  const openTabApi = useMemo<OpenTabApi | null>(() => {
    const project = route.project;
    if (!project) return null;
    return {
      href: (target, title) => tabHrefOf(project, target, title),
      open: (target, title) => {
        const nextHash = tabHrefOf(project, target, title);
        if (window.location.hash !== nextHash) window.location.hash = nextHash;
      },
      isCurrent: target => tabKeyOf(project, target) === currentTabKey,
    };
  }, [route.project, currentTabKey]);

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
      if (resolved.kind === 'episode' && resolved.id) {
        setEpisodeFilter({ runId: resolved.run_id ?? null, episodeId: resolved.id, step: null });
        navigateHash(targetProj, 'workspace', { workspaceTab: 'rollouts' });
        return;
      }
      if (resolved.kind === 'run_metric' && resolved.id) {
        navigateHash(targetProj, 'workspace', { workspaceTab: 'metrics' });
        setInspectRunId(resolved.id);
        return;
      }
      if (resolved.kind === 'group_metric' && resolved.id) {
        setActiveGroupId(resolved.id);
        navigateHash(targetProj, 'workspace', { workspaceTab: 'metrics' });
        return;
      }
      if (resolved.kind === 'metric') {
        navigateHash(targetProj, 'workspace', { workspaceTab: 'metrics' });
        return;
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

  const runColorMap = useMemo(
    () => buildRunColorMap(runs, customRunColors),
    [runs, customRunColors],
  );

  const inspectRunColor = useMemo(() => {
    const targetId = inspectRunId ?? route.runId;
    if (!targetId) return '#2563eb';
    return runColorMap.get(targetId) ?? runColor(targetId);
  }, [inspectRunId, route.runId, runColorMap]);

  const workspaceFocus = route.page === 'view' && isWorkspaceFocusView(route.view) ? route.view : null;
  const isWorkspaceRoute = route.page === 'workspace' || route.page === 'runs' || route.page === 'episodes' || workspaceFocus !== null;

  return (
    <I18nProvider locale={locale} onChangeLocale={setLocale}>
      <OpenTabContext.Provider value={openTabApi}>
      <TooltipProvider delayDuration={250}>
        <div className="flex h-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
          <TopBar
            project={activeProject}
            projects={projects}
            activeSection={route.page}
            openTabs={topBarTabs}
            runs={runs}
            connectionStatus={connectionStatus}
            autoRefresh={autoRefresh}
            pendingUpdates={pendingUpdates}
            connectionError={connectionError}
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
            onSelectTab={handleSelectTab}
            onCloseTab={handleCloseTab}
            onOpenSettings={tab => {
              setSettingsTab(tab ?? 'general');
              setSettingsOpen(true);
            }}
            onRefresh={() => {
              void loadProjects();
              if (route.project) void loadProjectData(route.project);
            }}
          />

          <Suspense fallback={<div className="p-5 text-xs text-[var(--ink-muted)]" role="status">{t('common.loading')}</div>}>
            <main className="flex min-h-0 flex-1 overflow-hidden">
              <NotebookErrorBoundary key={route.project || 'home'}>
                {!activeProject ? (
                  route.page === 'projects' ? (
                    <AllProjectsPage
                      projects={projects}
                      loading={projectsLoading}
                      error={projectsError ?? connectionError}
                      onOpenProject={id => void handleSelectProject(id)}
                    />
                  ) : (
                    <FrontPage
                      projects={projects}
                      loading={projectsLoading}
                      error={projectsError ?? connectionError}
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
                    runColorMap={runColorMap}
                    groups={groups}
                    catalog={catalog}
                    ideaSnapshot={ideaSnapshot}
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
                    onInspectRun={rid => setInspectRunId(rid)}
                    onOpenRunPage={rid => navigateHash(activeProject.id, 'run', rid)}
                    onVisLink={href => void handleVisLink(href)}
                  />
                ) : isWorkspaceRoute ? (
                  <WorkspaceView
                    api={api}
                    project={activeProject}
                    runs={runs}
                    runColorMap={runColorMap}
                    customRunColors={customRunColors}
                    onSyncCustomRunColors={setCustomRunColors}
                    groups={groups}
                    catalog={catalog}
                    revision={revision}
                    theme={theme}
                    activeTab={workspaceFocus ? 'metrics' : resolveWorkspaceTab(route)}
                    focus={workspaceFocus}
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
                    onVisLink={href => void handleVisLink(href)}
                  />
                ) : route.page === 'view' && route.view ? (
                  <ViewTabPage
                    key={currentTabKey ?? ''}
                    api={api}
                    projectId={activeProject.id}
                    target={route.view}
                    title={route.viewTitle ?? ''}
                    runs={runs}
                    catalog={catalog}
                    runColorMap={runColorMap}
                    theme={theme}
                    onInspectRun={rid => setInspectRunId(rid)}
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
                  />
                ) : route.page === 'idea' ? (
                  <IdeaView
                    api={api}
                    projectId={activeProject.id}
                    initialNotePath={pendingIdeaNotePath}
                    onConsumedInitialNote={() => setPendingIdeaNotePath(null)}
                    snapshot={ideaSnapshot}
                    groups={groups}
                    runColorMap={runColorMap}
                    onRefresh={() => void loadProjectData(activeProject.id)}
                    onOpenGroupInRuns={gid => {
                      setActiveGroupId(gid);
                      navigateHash(activeProject.id, 'workspace', { workspaceTab: 'metrics' });
                    }}
                    onVisLink={href => void handleVisLink(href)}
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
                onOpenEpisodes={runId => {
                  setEpisodeFilter({ runId, step: null, episodeId: null });
                  navigateHash(activeProject.id, 'workspace', { workspaceTab: 'rollouts' });
                }}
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

        </div>
      </TooltipProvider>
      </OpenTabContext.Provider>
    </I18nProvider>
  );
}
