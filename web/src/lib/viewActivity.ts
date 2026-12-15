/**
 * Unified hierarchical view activity lifecycle (`active | suspended | disposed`).
 *
 * Replaces ad-hoc visibility flags, scattered `document.visibilitychange` listeners,
 * and `ActiveSyncBus` boilerplate with a single composable pure-TS primitive that
 * React views and async schedulers subscribe to without forcing re-renders.
 *
 * Scopes separate construction (zero external side effects) from repeatable
 * `connect()` / disconnect lifecycles so React StrictMode double-effects never
 * leave a live scope permanently disposed.
 */

export type ActivityState = 'active' | 'suspended' | 'disposed';

export type ActivityListener = (state: ActivityState) => void;

export interface ChildScopeOptions {
  /** Whether to immediately subscribe to the parent scope. Defaults to `true`. */
  autoConnect?: boolean;
}

export interface ActivityScope {
  getState(): ActivityState;
  isActive(): boolean;
  subscribe(listener: ActivityListener): () => void;
  /** Fires whenever this scope transitions out of `'active'` into `'suspended'` or `'disposed'`. */
  onDeactivate(listener: () => void): () => void;
  /** Create a child scope that is `'active'` iff both parent and child are active. */
  child(initialOwnActive?: boolean, options?: ChildScopeOptions): MutableActivityScope;
}

export interface MutableActivityScope extends ActivityScope {
  setActive(active: boolean): void;
  /**
   * Attach external/parent subscriptions and reconcile current state.
   * Returns a repeatable disconnect callback (safe across StrictMode remounts).
   */
  connect(): () => void;
  /** Permanently dispose this scope and tear down all listeners. */
  dispose(): void;
}

function computeState(parentState: ActivityState, ownActive: boolean, ownDisposed: boolean): ActivityState {
  if (ownDisposed || parentState === 'disposed') return 'disposed';
  return parentState === 'active' && ownActive ? 'active' : 'suspended';
}

function buildScope(
  initialOwnActive: boolean,
  parent?: ActivityScope,
  autoConnect = true,
): MutableActivityScope {
  let ownActive = initialOwnActive;
  let ownDisposed = false;
  let parentState: ActivityState = parent ? parent.getState() : 'active';
  let current: ActivityState = computeState(parentState, ownActive, ownDisposed);

  const listeners = new Set<ActivityListener>();
  const deactivateListeners = new Set<() => void>();
  let unsubParent: (() => void) | null = null;
  let connectionCount = 0;

  const transition = () => {
    const next = computeState(parentState, ownActive, ownDisposed);
    if (next === current) return;
    const prev = current;
    current = next;
    if (prev === 'active' && next !== 'active') {
      for (const fn of [...deactivateListeners]) fn();
    }
    for (const fn of [...listeners]) fn(next);
    if (next === 'disposed') {
      listeners.clear();
      deactivateListeners.clear();
      if (unsubParent) {
        const stop = unsubParent;
        unsubParent = null;
        stop();
      }
      connectionCount = 0;
    }
  };

  const attachParent = () => {
    if (!parent || ownDisposed || unsubParent) return;
    parentState = parent.getState();
    if (parentState !== 'disposed') {
      unsubParent = parent.subscribe(nextParent => {
        parentState = nextParent;
        transition();
      });
    }
    transition();
  };

  const detachParent = () => {
    if (!unsubParent) return;
    const stop = unsubParent;
    unsubParent = null;
    stop();
  };

  if (parent && autoConnect) {
    attachParent();
  }

  const scope: MutableActivityScope = {
    getState() {
      return current;
    },
    isActive() {
      return current === 'active';
    },
    subscribe(listener) {
      if (current === 'disposed') return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onDeactivate(listener) {
      if (current === 'disposed') return () => {};
      deactivateListeners.add(listener);
      return () => {
        deactivateListeners.delete(listener);
      };
    },
    child(childInitialActive = true, options?: ChildScopeOptions) {
      return buildScope(childInitialActive, scope, options?.autoConnect ?? true);
    },
    setActive(active) {
      if (ownDisposed || ownActive === active) return;
      ownActive = active;
      transition();
    },
    connect() {
      if (ownDisposed) return () => {};
      connectionCount += 1;
      attachParent();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        connectionCount = Math.max(0, connectionCount - 1);
        if (connectionCount === 0) {
          detachParent();
        }
      };
    },
    dispose() {
      if (ownDisposed) return;
      ownDisposed = true;
      transition();
    },
  };

  return scope;
}

export function createActivityScope(initialActive = true): MutableActivityScope {
  return buildScope(initialActive);
}

export interface DocumentVisibilityLike {
  readonly hidden: boolean;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

export interface DocumentActivityScope extends ActivityScope {
  /**
   * Subscribe to `document.visibilitychange` and sync current visibility.
   * Repeatable and idempotent (safe under React StrictMode double-effects).
   */
  connect(): () => void;
  dispose(): void;
}

/**
 * Root activity scope driven by browser tab visibility (`document.hidden`).
 *
 * Construction has ZERO external side effects; call `connect()` inside an effect
 * (or imperatively) to attach the `visibilitychange` listener.
 */
export function createDocumentActivityScope(
  doc?: DocumentVisibilityLike | null,
): DocumentActivityScope {
  const target = doc ?? (typeof document !== 'undefined' ? document : null);
  const scope = createActivityScope(target ? !target.hidden : true);
  let listenerAttached = false;
  let connectionCount = 0;

  const onVisibility = () => {
    if (target) scope.setActive(!target.hidden);
  };

  const attach = () => {
    if (!target || scope.getState() === 'disposed') return;
    scope.setActive(!target.hidden);
    if (!listenerAttached) {
      target.addEventListener('visibilitychange', onVisibility);
      listenerAttached = true;
    }
  };

  const detach = () => {
    if (!target || !listenerAttached) return;
    target.removeEventListener('visibilitychange', onVisibility);
    listenerAttached = false;
  };

  const originalDispose = scope.dispose;
  return {
    getState: scope.getState,
    isActive: scope.isActive,
    subscribe: scope.subscribe,
    onDeactivate: scope.onDeactivate,
    child: scope.child,
    connect() {
      if (scope.getState() === 'disposed') return () => {};
      connectionCount += 1;
      attach();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        connectionCount = Math.max(0, connectionCount - 1);
        if (connectionCount === 0) {
          detach();
        }
      };
    },
    dispose() {
      connectionCount = 0;
      detach();
      originalDispose();
    },
  };
}

export const ALWAYS_ACTIVE_SCOPE: ActivityScope = {
  getState: () => 'active',
  isActive: () => true,
  subscribe: () => () => {},
  onDeactivate: () => () => {},
  child: (initialActive = true, options?: ChildScopeOptions) =>
    buildScope(initialActive, undefined, options?.autoConnect ?? true),
};
