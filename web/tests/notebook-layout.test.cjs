const test = require('node:test');
const assert = require('node:assert/strict');
const { splitNotebookPanels, notebookPanelsForSave, notebookMetricSearch } = require('../.test-build/lib/notebookLayout.js');

test('layout round trip preserves a section panel and a pinned chart for the same metric', () => {
  const ordinary = { id: 'auto-accuracy', metric_keys: ['eval/accuracy'], title: 'Validation', x_axis: 'record', smooth: 0.5, log_y: false };
  const pinned = { id: 'pin-accuracy', metric_keys: ['eval/accuracy'], x_axis: 'timestamp', pinned: true };
  const record = { payload: { panels: [ordinary, pinned] } };
  const { automatic, pinned: explicit } = splitNotebookPanels(record.payload.panels);
  const panels = notebookPanelsForSave(record, [{ key: 'train/loss', numeric: true }], automatic, explicit, () => 'new-metric');
  assert.deepEqual(panels, [pinned, ordinary, { id: 'new-metric', metric_keys: ['train/loss'] }]);
});

test('saving a large generated view keeps explicit edits within the server panel limit', () => {
  const generated = Array.from({ length: 501 }, (_, index) => ({ id: `p-${index}`, metric_keys: [`key-${index}`] }));
  const record = { payload: { panels: generated } };
  const { automatic } = splitNotebookPanels(generated);
  automatic.set('key-500', { ...automatic.get('key-500'), title: 'Always keep this edit' });
  const panels = notebookPanelsForSave(record, [], automatic, [], () => 'unused');
  assert.equal(panels.length, 500);
  assert.equal(panels[0].title, 'Always keep this edit');
});

test('a literal search with unmatched punctuation can be loaded as a saved regex', () => {
  const first = notebookMetricSearch('score/[x');
  assert.equal(first.test('score/[xyz'), true);
  assert.equal(first.test('score/x'), false);
  assert.equal(notebookMetricSearch(first.source).test('score/[xyz'), true);
});

test('sidebar actions preserve unrelated concurrent edits and reject a conflicting color', () => {
  const { applySidebarEdit } = require('../.test-build/lib/notebookLayout.js');
  const fresh = { panels: [], run_colors: { a: 'green', b: 'red' }, pinned_runs: ['b'], group_by: 'tag' };
  const changed = applySidebarEdit(fresh, { kind: 'color', id: 'a', from: 'green', to: 'blue' });
  assert.deepEqual(changed.run_colors, { a: 'blue', b: 'red' });
  assert.equal(applySidebarEdit(fresh, { kind: 'color', id: 'a', from: 'orange', to: 'blue' }), null);
  assert.deepEqual(applySidebarEdit(fresh, { kind: 'pin', id: 'a', to: true }).pinned_runs, ['b', 'a']);
  assert.equal(applySidebarEdit(fresh, { kind: 'group', from: '', to: 'groups' }), null);
});

test('rebase edits made during layout save over the acknowledged remote smoothing', () => {
  const { reconcileLayoutConflict } = require('../.test-build/lib/notebookLayout.js');
  const sent = { panels: [], grid_cols: 3, global_smooth: 0 };
  const confirmed = { ...sent, global_smooth: 0.5 };
  const draft = { ...sent, grid_cols: 4 };
  assert.deepEqual(reconcileLayoutConflict(sent, draft, confirmed), {
    status: 'merged', payload: { ...confirmed, grid_cols: 4 },
  });
  assert.equal(reconcileLayoutConflict(sent, { ...draft, global_smooth: 0.8 }, confirmed).status, 'conflict');
});

const { runsLayoutStore, explorerPrefsStore } = require('../.test-build/lib/layoutCommit.js');
const { ApiError } = require('../.test-build/lib/api.js');

test('a lost receipt verifies the actual persisted revision without repeating a write', async () => {
  const base = { revision: 1, payload: { panels: [], grid_cols: 1 } };
  const draft = { ...base.payload, grid_cols: 2 };
  let writes = 0;
  const store = runsLayoutStore({
    commitLayout: async () => { writes++; throw new Error('lost receipt'); },
    getSavedLayout: async () => ({ revision: 2, payload: draft }),
  }, 'p');
  assert.equal((await store.save(base, draft)).saved.revision, 2);
  assert.equal(writes, 1);
});

