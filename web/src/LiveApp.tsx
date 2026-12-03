import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { ErrorBoundary } from './components/ErrorBoundary';
import { IconArtifacts, IconCharts, IconCompare, IconEpisodes, IconGroups, IconHistory, IconMoon, IconOverview, IconSpark, IconSun, IconTable } from './components/Icons';
import { Api } from './lib/api';
import type { Project } from './lib/api';
import { liveHref, parseLiveRoute } from './lib/liveRoute';
import type { LiveRoute, LiveSection } from './lib/liveRoute';
import { errorText } from './lib/researchState';
import { useProject } from './app/useProject';
import { Dialog, Empty, PageHeading, RequestError } from './app/ui';
import { Overview } from './features/overview/Overview';
import './styles/tokens.css';
import './styles/views.css';
import './styles/app.css';

const Workspace = lazy(() => import('./features/workspace/Workspace').then(m => ({ default: m.Workspace })));
const RunsTable = lazy(() => import('./features/runs/RunsTableView').then(m => ({ default: m.RunsTableView })));
const RunDetail = lazy(() => import('./features/runs/RunDetailPage').then(m => ({ default: m.RunDetailPage })));
const Compare = lazy(() => import('./features/compare/RunComparePage').then(m => ({ default: m.RunComparePage })));
const Groups = lazy(() => import('./features/groups/GroupsPage').then(m => ({ default: m.GroupsPage })));
const Artifacts = lazy(() => import('./features/artifacts/ArtifactsPage').then(m => ({ default: m.ArtifactsPage })));
const Episodes = lazy(() => import('./features/episodes/EpisodesPage').then(m => ({ default: m.EpisodesPage })));
const Ideas = lazy(() => import('./features/ideas/Ideas').then(m => ({ default: m.Ideas })));
const Research = lazy(() => import('./ResearchPage').then(m => ({ default: m.ResearchPage })));
const History = lazy(() => import('./ResearchHistory').then(m => ({ default: m.ResearchHistory })));

const NAVIGATION = [
  { title: 'Experiments', items: [
    ['overview', 'Overview', IconOverview], ['runs', 'Workspace', IconCharts],
    ['table', 'Runs', IconTable], ['compare', 'Compare', IconCompare], ['groups', 'Groups', IconGroups],
  ] },
  { title: 'Research', items: [
    ['ideas', 'Ideas & notes', IconSpark], ['history', 'Research history', IconHistory],
    ['episodes', 'Episodes', IconEpisodes], ['artifacts', 'Artifacts', IconArtifacts],
  ] },
] as const;

function ConnectionDialog({ token, onApply, onDisconnect, onClose }: {
  token: string; onApply: (token: string) => void; onDisconnect: () => void; onClose: () => void;
}) {
  const [value, setValue] = useState('');
  const [fileError, setFileError] = useState('');
  const [fileLoading, setFileLoading] = useState(false);
  return <Dialog title="Connect to Vis-ML" onClose={onClose}>
    <form className="vm-form" onSubmit={event => { event.preventDefault(); if (!fileLoading && value.trim()) onApply(value.trim()); }}>
      <p>Choose the <code>service.token</code> file in the active backend data directory, or paste its contents. The token stays in this tab’s memory.</p>
      <label>Token file<input type="file" className="wb-input" disabled={fileLoading} onChange={async event => {
        const field = event.currentTarget;
        const file = field.files?.[0];
        if (!file) return;
        setFileError('');
        setValue('');
        setFileLoading(true);
        try {
          if (file.size > 4096) throw new Error('Select the small service.token text file.');
          const content = (await file.text()).trim();
          if (!content || /\s/.test(content)) throw new Error('Select a service.token file containing a single token.');
          setValue(content);
        } catch (reason) {
          setFileError(errorText(reason));
        } finally {
          field.value = '';
          setFileLoading(false);
        }
      }} /></label>
      <label>Service token<input type="password" className="wb-input" autoFocus autoComplete="off" value={value} disabled={fileLoading}
        onChange={event => { setFileError(''); setValue(event.target.value); }} /></label>
      {fileError && <RequestError error={fileError} />}
      <div className="vm-actions">
        <button className="wb-btn wb-btn-primary" disabled={fileLoading || !value.trim()}>Apply</button>
        {token && <button type="button" className="wb-btn" onClick={onDisconnect}>Disconnect</button>}
      </div>
    </form>
  </Dialog>;
}

