import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Api, ConnectionStatus, Metric, Run, RunGroup } from '../lib/api';
import { errorText } from '../lib/researchState';
import type { PageRecord } from '../lib/researchTypes';
import { buildRunColorMap } from '../lib/workspace';

export function useProject(api: Api, projectId: string, authenticated: boolean) {
  const [runs, setRuns] = useState<Run[]>([]);
  const [catalog, setCatalog] = useState<Metric[]>([]);
  const [groups, setGroups] = useState<RunGroup[]>([]);
  const [pages, setPages] = useState<PageRecord[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [runsLoaded, setRunsLoaded] = useState(false);
  const initialized = useRef(false);
  const dirty = useRef(false);
  const busy = useRef(false);
  const [revision, setRevision] = useState(0);
  const [status, setStatus] = useState<ConnectionStatus>(authenticated ? 'connecting' : 'unauthorized');
  const [error, setError] = useState('');
  const refresh = useCallback(() => { dirty.current = true; }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (dirty.current && !busy.current) {
        dirty.current = false;
        setRevision(value => value + 1);
      }
    }, 900);
    const unsubscribe = authenticated ? api.subscribe(projectId, refresh, setStatus) : undefined;
    return () => { window.clearInterval(timer); unsubscribe?.(); };
  }, [api, projectId, authenticated, refresh]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    busy.current = true;
    const requests = [
      api.catalog(projectId, signal).then(rows => { if (!signal.aborted) setCatalog(rows); }),
      api.groups(projectId, signal).then(rows => { if (!signal.aborted) setGroups(rows); }),
    ];
    if (authenticated) {
      requests.push(api.runs(projectId, signal).then(rows => {
        if (signal.aborted) return;
        const ids = new Set(rows.map(run => run.id));
        const defaults = [...rows].sort((a, b) => (b.last_timestamp ?? '').localeCompare(a.last_timestamp ?? '')).slice(0, 3).map(run => run.id);
        const chooseDefaults = !initialized.current && defaults.length > 0;
        initialized.current ||= chooseDefaults;
        setRuns(rows);
        setRunsLoaded(true);
        setSelected(current => chooseDefaults ? defaults : current.filter(id => ids.has(id)));
      }));
      requests.push(api.pages(projectId, signal).then(rows => { if (!signal.aborted) setPages(rows); }));
    }
    void Promise.allSettled(requests).then(results => {
      if (signal.aborted) return;
      busy.current = false;
      const failed = results.find(result => result.status === 'rejected');
      setError(failed?.status === 'rejected' ? errorText(failed.reason) : '');
    });
    return () => controller.abort();
  }, [api, projectId, authenticated, revision]);

  const colorMap = useMemo(() => buildRunColorMap(runs), [runs]);
  return { runs, runsLoaded, catalog, groups, pages, selected, setSelected, colorMap, revision, status, error, refresh };
}
