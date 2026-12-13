import type { LayoutPanel } from '../../lib/api';
import type { ChartStyle, LegendPosition } from '../../lib/extendedTypes';
import type { NotebookBandSeries, NotebookSeries } from '../../lib/lineChart';
import type { XAxisFormatMode } from '../../lib/colors';
import type { ScalarBarItem } from '../../components/notebook/PanelCharts';
import type { PanelQuery } from './useWorkspaceMetrics';

export const DEFAULT_SECTION_PAGE_SIZE = 6;
export const DEFAULT_MAX_RUNS = 10;
export const DEFAULT_CUSTOM_SECTION = 'Custom';

export type ExpandedMetricTarget =
  | { kind: 'logged'; metricKey: string; section: string }
  | { kind: 'custom'; panelId: string; section: string };

export type ExpandedMetricInfo =
  | {
      kind: 'logged';
      metricKey: string;
      section: string;
      panel: LayoutPanel | undefined;
      keys: string[];
      spec: PanelQuery;
      title: string;
    }
  | {
      kind: 'custom';
      panelId: string;
      section: string;
      panel: LayoutPanel;
      keys: string[];
      spec: PanelQuery;
      title: string;
    };

export type PendingDelete =
  | { kind: 'logged'; id: string; title: string }
  | { kind: 'custom-line'; id: string; title: string }
  | { kind: 'viz'; id: string; title: string }
  | { kind: 'section'; name: string };

export interface RenameSectionState {
  from: string;
  draft: string;
}

export interface BuiltLineChartView {
  chartSeries: NotebookSeries[];
  bandSeries: NotebookBandSeries[];
  pending: boolean;
  isBar: boolean;
  barItems: ScalarBarItem[];
  hasNaN: boolean;
  xAxisFormat: XAxisFormatMode;
  logX: boolean;
  logY: boolean;
  xMin: number | null;
  xMax: number | null;
  yMin: number | null;
  yMax: number | null;
  xLabel: string;
  yLabel: string | undefined;
  chartStyle: ChartStyle;
  ignoreOutliers: boolean;
  showLegend: boolean;
  legendPosition: LegendPosition;
  fontSize: 'auto' | 'small' | 'medium' | 'large';
}

export function downloadCsvFile(filename: string, csvText: string) {
  const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename.endsWith('.csv') ? filename : `${filename}.csv`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function prettyTableTitle(key: string, sectionName: string): string {
  if (key.startsWith(`${sectionName}/`)) {
    return key.slice(sectionName.length + 1);
  }
  return key;
}

export function hasPanelDisplayOverride(p: LayoutPanel): boolean {
  return Boolean(
    p.x_axis
      || p.x_metric
      || p.x_min !== undefined
      || p.x_max !== undefined
      || p.y_min !== undefined
      || p.y_max !== undefined
      || p.x_label
      || p.y_label
      || p.log_x !== undefined
      || p.log_y !== undefined
      || p.smooth !== undefined
      || p.smooth_method !== undefined
      || (p.chart_type !== undefined && p.chart_type !== 'auto')
      || p.chart_style !== undefined
      || p.ignore_outliers !== undefined
      || p.max_runs !== undefined
      || p.group_agg !== undefined
      || p.group_shading !== undefined
      || p.show_legend !== undefined
      || p.legend_position !== undefined
      || p.font_size !== undefined
      || p.color_by_metric !== undefined,
  );
}
