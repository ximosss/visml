export const SERIES_PALETTE = [
  '#2563eb',
  '#d97706',
  '#7c3aed',
  '#0d9488',
  '#dc2626',
  '#4f46e5',
  '#059669',
  '#db2777',
  '#0284c7',
  '#ea580c',
  '#9333ea',
  '#16a34a',
  '#e11d48',
  '#0891b2',
  '#ca8a04',
  '#64748b',
] as const;

export function runColor(runId: string, index = 0): string {
  let hash = 2166136261;
  for (let i = 0; i < runId.length; i++) {
    hash ^= runId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const slot = index >= 0 && index < SERIES_PALETTE.length ? index : (hash >>> 0) % SERIES_PALETTE.length;
  return SERIES_PALETTE[slot];
}

export function formatCompactNumber(value: number | null | undefined, digits = 3): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs === 0) return '0';
  if (abs >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
  if (abs >= 10000) return `${(value / 1000).toFixed(1)}k`;
  if (abs < 0.001) return value.toExponential(2);
  if (Number.isInteger(value)) return String(value);
  return Number(value.toFixed(digits)).toString();
}

export function shortRunLabel(name: string, id: string): string {
  const raw = (name || id).trim();
  if (raw.length <= 28) return raw;
  return `${raw.slice(0, 26)}…`;
}

export function formatRelativeTime(tsSeconds: number | null | undefined, locale: 'en' | 'zh-CN' = 'en'): string {
  if (!tsSeconds) return '';
  const diff = Math.max(0, Math.floor(Date.now() / 1000 - tsSeconds));
  if (locale === 'zh-CN') {
    if (diff < 60) return '刚刚';
    if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
    if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
    return `${Math.floor(diff / 86400)} 天前`;
  }
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}
