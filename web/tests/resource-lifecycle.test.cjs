const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createActivityScope,
  createDocumentActivityScope,
} = require('../.test-build/lib/viewActivity.js');
const { ProjectResourceStore } = require('../.test-build/lib/resourceStore.js');
const {
  nextPendingBackoffDelayMs,
  normalizePriorityPanels,
  pickNextMetricTasks,
  scopeMetricId,
} = require('../.test-build/lib/metricScheduler.js');

function flushMicrotasks() {
  return new Promise(resolve => setImmediate(resolve));
}

function makeFakeFetchers(impl = {}) {
  const calls = [];
  const make = key => (projectId, signal) => {
    calls.push({ key, projectId, signal });
    if (impl[key]) return impl[key](projectId, signal);
    return Promise.resolve({ key, projectId, seq: calls.length });
  };
  return {
    calls,
    fetchers: {
      runs: make('runs'),
      groups: make('groups'),
      catalog: make('catalog'),
      ideas: make('ideas'),
      runsLayout: make('runsLayout'),
      explorerPrefs: make('explorerPrefs'),
      tableCatalog: make('tableCatalog'),
      artifactsCatalog: make('artifactsCatalog'),
    },
  };
}

test('ActivityScope propagates parent suspension/disposal and fires onDeactivate once per active->inactive edge', () => {
  const root = createActivityScope(true);
  const workspace = root.child(true);
  const metrics = workspace.child(true);

  const states = [];
  let deactivations = 0;
  metrics.subscribe(s => states.push(s));
  metrics.onDeactivate(() => { deactivations += 1; });

  assert.equal(metrics.getState(), 'active');
  workspace.setActive(false);
  assert.equal(metrics.getState(), 'suspended');
  assert.equal(deactivations, 1);
  root.setActive(false);
  assert.equal(metrics.getState(), 'suspended');
  assert.equal(deactivations, 1);
  workspace.setActive(true);
  assert.equal(metrics.getState(), 'suspended');
  root.setActive(true);
  assert.equal(metrics.getState(), 'active');
  workspace.dispose();
  assert.equal(metrics.getState(), 'disposed');
  assert.equal(deactivations, 2);
  assert.deepEqual(states, ['suspended', 'active', 'disposed']);
});

test('Document & child ActivityScopes construct side-effect-free and survive StrictMode connect/disconnect/reconnect', async () => {
  const listeners = new Set();
  const fakeDoc = {
    hidden: false,
    addEventListener(type, fn) {
      if (type === 'visibilitychange') listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'visibilitychange') listeners.delete(fn);
    },
  };

  // Construction must have ZERO external listener side effects
  const root = createDocumentActivityScope(fakeDoc);
  const child = root.child(true, { autoConnect: false });
  assert.equal(listeners.size, 0);
  assert.equal(root.getState(), 'active');
  assert.equal(child.getState(), 'active');

  // StrictMode Mount 1 -> Cleanup 1 -> Mount 2
  const dRoot1 = root.connect();
  const dChild1 = child.connect();
  assert.equal(listeners.size, 1);

  dChild1();
  dRoot1();
  assert.equal(listeners.size, 0);
  // Must NOT be permanently disposed!
  assert.notEqual(root.getState(), 'disposed');
  assert.notEqual(child.getState(), 'disposed');

  const dRoot2 = root.connect();
  const dChild2 = child.connect();
  assert.equal(listeners.size, 1);
  assert.equal(root.getState(), 'active');
  assert.equal(child.getState(), 'active');

  // Resource store works cleanly after StrictMode double-effect
  const { calls, fetchers } = makeFakeFetchers();
  const store = new ProjectResourceStore({ fetchers });
  const unsub = store.observe('p1', 'runs', child, () => {});
  await flushMicrotasks();
  assert.equal(calls.filter(c => c.key === 'runs').length, 1);

  // Document hide/show propagates through child scope cleanly
  fakeDoc.hidden = true;
  for (const fn of listeners) fn();
  assert.equal(child.getState(), 'suspended');
  fakeDoc.hidden = false;
  for (const fn of listeners) fn();
  assert.equal(child.getState(), 'active');

  unsub();
  dChild2();
  dRoot2();
  assert.equal(listeners.size, 0);
  root.dispose();
  assert.equal(root.getState(), 'disposed');
  store.dispose();
});

