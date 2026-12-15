const test = require('node:test');
const assert = require('node:assert/strict');
const { translate, fontScalePx, SUPPORTED_LOCALES } = require('../.test-build/lib/i18nDict.js');
const { formatRelativeTime } = require('../.test-build/lib/colors.js');
const { parseLiveRoute, liveHref } = require('../.test-build/lib/liveRoute.js');
const {
  boardsNotePath,
  buildGlobalNoteGroups,
  buildNoteTree,
  buildRenamedNotePath,
  defaultProjectBoards,
  extractNoteProject,
  isInternalBoardNote,
  parseBoardsNote,
  prepareCopiedNoteContent,
  replaceNoteBody,
  resolveCardColumn,
  serializeBoardsNote,
  splitFrontmatter,
  suggestCopyTargetPath,
} = require('../.test-build/lib/boards.js');
const {
  extractMarkdownHeadings,
  extractPreviewFrontmatter,
} = require('../.test-build/lib/markdownOutline.js');
const { chunkRunIds } = require('../.test-build/lib/panelBank.js');
const {
  filterAndSortRuns,
  groupExplorerRuns,
  middleTruncate,
  orderMetricSections,
  parseGroupByFields,
  reorderItems,
  resolveExplorerPipeline,
  serializeGroupByFields,
} = require('../.test-build/lib/runExplorer.js');
const { notebookPanelsForSave } = require('../.test-build/lib/notebookLayout.js');
const {
  FRONT_PAGE_MAX_PROJECTS,
  selectRecentProjects,
  sortProjectsByLatest,
} = require('../.test-build/lib/projects.js');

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
});

