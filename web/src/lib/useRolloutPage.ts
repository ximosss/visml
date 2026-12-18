import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { resolveRolloutPage, type LoadedRolloutPage, type RolloutPageTarget } from './rolloutPage';
import { ApiError } from './api';
import { useActivityState } from './useActivity';

interface PageOptions<T> extends RolloutPageTarget {
  enabled: boolean;
  first: () => void;
  load: (signal: AbortSignal, snapshot?: string) => Promise<T>;
  accept: (page: T) => void;
}

/** Revisions coalesce behind a running query. Only a view change cancels it. */
export function useRolloutPage<T extends { offset: number; total: number; snapshot?: string }>(options: PageOptions<T>) {
  const { identity, revision, offset } = options;
  const enabled = options.enabled && !options.noRuns && !options.searchPending;
  const [loaded, setLoaded] = useState<LoadedRolloutPage<T> | null>(null);
  const latest = useRef(options);
  useLayoutEffect(() => { latest.current = options; });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restart, setRestart] = useState(0);
  const visible = useActivityState() === 'active';
  const pinned = offset > 0;
  const cursor = useRef<{ identity: string; token?: string }>({ identity });
  const request = useRef<() => void>(() => {});
  const lastRevision = useRef(revision);
  const prevOffset = useRef(offset);
  const prevRestart = useRef(restart);

  useEffect(() => {
    if (cursor.current.identity !== identity) {
      cursor.current = { identity };
      setError(null);
      if (offset) {
        prevOffset.current = offset;
        prevRestart.current = restart;
        latest.current.first();
        return;
      }
    } else if (prevOffset.current !== offset || prevRestart.current !== restart) {
      setError(null);
    }
    prevOffset.current = offset;
    prevRestart.current = restart;
    if (!enabled || !visible) {
      if (latest.current.searchPending || latest.current.noRuns) setError(null);
      setLoading(false);
      return;
    }
    const ctrl = new AbortController();
    let running = false;
    let dirty = false;
    let retries = 0;
    let timer: number | undefined;
    const refresh = async () => {
      if (ctrl.signal.aborted) return;
      if (running) {
        dirty = true;
        return;
      }
      window.clearTimeout(timer);
      running = true;
      dirty = false;
      setLoading(true);
      try {
        const requestOptions = latest.current;
        const page = await requestOptions.load(ctrl.signal, pinned ? cursor.current.token : undefined);
        if (ctrl.signal.aborted || latest.current.identity !== identity || latest.current.offset !== offset) return;
        cursor.current = { identity, token: page.snapshot };
        setLoaded({ identity, revision: requestOptions.revision, result: page });
        requestOptions.accept(page);
        setError(null);
        retries = 0;
      } catch (cause) {
        if (ctrl.signal.aborted) return;
        if (cause instanceof ApiError && cause.message.includes('Rollout snapshot expired') && cursor.current.token) {
          cursor.current = { identity };
          latest.current.first();
          setRestart(v => v + 1);
          return;
        }
        setError(cause instanceof Error ? cause.message : String(cause));
        if (retries < 3 && (!(cause instanceof ApiError) || cause.status >= 500)) {
          timer = window.setTimeout(refresh, 500 * 2 ** retries++);
        }
      } finally {
        running = false;
        if (!ctrl.signal.aborted) {
          setLoading(false);
          if (dirty) void refresh();
        }
      }
    };
    request.current = refresh;
    void refresh();
    return () => {
      request.current = () => {};
      ctrl.abort();
      window.clearTimeout(timer);
    };
  }, [identity, enabled, visible, offset, pinned, restart]);

  useEffect(() => {
    if (lastRevision.current !== revision && !pinned) request.current();
    lastRevision.current = revision;
  }, [revision, pinned]);

  const jumpToLatest = () => {
    latest.current.first();
  };
  return {
    ...resolveRolloutPage(options, loaded),
    loading,
    error,
    pinned,
    jumpToLatest,
    retry: () => {
      setError(null);
      request.current();
    },
  };
}
