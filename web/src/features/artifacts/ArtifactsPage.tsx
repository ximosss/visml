import { useEffect, useMemo, useState } from 'react';
import type { Api, ProjectArtifact } from '../../lib/api';
import { formatBytes } from '../../lib/workspace';

interface Props {
  api: Api;
  projectId: string;
  revision: number;
}

export function ArtifactsPage({ api, projectId, revision }: Props) {
  const [artifacts, setArtifacts] = useState<ProjectArtifact[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('all');

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    api
      .projectArtifacts(projectId, controller.signal)
      .then(rows => {
        if (!controller.signal.aborted) setArtifacts(rows);
      })
      .catch(err => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Failed to load artifacts');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [api, projectId, revision]);

  const types = useMemo(() => [...new Set(artifacts.map(a => a.type))].sort(), [artifacts]);
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return artifacts.filter(a => {
      if (typeFilter !== 'all' && a.type !== typeFilter) return false;
      if (q && !`${a.name} ${a.type} ${a.description ?? ''} ${a.aliases.join(' ')}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [artifacts, search, typeFilter]);

  return (
    <div className="wb-page">
      <div className="wb-page-header">
        <div>
          <h1>Artifacts</h1>
          <p>Versions and aliases recorded for this project.</p>
        </div>
        <div className="wb-topbar-group">
          <input
            className="wb-input"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Filter artifacts, aliases…"
            aria-label="Filter artifacts"
          />
          <select className="wb-select" aria-label="Filter artifact type" value={typeFilter} onChange={e => setTypeFilter(e.target.value)}>
            <option value="all">All types ({artifacts.length})</option>
            {types.map(t => <option key={t} value={t}>{t}</option>)}
          </select>
        </div>
      </div>

      {error && <div className="wb-banner error" role="alert">{error}</div>}

      {loading ? (
        <p style={{ color: 'var(--text-muted)' }}>Loading artifact catalog…</p>
      ) : !filtered.length ? (
        <div className="wb-empty">
          <strong>{artifacts.length ? 'No matching artifacts' : 'No artifacts registered in this project'}</strong>
          <span>Log local model or dataset references with Trackio artifacts API to inspect versions and aliases here.</span>
        </div>
      ) : (
        <div className="wb-table-wrap">
          <table className="wb-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Type</th>
                <th>Latest Version</th>
                <th>Versions</th>
                <th>Aliases</th>
                <th>Size</th>
                <th>Description</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(art => (
                <tr key={`${art.type}:${art.name}`}>
                  <td className="wb-mono" style={{ fontWeight: 600 }}>{art.name}</td>
                  <td><span className="wb-chip wb-chip-accent">{art.type}</span></td>
                  <td className="wb-mono">{art.latest_version ?? '—'}</td>
                  <td className="wb-num">{art.num_versions}</td>
                  <td>
                    <div className="wb-chips">
                      {art.aliases.length ? art.aliases.map(al => <span key={al} className="wb-chip">{al}</span>) : '—'}
                    </div>
                  </td>
                  <td className="wb-num">{formatBytes(art.size_bytes)}</td>
                  <td title={art.description ?? ''}>{art.description || '—'}</td>
                  <td style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    {art.created_at ? new Date(art.created_at).toLocaleString() : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
