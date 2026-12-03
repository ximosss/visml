import { useEffect, useRef, useState } from 'react';
import type { Api } from '../../lib/api';
import type { ChartComment } from '../../lib/ideaTypes';
import type { PageRecord } from '../../lib/researchTypes';
import { errorText } from '../../lib/researchState';
import { RequestError } from '../../app/ui';

const LIMIT = 100;

export function ChartComments({ api, projectId, page }: { api: Api; projectId: string; page: PageRecord }) {
  const [offset, setOffset] = useState(0);
  const [reload, setReload] = useState(0);
  const [comments, setComments] = useState<ChartComment[]>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const change = useRef<AbortController | null>(null);
  useEffect(() => () => change.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    setComments(undefined);
    api.chartComments(projectId, page.id, offset, controller.signal).then(rows => {
      if (!controller.signal.aborted) setComments(rows);
    }).catch(reason => {
      if (!controller.signal.aborted) setError(errorText(reason));
    });
    return () => controller.abort();
  }, [api, projectId, page.id, offset, reload]);

  return <section className="research-panel vm-comments">
    <h3>Chart comments</h3>
    {error && <RequestError error={error} retry={() => { setError(''); setReload(n => n + 1); }} />}
    {comments?.length === 0 && <p>{offset ? 'No more comments.' : 'No comments yet.'}</p>}
    {comments?.map(comment => <article key={comment.id} className="vm-comment">
      <div><strong>{comment.author}</strong> · {new Date(comment.created_at * 1000).toLocaleString()}</div>
      <p>{comment.body}</p><code>{comment.target}</code>
    </article>)}
    {(offset > 0 || comments?.length === LIMIT) && <div className="vm-actions">
      <button disabled={offset === 0} onClick={() => setOffset(value => Math.max(0, value - LIMIT))}>Previous comments</button>
      <button disabled={comments?.length !== LIMIT} onClick={() => setOffset(value => value + LIMIT)}>Next comments</button>
    </div>}
    {page.status === 'open' && <details>
      <summary>Add comment</summary>
      <form className="vm-form" onSubmit={async event => {
        event.preventDefault();
        const form = event.currentTarget;
        const fields = new FormData(form);
        const from = String(fields.get('from'));
        const to = String(fields.get('to'));
        if (to && Number(to) < Number(from)) { setError('Last storage step must be at or after the first.'); return; }
        const run = encodeURIComponent(String(fields.get('run')));
        const metric = page.metric_key.split('/').map(encodeURIComponent).join('/');
        const target = `vis://${projectId}/run/${run}/metric/${metric}@${from}${to ? `..${to}` : ''}`;
        const controller = new AbortController();
        change.current = controller;
        setBusy(true); setError('');
        try {
          await api.addChartComment(projectId, page.id, target, String(fields.get('body')).trim(), controller.signal);
          if (!controller.signal.aborted) { form.reset(); setReload(n => n + 1); }
        } catch (reason) {
          if (!controller.signal.aborted) setError(errorText(reason));
        } finally { if (!controller.signal.aborted) setBusy(false); }
      }}>
        <label>Run<select name="run" required>{page.runs.map(id => <option key={id}>{id}</option>)}</select></label>
        <label>Storage step<input name="from" inputMode="numeric" pattern="[0-9]+" required /></label>
        <label>Last storage step (optional)<input name="to" inputMode="numeric" pattern="[0-9]+" /></label>
        <label>Comment<textarea name="body" rows={3} maxLength={20000} required /></label>
        <button disabled={busy}>Post comment</button>
      </form>
    </details>}
  </section>;
}
