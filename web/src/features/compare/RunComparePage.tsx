import { useEffect, useMemo, useRef, useState } from 'react';
import { DeltaChart } from '../../components/PanelCharts';
import type { Api, Metric, Run, RunCompareResult } from '../../lib/api';
import { formatMetricValue } from '../../lib/workspace';

interface Props {
  api: Api;
  projectId: string;
  runs: Run[];
  catalog: Metric[];
  initialLeft?: string;
  initialRight?: string;
  authenticated: boolean;
  theme: 'dark' | 'light';
}

export function RunComparePage({
  api,
  projectId,
  runs,
  catalog,
  initialLeft,
  initialRight,
  authenticated,
  theme,
}: Props) {
  const [leftId, setLeftId] = useState(initialLeft || runs[0]?.id || '');
  const [rightId, setRightId] = useState(initialRight || runs[1]?.id || runs[0]?.id || '');
  const [xAxis, setXAxis] = useState<'step' | 'defined' | 'timestamp'>('step');
  const [includeCode, setIncludeCode] = useState(false);
  const [metricSearch, setMetricSearch] = useState('');
  const [selectedMetrics, setSelectedMetrics] = useState<string[]>([]);
  const [result, setResult] = useState<RunCompareResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const numericMetrics = useMemo(() => catalog.filter(m => m.numeric), [catalog]);

  const initialized = useRef(false);
  const hasDefaults = useRef(false);
  const compareRequest = useRef<AbortController | null>(null);
  useEffect(() => () => compareRequest.current?.abort(), []);

  useEffect(() => {
    if (initialized.current || !runs.length) return;
    initialized.current = true;
    setLeftId(current => current || runs[0].id);
    setRightId(current => current || runs[1]?.id || '');
  }, [runs]);

  useEffect(() => {
    if (!hasDefaults.current && numericMetrics.length) {
      hasDefaults.current = true;
      const defaults = numericMetrics
        .filter(m => /reward|eval|loss|acc|avg/i.test(m.key))
        .slice(0, 3)
        .map(m => m.key);
      setSelectedMetrics(defaults.length ? defaults : [numericMetrics[0].key]);
    }
  }, [numericMetrics]);

  async function runComparison() {
    if (!authenticated || !leftId || !rightId || leftId === rightId || !selectedMetrics.length || loading) return;
    const controller = new AbortController();
    compareRequest.current = controller;
    setLoading(true);
    setError('');
    try {
      const res = await api.compareRuns(projectId, {
        left_run_id: leftId,
        right_run_id: rightId,
        metric_keys: selectedMetrics.slice(0, 30),
        x_axis: xAxis,
        max_points: 1000,
        include_code: includeCode,
      }, controller.signal);
      if (!controller.signal.aborted) setResult(res);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : 'Comparison failed');
      setResult(null);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  const metricChoices = useMemo(() => {
    const q = metricSearch.trim().toLowerCase();
    return numericMetrics
      .filter(m => !selectedMetrics.includes(m.key) && (!q || m.key.toLowerCase().includes(q)))
      .slice(0, 25);
  }, [numericMetrics, selectedMetrics, metricSearch]);

  const leftRun = runs.find(r => r.id === leftId);
  const rightRun = runs.find(r => r.id === rightId);

  return (
    <div className="wb-page">
      <div className="wb-page-header">
        <div>
          <h1>Run Comparer</h1>
          <p>Exact config diff, metric definition compatibility, aligned right − left deltas, and historical git code diff.</p>
        </div>
      </div>

      {/* Selector Card */}
      <section className="wb-card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="wb-form-grid">
          <div className="wb-field">
            <label htmlFor="cmp-left">Baseline (Left) Run</label>
            <select id="cmp-left" className="wb-select" value={leftId} onChange={e => setLeftId(e.target.value)}>
              <option value="">Select left run…</option>
              {runs.map(r => <option key={r.id} value={r.id}>{r.name} ({r.id})</option>)}
            </select>
          </div>
          <div className="wb-field">
            <label htmlFor="cmp-right">Candidate (Right) Run</label>
            <select id="cmp-right" className="wb-select" value={rightId} onChange={e => setRightId(e.target.value)}>
              <option value="">Select right run…</option>
              {runs.map(r => <option key={r.id} value={r.id}>{r.name} ({r.id})</option>)}
            </select>
          </div>
        </div>

        <div className="wb-field">
          <label>Metrics to Compare ({selectedMetrics.length}/30)</label>
          <div className="wb-chips" style={{ marginBottom: 6 }}>
            {selectedMetrics.map(k => (
              <span key={k} className="wb-chip wb-chip-accent">
                <code>{k}</code>
                <button
                  type="button"
                  style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: '0 2px' }}
                  onClick={() => setSelectedMetrics(prev => prev.filter(x => x !== k))}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
          <input
            className="wb-input"
            value={metricSearch}
            onChange={e => setMetricSearch(e.target.value)}
            placeholder="Search numeric metrics to add…"
          />
          {metricSearch.trim() && selectedMetrics.length < 30 && (
            <div style={{ maxHeight: 140, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 4, marginTop: 4 }}>
              {metricChoices.map(m => (
                <button
                  key={m.key}
                  type="button"
                  className="wb-btn wb-btn-ghost wb-btn-sm"
                  style={{ width: '100%', justifyContent: 'flex-start', borderRadius: 0 }}
                  onClick={() => { setSelectedMetrics(prev => [...prev, m.key]); setMetricSearch(''); }}
                >
                  <code>{m.key}</code>
                </button>
              ))}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
          <label className="wb-toolbar-field">
            X Axis
            <select className="wb-select" value={xAxis} onChange={e => setXAxis(e.target.value as typeof xAxis)}>
              <option value="step">Step (_step)</option>
              <option value="defined">Defined axis</option>
              <option value="timestamp">Wall Time</option>
            </select>
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
            <input type="checkbox" className="wb-checkbox" checked={includeCode} onChange={e => setIncludeCode(e.target.checked)} />
            Include historical git code diff (requires clean verified commits)
          </label>
          <div className="wb-topbar-spacer" />
          <button
            className="wb-btn wb-btn-primary"
            disabled={!authenticated || !leftId || !rightId || leftId === rightId || !selectedMetrics.length || loading}
            onClick={() => void runComparison()}
          >
            {loading ? 'Comparing…' : 'Compare Runs'}
          </button>
        </div>
      </section>

      {error && <div className="wb-banner error" role="alert">{error}</div>}

      {result && (
        <>
          {/* Config Diff Table */}
          <section className="wb-card">
            <div className="wb-card-header">
              <h2>Config Differences ({result.config_diff.length})</h2>
              <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                {leftRun?.name || result.left.id} vs {rightRun?.name || result.right.id}
              </span>
            </div>
            {!result.config_diff.length ? (
              <p style={{ color: 'var(--text-muted)', margin: 0 }}>Both runs have identical recorded configs.</p>
            ) : (
              <div className="wb-table-wrap">
                <table className="wb-table">
                  <thead>
                    <tr>
                      <th>Config Key</th>
                      <th>Left ({leftRun?.name || result.left.id})</th>
                      <th>Right ({rightRun?.name || result.right.id})</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.config_diff.map(row => (
                      <tr key={row.key}>
                        <td className="wb-mono">{row.key}</td>
                        <td className="wb-mono" style={{ color: row.left_present ? 'var(--wb-red)' : 'var(--text-muted)' }}>
                          {row.left_present ? formatMetricValue(row.left, 6) : '(absent)'}
                        </td>
                        <td className="wb-mono" style={{ color: row.right_present ? 'var(--wb-green)' : 'var(--text-muted)' }}>
                          {row.right_present ? formatMetricValue(row.right, 6) : '(absent)'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Metrics Comparison & Delta Charts */}
          <section className="wb-card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div className="wb-card-header" style={{ marginBottom: 0 }}>
              <h2>Metric Comparison & Deltas (Right − Left)</h2>
              <span className="wb-chip">{result.alignment}</span>
            </div>

            <div className="wb-table-wrap">
              <table className="wb-table">
                <thead>
                  <tr>
                    <th>Metric</th>
                    <th>Definitions</th>
                    <th>Left Mean (n)</th>
                    <th>Right Mean (n)</th>
                    <th>Summary L → R</th>
                    <th>Summary Δ</th>
                    <th>Common X</th>
                  </tr>
                </thead>
                <tbody>
                  {result.metrics.map(m => (
                    <tr key={m.metric_key}>
                      <td className="wb-mono">{m.metric_key}</td>
                      <td>
                        <span className={`wb-status-badge ${m.definition_status === 'same' ? 'status-finished' : m.definition_status === 'different' ? 'status-failed' : 'status-stale'}`}>
                          {m.definition_status}
                        </span>
                      </td>
                      <td className="wb-num">{formatMetricValue(m.left.mean, 5)} ({m.left.n})</td>
                      <td className="wb-num">{formatMetricValue(m.right.mean, 5)} ({m.right.n})</td>
                      <td className="wb-num">
                        {formatMetricValue(m.stored_summary.left, 5)} → {formatMetricValue(m.stored_summary.right, 5)}
                      </td>
                      <td
                        className="wb-num"
                        style={{
                          fontWeight: 600,
                          color: m.stored_summary.delta == null ? 'var(--text-muted)' : m.stored_summary.delta >= 0 ? 'var(--wb-green)' : 'var(--wb-red)',
                        }}
                      >
                        {m.stored_summary.delta == null
                          ? '—'
                          : `${m.stored_summary.delta >= 0 ? '+' : ''}${formatMetricValue(m.stored_summary.delta, 5)}`}
                      </td>
                      <td className="wb-num">{m.common_x_count ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="wb-grid-2">
              {result.metrics.map(m => (
                <article key={m.metric_key} className="wb-panel">
                  <div className="wb-panel-head">
                    <span className="wb-panel-title">Δ {m.metric_key}</span>
                    <span className="wb-chip">{m.definition_status}</span>
                  </div>
                  <div className="wb-panel-body">
                    {m.delta_points.length ? (
                      <DeltaChart points={m.delta_points} height={200} theme={theme} />
                    ) : (
                      <div style={{ height: 200, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-muted)', fontSize: 12, textAlign: 'center', padding: 12 }}>
                        {m.definition_status !== 'same'
                          ? 'Delta suppressed: metric definitions are unknown or differ between runs.'
                          : 'No exact common X points between the two runs.'}
                      </div>
                    )}
                  </div>
                </article>
              ))}
            </div>
          </section>

          {/* Historical Git Code Diff */}
          {includeCode && (
            <section className="wb-card">
              <div className="wb-card-header">
                <h2>Historical Git Code Diff</h2>
                <span className="wb-chip">{result.code.status}</span>
              </div>
              {result.code.status === 'available' && result.code.diff ? (
                <pre className="wb-console" style={{ maxHeight: 460 }}>
                  {result.code.diff.split('\n').map((line, i) => {
                    const cls = line.startsWith('+') && !line.startsWith('+++')
                      ? 'wb-diff-line wb-diff-add'
                      : line.startsWith('-') && !line.startsWith('---')
                        ? 'wb-diff-line wb-diff-del'
                        : line.startsWith('@@')
                          ? 'wb-diff-line wb-diff-hunk'
                          : 'wb-diff-line';
                    return <span key={i} className={cls}>{line}</span>;
                  })}
                </pre>
              ) : (
                <p style={{ color: 'var(--text-muted)', margin: 0 }}>
                  Code diff status: <code>{result.code.status}</code>
                  {result.code.left_flags.length || result.code.right_flags.length
                    ? ` (left flags: ${result.code.left_flags.join(', ') || 'none'}; right flags: ${result.code.right_flags.join(', ') || 'none'})`
                    : ''}
                </p>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}
