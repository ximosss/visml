import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Api, MetricQueryResult, XAxis } from '../../lib/api';
import { useActivityScope } from '../../lib/useActivity';
import {
  buildWantedScopeKeys,
  computeRetryBackoffMs,
  enforceSeriesLruCap,
  mergeMonotonicMetricSeries,
  metricScopeKey,
  nextPendingBackoffDelayMs,
  normalizePriorityPanels,
  pickNextMetricTasks, requestPriority,
  scopeMetricId,
  type MetricPriority,
  type MetricScope,
  type NormalizedScopeRequest,
  type PanelQuerySpec,
  type PlannedMetricTask,
} from '../../lib/metricScheduler';

export type PanelQuery = PanelQuerySpec;
export type { MetricScope };
export { metricScopeKey };

interface MetricCacheEntry {
  projectId: string;
  envKey: string;
  scopes: Map<string, MetricScope>;
  /** `scope\0metricKey` -> Map<runId, loadedRevision> */
  loadedRunRevs: Map<string, Map<string, number>>;
  /** Insertion-ordered LRU of `scope\0metricKey` entries inside this project. */
  lruOrder: Set<string>;
}

interface ActiveRequest {
  id: number;
  controller: AbortController;
  priority: MetricPriority;
  scope: string;
  keys: string[];
  runIds: string[];
  tokens: string[];
}

const MAX_PROJECT_METRIC_CACHES = 3;
const MAX_CACHED_SCOPE_KEYS_PER_PROJECT = 320;
const MAX_CONCURRENT_P0 = 3;
const MAX_CONCURRENT_P1 = 1;
const P1_PREFETCH_DELAY_MS = 120;
const SYNC_INITIAL_SHOW_DELAY_MS = 400;
const SYNC_LIVE_STALL_DELAY_MS = 2500;
const SYNC_MIN_VISIBLE_MS = 500;

const PROJECT_METRIC_CACHE = new Map<string, MetricCacheEntry>();

function getProjectMetricCache(projectId: string, envKey: string): MetricCacheEntry | null {
  const hit = PROJECT_METRIC_CACHE.get(projectId);
  if (!hit || hit.envKey !== envKey) return null;
  PROJECT_METRIC_CACHE.delete(projectId);
  PROJECT_METRIC_CACHE.set(projectId, hit);
  return hit;
}

function setProjectMetricCache(entry: MetricCacheEntry): void {
  if (!entry.projectId) return;
  PROJECT_METRIC_CACHE.delete(entry.projectId);
  PROJECT_METRIC_CACHE.set(entry.projectId, entry);
  while (PROJECT_METRIC_CACHE.size > MAX_PROJECT_METRIC_CACHES) {
    const oldest = PROJECT_METRIC_CACHE.keys().next().value;
    if (oldest !== undefined) PROJECT_METRIC_CACHE.delete(oldest);
    else break;
  }
}

function touchLru(lru: Set<string>, key: string): void {
  lru.delete(key);
  lru.add(key);
}

/**
 * Viewport & pagination driven, preemptive, work-stealing metric loader:
 * - P0 (currently visible / expanded panels) preempts and aborts stale off-screen
 *   or P1 lookahead requests so scrolling and left/right paging respond immediately
 *   and trigger backend SQLite read cancellation (`read_guard`).
 * - Independent work-stealing worker slots (no `Promise.all` wave barrier) so one
 *   slow/heavy run never stalls fast sibling cards on the same page.
 * - Per-run revision tracking (`runRevisions`): live updates only refetch the single
 *   active run without invalidating or flashing any other run's cached curves.
 * - Bounded per-project Series LRU cache (`MAX_CACHED_SCOPE_KEYS_PER_PROJECT`) keeps
 *   browser memory flat across thousands of metrics; scrolling back up seamlessly
 *   reloads evicted metrics from the warm backend cache.
 */
