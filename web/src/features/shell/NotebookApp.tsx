import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Api, type ConnectionStatus,
  type IdeaSnapshot, type Metric,
  type Project, type ProjectPatchRequest, type Run, type RunGroup,
} from '../../lib/api';
import {
  liveHref, parseLiveRoute, resolveWorkspaceTab,
  type ArtifactSubTab, type LiveHrefOptions, type LiveRoute, type LiveSection, type WorkspaceTab,
} from '../../lib/liveRoute';
import { buildRunColorMap, runColor } from '../../lib/colors';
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
const IdeaView = lazy(() => import('../idea/IdeaView').then(module => ({ default: module.IdeaView })));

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
  const [openRunTabIds, setOpenRunTabIds] = useState<string[]>([]);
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
    if (route.page === 'run' && route.runId) {
      setOpenRunTabIds(prev => (prev.includes(route.runId!) ? prev : [...prev, route.runId!]));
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
    setOpenRunTabIds([]);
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

  const isWorkspaceRoute = route.page === 'workspace' || route.page === 'runs' || route.page === 'episodes';

  return (
    <I18nProvider locale={locale} onChangeLocale={setLocale}>
      <TooltipProvider delayDuration={250}>
        <div className="flex h-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
          <TopBar
            project={activeProject}
            projects={projects}
            activeSection={route.page}
            activeRunId={route.runId ?? null}
            openRunTabs={openRunTabs}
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
            onSelectRunTab={rid => route.project && navigateHash(route.project, 'run', rid)}
            onCloseRunTab={handleCloseRunTab}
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
                onOpenFullPage={rid => navigateHash(activeProject.id, 'run', rid)}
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
    </I18nProvider>
  );
}
