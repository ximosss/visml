import { Pager } from '../../app/ui';
import { useEffect, useMemo, useState } from 'react';
import type { Api, EpisodeDetail, EpisodeSummary, Run } from '../../lib/api';
import { formatMetricValue } from '../../lib/workspace';

interface Props {
  api: Api;
  projectId: string;
  runs: Run[];
  fixedRunId?: string;
  authenticated: boolean;
  revision: number;
}

function tokenHeatColor(value: number, min: number, max: number): string {
  if (!Number.isFinite(value) || max === min) return 'transparent';
  const norm = (value - min) / (max - min);
  // Diverging blue (low) -> neutral -> emerald/amber (high)
  if (min < 0 && max > 0) {
    const absMax = Math.max(Math.abs(min), Math.abs(max));
    const ratio = Math.max(-1, Math.min(1, value / absMax));
    return ratio >= 0
      ? `rgba(0, 181, 160, ${(0.12 + ratio * 0.45).toFixed(2)})`
      : `rgba(222, 102, 128, ${(0.12 + -ratio * 0.45).toFixed(2)})`;
  }
  return `rgba(46, 120, 199, ${(0.08 + norm * 0.48).toFixed(2)})`;
}

export function EpisodesPage({ api, projectId, runs, fixedRunId, authenticated, revision }: Props) {
  const [pageIndex, setPageIndex] = useState(0);
  const [detailError, setDetailError] = useState('');
  const [runId, setRunId] = useState(fixedRunId || '');
  const [sampleId, setSampleId] = useState('');
  const [status, setStatus] = useState<'' | 'normal' | 'error' | 'timeout' | 'truncated'>('');
  const [sortBy, setSortBy] = useState<'step' | 'reward' | 'num_turns' | 'num_tokens'>('step');
  const [descending, setDescending] = useState(true);
  const [episodes, setEpisodes] = useState<EpisodeSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const [selectedId, setSelectedId] = useState('');
  const [detail, setDetail] = useState<EpisodeDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [activeStream, setActiveStream] = useState('');

  useEffect(() => {
    if (!authenticated) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    api
      .queryEpisodes(
        projectId,
        {
          run_id: fixedRunId || runId || null,
          sample_id: sampleId.trim() || null,
          status: status || null,
          sort_by: sortBy,
          descending,
          limit: 100,
          offset: pageIndex * 100,
        },
        controller.signal,
      )
      .then(res => {
        if (!controller.signal.aborted) {
          setEpisodes(res.items);
          setTotal(res.total);
          if (pageIndex && pageIndex * 100 >= res.total) setPageIndex(Math.max(0, Math.ceil(res.total / 100) - 1));
        }
      })
      .catch(err => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Failed to query episodes');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [api, projectId, fixedRunId, runId, sampleId, status, sortBy, descending, authenticated, revision, pageIndex]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    const controller = new AbortController();
    setDetailLoading(true);
    setDetail(null);
    setDetailError('');
    api
      .episodeDetail(projectId, selectedId, fixedRunId, controller.signal)
      .then(ep => {
        if (!controller.signal.aborted) {
          setDetail(ep);
          const streamKeys = Object.keys(ep.streams || {});
          setActiveStream(prev => (prev && streamKeys.includes(prev) ? prev : streamKeys[0] || ''));
        }
      })
      .catch(reason => {
        if (!controller.signal.aborted) setDetailError(reason instanceof Error ? reason.message : 'Failed to load episode');
      })
      .finally(() => {
        if (!controller.signal.aborted) setDetailLoading(false);
      });
    return () => controller.abort();
  }, [api, projectId, selectedId, fixedRunId]);

  const streamStats = useMemo(() => {
    const values = activeStream && detail?.streams?.[activeStream] ? detail.streams[activeStream] : [];
    if (!values.length) return { values: [] as number[], min: 0, max: 0 };
    let min = Infinity;
    let max = -Infinity;
    for (const v of values) {
      if (Number.isFinite(v)) {
        if (v < min) min = v;
        if (v > max) max = v;
      }
    }
    return { values, min: Number.isFinite(min) ? min : 0, max: Number.isFinite(max) ? max : 0 };
  }, [detail, activeStream]);

  const runsById = useMemo(() => new Map(runs.map(r => [r.id, r])), [runs]);

  return (
    <div className={fixedRunId ? '' : 'wb-page'} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {!fixedRunId && (
        <div className="wb-page-header">
          <div>
            <h1>LLM Episodes & Token Streams</h1>
            <p>Inspect rollouts, rewards, multi-turn tool trajectories, and per-token scalar streams (advantage, KL, loss weight).</p>
          </div>
          <span className="wb-chip">{total.toLocaleString()} episodes</span>
        </div>
      )}

      <div className="wb-filter-bar">
        {!fixedRunId && (
          <select className="wb-select" aria-label="Filter by run" value={runId} onChange={e => { setPageIndex(0); setRunId(e.target.value); }}>
            <option value="">All runs</option>
            {runs.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
        )}
        <input
          className="wb-input"
          value={sampleId}
          onChange={e => { setPageIndex(0); setSampleId(e.target.value); }}
          placeholder="Exact sample_id…"
          aria-label="Filter by sample ID"
        />
        <select className="wb-select" aria-label="Filter by status" value={status} onChange={e => { setPageIndex(0); setStatus(e.target.value as typeof status); }}>
          <option value="">All statuses</option>
          <option value="normal">normal</option>
          <option value="error">error</option>
          <option value="timeout">timeout</option>
          <option value="truncated">truncated</option>
        </select>
        <select className="wb-select" aria-label="Sort episodes" value={sortBy} onChange={e => { setPageIndex(0); setSortBy(e.target.value as typeof sortBy); }}>
          <option value="step">Sort by step</option>
          <option value="reward">Sort by reward</option>
          <option value="num_turns">Sort by turns</option>
          <option value="num_tokens">Sort by tokens</option>
        </select>
        <button className="wb-btn wb-btn-sm" onClick={() => setDescending(d => !d)}>
          {descending ? 'DESC ↓' : 'ASC ↑'}
        </button>
      </div>

      {!authenticated ? (
        <div className="wb-banner warn">Apply a service token to query recorded LLM episodes.</div>
      ) : error ? (
        <div className="wb-banner error" role="alert">{error}</div>
      ) : loading && !episodes.length ? (
        <p style={{ color: 'var(--text-muted)' }}>Loading episodes…</p>
      ) : !episodes.length ? (
        <div className="wb-empty">
          <strong>No episodes recorded</strong>
          <span>Log episodes with <code>visml.log_episode(...)</code> to inspect trajectories and token-level scalar streams.</span>
        </div>
      ) : (
        <div className="wb-grid-2" style={{ gridTemplateColumns: selectedId ? 'minmax(0, 1fr) minmax(0, 1.15fr)' : 'minmax(0, 1fr)' }}>
          <div className="wb-table-wrap" style={{ maxHeight: 560, overflowY: 'auto' }}>
            <table className="wb-table">
              <thead>
                <tr>
                  <th>Step</th>
                  {!fixedRunId && <th>Run</th>}
                  <th>Sample ID</th>
                  <th>Split</th>
                  <th>Status</th>
                  <th>Reward</th>
                  <th>Turns</th>
                  <th>Tokens</th>
                </tr>
              </thead>
              <tbody>
                {episodes.map(ep => (
                  <tr
                    key={ep.id}
                    className={selectedId === ep.id ? 'selected' : ''}

                  >
                    <td className="wb-num">{ep.step}</td>
                    {!fixedRunId && <td>{runsById.get(ep.run_id)?.name || ep.run_id}</td>}
                    <td className="wb-mono"><button className="vm-text-button" onClick={() => setSelectedId(ep.id)}>{ep.sample_id}</button></td>
                    <td><span className="wb-chip">{ep.split}</span></td>
                    <td>
                      <span className={`wb-status-badge ${ep.status === 'normal' ? 'status-running' : ep.status === 'error' ? 'status-failed' : 'status-stale'}`}>
                        {ep.status}
                      </span>
                    </td>
                    <td className="wb-num" style={{ fontWeight: 600 }}>{formatMetricValue(ep.reward, 4)}</td>
                    <td className="wb-num">{ep.num_turns ?? '—'}</td>
                    <td className="wb-num">{ep.num_tokens ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {selectedId && (
            <section className="wb-card" style={{ display: 'flex', flexDirection: 'column', gap: 12, maxHeight: 560, overflowY: 'auto' }}>
              <div className="wb-card-header" style={{ marginBottom: 0 }}>
                <div>
                  <h3>Episode <code>{selectedId}</code></h3>
                  {detail && (
                    <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      sample: <code>{detail.sample_id}</code> · step {detail.step} · reward {formatMetricValue(detail.reward, 5)}
                    </span>
                  )}
                </div>
                <button className="wb-btn wb-btn-sm wb-btn-ghost" aria-label="Close episode" onClick={() => setSelectedId('')}>✕</button>
              </div>

              {detailError && <p role="alert">{detailError}</p>}
              {detailError ? null : detailLoading || !detail ? (
                <p style={{ color: 'var(--text-muted)' }}>Loading episode payload…</p>
              ) : (
                <>
                  {Object.keys(detail.reward_components || {}).length > 0 && (
                    <div className="wb-chips">
                      {Object.entries(detail.reward_components).map(([k, v]) => (
                        <span key={k} className="wb-chip wb-chip-accent">{k}: {formatMetricValue(v, 4)}</span>
                      ))}
                    </div>
                  )}

                  {/* Token Stream Heatmap */}
                  {detail.tokens && detail.tokens.length > 0 && (
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6, gap: 8 }}>
                        <strong style={{ fontSize: 12 }}>Token Heatmap ({detail.tokens.length} tokens)</strong>
                        {detail.streams && Object.keys(detail.streams).length > 0 && (
                          <select className="wb-select" value={activeStream} onChange={e => setActiveStream(e.target.value)}>
                            {Object.keys(detail.streams).map(sk => <option key={sk} value={sk}>{sk}</option>)}
                          </select>
                        )}
                      </div>
                      <div className="wb-token-stream">
                        {detail.tokens.map((tok, i) => {
                          const val = streamStats.values[i];
                          const bg = typeof val === 'number' ? tokenHeatColor(val, streamStats.min, streamStats.max) : 'transparent';
                          return (
                            <span
                              key={i}
                              className="wb-token"
                              style={{ background: bg }}
                              title={activeStream && typeof val === 'number' ? `token #${i} · ${activeStream}=${val}` : `token #${i}`}
                            >
                              {tok}
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Messages */}
                  {detail.messages && detail.messages.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <strong style={{ fontSize: 12 }}>Messages ({detail.messages.length})</strong>
                      {detail.messages.map((msg, i) => (
                        <div key={i} style={{ padding: 10, border: '1px solid var(--border)', borderRadius: 6, background: 'var(--bg-surface-2)' }}>
                          <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', color: 'var(--wb-primary)', marginBottom: 4 }}>
                            {String(msg.role ?? `turn ${i}`)}
                          </div>
                          <pre style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'var(--font-sans)', fontSize: 12 }}>
                            {typeof msg.content === 'string' ? msg.content : JSON.stringify(msg, null, 2)}
                          </pre>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Tool Events */}
                  {detail.tool_events && detail.tool_events.length > 0 && (
                    <details>
                      <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--wb-primary)' }}>
                        Tool Events ({detail.tool_events.length})
                      </summary>
                      <pre className="wb-console" style={{ marginTop: 6, maxHeight: 220 }}>
                        {JSON.stringify(detail.tool_events, null, 2)}
                      </pre>
                    </details>
                  )}
                </>
              )}
            </section>
          )}
        </div>
      )}
      {(pageIndex > 0 || total > 100) && <Pager current={pageIndex} count={total} size={100} onChange={setPageIndex} label="episodes" />}
    </div>
  );
}
