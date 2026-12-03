const test = require('node:test');
const assert = require('node:assert/strict');
const { parseLiveRoute, liveHref } = require('../.test-build/lib/liveRoute.js');

test('live hashes preserve project and persisted research page identity', () => {
  for (const page of ['overview', 'runs', 'table', 'groups', 'artifacts', 'episodes', 'ideas', 'history']) {
    assert.deepEqual(parseLiveRoute(liveHref('project/name', page)), { project: 'project/name', page });
  }
  assert.deepEqual(parseLiveRoute(liveHref('bird-text2sql-rl', 'research', 'page/a #1')), { project: 'bird-text2sql-rl', page: 'research', pageId: 'page/a #1' });
  assert.throws(() => liveHref('p', 'research'), /page ID/);
});

test('malformed and legacy demo routes never fabricate live page identities', () => {
  for (const hash of ['#/', '#/p/p/idea', '#/p/p/page', '#/p/p/page/', '#/p/%zz/runs', '#/p/p/page/%zz', '#/p/p/page/a/extra']) {
    assert.deepEqual(parseLiveRoute(hash), { project: '', page: 'overview' });
  }
});

test('run detail tabs and comparison identities survive deep links', () => {
  assert.deepEqual(parseLiveRoute(liveHref('p', 'run', 'a #2', { runTab: 'logs' })), {
    project: 'p', page: 'run', runId: 'a #2', runTab: 'logs',
  });
  assert.deepEqual(parseLiveRoute(liveHref('p', 'compare', undefined, { compareLeft: 'a/b', compareRight: 'x & y' })), {
    project: 'p', page: 'compare', compareLeft: 'a/b', compareRight: 'x & y',
  });
});
