import { PROJECT } from '../data/sample';
import type { Selection } from '../types';

const P = PROJECT.id;

export const metricAddr = (key: string) => `vis://${P}/metric/${key}`;
export const runAddr = (id: string) => `vis://${P}/run/${id}`;
export const runMetricAddr = (id: string, key: string, sel?: Selection | null) =>
  `vis://${P}/run/${id}/metric/${key}${sel ? `@${sel.from}..${sel.to}` : ''}`;
export const groupAddr = (id: string) => `vis://${P}/group/${id}`;
export const noteAddr = (path: string) => `vis://workspace/note/${path}`;
export const pageAddr = (id: string) => `vis://${P}/page/${id}`;

export type Parsed =
  | { kind: 'runMetric'; runId: string; key: string; sel: Selection | null }
  | { kind: 'groupMetric'; groupId: string; key: string }
  | { kind: 'metric'; key: string }
  | { kind: 'note'; path: string }
  | null;

export function parseAddress(raw: string): Parsed {
  let a: string;
  try {
    a = decodeURI(raw);
  } catch {
    a = raw;
  }
  let m = a.match(/^vis:\/\/[^/]+\/run\/([^/]+)\/metric\/(.+?)(?:@(\d+)\.\.(\d+))?$/);
  if (m) return { kind: 'runMetric', runId: m[1], key: m[2], sel: m[3] ? { from: +m[3], to: +m[4] } : null };
  m = a.match(/^vis:\/\/[^/]+\/group\/([^/]+)\/metric\/(.+)$/);
  if (m) return { kind: 'groupMetric', groupId: m[1], key: m[2] };
  m = a.match(/^vis:\/\/[^/]+\/metric\/(.+)$/);
  if (m) return { kind: 'metric', key: m[1] };
  m = a.match(/^vis:\/\/workspace\/note\/(.+)$/);
  if (m) return { kind: 'note', path: m[1] };
  return null;
}
