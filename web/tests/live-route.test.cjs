const test = require('node:test');
const assert = require('node:assert/strict');
const { parseLiveRoute, liveHref, viewHref, viewTabKey, isWorkspaceFocusView } = require('../.test-build/lib/liveRoute.js');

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

test('view tabs round-trip every target kind with its title', () => {
  const targets = [
    { kind: 'panel', panel: 'logged', id: 'eval/pass@4' },
    { kind: 'panel', panel: 'viz', id: 'a1b2' },
    { kind: 'table', key: 'eval/summary table' },
    { kind: 'trace', episodeId: 'ep/1?x' },
    { kind: 'sample', row: { runId: 'run a', key: 'samples', step: 40, rowIndex: 0 } },
    { kind: 'sample', row: { runId: 'run a', key: 'samples', step: 7, rowIndex: 0, rowId: 'run a:12:samples:0', recordId: 12 } },
    { kind: 'compare-runs', left: 'run/1', right: 'run#2' },
    { kind: 'compare-samples', rows: [{ runId: 'r1', key: 'k', step: 1, rowIndex: 2 }, { runId: 'r2', key: 'k', step: 1, rowIndex: 3 }] },
    {
      kind: 'compare-samples',
      rows: [
        { runId: 'r1', key: 'samples', step: 7, rowIndex: 0, rowId: 'r1:10:samples:0', recordId: 10 },
        { runId: 'r1', key: 'samples', step: 7, rowIndex: 0, rowId: 'r1:11:samples:0', recordId: 11 },
      ],
    },
    { kind: 'compare-traces', episodeIds: ['e1', 'e,2'] },
  ];
  for (const view of targets) {
    assert.deepEqual(parseLiveRoute(viewHref('bird/rl', view, 'pass@4 · 中文')), {
      project: 'bird/rl',
      page: 'view',
      view,
      viewTitle: 'pass@4 · 中文',
    });
    assert.deepEqual(parseLiveRoute(viewHref('p', view)), { project: 'p', page: 'view', view });
    assert.equal(viewTabKey('p', view), viewHref('p', view));
  }
  // Duplicate-step rows with distinct rowIds produce distinct URLs and tab keys
  const origHref = viewHref('p', {
    kind: 'sample',
    row: { runId: 'r1', key: 'samples', step: 7, rowIndex: 0, rowId: 'r1:10:samples:0', recordId: 10 },
  });
  const retryHref = viewHref('p', {
    kind: 'sample',
    row: { runId: 'r1', key: 'samples', step: 7, rowIndex: 0, rowId: 'r1:11:samples:0', recordId: 11 },
  });
  assert.notEqual(origHref, retryHref);
  assert.equal(isWorkspaceFocusView({ kind: 'table', key: 'k' }), true);
  assert.equal(isWorkspaceFocusView({ kind: 'trace', episodeId: 'e' }), false);
});

test('malformed view tabs fall back to overview', () => {
  for (const hash of [
    '#/p/p/view/panel?p=other&id=x',
    '#/p/p/view/panel?p=logged',
    '#/p/p/view/unknown?id=x',
    '#/p/p/view/sample?run=r&key=k&step=1.5&row=0',
    '#/p/p/view/compare-samples?rows=not-json',
    '#/p/p/view/compare-samples?rows=%5B%5D',
    '#/p/p/view/compare-traces?eps=%5B1%5D',
    '#/p/p/view/trace',
  ]) {
    assert.deepEqual(parseLiveRoute(hash), { project: '', page: 'overview' });
  }
});

test('metric links replace both range fields and the clicked step, including zero', () => {
  const { metricJumpSelection } = require('../.test-build/lib/liveRoute.js');
  const target = { runId: 'r', projectId: 'p', metricKey: 'loss', seq: 1 };
  assert.deepEqual(metricJumpSelection({ ...target, range: [10, 20] }), {
    applied: [10, 20], draft: ['10', '20'], clicked: null,
  });
  assert.deepEqual(metricJumpSelection(target), { applied: null, draft: ['', ''], clicked: null });
  assert.deepEqual(metricJumpSelection({ ...target, step: 0 }), {
    applied: [0, 0], draft: ['0', '0'], clicked: { step: 0, runId: 'r' },
  });
});

test('evidence uses resolved observations per run, never an interval between unrelated maxima', () => {
  const { metricEvidence } = require('../.test-build/lib/liveRoute.js');
  const result = { project:'p', kind:'group_metric', id:'group', metric_key:'loss', selector:'max',
    data:{ x_axis:'step', series:[12,83].map((step,i) => ({
      metric_key:'loss',run_id:'r'+i, points:[{x:step,step,y:i+1,record_id:step+1}],
      original_count:100, statistics:{mean:0}, resolved_selector:step,
    })) }};
  const evidence=metricEvidence(result,3);
  assert.equal(evidence.range,null);
  assert.equal(evidence.step,null);
  assert.deepEqual(evidence.series.map(s=>s.points[0].record_id),[13,84]);
  assert.deepEqual(evidence.series.map(s=>s.statistics.mean),[1,2]);
  assert.deepEqual(evidence.series.map(s=>s.original_count),[1,1]);
  assert.equal(result.data.series[0].original_count,100);
});

