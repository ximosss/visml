const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Api, ApiError } = require('../.test-build/lib/api.js');

const query = { run_ids: ['r/1'], metric_keys: ['loss'], x_axis: 'step', max_points: 100, smooth: 0.4, range: [1, 10] };

test('HTTP methods preserve backend shapes and encode path segments without auth headers', async t => {
  const calls = [];
  const bodies = [[{ id: 'p' }], [{ id: 'r' }], { id: 'r', attempts: [] }, [{ key: 'loss' }], { series: [], watermark: {}, x_axis: 'step', axis_definitions: null, producer_ids: null, smooth: 0.4, read_at: 12 }];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, init });
    return Response.json(calls.length === 2 ? { items: bodies[1], total: 1, groups: null } : bodies[calls.length - 1]);
  });
  const api = new Api();
  const signal = new AbortController().signal;
  const actual = [await api.projects(signal), await api.runs('p /?#', signal), await api.run('p /?#', 'r/1?x', signal), await api.catalog('p /?#', signal), await api.query('p /?#', query, signal)];
  assert.deepEqual(actual, bodies);
  assert.deepEqual(calls.map(c => c.url), [
    '/api/vis/v1/projects',
    '/api/vis/v1/projects/p%20%2F%3F%23/runs/query',
    '/api/vis/v1/projects/p%20%2F%3F%23/runs/r%2F1%3Fx',
    '/api/vis/v1/projects/p%20%2F%3F%23/metrics/catalog',
    '/api/vis/v1/projects/p%20%2F%3F%23/metrics/query',
  ]);
  for (const { init } of calls) {
    assert.equal(init.headers.Authorization, undefined);
    assert.equal(init.signal, signal);
  }
  assert.deepEqual(calls.map(c => c.init.method), ['GET', 'POST', 'GET', 'GET', 'POST']);
  assert.equal(calls[1].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[1].init.body), { offset: 0, limit: 500, sort_by: 'id' });
  assert.equal(calls[4].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[4].init.body), query);
});

test('runs POST query unwraps a two-run backend response', async t => {
  const items = [{ id: 'bird-1' }, { id: 'bird-2' }];
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, init });
    assert.equal(url, '/api/vis/v1/projects/bird/runs/query');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, undefined);
    assert.deepEqual(JSON.parse(init.body), { offset: 0, limit: 500, sort_by: 'id' });
    return Response.json({ items, total: 2, groups: null });
  });
  assert.deepEqual(await new Api().runs('bird'), items);
  assert.equal(calls.length, 1);
});

test('runs iterates all POST pages at the backend 500-run limit', async t => {
  const items = Array.from({ length: 1003 }, (_, i) => ({ id: `run-${String(i).padStart(4, '0')}` }));
  const offsets = [];
  const signal = new AbortController().signal;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { offset, limit, sort_by } = JSON.parse(init.body);
    offsets.push(offset);
    assert.equal(url, '/api/vis/v1/projects/bird/runs/query');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, undefined);
    assert.equal(init.headers['Content-Type'], 'application/json');
    assert.equal(init.signal, signal);
    assert.equal(limit, 500);
    assert.equal(sort_by, 'id');
    return Response.json({ items: items.slice(offset, offset + limit), total: items.length, groups: null });
  });
  assert.deepEqual(await new Api().runs('bird', signal), items);
  assert.deepEqual(offsets, [0, 500, 1000]);
});

test('runs terminates on an empty page even when the total changed', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return Response.json({ items: [], total: 2, groups: null });
  });
  assert.deepEqual(await new Api().runs('bird'), []);
  assert.equal(calls, 1);
});

test('runs propagates a later page cancellation without returning partial results', async t => {
  const controller = new AbortController();
  const aborted = new DOMException('Cancelled', 'AbortError');
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    assert.equal(signal, controller.signal);
    if (++calls === 1) return Response.json({ items: [{ id: 'r' }], total: 2, groups: null });
    controller.abort();
    throw aborted;
  });
  await assert.rejects(new Api().runs('bird', controller.signal), error => error === aborted);
  assert.equal(calls, 2);
});

