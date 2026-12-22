import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Api, LayoutRecord } from '../../lib/api';
import { rebaseDraft, runsLayoutStore } from '../../lib/layoutCommit';
import { isSameLayoutPayload, type LayoutConflictState } from '../../lib/notebookLayout';
import { useOnDeactivate } from '../../lib/useActivity';

type Payload = LayoutRecord['payload'];
interface LayoutEditor {
  api: Api;
  projectId: string;
  initialLayout: LayoutRecord | null;
  initialLayoutLoading: boolean;
  onSyncLayout?: (record: LayoutRecord) => void;
  hydrate: (record: LayoutRecord, draft?: Payload) => void;
  buildDraft: (record: LayoutRecord) => Payload;
}

export function useRunsLayout(editor: LayoutEditor) {
  const { api, projectId, initialLayout, initialLayoutLoading } = editor;
  const latest = useRef(editor);
  useLayoutEffect(() => { latest.current = editor; });
  const base = useRef(initialLayout);
  const hydrated = useRef(initialLayout ? projectId : '');
  const [layoutLoaded, setLoaded] = useState(Boolean(initialLayout));
  const [layoutError, setError] = useState<string | null>(null);
  const [layoutConflict, setConflict] = useState<LayoutConflictState | null>(null);
  const [showSavingIndicator, setIndicator] = useState(false);
  const [reload, setReload] = useState(0);
  const [saveSeq, schedule] = useState(0);
  const conflict = useRef<LayoutConflictState | null>(null);
  const write = useRef<AbortController | null>(null);
  const edited = useRef(0);
  const saved = useRef(0);
  const delay = useRef(1000);

  useLayoutEffect(() => () => {
    write.current?.abort();
    write.current = null;
    hydrated.current = '';
    base.current = null;
    edited.current = saved.current = 0;
    conflict.current = null;
  }, [projectId]);

  const reloadLayout = useCallback(() => {
    hydrated.current = '';
    base.current = null;
    setLoaded(false);
    setReload(n => n + 1);
  }, []);

  useEffect(() => {
    const load = (record: LayoutRecord) => {
      hydrated.current = projectId;
      base.current = record;
      edited.current = saved.current = 0;
      conflict.current = null;
      setConflict(null);
      setIndicator(false);
      setError(null);
      latest.current.hydrate(record);
      setLoaded(true);
    };
    if (hydrated.current === projectId) {
      // Adopt strictly newer server revisions only when the user has no unsaved local draft,
      // no in-flight write, and no active conflict (CAS queue reconciles dirty edits on save).
      if (
        initialLayout
        && base.current
        && initialLayout.revision > base.current.revision
        && edited.current === saved.current
        && !write.current
        && !conflict.current
      ) {
        load(initialLayout);
      }
      return;
    }
    if (!reload && initialLayout) {
      load(initialLayout);
      return;
    }
    setLoaded(false);
    if (!reload && initialLayoutLoading) return;
    const ctrl = new AbortController();
    setError(null);
    api.getLayout(projectId, 'runs', ctrl.signal).then(record => {
      if (ctrl.signal.aborted) return;
      if (
        write.current
        || (hydrated.current === projectId && base.current && record.revision <= base.current.revision)
      ) {
        return;
      }
      load(record);
      latest.current.onSyncLayout?.(record);
    }).catch(err => {
      if (!ctrl.signal.aborted) setError(err instanceof Error ? err.message : 'Failed to load layout');
    });
    return () => ctrl.abort();
  }, [api, projectId, initialLayout, initialLayoutLoading, reload]);

  const markLayoutDirty = useCallback((delayMs = 1000) => {
    edited.current++;
    delay.current = delayMs;
    schedule(n => n + 1);
  }, []);

  const persist = useCallback(async (override = false) => {
    const record = base.current;
    if (!record || write.current || hydrated.current !== projectId) return;
    if (!override && (conflict.current || edited.current <= saved.current)) return;
    const before = edited.current;
    const ctrl = new AbortController();
    write.current = ctrl;
    const timer = window.setTimeout(() => { if (!ctrl.signal.aborted) setIndicator(true); }, 400);
    setError(null);
    const freeze = (reason: LayoutConflictState) => {
      conflict.current = reason;
      setConflict(reason);
      setError('Layout changed concurrently (' + reason.conflictingFields.join(', ') + '). Reload to reconcile.');
    };
    try {
      const sent = latest.current.buildDraft(record);
      const expected = override && conflict.current
        ? { ...record, revision: conflict.current.remoteRevision, payload: conflict.current.remotePayload }
        : record;
      const result = await runsLayoutStore(api, projectId, ctrl.signal).save(expected, sent);
      if (ctrl.signal.aborted) return;
      if ('conflict' in result) return freeze(result.conflict);
      const confirmed = result.saved;
      saved.current = before;
      latest.current.onSyncLayout?.(confirmed);
      if (!isSameLayoutPayload(sent, confirmed.payload)) {
        const local = edited.current > before ? latest.current.buildDraft(record) : sent;
        const rebased = rebaseDraft({ ...expected, payload: sent }, local, confirmed);
        if (rebased.conflict) return freeze(rebased.conflict);
        latest.current.hydrate(confirmed, rebased.payload);
      }
      base.current = confirmed;
      conflict.current = null;
      setConflict(null);
    } catch (err) {
      if (!ctrl.signal.aborted) setError(err instanceof Error ? err.message : 'Failed to save layout');
    } finally {
      window.clearTimeout(timer);
      if (write.current === ctrl) {
        write.current = null;
        setIndicator(false);
        // A failed unchanged draft waits for explicit retry, avoiding a busy loop.
        if (!conflict.current && edited.current > before) schedule(n => n + 1);
      }
    }
  }, [api, projectId]);

  useEffect(() => {
    if (!layoutLoaded || !saveSeq || conflict.current || edited.current <= saved.current) return;
    if (delay.current <= 0) {
      void persist();
      return;
    }
    const timer = window.setTimeout(() => { void persist(); }, delay.current);
    return () => window.clearTimeout(timer);
  }, [saveSeq, layoutLoaded, persist]);

  // Warn on tab close/reload while layout edits are still pending or saving.
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (edited.current > saved.current || write.current !== null) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  // Flush pending layout edits whenever the enclosing view deactivates (keep-alive hide or tab hide).
  useOnDeactivate(() => {
    void persist();
  });

  return {
    layoutLoaded, layoutError, layoutConflict, showSavingIndicator, markLayoutDirty, reloadLayout,
    keepLocal: () => void persist(true),
    retryLayout: () => base.current ? void persist() : reloadLayout(),
  };
}