test('Continuous WS updates coalesce behind an in-flight request without starvation (0 aborts, 1 catch-up)', async () => {
  const pending = [];
  let aborted = 0;
  const { calls, fetchers } = makeFakeFetchers({
    tableCatalog: (_pid, signal) => new Promise((resolve, reject) => {
      const idx = pending.length + 1;
      signal.addEventListener('abort', () => {
        aborted += 1;
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
      pending.push({ idx, resolve });
    }),
  });
  const store = new ProjectResourceStore({ fetchers, metricsMetadataCoalesceMs: 0 });
  const scope = createActivityScope(true);

  const unsub = store.observe('p1', 'tableCatalog', scope, () => {});
  assert.equal(calls.length, 1);
  assert.equal(pending.length, 1);

  // Push 3 newer WS versions while request #1 is still in flight
  store.applyWsEvent('p1', { type: 'workspace.changed', sections: { samples: 's1' } });
  store.applyWsEvent('p1', { type: 'workspace.changed', sections: { samples: 's2' } });
  store.applyWsEvent('p1', { type: 'workspace.changed', sections: { samples: 's3' } });
  await flushMicrotasks();

  // Request #1 must NOT be aborted; no concurrent duplicate requests started
  assert.equal(aborted, 0);
  assert.equal(calls.length, 1);

  // Release request #1 -> delivers batch 1 immediately and starts exactly ONE catch-up fetch for s3
  pending[0].resolve([{ key: 't-batch-1' }]);
  await flushMicrotasks();
  assert.deepEqual(store.getSnapshot('p1', 'tableCatalog').data, [{ key: 't-batch-1' }]);
  assert.equal(calls.length, 2);
  assert.equal(pending.length, 2);

  // Release catch-up request #2 -> settles cleanly with zero further requests
  pending[1].resolve([{ key: 't-batch-s3' }]);
  await flushMicrotasks();
  assert.deepEqual(store.getSnapshot('p1', 'tableCatalog').data, [{ key: 't-batch-s3' }]);
  assert.equal(store.getSnapshot('p1', 'tableCatalog').stale, false);
  assert.equal(calls.length, 2);
  assert.equal(aborted, 0);

  unsub();
  store.dispose();
});

test('First WS handshake reconciles unproven initial HTTP loads (both HTTP-first and HTTP-in-flight orders)', async () => {
  // Order A: HTTP completes with v1 BEFORE first WS handshake delivers v2
  let ideasVer = 1;
  const a = makeFakeFetchers({
    ideas: async () => ({ revision: `ideas-v${ideasVer}`, cards: [] }),
  });
  const storeA = new ProjectResourceStore({ fetchers: a.fetchers, metricsMetadataCoalesceMs: 0 });
  const scopeA = createActivityScope(true);

  const unsubA = storeA.observe('p1', 'ideas', scopeA, () => {});
  await flushMicrotasks();
  assert.equal(storeA.getSnapshot('p1', 'ideas').data.revision, 'ideas-v1');

  ideasVer = 2;
  storeA.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { ideas: 'i2', notes: 'n2' },
  });
  await flushMicrotasks();
  assert.equal(a.calls.filter(c => c.key === 'ideas').length, 2);
  assert.equal(storeA.getSnapshot('p1', 'ideas').data.revision, 'ideas-v2');
  assert.equal(storeA.getSnapshot('p1', 'ideas').stale, false);

  // Repeating the exact same WS digest produces ZERO additional fetches
  storeA.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { ideas: 'i2', notes: 'n2' },
  });
  await flushMicrotasks();
  assert.equal(a.calls.filter(c => c.key === 'ideas').length, 2);
  unsubA();
  storeA.dispose();

  // Order B: HTTP v1 is STILL IN FLIGHT when first WS handshake delivers v2
  const inflight = [];
  let seqB = 0;
  const b = makeFakeFetchers({
    ideas: () => new Promise(resolve => {
      seqB += 1;
      inflight.push({ seq: seqB, resolve });
    }),
  });
  const storeB = new ProjectResourceStore({ fetchers: b.fetchers, metricsMetadataCoalesceMs: 0 });
  const scopeB = createActivityScope(true);

  const unsubB = storeB.observe('p1', 'ideas', scopeB, () => {});
  assert.equal(inflight.length, 1);

  // First WS handshake arrives while initial HTTP is in flight
  storeB.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { ideas: 'i2', notes: 'n2' },
  });
  await flushMicrotasks();
  assert.equal(inflight.length, 1); // Coalesced, not aborted!

  // Resolve initial HTTP with v1 -> delivers v1 immediately, then triggers 1 verification fetch for i2
  inflight[0].resolve({ revision: 'ideas-v1', cards: [] });
  await flushMicrotasks();
  assert.equal(storeB.getSnapshot('p1', 'ideas').data.revision, 'ideas-v1');
  assert.equal(inflight.length, 2);

  inflight[1].resolve({ revision: 'ideas-v2', cards: [] });
  await flushMicrotasks();
  assert.equal(storeB.getSnapshot('p1', 'ideas').data.revision, 'ideas-v2');
  assert.equal(storeB.getSnapshot('p1', 'ideas').stale, false);

  unsubB();
  storeB.dispose();
});

test('Ideas updated while view is suspended/unmounted are NEVER lost upon returning', async () => {
  let version = 1;
  const { calls, fetchers } = makeFakeFetchers({
    ideas: async () => ({ revision: `ideas-v${version}`, cards: [] }),
  });
  const store = new ProjectResourceStore({ fetchers, metricsMetadataCoalesceMs: 0 });
  const ideasScope = createActivityScope(true);

  const unsub = store.observe('p1', 'ideas', ideasScope, () => {});
  await flushMicrotasks();
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r1', ideas: 'i1', notes: 'n1' },
  });
  await flushMicrotasks();
  const baselineCalls = calls.filter(c => c.key === 'ideas').length;
  assert.equal(store.getSnapshot('p1', 'ideas').data.revision, 'ideas-v1');

  // Switch away -> Ideas scope suspended
  ideasScope.setActive(false);

  // External agent edits a Markdown note/idea -> WS advances ideas/notes digest
  version = 2;
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r1', ideas: 'i2', notes: 'n2' },
  });
  await flushMicrotasks();
  assert.equal(calls.filter(c => c.key === 'ideas').length, baselineCalls);
  assert.equal(store.getSnapshot('p1', 'ideas').stale, true);

  // Return to Ideas -> immediately reconciles to v2
  ideasScope.setActive(true);
  await flushMicrotasks();
  assert.equal(calls.filter(c => c.key === 'ideas').length, baselineCalls + 1);
  assert.equal(store.getSnapshot('p1', 'ideas').data.revision, 'ideas-v2');
  assert.equal(store.getSnapshot('p1', 'ideas').stale, false);

  unsub();
  store.dispose();
});

