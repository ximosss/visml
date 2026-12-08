type CrosshairListener = (sourceId: string, x: number | null) => void;
type HoverListener = (runId: string | null) => void;

export interface CrosshairSyncBus {
  emit: (group: string, sourceId: string, x: number | null) => void;
  subscribe: (group: string, listener: CrosshairListener) => () => void;
}

export interface HoverSyncBus {
  emit: (runId: string | null) => void;
  getCurrent: () => string | null;
  subscribe: (listener: HoverListener) => () => void;
}

export function createCrosshairSyncBus(): CrosshairSyncBus {
  const listeners = new Map<string, Set<CrosshairListener>>();
  return {
    emit(group, sourceId, x) {
      const set = listeners.get(group);
      if (!set) return;
      for (const fn of set) fn(sourceId, x);
    },
    subscribe(group, listener) {
      let set = listeners.get(group);
      if (!set) {
        set = new Set();
        listeners.set(group, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set && set.size === 0) listeners.delete(group);
      };
    },
  };
}

export function createHoverSyncBus(): HoverSyncBus {
  let current: string | null = null;
  const listeners = new Set<HoverListener>();
  return {
    emit(runId) {
      if (current === runId) return;
      current = runId;
      for (const fn of listeners) fn(runId);
    },
    getCurrent() {
      return current;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
