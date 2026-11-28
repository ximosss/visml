const { test } = require('node:test');
const assert = require('node:assert/strict');
const { boundsApplied, boundsValid, reconcileEvents, contiguousSeq, turnStates, isActive, uncertainSend } = require('../.test-build/lib/researchState.js');
const event = (seq, type = 'user.message', thread_id = 'thread', turn_id = 'turn') => ({ seq, type, thread_id, turn_id, payload: {}, ts: 1 });

test('a failed preflight cannot lock the page as an ambiguous turn start', () => {
  assert.equal(uncertainSend(false), false);
  assert.equal(uncertainSend(false, 503), false);
  assert.equal(uncertainSend(true, 409), false);
  assert.equal(uncertainSend(true, 500), true);
  assert.equal(uncertainSend(true), true);
});

test('incomplete or nonfinite bounds cannot reuse a previously reviewed selection', () => {
  for (const [from, to] of [['', '450'], ['300', ''], ['Infinity', '450'], ['300', 'NaN'], ['450', '300']]) assert.equal(boundsValid(from, to), false);
  for (const [from, to] of [['', ''], ['-0.25', '0.5'], ['300', '450'], ['3.5', '3.5']]) assert.equal(boundsValid(from, to), true);
});

test('valid but unapplied drafts cannot silently compile the previous bounds', () => {
  assert.equal(boundsApplied('-0.25', '0.5', [300, 450]), false);
  assert.equal(boundsApplied('-0.25', '0.5', [-0.25, 0.5]), true);
  assert.equal(boundsApplied('', '', [0, 0]), false);
  assert.equal(boundsApplied('', '', null), true);
  assert.equal(boundsApplied('', '450', [300, 450]), false);
});

test('HTTP catch-up fills WS gaps without advancing past missing evidence', () => {
  let events = reconcileEvents([], [event(3), event(1)], 'thread');
  assert.equal(contiguousSeq(events), 1);
  events = reconcileEvents(events, [event(2), event(3), event(99, 'user.message', 'other')], 'thread');
  assert.deepEqual(events.map(e => e.seq), [1, 2, 3]);
  assert.equal(contiguousSeq(events), 3);
  assert.deepEqual(reconcileEvents(events, [event(1), event(2)], 'thread'), events);
});
test('page/thread switches exclude all stale responses', () => {
  const events = reconcileEvents([event(1)], [event(1, 'user.message', 'new'), event(2)], 'new');
  assert.equal(events.length, 1);
  assert.equal(events[0].thread_id, 'new');
});
test('late permission notifications cannot reactivate a terminal turn', () => {
  for (const terminal of ['completed', 'cancelled', 'failed', 'interrupted']) {
    const events = [event(1), event(2, `turn.${terminal}`), event(3, 'permission.resolved'), event(4, 'session.started'), event(5, 'permission.requested')];
    assert.equal(turnStates(events).get('turn'), terminal);
  }
});

test('turn state comes only from persisted events; permissions and terminal states reconcile', () => {
  const events = [event(1), event(2, 'permission.requested')];
  assert.equal(turnStates(events).get('turn'), 'waiting_permission');
  events.push(event(3, 'permission.resolved'));
  assert.equal(turnStates(events).get('turn'), 'running');
  events.push(event(4, 'turn.completed'));
  assert.equal(turnStates(events).get('turn'), 'completed');
  assert.equal(isActive('completed'), false);
  assert.equal(isActive('waiting_permission'), true);
  assert.equal(isActive('cancelling'), true);
});
