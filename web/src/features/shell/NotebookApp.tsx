import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Api, type ConnectionStatus, type ExplorerPrefsRecord,
  type IdeaSnapshot, type IndexingProgress, type LayoutRecord, type Metric,
  type Project, type ProjectEvent, type ProjectPatchRequest, type Run, type RunGroup,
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

interface ProjectSnapshotCacheEntry {
  runs: Run[];
  groups: RunGroup[];
  catalog: Metric[];
  initialRunsLayout: LayoutRecord | null;
  initialExplorerPrefs: ExplorerPrefsRecord | null;
  customRunColors: Record<string, string>;
  ideaSnapshot: IdeaSnapshot | null;
}

const MAX_CACHED_PROJECTS = 6;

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
  const routePageRef = useRef(route.page);
  routePageRef.current = route.page;
  const dirtyFlagsRef = useRef({
    metrics: false,
    fullMetrics: false,
    runs: false,
    groups: false,
    ideas: false,
    episodes: false,
    samples: false,
    artifacts: false,
  });
  const lastMetricsRevKeyRef = useRef<string | null>(null);
  const lastMetricsRevsRef = useRef<Record<string, number>>({});
  const lastWsSectionsRef = useRef<Record<string, string> | null>(null);
  const lastRunIdSigRef = useRef<string>('');
  const projectCacheRef = useRef<Map<string, ProjectSnapshotCacheEntry>>(new Map());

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
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [indexingProgress, setIndexingProgress] = useState<IndexingProgress | null>(null);
  const [initialRunsLayout, setInitialRunsLayout] = useState<LayoutRecord | null>(null);
  const [initialRunsLayoutLoading, setInitialRunsLayoutLoading] = useState(false);
  const [initialExplorerPrefsState, setInitialExplorerPrefsState] = useState<
    { projectId: string; record: ExplorerPrefsRecord } | null
  >(null);
  const [ideaSnapshot, setIdeaSnapshot] = useState<IdeaSnapshot | null>(null);
  const [customRunColors, setCustomRunColors] = useState<Record<string, string>>({});
  const [revision, setRevision] = useState(0);
  const [metricsRevision, setMetricsRevision] = useState(0);
  const [samplesRevision, setSamplesRevision] = useState(0);
  const [episodesRevision, setEpisodesRevision] = useState(0);
  const [artifactsRevision, setArtifactsRevision] = useState(0);
  const [liveRunRevisions, setLiveRunRevisions] = useState<Map<string, number>>(() => new Map());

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

  const updateProjectCache = useCallback((
    projectId: string,
    patch: Partial<ProjectSnapshotCacheEntry>,
  ) => {
    const cache = projectCacheRef.current;
    const prev = cache.get(projectId) ?? {
      runs: [],
      groups: [],
      catalog: [],
      initialRunsLayout: null,
      initialExplorerPrefs: null,
      customRunColors: {},
      ideaSnapshot: null,
    };
    const next = { ...prev, ...patch };
    cache.delete(projectId);
    cache.set(projectId, next);
    while (cache.size > MAX_CACHED_PROJECTS) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
      else break;
    }
  }, []);

  function clearProjectData(nextProjectId?: string) {
    const cached = nextProjectId ? projectCacheRef.current.get(nextProjectId) : undefined;
    if (cached && nextProjectId) {
      setRuns(cached.runs);
      setGroups(cached.groups);
      setCatalog(cached.catalog);
      setInitialRunsLayout(cached.initialRunsLayout);
      setInitialExplorerPrefsState(
        cached.initialExplorerPrefs
          ? { projectId: nextProjectId, record: cached.initialExplorerPrefs }
          : null,
      );
      setIdeaSnapshot(cached.ideaSnapshot);
      setCustomRunColors(cached.customRunColors);
    } else {
      setRuns([]);
      setGroups([]);
      setCatalog([]);
      setInitialRunsLayout(null);
      setInitialExplorerPrefsState(null);
      setIdeaSnapshot(null);
      setCustomRunColors({});
    }
    setPendingUpdates(false);
    setCatalogLoading(false);
    setIndexingProgress(null);
    setInitialRunsLayoutLoading(false);
    setLiveRunRevisions(new Map());
    setInspectRunId(null);
    // Tabs are per project; keep the ones of the project being opened (e.g. the tab restored from the URL).
    const projectPrefix = route.project ? `#/p/${encodeURIComponent(route.project)}/` : null;
    setOpenTabs(prev => (projectPrefix ? prev.filter(tab => tab.key.startsWith(projectPrefix)) : []));
  }

  const loadIdeasData = useCallback(async (projectId: string, signal?: AbortSignal) => {
    if (projectScope.current.projectId !== projectId) return;
    const ideaData = await api.ideas(projectId, signal).catch(() => null);
    if (!signal?.aborted && projectScope.current.projectId === projectId) {
      setIdeaSnapshot(ideaData);
      updateProjectCache(projectId, { ideaSnapshot: ideaData });
    }
  }, [api, updateProjectCache]);

  const loadProjectData = useCallback(async (
    projectId: string,
    opts?: {
      includeLayout?: boolean;
      bumpMetricsRevision?: boolean;
      onlyGroupsAndRuns?: boolean;
      onlyIdeas?: boolean;
      skipGroups?: boolean;
    },
  ) => {
    if (projectScope.current.projectId !== projectId) return;
    if (opts?.onlyIdeas) {
      await loadIdeasData(projectId);
      return;
    }
    if (opts?.onlyGroupsAndRuns) {
      try {
        const [runList, groupList] = await Promise.all([
          api.runs(projectId),
          api.groups(projectId).catch(() => [] as RunGroup[]),
        ]);
        if (projectScope.current.projectId !== projectId) return;
        setRuns(runList);
        setGroups(groupList);
        updateProjectCache(projectId, { runs: runList, groups: groupList });
        setRevision(value => value + 1);
      } catch {
        // Non-blocking partial refresh
      }
      return;
    }
    projectRequest.current?.abort();
    const ctrl = new AbortController();
    projectRequest.current = ctrl;
    const { signal } = ctrl;
    const current = () => !signal.aborted && projectScope.current.projectId === projectId;
    const includeLayout = opts?.includeLayout ?? false;
    const hasCachedCatalog = Boolean(projectCacheRef.current.get(projectId)?.catalog.length);
    if (!hasCachedCatalog) setCatalogLoading(true);
    try {
      // Progressive hydration: commit each endpoint as soon as it resolves so
      // Runs / Groups / Catalog / Layout never block one another on large projects.
      let firstErr: unknown = null;
      const tasks: Promise<void>[] = [
        api.runs(projectId, signal).then(runList => {
          if (!current()) return;
          setRuns(runList);
          updateProjectCache(projectId, { runs: runList });
          const nextSig = runList.map(r => r.id).join('\u0001');
          if (lastRunIdSigRef.current !== '' && lastRunIdSigRef.current !== nextSig) {
            setArtifactsRevision(v => v + 1);
          }
          lastRunIdSigRef.current = nextSig;
        }).catch(err => {
          if (current() && !firstErr) firstErr = err;
        }),
        ...(opts?.skipGroups
          ? []
          : [
              api.groups(projectId, signal).then(groupList => {
                if (!current()) return;
                setGroups(groupList);
                updateProjectCache(projectId, { groups: groupList });
              }).catch(() => {
                if (!current()) return;
                setGroups([]);
              }),
            ]),
        api.catalog(projectId, signal).then(metricCatalog => {
          if (!current()) return;
          setCatalog(metricCatalog);
          updateProjectCache(projectId, { catalog: metricCatalog });
        }).catch(err => {
          if (current() && !firstErr) firstErr = err;
        }).finally(() => {
          if (current()) setCatalogLoading(false);
        }),
      ];
      if (includeLayout) {
        const hasCachedLayout = Boolean(projectCacheRef.current.get(projectId)?.initialRunsLayout);
        if (!hasCachedLayout) setInitialRunsLayoutLoading(true);
        tasks.push(
          api.getLayout(projectId, 'runs', signal).then(runsLayout => {
            if (!current()) return;
            setInitialRunsLayout(runsLayout);
            updateProjectCache(projectId, { initialRunsLayout: runsLayout });
          }).catch(() => {
            // Non-blocking layout fallback
          }).finally(() => {
            if (current()) setInitialRunsLayoutLoading(false);
          }),
          api.getExplorerPrefs(projectId, signal).then(explorerPrefs => {
            if (!current()) return;
            const nextColors = explorerPrefs.payload?.run_colors ?? {};
            setInitialExplorerPrefsState({ projectId, record: explorerPrefs });
            setCustomRunColors(nextColors);
            updateProjectCache(projectId, {
              initialExplorerPrefs: explorerPrefs,
              customRunColors: nextColors,
            });
          }).catch(() => {
            // Non-blocking explorer prefs fallback
          }),
        );
      }

      await Promise.all(tasks);
      if (!current()) return;
      if (firstErr) {
        throw firstErr;
      }
      setRevision(value => value + 1);
      if (opts?.bumpMetricsRevision) {
        setMetricsRevision(value => value + 1);
      }
      setPendingUpdates(false);
      setConnectionError(null);

      // Defer ideas snapshot unless the user is viewing Overview or Idea tabs
      if (routePageRef.current === 'overview' || routePageRef.current === 'idea') {
        void loadIdeasData(projectId, signal);
      }
    } catch (err) {
      if (!current()) return;
      setConnectionError(err instanceof Error ? err.message : 'Failed to load project data');
    } finally {
      if (projectRequest.current === ctrl) projectRequest.current = null;
    }
  }, [api, loadIdeasData, updateProjectCache]);

  // Lazy-load ideas snapshot only when navigating to Overview or Idea tabs
  useEffect(() => {
    if (!route.project) return;
    if ((route.page === 'overview' || route.page === 'idea') && ideaSnapshot === null) {
      const ctrl = new AbortController();
      void loadIdeasData(route.project, ctrl.signal);
      return () => ctrl.abort();
    }
  }, [route.project, route.page, ideaSnapshot, loadIdeasData]);

  useEffect(() => {
    clearProjectData(route.project);
    setConnectionError(null);
    if (!route.project) return;
    const projectId = route.project;
    dirtyFlagsRef.current = {
      metrics: false,
      fullMetrics: false,
      runs: false,
      groups: false,
      ideas: false,
      episodes: false,
      samples: false,
      artifacts: false,
    };
    lastMetricsRevKeyRef.current = null;
    lastMetricsRevsRef.current = {};
    lastWsSectionsRef.current = null;
    lastRunIdSigRef.current = '';
    void loadProjectData(projectId, { includeLayout: true });

    const flushDirty = () => {
      const flags = dirtyFlagsRef.current;
      if (
        !flags.metrics
        && !flags.fullMetrics
        && !flags.runs
        && !flags.groups
        && !flags.ideas
        && !flags.samples
        && !flags.episodes
        && !flags.artifacts
      ) return;
      if (projectRequest.current) return;
      const snap = { ...flags };
      dirtyFlagsRef.current = {
        metrics: false,
        fullMetrics: false,
        runs: false,
        groups: false,
        ideas: false,
        episodes: false,
        samples: false,
        artifacts: false,
      };
      if (snap.fullMetrics) {
        // Full resync after WS/tunnel reconnect or explicit reset
        void loadProjectData(projectId, { bumpMetricsRevision: true });
        setEpisodesRevision(v => v + 1);
        setSamplesRevision(v => v + 1);
        setArtifactsRevision(v => v + 1);
      } else if (snap.metrics) {
        // Live incremental update: refresh runs/catalog metadata without wiping unrelated runs' chart caches
        // and skip refetching groups unless workspace.changed also flagged a group mutation.
        void loadProjectData(projectId, {
          bumpMetricsRevision: false,
          skipGroups: !snap.groups,
        });
      } else if (snap.runs || snap.groups) {
        void loadProjectData(projectId, { onlyGroupsAndRuns: true });
      }
      if (snap.samples) setSamplesRevision(v => v + 1);
      if (snap.episodes) {
        setEpisodesRevision(v => v + 1);
      }
      if (snap.artifacts) {
        setArtifactsRevision(v => v + 1);
      }
      if (snap.ideas && (routePageRef.current === 'overview' || routePageRef.current === 'idea')) {
        void loadProjectData(projectId, { onlyIdeas: true });
      }
    };

    const coalesceTimer = window.setInterval(() => {
      if (autoRefreshRef.current) flushDirty();
    }, 2000);

    const handleWsEvent = (event: ProjectEvent) => {
      if (event.type === 'indexing.progress') {
        setIndexingProgress(event.active ? event : null);
        return;
      }
      if (event.type === 'connected') {
        if (event.reconnect) {
          dirtyFlagsRef.current.runs = true;
          dirtyFlagsRef.current.groups = true;
          dirtyFlagsRef.current.fullMetrics = true;
          dirtyFlagsRef.current.episodes = true;
          dirtyFlagsRef.current.artifacts = true;
          if (!autoRefreshRef.current) setPendingUpdates(true);
        }
        return;
      }
      if (event.type === 'metrics.changed') {
        const nextRevs = event.revisions ?? {};
        const revKey = JSON.stringify(nextRevs);
        if (lastMetricsRevKeyRef.current === null) {
          // Establish baseline from initial WS handshake without triggering redundant reload
          lastMetricsRevKeyRef.current = revKey;
          lastMetricsRevsRef.current = { ...nextRevs };
          setLiveRunRevisions(new Map(Object.entries(nextRevs)));
          return;
        }
        if (revKey === lastMetricsRevKeyRef.current) return;
        const prevRevs = lastMetricsRevsRef.current;
        const changedIds: string[] = [];
        for (const [rid, rev] of Object.entries(nextRevs)) {
          if (prevRevs[rid] !== rev) changedIds.push(rid);
        }
        lastMetricsRevKeyRef.current = revKey;
        lastMetricsRevsRef.current = { ...nextRevs };
        if (autoRefreshRef.current && changedIds.length > 0) {
          setLiveRunRevisions(prev => {
            const next = new Map(prev);
            for (const rid of changedIds) next.set(rid, nextRevs[rid]);
            return next;
          });
        }
        dirtyFlagsRef.current.metrics = true;
        if (!autoRefreshRef.current) setPendingUpdates(true);
        return;
      }
      if (event.type === 'workspace.changed') {
        const nextSections = event.sections ?? {};
        const prevSections = lastWsSectionsRef.current;
        lastWsSectionsRef.current = nextSections;
        // Rollout streams advance independently of metric catalog and run requests.
        // Revalidate the initial snapshot to close the HTTP / WS handshake race.
        const tracesChanged = nextSections.episodes !== prevSections?.episodes;
        const samplesChanged = nextSections.samples !== prevSections?.samples;
        if (autoRefreshRef.current) {
          if (tracesChanged) setEpisodesRevision(v => v + 1);
          if (samplesChanged) setSamplesRevision(v => v + 1);
        } else {
          if (tracesChanged) dirtyFlagsRef.current.episodes = true;
          if (samplesChanged) dirtyFlagsRef.current.samples = true;
          if (tracesChanged || samplesChanged) setPendingUpdates(true);
        }
        if (prevSections === null) {
          // Establish baseline without triggering redundant reload right after initial loadProjectData
          return;
        }
        // Ignore pure layout saves (section collapse/expand, color pick, pin) so they NEVER
        // reload runs or invalidate metric caches!
        let hasRelevantChange = false;
        if (nextSections.runs !== prevSections.runs) {
          dirtyFlagsRef.current.runs = true;
          hasRelevantChange = true;
        }
        if (nextSections.groups !== prevSections.groups) {
          dirtyFlagsRef.current.groups = true;
          hasRelevantChange = true;
        }
        if (nextSections.resources !== prevSections.resources) {
          dirtyFlagsRef.current.artifacts = true;
          hasRelevantChange = true;
        }
        if (nextSections.ideas !== prevSections.ideas || nextSections.notes !== prevSections.notes) {
          dirtyFlagsRef.current.ideas = true;
          hasRelevantChange = true;
        }
        if (hasRelevantChange && !autoRefreshRef.current) {
          setPendingUpdates(true);
        }
      }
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

  function handleSelectProject(id: string) {
    setActiveGroupId(null);
    setPendingIdeaNotePath(null);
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

  const handleSyncRunsLayout = useCallback(
    (projectId: string, record: LayoutRecord) => {
      if (projectScope.current.projectId === projectId) {
        setInitialRunsLayout(record);
        setInitialRunsLayoutLoading(false);
      }
      updateProjectCache(projectId, { initialRunsLayout: record });
    },
    [updateProjectCache],
  );

  const handleSyncExplorerPrefs = useCallback(
    (projectId: string, record: ExplorerPrefsRecord) => {
      const nextColors = record.payload?.run_colors;
      if (projectScope.current.projectId === projectId) {
        setInitialExplorerPrefsState({ projectId, record });
        if (nextColors) {
          setCustomRunColors(nextColors);
        }
      }
      updateProjectCache(projectId, {
        initialExplorerPrefs: record,
        ...(nextColors ? { customRunColors: nextColors } : {}),
      });
    },
    [updateProjectCache],
  );

  const handleSyncCustomRunColors = useCallback(
    (next: Record<string, string>) => {
      setCustomRunColors(next);
      const pid = projectScope.current.projectId;
      if (pid) updateProjectCache(pid, { customRunColors: next });
    },
    [updateProjectCache],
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
                const flags = dirtyFlagsRef.current;
                if (
                  next
                  && route.project
                  && (
                    flags.metrics
                    || flags.fullMetrics
                    || flags.runs
                    || flags.groups
                    || flags.ideas
                    || flags.samples
                    || flags.episodes
                    || flags.artifacts
                  )
                ) {
                  const needFull = flags.fullMetrics;
                  const needEpisodes = flags.episodes || needFull;
                  const needArtifacts = flags.artifacts || needFull;
                  dirtyFlagsRef.current = {
                    metrics: false,
                    fullMetrics: false,
                    runs: false,
                    groups: false,
                    ideas: false,
                    episodes: false,
                    samples: false,
                    artifacts: false,
                  };
                  setLiveRunRevisions(new Map(Object.entries(lastMetricsRevsRef.current)));
                  if (flags.samples || needFull) setSamplesRevision(v => v + 1);
                  if (needEpisodes) setEpisodesRevision(v => v + 1);
                  if (needArtifacts) setArtifactsRevision(v => v + 1);
                  void loadProjectData(route.project, { bumpMetricsRevision: needFull });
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
              if (route.project) void loadProjectData(route.project, { includeLayout: true, bumpMetricsRevision: true });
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
                    onSyncCustomRunColors={handleSyncCustomRunColors}
                    groups={groups}
                    catalog={catalog}
                    catalogLoading={catalogLoading}
                    indexingProgress={indexingProgress}
                    initialRunsLayout={initialRunsLayout}
                    initialRunsLayoutLoading={initialRunsLayoutLoading}
                    onSyncRunsLayout={record => handleSyncRunsLayout(activeProject.id, record)}
                    initialExplorerPrefs={
                      initialExplorerPrefsState?.projectId === activeProject.id
                        ? initialExplorerPrefsState.record
                        : null
                    }
                    onSyncExplorerPrefs={record => handleSyncExplorerPrefs(activeProject.id, record)}
                    revision={revision}
                    metricsRevision={metricsRevision}
                    episodesRevision={episodesRevision}
                    samplesRevision={samplesRevision}
                    artifactsRevision={artifactsRevision}
                    liveRunRevisions={liveRunRevisions}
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
                    onGroupsChanged={() => void loadProjectData(activeProject.id, { onlyGroupsAndRuns: true })}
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
                    projects={projects}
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
