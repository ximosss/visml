const test = require('node:test');
const assert = require('node:assert/strict');
const { buildThoughtBlocks, deriveThoughtStage } = require('../.test-build/lib/thoughtBlocks.js');

function makeCard(id, status, overrides = {}) {
  return {
    path: `projects/p/cards/${id}.md`,
    hash: `h-${id}`,
    id,
    source_project: 'p',
    cross_project: false,
    references: [],
    runs: [],
    issues: [],
    progress: { run_count: 0, status_counts: {}, fraction: null },
    frontmatter: { id, project: 'p', title: id, status, ...overrides.frontmatter },
    ...overrides,
  };
}

test('Thought Block stage derivation surfaces completed doing runs for verdict', () => {
  const activeRunning = makeCard('a-running', 'doing', {
    progress: { run_count: 2, status_counts: { running: 1, finished: 1 }, fraction: 0.5 },
  });
  const finishedDoing = makeCard('b-finished', 'doing', {
    progress: { run_count: 2, status_counts: { finished: 2 }, fraction: 1 },
  });
  const backlog = makeCard('c-idea', 'idea');
  const concluded = makeCard('d-done', 'done');

  assert.equal(deriveThoughtStage(activeRunning).stage, 'active');
  assert.equal(deriveThoughtStage(finishedDoing).stage, 'review');
  assert.equal(deriveThoughtStage(backlog).stage, 'backlog');
  assert.equal(deriveThoughtStage(concluded).stage, 'concluded');
  // Defensive against missing progress object
  assert.equal(deriveThoughtStage({ ...backlog, progress: undefined }).stage, 'backlog');

  const blocks = buildThoughtBlocks([activeRunning, finishedDoing, backlog, concluded]);
  assert.deepEqual(blocks.map(b => b.code), ['THO-01', 'THO-02', 'THO-03', 'THO-04']);
  assert.equal(blocks[1].stage, 'review');
  assert.equal(blocks[2].stage, 'backlog');
});
