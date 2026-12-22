const test = require('node:test');
const assert = require('node:assert/strict');
const { readDraft, saveDraft } = require('../.test-build/lib/ideaDraft.js');

const initial = {
  path: 'card.md', hash: 'a', text: '---\ntitle: Idea\n---\nnotes',
  frontmatter: { title: 'Idea', hypothesis: 'A', conclusion: '' },
};

test('a pending review saves newer fields and body together using the acknowledged hash', async () => {
  let draft = { ...readDraft(initial), hypothesis: 'B' };
  let file = initial;
  const requests = [];
  const api = {
    async updateIdea(request) {
      requests.push(request);
      return {
        ...file, hash: requests.length === 1 ? 'b' : 'c',
        frontmatter: { ...file.frontmatter, ...request.patch },
        text: request.body ?? file.text,
      };
    },
  };
  const saving = saveDraft(api, file, () => draft, (next, saved) => {
    file = next;
    draft = saved;
  }, 'doing');
  draft = { ...draft, conclusion: 'Result', body: 'New notes', hypothesis: 'C' };
  await saving;
  assert.deepEqual(requests, [
    { path: 'card.md', expected_hash: 'a', patch: { hypothesis: 'B', status: 'doing' } },
    { path: 'card.md', expected_hash: 'b', patch: { hypothesis: 'C', conclusion: 'Result' }, body: 'New notes' },
  ]);
  assert.deepEqual(draft, { title: 'Idea', hypothesis: 'C', conclusion: 'Result', body: 'New notes' });
});

test('external conflicts leave pending edits intact and never retry with force', async () => {
  let draft = { ...readDraft(initial), body: 'My edit' };
  const api = {
    async writeNote(path, text, hash) {
      assert.equal(path, initial.path);
      assert.equal(hash, initial.hash);
      assert.equal(text, '---\ntitle: Idea\n---\nMy edit');
      throw new Error('conflict');
    },
  };
  const saving = saveDraft(api, initial, () => draft, () => assert.fail('unexpected acknowledgement'));
  draft = { ...draft, conclusion: 'Still typing' };
  await assert.rejects(saving, /conflict/);
  assert.equal(draft.conclusion, 'Still typing');
  assert.equal(draft.body, 'My edit');
});

const { DraftSession, mergeDrafts } = require('../.test-build/lib/ideaDraft.js');

function localDisk() {
  const values = new Map();
  return {
    read: async key => values.get(key),
    write: async (key, value) => value ? values.set(key,value) : values.delete(key),
  };
}

test('draft survives detachment, network failure and reload, then clears only on acknowledgement', async () => {
  const disk = localDisk();
  const api = {readNote: async () => initial, updateIdea: async () => {throw new Error('offline')}};
  const session = new DraftSession(api,'key',disk);
  await session.open(initial.path);
  session.edit('hypothesis','local');
  await session.flush();
  assert.match(session.get().error,/offline/);
  await session.persisted();
  const reload = new DraftSession(api,'key',disk);
  await reload.open(initial.path);
  assert.equal(reload.get().draft.hypothesis,'local');
  api.updateIdea = async req => ({...initial,hash:'b',frontmatter:{...initial.frontmatter,...req.patch}});
  await reload.flush();
  await reload.persisted();
  assert.equal(await disk.read('key'),undefined);
  assert.equal(reload.get().file.hash,'b');
});

test('detached conflict retains the latest edit and rebases non-overlapping fields before explicit resolution', async () => {
  const disk=localDisk();
  let remote=initial;
  const requests=[];
  const api = {readNote:async()=>remote,updateIdea:async req=>{
    requests.push(req);
    if(req.expected_hash!==remote.hash)throw Object.assign(new Error('changed'),{status:409});
    return {...remote,hash:'c',frontmatter:{...remote.frontmatter,...req.patch}};
  }};
  const s=new DraftSession(api,'key',disk);
  await s.open(initial.path);
  s.edit('hypothesis','mine');
  remote={...initial,hash:'b',frontmatter:{...initial.frontmatter,title:'New title',hypothesis:'theirs'}};
  const pending=s.flush();
  s.edit('conclusion','still typing');
  await pending;
  assert.equal(s.get().draft.conclusion,'still typing');
  assert.equal(s.get().draft.title,'New title');
  assert.equal(s.get().conflict.frontmatter.hypothesis,'theirs');
  await s.flush();
  assert.equal(requests.length,1);
  await s.resolve('local');
  assert.equal(requests[1].expected_hash,'b');
  assert.deepEqual(requests[1].patch,{hypothesis:'mine',conclusion:'still typing'});
  assert.ok(requests.every(r=>!r.force));
});

