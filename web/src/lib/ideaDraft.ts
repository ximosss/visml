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
    for (const field of ['title', 'hypothesis', 'conclusion', 'body'] as const) {
      if (latest[field] !== sent[field]) saved[field] = latest[field];
    }
    acknowledge(file, saved);
    if (latest === sent) return;
  }
}

const fields = ['title', 'hypothesis', 'conclusion', 'body'] as const;
export type DraftField = typeof fields[number];
type Client = Pick<Api, 'readNote' | 'updateIdea' | 'writeNote'>;

export interface DraftRecord {
  rev?: number;
  base: NoteFile;
  draft: IdeaDraft;
  review: boolean;
  editSeq?: number;
}

export type DiskWriteResult =
  | { ok: true; rev: number }
  | { ok: false; current: DraftRecord | undefined }
  | void;

export interface DraftDisk {
  read(key: string): Promise<DraftRecord | undefined>;
  write(key: string, value?: DraftRecord, expectedRev?: number): Promise<DiskWriteResult>;
}

export type DiskState =
  | 'unread'
  | 'reading'
  | 'confirmed_absent'
  | 'recovered'
  | 'read_failed'
  | 'conflict';

export type SaveOutcome =
  | 'committed'
  | 'needs_review'
  | 'conflict'
  | 'failed'
  | 'superseded'
  | 'noop';

export function isValidDraftRecord(value: unknown): value is DraftRecord {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  if (typeof r.review !== 'boolean') return false;
  if (!r.base || typeof r.base !== 'object') return false;
  const base = r.base as Record<string, unknown>;
  if (typeof base.path !== 'string' || typeof base.hash !== 'string' || typeof base.text !== 'string') return false;
  if (!base.frontmatter || typeof base.frontmatter !== 'object') return false;
  if (!r.draft || typeof r.draft !== 'object') return false;
  const d = r.draft as Record<string, unknown>;
  return fields.every(k => typeof d[k] === 'string');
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
  const conflicts: DraftField[] = [];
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

export interface DraftState {
  file: NoteFile | null;
  draft: IdeaDraft;
  saving: boolean;
  error: string | null;
  conflict: NoteFile | null;
  conflicts: DraftField[];
  recoveredDraft: IdeaDraft | null;
  storageError: boolean;
  diskState: DiskState;
  lastOutcome: SaveOutcome | null;
}

interface DecisionIntent {
  cardId: unknown;
  seenHash: string;
  seenStatus: unknown;
  seenEditSeq: number;
  seenExternalEpoch: number;
  targetStatus: IdeaStatus;
  waiters: Array<(outcome: SaveOutcome) => void>;
}

const MAX_AUTO_STORAGE_RETRIES = 3;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function draftsEqual(a: IdeaDraft, b: IdeaDraft): boolean {
  return fields.every(k => a[k] === b[k]);
}

function isQuotaOrPermissionError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : '';
  return name === 'QuotaExceededError';
}

export class DraftSession {
  private state: DraftState = {
    file: null,
    draft: { title: '', hypothesis: '', conclusion: '', body: '' },
    saving: false,
    error: null,
    conflict: null,
    conflicts: [],
    recoveredDraft: null,
    storageError: false,
    diskState: 'unread',
    lastOutcome: null,
  };
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setTimeout>;
  private version = 0;
  private editSeq = 0;
  private persistedSeq = 0;
  private externalEpoch = 0;
  private diskRev = -1;
  private storageFailures = 0;
  private outageBase: IdeaDraft | null = null;
  private running?: Promise<void>;
  private contentRequested = false;
  private contentWaiters: Array<(outcome: SaveOutcome) => void> = [];
  private pendingDecision: DecisionIntent | null = null;
  private writes = Promise.resolve();
  private review = false;

  // Metadata for safe recovery navigation (never coerced from non-string frontmatter).
  openedProject: string | null = null;
  ownerProject: string | null = null;
  cardPath: string | null = null;
  cardId: string | null = null;

  constructor(
    private api: Client,
    readonly key: string,
    private disk: DraftDisk,
    private legacyKey?: string,
  ) {}

