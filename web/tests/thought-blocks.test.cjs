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

test('same-ID cards in different projects keep separate selection, placement and lineage', () => {
  const { cardKey, resolveCardColumn } = require('../.test-build/lib/boards.js');
  const { matchIdeaCard } = require('../.test-build/lib/liveRoute.js');
  const a = makeCard('dup', 'doing');
  const b = makeCard('dup', 'doing', { source_project: 'other', cross_project: true, path: 'projects/other/cards/dup.md' });
  const child = makeCard('child', 'doing', { frontmatter: { parent: 'dup', status: 'doing' } });
  const blocks = buildThoughtBlocks([b, a, child]);
  assert.equal(matchIdeaCard([a, b], { cardId: 'dup' }), null);
  const selected = matchIdeaCard([a, b], { cardId: 'dup', cardPath: b.path });
  assert.equal(blocks.find(block => block.key === cardKey(selected)).card, b);
  assert.deepEqual(blocks.find(x => x.card === a).childKeys, [cardKey(child)]);
  assert.deepEqual(blocks.find(x => x.card === b).childKeys, []);
  const board = { columns: [{ id: 'one' }, { id: 'two' }], placements: { dup: 'one', [cardKey(b)]: 'two' } };
  assert.equal(resolveCardColumn(board, a, false), 'one');
  assert.equal(resolveCardColumn(board, b, false), 'two');
  // Legacy bare-id placement must never hijack a cross-project card that has no cardKey entry yet.
  const legacyOnlyBoard = { columns: [{ id: 'one' }, { id: 'two' }], placements: { dup: 'one' } };
  assert.equal(resolveCardColumn(legacyOnlyBoard, a, false), 'one');
  assert.equal(resolveCardColumn(legacyOnlyBoard, b, false), null);
});