test('automatic merge uses latest remote hash, stale approval needs fresh review', async () => {
  let remote=initial;
  const api={readNote:async()=>remote,updateIdea:async req=>{
    if(req.expected_hash!==remote.hash)throw Object.assign(new Error('changed'),{status:409});
    return remote={...remote,hash:'c',frontmatter:{...remote.frontmatter,...req.patch}};
  }};
  const s=new DraftSession(api,'key',localDisk());
  await s.open(initial.path);
  remote={...initial,hash:'b',frontmatter:{...initial.frontmatter,title:'remote'}};
  s.edit('hypothesis','local');
  await s.flush();
  assert.equal(remote.frontmatter.title,'remote');
  assert.equal(remote.frontmatter.hypothesis,'local');
  remote={...remote,hash:'d',frontmatter:{...remote.frontmatter,conclusion:'new evidence'}};
  await s.flush('done');
  assert.ok(s.get().conflict);
  assert.equal(remote.frontmatter.status,undefined);
});

test('markdown merges disjoint line edits, overlapping rewrites require review', () => {
  const base={...readDraft(initial),body:'one\ntwo\nthree'};
  const local={...base,body:'first\ntwo\nthree'};
  const merged=mergeDrafts(base,local,{...base,body:'one\ntwo\nlast'});
  assert.equal(merged.draft.body,'first\ntwo\nlast');
  assert.deepEqual(merged.conflicts,[]);
  assert.deepEqual(mergeDrafts(base,local,{...base,body:'conflict\ntwo\nthree'}).conflicts,['body']);
});

test('queued status transition runs after an in-flight flush unless that flush conflicts', async () => {
  let remote = initial;
  const requests = [];
  let releaseFirst;
  const firstStarted = new Promise(resolve => { releaseFirst = resolve; });
  let blockFirst = true;
  const api = {
    readNote: async () => remote,
    updateIdea: async req => {
      requests.push(req);
      if (blockFirst) {
        blockFirst = false;
        await firstStarted;
      }
      if (req.expected_hash !== remote.hash) throw Object.assign(new Error('changed'), { status: 409 });
      return remote = { ...remote, hash: `h${requests.length}`, frontmatter: { ...remote.frontmatter, ...req.patch } };
    },
  };
  const s = new DraftSession(api, 'key', localDisk());
  await s.open(initial.path);
  s.edit('hypothesis', 'edited');
  const first = s.flush();
  const second = s.flush('done');
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(requests.map(r => [r.expected_hash, r.patch]), [
    ['a', { hypothesis: 'edited' }],
    ['h1', { status: 'done' }],
  ]);

  // If an in-flight text flush hits an unresolved conflict, a queued status must NOT replay.
  let releaseConflict;
  const conflictGate = new Promise(resolve => { releaseConflict = resolve; });
  let blockConflict = true;
  const conflictReqs = [];
  const conflictApi = {
    readNote: async () => remote,
    updateIdea: async req => {
      conflictReqs.push(req);
      if (blockConflict) {
        blockConflict = false;
        await conflictGate;
      }
      if (req.expected_hash !== remote.hash) throw Object.assign(new Error('changed'), { status: 409 });
      return remote = { ...remote, hash: 'ok', frontmatter: { ...remote.frontmatter, ...req.patch } };
    },
  };
  const s2 = new DraftSession(conflictApi, 'key2', localDisk());
  await s2.open(initial.path);
  s2.edit('hypothesis', 'mine');
  remote = { ...remote, hash: 'ext', frontmatter: { ...remote.frontmatter, hypothesis: 'theirs' } };
  const f1 = s2.flush();
  const f2 = s2.flush('dropped');
  releaseConflict();
  await Promise.all([f1, f2]);
  assert.ok(s2.get().conflict);
  assert.equal(conflictReqs.length, 1);
  assert.notEqual(remote.frontmatter.status, 'dropped');
});

