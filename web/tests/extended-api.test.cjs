const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Api } = require('../.test-build/lib/api.js');

test('extended backend API methods align with visml/app.py routes, methods and encoding', async t => {
  const signal = new AbortController().signal;
  const api = new Api();
  const p = 'p /?';
  const enc = 'p%20%2F%3F';

  const cases = [
    [() => api.diagnostics(true, signal), 'GET', '/diagnostics?check_storage=1', undefined],
    [() => api.projectInfo(p, signal), 'GET', `/projects/${enc}`, undefined],
    [() => api.projectOverview(p, signal), 'GET', `/projects/${enc}/overview`, undefined],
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
    [() => api.notesTree(p, signal), 'GET', `/projects/${enc}/notes/tree`, undefined],
    [() => api.searchNotes(p, 'reward', 20, signal), 'GET', `/projects/${enc}/notes/search?q=reward&limit=20`, undefined],
    [() => api.deleteNote('notes/a.md', signal), 'DELETE', '/notes/notes/a.md', undefined],
    [() => api.renameNote('notes/a.md', 'notes/b.md', signal), 'POST', '/notes/rename', { old_path: 'notes/a.md', new_path: 'notes/b.md' }],
    [() => api.ideaLineage(p, signal), 'GET', `/projects/${enc}/ideas/lineage`, undefined],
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
      assert.equal(init.headers.Authorization, undefined);
      assert.deepEqual(init.body === undefined ? undefined : JSON.parse(init.body), expectedBody);
      return Response.json({ ok: true });
    });
    const res = await invoke();
    assert.deepEqual(res, { ok: true });
  }
});