test('structured HTTP errors include status, details and request id; proxy failures stay descriptive', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: {
    code: 'validation_error', message: 'Invalid request', details: [{ loc: ['max_points'] }], request_id: 'req-1',
  } }, { status: 422 }));
  await assert.rejects(new Api().query('p', query), error => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 422);
    assert.equal(error.code, 'validation_error');
    assert.equal(error.request_id, 'req-1');
    assert.deepEqual(error.details, [{ loc: ['max_points'] }]);
    assert.match(error.message, /422.*validation_error.*Invalid request/);
    return true;
  });
  globalThis.fetch = async () => new Response('upstream unavailable', { status: 503, headers: { 'X-Request-ID': 'proxy-1' } });
  await assert.rejects(new Api().projects(), error => error.status === 503 && error.request_id === 'proxy-1' && /upstream unavailable/.test(error.message));
  globalThis.fetch = async () => new Response('', { status: 403, statusText: 'Forbidden' });
  await assert.rejects(new Api().projects(), /403.*Forbidden/);
});

test('cancellation propagates the original AbortError without wrapping or retry', async t => {
  const controller = new AbortController();
  const aborted = new DOMException('Cancelled', 'AbortError');
  let calls = 0;
  t.mock.method(globalThis, 'fetch', (_url, { signal }) => new Promise((_resolve, reject) => {
    calls++;
    if (signal.aborted) reject(aborted);
    else signal.addEventListener('abort', () => reject(aborted), { once: true });
  }));
  const request = new Api().projects(controller.signal);
  controller.abort();
  await assert.rejects(request, error => error === aborted);
  await assert.rejects(new Api().runs('p', controller.signal), error => error === aborted);
  assert.equal(calls, 2);
});

function sockets(t, protocol = 'https:') {
  const instances = [];
  class Socket {
    constructor(url) { this.url = url; this.sent = []; this.closed = false; instances.push(this); }
    send(text) { this.sent.push(JSON.parse(text)); }
    close() { this.closed = true; }
    open() { this.onopen?.({}); }
    message(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
    end(code = 1006) { this.onclose?.({ code }); }
  }
  for (const [key, value] of Object.entries({ window: { location: { href: `${protocol}//localhost:8123/ui?other=1` } }, WebSocket: Socket })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    });
  }
  const timers = new Map();
  const delays = [];
  let id = 0;
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => { delays.push(delay); timers.set(++id, fn); return id; });
  t.mock.method(globalThis, 'clearTimeout', key => timers.delete(key));
  return { instances, timers, delays, tick() {
    assert.equal(timers.size, 1);
    const [key, fn] = timers.entries().next().value;
    timers.delete(key);
    fn();
  } };
}

test('WS hello subscribes to project; handles changes, reconnect invalidation, and cleanup', t => {
  const env = sockets(t);
  const statuses = [];
  let changes = 0;
  const stop = new Api().subscribe('p /?', () => changes++, status => statuses.push(status));
  const first = env.instances[0];
  assert.equal(first.url, 'wss://localhost:8123/api/vis/v1/events');
  assert.deepEqual(statuses, ['connecting']);
  first.open();
  assert.deepEqual(first.sent, [{ project: 'p /?' }]);
  assert.equal(changes, 1);
  first.onmessage({ data: 'invalid json' });
  first.message({ type: 'thread.event' });
  first.message({ type: 'metrics.changed', project: 'other' });
  assert.equal(changes, 1);
  first.message({ type: 'metrics.changed', project: 'p /?', revisions: {} });
  assert.equal(changes, 2);
  assert.equal(statuses.at(-1), 'live');
  first.onerror({});
  assert.equal(env.timers.size, 0); // Transport errors must not double-schedule retries.
  first.end();
  assert.equal(statuses.at(-1), 'reconnecting');
  assert.deepEqual(env.delays, [1000]);
  env.tick();
  const second = env.instances[1];
  first.message({ type: 'metrics.changed' }); // Stale sockets cannot invalidate.
  assert.equal(changes, 2);
  second.open();
  assert.equal(changes, 3);
  second.message({ type: 'workspace.changed' });
  assert.equal(changes, 4);
  assert.equal(statuses.at(-1), 'live');
  const lateMessage = second.onmessage;
  stop();
  stop();
  assert.equal(second.closed, true);
  lateMessage({ data: '{"type":"metrics.changed"}' });
  assert.equal(changes, 4);
  assert.equal(env.timers.size, 0);
});