test('all 14 decision queue scenarios block stale terminal transitions after any external update', async () => {
  for (const decision of ['done', 'dropped']) {
    for (const scenario of ['ordinary', 'same-field', 'other-field', 'other-status', 'body', 'network', 'direct']) {
      let file = {
        path: 'a.md', hash: 'a', text: '---\nid: aa\ntitle: Idea\n---\noriginal',
        frontmatter: { id: 'aa', title: 'Idea', hypothesis: 'A', conclusion: 'first', status: 'doing' },
      };
      const calls = [];
      const api = {
        readNote: async () => file,
        updateIdea: async r => {
          calls.push([r.expected_hash, r.patch]);
          if (calls.length === 1 && scenario !== 'ordinary') {
            await Promise.resolve();
            if (scenario === 'network') throw new Error('offline');
            file = { ...file, hash: 'external', frontmatter: { ...file.frontmatter } };
            if (scenario === 'same-field') file.frontmatter.hypothesis = 'external edit';
            else if (scenario === 'body') file.text = '---\nid: aa\ntitle: Idea\n---\nnew evidence';
            else if (scenario === 'other-status') file.frontmatter.status = decision === 'done' ? 'dropped' : 'done';
            else file.frontmatter.conclusion = 'revised conclusion';
            throw Object.assign(new Error('stale'), { status: 409 });
          }
          if (r.expected_hash !== file.hash) throw new Error('hash mismatch');
          return file = { ...file, hash: `ack${calls.length}`, frontmatter: { ...file.frontmatter, ...r.patch } };
        },
      };
      const s = new DraftSession(api, 'key', localDisk());
      await s.open('a.md');
      s.edit('hypothesis', 'local');
      if (scenario === 'direct') await s.flush(decision);
      else await Promise.all([s.flush(), s.flush(decision)]);

      if (scenario === 'ordinary') {
        assert.equal(file.frontmatter.status, decision, `${decision}/${scenario}`);
        assert.equal(s.get().conflict, null, `${decision}/${scenario}`);
      } else {
        assert.notEqual(file.frontmatter.status, decision, `${decision}/${scenario} must not commit terminal status`);
        assert.ok(
          calls.every(([, patch]) => patch.status !== decision || scenario === 'direct'),
          `${decision}/${scenario} must not replay terminal status`,
        );
        if (scenario !== 'network') {
          assert.ok(s.get().conflict, `${decision}/${scenario} must surface review conflict`);
        }
      }
    }
  }
});

test('decision queue rejects opposite concurrent decision, deduplicates identical clicks, and invalidates if user edits after clicking', async () => {
  let remote = {
    path: 'card.md', hash: 'a', text: '---\nid: c1\ntitle: Idea\n---\nnotes',
    frontmatter: { id: 'c1', title: 'Idea', hypothesis: 'A', conclusion: '', status: 'doing' },
  };
  const calls = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let gated = true;
  const api = {
    readNote: async () => remote,
    updateIdea: async r => {
      calls.push(r);
      if (gated) { gated = false; await gate; }
      return remote = { ...remote, hash: `h${calls.length}`, frontmatter: { ...remote.frontmatter, ...r.patch } };
    },
  };
  const s = new DraftSession(api, 'k', localDisk());
  await s.open('card.md');
  s.edit('hypothesis', 'edited');
  const pText = s.flush();
  const pDone1 = s.flush('done');
  const pDone2 = s.flush('done');
  const pDrop = s.flush('dropped');
  assert.equal(await pDrop, 'superseded');
  // Editing after clicking 'done' invalidates the queued decision so the user confirms new text.
  s.edit('conclusion', 'added after click');
  release();
  const [, o1, o2] = await Promise.all([pText, pDone1, pDone2]);
  assert.equal(o1, 'needs_review');
  assert.equal(o2, 'needs_review');
  assert.equal(remote.frontmatter.status, 'doing');
  assert.ok(s.get().conflict);
});