test('queued sidebar edits preserve disjoint changes and a canceled save never starts', async () => {
  const ctrl = new AbortController();
  let record = { revision: 1, payload: { panels: [], grid_cols: 1 } };
  const writes = [];
  const api = {
    getSavedLayout: async () => record,
    commitLayout: async (_, __, { expected_revision, payload }) => {
      writes.push(expected_revision);
      assert.equal(expected_revision, record.revision);
      record = { revision: expected_revision + 1, payload };
      return record;
    },
  };
  const store = runsLayoutStore(api, 'p');
  const draft = { panels: [], grid_cols: 2 };
  const saved = store.save(record, draft);
  const skipped = runsLayoutStore(api, 'p', ctrl.signal).save(record, draft);
  const sidebar = store.patchSidebar({ kind: 'pin', id: 'r', to: true });
  ctrl.abort();
  await assert.rejects(skipped, { name: 'AbortError' });
  assert.equal((await saved).saved.revision, 2);
  assert.deepEqual((await sidebar).payload, { ...draft, pinned_runs: ['r'] });
  assert.deepEqual(writes, [1, 2]);
});

test('layout CAS retries once on disjoint edits and freezes divergent edits', async () => {
  const base = { revision: 1, payload: { panels: [], grid_cols: 1 } };
  const draft = { ...base.payload, grid_cols: 2 };
  const remote = { revision: 2, payload: { ...base.payload, global_smooth: 0.5 } };
  const writes = [];
  const store = runsLayoutStore({
    getSavedLayout: async () => remote,
    commitLayout: async (_, __, { expected_revision, payload }) => {
      writes.push(expected_revision);
      if (expected_revision !== remote.revision) throw new ApiError(409, 'revision', 'stale');
      return { revision: 3, payload };
    },
  }, 'p');
  assert.deepEqual((await store.save(base, draft)).saved.payload, { ...draft, global_smooth: 0.5 });
  remote.payload.grid_cols = 3;
  const { conflict } = await store.save(base, draft);
  assert.deepEqual(conflict.conflictingFields, ['grid_cols']);
  assert.deepEqual(conflict.localPayload, draft);
  assert.deepEqual(writes, [1, 2, 1]);
});

test('explorerPrefsStore persists sidebar edits orthogonally to runsLayoutStore without CAS contention', async () => {
  let runsRecord = { revision: 1, payload: { panels: [], grid_cols: 3 } };
  let explorerRecord = { revision: 0, generated: true, payload: { pinned_runs: [], run_colors: {}, group_by: '' } };
  const api = {
    getSavedLayout: async () => runsRecord,
    commitLayout: async (_, __, { expected_revision, payload }) => {
      if (expected_revision !== runsRecord.revision) throw new ApiError(409, 'revision', 'stale');
      runsRecord = { revision: expected_revision + 1, payload };
      return runsRecord;
    },
    getExplorerPrefs: async () => explorerRecord,
    commitExplorerPrefs: async (_, { expected_revision, payload }) => {
      if (expected_revision !== explorerRecord.revision) throw new ApiError(409, 'revision', 'stale');
      explorerRecord = { revision: expected_revision + 1, generated: false, payload };
      return explorerRecord;
    },
  };
  const [runsRes, expRes] = await Promise.all([
    runsLayoutStore(api, 'p').save(runsRecord, { panels: [], grid_cols: 4 }),
    explorerPrefsStore(api, 'p').patch({ kind: 'pin', id: 'run-1', to: true }),
  ]);
  assert.equal(runsRes.saved.revision, 2);
  assert.equal(expRes.revision, 1);
  assert.deepEqual(expRes.payload.pinned_runs, ['run-1']);
  assert.equal(runsRecord.payload.pinned_runs, undefined);
});

test('explorerPrefsStore commits first group_by change from auto-defaulted groups', async () => {
  // Both omitted group_by (current backend) and generated empty string (legacy seed) must persist.
  for (const initialPayload of [
    { pinned_runs: [], run_colors: {} },
    { pinned_runs: [], run_colors: {}, group_by: '' },
  ]) {
    let explorerRecord = { revision: 0, generated: true, payload: initialPayload };
    let commits = 0;
    const api = {
      getExplorerPrefs: async () => explorerRecord,
      commitExplorerPrefs: async (_, { expected_revision, payload }) => {
        commits += 1;
        explorerRecord = { revision: expected_revision + 1, generated: false, payload };
        return explorerRecord;
      },
    };
    const res = await explorerPrefsStore(api, 'p').patch({
      kind: 'group',
      from: 'groups',
      to: 'status',
    });
    assert.equal(commits, 1);
    assert.equal(res.revision, 1);
    assert.equal(res.payload.group_by, 'status');
  }
});

