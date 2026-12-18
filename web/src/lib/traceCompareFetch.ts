export interface DetailFetchSyncParams<T> {
  scopeKey: string;
  active: boolean;
  wantedIds: readonly string[];
  cachedIds: ReadonlySet<string>;
  failedIds: ReadonlySet<string>;
  fetchOne: (id: string, signal: AbortSignal) => Promise<T>;
  onSuccess: (id: string, detail: T) => void;
  onError: (id: string, error: unknown) => void;
}

export interface DetailFetchCoordinator<T> {
  sync(params: DetailFetchSyncParams<T>): void;
  cancel(id: string): void;
  abortAll(): void;
  inFlightCount(): number;
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError')
    || (err instanceof Error && err.name === 'AbortError')
  );
}

/**
 * Per-ID in-flight fetch coordinator for side-by-side detail comparisons.
 *
 * Ensures that completing one ID never aborts or restarts sibling in-flight
 * requests (preventing O(N^2) request amplification), while still cancelling
 * removed IDs, scope switches, dialog closes, and unmounts cleanly.
 */
export function createDetailFetchCoordinator<T>(): DetailFetchCoordinator<T> {
  let currentScope: string | null = null;
  const inFlight = new Map<string, AbortController>();

  function abortAll() {
    for (const ctrl of inFlight.values()) {
      ctrl.abort();
    }
    inFlight.clear();
  }

  function cancel(id: string) {
    const ctrl = inFlight.get(id);
    if (ctrl) {
      inFlight.delete(id);
      ctrl.abort();
    }
  }

  function sync({
    scopeKey,
    active,
    wantedIds,
    cachedIds,
    failedIds,
    fetchOne,
    onSuccess,
    onError,
  }: DetailFetchSyncParams<T>) {
    if (!active) {
      abortAll();
      currentScope = null;
      return;
    }

    if (currentScope !== scopeKey) {
      abortAll();
      currentScope = scopeKey;
    }

    const wantedSet = new Set(wantedIds);
    for (const [id, ctrl] of Array.from(inFlight.entries())) {
      if (!wantedSet.has(id) || cachedIds.has(id)) {
        inFlight.delete(id);
        ctrl.abort();
      }
    }

    for (const id of wantedSet) {
      if (cachedIds.has(id) || failedIds.has(id) || inFlight.has(id)) {
        continue;
      }
      const ctrl = new AbortController();
      const requestScope = scopeKey;
      inFlight.set(id, ctrl);

      fetchOne(id, ctrl.signal)
        .then(detail => {
          if (inFlight.get(id) === ctrl) {
            inFlight.delete(id);
          }
          if (ctrl.signal.aborted || currentScope !== requestScope) return;
          onSuccess(id, detail);
        })
        .catch(err => {
          if (inFlight.get(id) === ctrl) {
            inFlight.delete(id);
          }
          if (ctrl.signal.aborted || currentScope !== requestScope || isAbortError(err)) {
            return;
          }
          onError(id, err);
        });
    }
  }

  return {
    sync,
    cancel,
    abortAll,
    inFlightCount: () => inFlight.size,
  };
}
