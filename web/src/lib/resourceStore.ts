/**
 * Version-driven, activity-aware project resource store (pure TypeScript).
 *
 * Single source of truth for project-scoped snapshots and backend version
 * vectors. Enforces one invariant per resource:
 *
 *   isStale = data === null || (observedVersion !== null && observedVersion !== loadedVersion)
 *
 * Key guarantees:
 * - In-flight coalescing: newer WS versions advance `observedVersion` without
 *   aborting an active request for the same `(projectId, key)`, preventing
 *   request starvation under continuous updates; on completion, stale slots
 *   schedule one catch-up fetch.
 * - Unproven initial loads: local `__initial__` fetches are NEVER forged into
 *   a WS digest without server proof; the first WS digest reconciles cleanly.
 * - Scoped invalidation: single-resource `invalidate(pid, key)` advances only
 *   that slot's local sequence (`manualSeq`), never the project-wide epoch.
 * - Orthogonal layout revalidation: `runsLayout` and `explorerPrefs` revalidate
 *   on project session re-entry and external `layouts` digest changes without
 *   invalidating runs, metrics, tables, ideas, or artifacts.
 */

import type {
  ArtifactCatalogEntry,
  ExplorerPrefsRecord,
  IdeaSnapshot,
  LayoutRecord,
  Metric,
  ProjectEvent,
  Run,
  RunGroup,
  TableCatalogEntry,
  WorkspaceSectionKey,
} from './api';
import type { ActivityScope } from './viewActivity';

export interface ProjectResourceMap {
  runs: Run[];
  groups: RunGroup[];
  catalog: Metric[];
  ideas: IdeaSnapshot | null;
  runsLayout: LayoutRecord;
  explorerPrefs: ExplorerPrefsRecord;
  tableCatalog: TableCatalogEntry[];
  artifactsCatalog: ArtifactCatalogEntry[];
}

export type ProjectResourceKey = keyof ProjectResourceMap;

export type ResourceStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface ResourceSnapshot<T> {
  data: T | null;
  observedVersion: string | null;
  loadedVersion: string | null;
  status: ResourceStatus;
  error: string | null;
  stale: boolean;
}

export interface ProjectSyncSnapshot {
  autoRefresh: boolean;
  pendingUpdates: boolean;
  metricsEpoch: number;
  liveRunRevisions: ReadonlyMap<string, number>;
  episodesVersion: string;
  samplesVersion: string;
  artifactsVersion: string;
}

export type ResourceFetcherMap = {
  [K in ProjectResourceKey]: (
    projectId: string,
    signal: AbortSignal,
  ) => Promise<ProjectResourceMap[K]>;
};

export interface ProjectResourceStoreOptions {
  fetchers: ResourceFetcherMap;
  maxProjects?: number;
  /** Coalesce window for high-frequency `metrics.changed` metadata refreshes (runs & catalog). */
  metricsMetadataCoalesceMs?: number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  now?: () => number;
}

/** Domain data resources tracked for WS reconnect & `pendingUpdates` indicator. */
const DATA_WS_RESOURCES: readonly ProjectResourceKey[] = [
  'runs',
  'groups',
  'catalog',
  'ideas',
  'tableCatalog',
  'artifactsCatalog',
];

/** Orthogonal layout preference resources revalidated independently of data domains. */
const LAYOUT_RESOURCES: readonly ProjectResourceKey[] = [
  'runsLayout',
  'explorerPrefs',
];

const INITIAL_VERSION = '__initial__';

const EMPTY_RESOURCE_SNAPSHOT: ResourceSnapshot<never> = Object.freeze({
  data: null,
  observedVersion: null,
  loadedVersion: null,
  status: 'idle',
  error: null,
  stale: false,
});

const EMPTY_SYNC_SNAPSHOT_AUTO: ProjectSyncSnapshot = Object.freeze({
  autoRefresh: true,
  pendingUpdates: false,
  metricsEpoch: 0,
  liveRunRevisions: new Map<string, number>(),
  episodesVersion: '0:',
  samplesVersion: '0:',
  artifactsVersion: '0:',
});

const EMPTY_SYNC_SNAPSHOT_PAUSED: ProjectSyncSnapshot = Object.freeze({
  autoRefresh: false,
  pendingUpdates: false,
  metricsEpoch: 0,
  liveRunRevisions: new Map<string, number>(),
  episodesVersion: '0:',
  samplesVersion: '0:',
  artifactsVersion: '0:',
});

