const test = require('node:test');
const assert = require('node:assert/strict');
const { NoteDraftSession, readNoteBody } = require('../.test-build/lib/noteDraft.js');

const initial = {
  path: 'projects/demo/cards/idea-1.md',
  hash: 'h1',
  text: '---\nid: idea-1\nproject: demo\nstatus: idea\ngroups: []\n---\n\n# Body\n\nHello',
  frontmatter: { id: 'idea-1', project: 'demo', status: 'idea', groups: [] },
  body: '\n# Body\n\nHello',
  parse_error: null,
};

test('NoteDraftSession edits body only and preserves YAML frontmatter across serialized writes', async () => {
  let remote = initial;
  const writes = [];
  let releaseFirst;
  const api = {
    async readNote() {
      return remote;
    },
    async writeNote(path, text, expectedHash) {
      writes.push({ path, text, expectedHash });
      if (writes.length === 1) {
        await new Promise(resolve => { releaseFirst = resolve; });
      }
      remote = {
        ...remote,
        hash: writes.length === 1 ? 'h2' : 'h3',
        text,
      };
      return remote;
    },
  };

  const session = new NoteDraftSession(api, { debounceMs: 5000 });
  await session.open(initial.path);
  assert.equal(session.get().body, '# Body\n\nHello');
  assert.equal(session.get().body, readNoteBody(initial));
  assert.equal(session.get().body.includes('id: idea-1'), false);

  session.edit('# Body\n\nFirst edit');
  const flushing = session.flush();
  // User keeps typing while the first write is still in flight
  session.edit('# Body\n\nSecond edit');
  releaseFirst();
  assert.equal(await flushing, true);

  assert.equal(writes.length, 2);
  assert.equal(writes[0].expectedHash, 'h1');
  assert.equal(writes[0].text, '---\nid: idea-1\nproject: demo\nstatus: idea\ngroups: []\n---\n\n# Body\n\nFirst edit');
  assert.equal(writes[1].expectedHash, 'h2');
  assert.equal(writes[1].text, '---\nid: idea-1\nproject: demo\nstatus: idea\ngroups: []\n---\n\n# Body\n\nSecond edit');
  assert.equal(session.get().body, '# Body\n\nSecond edit');
  assert.equal(session.dirty, false);
  session.dispose();
});

test('NoteDraftSession surfaces HTTP 409 conflict without losing draft and supports overwrite or reload', async () => {
  let remote = initial;
  const writes = [];
  const api = {
    async readNote() {
      return remote;
    },
    async writeNote(path, text, expectedHash) {
      writes.push({ path, text, expectedHash });
      if (expectedHash !== remote.hash) {
        throw Object.assign(new Error('409 Conflict'), { status: 409 });
      }
      remote = { ...remote, hash: 'h3', text };
      return remote;
    },
  };

  const session = new NoteDraftSession(api, { debounceMs: 5000 });
  await session.open(initial.path);
  session.edit('My local body');
  // Simulate concurrent agent update changing frontmatter status & remote body
  remote = {
    ...initial,
    hash: 'h2',
    text: '---\nid: idea-1\nproject: demo\nstatus: done\ngroups: []\n---\n\nAgent body',
    frontmatter: { ...initial.frontmatter, status: 'done' },
  };

  assert.equal(await session.flush(), false);
  assert.equal(session.get().conflict.hash, 'h2');
  assert.equal(session.get().body, 'My local body');

  // Overwrite adopts latest remote hash & frontmatter while writing local body
  assert.equal(await session.resolve('local'), true);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].expectedHash, 'h2');
  assert.equal(writes[1].text, '---\nid: idea-1\nproject: demo\nstatus: done\ngroups: []\n---\n\nMy local body');
  assert.equal(session.get().conflict, null);
  assert.equal(session.get().file.hash, 'h3');

  // Reload discards local draft and adopts latest remote body
  session.edit('Temporary draft');
  remote = { ...remote, hash: 'h4', text: '---\nid: idea-1\nproject: demo\nstatus: done\ngroups: []\n---\n\nRemote latest' };
  assert.equal(await session.flush(), false);
  assert.equal(await session.resolve('remote'), true);
  assert.equal(session.get().body, 'Remote latest');
  assert.equal(session.get().file.hash, 'h4');
  session.dispose();
});

test('NoteDraftSession preserves dirty body across background refreshes', async () => {
  let remote = initial;
  const api = {
    async readNote() {
      return remote;
    },
    async writeNote(path, text) {
      remote = { ...remote, hash: 'h-saved', text };
      return remote;
    },
  };

  const session = new NoteDraftSession(api, { debounceMs: 5000 });
  await session.open(initial.path);
  session.edit('\nUnsaved typing');

  remote = { ...initial, hash: 'h-bg', text: '---\nid: idea-1\n---\n\nBackground content' };
  await session.open(initial.path);
  assert.equal(session.get().body, '\nUnsaved typing');
  session.dispose();
});

