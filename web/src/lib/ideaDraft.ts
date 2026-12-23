import type { Api, IdeaStatus, IdeaUpdateRequest, NoteFile } from './api';
import { replaceNoteBody, splitFrontmatter } from './boards';

export interface IdeaDraft {
  title: string;
  hypothesis: string;
  conclusion: string;
  body: string;
}

const FIELDS = ['title', 'hypothesis', 'conclusion', 'body'] as const;
export type DraftField = typeof FIELDS[number];
type Client = Pick<Api, 'readNote' | 'updateIdea' | 'writeNote'>;

export function readDraft(file: NoteFile): IdeaDraft {
  const { title, hypothesis, conclusion } = file.frontmatter;
  return {
    title: typeof title === 'string' ? title : '',
    hypothesis: typeof hypothesis === 'string' ? hypothesis : '',
    conclusion: typeof conclusion === 'string' ? conclusion : '',
    body: splitFrontmatter(file.text).body,
  };
}

// Serialize writes for a single card. Because edits replace the draft object,
// typing while a request is in flight is preserved and flushed on the next turn.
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
    if (!file.hash) throw new Error('Missing card revision');
    if (!sent.title.trim()) throw new Error('A title is required.');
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
    for (const field of FIELDS) {
      if (latest[field] !== sent[field]) saved[field] = latest[field];
    }
    acknowledge(file, saved);
    if (latest === sent) return;
  }
}

export interface DraftState {
  file: NoteFile | null;
  draft: IdeaDraft;
  saving: boolean;
  decisionInFlight: boolean;
  error: string | null;
  conflict: NoteFile | null;
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));
const isConflictError = (err: unknown) => (err as { status?: number } | null)?.status === 409;

export class DraftSession {
  private state: DraftState = {
    file: null,
    draft: { title: '', hypothesis: '', conclusion: '', body: '' },
    saving: false,
    decisionInFlight: false,
    error: null,
    conflict: null,
  };
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setTimeout>;
  private openGen = 0;
  private inFlight?: Promise<boolean>;
  private resolvingRemote = false;

  constructor(
    private api: Client,
    private opts: { onSaved?: (file: NoteFile) => void } = {},
  ) {}

  get = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(changes: Partial<DraftState>) {
    this.state = { ...this.state, ...changes };
    this.listeners.forEach(fn => fn());
  }

  get dirty(): boolean {
    const { file, draft } = this.state;
    if (!file) return false;
    const base = readDraft(file);
    return FIELDS.some(k => (k === 'title' ? draft[k].trim() : draft[k]) !== base[k]);
  }

  dispose() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  async open(path: string) {
    if (this.inFlight || this.state.decisionInFlight || this.state.conflict || this.dirty) return;
    const gen = ++this.openGen;
    try {
      const remote = await this.api.readNote(path);
      if (gen !== this.openGen) return;
      if (this.inFlight || this.state.decisionInFlight || this.state.conflict || this.dirty) return;
      this.update({ file: remote, draft: readDraft(remote), error: null });
    } catch (err) {
      if (gen === this.openGen) {
        this.update({ error: errorMessage(err) });
      }
    }
  }

  edit(key: DraftField, value: string): boolean {
    if (this.state.decisionInFlight || this.resolvingRemote) return false;
    this.update({ draft: { ...this.state.draft, [key]: value }, error: null });
    clearTimeout(this.timer);
    if (!this.state.conflict && !this.inFlight) {
      this.timer = setTimeout(() => void this.flush(), 1200);
    }
    return true;
  }

  async flush(status?: IdeaStatus): Promise<boolean> {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.state.file || this.state.conflict || this.state.decisionInFlight) return false;

    if (status) {
      this.update({ decisionInFlight: true, saving: true, error: null });
      try {
        if (this.inFlight) {
          const prevOk = await this.inFlight;
          if (!prevOk || !this.state.file || this.state.conflict) return false;
        }
        const current = this.state.file;
        const reviewed = this.state.draft;
        await saveDraft(
          this.api,
          current,
          () => reviewed,
          (file, draft) => {
            this.update({ file, draft: this.state.draft === reviewed ? draft : this.state.draft });
            this.opts.onSaved?.(file);
          },
          status,
        );
        return true;
      } catch (err) {
        return await this.handleSaveError(err);
      } finally {
        this.update({ decisionInFlight: false, saving: false });
      }
    }

    if (this.inFlight) return this.inFlight;
    if (!this.dirty) return true;

    const run = (async () => {
      this.update({ saving: true, error: null });
      try {
        await saveDraft(
          this.api,
          this.state.file!,
          () => this.state.draft,
          (file, draft) => {
            this.update({ file, draft });
            this.opts.onSaved?.(file);
          },
        );
        return true;
      } catch (err) {
        return await this.handleSaveError(err);
      } finally {
        this.inFlight = undefined;
        if (!this.state.decisionInFlight) {
          this.update({ saving: false });
        }
      }
    })();
    this.inFlight = run;
    return run;
  }

  async resolve(choice: 'local' | 'remote'): Promise<boolean> {
    const { conflict } = this.state;
    if (!conflict || this.state.saving || this.state.decisionInFlight) return false;
    if (choice === 'remote') {
      this.resolvingRemote = true;
      this.update({ saving: true, error: null });
      try {
        let latest = conflict;
        try {
          latest = await this.api.readNote(conflict.path);
        } catch {
          // Fall back to the conflict snapshot if the server is temporarily unreachable.
        }
        if (this.state.conflict !== conflict) return false;
        this.update({ file: latest, draft: readDraft(latest), conflict: null, error: null });
        return true;
      } finally {
        this.resolvingRemote = false;
        this.update({ saving: false });
      }
    }
    this.update({ file: conflict, conflict: null, error: null });
    return this.flush();
  }

  private async handleSaveError(err: unknown): Promise<boolean> {
    const file = this.state.file;
    if (isConflictError(err) && file) {
      try {
        const remote = await this.api.readNote(file.path);
        this.update({ conflict: remote, error: null });
      } catch (readErr) {
        this.update({ error: errorMessage(readErr) });
      }
      return false;
    }
    this.update({ error: errorMessage(err) });
    return false;
  }
}