interface InternalSlot<T> {
  data: T | null;
  /** Authoritative version derived from WS / reconnect / project refresh. */
  wsVersion: string | null;
  /** Slot-local manual/re-entry sequence (never bumps sibling slots). */
  manualSeq: number;
  /** Effective observed version (`wsVersion` + `manualSeq`). */
  observedVersion: string | null;
  loadedVersion: string | null;
  status: ResourceStatus;
  error: string | null;
  snapshot: ResourceSnapshot<T>;
  controller: AbortController | null;
  inFlightTarget: string | null;
  coalesceTimer: ReturnType<typeof setTimeout> | null;
  lastSettledAt: number | null;
  activeConsumers: number;
  listeners: Set<() => void>;
}

interface ProjectBucket {
  projectId: string;
  slots: Record<ProjectResourceKey, InternalSlot<unknown>>;
  wsBaselineEstablished: boolean;
  metricsBaselineEstablished: boolean;
  /** True once this bucket has established its very first metrics/sections baseline (never reset on re-entry). */
  hasInitialMetricsBaseline: boolean;
  hasInitialSectionsBaseline: boolean;
  /** Deferred metricsEpoch bump queued when WS reconnects while autoRefresh is paused. */
  pendingMetricsEpochBump: boolean;
  wsSections: Partial<Record<WorkspaceSectionKey, string>>;
  metricsRevSig: string | null;
  /** Latest run revisions observed from WS `metrics.changed`. */
  observedRunRevisions: Map<string, number>;
  /** Published run revisions visible to metric charts (frozen while autoRefresh=false). */
  publishedRunRevisions: Map<string, number>;
  /** Project-wide epoch bumped ONLY on full `refreshProject` or WS reconnect (for stream versions). */
  refreshEpoch: number;
  metricsEpoch: number;
  episodesVersion: string;
  samplesVersion: string;
  artifactsVersion: string;
  /** Latest WS section digests kept even when autoRefresh=false to detect pending updates. */
  observedEpisodesDigest: string | null;
  publishedEpisodesDigest: string | null;
  observedSamplesDigest: string | null;
  publishedSamplesDigest: string | null;
  observedResourcesDigest: string | null;
  publishedResourcesDigest: string | null;
  syncSnapshot: ProjectSyncSnapshot;
  syncListeners: Set<() => void>;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function isMonotonicRevisionKey(key: ProjectResourceKey): boolean {
  return key === 'runsLayout' || key === 'explorerPrefs';
}

function readNumericRevision(value: unknown): number | null {
  if (value && typeof value === 'object' && 'revision' in value) {
    const rev = (value as { revision?: unknown }).revision;
    if (typeof rev === 'number' && Number.isFinite(rev)) return rev;
  }
  return null;
}

function isStrictlyOlderRevision(
  key: ProjectResourceKey,
  current: unknown,
  incoming: unknown,
): boolean {
  if (!isMonotonicRevisionKey(key)) return false;
  const curRev = readNumericRevision(current);
  const incRev = readNumericRevision(incoming);
  return curRev !== null && incRev !== null && incRev < curRev;
}

function computeObservedVersion(wsVersion: string | null, manualSeq: number): string | null {
  if (wsVersion === null) {
    return manualSeq > 0 ? `__manual__:${manualSeq}` : null;
  }
  return manualSeq > 0 ? `${wsVersion}#m${manualSeq}` : wsVersion;
}

function makeSlotSnapshot<T>(slot: InternalSlot<T>): ResourceSnapshot<T> {
  const stale =
    slot.data === null ||
    (slot.observedVersion !== null && slot.observedVersion !== slot.loadedVersion);
  return {
    data: slot.data,
    observedVersion: slot.observedVersion,
    loadedVersion: slot.loadedVersion,
    status: slot.status,
    error: slot.error,
    stale,
  };
}

function createEmptySlot<T>(): InternalSlot<T> {
  return {
    data: null,
    wsVersion: null,
    manualSeq: 0,
    observedVersion: null,
    loadedVersion: null,
    status: 'idle',
    error: null,
    snapshot: {
      data: null,
      observedVersion: null,
      loadedVersion: null,
      status: 'idle',
      error: null,
      stale: true,
    },
    controller: null,
    inFlightTarget: null,
    coalesceTimer: null,
    lastSettledAt: null,
    activeConsumers: 0,
    listeners: new Set(),
  };
}

function mapsEqual(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

function computeSectionVersion(
  refreshEpoch: number,
  digest: string | null,
): string {
  return `${refreshEpoch}:${digest ?? ''}`;
}

export class ProjectResourceStore {
  private readonly fetchers: ResourceFetcherMap;
  private readonly resourceKeys: readonly ProjectResourceKey[];
  private readonly maxProjects: number;
  private readonly metricsMetadataCoalesceMs: number;
  private readonly setTimerFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimerFn: (handle: ReturnType<typeof setTimeout>) => void;
  private readonly nowFn: () => number;
  private readonly buckets = new Map<string, ProjectBucket>();
  private autoRefresh = true;

  constructor(options: ProjectResourceStoreOptions) {
    this.fetchers = options.fetchers;
    this.resourceKeys = Object.keys(options.fetchers) as ProjectResourceKey[];
    this.maxProjects = Math.max(1, options.maxProjects ?? 6);
    this.metricsMetadataCoalesceMs = Math.max(0, options.metricsMetadataCoalesceMs ?? 4000);
    this.setTimerFn = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimerFn = options.clearTimer ?? (h => clearTimeout(h));
    this.nowFn = options.now ?? (() => Date.now());
  }

  private remainingMetadataCooldownMs(slot: InternalSlot<unknown>): number {
    if (
      this.metricsMetadataCoalesceMs <= 0 ||
      slot.loadedVersion === null ||
      slot.loadedVersion === INITIAL_VERSION ||
      slot.lastSettledAt === null
    ) {
      return 0;
    }
    const elapsed = Math.max(0, this.nowFn() - slot.lastSettledAt);
    return Math.max(0, this.metricsMetadataCoalesceMs - elapsed);
  }

  getAutoRefresh(): boolean {
    return this.autoRefresh;
  }

  setAutoRefresh(enabled: boolean): void {
    if (this.autoRefresh === enabled) return;
    this.autoRefresh = enabled;
    for (const bucket of this.buckets.values()) {
      if (enabled) {
        if (bucket.pendingMetricsEpochBump) {
          bucket.metricsEpoch += 1;
          bucket.pendingMetricsEpochBump = false;
        }
        this.publishStreamVersions(bucket);
      }
      this.emitSync(bucket);
      if (enabled) {
        for (const key of this.resourceKeys) {
          this.maybeSchedule(bucket, key, 0);
        }
      }
    }
  }

  private getOrCreateBucket(projectId: string): ProjectBucket {
    const existing = this.buckets.get(projectId);
    if (existing) {
      this.buckets.delete(projectId);
      this.buckets.set(projectId, existing);
      return existing;
    }

    const slots = {} as Record<ProjectResourceKey, InternalSlot<unknown>>;
    for (const key of this.resourceKeys) {
      slots[key] = createEmptySlot();
    }

    const bucket: ProjectBucket = {
      projectId,
      slots,
      wsBaselineEstablished: false,
      metricsBaselineEstablished: false,
      hasInitialMetricsBaseline: false,
      hasInitialSectionsBaseline: false,
      pendingMetricsEpochBump: false,
      wsSections: {},
      metricsRevSig: null,
      observedRunRevisions: new Map(),
      publishedRunRevisions: new Map(),
      refreshEpoch: 0,
      metricsEpoch: 0,
      episodesVersion: '0:',
      samplesVersion: '0:',
      artifactsVersion: '0:',
      observedEpisodesDigest: null,
      publishedEpisodesDigest: null,
      observedSamplesDigest: null,
      publishedSamplesDigest: null,
      observedResourcesDigest: null,
      publishedResourcesDigest: null,
      syncSnapshot: {
        autoRefresh: this.autoRefresh,
        pendingUpdates: false,
        metricsEpoch: 0,
        liveRunRevisions: new Map(),
        episodesVersion: '0:',
        samplesVersion: '0:',
        artifactsVersion: '0:',
      },
      syncListeners: new Set(),
    };

    this.buckets.set(projectId, bucket);
    this.evictOldProjects(projectId);
    return bucket;
  }

  private evictOldProjects(protectedProjectId: string): void {
    while (this.buckets.size > this.maxProjects) {
      let victim: string | undefined;
      for (const [pid, b] of this.buckets) {
        if (pid === protectedProjectId) continue;
        const hasActive = this.resourceKeys.some(k => b.slots[k].activeConsumers > 0);
        if (!hasActive) {
          victim = pid;
          break;
        }
      }
      if (!victim) break;
      const b = this.buckets.get(victim)!;
      this.cancelBucketWork(b);
      this.buckets.delete(victim);
    }
  }

  private cancelBucketWork(bucket: ProjectBucket): void {
    for (const key of this.resourceKeys) {
      this.cancelSlotWork(bucket.slots[key]);
    }
  }

  private cancelSlotWork<T>(slot: InternalSlot<T>): void {
    if (slot.coalesceTimer !== null) {
      this.clearTimerFn(slot.coalesceTimer);
      slot.coalesceTimer = null;
    }
    if (slot.controller) {
      slot.controller.abort();
      slot.controller = null;
      slot.inFlightTarget = null;
      if (slot.status === 'loading') {
        slot.status = slot.data !== null ? 'ready' : 'idle';
        this.emitSlot(slot);
      }
    }
  }

  private emitSlot<T>(slot: InternalSlot<T>): void {
    slot.snapshot = makeSlotSnapshot(slot);
    for (const fn of [...slot.listeners]) fn();
  }

  private computePendingUpdates(bucket: ProjectBucket): boolean {
    if (this.autoRefresh) return false;
    if (bucket.pendingMetricsEpochBump) return true;
    for (const key of DATA_WS_RESOURCES) {
      const slot = bucket.slots[key];
      if (
        slot.loadedVersion !== null &&
        slot.observedVersion !== null &&
        slot.observedVersion !== slot.loadedVersion
      ) {
        return true;
      }
    }
    if (!mapsEqual(bucket.observedRunRevisions, bucket.publishedRunRevisions)) {
      return true;
    }
    if (bucket.observedEpisodesDigest !== bucket.publishedEpisodesDigest) {
      return true;
    }
    if (bucket.observedSamplesDigest !== bucket.publishedSamplesDigest) {
      return true;
    }
    if (bucket.observedResourcesDigest !== bucket.publishedResourcesDigest) {
      return true;
    }
    return false;
  }

  private publishStreamVersions(bucket: ProjectBucket): void {
    if (!mapsEqual(bucket.observedRunRevisions, bucket.publishedRunRevisions)) {
      bucket.publishedRunRevisions = new Map(bucket.observedRunRevisions);
    }
    bucket.publishedEpisodesDigest = bucket.observedEpisodesDigest;
    bucket.publishedSamplesDigest = bucket.observedSamplesDigest;
    bucket.publishedResourcesDigest = bucket.observedResourcesDigest;
    bucket.episodesVersion = computeSectionVersion(
      bucket.refreshEpoch,
      bucket.publishedEpisodesDigest,
    );
    bucket.samplesVersion = computeSectionVersion(
      bucket.refreshEpoch,
      bucket.publishedSamplesDigest,
    );
    bucket.artifactsVersion = computeSectionVersion(
      bucket.refreshEpoch,
      bucket.publishedResourcesDigest,
    );
  }

  private emitSync(bucket: ProjectBucket): void {
    const next: ProjectSyncSnapshot = {
      autoRefresh: this.autoRefresh,
      pendingUpdates: this.computePendingUpdates(bucket),
      metricsEpoch: bucket.metricsEpoch,
      liveRunRevisions: bucket.publishedRunRevisions,
      episodesVersion: bucket.episodesVersion,
      samplesVersion: bucket.samplesVersion,
      artifactsVersion: bucket.artifactsVersion,
    };
    const prev = bucket.syncSnapshot;
    if (
      prev.autoRefresh === next.autoRefresh &&
      prev.pendingUpdates === next.pendingUpdates &&
      prev.metricsEpoch === next.metricsEpoch &&
      prev.liveRunRevisions === next.liveRunRevisions &&
      prev.episodesVersion === next.episodesVersion &&
      prev.samplesVersion === next.samplesVersion &&
      prev.artifactsVersion === next.artifactsVersion
    ) {
      return;
    }
    bucket.syncSnapshot = next;
    for (const fn of [...bucket.syncListeners]) fn();
  }

  private isSlotStale<T>(slot: InternalSlot<T>): boolean {
    return (
      slot.data === null ||
      (slot.observedVersion !== null && slot.observedVersion !== slot.loadedVersion)
    );
  }

  private maybeSchedule<K extends ProjectResourceKey>(
    bucket: ProjectBucket,
    key: K,
    delayMs: number,
    force = false,
  ): void {
    const slot = bucket.slots[key];
    if (slot.activeConsumers <= 0) return;

    const needsInitial = slot.data === null && slot.loadedVersion === null;
    const isStale = this.isSlotStale(slot);
    if (!force && !isStale) return;
    // When autoRefresh is paused, still allow initial load of an uncached resource
    // so navigating to a fresh tab never renders blank, but suppress live updates.
    if (!force && !this.autoRefresh && !needsInitial) return;

    const targetVersion = slot.observedVersion ?? INITIAL_VERSION;

    // Coalesce behind an already in-flight request for the same (projectId, key):
    // never starve long requests when WS pushes faster than query latency.
    // On completion, the `.then()` handler checks `isSlotStale` and performs a single catch-up.
    if (!force && slot.controller) {
      return;
    }

    if (delayMs > 0 && !needsInitial && !force) {
      if (slot.coalesceTimer !== null) return;
      slot.coalesceTimer = this.setTimerFn(() => {
        slot.coalesceTimer = null;
        this.maybeSchedule(bucket, key, 0, false);
      }, delayMs);
      return;
    }

    if (slot.coalesceTimer !== null) {
      this.clearTimerFn(slot.coalesceTimer);
      slot.coalesceTimer = null;
    }

    // Only explicit forced refresh/retry aborts an existing in-flight request.
    if (slot.controller) {
      slot.controller.abort();
      slot.controller = null;
      slot.inFlightTarget = null;
    }

    const ctrl = new AbortController();
    slot.controller = ctrl;
    slot.inFlightTarget = targetVersion;
    slot.status = 'loading';
    slot.error = null;
    this.emitSlot(slot);

    const fetcher = this.fetchers[key];
    fetcher(bucket.projectId, ctrl.signal)
      .then(data => {
        if (ctrl.signal.aborted || slot.controller !== ctrl) return;
        const resolvedVersion = slot.inFlightTarget ?? targetVersion;
        slot.controller = null;
        slot.inFlightTarget = null;
        // Guard versioned layout records against stale GET responses overwriting newer confirmed saves.
        if (!isStrictlyOlderRevision(key, slot.data, data)) {
          slot.data = data;
        }
        slot.loadedVersion = resolvedVersion;
        slot.lastSettledAt = this.nowFn();
        slot.status = 'ready';
        slot.error = null;
        this.emitSlot(slot);
        this.emitSync(bucket);
        // Reconcile once if a newer authoritative version arrived while this fetch was in flight.
        // Heavy live-metadata slots (`runs`, `catalog`, and metrics-driven `ideas` ticks)
        // honor `metricsMetadataCoalesceMs` so high-frequency metric appends cannot spin them
        // into a back-to-back refetch loop; Markdown note edits still catch up immediately.
        if (this.isSlotStale(slot) && this.autoRefresh) {
          let catchUpDelayMs = 0;
          if (key === 'runs' || key === 'catalog') {
            catchUpDelayMs = this.metricsMetadataCoalesceMs;
          } else if (key === 'ideas') {
            const notesPart = (v: string | null) => {
              if (!v) return '';
              const idx = v.indexOf('|n:');
              return idx >= 0 ? v.slice(idx) : '';
            };
            const notesChangedInFlight =
              notesPart(resolvedVersion) !== notesPart(slot.observedVersion);
            if (!notesChangedInFlight) {
              catchUpDelayMs = this.metricsMetadataCoalesceMs;
            }
          }
          this.maybeSchedule(bucket, key, catchUpDelayMs);
        }
      })
      .catch(err => {
        if (ctrl.signal.aborted || slot.controller !== ctrl) return;
        const failedTarget = slot.inFlightTarget ?? targetVersion;
        slot.controller = null;
        slot.inFlightTarget = null;
        if (isAbortError(err)) {
          slot.status = slot.data !== null ? 'ready' : 'idle';
          this.emitSlot(slot);
          return;
        }
        slot.status = 'error';
        slot.error = err instanceof Error ? err.message : String(err);
        this.emitSlot(slot);
        this.emitSync(bucket);
        // If a newer version arrived before the older request failed, try the newer target once.
        if (
          this.autoRefresh &&
          slot.activeConsumers > 0 &&
          slot.observedVersion !== null &&
          slot.observedVersion !== failedTarget
        ) {
          this.maybeSchedule(bucket, key, 0);
        }
      });
  }

  private advanceResourceVersion(
    bucket: ProjectBucket,
    key: ProjectResourceKey,
    nextWsVersion: string,
    opts?: { delayMs?: number },
  ): void {
    const slot = bucket.slots[key];
    if (slot.wsVersion === nextWsVersion) return;
    slot.wsVersion = nextWsVersion;
    slot.observedVersion = computeObservedVersion(slot.wsVersion, slot.manualSeq);
    this.emitSlot(slot);
    this.maybeSchedule(bucket, key, opts?.delayMs ?? 0);
  }

  /**
   * Reset WS session handshake flags when opening/re-entering a project.
   * Subsequent WS handshake digests cleanly revalidate only changed domains
   * (including `runsLayout` & `explorerPrefs`) without clobbering paused stream baselines.
   */
  beginProjectSession(projectId: string): void {
    if (!projectId) return;
    const bucket = this.getOrCreateBucket(projectId);
    bucket.wsBaselineEstablished = false;
    bucket.metricsBaselineEstablished = false;
    this.emitSync(bucket);
  }

  /**
   * Ingest a backend WebSocket event.
   * Purely updates authoritative observed versions and lets active consumers reconcile.
   */
  applyWsEvent(projectId: string, event: ProjectEvent): void {
    if (!projectId) return;
    const bucket = this.getOrCreateBucket(projectId);

    if (event.type === 'connected') {
      if (event.reconnect) {
        bucket.refreshEpoch += 1;
        bucket.wsBaselineEstablished = true;
        bucket.metricsBaselineEstablished = true;
        if (this.autoRefresh) {
          bucket.metricsEpoch += 1;
        } else {
          bucket.pendingMetricsEpochBump = true;
        }
        for (const key of [...DATA_WS_RESOURCES, ...LAYOUT_RESOURCES]) {
          const slot = bucket.slots[key];
          // Advance slot-local sequence without overwriting `wsVersion` so the mandatory
          // post-reconnect `workspace.changed` snapshot doesn't trigger a duplicate wave-2 fetch.
          slot.manualSeq += 1;
          slot.observedVersion = computeObservedVersion(slot.wsVersion, slot.manualSeq);
          this.emitSlot(slot);
          this.maybeSchedule(bucket, key, 0);
        }
        if (this.autoRefresh) {
          this.publishStreamVersions(bucket);
        }
        this.emitSync(bucket);
      }
      return;
    }

    if (event.type === 'metrics.changed') {
      const nextRevs = event.revisions ?? {};
      const entries = Object.entries(nextRevs).sort(([a], [b]) => a.localeCompare(b));
      const revSig = JSON.stringify(entries);

      if (!bucket.metricsBaselineEstablished) {
        bucket.metricsBaselineEstablished = true;
        bucket.metricsRevSig = revSig;
        bucket.observedRunRevisions = new Map(entries);
        if (this.autoRefresh || !bucket.hasInitialMetricsBaseline) {
          bucket.publishedRunRevisions = new Map(entries);
        }
        bucket.hasInitialMetricsBaseline = true;
        this.emitSync(bucket);
        return;
      }

      if (revSig === bucket.metricsRevSig) return;
      bucket.metricsRevSig = revSig;
      bucket.observedRunRevisions = new Map(entries);

      if (this.autoRefresh) {
        this.publishStreamVersions(bucket);
      }

      // Live scalar appends advance `runs` (summary/last_step) and `catalog` (new keys)
      // with coalescing, without touching groups, ideas, tables, artifacts, or layouts.
      const runsSec = bucket.wsSections.runs ?? '';
      const combinedRunsVer = `r:${runsSec}|m:${revSig}`;
      this.advanceResourceVersion(bucket, 'runs', combinedRunsVer, {
        delayMs: this.metricsMetadataCoalesceMs,
      });
      this.advanceResourceVersion(bucket, 'catalog', combinedRunsVer, {
        delayMs: this.metricsMetadataCoalesceMs,
      });
      this.emitSync(bucket);
      return;
    }

    if (event.type === 'workspace.changed') {
      const sections = event.sections ?? {};
      const prevNotesSec = bucket.wsSections.notes;
      bucket.wsBaselineEstablished = true;
      bucket.wsSections = { ...bucket.wsSections, ...sections };

      const runsSec = sections.runs;
      const groupsSec = sections.groups;
      const ideasSec = sections.ideas;
      const notesSec = sections.notes;
      const samplesSec = sections.samples;
      const episodesSec = sections.episodes;
      const resourcesSec = sections.resources;
      const layoutsSec = sections.layouts;

      if (runsSec !== undefined) {
        const mSig = bucket.metricsRevSig ?? '';
        const runsVer = `r:${runsSec}|m:${mSig}`;
        const runsDelayMs = bucket.metricsBaselineEstablished
          ? this.remainingMetadataCooldownMs(bucket.slots.runs)
          : 0;
        const catalogDelayMs = bucket.metricsBaselineEstablished
          ? this.remainingMetadataCooldownMs(bucket.slots.catalog)
          : 0;
        this.advanceResourceVersion(bucket, 'runs', runsVer, { delayMs: runsDelayMs });
        this.advanceResourceVersion(bucket, 'catalog', runsVer, { delayMs: catalogDelayMs });
      }

      if (groupsSec !== undefined) {
        this.advanceResourceVersion(bucket, 'groups', `g:${groupsSec}`);
      }

      if (ideasSec !== undefined || notesSec !== undefined) {
        const notesChanged = notesSec !== undefined && notesSec !== prevNotesSec;
        const ideasVer = `i:${bucket.wsSections.ideas ?? ''}|n:${bucket.wsSections.notes ?? ''}`;
        const ideasDelayMs =
          !notesChanged && bucket.metricsBaselineEstablished
            ? this.remainingMetadataCooldownMs(bucket.slots.ideas)
            : 0;
        this.advanceResourceVersion(bucket, 'ideas', ideasVer, { delayMs: ideasDelayMs });
      }

      if (samplesSec !== undefined) {
        this.advanceResourceVersion(bucket, 'tableCatalog', `s:${samplesSec}`);
        bucket.observedSamplesDigest = samplesSec;
      }

      if (episodesSec !== undefined) {
        bucket.observedEpisodesDigest = episodesSec;
      }

      // Artifacts depend strictly on `sections.resources` (never `sections.runs`),
      // so high-frequency scalar appends never cause redundant artifact refetches.
      if (resourcesSec !== undefined) {
        this.advanceResourceVersion(bucket, 'artifactsCatalog', `a:${resourcesSec}`);
        bucket.observedResourcesDigest = resourcesSec;
      }

      // Layout digests reconcile on EVERY `workspace.changed` (including initial handshake
      // and project re-entry) while keeping all 6 business data resources untouched.
      if (layoutsSec !== undefined) {
        const layoutVer = `l:${layoutsSec}`;
        this.advanceResourceVersion(bucket, 'runsLayout', layoutVer);
        this.advanceResourceVersion(bucket, 'explorerPrefs', layoutVer);
      }

      if (this.autoRefresh || !bucket.hasInitialSectionsBaseline) {
        this.publishStreamVersions(bucket);
      }
      bucket.hasInitialSectionsBaseline = true;
      this.emitSync(bucket);
    }
  }

  /** Seed or optimistically sync a resource (e.g. after saving runsLayout / explorerPrefs). */
  seed<K extends ProjectResourceKey>(
    projectId: string,
    key: K,
    data: ProjectResourceMap[K],
  ): void {
    if (!projectId) return;
    const bucket = this.getOrCreateBucket(projectId);
    const slot = bucket.slots[key];
    // Never allow a stale seed to regress a newer confirmed layout/prefs revision.
    if (isStrictlyOlderRevision(key, slot.data, data)) {
      return;
    }
    // Abort any older in-flight GET / pending coalesce timer so it cannot resolve later
    // and overwrite the freshly saved state.
    if (slot.coalesceTimer !== null) {
      this.clearTimerFn(slot.coalesceTimer);
      slot.coalesceTimer = null;
    }
    if (slot.controller) {
      slot.controller.abort();
      slot.controller = null;
      slot.inFlightTarget = null;
    }
    slot.data = data;
    slot.loadedVersion = slot.observedVersion ?? INITIAL_VERSION;
    slot.status = 'ready';
    slot.error = null;
    this.emitSlot(slot);
    this.emitSync(bucket);
  }

  /**
   * Explicitly force a single resource to refresh immediately (e.g. Retry or domain mutation).
   * Uses a slot-local sequence so sibling resources are completely unaffected.
   */
  invalidate<K extends ProjectResourceKey>(
    projectId: string,
    key: K,
  ): void {
    if (!projectId) return;
    const bucket = this.getOrCreateBucket(projectId);
    const slot = bucket.slots[key];
    slot.manualSeq += 1;
    slot.observedVersion = computeObservedVersion(slot.wsVersion, slot.manualSeq);
    this.emitSlot(slot);
    this.maybeSchedule(bucket, key, 0, true);
    this.emitSync(bucket);
  }

  /** Force a full project refresh (Refresh button in TopBar). */
  refreshProject(projectId: string): void {
    if (!projectId) return;
    const bucket = this.getOrCreateBucket(projectId);
    bucket.refreshEpoch += 1;
    bucket.metricsEpoch += 1;
    bucket.pendingMetricsEpochBump = false;
    for (const key of this.resourceKeys) {
      const slot = bucket.slots[key];
      // Preserve canonical `wsVersion` and advance `manualSeq` instead so subsequent
      // layout-only or single-section WS snapshots never refetch unchanged business resources.
      slot.manualSeq += 1;
      slot.observedVersion = computeObservedVersion(slot.wsVersion, slot.manualSeq);
      this.emitSlot(slot);
      this.maybeSchedule(bucket, key, 0, true);
    }
    this.publishStreamVersions(bucket);
    this.emitSync(bucket);
  }

  getSnapshot<K extends ProjectResourceKey>(
    projectId: string,
    key: K,
  ): ResourceSnapshot<ProjectResourceMap[K]> {
    if (!projectId) {
      return EMPTY_RESOURCE_SNAPSHOT;
    }
    return this.getOrCreateBucket(projectId).slots[key].snapshot as ResourceSnapshot<ProjectResourceMap[K]>;
  }

  getSyncSnapshot(projectId: string): ProjectSyncSnapshot {
    if (!projectId) {
      return this.autoRefresh ? EMPTY_SYNC_SNAPSHOT_AUTO : EMPTY_SYNC_SNAPSHOT_PAUSED;
    }
    return this.getOrCreateBucket(projectId).syncSnapshot;
  }

  subscribeSync(projectId: string, listener: () => void): () => void {
    if (!projectId) return () => {};
    const bucket = this.getOrCreateBucket(projectId);
    bucket.syncListeners.add(listener);
    return () => {
      bucket.syncListeners.delete(listener);
    };
  }

  /**
   * Bind a consumer to `(projectId, key)` under `activityScope`.
   * - While active: fetches if stale (respecting `autoRefresh`).
   * - When suspended: cancels in-flight fetch if no other active consumer exists,
   *   preserving `observedVersion` so returning to active reconciles automatically.
   */
  observe<K extends ProjectResourceKey>(
    projectId: string,
    key: K,
    activityScope: ActivityScope,
    listener: () => void,
    enabled = true,
  ): () => void {
    if (!projectId) return () => {};
    const bucket = this.getOrCreateBucket(projectId);
    const slot = bucket.slots[key];
    slot.listeners.add(listener);

    let currentlyActive = false;

    const syncActive = () => {
      const shouldBeActive = enabled && activityScope.isActive();
      if (shouldBeActive === currentlyActive) return;
      currentlyActive = shouldBeActive;
      if (shouldBeActive) {
        slot.activeConsumers += 1;
        this.maybeSchedule(bucket, key, 0);
      } else {
        slot.activeConsumers = Math.max(0, slot.activeConsumers - 1);
        if (slot.activeConsumers === 0) {
          this.cancelSlotWork(slot);
        }
      }
    };

    syncActive();
    const unsubActivity = activityScope.subscribe(() => syncActive());

    return () => {
      unsubActivity();
      slot.listeners.delete(listener);
      if (currentlyActive) {
        currentlyActive = false;
        slot.activeConsumers = Math.max(0, slot.activeConsumers - 1);
        if (slot.activeConsumers === 0) {
          this.cancelSlotWork(slot);
        }
      }
    };
  }

  /** Cancel all in-flight HTTP fetches and pending timers without clearing cached buckets (StrictMode-safe). */
  cancelAllWork(): void {
    for (const bucket of this.buckets.values()) {
      this.cancelBucketWork(bucket);
    }
  }

  dispose(): void {
    for (const bucket of this.buckets.values()) {
      this.cancelBucketWork(bucket);
      bucket.syncListeners.clear();
      for (const key of this.resourceKeys) {
        bucket.slots[key].listeners.clear();
      }
    }
    this.buckets.clear();
  }
}
