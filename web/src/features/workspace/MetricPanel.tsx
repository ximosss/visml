import { useEffect, useMemo, useRef, useState } from 'react';
import { Chart } from '../../components/Chart';
import { IconExpand, IconPin, IconSettings } from '../../components/Icons';
import { Empty, RequestError, ValueDetails } from '../../app/ui';
import type { Api, LayoutPanelSpec, MetricQuery, MetricQueryResult, Run, XAxis } from '../../lib/api';
import { errorText } from '../../lib/researchState';
import { formatAxisLabel, formatMetricValue } from '../../lib/workspace';

export const AXES: XAxis[] = ['defined', 'step', 'record', 'timestamp'];

interface Props {
  api: Api;
  projectId: string;
  panel: LayoutPanelSpec;
  selection: string[];
  runs: Run[];
  colors: Map<string, string>;
  smooth: number;
  revision: number;
  theme: 'dark' | 'light';
  expanded?: boolean;
  onExpand?: () => void;
  onEdit?: () => void;
  onResearch?: (metric: string, axis: XAxis, smooth: number, range: [number, number] | null) => void;
}

export function MetricPanel({ api, projectId, panel, selection, runs, colors, smooth, revision, theme, expanded, onExpand, onEdit, onResearch }: Props) {
  const [range, setRange] = useState<[number, number] | null>(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [rangeError, setRangeError] = useState('');
  const [response, setResponse] = useState<{ key: string; value: MetricQueryResult }>();
  const [failure, setFailure] = useState<{ key: string; error: string }>();
  const [retry, setRetry] = useState(0);
  const queryNow = useRef<(() => void) | undefined>(undefined);
  const [metric, setMetric] = useState(panel.metric_keys[0]);
  const axis = panel.x_axis ?? 'defined';
  const weight = panel.smooth ?? smooth;
  const request = JSON.stringify({
    run_ids: selection, metric_keys: panel.metric_keys, x_axis: axis, max_points: 500,
    smooth: weight, range,
  });
  const result = response?.key === request ? response.value : undefined;

  useEffect(() => {
    const body = JSON.parse(request) as MetricQuery;
    if (!body.run_ids.length) return;
    const controller = new AbortController();
    let loading = false;
    let queued = false;
    const load = () => {
      if (loading) { queued = true; return; }
      if (controller.signal.aborted) return;
      loading = true;
      api.query(projectId, body, controller.signal).then(value => {
        if (!controller.signal.aborted) {
          setResponse({ key: request, value });
          setFailure(undefined);
        }
      }).catch(reason => {
        if (!controller.signal.aborted) setFailure({ key: request, error: errorText(reason) });
      }).finally(() => {
        loading = false;
        if (queued) { queued = false; load(); }
      });
    };
    queryNow.current = load;
    return () => { controller.abort(); queryNow.current = undefined; };
  }, [api, projectId, request]);

  useEffect(() => { queryNow.current?.(); }, [api, projectId, request, revision, retry]);

  const series = useMemo(() => result?.series.map(row => {
    const run = runs.find(item => item.id === row.run_id);
    return {
      id: JSON.stringify([row.run_id, row.metric_key]),
      name: `${run?.name || row.run_id} · ${row.run_id}${panel.metric_keys.length > 1 ? ` / ${row.metric_key}` : ''}`,
      color: colors.get(row.run_id) ?? '#735ee8',
      data: row.points.flatMap(point => typeof point.y === 'number' && Number.isFinite(point.x) && Number.isFinite(point.y)
        && (!panel.log_y || point.y > 0) ? [[point.x, point.y] as [number, number]] : []),
    };
  }) ?? [], [result, runs, colors, panel.log_y, panel.metric_keys.length]);

  function setBounds(low: number, high: number) {
    setFrom(String(low)); setTo(String(high)); setRange([low, high]); setRangeError('');
  }
  function clearBounds() { setFrom(''); setTo(''); setRange(null); setRangeError(''); }
  const boundsApplied = range ? Number(from) === range[0] && Number(to) === range[1] && !!from.trim() && !!to.trim() : !from.trim() && !to.trim();

  return <section className={`vm-card vm-panel${expanded ? ' expanded' : ''}`}>
    {!expanded && <header className="vm-card-title">
      <h3 title={panel.title || panel.metric_keys.join(', ')}>{panel.pinned && <IconPin pinned />} {panel.title || panel.metric_keys.join(', ')}</h3>
      <div className="vm-actions">
        {onEdit && <button className="wb-btn wb-btn-icon" onClick={onEdit} title="Panel settings" aria-label={`Settings for ${panel.title || panel.metric_keys[0]}`}><IconSettings /></button>}
        {onExpand && <button className="wb-btn wb-btn-icon" onClick={onExpand} title="Inspect metric" aria-label={`Inspect ${panel.title || panel.metric_keys[0]}`}><IconExpand /></button>}
      </div>
    </header>}
    {expanded && <form className="vm-range" onSubmit={event => {
      event.preventDefault();
      if (!from.trim() && !to.trim()) { clearBounds(); return; }
      const low = Number(from), high = Number(to);
      if (!from.trim() || !to.trim() || !Number.isFinite(low) || !Number.isFinite(high) || low > high) {
        setRangeError('Enter two finite values in ascending order.'); return;
      }
      setBounds(low, high);
    }}>
      <label>From<input className="wb-input" aria-label="Range from" type="number" step="any" value={from} onChange={event => setFrom(event.target.value)} /></label>
      <label>To<input className="wb-input" aria-label="Range to" type="number" step="any" value={to} onChange={event => setTo(event.target.value)} /></label>
      <button className="wb-btn" type="submit">Apply range</button>
      <button className="wb-btn" type="button" onClick={clearBounds}>Clear range</button>
    </form>}
    {rangeError && <RequestError error={rangeError} />}
    {failure?.key === request && <RequestError error={failure.error} retry={() => setRetry(n => n + 1)} />}
    {!selection.length ? <Empty title="Select runs to plot" />
      : series.some(row => row.data.length) ? <Chart series={series} smooth={0} height={expanded ? 340 : 204}
        theme={theme} xLabel={formatAxisLabel(axis)} logY={panel.log_y} onSelect={expanded ? setBounds : undefined} />
      : <Empty title={result ? panel.log_y ? 'No positive values in this range' : 'No finite observations' : failure ? 'Metric query unavailable' : 'Loading metric…'} />}
    {expanded && result && <>
      <div className="wb-table-scroll"><table className="wb-table">
        <thead><tr><th>Run</th><th>Metric</th><th>Resolved axis</th><th>Finite / original</th><th>Minimum</th><th>Mean</th><th>Maximum</th></tr></thead>
        <tbody>{result.series.map(row => <tr key={JSON.stringify([row.run_id, row.metric_key])}>
          <td>{runs.find(run => run.id === row.run_id)?.name || row.run_id}</td><td><code>{row.metric_key}</code></td>
          <td>{axis === 'defined' ? result.axis_definitions?.[row.run_id]?.[row.metric_key] ?? '_step (fallback)' : formatAxisLabel(axis)}</td>
          <td>{row.statistics.count} / {row.original_count}</td>
          <td>{formatMetricValue(row.statistics.min)}</td><td>{formatMetricValue(row.statistics.mean)}</td><td>{formatMetricValue(row.statistics.max)}</td>
        </tr>)}</tbody>
      </table></div>
      <ValueDetails title="Exact query statistics and resolved axes" value={{
        x_axis: result.x_axis, axis_definitions: result.axis_definitions,
        series: result.series.map(({ run_id, metric_key, statistics, original_count }) => ({ run_id, metric_key, statistics, original_count })),
      }} />
      {!boundsApplied && <p className="vm-hint">Apply the range before opening a research page.</p>}
      <div className="vm-actions vm-panel-footer">
        {panel.metric_keys.length > 1 && <select className="wb-select" aria-label="Research metric" value={metric} onChange={event => setMetric(event.target.value)}>
          {panel.metric_keys.map(key => <option key={key}>{key}</option>)}
        </select>}
        <button className="wb-btn wb-btn-primary" disabled={!boundsApplied || !!failure} onClick={() => onResearch?.(metric, axis, weight, range)}>Open research page</button>
      </div>
    </>}
  </section>;
}
