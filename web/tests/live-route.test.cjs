const test = require('node:test');
const assert = require('node:assert/strict');
const { parseLiveRoute, liveHref } = require('../.test-build/lib/liveRoute.js');

test('live hashes preserve project and persisted research page identity', () => {
  for (const page of ['overview', 'runs', 'idea', 'episodes', 'history']) {
    assert.deepEqual(parseLiveRoute(liveHref('project/name', page)), { project: 'project/name', page });
  }
  assert.deepEqual(parseLiveRoute(liveHref('bird-text2sql-rl', 'research', 'page/a #1')), { project: 'bird-text2sql-rl', page: 'research', pageId: 'page/a #1' });
  assert.throws(() => liveHref('p', 'research'), /page ID/);
});

test('malformed routes never fabricate live page identities', () => {
  for (const hash of ['#/', '#/p/p/unknown', '#/p/p/page', '#/p/p/page/', '#/p/%zz/runs', '#/p/p/page/%zz', '#/p/p/page/a/extra']) {
    assert.deepEqual(parseLiveRoute(hash), { project: '', page: 'overview' });
  }
});
