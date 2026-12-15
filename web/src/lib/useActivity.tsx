import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  ALWAYS_ACTIVE_SCOPE,
  type ActivityScope,
  type ActivityState,
} from './viewActivity';

const ActivityScopeContext = createContext<ActivityScope>(ALWAYS_ACTIVE_SCOPE);

/** Provide an existing ActivityScope (e.g. the root document visibility scope). */
export function ActivityScopeRootProvider({
  scope,
  children,
}: {
  scope: ActivityScope;
  children: ReactNode;
}) {
  return (
    <ActivityScopeContext.Provider value={scope}>
      {children}
    </ActivityScopeContext.Provider>
  );
}

/**
 * Derive a child ActivityScope from the nearest parent scope.
 * Construction is side-effect free; `connect()` / disconnect runs in `useLayoutEffect`
 * so React StrictMode double-effects never permanently dispose a live scope, and
 * `scope.setActive(active)` updates out-of-band without forcing child re-renders.
 */
export function ActivityScopeProvider({
  active,
  children,
}: {
  active: boolean;
  children: ReactNode;
}) {
  const parent = useContext(ActivityScopeContext);
  const initialActiveRef = useRef(active);
  const scope = useMemo(
    () => parent.child(initialActiveRef.current, { autoConnect: false }),
    [parent],
  );

  useLayoutEffect(() => scope.connect(), [scope]);

  useLayoutEffect(() => {
    scope.setActive(active);
  }, [scope, active]);

  return (
    <ActivityScopeContext.Provider value={scope}>
      {children}
    </ActivityScopeContext.Provider>
  );
}

export function useActivityScope(): ActivityScope {
  return useContext(ActivityScopeContext);
}

export function useActivityState(): ActivityState {
  const scope = useActivityScope();
  return useSyncExternalStore(scope.subscribe, scope.getState, scope.getState);
}

/** Run `callback` whenever the enclosing ActivityScope leaves `'active'`. */
export function useOnDeactivate(callback: () => void): void {
  const scope = useActivityScope();
  const ref = useRef(callback);
  useLayoutEffect(() => {
    ref.current = callback;
  });
  useEffect(() => scope.onDeactivate(() => ref.current()), [scope]);
}
