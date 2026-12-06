const test = require('node:test');
const assert = require('node:assert/strict');
const { translate, fontScalePx, SUPPORTED_LOCALES } = require('../.test-build/lib/i18nDict.js');
const { formatRelativeTime } = require('../.test-build/lib/colors.js');
const { parseLiveRoute, liveHref } = require('../.test-build/lib/liveRoute.js');
const {
  boardsNotePath,
  buildNoteTree,
  defaultProjectBoards,
  isInternalBoardNote,
  parseBoardsNote,
  replaceNoteBody,
  resolveCardColumn,
  serializeBoardsNote,
  splitFrontmatter,
} = require('../.test-build/lib/boards.js');
const {
  filterAndSortRuns,
  groupExplorerRuns,
  middleTruncate,
  orderMetricSections,
  reorderItems,
} = require('../.test-build/lib/runExplorer.js');
const { notebookPanelsForSave } = require('../.test-build/lib/notebookLayout.js');
const { formatRolloutSessionTitle, isRolloutSession } = require('../.test-build/lib/history.js');

test('i18n supports EN default, zh-CN switching, interpolation, and font scales', () => {
  assert.deepEqual(SUPPORTED_LOCALES.map(l => l.id), ['en', 'zh-CN']);
  assert.equal(translate('en', 'brand.slogan'), 'Personal Experiment Notebook');
  assert.equal(translate('zh-CN', 'brand.slogan'), '个人实验笔记本');
  assert.equal(translate('en', 'runs.visualized', { n: 9 }), '9 visualized');
  assert.equal(translate('zh-CN', 'runs.visualized', { n: 9 }), '已显示 9 条');
  assert.equal(fontScalePx('md'), 18);
  assert.equal(fontScalePx('xl'), 24);
  const nowSec = Math.floor(Date.now() / 1000) - 120;
  assert.equal(formatRelativeTime(nowSec, 'en'), '2m ago');
  assert.equal(formatRelativeTime(nowSec, 'zh-CN'), '2 分钟前');
  assert.equal(translate('en', 'idea.newBoard'), 'New');
  assert.equal(translate('zh-CN', 'idea.newBoard'), '新建');
  assert.equal(translate('en', 'history.tab.rollouts'), 'Rollouts');
  assert.equal(translate('zh-CN', 'history.tab.rollouts'), '采样');
});

test('history classifies rollout sessions separately from thought and note sessions', () => {
  const title = formatRolloutSessionTitle('q-42', 120, 'grpo-v5');
  assert.equal(title, 'Rollout: q-42 (grpo-v5 · step 120)');
  assert.equal(isRolloutSession({ title, idea_path: null }), true);
  assert.equal(isRolloutSession({ title: '采样: q-42', idea_path: null }), true);
  assert.equal(isRolloutSession({ title, idea_path: 'projects/bird/cards/idea-1.md' }), false);
  assert.equal(isRolloutSession({ title: '研究进度整理与笔记维护', idea_path: null }), false);
});

test('routes support home, all projects, and split-screen collab tabs', () => {
  assert.deepEqual(parseLiveRoute('#/'), { project: '', page: 'overview' });
  assert.deepEqual(parseLiveRoute('#/projects'), { project: '', page: 'projects' });
  assert.equal(liveHref('', 'projects'), '#/projects');
  assert.equal(liveHref('', 'overview'), '#/');
  assert.deepEqual(
    parseLiveRoute(liveHref('bird/rl', 'collab', 'sess-123')),
    { project: 'bird/rl', page: 'collab', collabId: 'sess-123' },
  );
  assert.throws(() => liveHref('bird', 'collab'), /session ID/);
});

