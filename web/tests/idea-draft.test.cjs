const test = require('node:test');
const assert = require('node:assert/strict');
const { DraftSession, readDraft, saveDraft } = require('../.test-build/lib/ideaDraft.js');

const initial = {
  path: 'card.md',
  hash: 'a',
  text: '---\ntitle: Idea\n---\nnotes',
  frontmatter: { id: 'card-1', title: 'Idea', hypothesis: 'A', conclusion: '', status: 'doing' },
};

test('saveDraft serializes in-flight typing and commits properties and Markdown atomically', async () => {
  let draft = { ...readDraft(initial), hypothesis: 'B' };
  let file = initial;
  const requests = [];
  const api = {
    async updateIdea(request) {
      requests.push(request);
      return {
        ...file,
        hash: requests.length === 1 ? 'b' : 'c',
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

test('saveDraft leaves pending edits intact on conflict and never retries with force', async () => {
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

test('DraftSession surfaces 409 conflicts cleanly and supports reload or overwrite without force', async () => {
  let remote = initial;
  const requests = [];
  const api = {
    readNote: async () => remote,
    updateIdea: async req => {
      requests.push(req);
      if (req.expected_hash !== remote.hash) {
        throw Object.assign(new Error('changed'), { status: 409 });
      }
      remote = { ...remote, hash: 'c', frontmatter: { ...remote.frontmatter, ...req.patch } };
      return remote;
    },
  };
  const session = new DraftSession(api);
  await session.open(initial.path);
  session.edit('hypothesis', 'mine');
  remote = { ...initial, hash: 'b', frontmatter: { ...initial.frontmatter, hypothesis: 'theirs' } };

  assert.equal(await session.flush(), false);
  assert.equal(session.get().draft.hypothesis, 'mine');
  assert.equal(session.get().conflict.hash, 'b');
  assert.equal(session.get().conflict.frontmatter.hypothesis, 'theirs');

  // Subsequent flush while unresolved is a no-op
  assert.equal(await session.flush(), false);
  assert.equal(requests.length, 1);

  // Explicit overwrite adopts latest remote hash without force
  assert.equal(await session.resolve('local'), true);
  assert.equal(requests[1].expected_hash, 'b');
  assert.deepEqual(requests[1].patch, { hypothesis: 'mine' });
  assert.ok(requests.every(r => !r.force));
  assert.equal(session.get().conflict, null);
  assert.equal(session.get().file.hash, 'c');

  // Explicit reload discards local edits and fetches latest remote
  session.edit('conclusion', 'temporary');
  remote = { ...remote, hash: 'd', frontmatter: { ...remote.frontmatter, conclusion: 'server conclusion' } };
  assert.equal(await session.flush(), false);
  assert.equal(await session.resolve('remote'), true);
  assert.equal(session.get().draft.conclusion, 'server conclusion');
  assert.equal(session.get().file.hash, 'd');
  session.dispose();
});

test('DraftSession never replays review decisions on 409 and locks edits while decision is in flight', async () => {
  let remote = initial;
  let releaseSave;
  const requests = [];
  const api = {
    readNote: async () => remote,
    updateIdea: async req => {
      requests.push(req);
      if (requests.length === 1) {
        await new Promise(resolve => { releaseSave = resolve; });
        throw Object.assign(new Error('changed'), { status: 409 });
      }
      remote = { ...remote, hash: 'c', frontmatter: { ...remote.frontmatter, ...req.patch } };
      return remote;
    },
  };

  const session = new DraftSession(api);
  await session.open(initial.path);
  session.edit('conclusion', 'Looks good');
  remote = { ...initial, hash: 'b', frontmatter: { ...initial.frontmatter, conclusion: 'Agent updated evidence' } };

  const deciding = session.flush('done');
  assert.equal(session.get().decisionInFlight, true);
  // Edits and duplicate decisions are rejected while decision is in flight
  assert.equal(session.edit('conclusion', 'Sneaky edit'), false);
  assert.equal(await session.flush('dropped'), false);

  releaseSave();
  assert.equal(await deciding, false);
  assert.equal(session.get().decisionInFlight, false);
  assert.equal(session.get().conflict.hash, 'b');
  assert.equal(session.get().draft.conclusion, 'Looks good');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].patch.status, 'done');
  session.dispose();
});

test('DraftSession queues a review decision behind an in-flight autosave and commits once clear', async () => {
  let remote = initial;
  let releaseAutosave;
  const requests = [];
  const api = {
    readNote: async () => remote,
    updateIdea: async req => {
      requests.push(req);
      if (requests.length === 1) {
        await new Promise(resolve => { releaseAutosave = resolve; });
      }
      remote = {
        ...remote,
        hash: requests.length === 1 ? 'b' : 'c',
        frontmatter: { ...remote.frontmatter, ...req.patch },
      };
      return remote;
    },
  };

  const session = new DraftSession(api);
  await session.open(initial.path);
  session.edit('conclusion', 'Verified delta');

  const autosave = session.flush();
  const decide = session.flush('done');
  assert.equal(session.get().decisionInFlight, true);

  releaseAutosave();
  assert.equal(await autosave, true);
  assert.equal(await decide, true);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], { path: 'card.md', expected_hash: 'a', patch: { conclusion: 'Verified delta' } });
  assert.deepEqual(requests[1], { path: 'card.md', expected_hash: 'b', patch: { status: 'done' } });
  assert.equal(session.get().file.hash, 'c');
  session.dispose();
});

test('DraftSession preserves dirty draft across background open refreshes and network errors', async () => {
  let remote = initial;
  let failWrites = true;
  const api = {
    readNote: async () => remote,
    updateIdea: async req => {
      if (failWrites) throw new Error('offline');
      remote = { ...remote, hash: 'b', frontmatter: { ...remote.frontmatter, ...req.patch } };
      return remote;
    },
  };

  const session = new DraftSession(api);
  await session.open(initial.path);
  session.edit('hypothesis', 'Unsaved hypothesis');

  // Background refresh does not clobber dirty local edits
  remote = { ...initial, hash: 'remote-refresh', frontmatter: { ...initial.frontmatter, hypothesis: 'Server edit' } };
  await session.open(initial.path);
  assert.equal(session.get().draft.hypothesis, 'Unsaved hypothesis');

  // Network error keeps draft intact for subsequent retry
  assert.equal(await session.flush(), false);
  assert.match(session.get().error, /offline/);
  assert.equal(session.get().draft.hypothesis, 'Unsaved hypothesis');

  failWrites = false;
  assert.equal(await session.flush(), true);
  assert.equal(session.get().error, null);
  assert.equal(session.get().file.hash, 'b');
  session.dispose();
});

test('DraftSession notifies onSaved and guards resolve(remote) against concurrent edits/resolves', async () => {
  let remote = initial;
  let releaseRemoteRead;
  let readCount = 0;
  const savedHashes = [];
  const api = {
    readNote: async () => {
      readCount += 1;
      if (readCount === 3) {
        await new Promise(resolve => { releaseRemoteRead = resolve; });
      }
      return remote;
    },
    updateIdea: async req => {
      if (req.expected_hash !== remote.hash) {
        throw Object.assign(new Error('changed'), { status: 409 });
      }
      remote = { ...remote, hash: 'saved-1', frontmatter: { ...remote.frontmatter, ...req.patch } };
      return remote;
    },
  };

  const session = new DraftSession(api, { onSaved: file => savedHashes.push(file.hash) });
  await session.open(initial.path);
  session.edit('hypothesis', 'v1');
  assert.equal(await session.flush(), true);
  assert.deepEqual(savedHashes, ['saved-1']);

  // Trigger 409 conflict
  session.edit('hypothesis', 'local-v2');
  remote = { ...remote, hash: 'remote-v2', frontmatter: { ...remote.frontmatter, hypothesis: 'server-v2' } };
  assert.equal(await session.flush(), false);
  assert.equal(session.get().conflict.hash, 'remote-v2');

  // While resolve('remote') is fetching latest remote, saving=true blocks concurrent edit and resolve('local')
  remote = { ...remote, hash: 'remote-v3', frontmatter: { ...remote.frontmatter, hypothesis: 'server-v3' } };
  const resolving = session.resolve('remote');
  assert.equal(session.get().saving, true);
  assert.equal(session.edit('hypothesis', 'race-edit'), false);
  assert.equal(await session.resolve('local'), false);

  releaseRemoteRead();
  assert.equal(await resolving, true);
  assert.equal(session.get().saving, false);
  assert.equal(session.get().conflict, null);
  assert.equal(session.get().draft.hypothesis, 'server-v3');
  session.dispose();
});
