import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';

export function Dialog({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return <dialog ref={ref} className="vm-dialog" aria-labelledby={titleId} onCancel={e => { e.preventDefault(); onClose(); }}>
    <header><h2 id={titleId}>{title}</h2><button type="button" className="wb-btn" aria-label="Close dialog" onClick={onClose}>×</button></header>
    {children}
  </dialog>;
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="vm-empty"><h3>{title}</h3>{children}</div>;
}

export function RequestError({ error, retry, retryLabel = 'Retry' }: { error: string; retry?: () => void; retryLabel?: string }) {
  return <div className="wb-banner error" role="alert"><span>{error}</span>
    {retry && <button className="wb-btn wb-btn-sm" onClick={retry}>{retryLabel}</button>}
  </div>;
}

export function PageHeading({ title, description, children }: { title: string; description?: string; children?: ReactNode }) {
  return <header className="vm-heading"><div><h1>{title}</h1>{description && <p>{description}</p>}</div>{children}</header>;
}

export function ValueDetails({ title, value }: { title: string; value: unknown }) {
  return <details className="vm-value"><summary>{title}</summary><pre>{JSON.stringify(value, null, 2)}</pre></details>;
}

export function Pager({ current, count, size, label, onChange }: { current: number; count: number; size: number; label: string; onChange: (page: number) => void }) {
  return <div className="vm-pager">
    <button className="wb-btn wb-btn-sm" disabled={current === 0} onClick={() => onChange(current - 1)}>Previous</button>
    <span>{Math.min(current * size + 1, count)}–{Math.min((current + 1) * size, count)} of {count} {label}</span>
    <button className="wb-btn wb-btn-sm" disabled={(current + 1) * size >= count} onClick={() => onChange(current + 1)}>Next</button>
  </div>;
}
