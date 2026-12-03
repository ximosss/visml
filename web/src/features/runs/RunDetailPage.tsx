import { useEffect, useMemo, useState } from 'react';
import { Chart } from '../../components/Chart';
import type {
  Api,
  ConsoleLogsResult,
  Metric,
  MetricSeries,
  RunArtifactLinks,
  RunDetail,
  RunResourceItem,
  SystemLogEntry,
  XAxis,
} from '../../lib/api';
import { liveHref } from '../../lib/liveRoute';
import type { RunDetailTab } from '../../lib/liveRoute';
import { formatBytes, formatMetricValue, planMetricBatches, statusColorClass } from '../../lib/workspace';
import { EpisodesPage } from '../episodes/EpisodesPage';

interface Props {
  api: Api;
  projectId: string;
  runId: string;
  activeTab: RunDetailTab;
  catalog: Metric[];
  color: string;
  authenticated: boolean;
  revision: number;
  theme: 'dark' | 'light';
  onSoloInWorkspace: (runId: string) => void;
  onToast: (msg: string, tone?: 'info' | 'success' | 'error' | 'warn') => void;
}

const TABS: { id: RunDetailTab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'charts', label: 'Charts' },
  { id: 'system', label: 'System Metrics' },
  { id: 'logs', label: 'Logs' },
  { id: 'artifacts', label: 'Artifacts & Files' },
  { id: 'episodes', label: 'Episodes' },
];

