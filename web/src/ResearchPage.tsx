import { useEffect, useRef, useState } from 'react';
import { Chart } from './components/Chart';
import type { ChartSeries } from './components/Chart';
import { ApiError } from './lib/api';
import type { Api, ConnectionStatus, JsonObject, JsonValue, MetricQueryResult, XAxis } from './lib/api';
import type { AgentProfile, ContextSnapshot, NoteProposal, PageRecord, PageView, SaveAnswerResult, ThreadEvent } from './lib/researchTypes';
import { boundsApplied, boundsValid, contiguousSeq, errorText, isActive, reconcileEvents, turnStates, uncertainSend } from './lib/researchState';
import './research.css';
import { ChartComments } from './features/ideas/ChartComments';
import { MetricDefinition } from './features/ideas/MetricDefinition';

export interface ResearchPageProps {
  api: Api;
  projectId: string;
  pageId: string;
  authenticated: boolean;
  onNavigate: (pageId?: string) => void;
  onChanged?: () => void;
  theme?: 'dark' | 'light';
}
const pretty = (value: unknown) => JSON.stringify(value, null, 2);
const colors = ['#5b8def', '#d9a441', '#6ac59a', '#cb87ce', '#eb8979'];
function Details({ title, value }: { title: string; value: unknown }) {
  return <details><summary>{title}</summary><pre>{pretty(value)}</pre></details>;
}
function PromptPreview({ snapshot }: { snapshot: ContextSnapshot }) {
  const payload = snapshot.payload;
  const plan = payload.continuation_plan;
  return <section className="research-preview" aria-label="Frozen prompt preview">
    <h3>Frozen snapshot {snapshot.id}</h3>
    <p>Snapshot hash: <code>{snapshot.hash}</code> · render v{payload.render_version} · page revision {payload.page_revision}</p>
    <p>Frozen data, read at {new Date(payload.data.read_at * 1000).toLocaleString()}. Live source updates do not alter this snapshot. Axis: {payload.data.x_axis}. Selection and range use this axis, not storage steps. Metric addresses retain storage-step semantics.</p>
    {payload.data.series.map(s => <p key={s.run_id + s.metric_key}>{s.run_id}: count {s.statistics.count}, mean {s.statistics.mean ?? 'unavailable'}, sampled {s.points.length}/{s.original_count}{s.downsampled ? ' (downsampled)' : ''}</p>)}
    <Details title="Axis definitions and frozen data" value={payload.data} />
    <Details title="Budget, removals and changes" value={{ budget: payload.budget, removed: payload.removed, changes: payload.changes, overflow_blocks: payload.overflow_blocks }} />
    <p>Review source warnings, missing provenance, truncation and budget receipts in the full snapshot. Native CLI memory, if used, is opaque.</p>
    {plan ? <><p>{String(plan.memory_boundary ?? '')}</p>{(['native', 'fallback'] as const).map(branch => {
      const text = plan[branch];
      if (!text || typeof text !== 'object' || Array.isArray(text)) return null;
      return <details key={branch} open><summary>Exact {branch} text · SHA-256 {String(text.prompt_hash ?? '')}</summary><pre>{String(text.prompt ?? '')}</pre></details>;
    })}</> : <details open><summary>Exact outgoing text · SHA-256 {payload.prompt_hash}</summary><pre>{payload.prompt}</pre></details>}
    <Details title="Full immutable snapshot (including warnings)" value={snapshot} />
  </section>;
}

