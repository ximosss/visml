/**
 * Perceptually uniform, colorblind-safe categorical palettes tuned in OKLCH.
 * Tier 1 (first 10) maximizes inter-hue distance with >= 3.2:1 non-text contrast
 * against its respective surface background (light #ffffff / dark #1a1b1e).
 * Tier 2 (11..24) interleaves distinct hue/lightness steps for dense comparisons.
 */
export const SERIES_PALETTE_LIGHT = [
  // Tier 1: 10 primary high-contrast hues (Okabe-Ito / Tableau / Tol inspired)
  '#1d6fd6', // Cobalt Blue
  '#e06014', // Vermilion Orange
  '#168a5b', // Forest Emerald
  '#c92a49', // Crimson Rose
  '#7c4dff', // Royal Violet
  '#b37b00', // Ochre Gold (legible on white)
  '#0c8599', // Deep Teal
  '#c22585', // Berry Magenta
  '#5c7c19', // Olive Moss
  '#8c564b', // Terracotta Brown
  // Tier 2: 14 extended hues
  '#3b5bdb', // Deep Indigo
  '#d9480f', // Burnt Sienna
  '#2b8a3e', // Pine Green
  '#9c36b5', // Plum Purple
  '#0b7285', // Petrol Cyan
  '#a61e4d', // Burgundy
  '#d97706', // Marigold
  '#495057', // Charcoal Slate
  '#4c6ef5', // Periwinkle
  '#099268', // Sea Green
  '#e64980', // Coral Pink
  '#7048e8', // Amethyst
  '#6b705c', // Sage Umber
  '#1864ab', // Navy
] as const;

export const SERIES_PALETTE_DARK = [
  // Tier 1: exact 1-to-1 hue match lifted to OKLCH L ~ 0.68-0.78 for dark surfaces
  '#5ca4ff', // Cobalt Blue
  '#ff924c', // Vermilion Orange
  '#3cd094', // Forest Emerald
  '#ff6b81', // Crimson Rose
  '#b18cff', // Royal Violet
  '#f2c14e', // Ochre Gold
  '#3bc9db', // Deep Teal
  '#f071b8', // Berry Magenta
  '#a9d159', // Olive Moss
  '#d49a89', // Terracotta Brown
  // Tier 2: 14 extended hues
  '#748ffc', // Deep Indigo
  '#ff7a45', // Burnt Sienna
  '#69db7c', // Pine Green
  '#da77f2', // Plum Purple
  '#4dd0e1', // Petrol Cyan
  '#ff85a1', // Burgundy
  '#ffc078', // Marigold
  '#adb5bd', // Silver Slate
  '#91a7ff', // Periwinkle
  '#63e6be', // Sea Green
  '#faa2c1', // Coral Pink
  '#9775fa', // Amethyst
  '#b7b7a4', // Sage Umber
  '#4dabf7', // Sky Navy
] as const;

export const PRIMARY_PALETTE_COUNT = 10;

/** Default light-mode palette exported for backward compatibility. */
export const SERIES_PALETTE = SERIES_PALETTE_LIGHT;

export type SeriesTheme = 'light' | 'dark';

export function getSeriesPalette(theme: SeriesTheme = 'light'): readonly string[] {
  return theme === 'dark' ? SERIES_PALETTE_DARK : SERIES_PALETTE_LIGHT;
}

