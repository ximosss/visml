export function RunStatusDot({ status }: { status: string }) {
  const s = status.toLowerCase();
  if (s === 'running' || s === 'active') {
    return (
      <span
        className="inline-block h-1.5 w-1.5 shrink-0 rounded-full"
        style={{ background: 'var(--status-ok)' }}
        title="Running"
      />
    );
  }
  if (s === 'failed' || s === 'crashed' || s === 'error') {
    return (
      <span
        className="inline-block h-1.5 w-1.5 shrink-0 rounded-full"
        style={{ background: 'var(--status-err)' }}
        title="Failed"
      />
    );
  }
  return null;
}
