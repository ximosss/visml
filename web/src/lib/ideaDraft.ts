import type { Api, IdeaStatus, IdeaUpdateRequest, NoteFile } from './api';
import { replaceNoteBody, splitFrontmatter } from './boards';

export interface IdeaDraft {
  title: string;
  hypothesis: string;
  conclusion: string;
  body: string;
}

export function readDraft(file: NoteFile): IdeaDraft {
  const { title, hypothesis, conclusion } = file.frontmatter;
  return {
    title: typeof title === 'string' ? title : '',
    hypothesis: typeof hypothesis === 'string' ? hypothesis : '',
    conclusion: typeof conclusion === 'string' ? conclusion : '',
    body: splitFrontmatter(file.text).body,
  };
}

// One queue per mounted card. Edits replace the draft object, so an older
// response can advance the CAS hash without overwriting newer input.
export async function saveDraft(
  api: Pick<Api, 'updateIdea' | 'writeNote'>,
  initial: NoteFile,
  getDraft: () => IdeaDraft,
  acknowledge: (file: NoteFile, draft: IdeaDraft) => void,
  status?: IdeaStatus,
) {
  let file = initial;
  for (;;) {
    const sent = getDraft();
    const base = readDraft(file);
    const patch: IdeaUpdateRequest['patch'] = {};
    if (sent.title.trim() && sent.title.trim() !== base.title) patch.title = sent.title.trim();
    if (sent.hypothesis !== base.hypothesis) patch.hypothesis = sent.hypothesis;
    if (sent.conclusion !== base.conclusion) patch.conclusion = sent.conclusion;
    if (status) patch.status = status;
    const bodyChanged = sent.body !== base.body;
    if (Object.keys(patch).length) {
      file = await api.updateIdea({
        path: file.path, expected_hash: file.hash, patch,
        ...(bodyChanged ? { body: sent.body } : {}),
      });
    } else if (bodyChanged) {
      file = await api.writeNote(file.path, replaceNoteBody(file.text, sent.body), file.hash);
    } else {
      return;
    }
    status = undefined;
    const latest = getDraft();
    const saved = readDraft(file);
    for (const field of ['title', 'hypothesis', 'conclusion', 'body'] as const) {
      if (latest[field] !== sent[field]) saved[field] = latest[field];
    }
    acknowledge(file, saved);
    if (latest === sent) return;
  }
}
