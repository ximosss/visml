import type { Api, IdeaCard } from './api';
import { DraftSession, type DraftDisk } from './ideaDraft';

// sessionStorage is copied into a duplicated tab. Give every new navigation
// its own writer, retaining the key only for a reload of this document.
function randomId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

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

let connection: Promise<IDBDatabase> | undefined;
async function transaction(key: string, mode: IDBTransactionMode, record?: unknown) {
  const id = JSON.stringify([tabId(), key]);
  const db = await (connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('visml-idea-drafts', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('drafts');
    request.onsuccess = () => {
      const opened = request.result;
      opened.onversionchange = () => {
        opened.close();
        connection = undefined;
      };
      resolve(opened);
    };
    request.onerror = () => {
      connection = undefined;
      reject(request.error);
    };
    request.onblocked = () => {
      connection = undefined;
      reject(new Error('Draft database blocked'));
    };
  }));
  return new Promise<Awaited<ReturnType<DraftDisk['read']>>>((resolve, reject) => {
    const tx = db.transaction('drafts', mode);
    const store = tx.objectStore('drafts');
    const request = mode === 'readonly' ? store.get(id) : record ? store.put(record, id) : store.delete(id);
    tx.oncomplete = () => resolve(mode === 'readonly' ? request.result : undefined);
    tx.onabort = () => reject(tx.error);
  });
}
const disk: DraftDisk = {
  read: key => transaction(key, 'readonly'),
  write: async (key, value) => { await transaction(key, 'readwrite', value); },
};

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
    const key = JSON.stringify([card.draft_scope, card.source_project, card.id]);
    let session = this.sessions.get(key);
    if (!session) {
      session = new DraftSession(this.api, key, disk);
      this.sessions.set(key, session);
      session.subscribe(() => {
        this.alerts = [...this.sessions.values()].filter(item => {
          const s = item.get();
          return s.file && (s.conflict || s.error || (s.storageError && item.dirty));
        });
        this.listeners.forEach(fn => fn());
      });
    }
    session.project = card.source_project || projectId || session.project;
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