test('Pausing autoRefresh freezes loaded data, surfaces pendingUpdates, and resumes only stale resources', async () => {
  let runsVer = 1;
  let groupsVer = 1;
  const { calls, fetchers } = makeFakeFetchers({
    runs: async () => [{ id: `r${runsVer}` }],
    groups: async () => [{ id: `g${groupsVer}` }],
  });
  const store = new ProjectResourceStore({ fetchers, metricsMetadataCoalesceMs: 0 });
  const scope = createActivityScope(true);

  const u1 = store.observe('p1', 'runs', scope, () => {});
  const u2 = store.observe('p1', 'groups', scope, () => {});
  await flushMicrotasks();

  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r1', groups: 'g1', episodes: 'e1', samples: 's1' },
  });
  store.applyWsEvent('p1', {
    type: 'metrics.changed',
    revisions: { r1: 10 },
  });
  await flushMicrotasks();
  const runsBefore = calls.filter(c => c.key === 'runs').length;
  const groupsBefore = calls.filter(c => c.key === 'groups').length;
  assert.equal(store.getSyncSnapshot('p1').pendingUpdates, false);

  store.setAutoRefresh(false);
  runsVer = 2;
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r2', groups: 'g1', episodes: 'e1', samples: 's1' },
  });
  store.applyWsEvent('p1', {
    type: 'metrics.changed',
    revisions: { r1: 11 },
  });
  await flushMicrotasks();

  assert.equal(calls.filter(c => c.key === 'runs').length, runsBefore);
  assert.equal(calls.filter(c => c.key === 'groups').length, groupsBefore);
  assert.equal(store.getSyncSnapshot('p1').liveRunRevisions.get('r1'), 10);
  assert.equal(store.getSyncSnapshot('p1').pendingUpdates, true);

  store.setAutoRefresh(true);
  await flushMicrotasks();
  assert.equal(calls.filter(c => c.key === 'runs').length, runsBefore + 1);
  assert.equal(calls.filter(c => c.key === 'groups').length, groupsBefore);
  assert.equal(store.getSyncSnapshot('p1').liveRunRevisions.get('r1'), 11);
  assert.equal(store.getSyncSnapshot('p1').pendingUpdates, false);

  u1();
  u2();
  store.dispose();
});

test('Single-resource invalidate does NOT widen to sibling resources on subsequent layout-only WS snapshots', async () => {
  const { calls, fetchers } = makeFakeFetchers();
  const store = new ProjectResourceStore({ fetchers, metricsMetadataCoalesceMs: 0 });
  const scope = createActivityScope(true);

  const dataKeys = ['runs', 'groups', 'catalog', 'ideas', 'tableCatalog', 'artifactsCatalog'];
  const unsubs = dataKeys.map(k => store.observe('p1', k, scope, () => {}));
  await flushMicrotasks();

  // Establish WS baseline and let initial reconciliation settle
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: {
      runs: 'r1', groups: 'g1', ideas: 'i1', notes: 'n1',
      samples: 's1', episodes: 'e1', resources: 'res1', layouts: 'L1',
    },
  });
  await flushMicrotasks();
  const afterBaseline = calls.length;

  // Invalidate ONLY `ideas` -> only 1 fetch (`ideas`)
  store.invalidate('p1', 'ideas');
  await flushMicrotasks();
  assert.deepEqual(calls.slice(afterBaseline).map(c => c.key), ['ideas']);
  const afterInvalidate = calls.length;

  // Full workspace snapshot arrives where ONLY `layouts` changed (L1 -> L2)
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: {
      runs: 'r1', groups: 'g1', ideas: 'i1', notes: 'n1',
      samples: 's1', episodes: 'e1', resources: 'res1', layouts: 'L2',
    },
  });
  await flushMicrotasks();

  // ZERO extra requests across all 6 data resources!
  assert.deepEqual(calls.slice(afterInvalidate), []);
  assert.equal(store.getSyncSnapshot('p1').pendingUpdates, false);

  for (const u of unsubs) u();
  store.dispose();
});

test('artifactsCatalog updates strictly on sections.resources and ignores scalar-only runs updates', async () => {
  const { calls, fetchers } = makeFakeFetchers();
  const store = new ProjectResourceStore({ fetchers, metricsMetadataCoalesceMs: 0 });
  const scope = createActivityScope(true);

  const uArt = store.observe('p1', 'artifactsCatalog', scope, () => {});
  await flushMicrotasks();
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r1', resources: 'res1' },
  });
  await flushMicrotasks();
  const baselineArtCalls = calls.filter(c => c.key === 'artifactsCatalog').length;

  // Scalar append changes `runs` digest & `metrics.changed` -> ZERO artifact refetches
  store.applyWsEvent('p1', { type: 'metrics.changed', revisions: { r1: 5 } });
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r2', resources: 'res1' },
  });
  await flushMicrotasks();
  assert.equal(calls.filter(c => c.key === 'artifactsCatalog').length, baselineArtCalls);

  // Resource/artifact update changes `resources` digest -> immediate single refetch
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r2', resources: 'res2' },
  });
  await flushMicrotasks();
  assert.equal(calls.filter(c => c.key === 'artifactsCatalog').length, baselineArtCalls + 1);

  uArt();
  store.dispose();
});

