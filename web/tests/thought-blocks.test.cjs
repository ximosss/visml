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

test('Symphony Human-Review gate surfaces cards with pending proposals or completed doing runs', () => {
  const activeRunning = makeCard('a-running', 'doing', {
    progress: { run_count: 2, status_counts: { running: 1, finished: 1 }, fraction: 0.5 },
  });
  const finishedDoing = makeCard('b-finished', 'doing', {
    progress: { run_count: 2, status_counts: { finished: 2 }, fraction: 1 },
  });
  const backlog = makeCard('c-idea', 'idea');
  const concluded = makeCard('d-done', 'done');
  const proposal = {
    id: 'prop-1',
    path: backlog.path,
    status: 'proposed',
    before_text: '',
    after_text: '',
    base_hash: null,
    source: 'idea-agent',
    created_at: 1,
    applied_hash: null,
    operation: 'write',
    diff: '+x',
  };

  assert.equal(deriveThoughtStage(activeRunning, []).stage, 'active');
  assert.equal(deriveThoughtStage(finishedDoing, []).stage, 'review');
  assert.equal(deriveThoughtStage(backlog, []).stage, 'backlog');
  assert.equal(deriveThoughtStage(backlog, [proposal]).stage, 'review');
  assert.equal(deriveThoughtStage(concluded, []).stage, 'concluded');
  // Defensive against missing progress object
  assert.equal(deriveThoughtStage({ ...backlog, progress: undefined }, []).stage, 'backlog');

  const blocks = buildThoughtBlocks([activeRunning, finishedDoing, backlog, concluded], [proposal]);
  assert.deepEqual(blocks.map(b => b.code), ['THO-01', 'THO-02', 'THO-03', 'THO-04']);
  assert.equal(blocks[1].stage, 'review');
  assert.equal(blocks[2].stage, 'review');
  assert.equal(blocks[2].pendingProposals.length, 1);
});
