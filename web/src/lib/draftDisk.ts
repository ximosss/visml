import type { Api, IdeaCard } from './api';
import { DraftSession, type DiskWriteResult, type DraftDisk, type DraftRecord } from './ideaDraft';

const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function canonicalProjectId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || !PROJECT_ID_RE.test(trimmed)) return null;
  return trimmed;
}

export function cardStorageKeys(card: Pick<IdeaCard, 'draft_scope' | 'source_project' | 'id' | 'path'>) {
  const owner = canonicalProjectId(card.source_project);
  const id = typeof card.id === 'string' && card.id.trim() ? card.id : null;
  const primary = owner && id
    ? JSON.stringify([card.draft_scope, owner, id, card.path])
    : JSON.stringify([card.draft_scope, 'path', card.path]);
  const legacy = JSON.stringify([card.draft_scope, card.source_project, card.id]);
  return { primary, legacy: legacy === primary ? undefined : legacy };
}

function randomId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

// sessionStorage is copied into a duplicated tab. Give every new navigation
// its own writer, retaining the key only for a reload of this document.
let owner: string | undefined;
function tabId() {
  if (!owner) {
    const key = 'visml-draft-owner';
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    const previous = navigation?.type === 'reload' && sessionStorage.getItem(key);
    owner = previous || randomId();
    sessionStorage.setItem(key, owner);
  }
  return owner;
}

export function createIndexedDbDisk(
  openDb: typeof indexedDB.open = (name, version) => indexedDB.open(name, version),
  getOwner: () => string = tabId,
): DraftDisk {
  let openAttempt = 0;
  let connection: Promise<IDBDatabase> | undefined;

  function acquire(): Promise<IDBDatabase> {
    if (connection) return connection;
    const attempt = ++openAttempt;
    let settled = false;
    let failed = false;
    const clearIfCurrent = () => {
      if (attempt === openAttempt) connection = undefined;
    };
    const promise = new Promise<IDBDatabase>((resolve, reject) => {
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        failed = true;
        clearIfCurrent();
        reject(err instanceof Error ? err : new Error(String(err || 'Draft database error')));
      };
      let request: IDBOpenDBRequest;
      try {
        request = openDb('visml-idea-drafts', 1);
      } catch (err) {
        fail(err);
        return;
      }
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains('drafts')) {
          request.result.createObjectStore('drafts');
        }
      };
      request.onsuccess = () => {
        const opened = request.result;
        if (settled || attempt !== openAttempt) {
          // Late success after onblocked/failure: close orphaned handle immediately.
          opened.close();
          return;
        }
        settled = true;
        opened.onversionchange = () => {
          opened.close();
          clearIfCurrent();
        };
        opened.onclose = () => {
          clearIfCurrent();
        };
        resolve(opened);
      };
      request.onerror = () => fail(request.error);
      request.onblocked = () => fail(new Error('Draft database blocked'));
    });
    if (!failed && attempt === openAttempt) {
      connection = promise;
    }
    return promise;
  }

  async function read(key: string): Promise<DraftRecord | undefined> {
    const id = JSON.stringify([getOwner(), key]);
    const db = await acquire();
    return new Promise<DraftRecord | undefined>((resolve, reject) => {
      try {
        const tx = db.transaction('drafts', 'readonly');
        const store = tx.objectStore('drafts');
        const req = store.get(id);
        tx.oncomplete = () => resolve(req.result as DraftRecord | undefined);
        tx.onabort = () => reject(tx.error ?? new Error('Draft read aborted'));
        tx.onerror = () => reject(tx.error ?? new Error('Draft read failed'));
      } catch (err) {
        reject(err);
      }
    });
  }

  async function write(key: string, value?: DraftRecord, expectedRev?: number): Promise<DiskWriteResult> {
    const id = JSON.stringify([getOwner(), key]);
    const db = await acquire();
    return new Promise<DiskWriteResult>((resolve, reject) => {
      try {
        const tx = db.transaction('drafts', 'readwrite');
        const store = tx.objectStore('drafts');
        let outcome: DiskWriteResult = { ok: true, rev: -1 };
        const getReq = store.get(id);
        getReq.onsuccess = () => {
          const existing = getReq.result as DraftRecord | undefined;
          const existingRev = existing ? (typeof existing.rev === 'number' ? existing.rev : 0) : -1;
          if (expectedRev !== undefined && existingRev !== expectedRev) {
            outcome = { ok: false, current: existing };
            return;
          }
          if (!value) {
            store.delete(id);
            outcome = { ok: true, rev: -1 };
          } else {
            const nextRev = existingRev >= 0 ? existingRev + 1 : 0;
            store.put({ ...value, rev: nextRev }, id);
            outcome = { ok: true, rev: nextRev };
          }
        };
        tx.oncomplete = () => resolve(outcome);
        tx.onabort = () => reject(tx.error ?? new Error('Draft write aborted'));
        tx.onerror = () => reject(tx.error ?? new Error('Draft write failed'));
      } catch (err) {
        reject(err);
      }
    });
  }

  return { read, write };
}

const disk: DraftDisk = createIndexedDbDisk();

export class IdeaDraftStore {
  private sessions = new Map<string, DraftSession>();
  private listeners = new Set<() => void>();
  private alerts: DraftSession[] = [];
  constructor(private api: Api) {}
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  getAlerts = () => this.alerts;
  session(card: IdeaCard, projectId?: string) {
    const { primary, legacy } = cardStorageKeys(card);
    let session = this.sessions.get(primary);
    if (!session) {
      session = new DraftSession(this.api, primary, disk, legacy);
      this.sessions.set(primary, session);
      session.subscribe(() => {
        this.alerts = [...this.sessions.values()].filter(item => {
          const s = item.get();
          return s.file && (s.conflict || s.error || s.diskState === 'read_failed' || (s.storageError && item.dirty));
        });
        this.listeners.forEach(fn => fn());
      });
    }
    const validOwner = canonicalProjectId(card.source_project);
    const validOpened = canonicalProjectId(projectId);
    session.ownerProject = validOwner;
    if (validOpened) session.openedProject = validOpened;
    session.cardPath = card.path;
    if (typeof card.id === 'string' && card.id) session.cardId = card.id;
    return session;
  }
}

const stores = new WeakMap<Api, IdeaDraftStore>();
export function draftStore(api: Api) {
  let store = stores.get(api);
  if (!store) {
    store = new IdeaDraftStore(api);
    stores.set(api, store);
  }
  return store;
}