test('Returning to a project revalidates runsLayout & explorerPrefs without refetching unchanged data domains', async () => {
  let explorerRev = 1;
  let runsRev = 1;
  const { calls, fetchers } = makeFakeFetchers({
    explorerPrefs: async () => ({ revision: explorerRev, payload: { pinned_runs: explorerRev === 1 ? ['r1'] : [] } }),
    runsLayout: async () => ({ revision: runsRev, payload: { panels: [] } }),
    runs: async () => [{ id: 'r1' }],
  });
  const store = new ProjectResourceStore({ fetchers, maxProjects: 4, metricsMetadataCoalesceMs: 0 });
  const scope = createActivityScope(true);

  // Enter p1
  let uRuns = store.observe('p1', 'runs', scope, () => {});
  let uExp = store.observe('p1', 'explorerPrefs', scope, () => {});
  let uLay = store.observe('p1', 'runsLayout', scope, () => {});
  await flushMicrotasks();
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r1', layouts: 'L1' },
  });
  await flushMicrotasks();
  assert.deepEqual(store.getSnapshot('p1', 'explorerPrefs').data.payload.pinned_runs, ['r1']);
  uRuns();
  uExp();
  uLay();

  // Switch to p2; meanwhile another client unpins r1 in p1 (explorerRev -> 2, runsRev -> 2)
  const uP2 = store.observe('p2', 'runs', scope, () => {});
  await flushMicrotasks();
  uP2();

  explorerRev = 2;
  runsRev = 2;
  const callsBeforeReturn = calls.length;

  // Return to p1: beginProjectSession revalidates layouts, while runs with same WS digest does ZERO refetches!
  store.beginProjectSession('p1');
  uRuns = store.observe('p1', 'runs', scope, () => {});
  uExp = store.observe('p1', 'explorerPrefs', scope, () => {});
  uLay = store.observe('p1', 'runsLayout', scope, () => {});
  await flushMicrotasks();
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r1', layouts: 'L2' },
  });
  await flushMicrotasks();

  const returnKeys = calls.slice(callsBeforeReturn).map(c => c.key).sort();
  assert.deepEqual(returnKeys, ['explorerPrefs', 'runsLayout']);
  assert.deepEqual(store.getSnapshot('p1', 'explorerPrefs').data.payload.pinned_runs, []);
  assert.equal(store.getSnapshot('p1', 'runsLayout').data.revision, 2);

  uRuns();
  uExp();
  uLay();
  store.dispose();
});

test('High-frequency scalar metrics.changed coalesces runs/catalog without touching samples, ideas, or groups', async () => {
  const scheduled = [];
  const { calls, fetchers } = makeFakeFetchers();
  const store = new ProjectResourceStore({
    fetchers,
    metricsMetadataCoalesceMs: 1500,
    setTimer: (fn, ms) => {
      const id = { fn, ms, cleared: false };
      scheduled.push(id);
      return id;
    },
    clearTimer: id => {
      id.cleared = true;
    },
  });
  const scope = createActivityScope(true);
  const unsubs = ['runs', 'catalog', 'groups', 'ideas', 'tableCatalog'].map(k =>
    store.observe('p1', k, scope, () => {}),
  );
  await flushMicrotasks();

  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r1', groups: 'g1', ideas: 'i1', notes: 'n1', samples: 's1' },
  });
  store.applyWsEvent('p1', { type: 'metrics.changed', revisions: { r1: 1 } });
  await flushMicrotasks();
  const initialCalls = calls.length;

  store.applyWsEvent('p1', { type: 'metrics.changed', revisions: { r1: 2 } });
  store.applyWsEvent('p1', { type: 'metrics.changed', revisions: { r1: 3 } });
  store.applyWsEvent('p1', { type: 'metrics.changed', revisions: { r1: 4 } });

  assert.equal(store.getSyncSnapshot('p1').liveRunRevisions.get('r1'), 4);
  assert.equal(calls.length, initialCalls);

  for (const t of scheduled) {
    if (!t.cleared) t.fn();
  }
  await flushMicrotasks();
  const newKeys = calls.slice(initialCalls).map(c => c.key).sort();
  assert.deepEqual(newKeys, ['catalog', 'runs']);

  for (const u of unsubs) u();
  store.dispose();
});

test('WS reconnect forces full version reconciliation and bumps metricsEpoch', async () => {
  const { calls, fetchers } = makeFakeFetchers();
  const store = new ProjectResourceStore({ fetchers, metricsMetadataCoalesceMs: 0 });
  const activeScope = createActivityScope(true);
  const hiddenScope = createActivityScope(false);

  const uRuns = store.observe('p1', 'runs', activeScope, () => {});
  const uArtifacts = store.observe('p1', 'artifactsCatalog', activeScope, () => {});
  await flushMicrotasks();
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r1', resources: 'res1' },
  });
  await flushMicrotasks();
  const epochBefore = store.getSyncSnapshot('p1').metricsEpoch;
  const callsBefore = calls.length;

  uArtifacts();
  const uArtifactsHidden = store.observe('p1', 'artifactsCatalog', hiddenScope, () => {});

  store.applyWsEvent('p1', { type: 'connected', reconnect: true });
  await flushMicrotasks();

  assert.equal(store.getSyncSnapshot('p1').metricsEpoch, epochBefore + 1);
  assert.deepEqual(calls.slice(callsBefore).map(c => c.key), ['runs']);
  assert.equal(store.getSnapshot('p1', 'artifactsCatalog').stale, true);

  hiddenScope.setActive(true);
  await flushMicrotasks();
  assert.equal(store.getSnapshot('p1', 'artifactsCatalog').stale, false);

  uRuns();
  uArtifactsHidden();
  store.dispose();
});

