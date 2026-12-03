import { useEffect, useState } from 'react';
import type { Api } from '../../lib/api';
import type { MetricCardMatch } from '../../lib/ideaTypes';
import type { PageRecord } from '../../lib/researchTypes';
import { errorText } from '../../lib/researchState';
import { RequestError, ValueDetails } from '../../app/ui';

export function MetricDefinition({ api, projectId, page }: { api: Api; projectId: string; page: PageRecord }) {
  const [visible, setVisible] = useState(false);
  const [rows, setRows] = useState<MetricCardMatch[]>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const runs = JSON.stringify(page.runs);
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    setError('');
    api.metricCards(projectId, page.metric_key, JSON.parse(runs) as string[], controller.signal).then(matches => {
      if (!controller.signal.aborted) setRows(Object.values(matches));
    }).catch(reason => {
      if (!controller.signal.aborted) setError(errorText(reason));
    });
    return () => controller.abort();
  }, [api, projectId, page.metric_key, runs, retry, visible]);

  return <details className="research-panel" onToggle={event => setVisible(event.currentTarget.open)}>
    <summary>Metric definitions and provenance</summary>
    {error ? <RequestError error={error} retry={() => setRetry(value => value + 1)} /> : !rows ? <p role="status">Checking verified metric definitions…</p> :
      rows.map(row => <article className="vm-comment" key={row.run_id}>
        <strong>{row.run_id}</strong>
        {row.card ? <ValueDetails title={`Verified definition · ${row.card.id}`} value={row.card.payload} /> : <p>{row.reason ?? row.status}</p>}
        {!!row.candidates.length && <ValueDetails title="Applicability receipts" value={row.candidates} />}
      </article>)}
  </details>;
}