test('resolveExplorerGroupBy preserves groups default across pin/color saves and respects explicit empty string', async () => {
  const { resolveExplorerGroupBy } = require('../.test-build/lib/notebookLayout.js');
  const base = { revision: 0, generated: true, payload: { pinned_runs: [], run_colors: {} } };
  let record = base;
  const api = {
    getExplorerPrefs: async () => record,
    commitExplorerPrefs: async (_, { expected_revision, payload }) => {
      record = { revision: expected_revision + 1, generated: false, payload };
      return record;
    },
  };
  assert.equal(resolveExplorerGroupBy(base, 1), 'groups');
  const afterPin = await explorerPrefsStore(api, 'p').patch({ kind: 'pin', id: 'r1', to: true });
  assert.equal(afterPin.generated, false);
  assert.equal(afterPin.payload.group_by, undefined);
  assert.equal(resolveExplorerGroupBy(afterPin, 1), 'groups');
  assert.equal(resolveExplorerGroupBy(afterPin, 0), '');

  // Switching explicitly to Ungrouped ('') after pin must commit group_by: '' and stay ungrouped.
  const afterUngroup = await explorerPrefsStore(api, 'p').patch({ kind: 'group', from: 'groups', to: '' });
  assert.equal(afterUngroup.payload.group_by, '');
  assert.equal(resolveExplorerGroupBy(afterUngroup, 1), '');
});

test('reorderVisibleSubset reorders only visible section slots and keeps hidden sections pinned', () => {
  const { reorderVisibleSubset } = require('../.test-build/lib/runExplorer.js');
  const full = ['p1', 'eval', 'hidden_a', 'train', 'hidden_b', 'loss'];
  const visibleUnpinned = ['eval', 'train', 'loss'];
  // Move 'loss' before 'eval' while hidden_a and hidden_b stay at indices 2 and 4.
  assert.deepEqual(
    reorderVisibleSubset(full, visibleUnpinned, 'loss', 'eval'),
    ['p1', 'loss', 'hidden_a', 'eval', 'hidden_b', 'train'],
  );
  // Dragging across non-visible or identical items is a safe no-op.
  assert.deepEqual(reorderVisibleSubset(full, visibleUnpinned, 'p1', 'eval'), full);
  assert.deepEqual(reorderVisibleSubset(full, visibleUnpinned, 'eval', 'eval'), full);
});

test('web/src TypeScript dependency graph (value + type imports) is a strict DAG with zero cycles', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const ts = require('typescript');
  const srcRoot = path.resolve(__dirname, '..', 'src');

  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) files.push(full);
    }
  }
  walk(srcRoot);
  const fileSet = new Set(files);

  function resolveImport(fromFile, spec) {
    if (!spec.startsWith('.')) return null;
    const base = path.resolve(path.dirname(fromFile), spec);
    for (const cand of [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      path.join(base, 'index.ts'),
      path.join(base, 'index.tsx'),
    ]) {
      if (fileSet.has(cand)) return cand;
    }
    return null;
  }

  const edges = new Map(files.map(f => [f, new Set()]));
  for (const file of files) {
    const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    function visit(node) {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
        && node.moduleSpecifier
        && ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const target = resolveImport(file, node.moduleSpecifier.text);
        if (target && target !== file) edges.get(file).add(target);
      } else if (
        ts.isCallExpression(node)
        && node.expression.kind === ts.SyntaxKind.ImportKeyword
        && node.arguments.length === 1
        && ts.isStringLiteral(node.arguments[0])
      ) {
        const target = resolveImport(file, node.arguments[0].text);
        if (target && target !== file) edges.get(file).add(target);
      }
      ts.forEachChild(node, visit);
    }
    visit(sf);
  }

  // Tarjan / reachability check for multi-node SCCs
  const reach = new Map([...edges.entries()].map(([k, v]) => [k, new Set([k, ...v])]));
  for (const k of files) {
    for (const i of files) {
      if (reach.get(i).has(k)) {
        for (const dst of reach.get(k)) reach.get(i).add(dst);
      }
    }
  }
  const seen = new Set();
  const cycles = [];
  for (const k of files) {
    const comp = files.filter(j => reach.get(k).has(j) && reach.get(j).has(k)).sort();
    if (comp.length > 1) {
      const key = comp.join('|');
      if (!seen.has(key)) {
        seen.add(key);
        cycles.push(comp.map(f => path.relative(srcRoot, f)));
      }
    }
  }
  assert.deepEqual(cycles, []);
});
