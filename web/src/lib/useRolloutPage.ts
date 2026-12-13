import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ApiError } from './api';

interface PageOptions<T> {
  identity: string;
  enabled: boolean;
  revision: number | string;
  offset: number;
  first: () => void;
  load: (signal: AbortSignal, snapshot?: string) => Promise<T>;
  accept: (page: T) => void;
  anchor?: (page: T) => string | undefined;
}

/** Revisions coalesce behind a running query. Only a view change cancels it. */
export function useRolloutPage<T>(options: PageOptions<T>) {
  const { identity, enabled, revision, offset } = options;
  const latest = useRef(options);
  useLayoutEffect(() => { latest.current = options; });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [restart, setRestart] = useState(0);
  const [visible, setVisible] = useState(() => !document.hidden);
  const pinned = offset > 0 || paused;
  const cursor = useRef<{ identity: string; token?: string }>({ identity });
  const request = useRef<() => void>(() => {});
  const lastRevision = useRef(revision);

  useEffect(() => {
    const change = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', change);
    return () => document.removeEventListener('visibilitychange', change);
  }, []);

  useEffect(() => {
    if (cursor.current.identity !== identity) {
      cursor.current = { identity };
      setError(null);
      if (offset) {
        latest.current.first();
        return;
      }
    }
    if (!enabled || !visible) {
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
        const page = await latest.current.load(ctrl.signal, pinned ? cursor.current.token : undefined);
        if (ctrl.signal.aborted) return;
        cursor.current = { identity, token: latest.current.anchor?.(page) };
        latest.current.accept(page);
        setError(null);
        retries = 0;
      } catch (cause) {
        if (ctrl.signal.aborted) return;
        if (cause instanceof ApiError && cause.message.includes('Rollout snapshot expired') && cursor.current.token) {
          cursor.current = { identity };
          setPaused(false);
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

  const toggle = () => {
    if (pinned) {
      latest.current.first();
      setPaused(false);
    } else setPaused(true);
  };
  return { loading, error, pinned, toggle, retry: () => request.current() };
}
