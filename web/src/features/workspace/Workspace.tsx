import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../../lib/api';
import type { Api, LayoutPayload, LayoutRecord, LayoutPanelSpec, Metric, Project, Run, XAxis } from '../../lib/api';
import type { PageOpenRequest } from '../../lib/researchTypes';
import { liveHref, parseLiveRoute } from '../../lib/liveRoute';
import { errorText } from '../../lib/researchState';
import { compileMetricFilter, formatAxisLabel, MAX_PLOTTED_RUNS, statusColorClass } from '../../lib/workspace';
import { Dialog, Empty, PageHeading, Pager, RequestError } from '../../app/ui';
import { IconCharts, IconTable } from '../../components/Icons';
import { AXES, MetricPanel } from './MetricPanel';

const PAGE_SIZE = 6;
const titleOf = (panel: LayoutPanelSpec) => panel.title || panel.metric_keys.join(', ');

interface Props {
  api: Api;
  project: Project;
  catalog: Metric[];
  runs: Run[];
  runsLoaded: boolean;
  selection: string[];
  setSelection: (ids: string[]) => void;
  colors: Map<string, string>;
  revision: number;
  theme: 'dark' | 'light';
  refresh: () => void;
}

export function Workspace({ api, project, catalog, runs, runsLoaded, selection, setSelection, colors, revision, theme, refresh }: Props) {
  const { id: projectId } = project;
  const [record, setRecord] = useState<LayoutRecord>();
  const [draft, setDraft] = useState<LayoutPayload>();
  const [query, setQuery] = useState('');
  const [runSearch, setRunSearch] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [runPage, setRunPage] = useState(0);
  const [panelPage, setPanelPage] = useState(0);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<LayoutPanelSpec | null>();
  const [inspect, setInspect] = useState<LayoutPanelSpec>();
  const [openIntent, setOpenIntent] = useState<PageOpenRequest>();
  const [researchError, setResearchError] = useState('');
  const [opening, setOpening] = useState(false);
  const mutation = useRef<AbortController | null>(null);
  useEffect(() => () => mutation.current?.abort(), []);

  useEffect(() => {
    const controller = new AbortController();
    api.getLayout(projectId, 'runs', controller.signal).then(data => {
      if (!controller.signal.aborted) {
        setRecord(current => data.revision >= (current?.revision ?? 0) ? data : current);

      }
    }).catch(reason => {
      if (!controller.signal.aborted) setError(errorText(reason));
    });
    return () => controller.abort();
  }, [api, projectId, reload, revision]);

  const layout = draft ?? record?.payload;
  const numeric = useMemo(() => catalog.filter(metric => metric.numeric), [catalog]);
  const sections = useMemo(() => new Map(numeric.map(metric => [metric.key, metric.section || 'Metrics'])), [numeric]);
  const filter = compileMetricFilter(layout?.filter_regex ?? '');
  const eligible = (layout?.panels ?? []).filter(panel => !record?.generated || draft || panel.metric_keys.some(key => sections.has(key)));
  const matches = eligible.filter(panel =>
    titleOf(panel).toLowerCase().includes(query.toLowerCase()) || panel.metric_keys.some(key => key.toLowerCase().includes(query.toLowerCase())));
  const filtered = matches.filter(panel => panel.pinned || !filter.regex || panel.metric_keys.some(key => filter.regex!.test(key)));
  const ordered = !draft && record?.generated && project.primary_metric ? [...filtered].sort((a, b) =>
    Number(b.metric_keys.includes(project.primary_metric!)) - Number(a.metric_keys.includes(project.primary_metric!))) : filtered;
  const groups = new Map<string, LayoutPanelSpec[]>();
  for (const panel of ordered) {
    const section = panel.pinned ? 'Pinned panels' : sections.get(panel.metric_keys[0]) ?? 'Other metrics';
    if (!groups.has(section)) groups.set(section, []);
    groups.get(section)!.push(panel);
  }
  const shown = [...groups].flatMap(([group, panels]) => layout?.collapsed_sections?.includes(group) ? [] : panels);
  const visiblePage = Math.min(panelPage, Math.max(0, Math.ceil(shown.length / PAGE_SIZE) - 1));
  const visibleIds = new Set(shown.slice(visiblePage * PAGE_SIZE, (visiblePage + 1) * PAGE_SIZE).map(panel => panel.id));
  const runMatches = runs.filter(run => (!selectedOnly || selection.includes(run.id)) &&
    `${run.name} ${run.id} ${run.tags?.join(' ')} ${run.status}`.toLowerCase().includes(runSearch.toLowerCase()));
  const runLimit = 12;
  const visibleRunPage = Math.min(runPage, Math.max(0, Math.ceil(runMatches.length / runLimit) - 1));

  function update(next: LayoutPayload) {
    setDraft(next);
    if (!draft) setConflict(false);
  }

  async function save() {
    if (!draft || busy || conflict) return;
    // Pin the revision read when this draft began, even if live refresh saw another writer.
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(true); setError('');
    try {
      const saved = await api.saveLayout(projectId, 'runs', { expected_revision: draftRevision.current, payload: draft }, controller.signal);
      if (controller.signal.aborted) return;
      setRecord(saved); setDraft(undefined);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (reason instanceof ApiError && reason.status === 409) setConflict(true);
      setError(errorText(reason));
    } finally { if (!controller.signal.aborted) setBusy(false); }
  }

  const draftRevision = useRef(0);
  function edit(patch: Partial<LayoutPayload>) {
    if (!record || !layout || busy) return;
    if (!draft) draftRevision.current = record.revision;
    update({ ...layout, panels: eligible, ...patch });
  }
  function discard() {
    setDraft(undefined); setError(''); setConflict(false); setReload(n => n + 1);
  }
  function toggleRun(id: string) {
    if (selection.includes(id)) setSelection(selection.filter(item => item !== id));
    else if (selection.length < MAX_PLOTTED_RUNS) setSelection([...selection, id]);
  }
  async function openResearch(intent: PageOpenRequest, choice?: 'new' | 'restore') {
    if (opening) return;
    const controller = new AbortController();
    mutation.current = controller;
    setOpening(true); setResearchError('');
    try {
      let page = await api.openPage(projectId, { ...intent, ...(choice ? { choice } : {}) }, controller.signal);
      if (controller.signal.aborted) return;
      // The view belongs to the same persisted page identity and is guarded by CAS.
      const view = { ...page.view, ...intent.view };
      if (JSON.stringify(view) !== JSON.stringify(page.view)) {
        page = await api.patchPage(projectId, page.id, { expected_revision: page.revision, view }, controller.signal);
      }
      if (controller.signal.aborted) return;
      const route = parseLiveRoute(location.hash);
      if (route.project === projectId && route.page === 'runs') location.hash = liveHref(projectId, 'research', page.id);
      refresh();
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (reason instanceof ApiError && reason.status === 409 && reason.message.includes('choose new or restore') && !choice) setOpenIntent(intent);
      else setResearchError(errorText(reason));
    } finally { if (!controller.signal.aborted) setOpening(false); }
  }

  const panelProps = { api, projectId, selection, runs, colors, smooth: layout?.global_smooth ?? 0, revision, theme };
  const locked = busy || conflict;
  return <div className="vm-page">
    <PageHeading title="Metrics workspace" description="Compare training signals across runs.">
      <div className="vm-actions">
        <a className="wb-btn" href={liveHref(projectId, 'table')}><IconTable />Runs table</a>
        <button className="wb-btn wb-btn-primary" disabled={!layout || locked || !numeric.length || eligible.length >= 500} onClick={() => setEditing(null)}>＋ Add panel</button>
      </div>
    </PageHeading>
    {error && <RequestError error={error} retry={conflict ? undefined : () => setReload(n => n + 1)} />}
    {conflict && <p className="vm-hint">This layout changed on the server. Your draft stays here until you discard it and load the latest revision.</p>}
    <div className="vm-workbench">
      <div className="vm-workbench-main">
        <div className="vm-card vm-panel-toolbar">
          <input className="wb-input" type="search" aria-label="Search panels" placeholder="Search panels…" value={query} onChange={event => { setQuery(event.target.value); setPanelPage(0); }} />
          <label>EMA <select className="wb-select" aria-label="Workspace smoothing" value={layout?.global_smooth ?? 0} disabled={!layout || locked}
            onChange={event => edit({ global_smooth: Number(event.target.value) })}>
            {[...new Set([0, 0.25, 0.5, 0.75, 0.9, 0.99, layout?.global_smooth ?? 0])].sort((a, b) => a-b)
              .map(value => <option key={value} value={value}>{value || 'Off'}</option>)}
          </select></label>
          {draft && <div className="vm-actions">
            <button className="wb-btn" disabled={busy} onClick={discard}>{conflict ? 'Discard and reload' : 'Discard'}</button>
            <button className="wb-btn wb-btn-primary" disabled={locked || draft.panels.length > 500} onClick={() => void save()}>{busy ? 'Saving…' : 'Save layout'}</button>
          </div>}
        </div>
        <div className="vm-workspace-meta">
          <span>{selection.length} selected · {filtered.length} panels</span>
          {record?.generated && !draft && <span>Automatic layout</span>}
          {draft && <span>Unsaved layout</span>}
          {!!record?.new_metrics.length && !record.generated && <span>{record.new_metrics.length} unassigned metrics</span>}
        </div>
        {filter.error && <p className="vm-hint">Saved panel filter could not be read. Showing matching titles.</p>}
        {draft && draft.panels.length > 500 && <RequestError error="The server allows up to 500 saved panels. Remove panels to save this layout." />}
        {!filtered.length && <Empty title={!layout ? 'Loading workspace…' : query ? 'No matching panels' : 'No numeric panels'} />}
        {/* Only open sections on the current panel page mount charts or issue queries. */}
        {[...groups].filter(([section, panels]) => layout?.collapsed_sections?.includes(section) || panels.some(panel => visibleIds.has(panel.id)))
          .map(([section, panels]) => {
            const closed = !!layout?.collapsed_sections?.includes(section);
            return <section className="vm-panel-section" key={section}>
              <button className="vm-section-heading" aria-expanded={!closed} disabled={locked} onClick={() => {
                const current = layout?.collapsed_sections ?? [];
                edit({ collapsed_sections: closed ? current.filter(item => item !== section) : [...current, section] });
              }}><IconCharts />{section}<span>{panels.length}</span></button>
              {!closed && <div className="vm-panel-grid">{panels.filter(panel => visibleIds.has(panel.id)).map(panel =>
                <MetricPanel key={panel.id} {...panelProps} panel={panel} onExpand={() => { setResearchError(''); setInspect(panel); }}
                  onEdit={locked ? undefined : () => setEditing(panel)} />
              )}</div>}
            </section>;
          })}
        {shown.length > PAGE_SIZE && <Pager current={visiblePage} count={shown.length} size={PAGE_SIZE} onChange={setPanelPage} label="panels" />}
      </div>
      <aside className="vm-card vm-run-picker" aria-label="Runs on charts">
        <header className="vm-card-title">
          <h2>Runs on charts</h2><span>{selection.length}/{MAX_PLOTTED_RUNS}</span>
          <button className="wb-btn wb-btn-sm vm-picker-toggle" aria-expanded={pickerOpen} onClick={() => setPickerOpen(value => !value)}>{pickerOpen ? 'Hide runs' : 'Choose runs'}</button>
        </header>
        <div className={pickerOpen ? 'vm-picker-content open' : 'vm-picker-content'}>
          <div className="vm-run-controls">
            <input className="wb-input" type="search" aria-label="Search runs" placeholder="Search runs…" value={runSearch} onChange={event => { setRunSearch(event.target.value); setRunPage(0); }} />
            <div className="vm-actions">
              <label><input type="checkbox" checked={selectedOnly} onChange={event => { setSelectedOnly(event.target.checked); setRunPage(0); }} /> Selected only</label>
              <button className="wb-btn wb-btn-sm" disabled={!selection.length} onClick={() => setSelection([])}>Clear</button>
            </div>
          </div>
          {runMatches.slice(visibleRunPage * runLimit, (visibleRunPage + 1) * runLimit).map(run =>
            <div className="vm-run-row" key={run.id}>
              <input aria-label={`Plot ${run.id}`} type="checkbox" checked={selection.includes(run.id)}
                disabled={selection.length >= MAX_PLOTTED_RUNS && !selection.includes(run.id)} onChange={() => toggleRun(run.id)} />
              <i style={{ background: colors.get(run.id) }} />
              <a href={liveHref(projectId, 'run', run.id)} title={`${run.name} · ${run.id}`}>{run.name || run.id}</a>
              <span className={`wb-status-badge ${statusColorClass(run.status)}`}>{run.status}</span>
            </div>)}
          {!runMatches.length && <Empty title={runsLoaded ? 'No matching runs' : 'Loading runs…'} />}
          {runMatches.length > runLimit && <Pager current={visibleRunPage} count={runMatches.length} size={runLimit} onChange={setRunPage} label="runs" />}
        </div>
      </aside>
    </div>
    {editing !== undefined && <PanelEditor panel={editing} metrics={numeric}
      onClose={() => setEditing(undefined)} onSave={panel => {
        edit({ panels: editing ? eligible.map(item => item.id === panel.id ? panel : item) : [panel, ...eligible] });
        setEditing(undefined); setPanelPage(0);
      }} onRemove={editing ? () => { edit({ panels: eligible.filter(item => item.id !== editing.id) }); setEditing(undefined); } : undefined} />}
    {inspect && <Dialog title={titleOf(inspect)} onClose={() => { if (!opening) { setInspect(undefined); setOpenIntent(undefined); } }}>
      <MetricPanel {...panelProps} panel={inspect} expanded onResearch={(metric, axis, smooth, range) => {
        void openResearch({ metric_key: metric, run_ids: [...selection], view: { x_axis: axis, smooth, range, selection: range } });
      }} />
      {researchError && <RequestError error={researchError} />}
      {opening && <p role="status">Opening research page…</p>}
      {openIntent && <div className="vm-form"><p>A matching research page is in History. Choose which thread to use.</p><div className="vm-actions">
        <button className="wb-btn" disabled={opening} onClick={() => void openResearch(openIntent, 'restore')}>Restore previous thread</button>
        <button className="wb-btn wb-btn-primary" disabled={opening} onClick={() => void openResearch(openIntent, 'new')}>Start a new thread</button>
      </div></div>}
    </Dialog>}
  </div>;
}

