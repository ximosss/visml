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

// One queue per card session. Edits replace the draft object, so an older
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
    if (!file.hash) throw new Error("Missing card revision");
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
    for (const field of ['title', 'hypothesis', 'conclusion', 'body'] as const) {
      if (latest[field] !== sent[field]) saved[field] = latest[field];
    }
    acknowledge(file, saved);
    if (latest === sent) return;
  }
}

const fields = ['title', 'hypothesis', 'conclusion', 'body'] as const;
type Field = typeof fields[number];
type Client = Pick<Api, 'readNote' | 'updateIdea' | 'writeNote'>;
type Recovery = { base: NoteFile; draft: IdeaDraft; review: boolean };
export interface DraftDisk {
  read(key: string): Promise<Recovery | undefined>;
  write(key: string, value?: Recovery): Promise<void>;
}

// Treat a change as a single contiguous line splice. Ambiguous or overlapping
// edits stay in conflict, including two insertions at the same boundary.
function mergeBody(base: string, mine: string, theirs: string) {
  const lines = base.split('\n');
  function splice(text: string) {
    const next = text.split('\n');
    let start = 0, end = lines.length, stop = next.length;
    while (start < end && start < stop && lines[start] === next[start]) start++;
    while (start < end && start < stop && lines[end - 1] === next[stop - 1]) { end--; stop--; }
    return { start, end, insert: next.slice(start, stop) };
  }
  const [a, b] = [splice(mine), splice(theirs)].sort((x, y) => x.start - y.start);
  if (a.end > b.start || a.start === b.start) return null;
  return [...lines.slice(0, a.start), ...a.insert, ...lines.slice(a.end, b.start),
    ...b.insert, ...lines.slice(b.end)].join('\n');
}

export function mergeDrafts(base: IdeaDraft, local: IdeaDraft, remote: IdeaDraft) {
  const draft = { ...local };
  const conflicts: Field[] = [];
  for (const key of fields) {
    if (local[key] === base[key]) draft[key] = remote[key];
    else if (remote[key] !== base[key] && remote[key] !== local[key]) {
      const merged = key === 'body' ? mergeBody(base.body, local.body, remote.body) : null;
      if (merged === null) conflicts.push(key);
      else draft[key] = merged;
    }
  }
  return { draft, conflicts };
}

interface State {
  file: NoteFile | null;
  draft: IdeaDraft;
  saving: boolean;
  error: string | null;
  conflict: NoteFile | null;
  conflicts: Field[];
  storageError: boolean;
}
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

export class DraftSession {
  private state: State = {
    file: null, draft: { title: '', hypothesis: '', conclusion: '', body: '' },
    saving: false, error: null, conflict: null, conflicts: [], storageError: false,
  };
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setTimeout>;
  private version = 0;
  private pending?: Promise<void>;
  private writes = Promise.resolve();
  private review = false;
  project: string | null = null;

  constructor(private api: Client, readonly key: string, private disk: DraftDisk) {}

  get = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private update(changes: Partial<State>) {
    this.state = { ...this.state, ...changes };
    this.version++;
    this.listeners.forEach(fn => fn());
  }
  get dirty() {
    const { file, draft } = this.state;
    if (!file) return false;
    const base = readDraft(file);
    return fields.some(k => (k === 'title' ? draft[k].trim() : draft[k]) !== base[k]);
  }
  persisted = () => this.writes;
  private persist() {
    const { file, draft, conflict } = this.state;
    const record = file && (this.dirty || conflict || this.review)
      ? { base: file, draft, review: this.review } : undefined;
    this.writes = this.writes.then(() => this.disk.write(this.key, record))
      .catch(() => { this.update({ storageError: true }); });
  }

  async open(path: string) {
    if (this.pending || this.state.conflict) return;
    const generation = ++this.version;
    try {
      const recovered = this.state.file ? undefined : await this.disk.read(this.key)
        .catch(() => { this.state = { ...this.state, storageError: true }; return undefined; });
      if (generation !== this.version) return;
      if (recovered) {
        this.review = recovered.review;
        this.state = { ...this.state, file: recovered.base, draft: recovered.draft };
      }
      const remote = await this.api.readNote(path);
      if (generation !== this.version) return;
      if (this.state.file && (this.dirty || this.review)) {
        this.rebase(remote);
      } else {
        this.update({ file: remote, draft: readDraft(remote), error: null });
      }
    } catch (e) {
      if (generation === this.version) this.update({ error: message(e) });
    }
  }

  edit(key: Field, value: string) {
    this.update({ draft: { ...this.state.draft, [key]: value } });
    this.persist();
    clearTimeout(this.timer);
    if (!this.state.conflict && !this.pending) this.timer = setTimeout(() => void this.flush(), 1200);
  }

  private rebase(remote: NoteFile) {
    const { file, draft } = this.state;
    if (!file || file.frontmatter.id !== remote.frontmatter.id)
      throw new Error('Card identity changed. Recover the local draft before continuing.');
    const merged = mergeDrafts(readDraft(file), draft, readDraft(remote));
    const blocked = this.review || merged.conflicts.length > 0;
    this.update({
      file: blocked ? file : remote, draft: merged.draft, error: null,
      conflict: blocked ? remote : null, conflicts: merged.conflicts,
    });
    this.persist();
    return !blocked;
  }

  async resolve(choice: 'local' | 'remote') {
    const { conflict, draft } = this.state;
    if (!conflict || this.pending) return;
    this.review = false;
    this.update({ file: conflict, draft: choice === 'local' ? draft : readDraft(conflict),
      conflict: null, conflicts: [], error: null });
    this.persist();
    if (choice === 'local') await this.flush();
  }

  flush(status?: IdeaStatus): Promise<void> {
    clearTimeout(this.timer);
    if (this.pending) {
      if (!status) return this.pending;
      return this.pending.then(() => {
        if (!this.state.error && !this.state.conflict) return this.flush(status);
      });
    }
    if (!this.state.file || this.state.conflict || (!this.dirty && !status)) return Promise.resolve();
    this.update({ saving: true, error: null });
    this.pending = this.save(status).catch(e => this.update({ error: message(e) })).finally(() => {
      this.pending = undefined;
      this.update({ saving: false });
    });
    return this.pending;
  }

  private async save(status?: IdeaStatus) {
    for (let attempt = 0; ; attempt++) {
      const file = this.state.file!;
      try {
        await saveDraft(this.api, file, () => this.state.draft, (next, draft) => {
          this.update({ file: next, draft });
          this.persist();
          status = undefined;
        }, status);
        return;
      } catch (e) {
        if ((e as { status?: number })?.status !== 409 || attempt > 0) throw e;
        // A decision must not be replayed after evidence changed.
        this.review = status === 'done' || status === 'dropped';
        this.persist();
        const remote = await this.api.readNote(this.state.file!.path);
        if (!this.rebase(remote)) return;
      }
    }
  }
}
