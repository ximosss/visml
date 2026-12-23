const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Api, ApiError } = require('../.test-build/lib/api.js');

test('extended backend API methods align with visml/app.py routes, methods and encoding', async t => {
  const signal = new AbortController().signal;
  const api = new Api();
  const p = 'p /?';
  const enc = 'p%20%2F%3F';

  const cases = [
    [() => api.diagnostics(true, signal), 'GET', '/diagnostics?check_storage=1', undefined],
    [() => api.createProject({ id: 'new-proj', name: 'New Project', brief: 'desc' }, signal), 'POST', '/projects', { id: 'new-proj', name: 'New Project', brief: 'desc' }],
    [() => api.projectInfo(p, signal), 'GET', `/projects/${enc}`, undefined],
    [() => api.updateProject(p, { baseline_run: 'r1', target: 0.9 }, signal), 'PATCH', `/projects/${enc}`, { baseline_run: 'r1', target: 0.9 }],
    [() => api.openProject(p, signal), 'POST', `/projects/${enc}/open`, {}],
    [() => api.projectOverview(p, signal), 'GET', `/projects/${enc}/overview`, undefined],
    [() => api.projectState(p, signal), 'GET', `/projects/${enc}/state`, undefined],
    [() => api.queryRuns(p, { sort_by: 'last_step', descending: true, group_by: 'config.lr' }, signal), 'POST', `/projects/${enc}/runs/query`, { sort_by: 'last_step', descending: true, group_by: 'config.lr' }],
    [() => api.compareRuns(p, { left_run_id: 'r1', right_run_id: 'r2', metric_keys: ['loss'], include_code: true }, signal), 'POST', `/projects/${enc}/runs/compare`, { left_run_id: 'r1', right_run_id: 'r2', metric_keys: ['loss'], include_code: true }],
    [() => api.runSystemLogs(p, 'r /?', 10, 50, signal), 'GET', `/projects/${enc}/runs/r%20%2F%3F/logs?after=10&limit=50`, undefined],
    [() => api.runConsole(p, 'r /?', 'stdout', 128, 4096, signal), 'GET', `/projects/${enc}/runs/r%20%2F%3F/console?stream=stdout&offset=128&limit=4096`, undefined],
    [() => api.runResources(p, 'r /?', signal), 'GET', `/projects/${enc}/runs/r%20%2F%3F/resources`, undefined],
    [() => api.groups(p, signal), 'GET', `/projects/${enc}/groups`, undefined],
    [() => api.saveGroup(p, { name: 'g1', replicate_key: 'seed', goal: 'max' }, signal), 'POST', `/projects/${enc}/groups`, { name: 'g1', replicate_key: 'seed', goal: 'max' }],
    [() => api.deleteGroup(p, 'g /?', signal), 'DELETE', `/projects/${enc}/groups/g%20%2F%3F`, undefined],
    [() => api.updateGroupRuns(p, 'g /?', { add: ['r1'], remove: ['r2'] }, signal), 'POST', `/projects/${enc}/groups/g%20%2F%3F/runs`, { add: ['r1'], remove: ['r2'] }],
    [() => api.addGroupRun(p, 'g /?', 'r /?', signal), 'PUT', `/projects/${enc}/groups/g%20%2F%3F/runs/r%20%2F%3F`, undefined],
    [() => api.removeGroupRun(p, 'g /?', 'r /?', signal), 'DELETE', `/projects/${enc}/groups/g%20%2F%3F/runs/r%20%2F%3F`, undefined],
    [() => api.aggregateGroup(p, 'g /?', { metric_keys: ['loss'], x_axis: 'step' }, signal), 'POST', `/projects/${enc}/groups/g%20%2F%3F/aggregate`, { metric_keys: ['loss'], x_axis: 'step' }],
    [() => api.getLayout(p, 'runs', signal), 'GET', `/projects/${enc}/layouts/runs`, undefined],
    [() => api.saveLayout(p, 'runs', { expected_revision: 0, payload: { panels: [] } }, signal), 'PUT', `/projects/${enc}/layouts/runs`, { expected_revision: 0, payload: { panels: [] } }],
    [() => api.resolve({ address: 'vis://p/run/r1' }, signal), 'POST', '/resolve', { address: 'vis://p/run/r1' }],
    [() => api.searchContext(p, { query: 'loss', kinds: ['metric', 'episode'] }, signal), 'POST', `/projects/${enc}/contexts/search`, { query: 'loss', kinds: ['metric', 'episode'] }],
    [() => api.listNotes(undefined, signal), 'GET', '/notes', undefined],
    [() => api.listNotes(p, signal), 'GET', `/notes?project=${enc}`, undefined],
    [() => api.searchAllNotes('reward', p, 25, signal), 'GET', '/notes/search?q=reward&limit=25&project=p+%2F%3F', undefined],
    [() => api.notesTree(p, signal), 'GET', `/projects/${enc}/notes/tree`, undefined],
    [() => api.searchNotes(p, 'reward', 20, signal), 'GET', `/projects/${enc}/notes/search?q=reward&limit=20`, undefined],
    [() => api.readNote('notes/a b.md', signal), 'GET', '/notes/notes/a%20b.md', undefined],
    [() => api.writeNote('notes/a b.md', '# Hi\n', 'h1', signal), 'PUT', '/notes/notes/a%20b.md', { text: '# Hi\n', expected_hash: 'h1' }],
    [() => api.writeNote('notes/a b.md', '# Direct\n', undefined, signal), 'PUT', '/notes/notes/a%20b.md', { text: '# Direct\n' }],
    [() => api.deleteNote('notes/a.md', signal), 'DELETE', '/notes/notes/a.md', undefined],
    [() => api.renameNote('notes/a.md', 'notes/b.md', signal), 'POST', '/notes/rename', { old_path: 'notes/a.md', new_path: 'notes/b.md' }],
    [() => api.listNoteAssets(undefined, signal), 'GET', '/notes-assets', undefined],
    [() => api.listNoteAssets(p, signal), 'GET', `/notes-assets?project=${enc}`, undefined],
    [() => api.renameNoteAsset('projects/p/notes/assets/a.png', 'projects/p/notes/assets/b.png', true, signal), 'POST', '/notes-assets/rename', { old_path: 'projects/p/notes/assets/a.png', new_path: 'projects/p/notes/assets/b.png', update_references: true }],
    [() => api.deleteNoteAsset('projects/p/notes/assets/a b.png', signal), 'DELETE', '/notes-assets/projects/p/notes/assets/a%20b.png', undefined],
    [() => api.ideas(p, signal), 'GET', `/projects/${enc}/ideas`, undefined],
    [() => api.createIdea(p, { title: 'Hyp 1', related_notes: ['notes/a.md'] }, signal), 'POST', `/projects/${enc}/ideas`, { title: 'Hyp 1', related_notes: ['notes/a.md'] }],
    [() => api.updateIdea({ path: 'projects/p/cards/c1.md', patch: { status: 'done' } }, signal), 'PATCH', '/ideas/properties', { path: 'projects/p/cards/c1.md', patch: { status: 'done' } }],
    [() => api.setIdeaStatus('projects/p/cards/c1.md', 'doing', 'h2', signal), 'POST', '/ideas/status', { path: 'projects/p/cards/c1.md', status: 'doing', expected_hash: 'h2' }],
    [() => api.ideaLineage(p, signal), 'GET', `/projects/${enc}/ideas/lineage`, undefined],
    [() => api.queryEpisodes(p, { run_id: 'r1', sort_by: 'reward', descending: true }, signal), 'POST', `/projects/${enc}/episodes/query`, { run_id: 'r1', sort_by: 'reward', descending: true }],
    [() => api.getEpisode(p, 'ep /?', signal), 'GET', `/projects/${enc}/episodes/ep%20%2F%3F`, undefined],
    [() => api.getRunEpisode(p, 'r /?', 'ep /?', signal), 'GET', `/projects/${enc}/runs/r%20%2F%3F/episodes/ep%20%2F%3F`, undefined],
    [() => api.recordEpisode(p, 'r /?', { step: 5, sample_id: 'q1', reward: 1.0 }, signal), 'POST', `/projects/${enc}/runs/r%20%2F%3F/episodes`, { step: 5, sample_id: 'q1', reward: 1.0 }],
    [() => api.importJobs(p, signal), 'GET', `/projects/${enc}/imports`, undefined],
    [() => api.getImportJob(p, 'imp /?', signal), 'GET', `/projects/${enc}/imports/imp%20%2F%3F`, undefined],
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

test('binary media and resource fetchers encode paths and throw ApiError on failure', async t => {
  const signal = new AbortController().signal;
  const api = new Api();

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, '/api/vis/v1/projects/p%201/media?path=r1%2F10%2Fimg.png');
    assert.equal(init.signal, signal);
    return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  });
  const mediaBlob = await api.fetchProjectMedia('p 1', 'r1/10/img.png', signal);
  assert.equal(mediaBlob.size, 3);

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, '/api/vis/v1/projects/p%201/runs/r%2F1/resources/res%201');
    assert.equal(init.signal, signal);
    return new Response('missing', { status: 404, statusText: 'Not Found' });
  });
  await assert.rejects(
    api.fetchRunResource('p 1', 'r/1', 'res 1', signal),
    err => err instanceof ApiError && err.status === 404,
  );
});

