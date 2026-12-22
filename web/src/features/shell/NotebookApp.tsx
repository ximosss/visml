import { draftStore } from '../../lib/draftDisk';
import type { DraftSession } from '../../lib/ideaDraft';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  Api, type ConnectionStatus, type ExplorerPrefsRecord,
  type IndexingProgress, type LayoutRecord, type Metric, type MetricJumpIntent,
  type Project, type ProjectEvent, type ProjectPatchRequest, type Run, type RunGroup,
} from '../../lib/api';
import {
  isWorkspaceFocusView, metricEvidence, liveHref, parseLiveRoute, resolveDraftRecoveryTarget,
  resolveWorkspaceTab, viewHref, viewTabKey,
  type ArtifactSubTab, type IdeaCardJumpIntent, type LiveHrefOptions, type LiveRoute,
  type LiveSection, type WorkspaceTab,
} from '../../lib/liveRoute';
import { OpenTabContext, type OpenTabApi, type TabTarget } from '../../lib/openTab';
import { buildRunColorMap, runColor, shortRunLabel } from '../../lib/colors';
import {
  fontScalePx, I18nProvider, translate, type FontScaleId, type Locale,
} from '../../lib/i18n';
import { createDocumentActivityScope } from '../../lib/viewActivity';
import { ActivityScopeProvider, ActivityScopeRootProvider } from '../../lib/useActivity';
import {
  ResourceStoreProvider,
  useApiResourceStore,
  useProjectResource,
  useProjectSyncState,
  useResourceStore,
} from '../../lib/useResourceStore';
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

const EMPTY_RUNS: Run[] = [];
const EMPTY_GROUPS: RunGroup[] = [];
const EMPTY_CATALOG: Metric[] = [];
const EMPTY_COLORS: Record<string, string> = {};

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
  const api = useMemo(() => new Api(), []);
  const rootActivity = useMemo(() => createDocumentActivityScope(), []);
  useLayoutEffect(() => rootActivity.connect(), [rootActivity]);
  const resourceStore = useApiResourceStore(api);

  return (
    <ActivityScopeRootProvider scope={rootActivity}>
      <ResourceStoreProvider store={resourceStore}>
        <NotebookAppShell api={api} />
      </ResourceStoreProvider>
    </ActivityScopeRootProvider>
  );
}

