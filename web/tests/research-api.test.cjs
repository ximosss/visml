const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Api, ApiError } = require('../.test-build/lib/api.js');

const page = { id: 'page', metric_key: 'loss', identity: 'hash', runs: ['r'], view: {}, thread_id: 'thread', status: 'open', revision: 1, position: 0, opened_at: 1, closed_at: null };
const event = seq => ({ thread_id: 't /?', seq, turn_id: 'turn', type: 'acp.agent_message_chunk', payload: { content: { type: 'text', text: 'hello' } }, ts: 1 });

test('research HTTP methods use actual routes, preserve envelopes, encode segments and forward signals', async t => {
  const calls = [];
  const signal = new AbortController().signal;
  const api = new Api('private-token');
  const snapshot = { id: 'snapshot', hash: 'hash', payload: { prompt: 'exact prompt' } };
  const saved = { saved: false, complete: false, proposal: null, text: 'answer', report: {}, partial: null };
  const cases = [
    [() => api.pages('p /?', signal), 'GET', '/pages', undefined, [page]],
    [() => api.openPage('p /?', { metric_key: 'loss', run_ids: ['r'], choice: 'restore', view: { smooth: 0.2 } }, signal), 'POST', '/pages/open', { metric_key: 'loss', run_ids: ['r'], choice: 'restore', view: { smooth: 0.2 } }, page],
    [() => api.page('p /?', 'id /?', signal), 'GET', '/pages/id%20%2F%3F', undefined, { ...page, analyses: [] }],
    [() => api.patchPage('p /?', 'id /?', { expected_revision: 1, status: 'closed', view: { range: null } }, signal), 'PATCH', '/pages/id%20%2F%3F', { expected_revision: 1, status: 'closed', view: { range: null } }, { ...page, status: 'closed', revision: 2 }],
    [() => api.deletePage('p /?', 'id /?', signal), 'DELETE', '/pages/id%20%2F%3F', undefined, { id: 'id /?', status: 'deleted', retained: 'evidence retained' }],
    [() => api.compileContext('p /?', { page_id: 'page', message: 'why?', agent: 'codex', references: [], removed: ['code'] }, signal), 'POST', '/contexts/compile', { page_id: 'page', message: 'why?', agent: 'codex', references: [], removed: ['code'] }, snapshot],
    [() => api.startTurn('p /?', 't /?', { snapshot_id: 'snapshot', request_key: 'key' }, signal), 'POST', '/threads/t%20%2F%3F/turns', { snapshot_id: 'snapshot', request_key: 'key' }, { id: 'turn', status: 'queued', snapshot_id: 'snapshot', thread_id: 't /?' }],
    [() => api.cancelTurn('p /?', 'unused-thread', 'turn /?', signal), 'POST', '/turns/turn%20%2F%3F/cancel', undefined, { id: 'turn /?', status: 'cancelled' }],
    [() => api.decidePermission('p /?', 'unused-thread', 'perm /?', null, signal), 'POST', '/permissions/perm%20%2F%3F/decision', { option_id: null }, { id: 'perm /?', decision: null }],
    [() => api.decidePermission('p /?', 'unused-thread', 'perm /?', 'allow-once', signal), 'POST', '/permissions/perm%20%2F%3F/decision', { option_id: 'allow-once' }, { id: 'perm /?', decision: 'allow-once' }],
    [() => api.saveAnswer('p /?', 't /?', 'turn /?', { path: 'answer.md', preview: true, bindings: [{ ordinal: 0 }], require_complete: false, allow_unverified: true, allow_partial: true }, signal), 'POST', '/threads/t%20%2F%3F/turns/turn%20%2F%3F/note', { path: 'answer.md', preview: true, bindings: [{ ordinal: 0 }], require_complete: false, allow_unverified: true, allow_partial: true }, saved],
  ];
  for (const [invoke, method, path, body, response] of cases) {
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      calls.push({ url, init });
      assert.equal(url, `/api/vis/v1/projects/p%20%2F%3F${path}`);
      assert.equal(init.method, method);
      assert.equal(init.signal, signal);
      assert.equal(init.headers.Authorization, 'Bearer private-token');
      assert.equal(init.headers['Content-Type'], body === undefined ? undefined : 'application/json');
      assert.deepEqual(init.body === undefined ? undefined : JSON.parse(init.body), body);
      return Response.json(response);
    });
    assert.deepEqual(await invoke(), response);
  }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.method, 'GET');
    return Response.json({ url });
  });
  assert.deepEqual(await api.agents(signal), { url: '/api/vis/v1/agents' });
  assert.deepEqual(await api.noteProposal('change /?', signal), { url: '/api/vis/v1/note-changes/change%20%2F%3F' });
  assert.equal(calls.length, cases.length);
});

test('events drains HTTP pages using last sequence rather than offset and keeps cancellation signal', async t => {
  const signal = new AbortController().signal;
  const cursors = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const parsed = new URL(url, 'http://localhost');
    const after = Number(parsed.searchParams.get('after'));
    cursors.push(after);
    assert.equal(parsed.pathname, '/api/vis/v1/projects/p%2Fq/threads/t%20%2F%3F/events');
    assert.equal(parsed.searchParams.get('limit'), '500');
    assert.equal(init.signal, signal);
    return Response.json(after === 7 ? Array.from({ length: 500 }, (_, i) => event(10 + i * 2)) : [event(1010)]);
  });
  const result = await new Api().events('p/q', 't /?', 7, signal);
  assert.equal(result.length, 501);
  assert.deepEqual(cursors, [7, 1008]);
  assert.equal(result.at(-1).seq, 1010);
});

