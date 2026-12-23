import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Api, EpisodeDetail, Metric, Run, TableRowRecord } from '../../lib/api';
import type { SampleRowRef, ViewTarget } from '../../lib/liveRoute';
import { runColor, shortRunLabel } from '../../lib/colors';
import { useI18n } from '../../lib/i18n';
import { PageSurface } from '../../components/ui/dialog';
import { TraceInspector } from '../../components/notebook/TraceViewer';
import { SampleRowDetail } from '../../components/notebook/DataTablePanel';
import { StandaloneNoteTab } from '../../components/notebook/NoteDocumentPane';
import { SampleRowsCompareDialog, TraceRowsCompareDialog } from '../../components/notebook/RowCompareDialog';
import { RunCompareDialog } from '../runs/RunCompareDialog';

interface ViewTabPageProps {
  api: Api;
  projectId: string;
  target: ViewTarget;
  title: string;
  runs: Run[];
  catalog: Metric[];
  runColorMap: Map<string, string>;
  theme: 'light' | 'dark';
  onInspectRun: (runId: string) => void;
  noteRefreshKey?: string | number;
  onVisLink?: (href: string) => void;
  onNoteRenamed?: (oldPath: string, nextPath: string) => void;
  onNoteSaved?: () => void;
}

type Loaded<T> = { status: 'loading' } | { status: 'error'; reason?: 'ambiguous' } | { status: 'ready'; value: T };

class AmbiguousSampleRowError extends Error {
  readonly code = 'AMBIGUOUS_SAMPLE_ROW';
  constructor() {
    super('Ambiguous legacy sample row link');
  }
}

/** Loads tab content from the ids in the URL, so the tab also works after a reload. */
function useLoaded<T>(load: (signal: AbortSignal) => Promise<T>, deps: unknown[]): Loaded<T> {
  const [state, setState] = useState<Loaded<T>>({ status: 'loading' });
  useEffect(() => {
    const ctrl = new AbortController();
    setState({ status: 'loading' });
    load(ctrl.signal)
      .then(value => { if (!ctrl.signal.aborted) setState({ status: 'ready', value }); })
      .catch(err => {
        if (ctrl.signal.aborted) return;
        setState({
          status: 'error',
          reason: err instanceof AmbiguousSampleRowError ? 'ambiguous' : undefined,
        });
      });
    return () => ctrl.abort();
  }, deps);
  return state;
}

async function fetchSampleRow(api: Api, projectId: string, ref: SampleRowRef, signal: AbortSignal): Promise<TableRowRecord> {
  if (ref.rowId) {
    const exact = await api.queryTables(projectId, {
      row_ids: [ref.rowId],
      limit: 1,
    }, signal);
    const row = exact.items[0];
    if (!row) throw new Error('Row not found');
    return row;
  }
  const result = await api.queryTables(projectId, {
    run_ids: [ref.runId],
    keys: [ref.key],
    ...(ref.recordId !== undefined ? { record_id: ref.recordId } : {}),
    step: ref.step,
    filters: [{ field: 'row_index', scope: 'meta', op: 'eq', value: String(ref.rowIndex) }],
    limit: 2,
  }, signal);
  if (result.total > 1 || result.items.length > 1) {
    throw new AmbiguousSampleRowError();
  }
  const row = result.items[0];
  if (!row) throw new Error('Row not found');
  return row;
}

async function fetchCompareSampleRows(
  api: Api,
  projectId: string,
  refs: readonly SampleRowRef[],
  signal: AbortSignal,
): Promise<TableRowRecord[]> {
  if (refs.length > 0 && refs.every(ref => Boolean(ref.rowId))) {
    const uniqueIds = [...new Set(refs.map(ref => ref.rowId!))];
    const res = await api.queryTables(projectId, {
      row_ids: uniqueIds,
      limit: uniqueIds.length,
    }, signal);
    const byId = new Map(res.items.map(item => [item.id, item]));
    const ordered: TableRowRecord[] = [];
    for (const ref of refs) {
      const hit = byId.get(ref.rowId!);
      if (!hit) throw new Error('Row not found');
      ordered.push(hit);
    }
    return ordered;
  }
  return Promise.all(refs.map(ref => fetchSampleRow(api, projectId, ref, signal)));
}

