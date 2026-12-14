import type { ExplorerPrefsPayload, ExplorerPrefsRecord, LayoutPanel, LayoutRecord, Metric } from './api';

/** Returns true if a panel carries explicit user edits or overrides. */
export function hasExplicitPanelEdits(panel: LayoutPanel): boolean {
  return Boolean(
    panel.x_axis
      || panel.x_metric
      || panel.x_min !== undefined
      || panel.x_max !== undefined
      || panel.y_min !== undefined
      || panel.y_max !== undefined
      || panel.x_label
      || panel.y_label
      || panel.title
      || panel.section
      || panel.smooth !== undefined
      || panel.smooth_method !== undefined
      || panel.log_x !== undefined
      || panel.log_y !== undefined
      || panel.chart_style !== undefined
      || panel.ignore_outliers !== undefined
      || panel.max_runs !== undefined
      || panel.group_agg !== undefined
      || panel.group_shading !== undefined
      || panel.show_legend !== undefined
      || panel.legend_position !== undefined
      || panel.font_size !== undefined
      || panel.color_by_metric !== undefined
      || panel.hidden !== undefined
      || (panel.chart_type !== undefined && panel.chart_type !== 'auto'),
  );
}

/** A saved one-key non-custom unpinned panel overrides the chart in its normal metric section. */
export function splitNotebookPanels(panels: LayoutPanel[]) {
  const automatic = new Map<string, LayoutPanel>();
  const pinned: LayoutPanel[] = [];
  for (const panel of panels) {
    if (panel.custom || panel.pinned || panel.metric_keys.length !== 1) pinned.push(panel);
    else if (!automatic.has(panel.metric_keys[0])) automatic.set(panel.metric_keys[0], panel);
  }
  return { automatic, pinned };
}

export function notebookPanelsForSave(record: LayoutRecord, catalog: Metric[],
  overrides: ReadonlyMap<string, LayoutPanel>, pinned: LayoutPanel[], allocateId: () => string): LayoutPanel[] {
  const panels = [...pinned];
  const saved = splitNotebookPanels(record.payload.panels).automatic;
  const assigned = new Set<string>();
  const edited = [...overrides.values()].filter(hasExplicitPanelEdits);
  // Prioritize explicitly edited panels within the 500-panel cap, then preserve override ordering.
  for (const key of [
    ...edited.map(panel => panel.metric_keys[0]),
    ...overrides.keys(),
    ...saved.keys(),
    ...catalog.filter(metric => metric.numeric).map(metric => metric.key),
  ]) {
    if (assigned.has(key) || panels.length >= 500) continue;
    assigned.add(key);
    panels.push(overrides.get(key) ?? saved.get(key) ?? { id: allocateId(), metric_keys: [key] });
  }
  return panels;
}