test('Suspending an active view aborts in-flight HTTP request and resumes cleanly on reactivation', async () => {
  let abortedCount = 0;
  let attempt = 0;
  const { fetchers } = makeFakeFetchers({
    tableCatalog: (_pid, signal) => new Promise((resolve, reject) => {
      attempt += 1;
      if (attempt === 1) {
        signal.addEventListener('abort', () => {
          abortedCount += 1;
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      } else {
        resolve([{ key: 'samples' }]);
      }
    }),
  });
  const store = new ProjectResourceStore({ fetchers });
  const scope = createActivityScope(true);

  const unsub = store.observe('p1', 'tableCatalog', scope, () => {});
  assert.equal(store.getSnapshot('p1', 'tableCatalog').status, 'loading');

  scope.setActive(false);
  await flushMicrotasks();
  assert.equal(abortedCount, 1);
  assert.equal(store.getSnapshot('p1', 'tableCatalog').status, 'idle');

  scope.setActive(true);
  await flushMicrotasks();
  assert.equal(store.getSnapshot('p1', 'tableCatalog').status, 'ready');
  assert.deepEqual(store.getSnapshot('p1', 'tableCatalog').data, [{ key: 'samples' }]);

  unsub();
  store.dispose();
});

test('Single resource failure stays isolated from sibling resources and recovers via invalidate', async () => {
  let failIdeas = true;
  const { fetchers } = makeFakeFetchers({
    ideas: async () => {
      if (failIdeas) throw new Error('ideas service down');
      return { revision: 'ok', cards: [] };
    },
    runs: async () => [{ id: 'r1' }],
  });
  const store = new ProjectResourceStore({ fetchers });
  const scope = createActivityScope(true);

  const u1 = store.observe('p1', 'ideas', scope, () => {});
  const u2 = store.observe('p1', 'runs', scope, () => {});
  await flushMicrotasks();

  assert.equal(store.getSnapshot('p1', 'ideas').status, 'error');
  assert.equal(store.getSnapshot('p1', 'ideas').error, 'ideas service down');
  assert.equal(store.getSnapshot('p1', 'runs').status, 'ready');
  assert.deepEqual(store.getSnapshot('p1', 'runs').data, [{ id: 'r1' }]);

  failIdeas = false;
  store.invalidate('p1', 'ideas');
  await flushMicrotasks();
  assert.equal(store.getSnapshot('p1', 'ideas').status, 'ready');
  assert.equal(store.getSnapshot('p1', 'ideas').data.revision, 'ok');

  u1();
  u2();
  store.dispose();
});

test('nextPendingBackoffDelayMs reschedules remaining retry delay across suspend/resume cycles (before & after expiry)', () => {
  const scopesRequested = normalizePriorityPanels(
    [{ keys: ['loss'], axis: 'step', smooth: 0, priority: 0 }],
    ['r1'],
  );
  const sk = scopeMetricId(scopesRequested[0].scope, 'loss');
  const tok = `${sk}\u0001r1\u00010`;
  const loadedRunRevs = new Map();
  const inFlightRunKeys = new Set();
  const backoffUntil = new Map([[tok, 1_500]]);

  // 3 consecutive hide/resume checks BEFORE expiry (t=1050, 1110, 1300): each computes exact remaining delay
  assert.equal(
    nextPendingBackoffDelayMs({ scopesRequested, loadedRunRevs, inFlightRunKeys, backoffUntil, nowMs: 1_050 }),
    450,
  );
  assert.equal(
    nextPendingBackoffDelayMs({ scopesRequested, loadedRunRevs, inFlightRunKeys, backoffUntil, nowMs: 1_110 }),
    390,
  );
  assert.equal(
    nextPendingBackoffDelayMs({ scopesRequested, loadedRunRevs, inFlightRunKeys, backoffUntil, nowMs: 1_300 }),
    200,
  );
  // While still in backoff, pickNextMetricTasks does not fire prematurely
  assert.equal(
    pickNextMetricTasks({
      scopesRequested,
      loadedRunRevs,
      inFlightRunKeys,
      backoffUntil,
      nowMs: 1_300,
      primaryAxis: 'step',
      range: null,
      desiredMaxPoints: 250,
      maxTasks: 1,
    }).length,
    0,
  );

  // AFTER expiry (t=1600): pickNextMetricTasks fires immediately (once) and no extra timer is needed
  assert.equal(
    nextPendingBackoffDelayMs({ scopesRequested, loadedRunRevs, inFlightRunKeys, backoffUntil, nowMs: 1_600 }),
    null,
  );
  const readyTasks = pickNextMetricTasks({
    scopesRequested,
    loadedRunRevs,
    inFlightRunKeys,
    backoffUntil,
    nowMs: 1_600,
    primaryAxis: 'step',
    range: null,
    desiredMaxPoints: 250,
    maxTasks: 1,
  });
  assert.equal(readyTasks.length, 1);

  // Once the token is in-flight, nextPendingBackoffDelayMs returns null (no duplicate retry)
  inFlightRunKeys.add(tok);
  assert.equal(
    nextPendingBackoffDelayMs({ scopesRequested, loadedRunRevs, inFlightRunKeys, backoffUntil, nowMs: 1_200 }),
    null,
  );
});

test('Confirmed layout seed aborts stale in-flight GET and never regresses to older revision', async () => {
  let aborted = 0;
  const pending = [];
  const { fetchers } = makeFakeFetchers({
    explorerPrefs: (_pid, signal) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        aborted += 1;
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
      pending.push(resolve);
    }),
  });
  const store = new ProjectResourceStore({ fetchers, metricsMetadataCoalesceMs: 0 });
  const scope = createActivityScope(true);

  // Start initial GET /layouts/explorer (will return old rev=1 pinned)
  const unsub = store.observe('p1', 'explorerPrefs', scope, () => {});
  assert.equal(pending.length, 1);

  // User unpins -> PUT succeeds with rev=2 and seeds store BEFORE the old GET settles
  store.seed('p1', 'explorerPrefs', { revision: 2, payload: { pinned_runs: [] } });
  await flushMicrotasks();
  assert.equal(aborted, 1);
  assert.equal(store.getSnapshot('p1', 'explorerPrefs').data.revision, 2);
  assert.deepEqual(store.getSnapshot('p1', 'explorerPrefs').data.payload.pinned_runs, []);

  // Even a late stale seed (rev=1) or stale GET response (rev=1) cannot regress rev=2
  store.seed('p1', 'explorerPrefs', { revision: 1, payload: { pinned_runs: ['r1'] } });
  assert.equal(store.getSnapshot('p1', 'explorerPrefs').data.revision, 2);

  store.applyWsEvent('p1', { type: 'workspace.changed', sections: { layouts: 'L2' } });
  assert.equal(pending.length, 2);
  pending[1]({ revision: 1, payload: { pinned_runs: ['r1'] } });
  await flushMicrotasks();
  assert.equal(store.getSnapshot('p1', 'explorerPrefs').data.revision, 2);
  assert.deepEqual(store.getSnapshot('p1', 'explorerPrefs').data.payload.pinned_runs, []);

  unsub();
  store.dispose();
});

