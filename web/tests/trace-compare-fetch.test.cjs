const test = require('node:test');
const assert = require('node:assert/strict');
const { createDetailFetchCoordinator } = require('../.test-build/lib/traceCompareFetch.js');
const { buildTraceFields } = require('../.test-build/lib/traceFields.js');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('comparing 6 uncached traces issues exactly 6 requests with zero sibling aborts', async () => {
  const coordinator = createDetailFetchCoordinator();
  const ids = ['ep1', 'ep2', 'ep3', 'ep4', 'ep5', 'ep6'];
  const cached = new Set();
  const failed = new Set();
  const pending = new Map();
  let fetchCalls = 0;
  let abortCount = 0;

  function syncNow() {
    coordinator.sync({
      scopeKey: 'proj-a',
      active: true,
      wantedIds: ids,
      cachedIds: cached,
      failedIds: failed,
      fetchOne(id, signal) {
        fetchCalls += 1;
        const d = deferred();
        signal.addEventListener('abort', () => {
          abortCount += 1;
          const err = new Error('Aborted');
          err.name = 'AbortError';
          d.reject(err);
        });
        pending.set(id, d);
        return d.promise;
      },
      onSuccess(id) {
        cached.add(id);
        syncNow();
      },
      onError(id) {
        failed.add(id);
      },
    });
  }

  syncNow();
  assert.equal(fetchCalls, 6);
  assert.equal(coordinator.inFlightCount(), 6);

  for (const id of ids) {
    pending.get(id).resolve({ id });
    await Promise.resolve();
    await Promise.resolve();
  }

  assert.equal(fetchCalls, 6);
  assert.equal(abortCount, 0);
  assert.equal(cached.size, 6);
  assert.equal(failed.size, 0);
  assert.equal(coordinator.inFlightCount(), 0);
});

test('removing one ID aborts only that ID, failure surfaces error, and retry refetches only the failed ID', async () => {
  const coordinator = createDetailFetchCoordinator();
  let wanted = ['ep1', 'ep2', 'ep3'];
  const cached = new Set();
  const failed = new Set();
  const errors = new Map();
  const abortedIds = [];
  const fetchedIds = [];
  const pending = new Map();

  function syncNow(active = true, scopeKey = 'proj-a') {
    coordinator.sync({
      scopeKey,
      active,
      wantedIds: wanted,
      cachedIds: cached,
      failedIds: failed,
      fetchOne(id, signal) {
        fetchedIds.push(id);
        const d = deferred();
        signal.addEventListener('abort', () => {
          abortedIds.push(id);
          const err = new Error('Aborted');
          err.name = 'AbortError';
          d.reject(err);
        });
        pending.set(id, d);
        return d.promise;
      },
      onSuccess(id) {
        cached.add(id);
      },
      onError(id, err) {
        failed.add(id);
        errors.set(id, err instanceof Error ? err.message : String(err));
      },
    });
  }

  syncNow();
  assert.deepEqual(fetchedIds, ['ep1', 'ep2', 'ep3']);

  // Remove ep3 while in flight: only ep3 is aborted.
  wanted = ['ep1', 'ep2'];
  syncNow();
  assert.deepEqual(abortedIds, ['ep3']);
  assert.equal(coordinator.inFlightCount(), 2);

  // ep2 fails with server error.
  pending.get('ep2').reject(new Error('503 overloaded'));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(errors.get('ep2'), '503 overloaded');

  // Re-syncing while ep2 is in failedIds does not spam retries.
  syncNow();
  assert.deepEqual(fetchedIds, ['ep1', 'ep2', 'ep3']);

  // Retrying ep2 clears failedIds and fetches only ep2.
  failed.delete('ep2');
  errors.delete('ep2');
  syncNow();
  assert.deepEqual(fetchedIds, ['ep1', 'ep2', 'ep3', 'ep2']);

  // Closing the dialog aborts remaining in-flight fetches and suppresses late completions.
  const ep1BeforeClose = pending.get('ep1');
  syncNow(false);
  assert.equal(coordinator.inFlightCount(), 0);
  ep1BeforeClose.resolve({ id: 'ep1' });
  await Promise.resolve();
  assert.equal(cached.has('ep1'), false);
});

test('buildTraceFields disambiguates colliding reward components, scores, and double-space keys', () => {
  const { traceAllColumns } = buildTraceFields(
    { rc: ['exact', 'format'], sc: ['exact', 'a  b'] },
    [],
    false,
  );
  const byId = new Map(traceAllColumns.map(c => [c.id, c.label]));
  assert.equal(byId.get('reward_components.exact'), 'reward_components.exact');
  assert.equal(byId.get('scores.exact'), 'scores.exact');
  assert.equal(byId.get('reward_components.format'), 'format');
  assert.equal(byId.get('scores.a  b'), '"scores.a  b"');
});