function SaveNote({ api, projectId, threadId, turnId }: { api: Api; projectId: string; threadId: string; turnId: string }) {
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState('');
  const [bindings, setBindings] = useState('[]');
  const [result, setResult] = useState<SaveAnswerResult | null>(null);
  const [proposal, setProposal] = useState<NoteProposal | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const version = useRef(0);
  useEffect(() => () => { version.current++; }, []);
  function invalidate() { version.current++; setResult(null); setProposal(null); setError(''); }
  async function verify(preview: boolean) {
    const generation = version.current;
    setBusy(true); setError('');
    try {
      const parsed: unknown = JSON.parse(bindings);
      if (!Array.isArray(parsed) || parsed.some(x => !x || typeof x !== 'object' || Array.isArray(x))) throw new Error('Bindings must be a JSON array of objects.');
      const next = await api.saveAnswer(projectId, threadId, turnId, { path, bindings: parsed as JsonObject[], preview, require_complete: true, allow_unverified: false, allow_partial: false });
      if (generation !== version.current) return;
      setResult(next);
      if (next.saved && next.proposal) {
        setProposal(next.proposal);
        const persisted = await api.noteProposal(next.proposal.id);
        if (generation === version.current) setProposal(persisted);
      }
    } catch (e) { if (generation === version.current) setError(errorText(e)); }
    finally { if (generation === version.current) setBusy(false); }
  }
  return <div className="research-save">
    <button onClick={() => setOpen(!open)}>Save as note proposal</button>
    {open && <div>
      <p>Strict numeric verification uses this turn's frozen evidence. It checks recognized numeric tokens, not all prose, Chinese numerals or causal claims. A proposal is never applied automatically.</p>
      <label>Note path<input aria-label="Note path" value={path} disabled={busy} placeholder="research/answer.md" onChange={e => { invalidate(); setPath(e.target.value); }} /></label>
      <p>Preview first: use report.tokens ordinal (zero-based) or span, plus run_id, metric_key and statistic (count, mean, min, max or point). Ambiguous points may also need record_id or receipt_address. Bare numbers are not inferred; bindings must match an exact frozen value. Edit JSON and preview again.</p>
      <label>Explicit numeric bindings (JSON array of objects)<textarea aria-label="Numeric bindings" value={bindings} disabled={busy} onChange={e => { invalidate(); setBindings(e.target.value); }} /></label>
      <button disabled={busy || !path.trim()} onClick={() => verify(true)}>Preview verification</button>
      <button disabled={busy || !result?.complete || result.saved} onClick={() => verify(false)}>Create verified proposal</button>
      {error && <p role="alert" className="research-error">{error}</p>}
      {result && <><p role="status">{result.saved ? 'Pending review proposal created — not applied.' : result.complete ? 'Verification complete; no proposal saved yet.' : 'Not saved: numeric verification is ambiguous or incomplete. Add explicit bindings and preview again.'}</p><details open><summary>Numeric verification report · ordinal / span / status / candidates</summary><pre>{pretty(result.report)}</pre></details><Details title="Verified text and complete result" value={result} /></>}
      {proposal && <section><h4>notes.change · {proposal.path} · {proposal.status}</h4><p>Proposal <code>{proposal.id}</code> is persisted separately. Review and apply explicitly with the Notes API/CLI; this page never applies it.</p>{typeof proposal.diff === 'string' && <pre>{proposal.diff}</pre>}<div className="research-diff"><div><h4>Before</h4><pre>{proposal.before_text ?? '(new note)'}</pre></div><div><h4>After</h4><pre>{proposal.after_text}</pre></div></div><Details title="Persisted proposal" value={proposal} /></section>}
    </div>}
  </div>;
}

