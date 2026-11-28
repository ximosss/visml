import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Chart } from './components/Chart';
import { Api, ApiError } from './lib/api';
import type { Project, Run, Metric, MetricQueryResult } from './lib/api';
import type { PageRecord } from './lib/researchTypes';
import { parseLiveRoute, liveHref } from './lib/liveRoute';
import type { LiveSection } from './lib/liveRoute';
import { ResearchPage } from './ResearchPage';
import { ResearchHistory } from './ResearchHistory';
import './live.css';

type Status = 'connecting' | 'live' | 'reconnecting' | 'unauthorized';
type OpenIntent = { metric_key: string; run_ids: string[]; view: { x_axis: 'defined' | 'step' | 'record' | 'timestamp'; smooth: number; selection: [number, number] | null; range: [number, number] | null } };
const COLORS = ['#5b8def', '#3fb97f', '#d9a441', '#b78deb', '#ef827d', '#64c9ce', '#e4a6d3', '#a7bc70'];
const route = () => parseLiveRoute(location.hash);
const href = liveHref;
function message(error: unknown) { return error instanceof Error ? error.message : 'Request failed'; }
function text(value: unknown): string { return value == null ? 'Not recorded' : typeof value === 'object' ? JSON.stringify(value) : String(value); }
function number(value: unknown) { return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString(undefined, { maximumSignificantDigits: 6 }) : '—'; }

function JsonDetails({ title, value }: { title: string; value: unknown }) {
  return <details className="live-json"><summary>{title}</summary><pre>{JSON.stringify(value, null, 2) ?? 'Not recorded'}</pre></details>;
}
function ErrorBox({ error, retry }: { error: string; retry: () => void }) {
  return <div className="live-error" role="alert">{error} <button onClick={retry}>Retry</button></div>;
}

