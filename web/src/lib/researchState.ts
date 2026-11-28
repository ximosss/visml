import type { ThreadEvent } from './researchTypes';

/** Only advance the catch-up cursor over a contiguous prefix, never over a WS gap. */
export function reconcileEvents(current: ThreadEvent[], incoming: ThreadEvent[], thread: string): ThreadEvent[] {
  const bySeq = new Map<number, ThreadEvent>();
  for (const event of [...current, ...incoming]) {
    if (event.thread_id === thread && Number.isSafeInteger(event.seq) && event.seq > 0) bySeq.set(event.seq, event);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}
export function contiguousSeq(events: ThreadEvent[]): number {
  let seq = 0;
  for (const event of events) {
    if (event.seq === seq + 1) seq++;
    else if (event.seq > seq + 1) break;
  }
  return seq;
}
export function turnStates(events: ThreadEvent[]): Map<string, string> {
  const states = new Map<string, string>();
  for (const event of events) {
    if (!event.turn_id) continue;
    // Turn IDs are immutable: late permission/tool notifications cannot reopen a
    // completed, interrupted or cancelled turn after reconnect/catch-up.
    const prior = states.get(event.turn_id);
    if (prior && !isActive(prior)) continue;
    if (!states.has(event.turn_id)) states.set(event.turn_id, 'running');
    if (event.type === 'user.message') states.set(event.turn_id, 'queued');
    if (event.type === 'permission.requested') states.set(event.turn_id, 'waiting_permission');
    if (event.type === 'permission.resolved') states.set(event.turn_id, 'running');
    if (event.type === 'session.started') states.set(event.turn_id, 'running');
    if (/^turn\.(completed|cancelled|failed|interrupted)$/.test(event.type)) states.set(event.turn_id, event.type.slice(5));
  }
  return states;
}
export function isActive(status: string): boolean {
  return ['queued', 'starting', 'running', 'waiting_permission', 'cancelling'].includes(status);
}
export function boundsValid(from: string, to: string): boolean {
  if (!from.trim() && !to.trim()) return true;
  return !!from.trim() && !!to.trim() && Number.isFinite(Number(from)) && Number.isFinite(Number(to)) && Number(from) <= Number(to);
}
export function boundsApplied(from: string, to: string, value?: [number, number] | null): boolean {
  if (!boundsValid(from, to)) return false;
  return value ? !!from.trim() && !!to.trim() && Number(from) === value[0] && Number(to) === value[1] : !from.trim() && !to.trim();
}
export function uncertainSend(attemptedStart: boolean, httpStatus?: number): boolean {
  return attemptedStart && (httpStatus === undefined || httpStatus >= 500);
}
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
