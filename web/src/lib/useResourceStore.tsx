import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type { Api } from './api';
import {
  ProjectResourceStore,
  type ProjectResourceKey,
  type ProjectResourceMap,
  type ProjectSyncSnapshot,
  type ResourceSnapshot,
} from './resourceStore';
import { useActivityScope } from './useActivity';

const ResourceStoreContext = createContext<ProjectResourceStore | null>(null);

export function createApiResourceStore(api: Api): ProjectResourceStore {
  return new ProjectResourceStore({
    fetchers: {
      runs: (projectId, signal) => api.runs(projectId, signal),
      groups: (projectId, signal) => api.groups(projectId, signal),
      catalog: (projectId, signal) => api.catalog(projectId, signal),
      ideas: (projectId, signal) => api.ideas(projectId, signal),
      runsLayout: async (projectId, signal) => {
        if (typeof api.getSavedLayout === 'function') {
          const saved = await api.getSavedLayout(projectId, 'runs', signal);
          if (saved.payload) {
            return { ...saved, payload: saved.payload, missing_metrics: [], new_metrics: [] };
          }
        }
        return api.getLayout(projectId, 'runs', signal);
      },
      explorerPrefs: (projectId, signal) => api.getExplorerPrefs(projectId, signal),
      tableCatalog: (projectId, signal) => api.tableCatalog(projectId, signal, true),
      artifactsCatalog: (projectId, signal) => api.artifacts(projectId, signal),
    },
  });
}

export function ResourceStoreProvider({
  store,
  children,
}: {
  store: ProjectResourceStore;
  children: ReactNode;
}) {
  return (
    <ResourceStoreContext.Provider value={store}>
      {children}
    </ResourceStoreContext.Provider>
  );
}

export function useResourceStore(): ProjectResourceStore {
  const store = useContext(ResourceStoreContext);
  if (!store) {
    throw new Error('useResourceStore must be used inside <ResourceStoreProvider>');
  }
  return store;
}

const EMPTY_SYNC_SNAPSHOT: ProjectSyncSnapshot = {
  autoRefresh: true,
  pendingUpdates: false,
  metricsEpoch: 0,
  liveRunRevisions: new Map(),
  episodesVersion: '0:',
  samplesVersion: '0:',
  artifactsVersion: '0:',
};

export function useProjectSyncState(
  projectId: string,
  storeOverride?: ProjectResourceStore,
): ProjectSyncSnapshot {
  const ctxStore = useContext(ResourceStoreContext);
  const store = storeOverride ?? ctxStore;
  const subscribe = useCallback(
    (onStoreChange: () => void) => (store && projectId ? store.subscribeSync(projectId, onStoreChange) : () => {}),
    [store, projectId],
  );
  const getSnapshot = useCallback(
    () => (store && projectId ? store.getSyncSnapshot(projectId) : EMPTY_SYNC_SNAPSHOT),
    [store, projectId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useProjectResource<K extends ProjectResourceKey>(
  projectId: string,
  key: K,
  opts?: { enabled?: boolean; store?: ProjectResourceStore },
): ResourceSnapshot<ProjectResourceMap[K]> & { retry: () => void } {
  const ctxStore = useContext(ResourceStoreContext);
  const store = opts?.store ?? ctxStore;
  if (!store) {
    throw new Error('useProjectResource must be used inside <ResourceStoreProvider> or given opts.store');
  }
  const activityScope = useActivityScope();
  const enabled = opts?.enabled ?? true;

  const subscribe = useCallback(
    (onStoreChange: () => void) => store.observe(projectId, key, activityScope, onStoreChange, enabled),
    [store, projectId, key, activityScope, enabled],
  );
  const getSnapshot = useCallback(
    () => store.getSnapshot(projectId, key),
    [store, projectId, key],
  );
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const retry = useCallback(() => {
    if (projectId) store.invalidate(projectId, key);
  }, [store, projectId, key]);

  // Keep reference stability when snapshot fields haven't changed
  return useMemo(() => ({ ...snap, retry }), [snap, retry]);
}

/** Utility hook to wire a ProjectResourceStore lifecycle to an Api instance (StrictMode-safe). */
export function useApiResourceStore(api: Api): ProjectResourceStore {
  const store = useMemo(() => createApiResourceStore(api), [api]);
  useEffect(() => () => store.cancelAllWork(), [store]);
  return store;
}