function PanelEditor({ panel, metrics, onClose, onSave, onRemove }: {
  panel: LayoutPanelSpec | null; metrics: Metric[]; onClose: () => void; onSave: (panel: LayoutPanelSpec) => void; onRemove?: () => void;
}) {
  const [entry, setEntry] = useState('');
  const [keys, setKeys] = useState(panel?.metric_keys ?? []);
  const choices = metrics.filter(metric => metric.key.toLowerCase().includes(entry.toLowerCase()) && !keys.includes(metric.key));
  return <Dialog title={panel ? 'Panel settings' : 'Add metric panel'} onClose={onClose}>
    <form className="vm-form" onSubmit={event => {
      event.preventDefault();
      if (!keys.length) return;
      const fields = new FormData(event.currentTarget);
      const smooth = String(fields.get('smooth'));
      onSave({
        id: panel?.id ?? crypto.randomUUID(), metric_keys: keys,
        title: String(fields.get('title')).trim(), x_axis: fields.get('axis') as XAxis,
        ...(smooth !== '' ? { smooth: Number(smooth) } : {}),
        pinned: fields.has('pinned'), log_y: fields.has('log'),
      });
    }}>
      <label>Title<input className="wb-input" name="title" maxLength={500} defaultValue={panel?.title ?? ''} placeholder="Use metric names" /></label>
      <label>Search metric catalog<input className="wb-input" type="search" value={entry} onChange={event => setEntry(event.target.value)} /></label>
      <select className="wb-select" aria-label="Add metric" value="" disabled={keys.length >= 50} onChange={event => setKeys([...keys, event.target.value])}>
        <option value="" disabled>{choices.length ? `Select a metric (${Math.min(200, choices.length)} of ${choices.length})` : 'No matching metrics'}</option>
        {choices.slice(0, 200).map(metric => <option key={metric.key}>{metric.key}</option>)}
      </select>
      {!!keys.length && <div className="vm-chip-list">{keys.map(key => <button key={key} title={`Remove ${key}`} className="wb-btn wb-btn-sm" type="button" onClick={() => setKeys(keys.filter(item => item !== key))}>{key} ×</button>)}</div>}
      <label>X axis<select className="wb-select" name="axis" defaultValue={panel?.x_axis ?? 'defined'}>
        {AXES.map(axis => <option value={axis} key={axis}>{formatAxisLabel(axis)}</option>)}
      </select></label>
      <label>EMA weight<input className="wb-input" type="number" step="any" min={0} max="0.999999999" name="smooth" defaultValue={panel?.smooth} placeholder="Inherit workspace setting" /></label>
      <label className="vm-check"><input name="pinned" type="checkbox" defaultChecked={panel?.pinned} /> Pin panel</label>
      <label className="vm-check"><input name="log" type="checkbox" defaultChecked={panel?.log_y} /> Logarithmic Y axis</label>
      <div className="vm-actions">
        <button className="wb-btn wb-btn-primary" disabled={!keys.length}>Apply to layout</button>
        {onRemove && <button className="wb-btn" type="button" onClick={onRemove}>Remove panel</button>}
      </div>
    </form>
  </Dialog>;
}
