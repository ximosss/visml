import { useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { BandChart } from '../../components/PanelCharts';
import type { Api, GroupAggregateResult, Metric, Run, RunGroup } from '../../lib/api';
import { liveHref } from '../../lib/liveRoute';
import { formatMetricValue, statusColorClass } from '../../lib/workspace';

interface Props {
  api: Api;
  projectId: string;
  runs: Run[];
  groups: RunGroup[];
  catalog: Metric[];
  colorMap: Map<string, string>;
  authenticated: boolean;
  theme: 'dark' | 'light';
  onChanged: () => void;
  onToast: (msg: string, tone?: 'info' | 'success' | 'error' | 'warn') => void;
}

export function GroupsPage({
  api,
  projectId,
  runs,
  groups,
  catalog,
  colorMap,
  authenticated,
  theme,
  onChanged,
  onToast,
}: Props) {
  const [activeGroupId, setActiveGroupId] = useState(groups[0]?.id || '');
  const [showModal, setShowModal] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [objective, setObjective] = useState('');
  const [goal, setGoal] = useState<'min' | 'max' | ''>('');
  const [replicateKey, setReplicateKey] = useState('');
  const [saving, setSaving] = useState(false);

  // Aggregation state
  const [aggMetrics, setAggMetrics] = useState<string[]>([]);
  const [aggAxis, setAggAxis] = useState<'step' | 'defined' | 'timestamp'>('step');
  const [aggResult, setAggResult] = useState<GroupAggregateResult | null>(null);
  const [aggLoading, setAggLoading] = useState(false);
  const [aggError, setAggError] = useState('');

  const numericMetrics = useMemo(() => catalog.filter(m => m.numeric), [catalog]);
  const activeGroup = groups.find(g => g.id === activeGroupId) ?? groups[0] ?? null;

  function openCreate() {
    setEditId(null);
    setName('');
    setObjective('');
    setGoal('');
    setReplicateKey('seed');
    setShowModal(true);
  }

  function openEdit(g: RunGroup) {
    setEditId(g.id);
    setName(g.name);
    setObjective(g.objective_metric ?? '');
    setGoal(g.goal ?? '');
    setReplicateKey(g.replicate_key ?? '');
    setShowModal(true);
  }

  async function saveGroup(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    try {
      const saved = await api.saveGroup(projectId, {
        id: editId,
        name: name.trim(),
        objective_metric: objective.trim() || null,
        goal: goal || null,
        replicate_key: replicateKey.trim() || null,
      });
      setActiveGroupId(saved.id);
      setShowModal(false);
      onChanged();
      onToast(`Saved group "${saved.name}"`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to save group', 'error');
    } finally {
      setSaving(false);
    }
  }

  async function toggleMember(groupId: string, runId: string, currentlyIn: boolean) {
    try {
      await api.setGroupMember(projectId, groupId, runId, !currentlyIn);
      onChanged();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to update membership', 'error');
    }
  }

  async function runAggregate() {
    if (!activeGroup) return;
    const keys = aggMetrics.length
      ? aggMetrics
      : activeGroup.objective_metric
        ? [activeGroup.objective_metric]
        : numericMetrics.slice(0, 2).map(m => m.key);
    if (!keys.length) return;
    setAggLoading(true);
    setAggError('');
    try {
      const res = await api.aggregateGroup(projectId, activeGroup.id, {
        metric_keys: keys,
        x_axis: aggAxis,
        max_points: 1000,
      });
      setAggResult(res);
    } catch (err) {
      setAggError(err instanceof Error ? err.message : 'Aggregation failed');
      setAggResult(null);
    } finally {
      setAggLoading(false);
    }
  }

  return (
    <div className="wb-page">
      <div className="wb-page-header">
        <div>
          <h1>Run Groups & Replicate Aggregation</h1>
          <p>Group ablations or multi-seed runs and compute exact common-X mean ± sample std bands without interpolation.</p>
        </div>
        <button className="wb-btn wb-btn-primary" disabled={!authenticated} onClick={openCreate}>
          + New Group
        </button>
      </div>

      {!groups.length ? (
        <div className="wb-empty">
          <strong>No run groups yet</strong>
          <span>Create a group to bundle related runs or compute multi-seed mean ± std bands.</span>
        </div>
      ) : (
        <div className="wb-grid-2" style={{ gridTemplateColumns: '300px minmax(0, 1fr)' }}>
          {/* Group List */}
          <aside className="wb-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="wb-card-header" style={{ marginBottom: 4 }}>
              <h2>Groups ({groups.length})</h2>
            </div>
            {groups.map(g => (
              <button
                key={g.id}
                className={`wb-btn ${activeGroup?.id === g.id ? 'wb-btn-active' : 'wb-btn-ghost'}`}
                style={{ justifyContent: 'space-between', textAlign: 'left', padding: '8px 10px', height: 'auto' }}
                onClick={() => { setActiveGroupId(g.id); setAggResult(null); setAggError(''); }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 600 }}>{g.name}</div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    {g.replicate_key ? `seed: ${g.replicate_key}` : 'no replicate key'}
                    {g.objective_metric ? ` · ${g.objective_metric}` : ''}
                  </div>
                </div>
                <span className="wb-rail-badge">{g.runs.length}</span>
              </button>
            ))}
          </aside>

          {/* Active Group Detail + Aggregation */}
          {activeGroup && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
              <section className="wb-card">
                <div className="wb-card-header">
                  <div>
                    <h2>{activeGroup.name}</h2>
                    <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      ID: <code>{activeGroup.id}</code> · Objective: <code>{activeGroup.objective_metric || '—'}</code> ({activeGroup.goal || '—'}) · Replicate key: <code>{activeGroup.replicate_key || '—'}</code>
                    </span>
                  </div>
                  {authenticated && (
                    <button className="wb-btn wb-btn-sm" onClick={() => openEdit(activeGroup)}>Edit Group</button>
                  )}
                </div>

                <h3 style={{ fontSize: 12, margin: '0 0 8px', color: 'var(--text-secondary)' }}>
                  Member Runs ({activeGroup.runs.length} / {runs.length})
                </h3>
                <div className="wb-table-wrap" style={{ maxHeight: 260, overflowY: 'auto' }}>
                  <table className="wb-table">
                    <thead>
                      <tr>
                        <th style={{ width: 32 }}>In</th>
                        <th>Run</th>
                        <th>Status</th>
                        {activeGroup.replicate_key && <th>{activeGroup.replicate_key}</th>}
                        <th>Rows</th>
                      </tr>
                    </thead>
                    <tbody>
                      {runs.map(r => {
                        const isMember = activeGroup.runs.includes(r.id);
                        return (
                          <tr key={r.id} className={isMember ? 'selected' : ''}>
                            <td>
                              <input
                                type="checkbox"
                                className="wb-checkbox"
                                disabled={!authenticated}
                                checked={isMember}
                                onChange={() => void toggleMember(activeGroup.id, r.id, isMember)}
                              />
                            </td>
                            <td>
                              <span className="wb-swatch" style={{ background: colorMap.get(r.id) || '#2e78c7', display: 'inline-block', marginRight: 6 }} />
                              <a href={liveHref(projectId, 'run', r.id)} style={{ fontWeight: 500 }}>{r.name}</a>
                            </td>
                            <td><span className={`wb-status-badge ${statusColorClass(r.status)}`}>{r.status}</span></td>
                            {activeGroup.replicate_key && (
                              <td className="wb-mono">{formatMetricValue(r.config[activeGroup.replicate_key])}</td>
                            )}
                            <td className="wb-num">{r.row_count.toLocaleString()}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>

              {/* Seed Aggregation Panel */}
              <section className="wb-card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div className="wb-card-header" style={{ marginBottom: 0 }}>
                  <h2>Replicate Aggregation (Mean ± 1 Std Band)</h2>
                </div>
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                  <select
                    className="wb-select"
                    value={aggMetrics[0] || activeGroup.objective_metric || ''}
                    onChange={e => setAggMetrics(e.target.value ? [e.target.value] : [])}
                    aria-label="Aggregation metric"
                  >
                    <option value="">Select metric…</option>
                    {numericMetrics.slice(0, 150).map(m => <option key={m.key} value={m.key}>{m.key}</option>)}
                  </select>
                  <select className="wb-select" value={aggAxis} onChange={e => setAggAxis(e.target.value as typeof aggAxis)}>
                    <option value="step">Step (_step)</option>
                    <option value="defined">Defined axis</option>
                    <option value="timestamp">Wall Time</option>
                  </select>
                  <button
                    className="wb-btn wb-btn-primary wb-btn-sm"
                    disabled={!authenticated || aggLoading || !activeGroup.runs.length}
                    onClick={() => void runAggregate()}
                  >
                    {aggLoading ? 'Aggregating…' : 'Compute Mean ± Std Band'}
                  </button>
                </div>

                {aggError && <div className="wb-banner error" role="alert">{aggError}</div>}

                {aggResult && (
                  <>
                    {aggResult.warnings.map((w, i) => (
                      <div key={i} className="wb-banner warn">{w}</div>
                    ))}
                    {aggResult.metrics.map(m => (
                      <div key={m.metric_key} className="wb-panel">
                        <div className="wb-panel-head">
                          <span className="wb-panel-title">{m.metric_key}</span>
                          <span className="wb-chip">common X: {m.common_x_count} · summary mean: {formatMetricValue(m.stored_summary.mean, 5)}</span>
                        </div>
                        <div className="wb-panel-body">
                          {m.points.length ? (
                            <BandChart points={m.points} height={240} theme={theme} label={m.metric_key} />
                          ) : (
                            <div style={{ padding: 20, textAlign: 'center', color: 'var(--text-muted)' }}>
                              No common X points shared across all replicates.
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                  </>
                )}
              </section>
            </div>
          )}
        </div>
      )}

      {showModal && (
        <div className="wb-modal-backdrop" onClick={() => !saving && setShowModal(false)}>
          <div className="wb-modal wb-modal-sm" role="dialog" aria-label="Save run group" onClick={e => e.stopPropagation()}>
            <div className="wb-modal-head">
              <h3>{editId ? 'Edit Run Group' : 'Create Run Group'}</h3>
              <button className="wb-btn wb-btn-ghost wb-btn-sm" onClick={() => setShowModal(false)}>✕</button>
            </div>
            <form onSubmit={saveGroup}>
              <div className="wb-modal-body">
                <div className="wb-field">
                  <label htmlFor="grp-name">Group Name *</label>
                  <input id="grp-name" className="wb-input" required value={name} onChange={e => setName(e.target.value)} placeholder="e.g. qwen3-rl-seeds" />
                </div>
                <div className="wb-form-grid">
                  <div className="wb-field">
                    <label htmlFor="grp-obj">Objective Metric</label>
                    <input id="grp-obj" className="wb-input" list="grp-metrics" value={objective} onChange={e => setObjective(e.target.value)} placeholder="eval/avg@1" />
                    <datalist id="grp-metrics">
                      {numericMetrics.slice(0, 100).map(m => <option key={m.key} value={m.key} />)}
                    </datalist>
                  </div>
                  <div className="wb-field">
                    <label htmlFor="grp-goal">Goal Direction</label>
                    <select id="grp-goal" className="wb-select" value={goal} onChange={e => setGoal(e.target.value as 'min' | 'max' | '')}>
                      <option value="">None</option>
                      <option value="max">Maximize</option>
                      <option value="min">Minimize</option>
                    </select>
                  </div>
                </div>
                <div className="wb-field">
                  <label htmlFor="grp-rep">Replicate Config Key (for seed aggregation)</label>
                  <input id="grp-rep" className="wb-input" value={replicateKey} onChange={e => setReplicateKey(e.target.value)} placeholder="e.g. seed" />
                </div>
              </div>
              <div className="wb-modal-foot">
                <button type="button" className="wb-btn" disabled={saving} onClick={() => setShowModal(false)}>Cancel</button>
                <button type="submit" className="wb-btn wb-btn-primary" disabled={saving}>
                  {saving ? 'Saving…' : 'Save Group'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