function NotebookAppShell({ api }: { api: Api }) {
  const resourceStore = useResourceStore();
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [locale, setLocale] = useState<Locale>('en');
  const [fontScale, setFontScale] = useState<FontScaleId>('md');
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [route, setRoute] = useState<LiveRoute>(() => parseLiveRoute(window.location.hash));
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('connecting');
  const projectScope = useRef({ projectId: '' });
  projectScope.current = { projectId: route.project };

  const t = useCallback(
    (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) =>
      translate(locale, key, params),
    [locale],
  );

  const drafts = draftStore(api);
  const alerts = useSyncExternalStore(drafts.subscribe, drafts.getAlerts);
  const hasPendingDraftWork = useSyncExternalStore(drafts.subscribe, drafts.hasPendingWork);
  useEffect(() => {
    void drafts.hydrateTabDrafts();
  }, [drafts]);
  useEffect(() => {
    if (!hasPendingDraftWork && !alerts.some(item => item.hasUnpersistedEdits || item.get().diskState === 'read_failed')) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [alerts, hasPendingDraftWork]);

  // Global dialogs
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>('general');
  const [aboutOpen, setAboutOpen] = useState(false);

  // Global projects list (not project-scoped)
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [indexingProgress, setIndexingProgress] = useState<IndexingProgress | null>(null);

  // Optimistic per-project custom run colors (yields automatically once explorerPrefs advances)
  const [optimisticColors, setOptimisticColors] = useState<{
    projectId: string;
    baseRevision: number;
    colors: Record<string, string>;
  } | null>(null);

  // Cross-view UI state
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [inspectRunId, setInspectRunId] = useState<string | null>(null);
  const [openTabs, setOpenTabs] = useState<OpenTabEntry[]>([]);
  const [lastWorkspaceTab, setLastWorkspaceTab] = useState<WorkspaceTab>('metrics');
  const [lastArtifactTab, setLastArtifactTab] = useState<ArtifactSubTab>('model');
  const [pendingIdeaNotePath, setPendingIdeaNotePath] = useState<string | null>(null);
  const [pendingIdeaCard, setPendingIdeaCard] = useState<IdeaCardJumpIntent | null>(null);
  const ideaCardSeqRef = useRef(0);
  const [queuedRecoverySession, setQueuedRecoverySession] = useState<DraftSession | null>(null);
  const [recoveryModalSession, setRecoveryModalSession] = useState<DraftSession | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [metricJump, setMetricJump] = useState<MetricJumpIntent | null>(null);
  const metricJumpSeqRef = useRef(0);
  const [episodeFilter, setEpisodeFilter] = useState<{ runId?: string | null; step?: number | null; episodeId?: string | null; rolloutTab?: 'traces' | 'samples' | null }>({});
  const [resolvedModal, setResolvedModal] = useState<{ title: string; content: string } | null>(null);

  const projectId = route.project;

  // Version-driven project resources (all caching, staleness, activity suspension & WS sync handled centrally)
  const runsRes = useProjectResource(projectId, 'runs');
  const groupsRes = useProjectResource(projectId, 'groups');
  const catalogRes = useProjectResource(projectId, 'catalog');
  const runsLayoutRes = useProjectResource(projectId, 'runsLayout');
  const explorerPrefsRes = useProjectResource(projectId, 'explorerPrefs');
  const ideasRes = useProjectResource(projectId, 'ideas', {
    enabled: Boolean(projectId) && (route.page === 'overview' || route.page === 'idea'),
  });
  const syncState = useProjectSyncState(projectId);

  const runs = runsRes.data ?? EMPTY_RUNS;
  const groups = groupsRes.data ?? EMPTY_GROUPS;
  const catalog = catalogRes.data ?? EMPTY_CATALOG;
  const catalogLoading = catalogRes.status === 'loading' && catalogRes.data === null;
  const initialRunsLayout = runsLayoutRes.data;
  const initialRunsLayoutLoading = runsLayoutRes.status === 'loading' && runsLayoutRes.data === null;
  const initialExplorerPrefs = explorerPrefsRes.data;
  const initialExplorerPrefsLoading = explorerPrefsRes.status === 'loading' && explorerPrefsRes.data === null;
  const initialExplorerRevisionRef = useRef(-1);
  initialExplorerRevisionRef.current = initialExplorerPrefs?.revision ?? -1;
  const ideaSnapshot = ideasRes.data;
  const projectVersion = runsRes.loadedVersion ?? 0;

  const customRunColors = useMemo(() => {
    const serverRev = initialExplorerPrefs?.revision ?? -1;
    if (
      optimisticColors
      && optimisticColors.projectId === projectId
      && serverRev <= optimisticColors.baseRevision
    ) {
      return optimisticColors.colors;
    }
    return initialExplorerPrefs?.payload?.run_colors ?? EMPTY_COLORS;
  }, [optimisticColors, projectId, initialExplorerPrefs]);

  const effectiveConnectionError = connectionError ?? runsRes.error ?? catalogRes.error;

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
    () => (projectId ? projects.find(p => p.id === projectId) ?? { id: projectId, last_opened_at: null } : null),
    [projects, projectId],
  );

  // Project-scoped WebSocket subscription -> feeds authoritative version vectors into resourceStore
  useEffect(() => {
    setConnectionError(null);
    setIndexingProgress(null);
    setInspectRunId(null);
    setOptimisticColors(null);
    const projectPrefix = projectId ? `#/p/${encodeURIComponent(projectId)}/` : null;
    setOpenTabs(prev => (projectPrefix ? prev.filter(tab => tab.key.startsWith(projectPrefix)) : []));
    if (!projectId) return;

    resourceStore.beginProjectSession(projectId);
    const handleWsEvent = (event: ProjectEvent) => {
      if (event.type === 'indexing.progress') {
        setIndexingProgress(event.active ? event : null);
        return;
      }
      resourceStore.applyWsEvent(projectId, event);
    };

    const unsub = api.subscribe(
      projectId,
      handleWsEvent,
      status => {
        setConnectionStatus(status);
        if (status === 'live') {
          setConnectionError(null);
        }
      },
    );
    return () => {
      unsub();
    };
  }, [api, projectId, resourceStore]);

  const currentTabTarget = routeTabTarget(route);
  const currentTabKey = currentTabTarget && projectId ? tabKeyOf(projectId, currentTabTarget) : null;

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

  function handleSelectProject(id: string) {
    setActiveGroupId(null);
    setPendingIdeaNotePath(null);
    setPendingIdeaCard(null);
    setQueuedRecoverySession(null);
    ++metricJumpSeqRef.current;
    setMetricJump(null);
    // Navigate immediately so project switching never waits on a SQLite write lock.
    navigateHash(id, 'overview');
    const openedAt = Date.now() / 1000;
    setProjects(prev => {
      const updated = prev.map(p => (p.id === id ? { ...p, last_opened_at: openedAt } : p));
      return updated.sort((a, b) => (b.last_opened_at ?? 0) - (a.last_opened_at ?? 0) || a.id.localeCompare(b.id));
    });
    void api.openProject(id).then(opened => {
      setProjects(prev => {
        const exists = prev.some(p => p.id === opened.id);
        const next = exists
          ? prev.map(p => (p.id === opened.id ? { ...p, ...opened } : p))
          : [opened, ...prev];
        return next.sort((a, b) => (b.last_opened_at ?? 0) - (a.last_opened_at ?? 0) || a.id.localeCompare(b.id));
      });
    }).catch(() => { /* Non-blocking last_opened tracking */ });
  }

  async function handleCreateProject(payload: { id: string; brief?: string; repo?: string }) {
    const created = await api.createProject(payload);
    await loadProjects();
    navigateHash(created.id, 'overview');
  }

  async function handleSaveProject(patch: ProjectPatchRequest) {
    if (!projectId) return;
    await api.updateProject(projectId, patch);
    await loadProjects();
  }

  function handleNavigateStatic(sec: StaticTabId) {
    if (!projectId) return;
    if (sec === 'workspace') {
      navigateHash(projectId, 'workspace', {
        workspaceTab: lastWorkspaceTab,
        ...(lastWorkspaceTab === 'artifacts' ? { artifactTab: lastArtifactTab } : {}),
      });
    } else {
      navigateHash(projectId, sec);
    }
  }

  function handleSelectTab(key: string) {
    const tab = openTabs.find(item => item.key === key);
    if (!tab || !projectId) return;
    const nextHash = tabHrefOf(projectId, tab.target, tab.title);
    if (window.location.hash !== nextHash) window.location.hash = nextHash;
  }

  function handleCloseTab(key: string) {
    setOpenTabs(prev => prev.filter(tab => tab.key !== key));
    if (projectId && key === currentTabKey) {
      navigateHash(projectId, 'workspace', { workspaceTab: lastWorkspaceTab });
    }
  }

  const openTabApi = useMemo<OpenTabApi | null>(() => {
    if (!projectId) return null;
    return {
      href: (target, title) => tabHrefOf(projectId, target, title),
      open: (target, title) => {
        const nextHash = tabHrefOf(projectId, target, title);
        if (window.location.hash !== nextHash) window.location.hash = nextHash;
      },
      isCurrent: target => tabKeyOf(projectId, target) === currentTabKey,
    };
  }, [projectId, currentTabKey]);

  async function handleVisLink(href: string) {
    const seq = ++metricJumpSeqRef.current;
    let decoded = href;
    try { decoded = decodeURI(href); } catch { /* keep raw */ }
    try {
      const resolved = await api.resolve({ address: decoded, max_points: 512 });
      if (seq !== metricJumpSeqRef.current) return;
      const targetProj = resolved.project;
      if (resolved.kind === 'run' && resolved.id) {
        if (targetProj !== projectId) navigateHash(targetProj, 'workspace', { workspaceTab: 'metrics' });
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
      if (['run_metric', 'group_metric', 'metric'].includes(resolved.kind)) {
        setMetricJump(metricEvidence(resolved, seq));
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
        } else if (
          resolved.kind === 'idea'
          && typeof resolved.data === 'object'
          && resolved.data !== null
          && 'frontmatter' in resolved.data
          && typeof resolved.data.frontmatter === 'object'
          && resolved.data.frontmatter !== null
          && 'id' in resolved.data.frontmatter
          && typeof (resolved.data.frontmatter as { id?: unknown }).id === 'string'
        ) {
          const cardPath = 'path' in resolved.data && typeof resolved.data.path === 'string'
            ? resolved.data.path
            : null;
          setPendingIdeaCard({
            seq: ++ideaCardSeqRef.current,
            projectId: targetProj,
            cardId: (resolved.data.frontmatter as { id: string }).id,
            cardPath,
          });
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
      if (seq !== metricJumpSeqRef.current) return;
      setResolvedModal({
        title: decoded,
        content: err instanceof Error ? err.message : 'Unable to resolve address',
      });
    }
  }

  const handleSyncRunsLayout = useCallback(
    (pid: string, record: LayoutRecord) => {
      resourceStore.seed(pid, 'runsLayout', record);
    },
    [resourceStore],
  );

  const handleSyncExplorerPrefs = useCallback(
    (pid: string, record: ExplorerPrefsRecord) => {
      resourceStore.seed(pid, 'explorerPrefs', record);
      if (projectScope.current.projectId === pid) {
        setOptimisticColors(prev => (
          prev && prev.projectId === pid && record.revision > prev.baseRevision ? null : prev
        ));
      }
    },
    [resourceStore],
  );

  const handleSyncCustomRunColors = useCallback(
    (next: Record<string, string>) => {
      const pid = projectScope.current.projectId;
      if (pid) {
        setOptimisticColors({
          projectId: pid,
          baseRevision: initialExplorerRevisionRef.current,
          colors: next,
        });
      }
    },
    [],
  );

  const runColorMap = useMemo(
    () => buildRunColorMap(runs, customRunColors, { theme }),
    [runs, customRunColors, theme],
  );

  const inspectRunColor = useMemo(() => {
    const targetId = inspectRunId ?? route.runId;
    if (!targetId) return theme === 'dark' ? '#7596e6' : '#587ad2';
    return runColorMap.get(targetId) ?? runColor(targetId, undefined, theme);
  }, [inspectRunId, route.runId, runColorMap, theme]);

  const workspaceFocus = route.page === 'view' && isWorkspaceFocusView(route.view) ? route.view : null;
  const isWorkspaceRoute = route.page === 'workspace' || route.page === 'runs' || route.page === 'episodes' || workspaceFocus !== null;
  const activeProjectId = activeProject?.id ?? '';

  // Keep WorkspaceView mounted within the active project under <ActivityScopeProvider>
  // so switching Overview <-> Ideas <-> Workspace avoids disposing/recreating ECharts & sidebars
  // while automatically suspending background fetches and flushing pending layout edits.
  const [keptWorkspaceProject, setKeptWorkspaceProject] = useState<string | null>(null);
  const lastWorkspaceFocusRef = useRef<typeof workspaceFocus>(null);
  if (isWorkspaceRoute) {
    lastWorkspaceFocusRef.current = workspaceFocus;
  } else if (keptWorkspaceProject !== activeProject?.id) {
    lastWorkspaceFocusRef.current = null;
  }
  useEffect(() => {
    if (!activeProject) {
      setKeptWorkspaceProject(null);
    } else if (isWorkspaceRoute) {
      setKeptWorkspaceProject(activeProject.id);
    } else if (keptWorkspaceProject && keptWorkspaceProject !== activeProject.id) {
      setKeptWorkspaceProject(null);
    }
  }, [activeProject, isWorkspaceRoute, keptWorkspaceProject]);
  const mountWorkspace = Boolean(
    activeProject && (isWorkspaceRoute || keptWorkspaceProject === activeProject.id),
  );
  const activeWorkspaceFocus = isWorkspaceRoute ? workspaceFocus : lastWorkspaceFocusRef.current;
  const activeWorkspaceTab: WorkspaceTab = isWorkspaceRoute
    ? (workspaceFocus ? 'metrics' : resolveWorkspaceTab(route))
    : lastWorkspaceTab;
  const activeWorkspaceArtifactTab: ArtifactSubTab = isWorkspaceRoute
    ? (route.artifactTab ?? lastArtifactTab)
    : lastArtifactTab;

  const lastArtifactTabRef = useRef(lastArtifactTab);
  lastArtifactTabRef.current = lastArtifactTab;
  const handleVisLinkRef = useRef(handleVisLink);
  handleVisLinkRef.current = handleVisLink;

  const handleWorkspaceSyncRunsLayout = useCallback(
    (record: LayoutRecord) => {
      if (activeProjectId) handleSyncRunsLayout(activeProjectId, record);
    },
    [activeProjectId, handleSyncRunsLayout],
  );
  const handleWorkspaceSyncExplorerPrefs = useCallback(
    (record: ExplorerPrefsRecord) => {
      if (activeProjectId) handleSyncExplorerPrefs(activeProjectId, record);
    },
    [activeProjectId, handleSyncExplorerPrefs],
  );
  const handleWorkspaceChangeTab = useCallback(
    (tab: WorkspaceTab, artTab?: ArtifactSubTab) => {
      if (!activeProjectId) return;
      navigateHash(activeProjectId, 'workspace', {
        workspaceTab: tab,
        ...(tab === 'artifacts' ? { artifactTab: artTab ?? lastArtifactTabRef.current } : {}),
      });
    },
    [activeProjectId, navigateHash],
  );
  const handleWorkspaceOpenRunPage = useCallback(
    (rid: string) => {
      if (activeProjectId) navigateHash(activeProjectId, 'run', rid);
    },
    [activeProjectId, navigateHash],
  );
  const handleWorkspaceOpenRunRollouts = useCallback(
    (rid: string) => {
      if (!activeProjectId) return;
      setEpisodeFilter({ runId: rid, step: null, episodeId: null, rolloutTab: null });
      navigateHash(activeProjectId, 'workspace', { workspaceTab: 'rollouts' });
    },
    [activeProjectId, navigateHash],
  );
  const handleWorkspaceOpenRolloutsAt = useCallback(
    (opts: { runId?: string | null; step?: number | null; rolloutTab?: 'traces' | 'samples' | null }) => {
      if (!activeProjectId) return;
      setEpisodeFilter({
        runId: opts.runId ?? null,
        step: opts.step ?? null,
        episodeId: null,
        rolloutTab: opts.rolloutTab ?? null,
      });
      navigateHash(activeProjectId, 'workspace', { workspaceTab: 'rollouts' });
    },
    [activeProjectId, navigateHash],
  );
  const handleWorkspaceGroupsChanged = useCallback(
    () => {
      if (!activeProjectId) return;
      resourceStore.invalidate(activeProjectId, 'groups');
      resourceStore.invalidate(activeProjectId, 'runs');
    },
    [activeProjectId, resourceStore],
  );
  const knownProjectIds = useMemo(
    () => (projectsLoading && projects.length === 0 ? null : new Set(projects.map(p => p.id))),
    [projects, projectsLoading],
  );

  const handleRecoverDraft = useCallback((session: DraftSession) => {
    const { file } = session.get();
    if (!file) {
      setRecoveryModalSession(session);
      return;
    }
    const resolution = resolveDraftRecoveryTarget({
      frontmatterProject: file.frontmatter.project,
      ownerProject: session.ownerProject,
      openedProject: session.openedProject,
      currentProjectId: projectId,
      currentProjectCards: ideaSnapshot?.project === projectId ? ideaSnapshot.cards : null,
      knownProjectIds,
      cardId: session.cardId ?? file.frontmatter.id,
      cardPath: session.cardPath ?? file.path,
    });
    if (resolution.reason === 'projects_loading') {
      setQueuedRecoverySession(session);
      return;
    }
    setQueuedRecoverySession(null);
    if (!resolution.projectId) {
      setRecoveryModalSession(session);
      return;
    }
    setPendingIdeaCard({
      seq: ++ideaCardSeqRef.current,
      projectId: resolution.projectId,
      cardId: resolution.cardId,
      cardPath: resolution.cardPath,
      sessionKey: session.key,
    });
    navigateHash(resolution.projectId, 'idea');
  }, [projectId, ideaSnapshot, knownProjectIds, navigateHash]);

  useEffect(() => {
    if (!queuedRecoverySession || knownProjectIds === null) return;
    handleRecoverDraft(queuedRecoverySession);
  }, [queuedRecoverySession, knownProjectIds, handleRecoverDraft]);

  const formatRecoveryJson = useCallback((session: DraftSession) => {
    const { draft, recoveredDrafts } = session.get();
    return recoveredDrafts.length > 0
      ? JSON.stringify({ draft, recoveredDrafts }, null, 2)
      : JSON.stringify(draft, null, 2);
  }, []);

  const handleCopyDraft = useCallback(async (session: DraftSession) => {
    const text = formatRecoveryJson(session);
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(text);
      setCopiedKey(session.key);
      window.setTimeout(() => {
        setCopiedKey(prev => (prev === session.key ? null : prev));
      }, 2000);
    } catch {
      setRecoveryModalSession(session);
    }
  }, [formatRecoveryJson]);

  const handleDownloadDraft = useCallback((session: DraftSession) => {
    const { file, draft, recoveredDrafts } = session.get();
    const formatSections = (d: typeof draft) => [
      d.hypothesis ? `## Hypothesis\n\n${d.hypothesis}\n` : '',
      d.conclusion ? `## Conclusion\n\n${d.conclusion}\n` : '',
      d.body ? `## Notes\n\n${d.body}\n` : '',
    ].filter(Boolean);
    const lines = [
      `# ${draft.title || 'Untitled draft'}`,
      '',
      ...formatSections(draft),
      ...recoveredDrafts.flatMap((rec, idx) => [
        `---`,
        `# Recovered Draft ${idx + 1}: ${rec.title || 'Untitled draft'}`,
        '',
        ...formatSections(rec),
      ]),
    ].filter(Boolean).join('\n');
    const blob = new Blob([lines], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const baseName = (file?.path.split('/').pop() || 'idea-draft.md').replace(/[^A-Za-z0-9._-]/g, '_');
    const link = document.createElement('a');
    link.href = url;
    link.download = baseName.endsWith('.md') ? baseName : `${baseName}.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }, []);

  const handleConsumedIdeaCard = useCallback((seq: number) => {
    setPendingIdeaCard(prev => (prev && prev.seq === seq ? null : prev));
  }, []);

  const handleMissingIdeaCard = useCallback((intent: IdeaCardJumpIntent) => {
    setPendingIdeaCard(prev => (prev && prev.seq === intent.seq ? null : prev));
    if (intent.sessionKey) {
      const found = alerts.find(item => item.key === intent.sessionKey) ?? null;
      if (found) setRecoveryModalSession(found);
    }
  }, [alerts]);

  const handleWorkspaceVisLink = useCallback((href: string) => {
    void handleVisLinkRef.current(href);
  }, []);

  return (
    <I18nProvider locale={locale} onChangeLocale={setLocale} fontScale={fontScale}>
      <OpenTabContext.Provider value={openTabApi}>
        <div className="flex h-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
          <TopBar
            project={activeProject}
            projects={projects}
            activeSection={route.page}
            openTabs={topBarTabs}
            connectionStatus={connectionStatus}
            autoRefresh={syncState.autoRefresh}
            pendingUpdates={syncState.pendingUpdates}
            connectionError={effectiveConnectionError}
            onToggleAutoRefresh={() => resourceStore.setAutoRefresh(!syncState.autoRefresh)}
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
              if (projectId) {
                resourceStore.refreshProject(projectId);
              }
            }}
          />

          {alerts.map(session => {
            const { file, draft, conflict, error, diskState } = session.get();
            if (!file) return null;
            return (
              <div key={session.key} role="alert" className="flex flex-wrap items-center gap-3 border-b px-4 py-2 text-xs">
                <span className="truncate">
                  {draft.title || file.path} · {conflict ? t('block.conflict') : diskState === 'read_failed' ? t('block.diskReadFailed') : error || t('block.diskError')}
                </span>
                {diskState === 'read_failed' && (
                  <button className="underline" onClick={() => void session.retryStorage()}>{t('block.retryStorage')}</button>
                )}
                <button className="underline" onClick={() => handleRecoverDraft(session)}>{t('block.recover')}</button>
                <button className="underline" onClick={() => void handleCopyDraft(session)}>
                  {copiedKey === session.key ? t('block.copied') : t('block.copyDraft')}
                </button>
                <button className="underline" onClick={() => handleDownloadDraft(session)}>{t('block.downloadDraft')}</button>
              </div>
            );
          })}
          <Suspense fallback={<div className="p-5 text-xs text-[var(--ink-muted)]" role="status">{t('common.loading')}</div>}>
            <main className="flex min-h-0 flex-1 overflow-hidden">
              <NotebookErrorBoundary key={projectId || 'home'}>
                {!activeProject ? (
                  route.page === 'projects' ? (
                    <AllProjectsPage
                      projects={projects}
                      loading={projectsLoading}
                      error={projectsError ?? effectiveConnectionError}
                      onOpenProject={id => void handleSelectProject(id)}
                    />
                  ) : (
                    <FrontPage
                      projects={projects}
                      loading={projectsLoading}
                      error={projectsError ?? effectiveConnectionError}
                      onOpenProject={id => void handleSelectProject(id)}
                      onShowAllProjects={() => navigateHash('', 'projects')}
                      onCreateProject={handleCreateProject}
                      onRefresh={() => void loadProjects()}
                    />
                  )
                ) : (
                  <>
                    {mountWorkspace && (
                      <ActivityScopeProvider active={isWorkspaceRoute}>
                        <div
                          className={isWorkspaceRoute ? 'flex min-h-0 flex-1 overflow-hidden' : 'hidden'}
                          aria-hidden={!isWorkspaceRoute || undefined}
                        >
                          <Suspense fallback={<div className="p-5 text-xs text-[var(--ink-muted)]" role="status">{t('common.loading')}</div>}>
                            <WorkspaceView
                              key={activeProject.id}
                              api={api}
                              project={activeProject}
                              runs={runs}
                              runColorMap={runColorMap}
                              customRunColors={customRunColors}
                              onSyncCustomRunColors={handleSyncCustomRunColors}
                              groups={groups}
                              catalog={catalog}
                              catalogLoading={catalogLoading}
                              indexingProgress={indexingProgress}
                              initialRunsLayout={initialRunsLayout}
                              initialRunsLayoutLoading={initialRunsLayoutLoading}
                              onSyncRunsLayout={handleWorkspaceSyncRunsLayout}
                              initialExplorerPrefs={initialExplorerPrefs}
                              initialExplorerPrefsLoading={initialExplorerPrefsLoading}
                              onSyncExplorerPrefs={handleWorkspaceSyncExplorerPrefs}
                              revision={projectVersion}
                              metricsRevision={syncState.metricsEpoch}
                              episodesRevision={syncState.episodesVersion}
                              samplesRevision={syncState.samplesVersion}
                              artifactsRevision={syncState.artifactsVersion}
                              liveRunRevisions={syncState.liveRunRevisions}
                              theme={theme}
                              activeTab={activeWorkspaceTab}
                              focus={activeWorkspaceFocus}
                              artifactTab={activeWorkspaceArtifactTab}
                              activeGroupId={activeGroupId}
                              episodeFilter={episodeFilter}
                              metricJump={metricJump && metricJump.projectId === activeProject.id ? metricJump : null}
                              onConsumedMetricJump={() => setMetricJump(prev => (prev && prev.projectId === activeProject.id ? null : prev))}
                              onChangeTab={handleWorkspaceChangeTab}
                              onSelectGroup={setActiveGroupId}
                              onInspectRun={setInspectRunId}
                              onOpenRunPage={handleWorkspaceOpenRunPage}
                              onOpenRunRollouts={handleWorkspaceOpenRunRollouts}
                              onOpenRolloutsAt={handleWorkspaceOpenRolloutsAt}
                              onGroupsChanged={handleWorkspaceGroupsChanged}
                              onVisLink={handleWorkspaceVisLink}
                            />
                          </Suspense>
                        </div>
                      </ActivityScopeProvider>
                    )}
                    {!isWorkspaceRoute && (
                      <Suspense fallback={<div className="p-5 text-xs text-[var(--ink-muted)]" role="status">{t('common.loading')}</div>}>
                        {route.page === 'overview' ? (
                          <OverviewView
                            api={api}
                            project={activeProject}
                            runs={runs}
                            runColorMap={runColorMap}
                            groups={groups}
                            catalog={catalog}
                            ideaSnapshot={ideaSnapshot}
                            onSaveProject={handleSaveProject}
                            onRefresh={() => resourceStore.refreshProject(activeProject.id)}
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
                            revision={projectVersion}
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
                            projects={projects}
                            initialNotePath={pendingIdeaNotePath}
                            onConsumedInitialNote={() => setPendingIdeaNotePath(null)}
                            initialCardIntent={pendingIdeaCard}
                            onConsumedInitialCard={handleConsumedIdeaCard}
                            onMissingInitialCard={handleMissingIdeaCard}
                            snapshot={ideaSnapshot}
                            groups={groups}
                            runColorMap={runColorMap}
                            onRefresh={() => resourceStore.invalidate(activeProject.id, 'ideas')}
                            onOpenGroupInRuns={gid => {
                              setActiveGroupId(gid);
                              navigateHash(activeProject.id, 'workspace', { workspaceTab: 'metrics' });
                            }}
                            onVisLink={href => void handleVisLink(href)}
                          />
                        ) : null}
                      </Suspense>
                    )}
                  </>
                )}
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
                revision={projectVersion}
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
            theme={theme}
            fontScale={fontScale}
            onToggleTheme={next => setTheme(curr => next ?? (curr === 'light' ? 'dark' : 'light'))}
            onChangeLocale={setLocale}
            onChangeFontScale={setFontScale}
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

          {/* Standalone Draft Recovery Dialog when card/project cannot be navigated to directly */}
          <Dialog open={recoveryModalSession !== null} onOpenChange={open => { if (!open) setRecoveryModalSession(null); }}>
            <DialogContent className="max-w-2xl">
              <DialogHeader>
                <DialogTitle className="truncate text-sm">
                  {t('block.draftRecoveryTitle')}: {recoveryModalSession?.get().draft.title || recoveryModalSession?.cardPath || ''}
                </DialogTitle>
                <DialogDescription>{t('block.draftRecoveryMissing')}</DialogDescription>
              </DialogHeader>
              {recoveryModalSession && (
                <div className="space-y-3 p-6">
                  {recoveryModalSession.cardPath && (
                    <div className="truncate font-mono-num text-xs text-[var(--ink-muted)]">
                      {recoveryModalSession.cardPath}
                    </div>
                  )}
                  <textarea
                    readOnly
                    rows={12}
                    value={formatRecoveryJson(recoveryModalSession)}
                    onFocus={e => e.currentTarget.select()}
                    className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--code-bg)] p-3 font-mono-num text-xs leading-relaxed text-[var(--ink-primary)] focus:outline-none"
                  />
                  <div className="flex flex-wrap justify-end gap-2">
                    <Button size="sm" variant="outline" onClick={() => void handleCopyDraft(recoveryModalSession)}>
                      {copiedKey === recoveryModalSession.key ? t('block.copied') : t('block.copyDraft')}
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => handleDownloadDraft(recoveryModalSession)}>
                      {t('block.downloadDraft')}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setRecoveryModalSession(null)}>
                      {t('common.close')}
                    </Button>
                  </div>
                </div>
              )}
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
      </OpenTabContext.Provider>
    </I18nProvider>
  );
}
