const test = require('node:test');
const assert = require('node:assert/strict');
const { createCrosshairSyncBus, createHoverSyncBus } = require('../.test-build/lib/chartSync.js');

test('crosshair sync bus isolates groups and cleans up unsubscribed listeners', () => {
  const bus = createCrosshairSyncBus();
  const seenA = [];
  const seenB = [];

  const offA1 = bus.subscribe('step', (sourceId, x) => seenA.push([sourceId, x]));
  const offA2 = bus.subscribe('step', (sourceId, x) => seenA.push([`mirror:${sourceId}`, x]));
  const offB = bus.subscribe('defined', (sourceId, x) => seenB.push([sourceId, x]));

  bus.emit('step', 'card-1', 42);
  assert.deepEqual(seenA, [['card-1', 42], ['mirror:card-1', 42]]);
  assert.deepEqual(seenB, []);

  offA2();
  bus.emit('step', 'card-2', null);
  assert.deepEqual(seenA, [['card-1', 42], ['mirror:card-1', 42], ['card-2', null]]);

  offA1();
  offB();
  // Emitting to an empty/unknown group must be a safe no-op
  bus.emit('step', 'card-3', 100);
  bus.emit('missing', 'card-3', 100);
  assert.equal(seenA.length, 3);
  assert.equal(seenB.length, 0);
});

test('hover sync bus tracks current runId, deduplicates repeated emissions, and unsubscribes cleanly', () => {
  const bus = createHoverSyncBus();
  assert.equal(bus.getCurrent(), null);

  const events = [];
  const off = bus.subscribe(runId => events.push(runId));

  bus.emit('run-1');
  bus.emit('run-1'); // deduplicated
  assert.equal(bus.getCurrent(), 'run-1');
  assert.deepEqual(events, ['run-1']);

  bus.emit('run-2');
  bus.emit(null);
  bus.emit(null); // deduplicated
  assert.equal(bus.getCurrent(), null);
  assert.deepEqual(events, ['run-1', 'run-2', null]);

  off();
  bus.emit('run-3');
  assert.equal(bus.getCurrent(), 'run-3');
  assert.deepEqual(events, ['run-1', 'run-2', null]);
});