export default function LiveApp() {
  const [route, setRoute] = useState(() => parseLiveRoute(location.hash));
  const [session, setSession] = useState({ token: '', id: 0 });
  const [theme, setTheme] = useState<'dark' | 'light'>('light');
  const [connect, setConnect] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const api = useMemo(() => new Api(session.token), [session]);
  const authorized = !!session.token;

  useEffect(() => {
    const handle = () => setRoute(parseLiveRoute(location.hash));
    addEventListener('hashchange', handle);
    return () => removeEventListener('hashchange', handle);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setError(''); setLoading(true);
    api.projects(controller.signal).then(rows => {
      if (!controller.signal.aborted) setProjects(rows);
    }).catch(reason => {
      if (!controller.signal.aborted) setError(errorText(reason));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [api, retry]);

  function updateProject(project: Project) {
    setProjects(rows => rows.some(row => row.id === project.id)
      ? rows.map(row => row.id === project.id ? project : row) : [...rows, project]);
  }
  function updateSession(token: string) {
    setSession(current => ({ token, id: current.id + 1 }));
    setConnect(false);
  }
  const project = projects.find(row => row.id === route.project);

  return <div className="wb-root vm-root" data-theme={theme}>
    <header className="vm-topbar">
      <a className="vm-brand" href="#/"><span aria-hidden="true" className="vm-mark"><IconCharts size={19} /></span>Vis-ML</a>
      <div className="vm-project-switch">
        <span aria-hidden="true">/</span>
        <select className="wb-select" aria-label="Project" value={route.project} onChange={event => {
          location.hash = event.target.value ? liveHref(event.target.value, 'overview') : '#/';
        }}>
          <option value="">All projects</option>
          {route.project && !project && <option value={route.project}>{route.project}</option>}
          {projects.map(row => <option key={row.id} value={row.id}>{row.name || row.id}</option>)}
        </select>
      </div>
      <div className="vm-top-actions">
        <button className="wb-btn wb-btn-icon" aria-label={theme === 'dark' ? 'Light theme' : 'Dark theme'} onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
          {theme === 'dark' ? <IconSun /> : <IconMoon />}
        </button>
        <button className={`wb-btn ${authorized ? '' : 'wb-btn-primary'}`} onClick={() => setConnect(true)}>{authorized ? 'Connection' : 'Connect'}</button>
      </div>
    </header>
    {error && <RequestError error={error} retry={() => setRetry(n => n + 1)} />}
    {project ? <ProjectShell key={JSON.stringify([project.id, session.id])} {...{
      api, project, route, authorized, theme, updateProject,
    }} onConnect={() => setConnect(true)} /> :
      route.project ? <main className="vm-page"><Empty title={loading ? 'Loading project…' : 'Project unavailable'}>
        <a href="#/">Browse projects</a>
      </Empty></main> :
      <ProjectsHome key={session.id} {...{ api, projects, loading, authorized }} onConnect={() => setConnect(true)}
        onCreated={value => { updateProject(value); location.hash = liveHref(value.id, 'overview'); }} />}
    {connect && <ConnectionDialog token={session.token} onClose={() => setConnect(false)} onApply={updateSession} onDisconnect={() => updateSession('')} />}
  </div>;
}

function ProjectShell({ api, project, route, authorized, theme, updateProject, onConnect }: {
  api: Api; project: Project; route: LiveRoute; authorized: boolean; theme: 'light' | 'dark';
  updateProject: (project: Project) => void; onConnect: () => void;
}) {
  const projectId = project.id;
  const state = useProject(api, projectId, authorized);
  const { runs, runsLoaded, catalog, groups, pages, selected, setSelected, colorMap, revision, status, error, refresh } = state;
  const [feedback, setFeedback] = useState<{ message: string; tone: string }>();
  const onToast = (message: string, tone = 'info') => setFeedback({ message, tone });
  const navigate = (page: LiveSection, id?: string) => { location.hash = liveHref(projectId, page, id); };
  const available = authorized || route.page === 'overview' || route.page === 'artifacts';
  const shared = { api, projectId, authenticated: authorized, revision, theme };

  return <div className="vm-shell">
    <aside className="vm-rail">
      <div className="vm-rail-project"><div className="vm-project-icon"><IconGroups size={17} /></div>
        <div><strong title={project.name || projectId}>{project.name || projectId}</strong><span>Project</span></div>
      </div>
      <nav aria-label="Project navigation">
        {NAVIGATION.map(section => <div className="vm-nav-group" key={section.title}>
          <div className="vm-nav-label">{section.title}</div>
          {section.items.map(([page, label, Icon]) =>
            <a key={page} href={liveHref(projectId, page)} aria-current={route.page === page || (page === 'table' && route.page === 'run') ? 'page' : undefined}>
              <Icon size={17} /><span>{label}</span>
              {page === 'table' && runsLoaded && <small>{runs.length}</small>}
            </a>)}
        </div>)}
        {pages.some(page => page.status === 'open') && <div className="vm-nav-group">
          <div className="vm-nav-label">Open research</div>
          {pages.filter(page => page.status === 'open').map(page =>
            <a key={page.id} href={liveHref(projectId, 'research', page.id)} aria-current={route.pageId === page.id ? 'page' : undefined} title={page.metric_key}>
              <IconSpark size={17} /><span>{page.metric_key}</span>
            </a>)}
        </div>}
      </nav>
      <footer className="vm-rail-footer">
        <span className={`vm-connection ${status}`} role="status">
          {authorized ? { live: 'Live updates', unauthorized: 'Token rejected', connecting: 'Connecting', reconnecting: 'Reconnecting' }[status] : 'Read-only session'}
        </span>
        <button className="wb-btn wb-btn-icon" onClick={refresh} aria-label="Refresh project" title="Refresh project">↻</button>
      </footer>
    </aside>
    <main className="vm-main" id="main-content">
      {status === 'unauthorized' && authorized ? <RequestError error="Live authorization failed. Use the service.token from the active backend data directory." retry={onConnect} retryLabel="Replace token" />
        : error && <RequestError error={error} retry={refresh} />}
      {status === 'reconnecting' && <div className="wb-banner warn" role="status">Live updates disconnected. Displayed data may be stale.</div>}
      {feedback && <div className={`wb-banner ${feedback.tone === 'error' ? 'error' : ''}`} role="status">
        <span>{feedback.message}</span><button className="wb-btn wb-btn-sm" onClick={() => setFeedback(undefined)}>Dismiss</button>
      </div>}
      <ErrorBoundary key={route.page}>
        <Suspense fallback={<div className="vm-page" role="status">Loading view…</div>}>
          {!available ? <div className="vm-page"><PageHeading title={NAVIGATION.flatMap(section => [...section.items]).find(([page]) => page === route.page)?.[1] ?? 'Research'} />
            <Empty title="Connect to open this view"><button className="wb-btn wb-btn-primary" onClick={onConnect}>Connect service</button></Empty></div> : <>
            {route.page === 'overview' && <Overview {...{ api, project, runs, runsLoaded, catalog, groups, authorized }} onUpdate={updateProject} />}
            {route.page === 'runs' && <Workspace {...{ api, project, runs, runsLoaded, catalog, revision, theme, setSelection: setSelected, selection: selected, colors: colorMap, refresh }} />}
            {route.page === 'table' && <RunsTable {...shared} {...{ runs, runsLoaded, groups, selectedRunIds: selected, onChangeSelectedRuns: setSelected, colorMap, onRefresh: refresh, onToast }} />}
            {route.page === 'run' && route.runId && <RunDetail key={route.runId} {...shared} runId={route.runId} activeTab={route.runTab ?? 'overview'}
              catalog={catalog} color={colorMap.get(route.runId) ?? '#7056d4'} onSoloInWorkspace={id => setSelected([id])} onToast={onToast} />}
            {route.page === 'compare' && <Compare key={JSON.stringify([route.compareLeft, route.compareRight])} {...shared} runs={runs} catalog={catalog} initialLeft={route.compareLeft} initialRight={route.compareRight} />}
            {route.page === 'groups' && <Groups {...shared} {...{ runs, groups, catalog, colorMap, onChanged: refresh, onToast }} />}
            {route.page === 'artifacts' && <Artifacts {...shared} />}
            {route.page === 'episodes' && <Episodes {...shared} runs={runs} />}
            {route.page === 'ideas' && <Ideas {...shared} refresh={refresh} runs={runs} groups={groups} />}
            {route.page === 'history' && <div className="vm-page"><History {...shared} refreshKey={revision} onOpen={id => { refresh(); navigate('research', id); }} /></div>}
            {route.page === 'research' && route.pageId && <div className="vm-page"><Research key={route.pageId} {...shared}
              pageId={route.pageId} onNavigate={id => { refresh(); navigate(id ? 'research' : 'history', id); }} onChanged={refresh} /></div>}
          </>}
        </Suspense>
      </ErrorBoundary>
    </main>
  </div>;
}

function ProjectsHome({ api, projects, loading, authorized, onConnect, onCreated }: {
  api: Api; projects: Project[]; loading: boolean; authorized: boolean; onConnect: () => void; onCreated: (project: Project) => void;
}) {
  const [search, setSearch] = useState('');
  const [create, setCreate] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const visible = projects.filter(project => `${project.name} ${project.id} ${project.brief}`.toLowerCase().includes(search.toLowerCase()));
  return <main className="vm-page vm-home">
    <PageHeading title="Projects" description="Track experiments and investigate model behavior.">
      <button className="wb-btn wb-btn-primary" onClick={() => authorized ? setCreate(true) : onConnect()}>＋ New project</button>
    </PageHeading>
    {projects.length > 0 && <input type="search" className="wb-input vm-project-search" aria-label="Search projects" placeholder="Search projects…" value={search} onChange={event => setSearch(event.target.value)} />}
    {visible.length ? <div className="vm-project-grid">
      {visible.map(project => <a className="vm-card vm-project-card" href={liveHref(project.id, 'overview')} key={project.id}>
        <span className="vm-project-icon"><IconGroups size={20} /></span>
        <h2>{project.name || project.id}</h2><code>{project.id}</code>
        {project.brief && <p>{project.brief}</p>}
      </a>)}
    </div> : <Empty title={loading ? 'Loading projects…' : search ? 'No matching projects' : 'No projects yet'}>
      {!loading && !search && <p>Create a project or log a run using the Vis-ML SDK.</p>}
    </Empty>}
    {create && <Dialog title="New project" onClose={() => { if (!busy) setCreate(false); }}>
      <form className="vm-form" onSubmit={async event => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        setBusy(true); setError('');
        try {
          const project = await api.createProject({ id: String(fields.get('id')).trim(), name: String(fields.get('name')).trim() || null, brief: String(fields.get('brief')).trim() });
          setCreate(false); onCreated(project);
        } catch (reason) { setError(errorText(reason)); } finally { setBusy(false); }
      }}>
        <label>Project ID<input className="wb-input" name="id" required /></label>
        <label>Display name<input className="wb-input" name="name" /></label>
        <label>Brief<textarea className="wb-input" name="brief" /></label>
        {error && <RequestError error={error} />}
        <button className="wb-btn wb-btn-primary" disabled={busy}>Create project</button>
      </form>
    </Dialog>}
  </main>;
}