  get = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private update(changes: Partial<DraftState>) {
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
  get hasUnpersistedEdits() {
    return this.dirty && (this.state.storageError || this.persistedSeq < this.editSeq);
  }
  persisted = () => this.writes;

  private canMutatePrimaryDisk(): boolean {
    return (
      this.state.diskState === 'confirmed_absent'
      || this.state.diskState === 'recovered'
      || this.state.diskState === 'conflict'
    );
  }

  private async readFromDisk(): Promise<{ ok: true; record: DraftRecord | undefined; fromLegacy: boolean } | { ok: false; err: unknown }> {
    try {
      const primary = await this.disk.read(this.key);
      if (primary !== undefined) {
        if (!isValidDraftRecord(primary)) {
          return { ok: false, err: new Error('Corrupt local draft record') };
        }
        return { ok: true, record: primary, fromLegacy: false };
      }
      if (this.legacyKey && this.legacyKey !== this.key) {
        const legacy = await this.disk.read(this.legacyKey);
        if (legacy !== undefined) {
          if (!isValidDraftRecord(legacy)) {
            return { ok: false, err: new Error('Corrupt legacy local draft record') };
          }
          return { ok: true, record: legacy, fromLegacy: true };
        }
      }
      return { ok: true, record: undefined, fromLegacy: false };
    } catch (err) {
      return { ok: false, err };
    }
  }

  private async writeDiskNow(seq: number): Promise<void> {
    if (!this.canMutatePrimaryDisk()) return;
    const { file, draft, conflict } = this.state;
    const shouldStore = Boolean(file && (this.dirty || conflict || this.review));
    const record: DraftRecord | undefined = shouldStore && file
      ? { rev: this.diskRev, base: file, draft, review: this.review, editSeq: this.editSeq }
      : undefined;
    try {
      const result = await this.disk.write(this.key, record, this.diskRev >= 0 ? this.diskRev : undefined);
      const casResult = result && typeof result === 'object' && 'ok' in result ? result : null;
      if (casResult && !casResult.ok) {
        // Concurrent write to the same disk key detected: reconcile instead of clobbering.
        if (casResult.current && isValidDraftRecord(casResult.current) && this.state.file) {
          this.diskRev = typeof casResult.current.rev === 'number' ? casResult.current.rev : 0;
          await this.reconcileWithDiskRecord(casResult.current, this.state.file, false);
        } else {
          this.update({ diskState: 'read_failed', storageError: true });
        }
        return;
      }
      if (casResult && casResult.ok) {
        this.diskRev = casResult.rev;
      } else if (!record) {
        this.diskRev = -1;
      }
      this.persistedSeq = Math.max(this.persistedSeq, seq);
      this.storageFailures = 0;
      if (this.state.storageError && this.persistedSeq >= this.editSeq) {
        this.update({ storageError: false });
      }
    } catch (err) {
      this.storageFailures = isQuotaOrPermissionError(err)
        ? MAX_AUTO_STORAGE_RETRIES
        : this.storageFailures + 1;
      this.update({ storageError: true });
    }
  }

  private persist() {
    // Hard invariant: never overwrite or delete the primary disk record while its
    // prior state has not been verified by a successful read.
    if (!this.canMutatePrimaryDisk()) return;
    const seq = this.editSeq;
    this.writes = this.writes.then(() => this.writeDiskNow(seq));
  }

  private async reconcileWithDiskRecord(rec: DraftRecord, remote: NoteFile, migrateFromLegacy: boolean) {
    if (rec.base.frontmatter.id !== remote.frontmatter.id) {
      this.update({
        diskState: 'read_failed',
        storageError: true,
        error: 'Card identity changed. Recover the local draft before continuing.',
      });
      return;
    }
    const remoteDraft = readDraft(remote);
    const diskRebased = mergeDrafts(readDraft(rec.base), rec.draft, remoteDraft);
    const displayBase = this.outageBase ?? remoteDraft;
    const hasOutageEdits = !draftsEqual(this.state.draft, displayBase);

    let finalDraft = diskRebased.draft;
    let conflicts: DraftField[] = [...diskRebased.conflicts];
    let recoveredDraft: IdeaDraft | null = null;

    if (hasOutageEdits) {
      const combined = mergeDrafts(displayBase, this.state.draft, diskRebased.draft);
      finalDraft = combined.draft;
      conflicts = [...new Set([...conflicts, ...combined.conflicts])];
      if (combined.conflicts.length > 0) {
        recoveredDraft = diskRebased.draft;
      }
    }

    const blocked = rec.review || this.review || conflicts.length > 0;
    this.review = rec.review || this.review;
    this.outageBase = null;
    this.diskRev = migrateFromLegacy ? -1 : (typeof rec.rev === 'number' ? rec.rev : 0);
    this.storageFailures = 0;
    this.update({
      file: blocked ? rec.base : remote,
      draft: finalDraft,
      conflict: blocked ? remote : null,
      conflicts,
      recoveredDraft,
      diskState: blocked ? 'conflict' : 'recovered',
      storageError: false,
      error: null,
    });
    await this.writeDiskNow(this.editSeq);
    if (migrateFromLegacy && this.legacyKey && this.legacyKey !== this.key && !this.state.storageError) {
      await this.disk.write(this.legacyKey, undefined).catch(() => {});
    }
  }

  retryStorage(): Promise<void> {
    if (this.state.diskState !== 'read_failed' && !this.state.storageError) {
      return this.writes;
    }
    const work = this.writes.then(async () => {
      if (this.state.diskState === 'read_failed') {
        const res = await this.readFromDisk();
        if (!res.ok) {
          this.storageFailures = isQuotaOrPermissionError(res.err)
            ? MAX_AUTO_STORAGE_RETRIES
            : this.storageFailures + 1;
          this.update({ diskState: 'read_failed', storageError: true });
          return;
        }
        if (res.record) {
          const remote = this.state.file ?? res.record.base;
          await this.reconcileWithDiskRecord(res.record, remote, res.fromLegacy);
          if (!this.state.conflict && this.dirty && !this.running) {
            clearTimeout(this.timer);
            this.timer = setTimeout(() => void this.flush(), 1200);
          }
          return;
        }
        // Confirmed absent on disk: safe to promote current edits to primary key.
        this.diskRev = -1;
        this.outageBase = null;
        this.storageFailures = 0;
        this.update({ diskState: 'confirmed_absent', storageError: false });
        if (this.dirty || this.state.conflict || this.review) {
          await this.writeDiskNow(this.editSeq);
          if (!this.state.conflict && !this.running) {
            clearTimeout(this.timer);
            this.timer = setTimeout(() => void this.flush(), 1200);
          }
        }
      } else if (this.state.storageError) {
        this.storageFailures = 0;
        await this.writeDiskNow(this.editSeq);
      }
    });
    this.writes = work;
    return work;
  }

  async open(path: string) {
    this.cardPath = path;
    if (this.running || this.state.conflict) return;
    const generation = ++this.version;
    try {
      let diskRecord: DraftRecord | undefined;
      let fromLegacy = false;
      if (this.state.diskState === 'unread' || this.state.diskState === 'read_failed') {
        const prevDiskState = this.state.diskState;
        this.state = { ...this.state, diskState: 'reading' };
        const res = await this.readFromDisk();
        if (generation !== this.version) {
          // Restore previous disk state if interrupted so we never stick in 'reading'.
          if (this.state.diskState === 'reading') {
            this.state = { ...this.state, diskState: prevDiskState };
          }
          return;
        }
        if (!res.ok) {
          this.storageFailures = isQuotaOrPermissionError(res.err)
            ? MAX_AUTO_STORAGE_RETRIES
            : this.storageFailures + 1;
          this.state = { ...this.state, diskState: 'read_failed', storageError: true };
        } else {
          diskRecord = res.record;
          fromLegacy = res.fromLegacy;
          this.storageFailures = 0;
          if (diskRecord) {
            this.diskRev = fromLegacy ? -1 : (typeof diskRecord.rev === 'number' ? diskRecord.rev : 0);
            if (!this.state.file) {
              this.review = diskRecord.review;
              this.state = {
                ...this.state,
                file: diskRecord.base,
                draft: diskRecord.draft,
                diskState: 'recovered',
                storageError: false,
              };
            }
          } else {
            this.diskRev = -1;
            this.state = { ...this.state, diskState: 'confirmed_absent', storageError: false };
          }
        }
      }

      const remote = await this.api.readNote(path);
      if (generation !== this.version) return;

      if (typeof remote.frontmatter.id === 'string' && remote.frontmatter.id) {
        this.cardId = remote.frontmatter.id;
      }

      if (this.state.file && this.state.file.hash !== remote.hash) {
        this.externalEpoch++;
      }

      if (diskRecord && this.state.file && this.state.diskState === 'reading') {
        await this.reconcileWithDiskRecord(diskRecord, remote, fromLegacy);
        return;
      }
      if (diskRecord && this.outageBase) {
        await this.reconcileWithDiskRecord(diskRecord, remote, fromLegacy);
        return;
      }

      if (this.state.diskState === 'read_failed') {
        // Protect unread disk draft: display remote (or keep existing outage draft),
        // record outageBase so edits typed during the outage can merge once IDB recovers.
        if (!this.state.file) {
          const remoteDraft = readDraft(remote);
          this.outageBase = remoteDraft;
          this.update({ file: remote, draft: remoteDraft, error: null, diskState: 'read_failed', storageError: true });
        } else {
          this.update({ error: null, diskState: 'read_failed', storageError: true });
        }
        return;
      }

      if (this.state.file && (this.dirty || this.review)) {
        this.rebase(remote);
        if (fromLegacy && this.legacyKey && this.legacyKey !== this.key) {
          const legacy = this.legacyKey;
          this.writes = this.writes.then(async () => {
            if (!this.state.storageError) {
              await this.disk.write(legacy, undefined).catch(() => {});
            }
          });
        }
      } else {
        this.update({ file: remote, draft: readDraft(remote), error: null });
      }
    } catch (e) {
      if (generation === this.version) {
        if (this.state.diskState === 'reading') {
          this.update({ diskState: 'read_failed', storageError: true, error: message(e) });
        } else {
          this.update({ error: message(e) });
        }
      }
    }
  }

  edit(key: DraftField, value: string) {
    this.editSeq++;
    this.update({ draft: { ...this.state.draft, [key]: value } });
    clearTimeout(this.timer);
    if (this.state.diskState === 'read_failed') {
      // Never overwrite the primary disk record or auto-flush to server before reading
      // the existing local draft. Attempt bounded reconnect & 3-way reconciliation.
      if (this.storageFailures < MAX_AUTO_STORAGE_RETRIES) {
        void this.retryStorage();
      }
      return;
    }
    this.persist();
    if (!this.state.conflict && !this.running) {
      this.timer = setTimeout(() => void this.flush(), 1200);
    }
  }

  private rebase(remote: NoteFile) {
    const { file, draft } = this.state;
    if (!file || file.frontmatter.id !== remote.frontmatter.id) {
      throw new Error('Card identity changed. Recover the local draft before continuing.');
    }
    const merged = mergeDrafts(readDraft(file), draft, readDraft(remote));
    const blocked = this.review || merged.conflicts.length > 0;
    this.update({
      file: blocked ? file : remote,
      draft: merged.draft,
      error: null,
      conflict: blocked ? remote : null,
      conflicts: merged.conflicts,
      recoveredDraft: null,
      diskState: blocked ? 'conflict' : this.state.diskState,
    });
    this.persist();
    return !blocked;
  }

  async resolve(choice: 'local' | 'remote'): Promise<SaveOutcome> {
    const { conflict, draft } = this.state;
    if (!conflict || this.running) return 'noop';
    this.review = false;
    this.outageBase = null;
    this.update({
      file: conflict,
      draft: choice === 'local' ? draft : readDraft(conflict),
      conflict: null,
      conflicts: [],
      recoveredDraft: null,
      error: null,
      diskState: this.state.diskState === 'conflict' ? 'recovered' : this.state.diskState,
    });
    this.persist();
    if (choice === 'local') return this.flush();
    return 'committed';
  }

  flush(status?: IdeaStatus): Promise<SaveOutcome> {
    clearTimeout(this.timer);
    if (this.state.diskState === 'read_failed') {
      // Protect any unreadable local draft: do not push to server with unknown baseline.
      this.update({ lastOutcome: 'failed' });
      return Promise.resolve('failed');
    }
    if (!this.state.file) {
      return Promise.resolve('noop');
    }
    if (this.state.conflict) {
      this.update({ lastOutcome: 'conflict' });
      return Promise.resolve('conflict');
    }

    if (status) {
      if (this.pendingDecision) {
        if (this.pendingDecision.targetStatus === status) {
          return new Promise<SaveOutcome>(resolve => {
            this.pendingDecision!.waiters.push(resolve);
          });
        }
        // Opposite status while a decision is already queued: never silently overwrite.
        this.update({ lastOutcome: 'superseded' });
        return Promise.resolve('superseded');
      }
      return new Promise<SaveOutcome>(resolve => {
        this.pendingDecision = {
          cardId: this.state.file!.frontmatter.id,
          seenHash: this.state.file!.hash,
          seenStatus: this.state.file!.frontmatter.status,
          seenEditSeq: this.editSeq,
          seenExternalEpoch: this.externalEpoch,
          targetStatus: status,
          waiters: [resolve],
        };
        this.ensurePump();
      });
    }

    if (!this.dirty && !this.running) {
      return Promise.resolve('noop');
    }
    return new Promise<SaveOutcome>(resolve => {
      this.contentRequested = true;
      this.contentWaiters.push(resolve);
      this.ensurePump();
    });
  }

  private ensurePump() {
    if (this.running) return;
    this.update({ saving: true, error: null });
    this.running = this.drainQueue();
  }

  private async drainQueue() {
    try {
      while (this.contentRequested || this.pendingDecision) {
        if (this.contentRequested) {
          this.contentRequested = false;
          const waiters = this.contentWaiters.splice(0);
          const outcome = await this.runContentSave();
          this.update({ lastOutcome: outcome });
          waiters.forEach(fn => fn(outcome));
          continue;
        }
        if (this.pendingDecision) {
          const intent = this.pendingDecision;
          this.pendingDecision = null;
          const outcome = await this.runDecision(intent);
          this.update({ lastOutcome: outcome });
          intent.waiters.forEach(fn => fn(outcome));
        }
      }
    } finally {
      this.running = undefined;
      this.update({ saving: false });
      if (this.contentRequested || this.pendingDecision) {
        this.ensurePump();
      }
    }
  }

  private async runContentSave(): Promise<SaveOutcome> {
    if (!this.state.file || !this.dirty) return 'noop';
    if (this.state.conflict) return 'conflict';
    for (let attempt = 0; ; attempt++) {
      const file = this.state.file!;
      try {
        await saveDraft(this.api, file, () => this.state.draft, (next, draft) => {
          if (next.frontmatter.id !== file.frontmatter.id) {
            this.externalEpoch++;
            throw new Error('Card identity changed during save.');
          }
          this.update({ file: next, draft });
          this.persist();
        });
        return 'committed';
      } catch (e) {
        this.externalEpoch++;
        if ((e as { status?: number })?.status !== 409 || attempt > 0) {
          this.update({ error: message(e) });
          return 'failed';
        }
        try {
          const remote = await this.api.readNote(this.state.file!.path);
          if (!this.rebase(remote)) return 'conflict';
        } catch (readErr) {
          this.update({ error: message(readErr) });
          return 'failed';
        }
      }
    }
  }

  private async runDecision(intent: DecisionIntent): Promise<SaveOutcome> {
    if (!this.state.file || this.state.diskState === 'read_failed') return 'failed';
    if (this.state.conflict) return 'conflict';
    if (this.state.error) return 'failed';

    const current = this.state.file;
    const staleExternal =
      this.externalEpoch !== intent.seenExternalEpoch
      || current.frontmatter.id !== intent.cardId
      || current.frontmatter.status !== intent.seenStatus;
    const editedAfterClick = this.editSeq !== intent.seenEditSeq;

    if (staleExternal || editedAfterClick) {
      // External changes entered (even if text auto-merged cleanly) or local edits
      // moved past what the reviewer clicked on. Require explicit fresh confirmation.
      this.review = true;
      this.update({
        conflict: current,
        conflicts: [],
        error: null,
        diskState: this.canMutatePrimaryDisk() ? 'conflict' : this.state.diskState,
      });
      this.persist();
      return 'needs_review';
    }

    try {
      await saveDraft(this.api, current, () => this.state.draft, (next, draft) => {
        if (next.frontmatter.id !== current.frontmatter.id) {
          this.externalEpoch++;
          throw new Error('Card identity changed during review save.');
        }
        this.update({ file: next, draft });
        this.persist();
      }, intent.targetStatus);
      return 'committed';
    } catch (e) {
      this.externalEpoch++;
      if ((e as { status?: number })?.status !== 409) {
        this.review = true;
        this.persist();
        this.update({ error: message(e) });
        return 'failed';
      }
      // Decision hit 409: never replay terminal/status transition after evidence changed.
      this.review = true;
      this.persist();
      try {
        const remote = await this.api.readNote(this.state.file!.path);
        this.rebase(remote);
        return 'needs_review';
      } catch (readErr) {
        this.update({ error: message(readErr) });
        return 'failed';
      }
    }
  }
}
