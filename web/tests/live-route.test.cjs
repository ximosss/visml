const test = require('node:test');
const assert = require('node:assert/strict');
const { parseLiveRoute, liveHref } = require('../.test-build/lib/liveRoute.js');

test('live hashes preserve project and run workspace identity', () => {
  for (const page of ['overview', 'runs', 'idea', 'episodes']) {
    assert.deepEqual(parseLiveRoute(liveHref('project/name', page)), { project: 'project/name', page });
  }
  assert.deepEqual(parseLiveRoute(liveHref('bird-text2sql-rl', 'run', 'run/a #1')), { project: 'bird-text2sql-rl', page: 'run', runId: 'run/a #1' });
  assert.throws(() => liveHref('p', 'run'), /run ID/);
});

test('malformed routes never fabricate live page identities', () => {
  for (const hash of ['#/', '#/p/p/unknown', '#/p/p/history', '#/p/p/page', '#/p/p/page/a', '#/p/p/run/', '#/p/%zz/runs', '#/p/p/run/%zz', '#/p/p/run/a/extra']) {
    assert.deepEqual(parseLiveRoute(hash), { project: '', page: 'overview' });
  }
});