test('First WS handshake reconciles layout edits made in another window', async () => {
  let layoutRev = 1;
  let explorerRev = 1;
  const { calls, fetchers } = makeFakeFetchers({
    runsLayout: async () => ({ revision: layoutRev, payload: { panels: [] } }),
    explorerPrefs: async () => ({ revision: explorerRev, payload: { pinned_runs: explorerRev === 1 ? [] : ['r1'] } }),
  });
  const store = new ProjectResourceStore({ fetchers, metricsMetadataCoalesceMs: 0 });
  const scope = createActivityScope(true);

  const uLay = store.observe('p1', 'runsLayout', scope, () => {});
  const uExp = store.observe('p1', 'explorerPrefs', scope, () => {});
  await flushMicrotasks();
  assert.equal(store.getSnapshot('p1', 'runsLayout').data.revision, 1);
  assert.equal(store.getSnapshot('p1', 'explorerPrefs').data.revision, 1);

  // Another window edits layout before first WS handshake arrives
  layoutRev = 2;
  explorerRev = 2;
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r1', layouts: 'L2' },
  });
  await flushMicrotasks();

  assert.equal(store.getSnapshot('p1', 'runsLayout').data.revision, 2);
  assert.equal(store.getSnapshot('p1', 'explorerPrefs').data.revision, 2);
  assert.deepEqual(store.getSnapshot('p1', 'explorerPrefs').data.payload.pinned_runs, ['r1']);

  // Duplicate same digest does zero extra fetches
  const afterReconcile = calls.length;
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r1', layouts: 'L2' },
  });
  await flushMicrotasks();
  assert.equal(calls.length, afterReconcile);

  uLay();
  uExp();
  store.dispose();
});

test('refreshProject preserves WS version isolation so subsequent layout changes trigger ZERO business refetches', async () => {
  const { calls, fetchers } = makeFakeFetchers();
  const store = new ProjectResourceStore({ fetchers, metricsMetadataCoalesceMs: 0 });
  const scope = createActivityScope(true);

  const allKeys = ['runs', 'groups', 'catalog', 'ideas', 'tableCatalog', 'artifactsCatalog', 'runsLayout', 'explorerPrefs'];
  const unsubs = allKeys.map(k => store.observe('p1', k, scope, () => {}));
  await flushMicrotasks();

  const sections = {
    runs: 'r1', groups: 'g1', ideas: 'i1', notes: 'n1',
    samples: 's1', episodes: 'e1', resources: 'res1', layouts: 'L1',
  };
  store.applyWsEvent('p1', { type: 'metrics.changed', revisions: { r1: 5 } });
  store.applyWsEvent('p1', { type: 'workspace.changed', sections });
  await flushMicrotasks();

  // Manual full refresh
  store.refreshProject('p1');
  await flushMicrotasks();
  const afterRefresh = calls.length;

  // Layout-only WS change arrives -> ONLY runsLayout & explorerPrefs refetch, ZERO business resources!
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { ...sections, layouts: 'L2' },
  });
  await flushMicrotasks();

  assert.deepEqual(
    calls.slice(afterRefresh).map(c => c.key).sort(),
    ['explorerPrefs', 'runsLayout'],
  );

  for (const u of unsubs) u();
  store.dispose();
});

test('WS reconnect followed by unchanged server snapshot reconciles ONCE (no wave-2 duplicate fetches)', async () => {
  const { calls, fetchers } = makeFakeFetchers();
  const store = new ProjectResourceStore({ fetchers, metricsMetadataCoalesceMs: 0 });
  const scope = createActivityScope(true);

  const uRuns = store.observe('p1', 'runs', scope, () => {});
  const uGroups = store.observe('p1', 'groups', scope, () => {});
  const uCatalog = store.observe('p1', 'catalog', scope, () => {});
  await flushMicrotasks();

  const sections = { runs: 'r1', groups: 'g1', resources: 'res1', layouts: 'L1' };
  store.applyWsEvent('p1', { type: 'metrics.changed', revisions: { r1: 10 } });
  store.applyWsEvent('p1', { type: 'workspace.changed', sections });
  await flushMicrotasks();

  const callsBefore = calls.length;
  // Real backend reconnect sequence: connected(reconnect:true) immediately followed by latest_metrics + latest_workspace
  store.applyWsEvent('p1', { type: 'connected', reconnect: true });
  store.applyWsEvent('p1', { type: 'metrics.changed', revisions: { r1: 10 } });
  store.applyWsEvent('p1', { type: 'workspace.changed', sections });
  await flushMicrotasks();

  assert.deepEqual(
    calls.slice(callsBefore).map(c => c.key).sort(),
    ['catalog', 'groups', 'runs'],
  );

  uRuns();
  uGroups();
  uCatalog();
  store.dispose();
});