test('NoteDraftSession strips single separator newline after frontmatter so empty cards show placeholder and round-trip cleanly', async () => {
  let remote = {
    path: 'projects/demo/cards/empty.md',
    hash: 'e1',
    text: '---\nid: idea-empty\nproject: demo\nstatus: idea\n---\n\n',
    frontmatter: { id: 'idea-empty', project: 'demo', status: 'idea' },
    body: '',
    parse_error: null,
  };
  let written = null;
  const api = {
    async readNote() {
      return remote;
    },
    async writeNote(_path, text) {
      written = text;
      remote = { ...remote, hash: 'e2', text };
      return remote;
    },
  };

  const session = new NoteDraftSession(api, { debounceMs: 5000 });
  await session.open(remote.path);
  assert.equal(session.get().body, '');
  session.edit('First line');
  assert.equal(await session.flush(), true);
  assert.equal(written, '---\nid: idea-empty\nproject: demo\nstatus: idea\n---\n\nFirst line');
  session.dispose();
});

test('NoteDraftSession isolates in-flight flush across note switches, resets saving, and awaits prior flush on revisit', async () => {
  const store = new Map([
    ['projects/demo/notes/a.md', {
      path: 'projects/demo/notes/a.md',
      hash: 'a1',
      text: '---\nproject: demo\n---\n\nNote A',
      frontmatter: { project: 'demo' },
      body: 'Note A',
      parse_error: null,
    }],
    ['projects/demo/notes/b.md', {
      path: 'projects/demo/notes/b.md',
      hash: 'b1',
      text: '---\nproject: demo\n---\n\nNote B',
      frontmatter: { project: 'demo' },
      body: 'Note B',
      parse_error: null,
    }],
  ]);
  let releaseWriteA;
  const writes = [];
  const api = {
    async readNote(path) {
      return store.get(path);
    },
    async writeNote(path, text, expectedHash) {
      writes.push({ path, text, expectedHash });
      if (path === 'projects/demo/notes/a.md') {
        await new Promise(resolve => { releaseWriteA = resolve; });
      }
      const next = { ...store.get(path), hash: `${expectedHash}-next`, text };
      store.set(path, next);
      return next;
    },
  };

  const session = new NoteDraftSession(api, { debounceMs: 25 });
  await session.open('projects/demo/notes/a.md');
  session.edit('Note A edited');
  const flushingA = session.flush();
  assert.equal(session.get().saving, true);

  // Switch to Note B while Note A's write is still in flight
  await session.open('projects/demo/notes/b.md');
  assert.equal(session.get().saving, false);
  assert.equal(session.get().body, 'Note B');

  // Typing in Note B while Note A is still in flight must schedule autosave for B
  session.edit('Note B edited');
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(writes.some(w => w.path === 'projects/demo/notes/b.md' && w.text.endsWith('Note B edited')), true);
  assert.equal(session.get().saving, false);

  // Switch back to Note A while Note A's write is STILL in flight -> must wait for A's flush before reading
  const reopenA = session.open('projects/demo/notes/a.md');
  releaseWriteA();
  await flushingA;
  await reopenA;
  assert.equal(session.get().saving, false);
  assert.equal(session.get().body, 'Note A edited');
  assert.equal(session.get().file.hash, 'a1-next');
  session.dispose();
});

test('NoteDraftSession.resolve(remote) locks saving and blocks concurrent edits/overwrites', async () => {
  let remote = initial;
  let releaseRead;
  let readCalls = 0;
  const api = {
    async readNote() {
      readCalls += 1;
      if (readCalls === 3) {
        await new Promise(resolve => { releaseRead = resolve; });
      }
      return remote;
    },
    async writeNote() {
      throw Object.assign(new Error('409 Conflict'), { status: 409 });
    },
  };

  const session = new NoteDraftSession(api, { debounceMs: 5000 });
  await session.open(initial.path);
  session.edit('Local edit');
  remote = { ...initial, hash: 'h2', text: '---\nid: idea-1\n---\n\nServer v2' };
  assert.equal(await session.flush(), false);

  remote = { ...initial, hash: 'h3', text: '---\nid: idea-1\n---\n\nServer v3' };
  const resolving = session.resolve('remote');
  assert.equal(session.get().saving, true);
  session.edit('Sneaky edit');
  assert.equal(await session.resolve('local'), false);

  releaseRead();
  assert.equal(await resolving, true);
  assert.equal(session.get().saving, false);
  assert.equal(session.get().body, 'Server v3');
  session.dispose();
});