test('transient async or sync disk read failures never clobber existing local drafts and 3-way merge on recovery', async () => {
  const { createIndexedDbDisk } = require('../.test-build/lib/draftDisk.js');

  function makeFakeIdb(failFirstMode) {
    const storeMap = new Map();
    let armed = false;
    let openCalls = 0;
    let closedLateHandles = 0;
    const openDb = () => {
      if (armed) openCalls++;
      if (armed && openCalls === 1 && failFirstMode === 'sync') {
        throw Object.assign(new Error('one failure'), { name: 'SecurityError' });
      }
      const req = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        if (armed && openCalls === 1 && failFirstMode === 'async') {
          req.error = Object.assign(new Error('one failure'), { name: 'UnknownError' });
          req.onerror?.();
          return;
        }
        if (armed && openCalls === 1 && failFirstMode === 'blocked_then_late_success') {
          req.onblocked?.();
          queueMicrotask(() => {
            req.result = {
              objectStoreNames: { contains: () => true },
              close: () => { closedLateHandles++; },
            };
            req.onsuccess?.();
          });
          return;
        }
        const db = {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => {},
          close: () => {},
          transaction: () => {
            const tx = { oncomplete: null, onabort: null, onerror: null, error: null };
            const objStore = {
              get: id => {
                const g = { result: storeMap.get(id), onsuccess: null };
                queueMicrotask(() => { g.onsuccess?.(); });
                return g;
              },
              put: (val, id) => { storeMap.set(id, structuredClone(val)); },
              delete: id => { storeMap.delete(id); },
            };
            tx.objectStore = () => objStore;
            queueMicrotask(() => { queueMicrotask(() => { tx.oncomplete?.(); }); });
            return tx;
          },
        };
        req.result = db;
        req.onsuccess?.();
      });
      return req;
    };
    return {
      newDisk: () => createIndexedDbDisk(openDb, () => 'tab-1'),
      armFault: () => { armed = true; },
      storeMap,
      stats: () => ({ openCalls, closedLateHandles }),
    };
  }

  const serverFile = {
    path: 'card.md', hash: 'h0', text: '---\nid: c1\ntitle: Demo\n---\n',
    frontmatter: { id: 'c1', title: 'Demo', hypothesis: 'server-H', conclusion: 'server-C', status: 'doing' },
  };
  const offlineApi = {
    readNote: async () => serverFile,
    updateIdea: async () => { throw new Error('offline'); },
  };

  for (const mode of ['control', 'async', 'sync', 'blocked_then_late_success']) {
    const env = makeFakeIdb(mode);
    // Pre-populate IndexedDB with unacknowledged edit A before reload.
    await env.newDisk().write('card-key', {
      base: serverFile,
      draft: { title: 'Demo', hypothesis: 'A-unacknowledged', conclusion: 'server-C', body: '' },
      review: false,
    });
    // Simulate same-tab reload with a fresh IndexedDB connection and fault injected on 1st open.
    env.armFault();
    const session = new DraftSession(offlineApi, 'card-key', env.newDisk());
    await session.open('card.md');
    if (mode !== 'control') {
      assert.equal(session.get().diskState, 'read_failed');
      assert.equal(session.get().storageError, true);
      // Attempting flush while read_failed must NOT write to server or overwrite disk.
      assert.equal(await session.flush(), 'failed');
    }
    // User now edits field B.
    session.edit('conclusion', 'B-other-field');
    await session.persisted();
    assert.equal(session.get().draft.hypothesis, 'A-unacknowledged', `${mode} must keep A`);
    assert.equal(session.get().draft.conclusion, 'B-other-field', `${mode} must keep B`);
    assert.equal(session.get().storageError, false, `${mode} should clear warning after recovery`);
    const persistedRecord = [...env.storeMap.values()][0];
    assert.equal(persistedRecord.draft.hypothesis, 'A-unacknowledged', `${mode} disk must keep A`);
    assert.equal(persistedRecord.draft.conclusion, 'B-other-field', `${mode} disk must keep B`);
    if (mode === 'blocked_then_late_success') {
      assert.equal(env.stats().closedLateHandles, 1);
    }
  }

  // Same-field conflict between unread disk draft (A) and outage edit (A2) keeps both visible.
  const conflictEnv = makeFakeIdb('async');
  await conflictEnv.newDisk().write('card-key', {
    base: serverFile,
    draft: { title: 'Demo', hypothesis: 'A-from-disk', conclusion: 'server-C', body: '' },
    review: false,
  });
  conflictEnv.armFault();
  const sConflict = new DraftSession(offlineApi, 'card-key', conflictEnv.newDisk());
  await sConflict.open('card.md');
  assert.equal(sConflict.get().diskState, 'read_failed');
  sConflict.edit('hypothesis', 'A-during-outage');
  await sConflict.persisted();
  assert.ok(sConflict.get().conflict);
  assert.deepEqual(sConflict.get().conflicts, ['hypothesis']);
  assert.equal(sConflict.get().draft.hypothesis, 'A-during-outage');
  assert.equal(sConflict.get().recoveredDrafts[0].hypothesis, 'A-from-disk');
});