function fnv1a(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function runColor(runId: string, index?: number, theme: SeriesTheme = 'light'): string {
  const palette = getSeriesPalette(theme);
  if (!runId && index !== undefined) {
    return palette[((index % palette.length) + palette.length) % palette.length];
  }
  return palette[fnv1a(runId) % palette.length];
}

export interface RunColorMapOptions {
  theme?: SeriesTheme;
  /**
   * Currently visible/active run IDs (e.g. selected runs in sidebar order).
   * Assigned first so up to 24 simultaneously plotted runs are guaranteed distinct
   * (with the first 10 using Tier 1 maximum-contrast hues) without scrambling
   * non-colliding runs.
   */
  priorityRunIds?: readonly string[];
}

/**
 * Builds a run color map with:
 * - Explicit custom hex overrides always respected.
 * - Collision-free Tier 1 -> Tier 2 assignment for priority/visible runs (so large
 *   projects with 50+ runs never show duplicate colors in the same chart).
 * - Balanced least-used assignment when total runs exceed palette size (24).
 * - Deterministic ID-order stability for non-priority runs.
 */
export function buildRunColorMap(
  runs: ReadonlyArray<{ id: string }>,
  overrides?: Readonly<Record<string, string>>,
  options?: RunColorMapOptions,
): Map<string, string> {
  const palette = getSeriesPalette(options?.theme ?? 'light');
  const primaryCount = Math.min(PRIMARY_PALETTE_COUNT, palette.length);
  const map = new Map<string, string>();
  const slotByHex = new Map<string, number>();
  palette.forEach((hex, idx) => slotByHex.set(hex.toLowerCase(), idx));
  // Also recognize opposite-theme palette hexes so overrides count against their hue slot
  const otherPalette = getSeriesPalette(options?.theme === 'dark' ? 'light' : 'dark');
  otherPalette.forEach((hex, idx) => {
    const k = hex.toLowerCase();
    if (!slotByHex.has(k)) slotByHex.set(k, idx);
  });

  const useCounts = new Int32Array(palette.length);
  const usedHexes = new Set<string>();

  const claimSlot = (runId: string, slot: number) => {
    const hex = palette[slot];
    map.set(runId, hex);
    useCounts[slot] += 1;
    usedHexes.add(hex.toLowerCase());
  };

  // 1. Apply explicit user overrides first so auto-assigned colors avoid them.
  if (overrides) {
    for (const r of runs) {
      const custom = overrides[r.id];
      if (custom && /^#[0-9a-fA-F]{6}$/.test(custom)) {
        map.set(r.id, custom);
        const low = custom.toLowerCase();
        usedHexes.add(low);
        const slot = slotByHex.get(low);
        if (slot !== undefined) useCounts[slot] += 1;
      }
    }
  }

  const runSet = new Set(runs.map(r => r.id));

  // Helper: assign a group of run IDs using two passes:
  // Pass A lets non-colliding runs keep their natural hash slot (maximizing stability).
  // Pass B assigns colliding runs to the nearest least-used Tier 1 -> Tier 2 slot.
  const assignBatch = (ids: string[], allowTier1Preferred: boolean) => {
    if (ids.length === 0) return;
    const unassigned: string[] = [];
    if (allowTier1Preferred) {
      // Pass A: natural Tier 1 claim when unused
      for (const id of ids) {
        if (map.has(id)) continue;
        const pref = fnv1a(id) % primaryCount;
        if (useCounts[pref] === 0) {
          claimSlot(id, pref);
        } else {
          unassigned.push(id);
        }
      }
    } else {
      for (const id of ids) {
        if (!map.has(id)) unassigned.push(id);
      }
    }

    // Pass B: pick least-used slot (preferring Tier 1 if any Tier 1 slot is unused,
    // otherwise searching full palette from the run's hash start).
    for (const id of unassigned) {
      const h = fnv1a(id);
      // First look for any unused Tier 1 slot
      let chosen = -1;
      const t1Start = h % primaryCount;
      for (let off = 0; off < primaryCount; off++) {
        const idx = (t1Start + off) % primaryCount;
        if (useCounts[idx] === 0) {
          chosen = idx;
          break;
        }
      }
      // Next look for any unused Tier 2 slot
      if (chosen < 0) {
        const fullStart = h % palette.length;
        for (let off = 0; off < palette.length; off++) {
          const idx = (fullStart + off) % palette.length;
          if (useCounts[idx] === 0) {
            chosen = idx;
            break;
          }
        }
      }
      // If all 24 slots are used, balance evenly across all slots starting from hash
      if (chosen < 0) {
        let minCount = Infinity;
        for (let i = 0; i < palette.length; i++) {
          if (useCounts[i] < minCount) minCount = useCounts[i];
        }
        const fullStart = h % palette.length;
        for (let off = 0; off < palette.length; off++) {
          const idx = (fullStart + off) % palette.length;
          if (useCounts[idx] === minCount) {
            chosen = idx;
            break;
          }
        }
      }
      claimSlot(id, chosen >= 0 ? chosen : h % palette.length);
    }
  };

  // 2. Priority / currently visible runs get collision-free colors first.
  if (options?.priorityRunIds && options.priorityRunIds.length > 0) {
    const seen = new Set<string>();
    const priorityList: string[] = [];
    for (const id of options.priorityRunIds) {
      if (!seen.has(id) && runSet.has(id) && !map.has(id)) {
        seen.add(id);
        priorityList.push(id);
      }
    }
    // Assign the top visible window (up to full palette size) with natural-slot preservation
    assignBatch(priorityList.slice(0, palette.length), true);
    if (priorityList.length > palette.length) {
      assignBatch(priorityList.slice(palette.length), false);
    }
  }

  // 3. Assign remaining runs in deterministic ID order so adding a new run never shifts old run colors.
  const remaining = runs
    .filter(r => !map.has(r.id))
    .map(r => r.id)
    .sort((a, b) => a.localeCompare(b));
  for (const id of remaining) {
    const h = fnv1a(id);
    const t1Start = h % primaryCount;
    let chosen = -1;
    for (let off = 0; off < primaryCount; off++) {
      const idx = (t1Start + off) % primaryCount;
      if (useCounts[idx] === 0) {
        chosen = idx;
        break;
      }
    }
    if (chosen < 0) {
      const fullStart = h % palette.length;
      for (let off = 0; off < palette.length; off++) {
        const idx = (fullStart + off) % palette.length;
        if (useCounts[idx] === 0) {
          chosen = idx;
          break;
        }
      }
    }
    if (chosen < 0) {
      let minCount = Infinity;
      for (let i = 0; i < palette.length; i++) {
        if (useCounts[i] < minCount) minCount = useCounts[i];
      }
      const fullStart = h % palette.length;
      for (let off = 0; off < palette.length; off++) {
        const idx = (fullStart + off) % palette.length;
        if (useCounts[idx] === minCount) {
          chosen = idx;
          break;
        }
      }
    }
    claimSlot(id, chosen >= 0 ? chosen : h % palette.length);
  }

  return map;
}

/**
 * Collision-free, theme-aware color map for run groups (e.g. Group By legend & bands).
 */
export function buildGroupColorMap(
  labels: readonly string[],
  theme: SeriesTheme = 'light',
): Map<string, string> {
  const unique = [...new Set(labels.filter(Boolean))];
  const raw = buildRunColorMap(
    unique.map(label => ({ id: `group:${label}` })),
    undefined,
    { theme, priorityRunIds: unique.map(label => `group:${label}`) },
  );
  const out = new Map<string, string>();
  for (const label of unique) {
    const color = raw.get(`group:${label}`);
    if (color) out.set(label, color);
  }
  return out;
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
