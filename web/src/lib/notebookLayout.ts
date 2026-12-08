import type { LayoutPanel, LayoutRecord, Metric } from './api';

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