test('same-field outage conflicts survive reloads until explicitly resolved', async () => {
  const disk = localDisk();
  let remote = initial;
  const requests = [];
  const api = {
    readNote: async () => remote,
    updateIdea: async req => {
      requests.push(req);
      return remote = { ...remote, hash: 'saved', frontmatter: { ...remote.frontmatter, ...req.patch } };
    },
  };
  await disk.write('k', { base: initial, draft: { ...readDraft(initial), hypothesis: 'A1' }, review: false });
  let fail = true;
  const fault = { ...disk, async read(key) {
    if (fail) { fail = false; throw new Error('offline'); }
    return disk.read(key);
  }};
  const first = new DraftSession(api, 'k', fault);
  await first.open(initial.path);
  first.edit('hypothesis', 'A2');
  await first.persisted();
  assert.ok(first.get().conflict);
  remote = { ...initial, hash: 'changed', frontmatter: { ...initial.frontmatter, conclusion: 'new evidence' } };
  for (let i = 0; i < 2; i++) {
    const next = new DraftSession(api, 'k', disk);
    await next.open(initial.path);
    await next.persisted();
    assert.ok(next.get().conflict);
    assert.deepEqual(next.get().conflicts, ['hypothesis']);
    assert.equal(next.get().recoveredDrafts[0].hypothesis, 'A1');
    assert.equal(next.get().draft.hypothesis, 'A2');
    assert.equal(next.get().draft.conclusion, 'new evidence');
    assert.equal(await next.flush(), 'conflict');
    assert.equal(await next.flush('done'), 'conflict');
    assert.equal(requests.length, 0);
    if (i === 1) {
      assert.equal(await next.resolve('local'), 'committed');
      assert.deepEqual(requests[0].patch, { hypothesis: 'A2' });
      assert.equal(requests[0].expected_hash, 'changed');
      await next.persisted();
      assert.equal(await disk.read('k'), undefined);
    }
  }
});

test('a decision locks the reviewed snapshot only during dispatch and unlocks on failure', async () => {
  for (const status of ['done', 'dropped']) {
    for (const reject of [true, false]) {
      const calls = [];
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      const api = { readNote: async () => initial, updateIdea: async req => {
        calls.push(req);
        await gate;
        if (reject) throw new Error('offline');
        return { ...initial, hash: 'ack', frontmatter: { ...initial.frontmatter, ...req.patch } };
      }};
      const s = new DraftSession(api, 'k', localDisk());
      await s.open(initial.path);
      const pending = s.flush(status);
      assert.equal(s.get().decisionInFlight, true);
      assert.equal(s.edit('conclusion', 'not reviewed'), false);
      assert.equal(s.get().draft.conclusion, '');
      release();
      assert.equal(await pending, reject ? 'failed' : 'committed');
      assert.equal(s.get().decisionInFlight, false);
      assert.equal(calls.length, 1);
    }
  }
});