export function RunDetailPage({
  api,
  projectId,
  runId,
  activeTab,
  catalog,
  color,
  authenticated,
  revision,
  theme,
  onSoloInWorkspace,
  onToast,
}: Props) {
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Overview search
  const [kvSearch, setKvSearch] = useState('');

  // Single-run Charts tab state
  const [chartFilter, setChartFilter] = useState('');
  const [chartAxis, setChartAxis] = useState<XAxis>('defined');
  const [chartSmooth, setChartSmooth] = useState(0);
  const [chartLogY, setChartLogY] = useState(false);
  const [chartLimit, setChartLimit] = useState(8);
  const [runSeries, setRunSeries] = useState<Record<string, MetricSeries>>({});
  const [chartsLoading, setChartsLoading] = useState(false);

  // System Metrics tab state
  const [sysLogs, setSysLogs] = useState<SystemLogEntry[]>([]);
  const [sysLoading, setSysLoading] = useState(false);
  const [sysError, setSysError] = useState('');

  // Console Logs tab state
  const [consoleStream, setConsoleStream] = useState<'stderr' | 'stdout'>('stderr');
  const [consoleData, setConsoleData] = useState<ConsoleLogsResult | null>(null);
  const [consoleFilter, setConsoleFilter] = useState('');
  const [consoleLoading, setConsoleLoading] = useState(false);

  // Artifacts & Resources tab state
  const [artifacts, setArtifacts] = useState<RunArtifactLinks | null>(null);
  const [resources, setResources] = useState<RunResourceItem[]>([]);
  const [previewUrls, setPreviewUrls] = useState<Record<string, string>>({});

  // Load run detail
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    api
      .run(projectId, runId, controller.signal)
      .then(row => {
        if (!controller.signal.aborted) setDetail(row);
      })
      .catch(err => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Failed to load run');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [api, projectId, runId, revision]);

  // Metrics belonging to this run
  const runMetrics = useMemo(() => {
    const q = chartFilter.trim().toLowerCase();
    return catalog.filter(
      m => m.numeric && m.runs.includes(runId) && (!q || m.key.toLowerCase().includes(q)),
    );
  }, [catalog, runId, chartFilter]);

  const shownMetrics = useMemo(() => runMetrics.slice(0, chartLimit), [runMetrics, chartLimit]);

  // Load single-run charts when on Charts tab
  useEffect(() => {
    if (activeTab !== 'charts' || !authenticated || !shownMetrics.length) return;
    const controller = new AbortController();
    setChartsLoading(true);
    const batches = planMetricBatches(1, shownMetrics.map(m => m.key), 500, 12);
    Promise.all(
      batches.map(b =>
        api.query(
          projectId,
          { run_ids: [runId], metric_keys: b.metricKeys, x_axis: chartAxis, max_points: b.maxPoints, smooth: chartSmooth },
          controller.signal,
        ),
      ),
    )
      .then(results => {
        if (controller.signal.aborted) return;
        const next: Record<string, MetricSeries> = {};
        for (const res of results) {
          for (const s of res.series) next[s.metric_key] = s;
        }
        setRunSeries(next);
      })
      .catch(() => { /* Errors surfaced on next interaction */ })
      .finally(() => { if (!controller.signal.aborted) setChartsLoading(false); });
    return () => controller.abort();
  }, [activeTab, authenticated, api, projectId, runId, shownMetrics, chartAxis, chartSmooth, revision]);

  // Load system metrics when on System tab
  useEffect(() => {
    if (activeTab !== 'system') return;
    const controller = new AbortController();
    setSysLoading(true);
    setSysError('');
    api
      .systemLogs(projectId, runId, 0, 1000, controller.signal)
      .then(res => {
        if (!controller.signal.aborted) setSysLogs(res.items);
      })
      .catch(err => {
        if (!controller.signal.aborted) setSysError(err instanceof Error ? err.message : 'Failed to load system metrics');
      })
      .finally(() => { if (!controller.signal.aborted) setSysLoading(false); });
    return () => controller.abort();
  }, [activeTab, api, projectId, runId, revision]);

  // Extract numeric time-series from system_metrics rows
  const systemSeries = useMemo(() => {
    const byKey = new Map<string, [number, number][]>();
    sysLogs.forEach((entry, idx) => {
      const t = entry.timestamp ? Date.parse(entry.timestamp) / 1000 : idx;
      const x = Number.isFinite(t) ? t : idx;
      for (const [k, v] of Object.entries(entry.data)) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          const list = byKey.get(k);
          if (list) list.push([x, v]);
          else byKey.set(k, [[x, v]]);
        }
      }
    });
    return [...byKey.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [sysLogs]);

  // Load console logs when on Logs tab
  useEffect(() => {
    if (activeTab !== 'logs') return;
    const controller = new AbortController();
    setConsoleLoading(true);
    api
      .consoleLogs(projectId, runId, consoleStream, 0, 131072, controller.signal)
      .then(res => {
        if (!controller.signal.aborted) setConsoleData(res);
      })
      .catch(() => {
        if (!controller.signal.aborted) setConsoleData({ text: '', next_offset: 0, available: false });
      })
      .finally(() => { if (!controller.signal.aborted) setConsoleLoading(false); });
    return () => controller.abort();
  }, [activeTab, api, projectId, runId, consoleStream, revision]);

  // Load artifacts & resources when on Artifacts tab
  useEffect(() => {
    if (activeTab !== 'artifacts') return;
    const controller = new AbortController();
    api.runArtifacts(projectId, runId, controller.signal)
      .then(res => { if (!controller.signal.aborted) setArtifacts(res); })
      .catch(() => { /* optional */ });
    api.runResources(projectId, runId, controller.signal)
      .then(res => { if (!controller.signal.aborted) setResources(res.resources ?? []); })
      .catch(() => { /* optional */ });
    return () => controller.abort();
  }, [activeTab, api, projectId, runId, revision]);

  // Revoke object URLs on unmount
  useEffect(() => {
    return () => {
      Object.values(previewUrls).forEach(url => URL.revokeObjectURL(url));
    };
  }, [previewUrls]);

  async function loadMoreConsole() {
    if (!consoleData) return;
    setConsoleLoading(true);
    try {
      const more = await api.consoleLogs(projectId, runId, consoleStream, consoleData.next_offset, 131072);
      setConsoleData(prev => (prev ? { ...more, text: prev.text + more.text } : more));
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to load more logs', 'error');
    } finally {
      setConsoleLoading(false);
    }
  }

  async function previewResource(res: RunResourceItem) {
    try {
      const blob = await api.fetchResourceBlob(projectId, runId, res.id);
      const url = URL.createObjectURL(blob);
      setPreviewUrls(prev => ({ ...prev, [res.id]: url }));
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to fetch resource', 'error');
    }
  }

  const filteredConsoleText = useMemo(() => {
    if (!consoleData?.text) return '';
    const q = consoleFilter.trim().toLowerCase();
    if (!q) return consoleData.text;
    return consoleData.text
      .split('\n')
      .filter(line => line.toLowerCase().includes(q))
      .join('\n');
  }, [consoleData, consoleFilter]);

  if (loading && !detail) {
    return <div className="wb-page"><p style={{ color: 'var(--text-muted)' }}>Loading run <code>{runId}</code>…</p></div>;
  }
  if (error || !detail) {
    return (
      <div className="wb-page">
        <div className="wb-banner error" role="alert">{error || `Run ${runId} not found`}</div>
        <a className="wb-btn" href={liveHref(projectId, 'runs')}>← Back to Workspace</a>
      </div>
    );
  }

  const prov = detail.provenance || {};
  const configEntries = Object.entries(detail.config || {}).filter(([k]) =>
    !kvSearch.trim() || k.toLowerCase().includes(kvSearch.toLowerCase()),
  );
  const summaryEntries = Object.entries(detail.summary || {}).filter(([k]) =>
    !kvSearch.trim() || k.toLowerCase().includes(kvSearch.toLowerCase()),
  );

  return (
    <div className="wb-page">
      {/* Run Header */}
      <div className="wb-page-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          <span className="wb-swatch" style={{ background: color, width: 13, height: 13, marginTop: 0 }} />
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <h1 style={{ margin: 0 }}>{detail.name}</h1>
              <span className={`wb-status-badge ${statusColorClass(detail.status)}`}>{detail.status}</span>
              <span className="wb-chip">{detail.source}</span>
              {detail.exit_code != null && (
                <span className="wb-chip">exit {detail.exit_code}</span>
              )}
            </div>
            <p>
              <code>{detail.id}</code> · {detail.row_count.toLocaleString()} rows · last _step {detail.last_step ?? '—'}
              {detail.last_timestamp ? ` · updated ${new Date(detail.last_timestamp).toLocaleString()}` : ''}
            </p>
          </div>
        </div>
        <div className="wb-topbar-group">
          <button
            className="wb-btn wb-btn-sm"
            onClick={() => {
              onSoloInWorkspace(detail.id);
              location.hash = liveHref(projectId, 'runs');
            }}
          >
            Solo in Workspace
          </button>
          <a
            className="wb-btn wb-btn-sm"
            href={liveHref(projectId, 'compare', undefined, { compareLeft: detail.id })}
          >
            Compare with…
          </a>
        </div>
      </div>

      {/* Sub-navigation Tabs */}
      <div className="wb-tabs" role="tablist">
        {TABS.map(tab => (
          <a
            key={tab.id}
            role="tab"
            aria-selected={activeTab === tab.id}
            className={`wb-tab ${activeTab === tab.id ? 'active' : ''}`}
            href={liveHref(projectId, 'run', runId, { runTab: tab.id })}
          >
            {tab.label}
          </a>
        ))}
      </div>

      {/* TAB 1: OVERVIEW */}
      {activeTab === 'overview' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="wb-grid-2">
            <section className="wb-card">
              <div className="wb-card-header"><h2>Run Summary</h2></div>
              <dl className="wb-dl">
                <div className="wb-dl-item"><dt>Run ID</dt><dd><code>{detail.id}</code></dd></div>
                <div className="wb-dl-item"><dt>Status</dt><dd>{detail.status}</dd></div>
                <div className="wb-dl-item"><dt>Source</dt><dd>{detail.source}</dd></div>
                <div className="wb-dl-item"><dt>Revision</dt><dd className="wb-num">{detail.revision}</dd></div>
                <div className="wb-dl-item"><dt>Logged Rows</dt><dd className="wb-num">{detail.row_count.toLocaleString()}</dd></div>
                <div className="wb-dl-item"><dt>Last _step</dt><dd className="wb-num">{detail.last_step ?? '—'}</dd></div>
                <div className="wb-dl-item"><dt>Exit Code</dt><dd className="wb-num">{detail.exit_code ?? '—'}</dd></div>
                <div className="wb-dl-item"><dt>Last Update</dt><dd>{detail.last_timestamp ? new Date(detail.last_timestamp).toLocaleString() : '—'}</dd></div>
              </dl>
              <div style={{ marginTop: 12 }}>
                <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>Groups & Tags</div>
                <div className="wb-chips">
                  {detail.groups.map(g => <span key={g} className="wb-chip wb-chip-accent">{g}</span>)}
                  {detail.tags.map(t => <span key={t} className="wb-chip">{t}</span>)}
                  {!detail.groups.length && !detail.tags.length && <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>None recorded</span>}
                </div>
              </div>
              {detail.notes && (
                <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--border-subtle)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>Notes</div>
                  <p style={{ margin: 0 }}>{detail.notes}</p>
                </div>
              )}
            </section>

            <section className="wb-card">
              <div className="wb-card-header"><h2>Provenance & Reproducibility</h2></div>
              <dl className="wb-dl">
                <div className="wb-dl-item"><dt>Git Commit</dt><dd><code>{String(prov.commit ?? 'No version info')}</code></dd></div>
                <div className="wb-dl-item"><dt>Dirty Tree</dt><dd>{prov.dirty === true ? 'Yes (uncommitted changes)' : prov.dirty === false ? 'Clean' : 'Unknown'}</dd></div>
                <div className="wb-dl-item"><dt>Repository</dt><dd><code>{String(prov.repo ?? '—')}</code></dd></div>
                <div className="wb-dl-item"><dt>Capture Status</dt><dd>{String(prov.capture_status ?? '—')}</dd></div>
              </dl>
              {typeof prov.command === 'string' && prov.command && (
                <div style={{ marginTop: 10 }}>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>Launch Command</div>
                  <pre className="wb-console" style={{ maxHeight: 80, padding: 8 }}>{prov.command}</pre>
                </div>
              )}
              {typeof prov.diff === 'string' && prov.diff && (
                <details style={{ marginTop: 10 }}>
                  <summary style={{ cursor: 'pointer', color: 'var(--wb-primary)', fontSize: 12 }}>
                    Recorded uncommitted git diff
                  </summary>
                  <pre className="wb-console" style={{ marginTop: 6, maxHeight: 220 }}>{prov.diff}</pre>
                </details>
              )}
            </section>
          </div>

          {/* Shared Multi-Producer Table (if native shared run) */}
          {detail.shared && detail.shared.producers.length > 0 && (
            <section className="wb-card">
              <div className="wb-card-header">
                <h2>Multi-Process Producers ({detail.shared.producers.length})</h2>
                <span className="wb-chip">active: {detail.shared.active_count}</span>
              </div>
              <div className="wb-table-wrap">
                <table className="wb-table">
                  <thead>
                    <tr>
                      <th>Label</th>
                      <th>Role</th>
                      <th>PID</th>
                      <th>Status</th>
                      <th>Alive</th>
                      <th>Write Failures</th>
                      <th>Last Seen</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.shared.producers.map(p => (
                      <tr key={p.id}>
                        <td><strong>{p.label}</strong></td>
                        <td>
                          {p.is_primary ? <span className="wb-chip wb-chip-accent">primary</span> : null}
                          {p.is_finisher ? <span className="wb-chip" style={{ marginLeft: 4 }}>finisher</span> : null}
                        </td>
                        <td className="wb-mono">{p.pid}</td>
                        <td><span className={`wb-status-badge ${statusColorClass(p.status)}`}>{p.status}</span></td>
                        <td>{p.alive ? 'Yes' : 'No'}</td>
                        <td className="wb-num">{p.write_failures}</td>
                        <td style={{ fontSize: 11, color: 'var(--text-muted)' }}>{new Date(p.last_seen * 1000).toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* Searchable Config & Summary */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <input
              className="wb-input"
              style={{ width: 300 }}
              value={kvSearch}
              onChange={e => setKvSearch(e.target.value)}
              placeholder="Filter Config & Summary keys…"
              aria-label="Filter config and summary keys"
            />
          </div>

          <div className="wb-grid-2">
            <section className="wb-card">
              <div className="wb-card-header">
                <h2>Config ({configEntries.length})</h2>
              </div>
              {configEntries.length ? (
                <div className="wb-table-wrap" style={{ maxHeight: 420, overflowY: 'auto' }}>
                  <table className="wb-table">
                    <thead><tr><th>Key</th><th>Value</th></tr></thead>
                    <tbody>
                      {configEntries.map(([k, v]) => (
                        <tr key={k}>
                          <td className="wb-mono">{k}</td>
                          <td className="wb-mono" title={typeof v === 'object' ? JSON.stringify(v) : String(v)}>
                            {formatMetricValue(v, 6)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p style={{ color: 'var(--text-muted)', margin: 0 }}>No matching config keys.</p>
              )}
            </section>

            <section className="wb-card">
              <div className="wb-card-header">
                <h2>Summary ({summaryEntries.length})</h2>
              </div>
              {summaryEntries.length ? (
                <div className="wb-table-wrap" style={{ maxHeight: 420, overflowY: 'auto' }}>
                  <table className="wb-table">
                    <thead><tr><th>Metric</th><th>Latest / Summary</th></tr></thead>
                    <tbody>
                      {summaryEntries.map(([k, v]) => (
                        <tr key={k}>
                          <td className="wb-mono">{k}</td>
                          <td className="wb-num">{formatMetricValue(v, 6)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p style={{ color: 'var(--text-muted)', margin: 0 }}>No matching summary keys.</p>
              )}
            </section>
          </div>

          {/* Metric Code Origins */}
          {detail.origins.length > 0 && (
            <section className="wb-card">
              <div className="wb-card-header"><h2>Metric Call Sites ({detail.origins.length})</h2></div>
              <div className="wb-table-wrap" style={{ maxHeight: 280, overflowY: 'auto' }}>
                <table className="wb-table">
                  <thead><tr><th>Metric</th><th>File</th><th>Line</th></tr></thead>
                  <tbody>
                    {detail.origins.map((o, i) => (
                      <tr key={`${o.metric_key}-${i}`}>
                        <td className="wb-mono">{o.metric_key}</td>
                        <td className="wb-mono">{o.file || '—'}</td>
                        <td className="wb-num">{o.line ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </div>
      )}

      {/* TAB 2: SINGLE-RUN CHARTS */}
      {activeTab === 'charts' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="wb-filter-bar">
            <input
              className="wb-input"
              style={{ width: 240 }}
              value={chartFilter}
              onChange={e => setChartFilter(e.target.value)}
              placeholder="Filter run metrics…"
            />
            <select className="wb-select" value={chartAxis} onChange={e => setChartAxis(e.target.value as XAxis)}>
              <option value="defined">Defined axis</option>
              <option value="step">Step (_step)</option>
              <option value="record">Record ID</option>
              <option value="timestamp">Wall Time (s)</option>
            </select>
            <label className="wb-toolbar-field wb-slider-wrap">
              Smooth
              <input type="range" min={0} max={0.95} step={0.05} value={chartSmooth} onChange={e => setChartSmooth(Number(e.target.value))} />
              <span className="wb-mono">{chartSmooth.toFixed(2)}</span>
            </label>
            <button className={`wb-btn wb-btn-sm ${chartLogY ? 'wb-btn-active' : ''}`} onClick={() => setChartLogY(v => !v)}>Log Y</button>
            <div className="wb-topbar-spacer" />
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              {shownMetrics.length} / {runMetrics.length} metrics {chartsLoading ? '· Loading…' : ''}
            </span>
          </div>

          {!authenticated ? (
            <div className="wb-banner warn">Apply a service token to query metric charts.</div>
          ) : !shownMetrics.length ? (
            <div className="wb-empty">No numeric metrics recorded for this run.</div>
          ) : (
            <>
              <div className="wb-section-grid cols-2" style={{ padding: 0 }}>
                {shownMetrics.map(m => {
                  const s = runSeries[m.key];
                  const pts: [number, number][] = [];
                  const rawPts: [number, number][] = [];
                  for (const p of s?.points ?? []) {
                    if (typeof p.x === 'number' && Number.isFinite(p.x) && typeof p.y === 'number' && Number.isFinite(p.y)) {
                      pts.push([p.x, p.y]);
                      if (typeof p.raw_y === 'number' && Number.isFinite(p.raw_y)) rawPts.push([p.x, p.raw_y]);
                    }
                  }
                  return (
                    <article key={m.key} className="wb-panel">
                      <div className="wb-panel-head">
                        <span className="wb-panel-title">{m.key}</span>
                        <span className="wb-num" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {s ? `${s.original_count} pts` : '…'}
                        </span>
                      </div>
                      <div className="wb-panel-body">
                        {pts.length ? (
                          <Chart
                            series={[{ id: m.key, name: detail.name, color, data: pts, rawData: rawPts.length ? rawPts : undefined }]}
                            smooth={0}
                            height={210}
                            logY={chartLogY}
                            enableZoom
                            theme={theme}
                          />
                        ) : (
                          <div style={{ height: 210, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-muted)', fontSize: 12 }}>
                            {chartsLoading ? 'Loading…' : 'No finite points'}
                          </div>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
              {runMetrics.length > shownMetrics.length && (
                <div style={{ textAlign: 'center' }}>
                  <button className="wb-btn" onClick={() => setChartLimit(n => n + 12)}>
                    Load +12 more metrics ({runMetrics.length - shownMetrics.length} remaining)
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* TAB 3: SYSTEM METRICS */}
      {activeTab === 'system' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {sysError && <div className="wb-banner error" role="alert">{sysError}</div>}
          {sysLoading ? (
            <p style={{ color: 'var(--text-muted)' }}>Loading system telemetry…</p>
          ) : !systemSeries.length ? (
            <div className="wb-empty">
              <strong>No system metrics recorded for this run</strong>
              <span>Enable Trackio GPU/CPU system monitoring during training to view hardware telemetry here.</span>
            </div>
          ) : (
            <div className="wb-section-grid cols-2" style={{ padding: 0 }}>
              {systemSeries.map(([key, pts]) => (
                <article key={key} className="wb-panel">
                  <div className="wb-panel-head">
                    <span className="wb-panel-title">{key}</span>
                    <span className="wb-num" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      latest: {formatMetricValue(pts[pts.length - 1]?.[1])}
                    </span>
                  </div>
                  <div className="wb-panel-body">
                    <Chart
                      series={[{ id: key, name: key, color: '#00b5a0', data: pts }]}
                      smooth={0}
                      height={190}
                      enableZoom
                      theme={theme}
                    />
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>
      )}

      {/* TAB 4: CONSOLE LOGS */}
      {activeTab === 'logs' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="wb-filter-bar">
            <button
              className={`wb-btn wb-btn-sm ${consoleStream === 'stderr' ? 'wb-btn-primary' : ''}`}
              onClick={() => setConsoleStream('stderr')}
            >
              stderr
            </button>
            <button
              className={`wb-btn wb-btn-sm ${consoleStream === 'stdout' ? 'wb-btn-primary' : ''}`}
              onClick={() => setConsoleStream('stdout')}
            >
              stdout
            </button>
            <input
              className="wb-input"
              style={{ flex: 1, maxWidth: 320 }}
              value={consoleFilter}
              onChange={e => setConsoleFilter(e.target.value)}
              placeholder="Filter log lines…"
            />
            {consoleData?.available && (
              <button className="wb-btn wb-btn-sm" disabled={consoleLoading} onClick={() => void loadMoreConsole()}>
                Load more ({formatBytes(consoleData.next_offset)} loaded)
              </button>
            )}
          </div>
          {consoleLoading && !consoleData ? (
            <p style={{ color: 'var(--text-muted)' }}>Loading console output…</p>
          ) : !consoleData?.available ? (
            <div className="wb-empty">
              <strong>No captured {consoleStream} log for this run</strong>
              <span>Run training via <code>vis run --project {projectId} -- python train.py</code> to capture live stdout/stderr.</span>
            </div>
          ) : (
            <pre className="wb-console">{filteredConsoleText || '(empty output or no matching lines)'}</pre>
          )}
        </div>
      )}

      {/* TAB 5: ARTIFACTS & RESOURCES */}
      {activeTab === 'artifacts' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="wb-grid-2">
            <section className="wb-card">
              <div className="wb-card-header"><h2>Input Artifacts ({artifacts?.input.length ?? 0})</h2></div>
              {artifacts?.input.length ? (
                <pre className="wb-console" style={{ maxHeight: 260 }}>{JSON.stringify(artifacts.input, null, 2)}</pre>
              ) : (
                <p style={{ color: 'var(--text-muted)', margin: 0 }}>No input artifacts linked.</p>
              )}
            </section>
            <section className="wb-card">
              <div className="wb-card-header"><h2>Output Artifacts ({artifacts?.output.length ?? 0})</h2></div>
              {artifacts?.output.length ? (
                <pre className="wb-console" style={{ maxHeight: 260 }}>{JSON.stringify(artifacts.output, null, 2)}</pre>
              ) : (
                <p style={{ color: 'var(--text-muted)', margin: 0 }}>No output artifacts produced.</p>
              )}
            </section>
          </div>

          <section className="wb-card">
            <div className="wb-card-header"><h2>Managed Resources & Media ({resources.length})</h2></div>
            {!resources.length ? (
              <p style={{ color: 'var(--text-muted)', margin: 0 }}>No imported resources recorded for this run.</p>
            ) : (
              <div className="wb-table-wrap">
                <table className="wb-table">
                  <thead>
                    <tr><th>ID</th><th>Type</th><th>Key</th><th>Step</th><th>Size</th><th>Preview / Action</th></tr>
                  </thead>
                  <tbody>
                    {resources.map(res => (
                      <tr key={res.id}>
                        <td className="wb-mono">{res.id}</td>
                        <td><span className="wb-chip">{res.type}</span></td>
                        <td className="wb-mono">{res.key || '—'}</td>
                        <td className="wb-num">{res.step ?? '—'}</td>
                        <td className="wb-num">{formatBytes(typeof res.size === 'number' ? res.size : null)}</td>
                        <td>
                          {previewUrls[res.id] ? (
                            res.type === 'media.image' ? (
                              <img src={previewUrls[res.id]} alt={res.id} style={{ maxHeight: 120, borderRadius: 4 }} />
                            ) : res.type === 'media.audio' ? (
                              <audio controls src={previewUrls[res.id]} />
                            ) : res.type === 'media.video' ? (
                              <video controls src={previewUrls[res.id]} style={{ maxHeight: 140 }} />
                            ) : (
                              <a className="wb-btn wb-btn-sm" href={previewUrls[res.id]} download={`${res.id}.bin`}>Download</a>
                            )
                          ) : (
                            <button className="wb-btn wb-btn-sm" onClick={() => void previewResource(res)}>
                              {res.type.startsWith('media.') ? 'Preview' : 'Fetch'}
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 6: EPISODES */}
      {activeTab === 'episodes' && (
        <EpisodesPage
          api={api}
          projectId={projectId}
          runs={[detail]}
          fixedRunId={runId}
          authenticated={authenticated}
          revision={revision}
        />
      )}
    </div>
  );
}
