const test = require('node:test');
const assert = require('node:assert/strict');
const { parseLiveRoute, liveHref, resolveWorkspaceTab } = require('../.test-build/lib/liveRoute.js');
const {
  classifyArtifactType,
  splitArtifactsByCategory,
  buildArtifactLineage,
  getArtifactRelatedRuns,
  computeLineageHighlight,
  lineageNodeKey,
  formatArtifactBytes,
} = require('../.test-build/lib/artifacts.js');
const {
  codeMapNotePath,
  buildCodeMapTemplate,
} = require('../.test-build/lib/codeMap.js');
const {
  structureRolloutConversation,
  computeTokenStreamStats,
  tokenStreamBgColor,
} = require('../.test-build/lib/rollouts.js');

test('workspace routes round-trip metrics, rollouts and artifact subtabs cleanly', () => {
  assert.deepEqual(
    parseLiveRoute(liveHref('bird/rl', 'workspace', { workspaceTab: 'metrics' })),
    { project: 'bird/rl', page: 'workspace', workspaceTab: 'metrics' },
  );
  assert.deepEqual(
    parseLiveRoute(liveHref('bird/rl', 'workspace', { workspaceTab: 'rollouts' })),
    { project: 'bird/rl', page: 'workspace', workspaceTab: 'rollouts' },
  );
  for (const sub of ['model', 'dataset', 'lineage']) {
    assert.deepEqual(
      parseLiveRoute(liveHref('bird/rl', 'workspace', { workspaceTab: 'artifacts', artifactTab: sub })),
      { project: 'bird/rl', page: 'workspace', workspaceTab: 'artifacts', artifactTab: sub },
    );
  }
  assert.deepEqual(parseLiveRoute('#/p/bird/workspace/artifacts/code'), {
    project: '',
    page: 'overview',
  });
  assert.deepEqual(parseLiveRoute('#/p/bird/workspace'), {
    project: 'bird',
    page: 'workspace',
    workspaceTab: 'metrics',
  });
  assert.deepEqual(parseLiveRoute('#/p/bird/workspace/artifacts'), {
    project: 'bird',
    page: 'workspace',
    workspaceTab: 'artifacts',
    artifactTab: 'model',
  });
  // Invalid nested subtab on non-artifact tab must reject safely
  assert.deepEqual(parseLiveRoute('#/p/bird/workspace/metrics/model'), {
    project: '',
    page: 'overview',
  });
  assert.equal(resolveWorkspaceTab(parseLiveRoute('#/p/bird/runs')), 'metrics');
  assert.equal(resolveWorkspaceTab(parseLiveRoute('#/p/bird/episodes')), 'rollouts');
});

test('artifact classifier and lineage builder map models, datasets and run edges', () => {
  assert.equal(classifyArtifactType('model', 'qwen3-4b-ckpt'), 'model');
  assert.equal(classifyArtifactType('checkpoint', 'step-400'), 'model');
  assert.equal(classifyArtifactType('dataset', 'bird-dev'), 'dataset');
  assert.equal(classifyArtifactType('custom', 'sft-lora-adapter'), 'model');
  assert.equal(classifyArtifactType('misc', 'readme'), 'other');

  const split = splitArtifactsByCategory([
    { name: 'qwen-ckpt', type: 'model', description: null, num_versions: 2, latest_version: 2, size_bytes: 1e9, aliases: ['best'], created_at: null },
    { name: 'bird-val', type: 'dataset', description: null, num_versions: 1, latest_version: 1, size_bytes: 2e6, aliases: ['latest'], created_at: null },
    { name: 'notes-bundle', type: 'archive', description: null, num_versions: 1, latest_version: 1, size_bytes: 512, aliases: [], created_at: null },
  ]);
  assert.equal(split.models.length, 1);
  assert.equal(split.datasets.length, 1);
  assert.equal(split.others.length, 1);

  const runs = [
    { id: 'r1', name: 'pilot-1', status: 'finished', provenance: { git_commit: 'abcdef1234567890', git_dirty: true, command: 'python train.py' } },
    { id: 'r2', name: 'pilot-2', status: 'running', provenance: { git_commit: 'abcdef1234567890', git_dirty: false, command: 'python train.py' } },
    { id: 'r3', name: 'imported', status: 'finished', provenance: {} },
  ];
  const lineage = buildArtifactLineage(runs, {
    r1: {
      input: [{ name: 'bird-val', type: 'dataset', version: 1, aliases: ['v1'], size_bytes: 2048 }],
      output: [{ name: 'qwen-ckpt', type: 'model', version: 2, aliases: ['best'], size_bytes: 4096 }],
    },
    r2: {
      input: [
        { name: 'bird-val', type: 'dataset', version: 1, aliases: ['v1'], size_bytes: 2048 },
        { name: 'qwen-ckpt', type: 'model', version: 2, aliases: ['best'], size_bytes: 4096 },
      ],
      output: [{ name: 'qwen-rl', type: 'model', version: 1, aliases: ['latest'], size_bytes: 4096 }],
    },
  });
  assert.equal(lineage.inputs.length, 2);
  assert.equal(lineage.runs.length, 2);
  assert.equal(lineage.outputs.length, 2);
  assert.equal(lineage.edges.length, 5);

  const ckptRuns = getArtifactRelatedRuns('qwen-ckpt', lineage);
  assert.equal(ckptRuns.producers.length, 1);
  assert.equal(ckptRuns.producers[0].runId, 'r1');
  assert.deepEqual(ckptRuns.producers[0].versions, [2]);
  assert.equal(ckptRuns.consumers.length, 1);
  assert.equal(ckptRuns.consumers[0].runId, 'r2');

  const inputHl = computeLineageHighlight(lineage, {
    kind: 'input',
    key: lineageNodeKey('model', 'qwen-ckpt'),
  });
  assert.deepEqual([...inputHl.runIds], ['r2']);
  assert.deepEqual([...inputHl.outputKeys], [lineageNodeKey('model', 'qwen-rl')]);

  const outputHl = computeLineageHighlight(lineage, {
    kind: 'output',
    key: lineageNodeKey('model', 'qwen-ckpt'),
  });
  assert.deepEqual([...outputHl.runIds], ['r1']);
  assert.deepEqual([...outputHl.inputKeys], [lineageNodeKey('dataset', 'bird-val')]);

  const runHl = computeLineageHighlight(lineage, { kind: 'run', runId: 'r1' });
  assert.equal(runHl.edgeIndices.size, 2);
  assert.equal(computeLineageHighlight(lineage, null), null);

  assert.equal(formatArtifactBytes(1500), '1.5 KB');
  assert.equal(formatArtifactBytes(null), '—');
});

