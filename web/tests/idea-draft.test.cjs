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
