import { useMemo, type ReactNode } from 'react';
import { marked } from 'marked';
import { RUN_BY_ID, runStatus } from '../data/sample';
import { STATUS_WORD } from '../lib/reports';
import { openAddress } from '../store';

marked.use({ gfm: true, renderer: { html: () => '' } });

export function Md({ text, className }: { text: string; className?: string }) {
  const html = useMemo(() => marked.parse(text, { async: false }) as string, [text]);
  return (
    <div
      className={'md ' + (className ?? '')}
      onClick={e => {
        const a = (e.target as HTMLElement).closest('a');
        if (!a) return;
        e.preventDefault();
        const href = a.getAttribute('href') ?? '';
        if (href.startsWith('vis://')) openAddress(href);
        else if (/^https?:/.test(href)) window.open(href, '_blank', 'noopener');
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

export function Modal({ title, onClose, children, footer }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode }) {
  return (
    <div className="overlay" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <div className="modal-head">
          <b>{title}</b>
          <button className="x" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

export function ago(ts: number): string {
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}

export function RunTag({ id, liveStep }: { id: string; liveStep: number }) {
  const r = RUN_BY_ID[id];
  const status = runStatus(r, liveStep);
  return (
    <span className="runtag" title={r.name}>
      <i style={{ background: r.color }} />
      {r.id}
      <em className={'st ' + status}>{STATUS_WORD[status]}</em>
    </span>
  );
}

export function StatusBadge({ status }: { status: string }) {
  return <em className={'st ' + status}>{STATUS_WORD[status] ?? status}</em>;
}