test('routes support home and all projects', () => {
  assert.deepEqual(parseLiveRoute('#/'), { project: '', page: 'overview' });
  assert.deepEqual(parseLiveRoute('#/projects'), { project: '', page: 'projects' });
  assert.equal(liveHref('', 'projects'), '#/projects');
  assert.equal(liveHref('', 'overview'), '#/');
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

  // Active group scoping hides non-member runs and resolves group IDs to display names
  const runsWithGroups = [
    { ...runs[0], groups: ['grp-uuid-1'] },
    { ...runs[1], groups: ['grp-uuid-2'] },
    { ...runs[2], groups: ['grp-uuid-1'] },
  ];
  const groupNameMap = new Map([
    ['grp-uuid-1', 'simclr_finetune'],
    ['grp-uuid-2', 'byol_finetune'],
  ]);
  const scoped = filterAndSortRuns(runsWithGroups, {
    search: '',
    regex: false,
    filters: [],
    sortBy: 'name',
    sortDir: 'asc',
    groupBy: '',
    pinnedIds: new Set(),
    activeGroupRunIds: new Set(['r1', 'r3']),
    groupNameMap,
  });
  assert.deepEqual(scoped.map(r => r.id), ['r3', 'r1']);

  const groupedByName = groupExplorerRuns(runsWithGroups, 'groups', groupNameMap);
  assert.deepEqual(
    groupedByName.map(([label, list]) => [label, list.length]),
    [['byol_finetune', 1], ['simclr_finetune', 2]],
  );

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

test('global notes grouping, cross-project copy path suggestion, frontmatter rewriting, and markdown outline', () => {
  assert.equal(extractNoteProject('projects/alpha/notes/a.md', {}), 'alpha');
  assert.equal(extractNoteProject('shared/guide.md', { project: 'beta' }), 'beta');
  assert.equal(extractNoteProject('shared/guide.md', {}), null);

  const groups = buildGlobalNoteGroups(
    [
      { path: 'projects/alpha/notes/prompt.md', frontmatter: { project: 'alpha' } },
      { path: 'projects/bird-rl/notes/code-map.md', frontmatter: { project: 'bird-rl' } },
      { path: 'projects/bird-rl/.visml-boards.md', frontmatter: {} },
      { path: 'global-checklist.md', frontmatter: {} },
    ],
    'bird-rl',
    [{ id: 'alpha', name: 'Alpha Study' }, { id: 'bird-rl', name: 'BIRD RL' }],
  );
  assert.deepEqual(groups.map(g => g.projectId), ['bird-rl', 'alpha', null]);
  assert.equal(groups[0].isCurrentProject, true);
  assert.equal(groups[0].noteCount, 1);
  assert.equal(groups[1].label, 'Alpha Study');

  const existing = new Set([
    'projects/bird-rl/notes/prompt.md',
    'projects/bird-rl/notes/prompt-copy.md',
  ]);
  assert.equal(
    suggestCopyTargetPath('projects/alpha/notes/prompt.md', 'bird-rl', existing),
    'projects/bird-rl/notes/prompt-copy-2.md',
  );
  assert.equal(
    suggestCopyTargetPath('projects/alpha/cards/idea-123.md', 'bird-rl', existing),
    'projects/bird-rl/notes/idea-123.md',
  );

  // Copying a card strips card id so target project never hits duplicate card IDs
  const copiedCard = prepareCopiedNoteContent(
    '---\nid: idea-123\nproject: alpha\ntitle: KL Trick\n---\n\n# Body\nKeep this.',
    'projects/alpha/cards/idea-123.md',
    'bird-rl',
  );
  assert.doesNotMatch(copiedCard, /^id:/m);
  assert.match(copiedCard, /^project: bird-rl$/m);
  assert.match(copiedCard, /^copied_from: projects\/alpha\/cards\/idea-123\.md$/m);
  assert.match(copiedCard, /# Body\nKeep this\./);

  // Markdown outline ignores fenced code blocks and deduplicates repeated headings
  const md = '---\nproject: bird-rl\ncopied_from: projects/alpha/notes/a.md\n---\n# Intro\n```md\n# Not A Heading\n```\n## Findings\n## Findings\n';
  const headings = extractMarkdownHeadings(md);
  assert.deepEqual(headings.map(h => [h.level, h.text, h.id]), [
    [1, 'Intro', 'md-h-intro'],
    [2, 'Findings', 'md-h-findings'],
    [2, 'Findings', 'md-h-findings-2'],
  ]);
  const meta = extractPreviewFrontmatter(md);
  assert.deepEqual(meta, [
    { key: 'copied_from', value: 'projects/alpha/notes/a.md' },
  ]);

  assert.equal(
    buildRenamedNotePath('projects/bird-rl/notes/code-map.md', 'architecture'),
    'projects/bird-rl/notes/architecture.md',
  );
  assert.equal(
    buildRenamedNotePath('projects/bird-rl/notes/code-map.md', 'arch.md'),
    'projects/bird-rl/notes/arch.md',
  );
  assert.equal(buildRenamedNotePath('projects/bird-rl/notes/code-map.md', '../escape'), null);
  assert.equal(buildRenamedNotePath('projects/bird-rl/notes/code-map.md', '   '), null);

  // Large projects (>200 runs like cm-ssl) are chunked to stay within backend run_ids limit
  const runIds248 = Array.from({ length: 248 }, (_, i) => `run-${i}`);
  const chunks = chunkRunIds(runIds248);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].length, 200);
  assert.equal(chunks[1].length, 48);
  assert.deepEqual(chunkRunIds([]), []);

  // Internal W&B underscore sections (_runtime, _step, _timestamp) sort after real metric sections
  assert.deepEqual(
    orderMetricSections(['_step', '_runtime', 'vital', 'eval', 'run_1'], [], []),
    ['eval', 'run_1', 'vital', '_runtime', '_step'],
  );
});

test('multi-field grouping, multi-level sort, missing-value sinking, and empty/hidden run filters', () => {
  assert.deepEqual(parseGroupByFields(''), []);
  assert.deepEqual(parseGroupByFields('groups'), ['groups']);
  assert.equal(serializeGroupByFields(['groups']), 'groups');
  const multi = serializeGroupByFields(['groups', 'config.lr', 'groups']);
  assert.deepEqual(parseGroupByFields(multi), ['groups', 'config.lr']);

  const runs = [
    { id: 'r1', name: 'a', status: 'finished', row_count: 100, last_step: 50, last_timestamp: '2026-12-01T10:00:00Z', groups: ['g1'], config: { lr: 1e-4 }, summary: { score: 0.7 } },
    { id: 'r2', name: 'b', status: 'finished', row_count: 0, last_step: null, last_timestamp: null, groups: ['g2'], config: { lr: 1e-4 }, summary: {} },
    { id: 'r3', name: 'c', status: 'finished', row_count: 200, last_step: 80, last_timestamp: '2026-12-03T10:00:00Z', groups: ['g2'], config: { lr: 1e-4 }, summary: { score: 0.9 } },
    { id: 'r4', name: 'd', status: 'finished', row_count: 50, last_step: 80, last_timestamp: '2026-12-02T10:00:00Z', groups: ['g1'], config: { lr: 2e-4 }, summary: { score: 0.9 } },
  ];
  const gmap = new Map([['g1', 'alpha'], ['g2', 'beta']]);

  // Multi-level sort: score desc (missing sinks to bottom), tie-break by row_count desc
  const sorted = filterAndSortRuns(runs, {
    search: '',
    regex: false,
    filters: [],
    sortBy: 'summary.score',
    sortDir: 'desc',
    sortRules: [
      { field: 'summary.score', dir: 'desc' },
      { field: 'row_count', dir: 'desc' },
    ],
    groupBy: '',
    pinnedIds: new Set(),
    groupNameMap: gmap,
  });
  assert.deepEqual(sorted.map(r => r.id), ['r3', 'r4', 'r1', 'r2']);

  // Hide empty runs (row_count === 0) and manually hidden runs
  const nonEmpty = filterAndSortRuns(runs, {
    search: '',
    regex: false,
    filters: [],
    sortBy: 'name',
    sortDir: 'asc',
    groupBy: '',
    pinnedIds: new Set(),
    hideEmptyRuns: true,
    hideManuallyHidden: true,
    selectedRunIds: new Set(['r1', 'r2', 'r3']),
  });
  assert.deepEqual(nonEmpty.map(r => r.id), ['r1', 'r3']);

  // Multi-field grouping + sorting groups by last_timestamp desc (beta has latest timestamp 12-03)
  const grouped = groupExplorerRuns(runs, multi, gmap, [{ field: 'last_timestamp', dir: 'desc' }]);
  assert.deepEqual(
    grouped.map(([k, list]) => [k, list.length]),
    [['beta · 0.0001', 2], ['alpha · 0.0002', 1], ['alpha · 0.0001', 1]],
  );

  // Unified pipeline: dynamic group search (matches config.lr=0.0002), group.size filter, group.size sort, pinned group bubbling
  const dynSearch = resolveExplorerPipeline(runs, {
    search: '0.0002',
    regex: false,
    filters: [],
    sortBy: 'name',
    sortDir: 'asc',
    groupBy: 'config.lr',
    pinnedIds: new Set(),
    groupNameMap: gmap,
  });
  assert.deepEqual(dynSearch.orderedMatchedIds, ['r4']);

  const grpFilteredAndSorted = resolveExplorerPipeline(runs, {
    search: '',
    regex: false,
    filters: [{ id: 'g1', field: 'group.size', op: 'gte', value: '2' }],
    sortBy: 'group.size',
    sortDir: 'desc',
    sortRules: [{ field: 'group.size', dir: 'desc' }],
    groupBy: 'groups',
    pinnedIds: new Set(['r1']), // alpha has pinned run r1 -> bubbles above beta
    groupNameMap: gmap,
  });
  assert.deepEqual(
    grpFilteredAndSorted.groupedRuns.map(([k, list]) => [k, list.length]),
    [['alpha', 2], ['beta', 2]],
  );

  // Working set scoping composes cleanly with subsequent search, group, and sort
  const wsScoped = resolveExplorerPipeline(runs, {
    search: '',
    regex: false,
    filters: [{ id: 'g2', field: 'group.non_empty', op: 'gte', value: '1' }],
    sortBy: 'row_count',
    sortDir: 'desc',
    groupBy: 'groups',
    pinnedIds: new Set(),
    activeGroupRunIds: new Set(['r1', 'r2', 'r3']),
    groupNameMap: gmap,
  });
  assert.deepEqual(wsScoped.orderedMatchedIds, ['r3', 'r2', 'r1']);
});

test('front page shows at most the 5 most recently opened projects', () => {
  assert.equal(FRONT_PAGE_MAX_PROJECTS, 5);
  const projects = [
    { id: 'p-oldest', last_opened_at: 100 },
    { id: 'p-never-b', last_opened_at: null },
    { id: 'p-never-a', last_opened_at: null },
    { id: 'p-3', last_opened_at: 300 },
    { id: 'p-5', last_opened_at: 500 },
    { id: 'p-2', last_opened_at: 200 },
    { id: 'p-6', last_opened_at: 600 },
    { id: 'p-4', last_opened_at: 400 },
  ];

  assert.deepEqual(
    sortProjectsByLatest(projects).map(p => p.id),
    ['p-6', 'p-5', 'p-4', 'p-3', 'p-2', 'p-oldest', 'p-never-a', 'p-never-b'],
  );
  assert.deepEqual(
    selectRecentProjects(projects).map(p => p.id),
    ['p-6', 'p-5', 'p-4', 'p-3', 'p-2'],
  );
  assert.deepEqual(
    selectRecentProjects(projects.slice(0, 2)).map(p => p.id),
    ['p-oldest', 'p-never-b'],
  );
});
