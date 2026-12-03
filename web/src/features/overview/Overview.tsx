import { useState } from 'react';
import type { Api, Metric, Project, Run, RunGroup } from '../../lib/api';
import { liveHref } from '../../lib/liveRoute';
import { errorText } from '../../lib/researchState';
import { formatMetricValue, statusColorClass } from '../../lib/workspace';
import { IconArtifacts, IconCharts, IconGroups, IconTable } from '../../components/Icons';
import { Dialog, Empty, PageHeading, RequestError } from '../../app/ui';

export function Overview({ api, project, runs, runsLoaded, catalog, groups, authorized, onUpdate }: {
  api: Api; project: Project; runs: Run[]; runsLoaded: boolean; catalog: Metric[]; groups: RunGroup[];
  authorized: boolean; onUpdate: (project: Project) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const latest = [...runs].sort((a, b) => (b.last_timestamp ?? '').localeCompare(a.last_timestamp ?? '')).slice(0, 6);
  const metric = project.primary_metric;
  const cards = [
    { label: 'Tracked runs', value: runsLoaded ? runs.length : '—', Icon: IconTable, page: 'table' },
    { label: 'Active runs', value: runsLoaded ? runs.filter(run => run.status === 'running').length : '—', Icon: IconCharts, page: 'runs' },
    { label: 'Numeric metrics', value: catalog.filter(item => item.numeric).length, Icon: IconArtifacts, page: 'runs' },
    { label: 'Run groups', value: groups.length, Icon: IconGroups, page: 'groups' },
  ] as const;
  return <div className="vm-page">
    <PageHeading title={project.name || project.id} description={project.brief || undefined}>
      <div className="vm-actions">
        {authorized && <button className="wb-btn" onClick={() => { setError(''); setEditing(true); }}>Edit project</button>}
        <a className="wb-btn wb-btn-primary" href={liveHref(project.id, 'runs')}>Open workspace</a>
      </div>
    </PageHeading>
    <div className="vm-stats">{cards.map(({ label, value, Icon, page }) =>
      <a key={label} className="vm-stat" href={liveHref(project.id, page)}><span><Icon size={17} />{label}</span><strong>{value}</strong></a>
    )}</div>
    <div className="vm-overview-grid">
      <section className="vm-card">
        <header className="vm-card-title"><h2>Recent runs</h2><a href={liveHref(project.id, 'table')}>View runs</a></header>
        {latest.length ? <div className="wb-table-scroll"><table className="wb-table"><thead><tr><th>Run</th><th>Status</th><th>Step</th>{metric && <th>{metric}</th>}</tr></thead>
          <tbody>{latest.map(run => <tr key={run.id}>
            <td><a href={liveHref(project.id, 'run', run.id)}>{run.name}</a></td>
            <td><span className={`wb-status-badge ${statusColorClass(run.status)}`}>{run.status}</span></td>
            <td>{run.last_step ?? '—'}</td>{metric && <td>{formatMetricValue(run.summary[metric])}</td>}
          </tr>)}</tbody></table></div> : <Empty title={runsLoaded ? 'No runs recorded yet' : 'Run data unavailable'} />}
      </section>
      <section className="vm-card">
        <header className="vm-card-title"><h2>Experiment context</h2></header>
        <dl className="vm-key-values">
          <dt>Primary metric</dt><dd>{metric || '—'}</dd>
          <dt>Target</dt><dd>{project.target ?? '—'}</dd>
          <dt>Baseline</dt><dd>{project.baseline_run ? <a href={liveHref(project.id, 'run', project.baseline_run)}>{project.baseline_run}</a> : '—'}</dd>
          <dt>Repository</dt><dd>{project.repo || '—'}</dd>
        </dl>
      </section>
    </div>
    {editing && <Dialog title="Edit project" onClose={() => { if (!busy) setEditing(false); }}>
      <form className="vm-form" onSubmit={async event => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const value = (name: string) => String(fields.get(name) ?? '').trim() || null;
        const target = value('target');
        setBusy(true); setError('');
        try {
          onUpdate(await api.patchProject(project.id, {
            name: value('name'), brief: value('brief'), repo: value('repo'),
            primary_metric: value('metric'), target: target === null ? null : Number(target),
            baseline_run: value('baseline'),
          }));
          setEditing(false);
        } catch (reason) { setError(errorText(reason)); } finally { setBusy(false); }
      }}>
        <label>Name<input className="wb-input" name="name" defaultValue={project.name ?? ''} /></label>
        <label>Brief<textarea className="wb-input" name="brief" defaultValue={project.brief ?? ''} /></label>
        <label>Repository<input className="wb-input" name="repo" defaultValue={project.repo ?? ''} /></label>
        <label>Primary metric<input className="wb-input" name="metric" defaultValue={metric ?? ''} /></label>
        <label>Target<input className="wb-input" type="number" step="any" name="target" defaultValue={project.target ?? ''} /></label>
        <label>Baseline run<select className="wb-select" name="baseline" defaultValue={project.baseline_run ?? ''}>
          <option value="">None</option>
          {project.baseline_run && !runs.some(run => run.id === project.baseline_run) && <option>{project.baseline_run}</option>}
          {runs.map(run => <option key={run.id} value={run.id}>{run.name} ({run.id})</option>)}
        </select></label>
        {error && <RequestError error={error} />}
        <button className="wb-btn wb-btn-primary" disabled={busy}>Save changes</button>
      </form>
    </Dialog>}
  </div>;
}