test('Paused autoRefresh stays frozen across project re-entry & WS reconnect, and active autoRefresh never sticks pendingUpdates=true', async () => {
  const { fetchers } = makeFakeFetchers();
  const store = new ProjectResourceStore({ fetchers, metricsMetadataCoalesceMs: 0 });
  const scope = createActivityScope(true);

  const uRuns = store.observe('p1', 'runs', scope, () => {});
  const uIdeas = store.observe('p1', 'ideas', scope, () => {});
  await flushMicrotasks();

  const sections = { runs: 'r1', ideas: 'i1', notes: 'n1', episodes: 'e1', samples: 's1', resources: 'res1' };
  store.applyWsEvent('p1', { type: 'metrics.changed', revisions: { r1: 10 } });
  store.applyWsEvent('p1', { type: 'workspace.changed', sections });
  await flushMicrotasks();

  // Leave Ideas tab (activeConsumers=0) while autoRefresh=true: background note edit & refreshProject must NOT stick pendingUpdates=true
  uIdeas();
  store.applyWsEvent('p1', { type: 'workspace.changed', sections: { ...sections, notes: 'n2' } });
  store.refreshProject('p1');
  await flushMicrotasks();
  assert.equal(store.getSyncSnapshot('p1').pendingUpdates, false);

  // Pause autoRefresh -> switch project & return + WS reconnect -> stream versions & metricsEpoch must stay frozen!
  const beforePause = store.getSyncSnapshot('p1');
  store.setAutoRefresh(false);
  store.beginProjectSession('p1');
  store.applyWsEvent('p1', { type: 'metrics.changed', revisions: { r1: 99 } });
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { ...sections, episodes: 'e99', samples: 's99', resources: 'res99' },
  });
  store.applyWsEvent('p1', { type: 'connected', reconnect: true });
  await flushMicrotasks();

  const whilePaused = store.getSyncSnapshot('p1');
  assert.equal(whilePaused.autoRefresh, false);
  assert.equal(whilePaused.pendingUpdates, true);
  assert.equal(whilePaused.liveRunRevisions.get('r1'), 10);
  assert.equal(whilePaused.metricsEpoch, beforePause.metricsEpoch);
  assert.equal(whilePaused.episodesVersion, beforePause.episodesVersion);
  assert.equal(whilePaused.samplesVersion, beforePause.samplesVersion);
  assert.equal(whilePaused.artifactsVersion, beforePause.artifactsVersion);

  // Resume autoRefresh -> flushes deferred metricsEpoch, stream versions, and clears pendingUpdates
  store.setAutoRefresh(true);
  await flushMicrotasks();
  const afterResume = store.getSyncSnapshot('p1');
  assert.equal(afterResume.autoRefresh, true);
  assert.equal(afterResume.pendingUpdates, false);
  assert.equal(afterResume.liveRunRevisions.get('r1'), 99);
  assert.equal(afterResume.metricsEpoch, beforePause.metricsEpoch + 1);
  assert.match(afterResume.episodesVersion, /:e99$/);
  assert.match(afterResume.samplesVersion, /:s99$/);
  assert.match(afterResume.artifactsVersion, /:res99$/);

  // cancelAllWork preserves cached buckets (StrictMode-safe)
  store.cancelAllWork();
  assert.notEqual(store.getSnapshot('p1', 'runs').data, null);

  uRuns();
  store.dispose();
});

test('Keep-alive workspace child ActivityScope suspends workspace-only resources without aborting shared Overview resources', async () => {
  let tableAborts = 0;
  let artAborts = 0;
  const pendingTables = [];
  const pendingArts = [];
  const { calls, fetchers } = makeFakeFetchers({
    tableCatalog: (_pid, signal) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        tableAborts += 1;
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
      pendingTables.push(resolve);
    }),
    artifactsCatalog: (_pid, signal) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        artAborts += 1;
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
      pendingArts.push(resolve);
    }),
  });
  const rootScope = createActivityScope(true);
  const workspaceScope = rootScope.child(true);
  const store = new ProjectResourceStore({ fetchers, metricsMetadataCoalesceMs: 0 });

  let workspaceDeactivations = 0;
  const offDeactivate = workspaceScope.onDeactivate(() => { workspaceDeactivations += 1; });

  // Workspace is active: observes tableCatalog + artifactsCatalog
  const uTable = store.observe('p1', 'tableCatalog', workspaceScope, () => {});
  const uWsArt = store.observe('p1', 'artifactsCatalog', workspaceScope, () => {});
  assert.equal(pendingTables.length, 1);
  assert.equal(pendingArts.length, 1);

  // Switch to Overview: Overview observes artifactsCatalog under rootScope, workspaceScope suspends
  const uOverviewArt = store.observe('p1', 'artifactsCatalog', rootScope, () => {});
  workspaceScope.setActive(false);
  await flushMicrotasks();

  // Workspace-only tableCatalog aborted & deactivation flushed once; shared artifactsCatalog kept in flight!
  assert.equal(workspaceDeactivations, 1);
  assert.equal(tableAborts, 1);
  assert.equal(artAborts, 0);

  // Overview's artifactsCatalog resolves -> shared cache now ready with zero duplicate calls
  pendingArts[0]([{ name: 'model-a', type: 'model', aliases: [], versions: [] }]);
  await flushMicrotasks();
  assert.equal(store.getSnapshot('p1', 'artifactsCatalog').status, 'ready');
  assert.equal(calls.filter(c => c.key === 'artifactsCatalog').length, 1);

  // Return to Workspace (Overview unmounts) -> tableCatalog resumes, artifactsCatalog hits cache with 0 refetches
  uOverviewArt();
  workspaceScope.setActive(true);
  await flushMicrotasks();
  assert.equal(pendingTables.length, 2);
  assert.equal(calls.filter(c => c.key === 'artifactsCatalog').length, 1);
  pendingTables[1]([{ key: 'eval/samples', runs: ['r1'] }]);
  await flushMicrotasks();
  assert.equal(store.getSnapshot('p1', 'tableCatalog').status, 'ready');

  offDeactivate();
  uTable();
  uWsArt();
  workspaceScope.dispose();
  rootScope.dispose();
  store.dispose();
});