export function ViewTabPage({
  api,
  projectId,
  target,
  title,
  runs,
  catalog,
  runColorMap,
  theme,
  onInspectRun,
  noteRefreshKey,
  onVisLink,
  onNoteRenamed,
  onNoteSaved,
}: ViewTabPageProps) {
  const { locale, t } = useI18n();
  const zh = locale === 'zh-CN';
  const runMetaMap = useMemo(() => {
    const map = new Map<string, { label: string; color: string }>();
    for (const r of runs) map.set(r.id, { label: shortRunLabel(r.name, r.id), color: runColorMap.get(r.id) ?? runColor(r.id) });
    return map;
  }, [runs, runColorMap]);

  const page = (node: ReactNode) => <PageSurface>{node}</PageSurface>;
  const placeholder = (status: 'loading' | 'error', reason?: 'ambiguous') =>
    page(
      <div className="flex flex-1 items-center justify-center p-10 text-center text-xs text-[var(--ink-muted)]" role="status">
        {status === 'loading'
          ? t('common.loading')
          : reason === 'ambiguous'
            ? (zh
              ? '该旧链接在同一步数下匹配到多条样本记录，无法唯一确定目标行，请从样本列表中重新打开以生成精确定位链接。'
              : 'This legacy link matches multiple sample rows at the same step. Reopen from the Samples table for an exact link.')
            : t('tab.notFound')}
      </div>,
    );

  switch (target.kind) {
    case 'trace':
      return <TraceTab api={api} projectId={projectId} episodeId={target.episodeId} runMetaMap={runMetaMap} onInspectRun={onInspectRun} placeholder={placeholder} />;
    case 'sample':
      return <SampleTab api={api} projectId={projectId} rowRef={target.row} runMetaMap={runMetaMap} placeholder={placeholder} />;
    case 'note':
      return (
        <StandaloneNoteTab
          api={api}
          projectId={projectId}
          notePath={target.path}
          refreshKey={noteRefreshKey}
          onVisLink={onVisLink}
          onRenamed={onNoteRenamed}
          onSaved={onNoteSaved}
        />
      );
    case 'compare-runs':
      return (
        <RunCompareDialog
          asPage
          api={api}
          projectId={projectId}
          open
          onOpenChange={() => {}}
          runs={runs}
          catalog={catalog}
          initialLeftId={target.left}
          initialRightId={target.right}
          theme={theme}
        />
      );
    case 'compare-samples':
      return <CompareSamplesTab api={api} projectId={projectId} rowRefs={target.rows} title={title} runMetaMap={runMetaMap} placeholder={placeholder} />;
    case 'compare-traces':
      return <CompareTracesTab api={api} projectId={projectId} episodeIds={target.episodeIds} runMetaMap={runMetaMap} placeholder={placeholder} />;
    default:
      return null;
  }
}

type RunMetaMap = Map<string, { label: string; color: string }>;
type Placeholder = (status: 'loading' | 'error', reason?: 'ambiguous') => ReactNode;

function TraceTab({ api, projectId, episodeId, runMetaMap, onInspectRun, placeholder }: {
  api: Api;
  projectId: string;
  episodeId: string;
  runMetaMap: RunMetaMap;
  onInspectRun: (runId: string) => void;
  placeholder: Placeholder;
}) {
  const detail = useLoaded(signal => api.getEpisode(projectId, episodeId, signal), [api, projectId, episodeId]);
  if (detail.status !== 'ready') return placeholder(detail.status);
  const meta = runMetaMap.get(detail.value.run_id);
  return (
    <PageSurface>
      <TraceInspector
        api={api}
        projectId={projectId}
        detail={detail.value}
        runLabel={meta?.label ?? detail.value.run_id}
        runDotColor={meta?.color ?? runColor(detail.value.run_id)}
        defaultSystemExpanded={false}
        onInspectRun={onInspectRun}
      />
    </PageSurface>
  );
}

function SampleTab({ api, projectId, rowRef, runMetaMap, placeholder }: {
  api: Api;
  projectId: string;
  rowRef: SampleRowRef;
  runMetaMap: RunMetaMap;
  placeholder: Placeholder;
}) {
  const row = useLoaded(
    signal => fetchSampleRow(api, projectId, rowRef, signal),
    [api, projectId, rowRef.rowId, rowRef.recordId, rowRef.runId, rowRef.key, rowRef.step, rowRef.rowIndex],
  );
  if (row.status !== 'ready') return placeholder(row.status, row.status === 'error' ? row.reason : undefined);
  return (
    <PageSurface>
      <SampleRowDetail
        api={api}
        projectId={projectId}
        row={row.value}
        runLabel={runMetaMap.get(row.value.run_id)?.label ?? row.value.run_id}
      />
    </PageSurface>
  );
}

function CompareSamplesTab({ api, projectId, rowRefs, title, runMetaMap, placeholder }: {
  api: Api;
  projectId: string;
  rowRefs: SampleRowRef[];
  title: string;
  runMetaMap: RunMetaMap;
  placeholder: Placeholder;
}) {
  const refsKey = JSON.stringify(rowRefs);
  const rows = useLoaded(
    signal => fetchCompareSampleRows(api, projectId, rowRefs, signal),
    [api, projectId, refsKey],
  );
  if (rows.status !== 'ready') return placeholder(rows.status, rows.status === 'error' ? rows.reason : undefined);
  return (
    <SampleRowsCompareDialog
      asPage
      api={api}
      projectId={projectId}
      open
      onOpenChange={() => {}}
      title={title || rows.value[0]?.key || ''}
      rows={rows.value}
      runMetaMap={runMetaMap}
    />
  );
}

function CompareTracesTab({ api, projectId, episodeIds, runMetaMap, placeholder }: {
  api: Api;
  projectId: string;
  episodeIds: string[];
  runMetaMap: RunMetaMap;
  placeholder: Placeholder;
}) {
  const idsKey = episodeIds.join('\u0000');
  const details = useLoaded(
    signal => Promise.all(episodeIds.map(id => api.getEpisode(projectId, id, signal))),
    [api, projectId, idsKey],
  );
  const detailCache = useMemo<Record<string, EpisodeDetail>>(
    () => (details.status === 'ready' ? Object.fromEntries(details.value.map(d => [d.id, d])) : {}),
    [details],
  );
  if (details.status !== 'ready') return placeholder(details.status);
  return (
    <TraceRowsCompareDialog
      asPage
      api={api}
      projectId={projectId}
      open
      onOpenChange={() => {}}
      episodes={details.value}
      detailCache={detailCache}
      onLoadedDetail={() => {}}
      runMetaMap={runMetaMap}
    />
  );
}