test('evidence selector semantics are independent of layout and prior selection', () => {
  const { metricEvidence } = require('../.test-build/lib/liveRoute.js');
  for(const kind of ['run_metric','group_metric','metric']) {
    for(const [selector,range,step] of [[null,null,null],['0',[0,0],0],['15',[15,15],15],
      ['15..15',[15,15],15],['10..20',[10,20],null],['max',[7,7],7],['min',[7,7],7],['final',[7,7],7]]) {
      const jump=metricEvidence({project:'other',kind,id:'a',metric_key:'x',selector,
        data:{x_axis:'step',series:[{run_id:'r',metric_key:'x',points:[{step:step??5,y:3}]}]}},9);
      assert.deepEqual(jump.range,range);
      assert.equal(jump.step,step);
      assert.equal(jump.runId,kind==='run_metric'?'a':undefined);
      assert.equal(jump.groupId,kind==='group_metric'?'a':undefined);
    }
  }
});

test('range is part of each panel query identity, including explicit unbounded queries',()=>{
  const {normalizePriorityPanels,pickNextMetricTasks}=require('../.test-build/lib/metricScheduler.js');
  const scopesRequested=normalizePriorityPanels([[0,0],null,[4,6]].map(range=>({
    axis:'step',smooth:0,keys:['reward'],range,
  })),['r']);
  assert.equal(new Set(scopesRequested.map(s=>s.scope)).size,3);
  const tasks=pickNextMetricTasks({scopesRequested,loadedRunRevs:new Map(),inFlightRunKeys:new Set(),
    primaryAxis:'timestamp',range:[1,3],desiredMaxPoints:200,maxTasks:5,allowPriority1:true});
  assert.deepEqual(tasks.map(t=>t.body.range),[[0,0],null,[4,6]]);
  assert.equal(new Set(tasks.map(t=>t.taskKey)).size,3);
});

test('draft recovery rejects numeric/blank/missing projects and matches cards strictly by path and id', () => {
  const { resolveDraftRecoveryTarget, matchIdeaCard } = require('../.test-build/lib/liveRoute.js');
  const { cardStorageKeys } = require('../.test-build/lib/draftDisk.js');
  const known = new Set(['linked', 'owner', '2026']);

  // Numeric YAML frontmatter (2026) must never be coerced to string "2026".
  const numRes = resolveDraftRecoveryTarget({
    frontmatterProject: 2026,
    ownerProject: null,
    openedProject: 'linked',
    currentProjectId: 'linked',
    knownProjectIds: known,
    cardId: 'c-num',
    cardPath: 'projects/owner/cards/c-num.md',
  });
  assert.equal(numRes.projectId, 'linked');

  // Valid string numeric project "2026" IS accepted when it exists in knownProjectIds.
  const strNumRes = resolveDraftRecoveryTarget({
    frontmatterProject: '2026',
    ownerProject: '2026',
    openedProject: 'linked',
    currentProjectId: 'linked',
    knownProjectIds: known,
    cardId: 'c-str',
    cardPath: 'projects/2026/cards/c-str.md',
  });
  assert.equal(strNumRes.projectId, '2026');

  // Blank / whitespace / nonexistent projects fall back safely or return project_not_found.
  assert.equal(
    resolveDraftRecoveryTarget({
      frontmatterProject: '   ',
      ownerProject: null,
      openedProject: 'deleted-proj',
      currentProjectId: 'linked',
      knownProjectIds: known,
      cardId: 'c-x',
      cardPath: 'notes/c-x.md',
    }).reason,
    'project_not_found',
  );

  // While project directory is still loading, report projects_loading instead of 404 navigation.
  assert.equal(
    resolveDraftRecoveryTarget({
      frontmatterProject: 'owner',
      ownerProject: 'owner',
      openedProject: 'linked',
      currentProjectId: 'linked',
      knownProjectIds: null,
      cardId: 'c-load',
      cardPath: 'projects/owner/cards/c-load.md',
    }).reason,
    'projects_loading',
  );

  // Current project wins if it already visibly holds the exact card.
  const inPlace = resolveDraftRecoveryTarget({
    frontmatterProject: 'owner',
    ownerProject: 'owner',
    openedProject: 'linked',
    currentProjectId: 'linked',
    currentProjectCards: [{ id: 'c-shared', path: 'projects/owner/cards/c-shared.md' }],
    knownProjectIds: known,
    cardId: 'c-shared',
    cardPath: 'projects/owner/cards/c-shared.md',
  });
  assert.equal(inPlace.projectId, 'linked');

  // matchIdeaCard never confuses same-ID cards at different paths.
  const cards = [
    { id: 'dup', path: 'projects/a/cards/dup.md' },
    { id: 'dup', path: 'projects/b/cards/dup.md' },
  ];
  assert.equal(matchIdeaCard(cards, { cardId: 'dup', cardPath: 'projects/b/cards/dup.md' }).path, 'projects/b/cards/dup.md');
  assert.equal(matchIdeaCard(cards, { cardId: 'wrong-id', cardPath: 'projects/b/cards/dup.md' }), null);

  // Invalid owner isolates storage key strictly by path.
  const k = cardStorageKeys({ draft_scope: 's', source_project: 2026, id: 'c1', path: 'notes/x.md' });
  assert.equal(k.primary, JSON.stringify(['s', 'path', 'notes/x.md']));
});
