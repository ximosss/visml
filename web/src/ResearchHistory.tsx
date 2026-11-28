import { useEffect, useRef, useState } from 'react';
import { ApiError } from './lib/api';
import type { Api } from './lib/api';
import type { PageRecord } from './lib/researchTypes';
import { errorText } from './lib/researchState';
import './research.css';

export interface ResearchHistoryProps {
  api: Api;
  projectId: string;
  authenticated: boolean;
  onOpen: (pageId: string) => void;
  refreshKey?: number;
}
export function ResearchHistory(props: ResearchHistoryProps) {
  return <HistorySession key={`${props.projectId}/${props.authenticated}`} {...props} />;
}
function HistorySession({ api, projectId, authenticated, onOpen, refreshKey }: ResearchHistoryProps) {
  const [records, setRecords] = useState<PageRecord[]>([]);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [existing, setExisting] = useState<PageRecord | null>(null);
  const [confirmation, setConfirmation] = useState<{ page: PageRecord; action: 'close' | 'restore' } | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    const abort = new AbortController();
    // Background workspace refreshes must not dismiss a human confirmation.
    // Its captured revision remains the CAS guard if the record changed meanwhile.
    if (authenticated) api.pages(projectId, abort.signal).then(next => {
      if (!abort.signal.aborted) setRecords(next);
    }).catch(e => { if (!abort.signal.aborted) setError(errorText(e)); });
    return () => abort.abort();
  }, [api, projectId, authenticated, refreshKey, refresh]);
  async function confirm() {
    if (!confirmation) return;
    const { page, action } = confirmation;
    setBusy(true); setError(''); setExisting(null);
    try {
      const next = await api.patchPage(projectId, page.id, { expected_revision: page.revision, status: action === 'close' ? 'closed' : 'open' });
      if (!alive.current) return;
      setConfirmation(null);
      if (action === 'restore') onOpen(next.id);
      else setRefresh(n => n + 1);
    } catch (e) {
      if (!alive.current) return;
      setError(errorText(e));
      if (action === 'restore' && e instanceof ApiError && e.status === 409) {
        try {
          const latest = await api.pages(projectId);
          if (!alive.current) return;
          setRecords(latest);
          setExisting(latest.find(p => p.status === 'open' && p.identity === page.identity) ?? null);
        } catch (refreshError) { if (alive.current) setError(errorText(refreshError)); }
      }
    } finally { if (alive.current) setBusy(false); }
  }
  return <section className="research-panel" aria-label="Research history">
    <header><h2>Research pages</h2><button disabled={busy} onClick={() => { setError(''); setExisting(null); setRefresh(n => n + 1); }}>Refresh</button></header>
    {!authenticated && <p>Authenticate to load research pages.</p>}
    {error && <p role="alert" className="research-error">{error}</p>}
    {existing && <p>An equivalent page is already open. <button onClick={() => onOpen(existing.id)}>Open existing page {existing.id}</button> (the closed thread is retained separately).</p>}
    {authenticated && !records.length && !error && <p>No research pages loaded.</p>}
    {records.map(page => <article key={page.id} data-page-id={page.id} className="research-history-row">
      <div><button onClick={() => onOpen(page.id)}>{page.metric_key}</button> <span>{page.status} · revision {page.revision}</span><p>{page.runs.join(', ')}</p><p><code>{page.id}</code> · opened {new Date(page.opened_at * 1000).toLocaleString()}{page.closed_at ? ` · closed ${new Date(page.closed_at * 1000).toLocaleString()}` : ''}</p></div>
      <button disabled={busy} onClick={() => { setExisting(null); setConfirmation({ page, action: page.status === 'open' ? 'close' : 'restore' }); }}>{page.status === 'open' ? 'Close' : 'Restore'}</button>
    </article>)}
    {confirmation && <div className="research-confirm" role="alertdialog" aria-label="Confirm history change">
      <p>{confirmation.action} {confirmation.page.metric_key} at revision {confirmation.page.revision}?</p>
      <p>{confirmation.action === 'close' ? 'Closing cancels active work; the thread remains available.' : 'Restore this exact page and its existing thread.'}</p>
      <button disabled={busy || !!existing} onClick={confirm}>Confirm {confirmation.action}</button> <button disabled={busy} onClick={() => setConfirmation(null)}>Keep unchanged</button>
    </div>}
    <p>History deletion remains CLI-only. Retained evidence and thread records remain addressable.</p>
  </section>;
}