test('uploadNoteAsset posts raw image blob with encoded query params and maps errors', async t => {
  const signal = new AbortController().signal;
  const api = new Api();
  const blob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, '/api/vis/v1/notes-assets?note_path=projects%2Fp%2Fnotes%2Freport.md&filename=loss+curve.png');
    assert.equal(init.method, 'POST');
    assert.equal(init.signal, signal);
    assert.equal(init.headers['Content-Type'], 'image/png');
    assert.equal(init.body, blob);
    return Response.json({
      path: 'projects/p/notes/assets/abcdef0123456789.png',
      relative_path: 'assets/abcdef0123456789.png',
      sha256: 'abcdef',
      mime: 'image/png',
      size_bytes: 4,
    });
  });
  const uploaded = await api.uploadNoteAsset(
    blob,
    { notePath: 'projects/p/notes/report.md', filename: 'loss curve.png' },
    signal,
  );
  assert.equal(uploaded.relative_path, 'assets/abcdef0123456789.png');

  t.mock.method(globalThis, 'fetch', async () => Response.json(
    { error: { code: 'invalid_request', message: 'Unsupported image format' } },
    { status: 400 },
  ));
  await assert.rejects(
    api.uploadNoteAsset(blob, { notePath: 'projects/p/notes/report.md' }, signal),
    err => err instanceof ApiError && err.status === 400 && err.message.includes('Unsupported image format'),
  );
});