test('Interleaved workspace.changed and in-flight catch-up honor metricsMetadataCoalesceMs while idle workspace.changed fires immediately', async () => {
  let fakeNow = 10_000;
  const scheduled = [];
  const pendingRuns = [];
  const { calls, fetchers } = makeFakeFetchers({
    runs: () => new Promise(resolve => {
      pendingRuns.push(resolve);
    }),
  });
  const store = new ProjectResourceStore({
    fetchers,
    metricsMetadataCoalesceMs: 4000,
    now: () => fakeNow,
    setTimer: (fn, ms) => {
      const id = { fn, ms, cleared: false };
      scheduled.push(id);
      return id;
    },
    clearTimer: id => {
      id.cleared = true;
    },
  });
  const scope = createActivityScope(true);
  const uRuns = store.observe('p1', 'runs', scope, () => {});
  const uCat = store.observe('p1', 'catalog', scope, () => {});

  // Resolve initial HTTP load and establish WS + metrics baseline.
  assert.equal(pendingRuns.length, 1);
  pendingRuns.shift()([{ id: 'r1' }]);
  await flushMicrotasks();

  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r1', groups: 'g1' },
  });
  store.applyWsEvent('p1', { type: 'metrics.changed', revisions: { r1: 1 } });
  // Initial handshake reconciles immediately (delay 0) because baseline was not yet proven.
  assert.equal(pendingRuns.length, 1);
  pendingRuns.shift()([{ id: 'r1', rev: 1 }]);
  await flushMicrotasks();
  const afterBaselineRuns = calls.filter(c => c.key === 'runs').length;
  const afterBaselineCat = calls.filter(c => c.key === 'catalog').length;

  // High-frequency metrics.changed + workspace.changed(runs) within cooldown must coalesce!
  fakeNow += 500;
  store.applyWsEvent('p1', { type: 'metrics.changed', revisions: { r1: 2 } });
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r2', groups: 'g1' },
  });
  store.applyWsEvent('p1', { type: 'metrics.changed', revisions: { r1: 3 } });
  await flushMicrotasks();
  assert.equal(calls.filter(c => c.key === 'runs').length, afterBaselineRuns);
  assert.equal(calls.filter(c => c.key === 'catalog').length, afterBaselineCat);
  assert.ok(scheduled.some(t => !t.cleared && t.ms === 4000));

  // Fire coalesced timer -> starts 1 runs + 1 catalog fetch.
  fakeNow += 4000;
  const wave1 = scheduled.splice(0);
  for (const t of wave1) {
    if (!t.cleared) t.fn();
  }
  assert.equal(calls.filter(c => c.key === 'runs').length, afterBaselineRuns + 1);
  assert.equal(calls.filter(c => c.key === 'catalog').length, afterBaselineCat + 1);

  // While runs is in flight, newer WS events arrive -> completion schedules coalesced catch-up (NOT 0ms tight loop).
  store.applyWsEvent('p1', { type: 'metrics.changed', revisions: { r1: 4 } });
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r4', groups: 'g1' },
  });
  pendingRuns.shift()([{ id: 'r1', rev: 3 }]);
  await flushMicrotasks();
  assert.equal(calls.filter(c => c.key === 'runs').length, afterBaselineRuns + 1);
  assert.ok(scheduled.some(t => !t.cleared && t.ms === 4000));

  // Explicit user invalidate still fires immediately (0ms).
  store.invalidate('p1', 'runs');
  assert.equal(calls.filter(c => c.key === 'runs').length, afterBaselineRuns + 2);
  pendingRuns.shift()([{ id: 'r1', rev: 4 }]);
  await flushMicrotasks();
  scheduled.splice(0);

  // After project is idle (> 4000ms since last settle), external workspace.changed(runs) fires IMMEDIATELY (0ms)!
  fakeNow += 5000;
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r5-created-externally', groups: 'g1' },
  });
  assert.equal(calls.filter(c => c.key === 'runs').length, afterBaselineRuns + 3);
  assert.equal(calls.filter(c => c.key === 'catalog').length, afterBaselineCat + 2);
  pendingRuns.shift()([{ id: 'r1', rev: 5 }]);
  await flushMicrotasks();

  uRuns();
  uCat();
  store.dispose();
});

test('Ideas coalesces metrics-driven workspace.changed ticks while Markdown notes edits fire immediately', async () => {
  let fakeNow = 20_000;
  const scheduled = [];
  const pendingIdeas = [];
  const { calls, fetchers } = makeFakeFetchers({
    ideas: () => new Promise(resolve => {
      pendingIdeas.push(resolve);
    }),
  });
  const store = new ProjectResourceStore({
    fetchers,
    metricsMetadataCoalesceMs: 4000,
    now: () => fakeNow,
    setTimer: (fn, ms) => {
      const id = { fn, ms, cleared: false };
      scheduled.push(id);
      return id;
    },
    clearTimer: id => {
      id.cleared = true;
    },
  });
  const scope = createActivityScope(true);
  const uIdeas = store.observe('p1', 'ideas', scope, () => {});

  // Initial fetch + WS baseline
  assert.equal(pendingIdeas.length, 1);
  pendingIdeas.shift()({ revision: 'i0', cards: [] });
  await flushMicrotasks();

  store.applyWsEvent('p1', { type: 'metrics.changed', revisions: { r1: 1 } });
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r1', ideas: 'i1', notes: 'n1' },
  });
  assert.equal(pendingIdeas.length, 1);
  pendingIdeas.shift()({ revision: 'i1', cards: [] });
  await flushMicrotasks();
  const afterBaseline = calls.filter(c => c.key === 'ideas').length;

  // Rapid metrics-driven ideas digest changes (notes unchanged) MUST coalesce under cooldown!
  fakeNow += 500;
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r2', ideas: 'i2', notes: 'n1' },
  });
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r3', ideas: 'i3', notes: 'n1' },
  });
  await flushMicrotasks();
  assert.equal(calls.filter(c => c.key === 'ideas').length, afterBaseline);
  assert.ok(scheduled.some(t => !t.cleared && t.ms === 3500));

  // A Markdown note edit (notes digest changed) MUST preempt cooldown and fire immediately (0ms)!
  store.applyWsEvent('p1', {
    type: 'workspace.changed',
    sections: { runs: 'r3', ideas: 'i4', notes: 'n2' },
  });
  await flushMicrotasks();
  assert.equal(calls.filter(c => c.key === 'ideas').length, afterBaseline + 1);
  assert.equal(pendingIdeas.length, 1);
  pendingIdeas.shift()({ revision: 'i4', cards: [] });
  await flushMicrotasks();

  uIdeas();
  store.dispose();
});
