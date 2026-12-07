const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Api } = require('../.test-build/lib/api.js');
const { projectAcpTurns } = require('../.test-build/lib/acpTurns.js');

test('extended backend API methods align with visml/app.py routes, methods and encoding', async t => {
  const signal = new AbortController().signal;
  const api = new Api('tok-123');
  const p = 'p /?';
  const enc = 'p%20%2F%3F';

  const cases = [
    [() => api.diagnostics(true, signal), 'GET', '/diagnostics?check_storage=1', undefined],
    [() => api.projectInfo(p, signal), 'GET', `/projects/${enc}`, undefined],
    [() => api.projectState(p, signal), 'GET', `/projects/${enc}/state`, undefined],
    [() => api.queryRuns(p, { sort_by: 'last_step', descending: true, group_by: 'config.lr' }, signal), 'POST', `/projects/${enc}/runs/query`, { sort_by: 'last_step', descending: true, group_by: 'config.lr' }],
    [() => api.compareRuns(p, { left_run_id: 'r1', right_run_id: 'r2', metric_keys: ['loss'], include_code: true }, signal), 'POST', `/projects/${enc}/runs/compare`, { left_run_id: 'r1', right_run_id: 'r2', metric_keys: ['loss'], include_code: true }],
    [() => api.runSystemLogs(p, 'r /?', 10, 50, signal), 'GET', `/projects/${enc}/runs/r%20%2F%3F/logs?after=10&limit=50`, undefined],
    [() => api.runConsole(p, 'r /?', 'stdout', 128, 4096, signal), 'GET', `/projects/${enc}/runs/r%20%2F%3F/console?stream=stdout&offset=128&limit=4096`, undefined],
    [() => api.runResources(p, 'r /?', signal), 'GET', `/projects/${enc}/runs/r%20%2F%3F/resources`, undefined],
    [() => api.saveGroup(p, { name: 'g1', replicate_key: 'seed', goal: 'max' }, signal), 'POST', `/projects/${enc}/groups`, { name: 'g1', replicate_key: 'seed', goal: 'max' }],
    [() => api.addGroupRun(p, 'g /?', 'r /?', signal), 'PUT', `/projects/${enc}/groups/g%20%2F%3F/runs/r%20%2F%3F`, undefined],
    [() => api.removeGroupRun(p, 'g /?', 'r /?', signal), 'DELETE', `/projects/${enc}/groups/g%20%2F%3F/runs/r%20%2F%3F`, undefined],
    [() => api.aggregateGroup(p, 'g /?', { metric_keys: ['loss'], x_axis: 'step' }, signal), 'POST', `/projects/${enc}/groups/g%20%2F%3F/aggregate`, { metric_keys: ['loss'], x_axis: 'step' }],
    [() => api.getLayout(p, 'runs', signal), 'GET', `/projects/${enc}/layouts/runs`, undefined],
    [() => api.saveLayout(p, 'runs', { expected_revision: 0, payload: { panels: [] } }, signal), 'PUT', `/projects/${enc}/layouts/runs`, { expected_revision: 0, payload: { panels: [] } }],
    [() => api.resolve({ address: 'vis://p/run/r1' }, signal), 'POST', '/resolve', { address: 'vis://p/run/r1' }],
    [() => api.searchContext(p, { query: 'loss', kinds: ['metric', 'episode'] }, signal), 'POST', `/projects/${enc}/contexts/search`, { query: 'loss', kinds: ['metric', 'episode'] }],
    [() => api.contextSnapshot(p, 'ctx /?', signal), 'GET', `/projects/${enc}/contexts/ctx%20%2F%3F`, undefined],
    [() => api.comments(p, 'pg /?', 50, 0, signal), 'GET', `/projects/${enc}/pages/pg%20%2F%3F/comments?limit=50&offset=0`, undefined],
    [() => api.createComment(p, 'pg /?', { target: 'vis://p/run/r/metric/loss@10', body: 'spike' }, signal), 'POST', `/projects/${enc}/pages/pg%20%2F%3F/comments`, { target: 'vis://p/run/r/metric/loss@10', body: 'spike' }],
    [() => api.updateComment(p, 'c /?', { expected_revision: 1, body: 'edited' }, signal), 'PATCH', `/projects/${enc}/comments/c%20%2F%3F`, { expected_revision: 1, body: 'edited' }],
    [() => api.deleteComment(p, 'c /?', 2, signal), 'DELETE', `/projects/${enc}/comments/c%20%2F%3F`, { expected_revision: 2 }],
    [() => api.cards(p, 'train/loss', signal), 'GET', `/projects/${enc}/cards?metric_key=train%2Floss`, undefined],
    [() => api.cardSelection(p, 'train/loss', ['r1'], signal), 'POST', `/projects/${enc}/cards/selection`, { metric_key: 'train/loss', run_ids: ['r1'] }],
    [() => api.cardCitation(p, 'card /?', 0, signal), 'GET', `/projects/${enc}/cards/card%20%2F%3F/citations/0`, undefined],
    [() => api.cardApplicability(p, 'card /?', 'r /?', signal), 'GET', `/projects/${enc}/cards/card%20%2F%3F/runs/r%20%2F%3F`, undefined],
    [() => api.resolveCardChain(p, 'card /?', { run_id: 'r1', step: 10 }, signal), 'POST', `/projects/${enc}/cards/card%20%2F%3F/chain`, { run_id: 'r1', step: 10 }],
    [() => api.analysisStatus(p, 'an /?', signal), 'GET', `/projects/${enc}/analyses/an%20%2F%3F`, undefined],
    [() => api.saveAnalysisNote(p, 'an /?', { path: 'notes/a.md', preview: true }, signal), 'POST', `/projects/${enc}/analyses/an%20%2F%3F/note`, { path: 'notes/a.md', preview: true }],
    [() => api.notesTree(p, signal), 'GET', `/projects/${enc}/notes/tree`, undefined],
    [() => api.searchNotes(p, 'reward', 20, signal), 'GET', `/projects/${enc}/notes/search?q=reward&limit=20`, undefined],
    [() => api.verifyNote(p, 'notes/a.md', undefined, signal), 'POST', `/projects/${enc}/notes/verify`, { path: 'notes/a.md' }],
    [() => api.revertNoteChange('chg /?', signal), 'POST', '/note-changes/chg%20%2F%3F/revert', {}],
    [() => api.ideaLineage(p, signal), 'GET', `/projects/${enc}/ideas/lineage`, undefined],
    [() => api.maintenanceSessions(p, signal), 'GET', `/projects/${enc}/maintenance`, undefined],
    [() => api.createMaintenanceSession(p, { title: 'sync', idea_path: null }, signal), 'POST', `/projects/${enc}/maintenance`, { title: 'sync', idea_path: null }],
    [() => api.patchMaintenanceSession(p, 'm /?', { expected_revision: 1, status: 'closed' }, signal), 'PATCH', `/projects/${enc}/maintenance/m%20%2F%3F`, { expected_revision: 1, status: 'closed' }],
    [() => api.compileMaintenanceContext(p, { session_id: 'm1', message: 'update', agent: 'codex' }, signal), 'POST', `/projects/${enc}/maintenance/contexts/compile`, { session_id: 'm1', message: 'update', agent: 'codex' }],
    [() => api.queryEpisodes(p, { run_id: 'r1', sort_by: 'reward', descending: true }, signal), 'POST', `/projects/${enc}/episodes/query`, { run_id: 'r1', sort_by: 'reward', descending: true }],
    [() => api.getEpisode(p, 'ep /?', signal), 'GET', `/projects/${enc}/episodes/ep%20%2F%3F`, undefined],
    [() => api.importJobs(p, signal), 'GET', `/projects/${enc}/imports`, undefined],
    [() => api.cancelImportJob(p, 'imp /?', signal), 'POST', `/projects/${enc}/imports/imp%20%2F%3F/cancel`, {}],
    [() => api.artifacts(p, signal), 'GET', `/projects/${enc}/artifacts`, undefined],
    [() => api.runArtifacts(p, 'r /?', signal), 'GET', `/projects/${enc}/runs/r%20%2F%3F/artifacts`, undefined],
    [() => api.tableCatalog(p, signal), 'GET', `/projects/${enc}/tables/catalog`, undefined],
    [() => api.queryTables(p, { run_ids: ['r1'], keys: ['eval/samples'], limit: 50 }, signal), 'POST', `/projects/${enc}/tables/query`, { run_ids: ['r1'], keys: ['eval/samples'], limit: 50 }],
  ];

  for (const [invoke, method, expectedPath, expectedBody] of cases) {
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      assert.equal(url, `/api/vis/v1${expectedPath}`);
      assert.equal(init.method, method);
      assert.equal(init.signal, signal);
      assert.equal(init.headers.Authorization, 'Bearer tok-123');
      assert.deepEqual(init.body === undefined ? undefined : JSON.parse(init.body), expectedBody);
      return Response.json({ ok: true });
    });
    const res = await invoke();
    assert.deepEqual(res, { ok: true });
  }
});

