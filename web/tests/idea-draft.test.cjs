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
