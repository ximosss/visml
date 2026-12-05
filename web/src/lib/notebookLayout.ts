import type { LayoutPanel, LayoutRecord, Metric } from './api';

/** A saved one-key unpinned panel overrides the chart in its normal metric section. */
export function splitNotebookPanels(panels: LayoutPanel[]) {
  const automatic = new Map<string, LayoutPanel>();
  const pinned: LayoutPanel[] = [];
  for (const panel of panels) {
    if (panel.pinned || panel.metric_keys.length !== 1) pinned.push(panel);
    else if (!automatic.has(panel.metric_keys[0])) automatic.set(panel.metric_keys[0], panel);
  }
  return { automatic, pinned };
}

export function notebookPanelsForSave(record: LayoutRecord, catalog: Metric[],
  overrides: ReadonlyMap<string, LayoutPanel>, pinned: LayoutPanel[], allocateId: () => string): LayoutPanel[] {
  const panels = [...pinned];
  const saved = splitNotebookPanels(record.payload.panels).automatic;
  const assigned = new Set<string>();
  const edited = [...overrides.values()].filter(
    panel => panel.x_axis || panel.title || panel.section || panel.smooth !== undefined || panel.log_y !== undefined,
  );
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
