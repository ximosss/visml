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

export function runColor(runId: string, index?: number): string {
  if (!runId && index !== undefined) {
    return SERIES_PALETTE[((index % SERIES_PALETTE.length) + SERIES_PALETTE.length) % SERIES_PALETTE.length];
  }
  let hash = 2166136261;
  for (let i = 0; i < runId.length; i++) {
    hash ^= runId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return SERIES_PALETTE[(hash >>> 0) % SERIES_PALETTE.length];
}

/**
 * Builds a stable run color map that preserves hash-based color identity across
 * run additions/reordering while honoring user-picked custom hex overrides.
 */
export function buildRunColorMap(
  runs: ReadonlyArray<{ id: string }>,
  overrides?: Readonly<Record<string, string>>,
): Map<string, string> {
  const map = new Map<string, string>();
  const used = new Set<string>();
  // Apply explicit overrides first so auto-assigned colors try to avoid them
  if (overrides) {
    for (const r of runs) {
      const custom = overrides[r.id];
      if (custom && /^#[0-9a-fA-F]{6}$/.test(custom)) {
        map.set(r.id, custom);
        used.add(custom.toLowerCase());
      }
    }
  }
  // Assign remaining runs in deterministic ID order so adding a new run never shifts old run colors.
  // Prefer the first 8 high-contrast primary hues before tapping secondary shades.
  const primaryCount = Math.min(8, SERIES_PALETTE.length);
  const sorted = [...runs].filter(r => !map.has(r.id)).sort((a, b) => a.id.localeCompare(b.id));
  for (const r of sorted) {
    let hash = 2166136261;
    for (let i = 0; i < r.id.length; i++) {
      hash ^= r.id.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const primaryStart = (hash >>> 0) % primaryCount;
    let chosen: string | null = null;
    for (let offset = 0; offset < primaryCount; offset++) {
      const candidate = SERIES_PALETTE[(primaryStart + offset) % primaryCount];
      if (!used.has(candidate.toLowerCase())) {
        chosen = candidate;
        break;
      }
    }
    if (!chosen) {
      const fullStart = (hash >>> 0) % SERIES_PALETTE.length;
      chosen = SERIES_PALETTE[fullStart];
      if (used.size < SERIES_PALETTE.length && used.has(chosen.toLowerCase())) {
        for (let offset = 1; offset < SERIES_PALETTE.length; offset++) {
          const candidate = SERIES_PALETTE[(fullStart + offset) % SERIES_PALETTE.length];
          if (!used.has(candidate.toLowerCase())) {
            chosen = candidate;
            break;
          }
        }
      }
    }
    map.set(r.id, chosen);
    used.add(chosen.toLowerCase());
  }
  return map;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—';
  const sign = seconds < 0 ? '-' : '';
  const abs = Math.abs(seconds);
  if (abs === 0) return '0s';
  if (abs < 1) return `${sign}${Math.round(abs * 1000)}ms`;
  if (abs < 60) return `${sign}${Number(abs.toFixed(abs < 10 ? 1 : 0))}s`;
  if (abs < 3600) {
    const mins = Math.floor(abs / 60);
    const secs = Math.round(abs % 60);
    return secs > 0 && mins < 10 ? `${sign}${mins}m${secs}s` : `${sign}${Number((abs / 60).toFixed(1))}m`;
  }
  if (abs < 86400) return `${sign}${Number((abs / 3600).toFixed(1))}h`;
  return `${sign}${Number((abs / 86400).toFixed(1))}d`;
}

export function formatWallTime(epochSeconds: number | null | undefined, spanSeconds?: number): string {
  if (epochSeconds === null || epochSeconds === undefined || !Number.isFinite(epochSeconds)) return '—';
  const ms = Math.abs(epochSeconds) > 1e12 ? epochSeconds : epochSeconds * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (spanSeconds !== undefined && spanSeconds >= 86400) {
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`;
  }
  if (spanSeconds !== undefined && spanSeconds < 600) {
    return `${hhmm}:${pad(d.getSeconds())}`;
  }
  return hhmm;
}

export type XAxisFormatMode = 'number' | 'relative_time' | 'wall_time';

export function formatAxisValue(
  value: number | null | undefined,
  mode: XAxisFormatMode = 'number',
  digits = 2,
  spanSeconds?: number,
): string {
  if (mode === 'relative_time') return formatDuration(value);
  if (mode === 'wall_time') return formatWallTime(value, spanSeconds);
  return formatCompactNumber(value, digits);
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