test('code map note path and templates include agent region and repo context', () => {
  assert.equal(codeMapNotePath('bird-rl'), 'projects/bird-rl/notes/code-map.md');
  const zhDoc = buildCodeMapTemplate({ id: 'bird-rl', name: 'BIRD RL', repo: '~/code/bird-rl' }, 'zh-CN');
  assert.match(zhDoc, /<!-- visml:agent:start -->/);
  assert.match(zhDoc, /<!-- visml:agent:end -->/);
  assert.match(zhDoc, /~\/code\/bird-rl/);
  assert.match(zhDoc, /Rollout/);
  assert.match(zhDoc, /Reward/);

  const enDoc = buildCodeMapTemplate({ id: 'bird-rl', name: null, repo: null }, 'en');
  assert.match(enDoc, /Code Map · bird-rl/);
  assert.match(enDoc, /<!-- visml:agent:start -->/);
  assert.match(enDoc, /Metrics Logging/);
});

test('rollout conversation structuring separates system prompt and pairs tool calls with responses', () => {
  const structured = structureRolloutConversation({
    id: 'ep-1',
    run_id: 'r1',
    step: 100,
    split: 'val',
    sample_id: 'q-42',
    sampling_group: 'g0',
    sample_index: 0,
    reward: 0.75,
    reward_components: { sql_exec: 1, format: 0.5 },
    status: 'normal',
    num_turns: 2,
    num_tokens: 120,
    created_at: 1,
    messages: [
      { turn: 0, role: 'system', content: 'You are a SQL expert.' },
      { turn: 0, role: 'user', content: 'Find top 5 customers.' },
      { turn: 1, role: 'assistant', content: 'Let me run a query.' },
    ],
    tool_events: [
      { turn: 1, type: 'tool_call', call_id: 'c1', name: 'execute_sql', content: 'SELECT 1' },
      { turn: 1, type: 'tool_result', call_id: 'c1', name: 'execute_sql', content: 'rows: [[1]]' },
    ],
    tokens: ['SELECT', ' 1'],
    streams: { advantage: [-0.5, 0.8] },
  });

  assert.equal(structured.systemPrompts.length, 1);
  assert.equal(structured.systemPrompts[0].content, 'You are a SQL expert.');
  assert.deepEqual(
    structured.blocks.map(b => b.roleLabel),
    ['user', 'assistant', 'Tools', 'Tool response'],
  );
  assert.equal(structured.blocks[0].heading, 'Tasks');
  assert.equal(structured.blocks[2].heading, 'execute_sql');

  const stats = computeTokenStreamStats([-0.5, 0.8]);
  assert.deepEqual(stats, { min: -0.5, max: 0.8, mean: 0.15000000000000002 });
  assert.match(tokenStreamBgColor(0.8, -0.5, 0.8), /^rgba\(22, 163, 74,/);
  assert.match(tokenStreamBgColor(-0.5, -0.5, 0.8), /^rgba\(220, 38, 38,/);
  assert.match(tokenStreamBgColor(0.5, 0, 1), /^rgba\(37, 99, 235,/);
});