export function notebookMetricSearch(text: string): RegExp | null {
  const query = text.trim();
  if (!query) return null;
  try { return new RegExp(query, 'i'); }
  catch { return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter(k => obj[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
}

export type LayoutConflictResolution =
  | { status: 'already_committed' }
  | { status: 'merged'; payload: LayoutRecord['payload'] }
  | { status: 'conflict'; conflictingFields: string[] };

export interface LayoutConflictState {
  baseRevision: number;
  basePayload: LayoutRecord['payload'] | null;
  remoteRevision: number;
  remotePayload: LayoutRecord['payload'];
  localPayload: LayoutRecord['payload'];
  conflictingFields: string[];
}

export function isSameLayoutPayload(
  a: LayoutRecord['payload'] | null | undefined,
  b: LayoutRecord['payload'] | null | undefined,
): boolean {
  if (!a || !b) return false;
  return stableStringify(a) === stableStringify(b);
}

const projectLayoutQueues = new Map<string, Promise<void>>();

/**
 * Serialize same-window layout mutations per `(projectId, layoutName)` so
 * RunsView autosave and WorkspaceView sidebar patches never race each other.
 */
export function serializeProjectLayoutWrite<T>(
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  const prev = projectLayoutQueues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  const cleanup = next.then(() => undefined, () => undefined);
  projectLayoutQueues.set(key, cleanup);
  cleanup.finally(() => {
    if (projectLayoutQueues.get(key) === cleanup) {
      projectLayoutQueues.delete(key);
    }
  });
  return next;
}

/**
 * Three-way layout conflict check (F13 <- D14):
 * - If normalized `local` already equals `remote`, confirms an idempotent prior commit.
 * - If `base` is known and local vs remote edited disjoint top-level fields, merges safely.
 * - If both edited the same field differently (or base is unknown), reports conflict so
 *   concurrent edits are never silently clobbered.
 */
export function reconcileLayoutConflict(
  base: LayoutRecord['payload'] | null,
  local: LayoutRecord['payload'],
  remote: LayoutRecord['payload'],
): LayoutConflictResolution {
  if (stableStringify(local) === stableStringify(remote)) {
    return { status: 'already_committed' };
  }
  if (!base) {
    return { status: 'conflict', conflictingFields: ['payload'] };
  }
  const baseObj = base as unknown as Record<string, unknown>;
  const localObj = local as unknown as Record<string, unknown>;
  const remoteObj = remote as unknown as Record<string, unknown>;
  const keys = new Set([
    ...Object.keys(baseObj),
    ...Object.keys(localObj),
    ...Object.keys(remoteObj),
  ]);
  const merged: Record<string, unknown> = {};
  const conflictingFields: string[] = [];
  for (const key of keys) {
    const bSig = stableStringify(baseObj[key]);
    const lSig = stableStringify(localObj[key]);
    const rSig = stableStringify(remoteObj[key]);
    if (lSig === rSig) {
      if (localObj[key] !== undefined) merged[key] = localObj[key];
    } else if (lSig === bSig) {
      if (remoteObj[key] !== undefined) merged[key] = remoteObj[key];
    } else if (rSig === bSig) {
      if (localObj[key] !== undefined) merged[key] = localObj[key];
    } else {
      conflictingFields.push(key);
    }
  }
  if (conflictingFields.length > 0) {
    return { status: 'conflict', conflictingFields: conflictingFields.sort() };
  }
  return { status: 'merged', payload: merged as unknown as LayoutRecord['payload'] };
}

/** A sidebar edit carries only the item and the value the user saw. */
export type SidebarEdit =
  | { kind: 'color'; id: string; from?: string; to?: string }
  | { kind: 'pin'; id: string; to: boolean }
  | { kind: 'group'; from: string; to: string };

export function applySidebarEdit(
  base: LayoutRecord['payload'], edit: SidebarEdit,
): LayoutRecord['payload'] | null {
  if (edit.kind === 'pin') {
    const pins = new Set(base.pinned_runs);
    if (edit.to) pins.add(edit.id);
    else pins.delete(edit.id);
    return { ...base, pinned_runs: [...pins] };
  }
  if (edit.kind === 'color') {
    const colors = { ...base.run_colors };
    const existing = colors[edit.id];
    if (existing !== edit.from && existing !== edit.to) return null;
    if (edit.to === undefined) delete colors[edit.id];
    else colors[edit.id] = edit.to;
    return { ...base, run_colors: colors };
  }
  if (base.group_by !== undefined && base.group_by !== edit.from && base.group_by !== edit.to) return null;
  return { ...base, group_by: edit.to };
}

export function isSameExplorerPrefs(
  a: ExplorerPrefsPayload | null | undefined,
  b: ExplorerPrefsPayload | null | undefined,
): boolean {
  if (!a || !b) return false;
  return stableStringify(a) === stableStringify(b);
}

/**
 * Resolve effective Run Explorer `group_by` from persisted preferences.
 * - Explicit string (`""` = Ungrouped, `'groups'`, `'config.lr'`, ...) always wins.
 * - Absent `group_by` (`undefined`) means unconfigured and defaults to `'groups'`
 *   whenever the project has groups, regardless of whether `generated` is true/false.
 */
export function resolveExplorerGroupBy(
  record: ExplorerPrefsRecord | null | undefined,
  groupsCount: number,
): string {
  if (!record) return '';
  if (record.payload?.group_by !== undefined) return record.payload.group_by;
  return groupsCount > 0 ? 'groups' : '';
}

/** Orthogonal explorer-domain edit: mutates only pinned_runs/run_colors/group_by without touching runs panels. */
export function applyExplorerPrefEdit(
  base: ExplorerPrefsPayload,
  edit: SidebarEdit,
  opts?: { generated?: boolean },
): ExplorerPrefsPayload | null {
  if (edit.kind === 'pin') {
    const pins = new Set(base.pinned_runs ?? []);
    if (edit.to) pins.add(edit.id);
    else pins.delete(edit.id);
    return { ...base, pinned_runs: [...pins] };
  }
  if (edit.kind === 'color') {
    const colors = { ...(base.run_colors ?? {}) };
    const existing = colors[edit.id];
    if (existing !== edit.from && existing !== edit.to) return null;
    if (edit.to === undefined) delete colors[edit.id];
    else colors[edit.id] = edit.to;
    return { ...base, run_colors: colors };
  }
  const baseGroupBy = opts?.generated && base.group_by === '' ? undefined : base.group_by;
  if (baseGroupBy !== undefined && baseGroupBy !== edit.from && baseGroupBy !== edit.to) return null;
  return { ...base, group_by: edit.to };
}