test('another outage preserves all conflicting versions, including after a failed remote read', async () => {
  const disk = localDisk();
  const draft = readDraft(initial);
  const api = { readNote: async () => initial };
  await disk.write('k', { base: initial, draft: { ...draft, hypothesis: 'first' }, review: false });
  for (const hypothesis of ['second', 'third']) {
    let failed = false;
    const s = new DraftSession(api, 'k', { ...disk, read: async key => {
      if (!failed) { failed = true; throw new Error('cannot open'); }
      return disk.read(key);
    }});
    await s.open(initial.path);
    s.edit('hypothesis', hypothesis);
    await s.persisted();
  }
  const before = await disk.read('k');
  const s = new DraftSession({ readNote: async () => { throw new Error('offline'); } }, 'k', disk);
  await s.open(initial.path);
  assert.notEqual(await s.flush(), 'committed');
  await s.persisted();
  assert.deepEqual(await disk.read('k'), before);
  const fresh = new DraftSession(api, 'k', disk);
  await fresh.open(initial.path);
  assert.equal(fresh.get().draft.hypothesis, 'third');
  assert.deepEqual(fresh.get().recoveredDrafts.map(d => d.hypothesis).sort(), ['first', 'second']);
  assert.equal(await fresh.resolve('remote'), 'committed');
  await fresh.persisted();
  assert.equal(await disk.read('k'), undefined);
});

test('malformed persisted conflicts and mismatched paths cannot be overwritten', async () => {
  for (const extra of [
    { unresolved: { fields: ['body'], recovered: [{ body: 123 }] } },
    { base: { ...initial, path: 'other/card.md' } },
  ]) {
    const record = { base: initial, draft: { ...readDraft(initial), hypothesis: 'prior' }, review: false, ...extra };
    const disk = localDisk();
    await disk.write('k', record);
    const s = new DraftSession({ readNote: async () => initial }, 'k', disk);
    await s.open(initial.path);
    assert.equal(s.get().diskState, 'read_failed');
    assert.equal(await s.flush('done'), 'failed');
    await s.persisted();
    assert.deepEqual(await disk.read('k'), record);
  }
});

test('overlapping opens cannot bypass an unresolved local record', async () => {
  const disk = localDisk();
  const draft = readDraft(initial);
  await disk.write('k', {
    base: initial, draft: { ...draft, hypothesis: 'second' }, review: false,
    unresolved: { fields: ['hypothesis'], recovered: [{ ...draft, hypothesis: 'first' }] },
  });
  const s = new DraftSession({ readNote: async () => initial }, 'k', disk);
  await Promise.all([s.open(initial.path), s.open(initial.path)]);
  assert.equal(await s.flush(), 'conflict');
  assert.equal(s.get().draft.hypothesis, 'second');
  assert.equal(s.get().recoveredDrafts[0].hypothesis, 'first');
});

test('an ordinary offline draft remains accessible while the server cannot be reached', async () => {
  const disk = localDisk();
  await disk.write('k', { base: initial, draft: { ...readDraft(initial), body: 'offline notes' }, review: false });
  const s = new DraftSession({ readNote: async () => { throw new Error('offline'); } }, 'k', disk);
  await s.open(initial.path);
  assert.equal(s.get().draft.body, 'offline notes');
  assert.match(s.get().error, /offline/);
});

test('repeated CAS mismatches fail closed without unbounded recursion', async () => {
  let writes = 0;
  const current = { rev: 1, base: initial, draft: { ...readDraft(initial), hypothesis: 'other-tab' }, review: false };
  const disk = {
    read: async () => undefined,
    write: async () => {
      writes++;
      return { ok: false, current };
    },
  };
  const s = new DraftSession({ readNote: async () => initial }, 'k', disk);
  await s.open(initial.path);
  s.edit('hypothesis', 'mine');
  await s.persisted();
  assert.equal(writes, 2);
  assert.equal(s.get().diskState, 'read_failed');
  assert.equal(s.get().storageError, true);
});

test('retrying a failed decision clears review flag, deletes disk record, and avoids spurious conflicts', async () => {
  const disk = localDisk();
  let failOnce = true;
  let current = initial;
  const api = {
    readNote: async () => current,
    updateIdea: async ({ patch, body }) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('temporary 500');
      }
      current = {
        ...current,
        hash: 'h-done',
        frontmatter: { ...current.frontmatter, ...patch },
        text: body !== undefined ? `---\nid: i1\ntitle: ${patch.title ?? current.frontmatter.title}\nstatus: ${patch.status ?? 'doing'}\n---\n${body}` : current.text,
      };
      return current;
    },
    writeNote: async () => current,
  };
  const s = new DraftSession(api, 'k', disk);
  await s.open(initial.path);
  assert.equal(await s.flush('done'), 'failed');
  await s.persisted();
  assert.equal((await disk.read('k')).review, true);

  // Retry succeeds -> review flag cleared, IDB record deleted, re-open stays clean.
  assert.equal(await s.flush('done'), 'committed');
  await s.persisted();
  assert.equal(await disk.read('k'), undefined);
  await s.open(initial.path);
  assert.equal(s.get().conflict, null);
  assert.equal(s.get().error, null);
});

