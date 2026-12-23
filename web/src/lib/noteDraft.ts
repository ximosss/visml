import type { Api, NoteFile } from './api';
import { replaceNoteBody, splitFrontmatter } from './boards';

type NoteClient = Pick<Api, 'readNote' | 'writeNote'>;

export interface NoteDraftState {
  file: NoteFile | null;
  body: string;
  loading: boolean;
  saving: boolean;
  error: string | null;
  conflict: NoteFile | null;
}

function extractEditableBody(text: string): { leadingSep: string; body: string } {
  const { frontmatterBlock, body } = splitFrontmatter(text);
  if (!frontmatterBlock) return { leadingSep: '', body };
  const sepMatch = /^\r?\n/.exec(body);
  if (sepMatch) {
    return { leadingSep: sepMatch[0], body: body.slice(sepMatch[0].length) };
  }
  return { leadingSep: '', body };
}

export function readNoteBody(file: Pick<NoteFile, 'text'>): string {
  return extractEditableBody(file.text).body;
}

function serializeNoteBody(originalText: string, nextBody: string): string {
  const { leadingSep } = extractEditableBody(originalText);
  return replaceNoteBody(originalText, `${leadingSep}${nextBody}`);
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));
const isConflictError = (err: unknown) => (err as { status?: number } | null)?.status === 409;

/**
 * Silent, serialized body-only draft session for Markdown notes.
 *
 * - Edits strictly the Markdown body while preserving YAML frontmatter intact.
 * - Serializes writes so typing during an in-flight save is never clobbered.
 * - Surfaces HTTP 409 concurrent edits cleanly with reload or overwrite choices.
 */
export class NoteDraftSession {
  private state: NoteDraftState = {
    file: null,
    body: '',
    loading: false,
    saving: false,
    error: null,
    conflict: null,
  };
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setTimeout>;
  private openGen = 0;
  private activePath: string | null = null;
  private inFlightByPath = new Map<string, { token: object; promise: Promise<boolean> }>();
  private resolvingRemoteGen: number | null = null;

  constructor(
    private api: NoteClient,
    private opts: { debounceMs?: number; onSaved?: (file: NoteFile) => void } = {},
  ) {}

  get = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private update(changes: Partial<NoteDraftState>) {
    this.state = { ...this.state, ...changes };
    this.listeners.forEach(fn => fn());
  }

  get dirty(): boolean {
    const { file, body } = this.state;
    if (!file) return false;
    return body !== readNoteBody(file);
  }

  dispose() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  reset() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.openGen += 1;
    this.activePath = null;
    this.update({
      file: null,
      body: '',
      loading: false,
      saving: false,
      error: null,
      conflict: null,
    });
  }

  hydrate(file: NoteFile) {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.openGen += 1;
    this.activePath = file.path;
    this.update({
      file,
      body: readNoteBody(file),
      loading: false,
      saving: false,
      error: null,
      conflict: null,
    });
  }

  async open(path: string, options?: { force?: boolean }): Promise<void> {
    const isSamePath = this.activePath === path && this.state.file?.path === path;
    if (isSamePath && !options?.force && (this.inFlightByPath.has(path) || this.state.conflict || this.dirty)) {
      return;
    }

    const gen = ++this.openGen;
    if (!isSamePath) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.activePath = path;
      this.update({
        file: null,
        body: '',
        loading: true,
        saving: false,
        error: null,
        conflict: null,
      });
    }

    const pendingForPath = this.inFlightByPath.get(path);
    if (pendingForPath) {
      await pendingForPath.promise;
      if (gen !== this.openGen) return;
    }

    try {
      const remote = await this.api.readNote(path);
      if (gen !== this.openGen) return;
      if (
        this.state.file?.path === path
        && !options?.force
        && (this.inFlightByPath.has(path) || this.state.conflict || this.dirty)
      ) {
        return;
      }
      this.activePath = remote.path;
      this.update({
        file: remote,
        body: readNoteBody(remote),
        loading: false,
        error: null,
        conflict: null,
      });
    } catch (err) {
      if (gen === this.openGen) {
        this.update({
          loading: false,
          error: errorMessage(err),
        });
      }
    }
  }

  edit(nextBody: string) {
    if (!this.state.file || this.resolvingRemoteGen === this.openGen) return;
    this.update({ body: nextBody, error: null });
    clearTimeout(this.timer);
    if (!this.state.conflict && !(this.activePath && this.inFlightByPath.has(this.activePath))) {
      const delay = this.opts.debounceMs ?? 800;
      this.timer = setTimeout(() => {
        void this.flush();
      }, delay);
    }
  }

  async flush(): Promise<boolean> {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.state.file || this.state.conflict) return false;
    const targetPath = this.state.file.path;
    const pending = this.inFlightByPath.get(targetPath);
    if (pending) return pending.promise;
    if (!this.dirty) return true;

    const token = {};
    const flushGen = this.openGen;
    const run = (async () => {
      this.update({ saving: true, error: null });
      let file = this.state.file!;
      try {
        for (;;) {
          if (this.openGen !== flushGen || !this.state.file || this.state.file.path !== targetPath) {
            return true;
          }
          const sentBody = this.state.body;
          const baseBody = readNoteBody(file);
          if (sentBody === baseBody) return true;
          const nextText = serializeNoteBody(file.text, sentBody);
          const saved = await this.api.writeNote(file.path, nextText, file.hash);
          file = saved;
          if (this.openGen !== flushGen) {
            this.opts.onSaved?.(saved);
            return true;
          }
          const latestBody = this.state.body;
          const savedBody = readNoteBody(saved);
          this.update({
            file: saved,
            body: latestBody !== sentBody ? latestBody : savedBody,
            error: null,
          });
          this.opts.onSaved?.(saved);
          if (latestBody === sentBody) return true;
        }
      } catch (err) {
        if (this.openGen !== flushGen) return false;
        return await this.handleSaveError(err, file);
      } finally {
        if (this.inFlightByPath.get(targetPath)?.token === token) {
          this.inFlightByPath.delete(targetPath);
        }
        if (this.openGen === flushGen) {
          this.update({ saving: false });
        }
      }
    })();

    this.inFlightByPath.set(targetPath, { token, promise: run });
    return run;
  }

  async resolve(choice: 'local' | 'remote'): Promise<boolean> {
    const { conflict } = this.state;
    if (!conflict || this.state.saving) return false;
    if (choice === 'remote') {
      const resolveGen = this.openGen;
      this.resolvingRemoteGen = resolveGen;
      this.update({ saving: true, error: null });
      try {
        let latest = conflict;
        try {
          latest = await this.api.readNote(conflict.path);
        } catch {
          // Fall back to conflict snapshot if temporarily unreachable.
        }
        if (this.openGen !== resolveGen || this.state.conflict !== conflict) return false;
        this.update({
          file: latest,
          body: readNoteBody(latest),
          conflict: null,
          error: null,
        });
        return true;
      } finally {
        if (this.resolvingRemoteGen === resolveGen) {
          this.resolvingRemoteGen = null;
        }
        if (this.openGen === resolveGen) {
          this.update({ saving: false });
        }
      }
    }
    this.update({
      file: conflict,
      conflict: null,
      error: null,
    });
    return this.flush();
  }

  private async handleSaveError(err: unknown, file: NoteFile): Promise<boolean> {
    if (isConflictError(err)) {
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
