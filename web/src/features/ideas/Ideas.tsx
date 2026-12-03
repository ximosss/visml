import { useEffect, useRef, useState } from 'react';
import type { Api, Run, RunGroup } from '../../lib/api';
import type { IdeaSnapshot, NoteFile } from '../../lib/ideaTypes';
import type { NoteProposal } from '../../lib/researchTypes';
import { errorText } from '../../lib/researchState';
import { liveHref } from '../../lib/liveRoute';
import { Dialog, Empty, PageHeading, RequestError, ValueDetails } from '../../app/ui';

type Tab = 'Ideas' | 'Files' | 'Review';
const tabs: Tab[] = ['Ideas', 'Files', 'Review'];

const encodeId = (id: string) => encodeURIComponent(id).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());

export function Ideas({ api, projectId, revision, refresh, runs, groups }: {
  api: Api; projectId: string; revision: number; refresh: () => void; runs: Run[]; groups: RunGroup[];
}) {
  const [tab, setTab] = useState<Tab>('Ideas');
  const [data, setData] = useState<IdeaSnapshot>();
  const [proposals, setProposals] = useState<NoteProposal[]>();
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [query, setQuery] = useState('');
  const [path, setPath] = useState('');
  const [note, setNote] = useState<NoteFile>();
  const [noteError, setNoteError] = useState('');
  const [create, setCreate] = useState(false);
  const [decision, setDecision] = useState<{ proposal: NoteProposal; action: 'apply' | 'reject' }>();
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    const fail = (reason: unknown) => { if (!controller.signal.aborted) setError(errorText(reason)); };
    if (tab === 'Review') api.noteProposals(projectId, controller.signal).then(value => {
      if (!controller.signal.aborted) setProposals(value);
    }).catch(fail);
    else api.ideas(projectId, controller.signal).then(value => {
      if (!controller.signal.aborted) setData(value);
    }).catch(fail);
    return () => controller.abort();
  }, [api, projectId, revision, tab]);

  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    setNote(undefined); setNoteError('');
    api.note(path, controller.signal).then(value => {
      if (!controller.signal.aborted) setNote(value);
    }).catch(reason => {
      if (!controller.signal.aborted) setNoteError(errorText(reason));
    });
    return () => controller.abort();
  }, [api, path]);

  async function mutate(operation: (signal: AbortSignal) => Promise<unknown>, complete?: () => void) {
    if (busy) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true); setActionError('');
    try {
      await operation(controller.signal);
      if (!controller.signal.aborted) { complete?.(); refresh(); }
    } catch (reason) {
      if (!controller.signal.aborted) setActionError(errorText(reason));
    } finally { if (!controller.signal.aborted) setBusy(false); }
  }
  const match = (value: string) => value.toLowerCase().includes(query.toLowerCase().trim());
  const cards = data?.cards.filter(card => match(`${card.path} ${card.frontmatter.title} ${card.frontmatter.hypothesis}`));
  const files = data?.files.filter(file => file.kind === 'file' && match(file.path));
  const changes = proposals?.filter(proposal => match(`${proposal.path} ${proposal.status}`));
  const titles = new Map(data?.lineage.nodes.map(node => [node.id, node.path]));
  return <div className="vm-page">
    <PageHeading title="Ideas & notes" description="Connect hypotheses to experiments and review proposed changes.">
      {tab === 'Ideas' && <button className="wb-btn wb-btn-primary" onClick={() => { setActionError(''); setCreate(true); }}>＋ New idea</button>}
    </PageHeading>
    <div className="vm-actions vm-view-tools">
      <div className="vm-segment" aria-label="Notebook view">
        {tabs.map(item => <button type="button" key={item} aria-pressed={tab === item} onClick={() => { setTab(item); setQuery(''); setActionError(''); }}>{item}</button>)}
      </div>
      <input className="wb-input" type="search" aria-label={`Search ${tab.toLowerCase()}`} placeholder={`Search ${tab.toLowerCase()}…`} value={query} onChange={event => setQuery(event.target.value)} />
    </div>
    {error && <RequestError error={error} retry={refresh} />}
    {actionError && !create && !decision && <RequestError error={actionError} />}
    {tab === 'Ideas' && <>
      {!cards?.length ? <Empty title={cards ? 'No matching ideas' : 'Loading ideas…'} /> : <div className="vm-project-grid">
        {cards.map(card => <article key={card.path} className="vm-card vm-idea-card">
          <header><button className="vm-text-button" onClick={() => setPath(card.path)}>{String(card.frontmatter.title || card.path)}</button>
            {card.cross_project ? <span className="wb-badge">{card.source_project}</span> :
              <select className="wb-select" aria-label={`Status of ${card.frontmatter.title}`} value={String(card.frontmatter.status ?? 'idea')}
                disabled={busy} onChange={event => {
                  const status = event.target.value;
                  void mutate(signal => api.setIdeaStatus(card.path, status, card.hash, signal));
                }}>
                {['idea', 'doing', 'done', 'dropped'].map(status => <option key={status}>{status}</option>)}
              </select>}
          </header>
          {typeof card.frontmatter.hypothesis === 'string' && <p>{card.frontmatter.hypothesis}</p>}
          <small>{card.progress.run_count} linked runs{card.progress.fraction === null ? '' : ` · ${Math.round(card.progress.fraction * 100)}% of planned steps`}</small>
          {card.issues.map((issue, index) => <p role="status" key={index}>{issue}</p>)}
          {!!card.references.length && <ValueDetails title="Experiment references" value={card.references} />}
        </article>)}
      </div>}
      {data && <section className="vm-card vm-lineage">
        <header className="vm-card-title"><h2>Idea lineage</h2></header>
        {!data.lineage.edges.length ? <p>No parent relationships recorded.</p> : <ul>{data.lineage.edges.map(edge => <li key={edge.path}>
          {titles.get(edge.parent) || edge.parent} / <button className="vm-text-button" onClick={() => setPath(edge.path)}>{edge.path}</button> <span>{edge.status === 'missing' ? '(parent missing)' : ''}</span>
        </li>)}</ul>}
        {!!data.lineage.orphan_runs.length && <details><summary>{data.lineage.orphan_runs.length} unlinked runs</summary>
          <ul>{data.lineage.orphan_runs.map(run => <li key={run.id}><a href={liveHref(projectId, 'run', run.id)}>{run.name || run.id}</a></li>)}</ul>
        </details>}
      </section>}
    </>}
    {tab === 'Files' && (!files?.length ? <Empty title={files ? 'No matching files' : 'Loading files…'} /> :
      <ul className="vm-card vm-note-list">{files.map(file => <li key={file.path}>
        <button className="vm-text-button" onClick={() => setPath(file.path)}>{file.path}</button>
        {file.parse_error && <span>Frontmatter error</span>}
      </li>)}</ul>)}
    {tab === 'Review' && (!changes?.length ? <Empty title={changes ? 'No matching proposals' : 'Loading proposals…'} /> :
      <div className="vm-review-list">{changes.map(proposal => <section className="vm-card vm-idea-card" key={proposal.id}>
        <header><h2>{proposal.path}</h2><span className="wb-badge">{proposal.status}</span></header>
        <small>{proposal.source} · {new Date(proposal.created_at * 1000).toLocaleString()}</small>
        <details className="vm-value"><summary>Review diff</summary><pre>{proposal.diff || '(No textual change)'}</pre></details>
        {proposal.status === 'proposed' && <div className="vm-actions">
          <button className="wb-btn wb-btn-primary" disabled={busy} onClick={() => { setActionError(''); setDecision({ proposal, action: 'apply' }); }}>Apply proposal</button>
          <button className="wb-btn" disabled={busy} onClick={() => { setActionError(''); setDecision({ proposal, action: 'reject' }); }}>Reject</button>
        </div>}
      </section>)}</div>)}
    {path && <Dialog title={path} onClose={() => setPath('')}>
      {noteError ? <RequestError error={noteError} /> : note?.path === path ? <div className="vm-note-preview">
        {note.parse_error && <RequestError error={note.parse_error} />}
        <pre>{note.body}</pre><ValueDetails title="Frontmatter" value={note.frontmatter} />
      </div> : <p role="status">Loading note…</p>}
    </Dialog>}
    {create && <Dialog title="New idea" onClose={() => { if (!busy) setCreate(false); }}>
      <form className="vm-form" onSubmit={event => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const parent = String(fields.get('parent'));
        const links = (field: 'run' | 'group') => fields.getAll(field).map(id => `vis://${projectId}/${field}/${encodeId(String(id))}`);
        void mutate(signal => api.createIdea(projectId, {
          title: String(fields.get('title')).trim(), hypothesis: String(fields.get('hypothesis')),
          ...(parent ? { parent } : {}), runs: links('run'), groups: links('group'),
        }, signal), () => setCreate(false));
      }}>
        <label>Title<input className="wb-input" name="title" maxLength={500} required /></label>
        <label>Hypothesis<textarea className="wb-input" name="hypothesis" /></label>
        <label>Parent idea<select className="wb-select" name="parent"><option value="">None</option>
          {data?.lineage.nodes.filter(node => node.id).map(node => <option key={node.path} value={node.id}>{node.path}</option>)}
        </select></label>
        {!!runs.length && <label>Linked runs<select className="wb-select" name="run" multiple size={Math.min(5, runs.length)}>
          {runs.map(run => <option key={run.id} value={run.id}>{run.name || run.id}</option>)}
        </select></label>}
        {!!groups.length && <label>Linked groups<select className="wb-select" name="group" multiple size={Math.min(5, groups.length)}>
          {groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
        </select></label>}
        {(!!runs.length || !!groups.length) && <small>Use Ctrl or Command to select multiple entries.</small>}
        {actionError && <RequestError error={actionError} />}
        <button className="wb-btn wb-btn-primary" disabled={busy}>Create idea</button>
      </form>
    </Dialog>}
    {decision && <Dialog title={decision.action === 'apply' ? 'Apply note proposal' : 'Reject note proposal'} onClose={() => { if (!busy) setDecision(undefined); }}>
      <div className="vm-form"><p>{decision.proposal.path}</p><pre className="vm-review-diff">{decision.proposal.diff}</pre>
        {actionError && <RequestError error={actionError} />}
        <button className="wb-btn wb-btn-primary" disabled={busy} onClick={() => void mutate(signal => api.reviewNoteProposal(decision.proposal.id, decision.action, signal),
          () => { setProposals(current => current?.map(row => row.id === decision.proposal.id ? { ...row, status: decision.action === 'apply' ? 'applied' : 'rejected' } : row)); setDecision(undefined); })}>
          {decision.action === 'apply' ? 'Confirm apply' : 'Confirm rejection'}
        </button>
      </div>
    </Dialog>}
  </div>;
}