test('multi-board serialization, frontmatter stripping, and current-project-first note tree', () => {
  const doc = defaultProjectBoards();
  doc.boards.push({
    id: 'board-ablation',
    name: 'Ablations',
    columns: [{ id: 'c1', title: 'Queued' }, { id: 'c2', title: 'Verified' }],
    placements: { 'card-1': 'c2' },
  });
  const roundTripped = parseBoardsNote(serializeBoardsNote(doc));
  assert.equal(roundTripped.boards.length, 2);
  assert.equal(roundTripped.boards[1].name, 'Ablations');
  assert.equal(
    resolveCardColumn(roundTripped.boards[1], { id: 'card-1', frontmatter: { status: 'idea' } }, false),
    'c2',
  );
  assert.equal(
    resolveCardColumn(roundTripped.boards[1], { id: 'card-other', frontmatter: { status: 'idea' } }, false),
    null,
  );
  assert.equal(
    resolveCardColumn(roundTripped.boards[0], { id: 'card-other', frontmatter: { status: 'doing' } }, true),
    'col-working',
  );

  // Frontmatter separation preserves YAML while editing pure Markdown
  const raw = '---\nid: idea-1\ntitle: Test\n---\n\n# Notes\nHello world';
  const { frontmatterBlock, body } = splitFrontmatter(raw);
  assert.match(frontmatterBlock, /^---\nid: idea-1/);
  assert.equal(body, '\n# Notes\nHello world');
  assert.equal(
    replaceNoteBody(raw, 'Updated thought'),
    '---\nid: idea-1\ntitle: Test\n---\nUpdated thought',
  );

  // Notes tree hoists current project first and hides internal board config file
  const path = boardsNotePath('bird-rl');
  assert.equal(isInternalBoardNote(path), true);
  const tree = buildNoteTree(
    [
      { path: 'projects', kind: 'directory' },
      { path: 'projects/alpha', kind: 'directory' },
      { path: 'projects/alpha/notes.md', kind: 'file' },
      { path: 'projects/bird-rl', kind: 'directory' },
      { path: 'projects/bird-rl/cards/idea-1.md', kind: 'file' },
      { path, kind: 'file' },
    ],
    'bird-rl',
  );
  assert.equal(tree[0].path, 'projects/bird-rl');
  assert.equal(tree[0].isCurrentProject, true);
  assert.equal(tree[0].children.some(c => c.name === '.visml-boards.md'), false);
  assert.equal(tree[1].path, 'projects');
});

test('W&B Run Explorer filtering, regex search, pinning, middle-truncate, and section ordering', () => {
  assert.equal(middleTruncate('bird-revisql-baseline-20260913', 20), 'bird-revis...0260913');
  assert.equal(middleTruncate('short-run', 20), 'short-run');

  const runs = [
    { id: 'r1', name: 'grpo-v5-kl-0.02-s42', status: 'finished', tags: ['kl'], last_step: 240, last_timestamp: '2026-12-01T10:00:00Z', config: { lr: 1e-5, kl: 0.02 }, summary: { 'eval/avg@1': 0.76 } },
    { id: 'r2', name: 'grpo-v4-baseline', status: 'failed', tags: ['base'], last_step: 100, last_timestamp: '2026-12-02T10:00:00Z', config: { lr: 2e-5, kl: 0.04 }, summary: { 'eval/avg@1': 0.71 } },
    { id: 'r3', name: 'grpo-v5-kl-0.02-s101', status: 'running', tags: ['kl'], last_step: 180, last_timestamp: '2026-12-03T10:00:00Z', config: { lr: 1e-5, kl: 0.02 }, summary: { 'eval/avg@1': 0.78 } },
  ];

  const regexFiltered = filterAndSortRuns(runs, {
    search: 's(42|101)$',
    regex: true,
    filters: [{ id: 'f1', field: 'summary.eval/avg@1', op: 'gte', value: '0.75' }],
    sortBy: 'last_step',
    sortDir: 'desc',
    groupBy: '',
    pinnedIds: new Set(['r3']),
  });
  assert.deepEqual(regexFiltered.map(r => r.id), ['r3', 'r1']);

  const grouped = groupExplorerRuns(runs, 'config.kl');
  assert.deepEqual(grouped.map(([k, list]) => [k, list.length]), [['0.02', 2], ['0.04', 1]]);

  const orderedSections = orderMetricSections(['train', 'eval', 'custom', 'perf'], ['perf'], ['custom', 'eval', 'train']);
  assert.deepEqual(orderedSections, ['perf', 'custom', 'eval', 'train']);
  assert.deepEqual(reorderItems(['a', 'b', 'c'], 'c', 'a'), ['c', 'a', 'b']);

  const overrides = new Map([
    ['train/loss', { id: 'p1', metric_keys: ['train/loss'], section: 'Key' }],
    ['eval/avg@1', { id: 'p2', metric_keys: ['eval/avg@1'], section: 'Key' }],
  ]);
  const savedPanels = notebookPanelsForSave(
    { id: 'runs', revision: 1, updated_at: null, generated: false, payload: { panels: [] }, new_metrics: [], missing_metrics: [] },
    [
      { key: 'eval/avg@1', section: 'eval', runs: [], count: 1, numeric: true },
      { key: 'train/loss', section: 'train', runs: [], count: 1, numeric: true },
    ],
    overrides,
    [],
    () => 'gen',
  );
  assert.deepEqual(savedPanels.map(p => [p.metric_keys[0], p.section]), [['train/loss', 'Key'], ['eval/avg@1', 'Key']]);
});