export default function LiveApp() {
  const [current, setCurrent] = useState(route);
  const [token, setToken] = useState('');
  const [draft, setDraft] = useState('');
  const api = useMemo(() => new Api(token), [token]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const onHash = () => setCurrent(route());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError('');
    api.projects(controller.signal).then(rows => {
      if (controller.signal.aborted) return;
      setProjects(rows);
      if (!route().project && rows.length) {
        const preferred = rows.find(p => p.id === 'bird-text2sql-rl') ?? rows[0];
        location.replace(href(preferred.id, 'overview'));
      }
    }).catch(e => { if (!controller.signal.aborted) setError(message(e)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [api, retry]);
  function applyToken(e: FormEvent) { e.preventDefault(); setToken(draft); setDraft(''); }
  const project = projects.find(p => p.id === current.project);
  return <div className="live-app">
    <header className="live-header">
      <a className="live-brand" href="#/">visml <span>live tracking</span></a>
      <label>Project <select aria-label="Project" value={current.project} onChange={e => { location.hash = href(e.target.value, current.page === 'research' ? 'runs' : current.page); }}>
        {!project && <option value={current.project}>{current.project || 'Select project'}</option>}
        {projects.map(p => <option key={p.id} value={p.id}>{p.name || p.id}</option>)}
      </select></label>
      <form onSubmit={applyToken} className="live-auth">
        <label>Service token <input aria-label="Service token" type="password" autoComplete="off" value={draft} placeholder={token ? 'Token active (memory only)' : 'Optional for read-only GET'} onChange={e => setDraft(e.target.value)} /></label>
        <button type="submit">Apply</button>
        {token && <button type="button" onClick={() => { setToken(''); setDraft(''); }}>Clear token</button>}
      </form>
    </header>
    <div className="live-notice">Runs, Overview, research pages and History use the real service. Agent analysis requires an explicitly configured profile. Idea and Episode viewers are not connected. Tokens stay in memory, never in URLs or storage. Run lists, metric queries, and live updates require a service token. Project listing and metric catalog use read-only GET.</div>
    {error && <ErrorBox error={error} retry={() => setRetry(n => n + 1)} />}
    {loading && <p className="live-muted" role="status">Loading projects…</p>}
    {!loading && !error && !projects.length && <p>No projects returned by the service. Create or import a project first.</p>}
    {current.project && <ProjectPane key={`${current.project}:${token}`} api={api} projectId={current.project} project={project} page={current.page} pageId={current.pageId} authenticated={!!token} />}
  </div>;
}

function ProjectPane({ api, projectId, project, page, pageId, authenticated }: { api: Api; projectId: string; project?: Project; page: LiveSection; pageId?: string; authenticated: boolean }) {
  const [runs, setRuns] = useState<Run[]>([]);
  const [pages, setPages] = useState<PageRecord[]>([]);
  const [openIntent, setOpenIntent] = useState<OpenIntent | null>(null);
  const openController = useRef<AbortController | null>(null);
  useEffect(() => () => openController.current?.abort(), []);
  const [runsLoaded, setRunsLoaded] = useState(false);
  const selectionInitialized = useRef(false);
  const [catalog, setCatalog] = useState<Metric[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [detailId, setDetailId] = useState('');
  const [detail, setDetail] = useState<Run | null>(null);
  const [metric, setMetric] = useState('');
  const metricChosen = useRef(false);
  const [rangeFrom, setRangeFrom] = useState('');
  const [rangeTo, setRangeTo] = useState('');
  const [range, setRange] = useState<[number, number] | null>(null);
  const [rangeError, setRangeError] = useState('');
  function applyRange(e: FormEvent) {
    e.preventDefault();
    if (!rangeFrom.trim() && !rangeTo.trim()) { setRange(null); setRangeError(''); return; }
    const from = Number(rangeFrom), to = Number(rangeTo);
    if (!rangeFrom.trim() || !rangeTo.trim() || !Number.isFinite(from) || !Number.isFinite(to) || from > to) {
      setRangeError('Enter two finite axis values with From ≤ To, or clear both.'); return;
    }
    setRange([from, to]); setRangeError('');
  }
  const [axis, setAxis] = useState<'defined' | 'step' | 'record' | 'timestamp'>('defined');
  const [result, setResult] = useState<MetricQueryResult | null>(null);
  const [runSearch, setRunSearch] = useState('');
  const [metricSearch, setMetricSearch] = useState('');
  const [status, setStatus] = useState<Status>('connecting');
  const [revision, setRevision] = useState(0);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const busy = useRef(0);
  const dirty = useRef(false);
  const retry = () => { dirty.current = true; };
  // A burst of events is one refresh. Wait for all active requests before refreshing
  // again, rather than cancelling a slow query on every training log event.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (dirty.current && busy.current === 0) { dirty.current = false; setRevision(n => n + 1); }
    }, 700);
    if (!authenticated) setStatus('unauthorized');
    const stop = authenticated ? api.subscribe(projectId, () => { dirty.current = true; }, s => {
      setStatus(s);
      if (s === 'live') dirty.current = true;
    }) : () => {};
    return () => { clearInterval(timer); stop(); };
  }, [api, projectId, authenticated]);

  useEffect(() => {
    const controller = new AbortController();
    busy.current++;
    setPending(p => ({ ...p, data: true }));
    setErrors(e => ({ ...e, runs: '', catalog: '', pages: '' }));
    const loadRuns = (authenticated ? api.runs(projectId, controller.signal) : Promise.resolve([] as Run[])).then(rows => {
      if (controller.signal.aborted) return;
      setRuns(rows);
      setRunsLoaded(authenticated);
      const initializeSelection = !selectionInitialized.current;
      selectionInitialized.current = true;
      setSelected(ids => initializeSelection ? rows.slice(0, 1).map(r => r.id) : ids.filter(id => rows.some(r => r.id === id)));
      setDetailId(id => rows.some(r => r.id === id) ? id : rows[0]?.id ?? '');
    }).catch(e => { if (!controller.signal.aborted) setErrors(prev => ({ ...prev, runs: message(e) })); });
    const loadCatalog = api.catalog(projectId, controller.signal).then(rows => {
      if (controller.signal.aborted) return;
      setCatalog(rows);
      setMetric(key => {
        const preferred = rows.find(m => m.numeric && m.key === project?.primary_metric);
        if (!metricChosen.current && preferred) return preferred.key;
        return rows.some(m => m.key === key && m.numeric) ? key : (rows.find(m => m.numeric && /reward|eval/i.test(m.key)) ?? rows.find(m => m.numeric))?.key ?? '';
      });
    }).catch(e => { if (!controller.signal.aborted) setErrors(prev => ({ ...prev, catalog: message(e) })); });
    const loadPages = (authenticated ? api.pages(projectId, controller.signal) : Promise.resolve([] as PageRecord[])).then(rows => {
      if (!controller.signal.aborted) setPages(rows);
    }).catch(e => { if (!controller.signal.aborted) setErrors(prev => ({ ...prev, pages: message(e) })); });
    Promise.all([loadRuns, loadCatalog, loadPages]).finally(() => {
      busy.current--;
      if (!controller.signal.aborted) setPending(p => ({ ...p, data: false }));
    });
    return () => controller.abort();
  }, [api, projectId, revision, authenticated, project?.primary_metric]);

  useEffect(() => {
    setDetail(null);
    if (!detailId) return;
    const controller = new AbortController();
    busy.current++; setPending(p => ({ ...p, detail: true })); setErrors(e => ({ ...e, detail: '' }));
    api.run(projectId, detailId, controller.signal).then(row => { if (!controller.signal.aborted) setDetail(row); })
      .catch(e => { if (!controller.signal.aborted) setErrors(prev => ({ ...prev, detail: message(e) })); })
      .finally(() => { busy.current--; if (!controller.signal.aborted) setPending(p => ({ ...p, detail: false })); });
    return () => controller.abort();
  }, [api, projectId, detailId, revision]);

  const selectionKey = JSON.stringify(selected);
  useEffect(() => {
    setResult(null); setErrors(e => ({ ...e, chart: '' })); setPending(p => ({ ...p, chart: false }));
    if (!authenticated || !metric || !selected.length || page !== 'runs') return;
    const controller = new AbortController();
    busy.current++; setPending(p => ({ ...p, chart: true }));
    api.query(projectId, { run_ids: selected, metric_keys: [metric], x_axis: axis, max_points: 500, range }, controller.signal)
      .then(data => { if (!controller.signal.aborted) setResult(data); })
      .catch(e => { if (!controller.signal.aborted) setErrors(prev => ({ ...prev, chart: message(e) })); })
      .finally(() => { busy.current--; if (!controller.signal.aborted) setPending(p => ({ ...p, chart: false })); });
    return () => controller.abort();
  // Serialized IDs prevent data refreshes with unchanged selection from restarting queries.
  }, [api, projectId, selectionKey, metric, axis, revision, authenticated, page, range]);

  async function openResearch(choice?: 'new' | 'restore', previousIntent?: OpenIntent) {
    if (!authenticated || pending.open) return;
    const intent = previousIntent ?? { metric_key: metric, run_ids: [...selected], view: { x_axis: axis, smooth: 0, selection: range, range } };
    if (!intent.run_ids.length || !intent.metric_key) return;
    openController.current?.abort();
    const controller = new AbortController();
    openController.current = controller;
    setPending(p => ({ ...p, open: true })); setErrors(e => ({ ...e, open: '' }));
    try {
      let record = await api.openPage(projectId, { ...intent, ...(choice ? { choice } : {}) }, controller.signal);
      if (controller.signal.aborted) return;
      // Existing pages preserve their view on open; explicitly persist the requested
      // chart axis/selection using CAS, never silently relabel a stored-step selection.
      const view = { ...record.view, ...intent.view };
      if (JSON.stringify(record.view) !== JSON.stringify(view)) record = await api.patchPage(projectId, record.id, { expected_revision: record.revision, view }, controller.signal);
      if (controller.signal.aborted) return;
      setOpenIntent(null); dirty.current = true;
      const currentRoute = route();
      if (currentRoute.project === projectId && currentRoute.page === 'runs') location.hash = href(projectId, 'research', record.id);
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e instanceof ApiError && e.status === 409 && !choice) setOpenIntent(intent);
      else setErrors(prev => ({ ...prev, open: message(e) }));
    } finally { if (!controller.signal.aborted) setPending(p => ({ ...p, open: false })); }
  }
  const numericMetrics = catalog.filter(m => m.numeric);
  const matches = numericMetrics.filter(m => m.key.toLowerCase().includes(metricSearch.toLowerCase()));
  const visibleRuns = runs.filter(r => `${r.id} ${r.name} ${r.status} ${r.source}`.toLowerCase().includes(runSearch.toLowerCase()));
  const counts = (field: 'status' | 'source') => runs.reduce<Record<string, number>>((out, r) => { const key = String(r[field] ?? 'unknown'); out[key] = (out[key] ?? 0) + 1; return out; }, {});
  const groups = [...new Set(runs.flatMap(r => r.groups ?? []))];
  return <main className="live-project">
    <div className="live-project-heading"><div><h1>{project?.name || projectId}</h1><code>{projectId}</code></div>
      <span className={`live-status ${status}`} role="status">{authenticated ? status : 'Token needed for runs / live'}</span>
      <button onClick={retry}>{Object.values(pending).some(Boolean) ? 'Refreshing…' : 'Refresh / retry'}</button>
    </div>
    {status === 'unauthorized' && authenticated && <div className="live-error">Live authorization failed. Replace the service token above; GET access may still work.</div>}
    {status === 'reconnecting' && <p className="live-notice">Live connection lost; reconnecting. Displayed data may be stale. Refresh is available.</p>}
    <nav className="live-nav"><a aria-current={page === 'overview' ? 'page' : undefined} href={href(projectId, 'overview')}>Overview</a><a aria-current={page === 'runs' ? 'page' : undefined} href={href(projectId, 'runs')}>Runs{runsLoaded ? ` (${runs.length})` : ''}</a><a aria-current={page === 'history' ? 'page' : undefined} href={href(projectId, 'history')}>History</a>{pages.filter(p => p.status === 'open').map(p => <a key={p.id} aria-current={page === 'research' && pageId === p.id ? 'page' : undefined} href={href(projectId, 'research', p.id)} title={p.runs.join(', ')}>{p.metric_key}</a>)}</nav>
    {!authenticated && <p className="live-notice">Enter and Apply a service token above to load the run list and connect live updates. Projects and the metric catalog can be browsed without a token; run counts below are unavailable until connected.</p>}
    {errors.runs && <ErrorBox error={errors.runs} retry={retry} />}
    {errors.catalog && <ErrorBox error={errors.catalog} retry={retry} />}
    {errors.pages && <ErrorBox error={errors.pages} retry={retry} />}
    {pending.data && <p className="live-muted" role="status">Loading runs and metric catalog…</p>}
    {page === 'overview' ? <div className="live-overview">
      <section className="live-card"><h2>Project metadata</h2>{project ? <><p>{project.brief || 'No brief recorded.'}</p><dl>{['repo', 'primary_metric', 'target', 'baseline_run'].map(key => <div key={key}><dt>{key}</dt><dd>{text(project[key as keyof Project])}</dd></div>)}</dl><JsonDetails title="All project metadata" value={project} /></> : <p className="live-muted">Project metadata not available in the project listing.</p>}</section>
      <section className="live-card"><h2>{runsLoaded && !errors.runs ? `${runs.length} runs · ${runs.reduce((n, r) => n + r.row_count, 0).toLocaleString()} source rows` : 'Run counts unavailable'}</h2><h3>Status</h3><div className="live-chips">{Object.entries(counts('status')).map(([k, n]) => <span key={k}>{k}: {n}</span>)}</div><h3>Sources</h3><div className="live-chips">{Object.entries(counts('source')).map(([k, n]) => <span key={k}>{k}: {n}</span>)}</div><p className="live-muted">Statuses are reported by the backend; unknown is not inferred as finished.</p></section>
      <section className="live-card"><h2>Group memberships</h2><p className="live-muted">Recorded group IDs (group definitions are not connected here).</p><div className="live-chips">{!runsLoaded ? 'Run memberships unavailable until runs load.' : groups.length ? groups.map(g => <span key={g}>{g} · {runs.filter(r => r.groups.includes(g)).length} runs</span>) : 'No group memberships recorded.'}</div></section>
    </div> : page === 'history' ? <ResearchHistory api={api} projectId={projectId} authenticated={authenticated} refreshKey={revision} onOpen={id => { location.hash = href(projectId, 'research', id); }} /> : page === 'research' && pageId ? <ResearchPage key={pageId} api={api} projectId={projectId} pageId={pageId} authenticated={authenticated} onNavigate={id => { dirty.current = true; location.hash = id ? href(projectId, 'research', id) : href(projectId, 'history'); }} onChanged={retry} /> : <div className="live-runs">
      <aside className="live-card live-runlist"><h2>Runs</h2><label>Search IDs, names, status, source<input value={runSearch} onChange={e => setRunSearch(e.target.value)} placeholder="Search actual runs" /></label><p className="live-muted">Compare up to 8 runs. Click an ID for details. {selected.length}/8 selected.</p>
        <button onClick={() => setSelected([])}>Clear selection</button>
        {runsLoaded && !pending.data && !visibleRuns.length && <p>No matching runs.</p>}
        <div className="live-runrows">{visibleRuns.map(r => <div className="live-runrow" key={r.id}>
          <input aria-label={`Compare ${r.id}`} type="checkbox" checked={selected.includes(r.id)} disabled={!selected.includes(r.id) && selected.length >= 8} onChange={e => setSelected(ids => e.target.checked ? [...ids, r.id].slice(0, 8) : ids.filter(id => id !== r.id))} />
          <button className={detailId === r.id ? 'active' : ''} onClick={() => setDetailId(r.id)}><strong>{r.name}</strong><code>{r.id}</code><span>{r.status} · {r.source}</span><span>{r.row_count.toLocaleString()} rows · last _step {text(r.last_step)}</span></button>
        </div>)}</div>
      </aside>
      <div className="live-runmain">
        <section className="live-card"><h2>Numeric metrics</h2><div className="live-controls"><label>Search catalog ({numericMetrics.length.toLocaleString()} numeric keys)<input value={metricSearch} onChange={e => setMetricSearch(e.target.value)} placeholder="reward, eval, loss…" /></label>
          <label>Metric<select aria-label="Metric" value={metric} onChange={e => { metricChosen.current = true; setMetric(e.target.value); }}>{metric && !matches.slice(0, 200).some(m => m.key === metric) && <option value={metric}>{metric}</option>}{!metric && <option value="">No numeric metric</option>}{matches.slice(0, 200).map(m => <option key={m.key} value={m.key}>{m.key}</option>)}</select></label>
          <label>X axis<select aria-label="X axis" value={axis} onChange={e => { setAxis(e.target.value as typeof axis); setRange(null); setRangeFrom(''); setRangeTo(''); setRangeError(''); }}><option value="defined">Defined metric axis (default)</option><option value="step">Stored _step</option><option value="record">Record ID</option><option value="timestamp">Timestamp (seconds)</option></select></label></div>
          <p className="live-muted">{matches.length.toLocaleString()} matching keys; first 200 shown. Search narrows the entire catalog. No smoothing. At most 500 points per run, min/max sampled by the server when needed.</p>
          <form className="live-range" onSubmit={applyRange}>
            <label>From (inclusive X)<input aria-label="Range from" inputMode="decimal" value={rangeFrom} onChange={e => setRangeFrom(e.target.value)} placeholder="Unbounded" /></label>
            <label>To (inclusive X)<input aria-label="Range to" inputMode="decimal" value={rangeTo} onChange={e => setRangeTo(e.target.value)} placeholder="Unbounded" /></label>
            <button type="submit">Apply range</button><button type="button" onClick={() => { setRange(null); setRangeFrom(''); setRangeTo(''); setRangeError(''); }}>Clear range</button>
          </form>
          {rangeError && <p className="live-error" role="alert">{rangeError}</p>}
          <p className="live-muted">Applied range: {range ? `${range[0]}–${range[1]} (inclusive)` : 'all X values'}. Uses each run's resolved X axis.</p>
          <h3 className="live-metric-title">{metric || 'No numeric metric recorded'}</h3>
          {!authenticated && <p className="live-notice">Enter a service token to query metrics (POST). Project listing and catalog remain available without one; the run list also requires a token.</p>}
          {errors.chart && <ErrorBox error={errors.chart} retry={retry} />}
          {pending.chart && <p role="status">Loading metric points…</p>}
          {!selected.length && <p>Select one or more runs to compare.</p>}
          {result && <MetricChart result={result} onSelect={(from, to) => { setRange([from, to]); setRangeFrom(String(from)); setRangeTo(String(to)); setRangeError(''); }} />}
          <button disabled={!authenticated || !selected.length || !metric || pending.open} onClick={() => void openResearch()}>{pending.open ? 'Opening research page…' : 'Open research page'}</button>
          {errors.open && <ErrorBox error={errors.open} retry={() => void openResearch()} />}
          {openIntent && <section className="live-notice" role="dialog" aria-label="Existing research history"><h3>A matching page is in History</h3><p>Restore its conversation or start a separate thread. The selected axis and range will be saved to the opened page.</p><button disabled={pending.open} onClick={() => void openResearch('restore', openIntent)}>Restore matching page</button><button disabled={pending.open} onClick={() => void openResearch('new', openIntent)}>Create separate page</button><button onClick={() => { openController.current?.abort(); setPending(p => ({ ...p, open: false })); setOpenIntent(null); }}>Cancel opening</button></section>}
          <p className="live-muted">Stored last_step / _step is the logging row step, not necessarily the declared training axis. Defined mode uses each metric's step_metric, or _step if none is declared. Missing axis values are omitted by the backend. Missing/nonfinite values are not plotted; lines connect finite observations, not proof of continuous coverage. Chart tooltip “x” means the selected X axis.</p>
        </section>
        <section className="live-card"><h2>Run detail</h2>{errors.detail && <ErrorBox error={errors.detail} retry={retry} />}{pending.detail && <p role="status">Loading run detail…</p>}{!detailId && <p>No run selected.</p>}{detail && <>
          <h3>{detail.name}</h3><code>{detail.id}</code><dl>{(['status', 'source', 'row_count', 'last_step', 'last_timestamp', 'revision', 'exit_code'] as const).map(k => <div key={k}><dt>{k}</dt><dd>{text(detail[k])}</dd></div>)}</dl>
          <h3>Tags</h3><div className="live-chips">{detail.tags.length ? detail.tags.map(t => <span key={t}>{t}</span>) : 'No tags recorded.'}</div>
          {detail.notes && <p>{detail.notes}</p>}
          <JsonDetails title="Config" value={detail.config} /><JsonDetails title="Summary (recorded values)" value={detail.summary} /><JsonDetails title="Provenance (recorded only)" value={detail.provenance} /><JsonDetails title="Full run detail, origins and attempts" value={detail} />
        </>}</section>
      </div>
    </div>}
  </main>;
}