test('projectAcpTurns projects real visml/agents.py ACP events accurately', () => {
  const events = [
    {
      thread_id: 't1', seq: 1, turn_id: 'turn-1', type: 'user.message', ts: 1,
      payload: { text: 'Why did reward drop?', snapshot_id: 'snap-1', prompt_hash: 'abcdef123456', context_changes: { selection: [10, 20] } },
    },
    {
      thread_id: 't1', seq: 2, turn_id: 'turn-1', type: 'session.started', ts: 2,
      payload: { agent: 'codex', capabilities: { load_session: true }, continuation: 'native_load', prompt_hash: 'abcdef123456' },
    },
    {
      thread_id: 't1', seq: 3, turn_id: 'turn-1', type: 'acp.agent_thought_chunk', ts: 3,
      payload: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking metric range...' } },
    },
    {
      thread_id: 't1', seq: 4, turn_id: 'turn-1', type: 'acp.tool_call', ts: 4,
      payload: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'vis resolve', kind: 'execute', status: 'in_progress', rawInput: { cmd: 'vis resolve' } },
    },
    {
      thread_id: 't1', seq: 5, turn_id: 'turn-1', type: 'acp.tool_call_update', ts: 5,
      payload: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: 'mean=0.753' },
    },
    {
      thread_id: 't1', seq: 6, turn_id: 'turn-1', type: 'permission.requested', ts: 6,
      payload: { id: 'perm-1', tool_call: { title: 'Run vis CLI' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }], expires_at: 9999999999 },
    },
    {
      thread_id: 't1', seq: 7, turn_id: 'turn-1', type: 'permission.resolved', ts: 7,
      payload: { id: 'perm-1', option_id: 'allow', allowed: true },
    },
    {
      thread_id: 't1', seq: 8, turn_id: 'turn-1', type: 'acp.agent_message_chunk', ts: 8,
      payload: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Mean is ' } },
    },
    {
      thread_id: 't1', seq: 9, turn_id: 'turn-1', type: 'acp.agent_message_chunk', ts: 9,
      payload: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '0.753.' } },
    },
    {
      thread_id: 't1', seq: 10, turn_id: 'turn-1', type: 'turn.result', ts: 10,
      payload: { stopReason: 'end_turn', usage: { input_tokens: 120, output_tokens: 40 } },
    },
    {
      thread_id: 't1', seq: 11, turn_id: 'turn-1', type: 'turn.completed', ts: 11, payload: {},
    },
    {
      thread_id: 't1', seq: 12, turn_id: 'turn-2', type: 'user.message', ts: 12,
      payload: { text: 'Second turn' },
    },
    {
      thread_id: 't1', seq: 13, turn_id: 'turn-2', type: 'turn.error', ts: 13,
      payload: { type: 'ValueError', message: 'Repo missing' },
    },
    {
      thread_id: 't1', seq: 14, turn_id: 'turn-2', type: 'turn.failed', ts: 14, payload: {},
    },
  ];

  const turns = projectAcpTurns(events);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].userText, 'Why did reward drop?');
  assert.equal(turns[0].session.continuation, 'native_load');
  assert.equal(turns[0].thoughtText, 'Checking metric range...');
  assert.equal(turns[0].tools.length, 1);
  assert.equal(turns[0].tools[0].status, 'completed');
  assert.equal(turns[0].tools[0].rawOutput, 'mean=0.753');
  assert.equal(turns[0].permissions.length, 1);
  assert.equal(turns[0].permissions[0].title, 'Run vis CLI');
  assert.deepEqual(turns[0].permissions[0].resolved, { optionId: 'allow', allowed: true });
  assert.equal(turns[0].agentText, 'Mean is 0.753.');
  assert.equal(turns[0].stopReason, 'end_turn');
  assert.deepEqual(turns[0].usage, { input_tokens: 120, output_tokens: 40 });
  assert.equal(turns[0].status, 'completed');

  assert.equal(turns[1].status, 'failed');
  assert.equal(turns[1].error, 'ValueError: Repo missing');
});