function Permission({ event, resolved, active, decide }: { event: ThreadEvent; resolved: boolean; active: boolean; decide: (id: string, option: string | null) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now());
  const [submitted, setSubmitted] = useState(false);
  const payload = event.payload;
  const expiry = typeof payload.expires_at === 'number' ? payload.expires_at * 1000 : 0;
  useEffect(() => { if (resolved || !active) return; const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, [resolved, active]);
  const disabled = busy || submitted || resolved || !active || (expiry > 0 && now >= expiry);
  async function choose(option: string | null) {
    setBusy(true); setError('');
    try { await decide(String(payload.id), option); setSubmitted(true); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  const options = Array.isArray(payload.options) ? payload.options : [];
  return <section className="research-permission"><h4>Permission request</h4><Details title="Requested tool and options" value={payload} />
    <p>{resolved ? 'Resolved' : !active ? 'Turn ended' : submitted ? 'Decision submitted; waiting for agent' : expiry && now >= expiry ? 'Expired — late decisions are rejected' : expiry ? `Expires ${new Date(expiry).toLocaleTimeString()}` : 'Awaiting explicit decision'}</p>
    {options.map((option: JsonValue, i) => {
      if (!option || typeof option !== 'object' || Array.isArray(option)) return null;
      return <button key={i} disabled={disabled} onClick={() => choose(String(option.optionId))}>{String(option.name ?? option.optionId)} ({String(option.kind)})</button>;
    })} <button disabled={disabled} onClick={() => choose(null)}>Deny / cancel permission</button>
    {error && <p role="alert" className="research-error">{error}</p>}
  </section>;
}

/** Keyed session prevents requests, edits or frozen previews leaking between pages. */
export function ResearchPage(props: ResearchPageProps) {
  return <ResearchSession key={`${props.projectId}/${props.pageId}/${props.authenticated}`} {...props} />;
}
function ResearchSession({ api, projectId, pageId, authenticated, onNavigate, onChanged, theme }: ResearchPageProps) {
  const [page, setPage] = useState<PageRecord | null>(null);
  const [view, setView] = useState<PageView>({});
  const [profiles, setProfiles] = useState<AgentProfile[]>([]);
  const [profile, setProfile] = useState('');
  const [message, setMessage] = useState('');
  const [removed, setRemoved] = useState<string[]>([]);
  const [preview, setPreview] = useState<ContextSnapshot | null>(null);
  const [stale, setStale] = useState(false);
  const [externalChanged, setExternalChanged] = useState(false);
  const [invalidBounds, setInvalidBounds] = useState({ selection: false, range: false });
  const invalidSmooth = !Number.isFinite(view.smooth ?? 0) || (view.smooth ?? 0) < 0 || (view.smooth ?? 0) >= 1;
  const invalidView = invalidBounds.selection || invalidBounds.range || invalidSmooth;
  function validity(key: 'selection' | 'range', valid: boolean) {
    setInvalidBounds(previous => previous[key] === !valid ? previous : { ...previous, [key]: !valid });
  }
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [metric, setMetric] = useState<MetricQueryResult | null>(null);
  const [metricRefresh, setMetricRefresh] = useState(0);
  const [metricError, setMetricError] = useState('');
  const [metricLoading, setMetricLoading] = useState(false);
  const metricQueryKey = useRef('');
  const metricInFlight = useRef(0);
  const [events, setEvents] = useState<ThreadEvent[]>([]);
  const [connection, setConnection] = useState<ConnectionStatus>('connecting');
  const [syncError, setSyncError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [confirm, setConfirm] = useState<'close' | 'restore' | null>(null);
  const alive = useRef(true);
  const editVersion = useRef(0);
  const eventsRef = useRef<ThreadEvent[]>([]);
  const pageRef = useRef<PageRecord | null>(null);
  const previewRef = useRef<ContextSnapshot | null>(null);
  const sendKey = useRef<{ snapshot: string; key: string } | null>(null);
  const [sendPending, setSendPending] = useState(false);
  const [localTurn, setLocalTurn] = useState<{ id: string; status: string } | null>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  function invalidate() { editVersion.current++; setPreview(null); previewRef.current = null; setStale(false); }
  function editView(next: PageView) { invalidate(); setView(next); }
  function acceptPage(next: PageRecord) { pageRef.current = next; setPage(next); }
  useEffect(() => {
    const abort = new AbortController();
    if (!authenticated) return () => abort.abort();
    api.page(projectId, pageId, abort.signal).then(next => {
      if (abort.signal.aborted) return;
      acceptPage(next); setView(next.view); invalidate(); setExternalChanged(false); setError('');
    }).catch(e => { if (!abort.signal.aborted) setError(errorText(e)); });
    api.agents(abort.signal).then(next => { if (!abort.signal.aborted) setProfiles(next); }).catch(e => { if (!abort.signal.aborted) setError(errorText(e)); });
    return () => abort.abort();
  }, [api, projectId, pageId, authenticated, refresh]);

  useEffect(() => {
    if (!page || !authenticated) return;
    if (invalidSmooth) { setMetric(null); setMetricError('Smoothing must be finite and in [0, 1).'); setMetricLoading(false); return; }
    const abort = new AbortController();
    const key = JSON.stringify([page.id, view.x_axis, view.range, view.producer_ids, view.smooth]);
    if (metricQueryKey.current !== key) { metricQueryKey.current = key; setMetric(null); }
    setMetricError(''); setMetricLoading(true); metricInFlight.current++;
    api.query(projectId, { run_ids: page.runs, metric_keys: [page.metric_key], x_axis: view.x_axis ?? 'step', max_points: 2000, smooth: view.smooth ?? 0, range: view.range, ...(view.producer_ids ? { producer_ids: view.producer_ids } : {}) }, abort.signal)
      .then(data => { if (!abort.signal.aborted) setMetric(data); }).catch(e => { if (!abort.signal.aborted) setMetricError(errorText(e)); })
      .finally(() => { metricInFlight.current--; if (!abort.signal.aborted) setMetricLoading(false); });
    return () => abort.abort();
  }, [api, projectId, page?.id, page?.revision, authenticated, view.x_axis, view.range, view.producer_ids, view.smooth, invalidSmooth, metricRefresh]);

  const threadId = page?.thread_id;
  useEffect(() => {
    if (!threadId || !authenticated) return;
    let stopped = false;
    let syncing = false;
    let again = false;
    let wsStatus: ConnectionStatus = 'connecting';
    let metricTimer: ReturnType<typeof setTimeout> | undefined;
    const invalidateMetric = () => {
      if (metricTimer !== undefined || stopped) return;
      metricTimer = setTimeout(() => {
        metricTimer = undefined;
        if (stopped) return;
        if (metricInFlight.current) { invalidateMetric(); return; }
        setMetricRefresh(n => n + 1);
      }, 250);
    };
    const abort = new AbortController();
    function merge(batch: ThreadEvent[]) {
      if (stopped) return;
      eventsRef.current = reconcileEvents(eventsRef.current, batch, threadId!);
      setEvents(eventsRef.current);
    }
    async function catchup() {
      if (syncing) { again = true; return; }
      syncing = true;
      try {
        do {
          again = false;
          let batch: ThreadEvent[];
          do {
            const after = contiguousSeq(eventsRef.current);
            batch = await api.events(projectId, threadId!, after, abort.signal);
            if (stopped) return;
            merge(batch);
            if (batch.length && contiguousSeq(eventsRef.current) === after) throw new Error('Thread event gap; catch-up will retry without skipping evidence.');
          } while (batch.length === 500);
        } while (again && !stopped);
        setSyncError('');
        const latest = await api.page(projectId, pageId, abort.signal);
        if (!stopped && latest.revision !== pageRef.current?.revision) {
          acceptPage(latest); setExternalChanged(true);
          if (previewRef.current && latest.revision !== previewRef.current.payload.page_revision) setStale(true);
        }
      } catch (e) { if (!stopped) setSyncError(errorText(e)); }
      finally { syncing = false; }
    }
    const unsubscribe = api.subscribe(projectId, () => { invalidateMetric(); void catchup(); }, status => {
      wsStatus = status;
      if (!stopped) { setConnection(status); if (status !== 'unauthorized') void catchup(); }
    }, { threadId, after: contiguousSeq(eventsRef.current), onEvent: event => { merge([event]); void catchup(); } });
    void catchup();
    // One non-overlapping bounded request loop, including WS outages and silent lost events.
    const timer = setInterval(() => {
      if (wsStatus === 'unauthorized') return;
      void catchup();
      if (wsStatus !== 'live' || [...turnStates(eventsRef.current).values()].some(isActive)) invalidateMetric();
    }, 4000);
    return () => { stopped = true; abort.abort(); clearInterval(timer); if (metricTimer !== undefined) clearTimeout(metricTimer); unsubscribe(); };
  }, [api, projectId, pageId, threadId, authenticated]);

  const states = turnStates(events);
  if (localTurn && (!states.has(localTurn.id) || (localTurn.status === 'cancelling' && isActive(states.get(localTurn.id)!)))) states.set(localTurn.id, localTurn.status);
  const activeTurns = [...states].filter(([, status]) => isActive(status));
  const selectedProfile = profiles.find(p => p.id === profile && p.enabled && p.available);
  const dirtyView = !!page && pretty(page.view) !== pretty(view);
  const locked = !!busy || sendPending;
  async function saveView() {
    if (!page) return;
    if (externalChanged || invalidView) throw new Error('Reload the externally changed page or correct invalid bounds before saving a view.');
    const next = await api.patchPage(projectId, page.id, { expected_revision: page.revision, view });
    if (alive.current) { acceptPage(next); setView(next.view); onChanged?.(); }
    return next;
  }
  async function compile() {
    const version = editVersion.current;
    setBusy('compile'); setError(''); invalidate();
    const compileVersion = editVersion.current;
    try {
      const saved = dirtyView ? await saveView() : page;
      if (!saved || !alive.current) return;
      const snapshot = await api.compileContext(projectId, { page_id: saved.id, message, agent: profile, removed });
      if (!alive.current || compileVersion !== editVersion.current) return;
      const latest = await api.page(projectId, pageId);
      if (!alive.current || compileVersion !== editVersion.current) return;
      acceptPage(latest); setPreview(snapshot); previewRef.current = snapshot;
      const changed = latest.revision !== snapshot.payload.page_revision || saved.revision !== snapshot.payload.page_revision;
      setStale(changed); setExternalChanged(changed);
      sendKey.current = { snapshot: snapshot.id, key: crypto.randomUUID() };
    } catch (e) { if (alive.current && version <= editVersion.current) setError(errorText(e)); }
    finally { if (alive.current) setBusy(''); }
  }
  async function send() {
    if (!preview || stale || !page || !selectedProfile || !sendKey.current || sendKey.current.snapshot !== preview.id) return;
    setBusy('send'); setError('');
    let attemptedStart = false;
    try {
      // Verify CAS freshness, but never recompile or alter the frozen outgoing texts.
      const latest = await api.page(projectId, pageId);
      if (!alive.current) return;
      acceptPage(latest);
      if (latest.revision !== preview.payload.page_revision || latest.status !== 'open') { setStale(true); setExternalChanged(true); throw new Error('Page changed externally. Review a new preview before sending.'); }
      attemptedStart = true;
      const turn = await api.startTurn(projectId, page.thread_id, { snapshot_id: preview.id, request_key: sendKey.current.key });
      if (!alive.current) return;
      setSendPending(false); setLocalTurn(turn); invalidate(); onChanged?.();
    } catch (e) {
      if (!alive.current) return;
      // Ambiguous transport failures retain this exact snapshot/key; retry does not create a new turn.
      if (uncertainSend(attemptedStart, e instanceof ApiError ? e.status : undefined)) setSendPending(true);
      else { setSendPending(false); if (e instanceof ApiError && e.status === 409) setStale(true); }
      setError(errorText(e));
    } finally { if (alive.current) setBusy(''); }
  }
  async function mutate() {
    if (!page || !confirm) return;
    setBusy(confirm); setError('');
    try {
      const next = await api.patchPage(projectId, page.id, { expected_revision: page.revision, status: confirm === 'close' ? 'closed' : 'open' });
      if (alive.current) { acceptPage(next); invalidate(); setConfirm(null); onChanged?.(); }
    } catch (e) { if (alive.current) setError(errorText(e)); }
    finally { if (alive.current) setBusy(''); }
  }
  const series: ChartSeries[] = (metric?.series ?? []).map((s, i) => ({ id: s.run_id, name: s.run_id, color: colors[i % colors.length], data: s.points.filter(p => p.y !== null && Number.isFinite(p.y)).map(p => [p.x, p.y!] as [number, number]) }));
  const resolvedPermissions = new Set(events.filter(e => e.type === 'permission.resolved').map(e => String(e.payload.id)));
  return <section className="research-page">
    <header><button onClick={() => onNavigate()}>← Research history</button><h2>{page?.metric_key ?? 'Research page'}</h2><button disabled={locked} onClick={() => setRefresh(n => n + 1)}>Reload saved page</button></header>
    {!authenticated && <p>Authenticate to access this page.</p>}
    {error && <p role="alert" className="research-error">{error}</p>}
    {page && <>
      <p>{page.runs.join(', ')} · {page.status} · revision {page.revision} · thread <code>{page.thread_id}</code> · {connection}</p>
      <div className="research-actions"><button disabled={locked} onClick={() => setConfirm(page.status === 'open' ? 'close' : 'restore')}>{page.status === 'open' ? 'Close page' : 'Restore page'}</button></div>
      {confirm && <section className="research-confirm" role="alertdialog" aria-label="Confirm page change"><p>Confirm {confirm} at revision {page.revision}? {confirm === 'close' ? 'Active work will be cancelled. The thread is retained.' : 'This restores the existing page and thread.'}</p><button disabled={locked} onClick={mutate}>Confirm {confirm}</button> <button disabled={locked} onClick={() => setConfirm(null)}>Keep unchanged</button></section>}
      <section className="research-panel"><h3>Current metric view</h3><p>Live chart refreshes independently. A frozen preview below retains its own read-time data and is not recomputed by source updates.</p>
        <fieldset disabled={locked || page.status !== 'open'} className="research-controls">
          <label>X axis<select aria-label="Research X axis" value={view.x_axis ?? 'step'} onChange={e => editView({ ...view, x_axis: e.target.value as XAxis, selection: null, range: null })}>{(['step', 'timestamp', 'record', 'defined'] as const).map(axis => <option key={axis}>{axis}</option>)}</select></label>
          <label>Smoothing<input type="number" min="0" max="0.99" step="0.05" value={view.smooth ?? 0} onChange={e => editView({ ...view, smooth: Number(e.target.value) })} /></label>
          <Bounds label="Selection" value={view.selection} onDraft={invalidate} onValidity={valid => validity('selection', valid)} onChange={value => editView({ ...view, selection: value })} />
          <Bounds label="Chart range" value={view.range} onDraft={invalidate} onValidity={valid => validity('range', valid)} onChange={value => editView({ ...view, range: value })} />
          <button disabled={!dirtyView || invalidView || externalChanged} onClick={async () => { setBusy('save'); setError(''); try { await saveView(); if (alive.current) invalidate(); } catch (e) { if (alive.current) setError(errorText(e)); } finally { if (alive.current) setBusy(''); } }}>Save view (CAS)</button>
        </fieldset>
        {externalChanged && <p role="alert" className="research-error">Page revision changed externally. Reload saved page before editing or compiling; the existing preview is stale.</p>}
        <p>From/To are {view.x_axis ?? 'step'} coordinates. Defined-axis 300–450 is not a storage-step address. Axis changes clear old bounds. {dirtyView ? 'Unsaved view — preview saves it first.' : 'Saved view.'}</p>
        {metricLoading && <p role="status">Updating current metric view; previous successful data stays visible until the request completes.</p>}
        {metricError && <p role="alert" className="research-error">{metricError} The last successful chart, if shown, may be stale.</p>}
        <Chart theme={theme} series={series} smooth={0} height={290} selection={view.selection ? { from: view.selection[0], to: view.selection[1] } : null} onSelect={!locked && page.status === 'open' ? (from, to) => editView({ ...view, selection: [from, to] }) : undefined} />
        <p>Smoothing is computed by the server over complete source observations before sampling. Frozen evidence and statistics use unsmoothed values, not the plotted EMA.</p>
        {metric && !series.some(s => s.data.length) && <p>No finite points returned for this metric, axis and chart range.</p>}
        {metric && <Details title="Live metric query statistics and axis definitions" value={{ x_axis: metric.x_axis, axis_definitions: metric.axis_definitions, series: metric.series.map(s => ({ run_id: s.run_id, count: s.statistics.count, mean: s.statistics.mean, original_count: s.original_count, downsampled: s.downsampled })) }} />}
      </section>
      <MetricDefinition api={api} projectId={projectId} page={page} />
      <ChartComments key={page.id} api={api} projectId={projectId} page={page} />
      <section className="research-panel"><h3>Persistent thread</h3>{syncError && <p role="alert" className="research-error">Catch-up: {syncError}</p>}
        {!events.length && <p>No persisted events loaded.</p>}
        {[...states].map(([turnId, status]) => <article className="research-turn" key={turnId}><header><h4>Turn {turnId}</h4><span>{status}</span>{isActive(status) && <button onClick={async () => { try { const result = await api.cancelTurn(projectId, page.thread_id, turnId); if (alive.current) setLocalTurn({ id: turnId, status: result.status }); } catch (e) { if (alive.current) setError(errorText(e)); } }}>Cancel active turn</button>}</header>
          {events.filter(e => e.turn_id === turnId).map(event => {
            if (event.type === 'user.message') return <div key={event.seq}><h4>User</h4><pre>{String(event.payload.text ?? '')}</pre><Details title={`#${event.seq} Frozen send receipt`} value={event.payload} /></div>;
            if (event.type === 'acp.agent_message_chunk') {
              const content = event.payload.content;
              return <div key={event.seq} className="research-agent-text">{content && typeof content === 'object' && !Array.isArray(content) && content.type === 'text' ? <span>{String(content.text ?? '')}</span> : <Details title={`#${event.seq} Agent content`} value={event.payload} />}</div>;
            }
            if (event.type === 'permission.requested') return <Permission key={event.seq} event={event} active={isActive(status)} resolved={resolvedPermissions.has(String(event.payload.id))} decide={async (id, option) => { await api.decidePermission(projectId, page.thread_id, id, option); }} />;
            return <Details key={event.seq} title={`#${event.seq} ${event.type}${typeof event.payload.title === 'string' ? ' · ' + event.payload.title : ''}${typeof event.payload.status === 'string' ? ' · ' + event.payload.status : ''}`} value={event.payload} />;
          })}
          {status === 'completed' && <SaveNote api={api} projectId={projectId} threadId={page.thread_id} turnId={turnId} />}
        </article>)}
        {events.filter(e => !e.turn_id).map(e => <Details key={e.seq} title={`#${e.seq} ${e.type}`} value={e.payload} />)}
      </section>
      <section className="research-panel"><h3>Ask about this metric</h3>
        <fieldset disabled={locked || page.status !== 'open'}>
          <label>Agent profile<select aria-label="Agent profile" value={profile} onChange={e => { invalidate(); setProfile(e.target.value); }}><option value="">Select an available backend profile</option>{profiles.map(p => <option key={p.id} value={p.id} disabled={!p.enabled || !p.available}>{p.label} — {p.reason}</option>)}</select></label>
          {!profiles.some(p => p.enabled && p.available) && <p role="status">No available agent. Enable a backend profile and install its executable; no synthetic agent is substituted.</p>}
          {selectedProfile && <Details title="Backend profile capabilities" value={selectedProfile} />}
          <label>Message<textarea aria-label="Message" rows={5} value={message} onChange={e => { invalidate(); setMessage(e.target.value); }} /></label>
          <details><summary>Optional context removals</summary>{['code', 'brief', 'card', 'notes', 'ideas', 'comments'].map(kind => <label key={kind}><input type="checkbox" checked={removed.includes(kind)} onChange={e => { invalidate(); setRemoved(e.target.checked ? [...removed, kind] : removed.filter(x => x !== kind)); }} />Remove {kind}</label>)}</details>
          <button disabled={!selectedProfile || !message.trim() || activeTurns.length > 0 || invalidView || externalChanged} onClick={compile}>Save view & preview frozen prompt</button>
        </fieldset>
        {preview && <><PromptPreview snapshot={preview} />{stale && <p role="alert" className="research-error">External page revision changed. This preview cannot be sent; compile and review a new snapshot.</p>}<button disabled={!!busy || stale || !selectedProfile || (!sendPending && activeTurns.length > 0)} onClick={send}>{sendPending ? 'Retry same frozen send (same request key)' : 'Send frozen snapshot'}</button></>}
        {sendPending && <p role="alert">Send outcome is uncertain. Editing is locked. Retry the same frozen snapshot and request key; do not create a duplicate turn.</p>}
        {busy && <p role="status">{busy}…</p>}
      </section>
    </>}
  </section>;
}

function Bounds({ label, value, onChange, onDraft, onValidity }: { label: string; value?: [number, number] | null; onChange: (value: [number, number] | null) => void; onDraft: () => void; onValidity: (valid: boolean) => void }) {
  const [from, setFrom] = useState(value ? String(value[0]) : '');
  const [to, setTo] = useState(value ? String(value[1]) : '');
  useEffect(() => { setFrom(value ? String(value[0]) : ''); setTo(value ? String(value[1]) : ''); }, [value]);
  const valid = !!from.trim() && !!to.trim() && boundsValid(from, to);
  const applied = boundsApplied(from, to, value);
  useEffect(() => { onValidity(applied); }, [applied, onValidity]);
  return <div className="research-bounds" role="group" aria-label={label}><strong>{label}</strong><label>From<input aria-label={`${label} from`} type="number" value={from} onChange={e => { onDraft(); onValidity(false); setFrom(e.target.value); }} /></label><label>To<input aria-label={`${label} to`} type="number" value={to} onChange={e => { onDraft(); onValidity(false); setTo(e.target.value); }} /></label><button disabled={!valid} onClick={() => onChange([Number(from), Number(to)])}>Set bounds</button><button onClick={() => { setFrom(''); setTo(''); onValidity(true); onChange(null); }}>Clear</button>{!valid && (from || to) ? <span>Enter ordered finite bounds.</span> : !applied ? <span>Set bounds to apply edits before saving or previewing.</span> : null}</div>;
}