export function useWorkspaceMetrics(
  api: Api,
  projectId: string,
  runs: string[],
  panels: PanelQuery[],
  axis: XAxis,
  range: [number, number] | null,
  revision: number,
  desiredMaxPoints = 450,
  runRowCounts?: ReadonlyMap<string, number>,
  runRevisions?: ReadonlyMap<string, number>,
  runByteCounts?: ReadonlyMap<string, number>,
) {
  const activityScope = useActivityScope();
  const activeRef = useRef(activityScope.isActive());
  activeRef.current = activityScope.isActive();
  const scopesRequested = useMemo(() => normalizePriorityPanels(panels, runs), [panels, runs]);
  const rangeKey = useMemo(() => JSON.stringify(range), [range]);
  const envKey = useMemo(
    () => JSON.stringify({ projectId, axis, rangeKey, revision, desiredMaxPoints }),
    [projectId, axis, rangeKey, revision, desiredMaxPoints],
  );
  const panelsSignature = useMemo(
    () =>
      scopesRequested
        .map(
          s =>
            `${s.scope}:${s.items
              .map(it => `${it.priority}:${it.key}=${it.runIds.join(',')}`)
              .join(';')}`,
        )
        .join('|'),
    [scopesRequested],
  );
  const runRevsSignature = useMemo(() => {
    if (!runRevisions || runRevisions.size === 0) return '';
    // Only hash revisions of runs currently requested so unrelated background runs don't re-trigger effects.
    const activeIds = new Set<string>();
    for (const spec of scopesRequested) {
      for (const item of spec.items) {
        for (const rid of item.runIds) activeIds.add(rid);
      }
    }
    const parts: string[] = [];
    for (const rid of activeIds) {
      const r = runRevisions.get(rid);
      if (r) parts.push(`${rid}:${r}`);
    }
    parts.sort();
    return parts.join(',');
  }, [runRevisions, scopesRequested]);

  const [state, setState] = useState<{
    projectId: string;
    scopes: Map<string, MetricScope>;
  } | null>(() => {
    const cached = getProjectMetricCache(projectId, envKey);
    return cached ? { projectId: cached.projectId, scopes: cached.scopes } : null;
  });
  const [inFlightP0, setInFlightP0] = useState(false);
  const [envSettled, setEnvSettled] = useState(() => Boolean(getProjectMetricCache(projectId, envKey)));
  const [syncing, setSyncing] = useState(false);
  const syncShownAtRef = useRef<number | null>(null);
  const [failure, setFailure] = useState<{ envKey: string; message: string } | null>(null);

  const cacheRef = useRef<MetricCacheEntry>({
    projectId: '',
    envKey: '',
    scopes: new Map(),
    loadedRunRevs: new Map(),
    lruOrder: new Set(),
  });

  const desiredRef = useRef<{
    projectId: string;
    desiredMaxPoints: number;
    envKey: string;
    scopesRequested: NormalizedScopeRequest[];
    runRowCounts?: ReadonlyMap<string, number>;
    runByteCounts?: ReadonlyMap<string, number>;
    runRevisions?: ReadonlyMap<string, number>;
  }>({
    projectId,
    desiredMaxPoints,
    envKey,
    scopesRequested,
    runRowCounts,
    runByteCounts,
    runRevisions,
  });
  desiredRef.current = {
    projectId,
    desiredMaxPoints,
    envKey,
    scopesRequested,
    runRowCounts,
    runByteCounts,
    runRevisions,
  };

  const activeRequestsRef = useRef<Map<number, ActiveRequest>>(new Map());
  const inFlightTokensRef = useRef<Set<string>>(new Set());
  const retryAttemptsRef = useRef<Map<string, number>>(new Map());
  const backoffUntilRef = useRef<Map<string, number>>(new Map());
  const retryTimerRef = useRef<number | null>(null);
  const nextReqIdRef = useRef(1);
  const epochRef = useRef(0);
  const prefetchTimerRef = useRef<number | null>(null);
  const pumpRef = useRef<((opts?: { force?: boolean; allowP1Now?: boolean }) => void) | null>(null);

  useEffect(() => {
    epochRef.current += 1;
    const myEpoch = epochRef.current;

    if (prefetchTimerRef.current !== null) {
      window.clearTimeout(prefetchTimerRef.current);
      prefetchTimerRef.current = null;
    }
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    for (const req of activeRequestsRef.current.values()) {
      req.controller.abort();
    }
    activeRequestsRef.current.clear();
    inFlightTokensRef.current.clear();
    retryAttemptsRef.current.clear();
    backoffUntilRef.current.clear();

    const moduleCached = getProjectMetricCache(projectId, envKey);
    if (moduleCached) {
      cacheRef.current = moduleCached;
      setState({ projectId, scopes: moduleCached.scopes });
      setEnvSettled(true);
    } else {
      setEnvSettled(false);
      const sameProject = cacheRef.current.projectId === projectId;
      if (!sameProject) {
        cacheRef.current = {
          projectId,
          envKey,
          scopes: new Map(),
          loadedRunRevs: new Map(),
          lruOrder: new Set(),
        };
        setState(null);
      } else if (cacheRef.current.envKey !== envKey) {
        // Keep stale curves on screen while revalidating under the new envKey (axis/range/manual refresh)
        cacheRef.current = {
          projectId,
          envKey,
          scopes: cacheRef.current.scopes,
          loadedRunRevs: new Map(),
          lruOrder: new Set(cacheRef.current.lruOrder),
        };
      }
    }

    const syncInFlightP0 = () => {
      let hasP0 = false;
      for (const req of activeRequestsRef.current.values()) {
        if (req.priority === 0) {
          hasP0 = true;
          break;
        }
      }
      setInFlightP0(hasP0);
    };

    const abortRequest = (req: ActiveRequest) => {
      activeRequestsRef.current.delete(req.id);
      for (const tok of req.tokens) inFlightTokensRef.current.delete(tok);
      req.controller.abort();
    };

    let paint: number | null = null;
    const commitResponse = (
      activeProject: string,
      task: PlannedMetricTask,
      data: MetricQueryResult,
    ) => {
      // Copy only the scopes written by this response or evicted below.
      const previous = cacheRef.current.scopes;
      const workingScopes = new Map(previous);
      const writable = (scope: string): MetricScope => {
        const current = workingScopes.get(scope);
        if (current && current !== previous.get(scope)) return current;
        const copy = {
          series: new Map(current?.series),
          axes: Object.assign(Object.create(null), current?.axes),
        };
        workingScopes.set(scope, copy);
        return copy;
      };
      const entry = writable(task.scope);

      const returnedByKey = new Map<string, MetricQueryResult['series']>();
      for (const item of data.series) {
        const list = returnedByKey.get(item.metric_key) ?? [];
        list.push(item);
        returnedByKey.set(item.metric_key, list);
      }

      let hasCatchup = false;
      const now = Date.now();
      for (const mk of task.body.metric_keys) {
        const sk = scopeMetricId(task.scope, mk);
        const loadedRevs = cacheRef.current.loadedRunRevs.get(sk) ?? new Map<string, number>();
        const merged = mergeMonotonicMetricSeries({
          existingRows: entry.series.get(mk) ?? [],
          returnedRows: returnedByKey.get(mk) ?? [],
          requestedRunIds: task.body.run_ids,
          targetRevs: task.targetRevs,
          serverWatermarks: data.watermark,
          loadedRevs,
        });
        entry.series.set(mk, merged.nextRows);
        const catchupSet = new Set(merged.catchupRunIds);
        for (const rid of task.body.run_ids) {
          const targetRev = task.targetRevs.get(rid) ?? 0;
          const tok = `${sk}\u0001${rid}\u0001${targetRev}`;
          retryAttemptsRef.current.delete(tok);
          if (catchupSet.has(rid)) {
            // Server returned a newer snapshot than displayed, but still below target:
            // schedule a short catch-up cooldown instead of fabricating targetRev.
            backoffUntilRef.current.set(tok, now + 500);
            hasCatchup = true;
          } else {
            backoffUntilRef.current.delete(tok);
          }
        }
        cacheRef.current.loadedRunRevs.set(sk, loadedRevs);
        touchLru(cacheRef.current.lruOrder, sk);
      }
      if (hasCatchup) {
        scheduleNextRetry();
      }

      for (const [id, axes] of Object.entries(data.axis_definitions ?? {})) {
        entry.axes[id] = { ...entry.axes[id], ...axes };
      }


      // Enforce bounded per-project LRU so scrolling across thousands of metrics never leaks RAM
      const { wantedAll } = buildWantedScopeKeys(desiredRef.current.scopesRequested);
      const evicted = enforceSeriesLruCap(
        cacheRef.current.lruOrder,
        MAX_CACHED_SCOPE_KEYS_PER_PROJECT,
        wantedAll,
      );
      for (const sk of evicted) {
        cacheRef.current.loadedRunRevs.delete(sk);
        const sep = sk.indexOf('\u0000');
        if (sep > 0) {
          const evScope = sk.slice(0, sep);
          const evKey = sk.slice(sep + 1);
          if (workingScopes.has(evScope)) writable(evScope).series.delete(evKey);
        }
      }

      cacheRef.current.scopes = workingScopes;
      setProjectMetricCache(cacheRef.current);
      // Keep the scheduler current immediately, but present at most one
      // immutable snapshot per frame when several requests finish together.
      if (paint === null) {
        paint = requestAnimationFrame(() => {
          paint = null;
          if (epochRef.current === myEpoch) {
            setState({ projectId: activeProject, scopes: cacheRef.current.scopes });
          }
        });
      }
      setFailure(null);
    };

    const scheduleNextRetry = () => {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      if (!activeRef.current) return;
      const target = desiredRef.current;
      const waitMs = nextPendingBackoffDelayMs({
        scopesRequested: target.scopesRequested,
        loadedRunRevs: cacheRef.current.loadedRunRevs,
        inFlightRunKeys: inFlightTokensRef.current,
        backoffUntil: backoffUntilRef.current,
        runRevisions: target.runRevisions,
        nowMs: Date.now(),
      });
      if (waitMs === null) return;
      retryTimerRef.current = window.setTimeout(() => {
        retryTimerRef.current = null;
        if (epochRef.current !== myEpoch || !activeRef.current) return;
        pump({ allowP1Now: false });
      }, waitMs);
    };

    const launchTask = (task: PlannedMetricTask) => {
      const id = nextReqIdRef.current++;
      const controller = new AbortController();
      const tokens: string[] = [];
      for (const mk of task.body.metric_keys) {
        const sk = scopeMetricId(task.scope, mk);
        for (const rid of task.body.run_ids) {
          const tok = `${sk}\u0001${rid}\u0001${task.targetRevs.get(rid) ?? 0}`;
          tokens.push(tok);
          inFlightTokensRef.current.add(tok);
        }
      }
      const req: ActiveRequest = {
        id,
        controller,
        priority: task.priority,
        scope: task.scope,
        keys: task.body.metric_keys,
        runIds: task.body.run_ids,
        tokens,
      };
      activeRequestsRef.current.set(id, req);
      syncInFlightP0();

      const activeProject = desiredRef.current.projectId;
      void api
        .query(activeProject, task.body, controller.signal)
        .then(data => {
          if (epochRef.current !== myEpoch || controller.signal.aborted) return;
          commitResponse(activeProject, task, data);
        })
        .catch(err => {
          if (epochRef.current !== myEpoch || controller.signal.aborted) return;
          if (err instanceof Error && err.name === 'AbortError') return;
          // Record exponential backoff for failed tokens so `.finally() -> pump()`
          // never hot-loops retries against a struggling backend or SSH tunnel.
          const now = Date.now();
          for (const tok of tokens) {
            const attempt = (retryAttemptsRef.current.get(tok) ?? 0) + 1;
            retryAttemptsRef.current.set(tok, attempt);
            const delayMs = computeRetryBackoffMs(attempt);
            backoffUntilRef.current.set(
              tok,
              delayMs === null ? Number.POSITIVE_INFINITY : now + delayMs,
            );
          }
          scheduleNextRetry();
          // Only surface errors for P0 visible panels; P1 lookahead failures fail silently
          if (req.priority === 0) {
            setFailure({
              envKey,
              message: err instanceof Error ? err.message : 'Failed to query metrics',
            });
          }
        })
        .finally(() => {
          if (activeRequestsRef.current.get(id) === req) {
            activeRequestsRef.current.delete(id);
            for (const tok of tokens) inFlightTokensRef.current.delete(tok);
          }
          if (epochRef.current !== myEpoch) return;
          syncInFlightP0();
          pump({ allowP1Now: false });
        });
    };

    const pump = (opts?: { force?: boolean; allowP1Now?: boolean }) => {
      if (epochRef.current !== myEpoch) return;
      const target = desiredRef.current;

      if (!activeRef.current) {
        if (prefetchTimerRef.current !== null) {
          window.clearTimeout(prefetchTimerRef.current);
          prefetchTimerRef.current = null;
        }
        if (retryTimerRef.current !== null) {
          window.clearTimeout(retryTimerRef.current);
          retryTimerRef.current = null;
        }
        for (const req of [...activeRequestsRef.current.values()]) {
          abortRequest(req);
        }
        syncInFlightP0();
        return;
      }

      if (opts?.force) {
        setEnvSettled(false);
        cacheRef.current.loadedRunRevs = new Map();
        retryAttemptsRef.current.clear();
        backoffUntilRef.current.clear();
        if (retryTimerRef.current !== null) {
          window.clearTimeout(retryTimerRef.current);
          retryTimerRef.current = null;
        }
        for (const req of [...activeRequestsRef.current.values()]) {
          abortRequest(req);
        }
      }

      const { wantedP0 } = buildWantedScopeKeys(target.scopesRequested);

      // Keep currently visible P0 keys hot in the LRU
      for (const sk of wantedP0) {
        if (cacheRef.current.lruOrder.has(sk)) {
          touchLru(cacheRef.current.lruOrder, sk);
        }
      }

      // 1. Preempt & cancel any in-flight request that scrolled out of P0 U P1
      for (const req of [...activeRequestsRef.current.values()]) {
        const priority = requestPriority(target.scopesRequested, req);
        if (priority === null) abortRequest(req);
        else req.priority = priority;
      }

      // 2. Plan P0 tasks first; if P0 needs slots currently held by P1 lookahead, abort P1 immediately
      let activeP0 = 0;
      let activeP1 = 0;
      for (const req of activeRequestsRef.current.values()) {
        if (req.priority === 0) activeP0 += 1;
        else activeP1 += 1;
      }

      const p0Capacity = MAX_CONCURRENT_P0 - activeP0;
      const nowMs = Date.now();
      if (p0Capacity > 0) {
        const p0Tasks = pickNextMetricTasks({
          scopesRequested: target.scopesRequested,
          loadedRunRevs: cacheRef.current.loadedRunRevs,
          inFlightRunKeys: inFlightTokensRef.current,
          backoffUntil: backoffUntilRef.current,
          nowMs,
          runRevisions: target.runRevisions,
          desiredMaxPoints: target.desiredMaxPoints,
          rowCounts: target.runRowCounts,
          byteCounts: target.runByteCounts,
          maxTasks: p0Capacity,
          allowPriority1: false,
        });
        if (p0Tasks.length > 0) {
          // Cancel any scheduled P1 timer and preempt active P1 workers if total concurrency would exceed budget
          if (prefetchTimerRef.current !== null) {
            window.clearTimeout(prefetchTimerRef.current);
            prefetchTimerRef.current = null;
          }
          let totalActive = activeP0 + activeP1;
          for (const req of [...activeRequestsRef.current.values()]) {
            if (totalActive + p0Tasks.length <= MAX_CONCURRENT_P0) break;
            if (req.priority === 1) {
              abortRequest(req);
              totalActive -= 1;
              activeP1 -= 1;
            }
          }
          for (const task of p0Tasks) {
            launchTask(task);
          }
          syncInFlightP0();
          return;
        }
      }

      // 3. Only when P0 is completely satisfied (0 active P0 & 0 pending P0), schedule P1 lookahead
      if (activeP0 > 0) {
        if (retryTimerRef.current === null && backoffUntilRef.current.size > 0) {
          scheduleNextRetry();
        }
        syncInFlightP0();
        return;
      }

      const hasLoadedP0 = target.scopesRequested.some(s =>
        s.items.some(it => {
          if (it.priority !== 0 || it.runIds.length === 0) return false;
          const loaded = cacheRef.current.loadedRunRevs.get(scopeMetricId(s.scope, it.key));
          return Boolean(loaded && it.runIds.some(rid => loaded.has(rid)));
        }),
      );
      if (hasLoadedP0) {
        setEnvSettled(true);
      }

      if (activeP1 < MAX_CONCURRENT_P1) {
        if (opts?.allowP1Now) {
          const p1Tasks = pickNextMetricTasks({
            scopesRequested: target.scopesRequested,
            loadedRunRevs: cacheRef.current.loadedRunRevs,
            inFlightRunKeys: inFlightTokensRef.current,
            backoffUntil: backoffUntilRef.current,
            nowMs,
            runRevisions: target.runRevisions,
            desiredMaxPoints: target.desiredMaxPoints,
            rowCounts: target.runRowCounts,
            byteCounts: target.runByteCounts,
            maxTasks: MAX_CONCURRENT_P1 - activeP1,
            allowPriority1: true,
          }).filter(t => t.priority === 1);
          for (const task of p1Tasks) {
            launchTask(task);
          }
        } else if (prefetchTimerRef.current === null) {
          prefetchTimerRef.current = window.setTimeout(() => {
            prefetchTimerRef.current = null;
            pump({ allowP1Now: true });
          }, P1_PREFETCH_DELAY_MS);
        }
      }

      if (retryTimerRef.current === null && backoffUntilRef.current.size > 0) {
        scheduleNextRetry();
      }
      syncInFlightP0();
    };

    pumpRef.current = pump;
    const unsubActivity = activityScope.subscribe(nextState => {
      activeRef.current = nextState === 'active';
      pump({ allowP1Now: false });
    });
    pump({ allowP1Now: false });

    return () => {
      unsubActivity();
      epochRef.current += 1;
      if (paint !== null) cancelAnimationFrame(paint);
      if (prefetchTimerRef.current !== null) {
        window.clearTimeout(prefetchTimerRef.current);
        prefetchTimerRef.current = null;
      }
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      for (const req of activeRequestsRef.current.values()) {
        req.controller.abort();
      }
      activeRequestsRef.current.clear();
      inFlightTokensRef.current.clear();
      retryAttemptsRef.current.clear();
      backoffUntilRef.current.clear();
      pumpRef.current = null;
    };
  }, [api, projectId, envKey, activityScope]);

  useEffect(() => {
    pumpRef.current?.({ allowP1Now: false });
  }, [panelsSignature, runRevsSignature]);

  const refresh = useCallback(() => {
    pumpRef.current?.({ force: true, allowP1Now: false });
  }, []);

  const isKeyPending = useCallback(
    (scope: string, keys: readonly string[], targetRunIds: readonly string[]): boolean => {
      if (!targetRunIds.length || !keys.length) return false;
      if ((state && state.projectId !== projectId) || cacheRef.current.envKey !== envKey) {
        return true;
      }
      const revs = desiredRef.current.runRevisions;
      for (const mk of keys) {
        const sk = scopeMetricId(scope, mk);
        const loaded = cacheRef.current.loadedRunRevs.get(sk);
        for (const rid of targetRunIds) {
          const loadedRev = loaded?.get(rid);
          // Once a (scope, key, run) has completed at least one fetch in this environment,
          // subsequent live-revision refreshes must not flip it back to initial-loading state
          // (which would unmount/remount empty charts or flash skeletons every live tick).
          if (loadedRev !== undefined) continue;
          const wantRev = revs?.get(rid) ?? 0;
          const tok = `${sk}\u0001${rid}\u0001${wantRev}`;
          if (backoffUntilRef.current.get(tok) === Number.POSITIVE_INFINITY) {
            continue;
          }
          return true;
        }
      }
      return false;
    },
    [projectId, envKey, state],
  );

  const scopes = state && state.projectId === projectId ? state.scopes : undefined;
  const error = failure?.envKey === envKey ? failure.message : null;
  const hasP0Work = scopesRequested.some(s =>
    s.items.some(it => it.priority === 0 && it.runIds.length > 0),
  );
  const loading = hasP0Work && (inFlightP0 || (!scopes && !error));

  // Suppress rapid live-refresh flicker: routine background updates after initial load
  // stay silent unless a fetch actually stalls, while cold/config loads wait briefly
  // before showing and hold long enough to never strobe.
  useEffect(() => {
    if (loading) {
      if (syncing) return;
      const delayMs = envSettled ? SYNC_LIVE_STALL_DELAY_MS : SYNC_INITIAL_SHOW_DELAY_MS;
      const timer = window.setTimeout(() => {
        syncShownAtRef.current = Date.now();
        setSyncing(true);
      }, delayMs);
      return () => window.clearTimeout(timer);
    }
    if (!syncing) return;
    const elapsed =
      syncShownAtRef.current !== null ? Date.now() - syncShownAtRef.current : SYNC_MIN_VISIBLE_MS;
    const remaining = Math.max(0, SYNC_MIN_VISIBLE_MS - elapsed);
    if (remaining === 0) {
      syncShownAtRef.current = null;
      setSyncing(false);
      return;
    }
    const timer = window.setTimeout(() => {
      syncShownAtRef.current = null;
      setSyncing(false);
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [loading, envSettled, syncing]);

  return {
    scopes,
    error,
    refresh,
    loading,
    syncing,
    isKeyPending,
  };
}