test('events handles empty pages, exact page boundary, and refuses a stuck cursor', async t => {
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json(++count === 1 ? Array.from({ length: 500 }, (_, i) => event(i + 1)) : []));
  assert.equal((await new Api().events('p', 't')).length, 500);
  assert.equal(count, 2);
  t.mock.method(globalThis, 'fetch', async () => Response.json(Array.from({ length: 500 }, () => event(1))));
  await assert.rejects(new Api().events('p', 't', 1), /cursor did not advance/);
});

test('research errors preserve conflict details and AbortError, including later event pages', async t => {
  const payload = { error: { code: 'conflict', message: 'Page revision changed', details: { revision: 3 }, request_id: 'req' } };
  t.mock.method(globalThis, 'fetch', async () => Response.json(payload, { status: 409 }));
  await assert.rejects(new Api().patchPage('p', 'page', { expected_revision: 1 }), error => error instanceof ApiError && error.status === 409 && error.request_id === 'req' && error.details.revision === 3);
  const aborted = new DOMException('Cancelled', 'AbortError');
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 1) return Response.json(Array.from({ length: 500 }, (_, i) => event(i + 1)));
    throw aborted;
  });
  await assert.rejects(new Api().events('p', 't'), error => error === aborted);
});

function sockets(t) {
  const instances = [];
  const timers = new Map();
  let next = 0;
  t.mock.method(globalThis, 'setTimeout', fn => { timers.set(++next, fn); return next; });
  t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id));
  const oldWindow = globalThis.window;
  const oldSocket = globalThis.WebSocket;
  globalThis.window = { location: { href: 'https://localhost/' } };
  globalThis.WebSocket = class {
    constructor(url) { this.url = url; this.sent = []; instances.push(this); }
    send(raw) { this.sent.push(JSON.parse(raw)); }
    open() { this.onopen?.(); }
    message(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
    end(code = 1006) { this.onclose?.({ code }); }
    close() { this.closed = true; }
  };
  t.after(() => { globalThis.window = oldWindow; globalThis.WebSocket = oldSocket; });
  return { instances, timers, tick() { const [id, fn] = timers.entries().next().value; timers.delete(id); fn(); } };
}

test('thread WS reconnect keeps maximum seq, delivers duplicates for UI dedup, filters wrong threads and cleans up', t => {
  const env = sockets(t);
  const statuses = [];
  const received = [];
  let changes = 0;
  const stop = new Api('secret').subscribe('p', () => changes++, s => statuses.push(s), { threadId: 't /?', after: 4, onEvent: e => received.push(e) });
  const first = env.instances[0];
  first.open();
  assert.equal(first.url, 'wss://localhost/api/vis/v1/events');
  assert.deepEqual(first.sent[0], { token: 'secret', project: 'p', thread_id: 't /?', after: 4 });
  first.message({ type: 'thread.event', event: event(8) });
  first.message({ type: 'thread.event', event: event(8) });
  first.message({ type: 'thread.event', event: event(6) });
  first.message({ type: 'thread.event', event: { ...event(100), thread_id: 'other' } });
  first.message({ type: 'thread.event', event: { ...event(100), seq: 'bad' } });
  assert.deepEqual(received.map(e => e.seq), [8, 8, 6]);
  assert.equal(changes, 1);
  assert.equal(statuses.at(-1), 'live');
  first.end();
  env.tick();
  const second = env.instances[1];
  second.open();
  assert.equal(second.sent[0].after, 8);
  first.message({ type: 'thread.event', event: event(99) });
  second.message({ type: 'thread.event', event: event(8) });
  second.message({ type: 'workspace.changed', project: 'p' });
  assert.deepEqual(received.map(e => e.seq), [8, 8, 6, 8]);
  assert.equal(changes, 3);
  const late = second.onmessage;
  stop();
  late({ data: JSON.stringify({ type: 'thread.event', event: event(9) }) });
  assert.equal(received.length, 4);
  assert.equal(second.closed, true);
  assert.equal(env.timers.size, 0);
});

test('thread WS auth failure is terminal and reconnect cleanup cancels pending timers', t => {
  const env = sockets(t);
  const statuses = [];
  const api = new Api();
  const stop = api.subscribe('p', () => {}, s => statuses.push(s), { threadId: 't /?', onEvent: () => assert.fail('unexpected event') });
  env.instances[0].open();
  env.instances[0].end(4403);
  assert.equal(statuses.at(-1), 'unauthorized');
  assert.equal(env.timers.size, 0);
  stop();
  const stopRetry = api.subscribe('p', () => {}, () => {}, { threadId: 't /?', onEvent: () => {} });
  env.instances[1].end();
  assert.equal(env.timers.size, 1);
  stopRetry();
  assert.equal(env.timers.size, 0);
});