test('WS backoff is bounded, does not reset on open, and pending retry is cancelled', t => {
  const env = sockets(t, 'http:');
  const stop = new Api().subscribe('p', () => {}, () => {});
  assert.equal(env.instances[0].url, 'ws://localhost:8123/api/vis/v1/events');
  for (let i = 0; i < 8; i++) {
    env.instances.at(-1).open();
    env.instances.at(-1).end();
    if (i < 7) env.tick();
  }
  assert.deepEqual(env.delays, [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  stop();
  assert.equal(env.timers.size, 0);
});

test('live server traffic resets reconnect backoff', t => {
  const env = sockets(t);
  const stop = new Api().subscribe('p', () => {}, () => {});
  env.instances[0].end();
  env.tick();
  env.instances[1].end();
  env.tick();
  env.instances[2].open();
  env.instances[2].message({ type: 'metrics.changed', project: 'p' });
  env.instances[2].end();
  assert.deepEqual(env.delays, [1000, 2000, 1000]);
  stop();
});

test('WS constructor failure uses cancellable backoff', t => {
  const env = sockets(t);
  globalThis.WebSocket = class { constructor() { throw new Error('Offline'); } };
  const statuses = [];
  const stop = new Api().subscribe('p', () => {}, s => statuses.push(s));
  assert.deepEqual(statuses, ['connecting', 'reconnecting']);
  assert.deepEqual(env.delays, [1000]);
  stop();
  assert.equal(env.timers.size, 0);
});

test('WS 4403 is terminal and never schedules reconnect', t => {
  const env = sockets(t);
  const statuses = [];
  const stop = new Api().subscribe('p', () => {}, s => statuses.push(s));
  env.instances[0].open();
  env.instances[0].end(4403);
  assert.deepEqual(statuses, ['connecting', 'forbidden']);
  assert.equal(env.timers.size, 0);
  assert.deepEqual(env.delays, []);
  stop();
});

test('WS server ping heartbeat marks live and resets backoff without emitting onChange', t => {
  const env = sockets(t);
  const statuses = [];
  let changes = 0;
  const stop = new Api().subscribe('p', () => changes++, s => statuses.push(s));
  env.instances[0].end();
  env.tick();
  env.instances[1].open();
  assert.equal(changes, 1); // connected event only
  env.instances[1].message({ type: 'ping', project: 'p' });
  assert.equal(changes, 1); // ping must not emit redundant change events
  assert.equal(statuses.at(-1), 'live');
  env.instances[1].end();
  assert.deepEqual(env.delays, [1000, 1000]); // backoff reset by ping
  stop();
});

test('WS indexing.progress events forward live cold-boot progress and mark connection live', t => {
  const env = sockets(t);
  const events = [];
  const statuses = [];
  const stop = new Api().subscribe('p', ev => events.push(ev), s => statuses.push(s));
  env.instances[0].open();
  env.instances[0].message({
    type: 'indexing.progress',
    project: 'p',
    active: true,
    phase: 'catalog',
    runs_done: 12,
    runs_total: 100,
    rows_scanned: 50000,
    rows_total: 500000,
    started_at: 100,
    updated_at: 101,
    seq: 1,
  });
  assert.equal(statuses.at(-1), 'live');
  assert.equal(events.at(-1).type, 'indexing.progress');
  assert.equal(events.at(-1).runs_done, 12);
  stop();
});