function MetricChart({ result, onSelect }: { result: MetricQueryResult; onSelect?: (from: number, to: number) => void }) {
  const series = result.series.map((s, i) => ({
    id: s.run_id, name: s.run_id, color: COLORS[i % COLORS.length],
    data: s.points.filter(p => typeof p.x === 'number' && Number.isFinite(p.x) && typeof p.y === 'number' && Number.isFinite(p.y)).map(p => [p.x, p.y as number] as [number, number]),
  }));
  const hasPoints = series.some(s => s.data.length);
  return <>
    {hasPoints ? <Chart series={series} smooth={0} height={320} onSelect={onSelect} /> : <p className="live-notice">No finite points returned for these runs, metric, and axis. Try another axis or metric.</p>}
    <div className="live-table-wrap"><table><thead><tr><th>Run / resolved X axis</th><th>Finite plotted / returned / original</th><th>Sampling</th><th>Finite count</th><th>Min / mean / max</th></tr></thead><tbody>{result.series.map((s, i) => <tr key={`${s.run_id}:${s.metric_key}`}><td><span style={{ color: COLORS[i % COLORS.length] }}>●</span> <code>{s.run_id}</code><br />{result.x_axis === 'defined' ? result.axis_definitions?.[s.run_id]?.[s.metric_key] || '_step (fallback)' : result.x_axis === 'step' ? '_step' : result.x_axis}</td><td>{series[i].data.length} / {s.points.length} / {s.original_count}</td><td>{s.algorithm}</td><td>{s.statistics.count}</td><td title={`min=${s.statistics.min}; mean=${s.statistics.mean}; max=${s.statistics.max}`}>{number(s.statistics.min)} / {number(s.statistics.mean)} / {number(s.statistics.max)}</td></tr>)}</tbody></table></div>
    <JsonDetails title="Exact query statistics and resolved axes" value={{ x_axis: result.x_axis, axis_definitions: result.axis_definitions, series: result.series.map(s => ({ run_id: s.run_id, original_count: s.original_count, statistics: s.statistics })) }} />
    <p className="live-muted">Statistics use all finite source observations in the query, not just displayed samples. “Original” includes nonfinite observations; it is not the run's row count.</p>
  </>;
}