test('resolve is blocked while diskState is read_failed so recoveredDrafts cannot be silently lost', async () => {
  const disk = localDisk();
  const baseDraft = readDraft(initial);
  await disk.write('k', {
    base: initial,
    draft: { ...baseDraft, hypothesis: 'local-b' },
    review: false,
    unresolved: { fields: ['hypothesis'], recovered: [{ ...baseDraft, hypothesis: 'local-a' }] },
  });
  let failWrites = false;
  const wrappedDisk = {
    read: key => disk.read(key),
    write: async (key, value, expectedRev) => {
      if (failWrites) {
        return { ok: false, current: { rev: 99, base: initial, draft: baseDraft, review: false } };
      }
      return disk.write(key, value, expectedRev);
    },
  };
  const s = new DraftSession({ readNote: async () => initial }, 'k', wrappedDisk);
  await s.open(initial.path);
  assert.ok(s.get().conflict);
  assert.equal(s.get().recoveredDrafts.length, 1);

  failWrites = true;
  s.edit('hypothesis', 'local-c');
  await s.persisted();
  assert.equal(s.get().diskState, 'read_failed');

  assert.equal(await s.resolve('local'), 'failed');
  assert.equal(await s.resolve('remote'), 'failed');
  assert.ok(s.get().conflict);
  assert.equal(s.get().recoveredDrafts.length, 1);
});

test('resolve(remote) fetches latest server revision when server advanced while conflict banner was open', async () => {
  const disk = localDisk();
  const h2 = { ...initial, hash: 'h2', frontmatter: { ...initial.frontmatter, hypothesis: 'server-v2' } };
  const h3 = { ...initial, hash: 'h3', frontmatter: { ...initial.frontmatter, hypothesis: 'server-v3' } };
  let serverFile = initial;
  const api = {
    readNote: async () => serverFile,
    updateIdea: async () => {
      const err = new Error('conflict');
      err.status = 409;
      throw err;
    },
    writeNote: async () => serverFile,
  };
  const s = new DraftSession(api, 'k', disk);
  await s.open(initial.path);
  s.edit('hypothesis', 'local-edit');
  serverFile = h2;
  assert.equal(await s.flush(), 'conflict');
  assert.equal(s.get().conflict.hash, 'h2');

  // Server advances to h3 while conflict banner is open
  serverFile = h3;
  assert.equal(await s.resolve('remote'), 'committed');
  assert.equal(s.get().file.hash, 'h3');
  assert.equal(s.get().draft.hypothesis, 'server-v3');
});

test('IdeaDraftStore.hydrateTabDrafts surfaces persisted drafts on reload and tracks pendingWork', async () => {
  const { IdeaDraftStore } = require('../.test-build/lib/draftDisk.js');
  const records = new Map();
  const key = JSON.stringify(['scope-1', 'p1', 'i1', initial.path]);
  records.set(key, {
    rev: 0,
    base: initial,
    draft: { ...readDraft(initial), hypothesis: 'unsaved-before-reload' },
    review: true,
  });
  const backingDisk = {
    read: async k => records.get(k),
    write: async (k, v) => {
      if (!v) { records.delete(k); return { ok: true, rev: -1 }; }
      const rev = (records.get(k)?.rev ?? -1) + 1;
      records.set(k, { ...v, rev });
      return { ok: true, rev };
    },
    list: async () => [...records.entries()].map(([k, record]) => ({ key: k, record })),
  };
  const api = {
    readNote: async () => initial,
    updateIdea: async () => initial,
    writeNote: async () => initial,
  };
  const store = new IdeaDraftStore(api, backingDisk);
  await store.hydrateTabDrafts();
  // Let session.open settle
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(store.getAlerts().length, 1);
  assert.equal(store.getAlerts()[0].get().draft.hypothesis, 'unsaved-before-reload');
  assert.equal(store.hasPendingWork(), true);
});
