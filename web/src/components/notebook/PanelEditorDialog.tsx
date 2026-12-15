import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import type { Api, LayoutPanel, Metric, MetricPoint, MetricQueryResult, Run, XAxis } from '../../lib/api';
import type {
  ChartFontSize,
  ChartStyle,
  GroupAggMode,
  GroupShadingMode,
  LegendPosition,
  PanelGroupAggMode,
  PointAggregationMethod,
  SmoothMethod,
} from '../../lib/extendedTypes';
import { cn } from '../../lib/cn';
import { getSeriesPalette, runColor, type XAxisFormatMode } from '../../lib/colors';
import { metricScopeKey, type MetricScope } from '../../lib/metricScheduler';
import { useI18n } from '../../lib/i18n';
import {
  alignMetricXYSeries,
  applyPointSampling,
  applySeriesSmoothing,
  computeAggregatedBandPoints,
  extractRunColumns,
  findDuplicateFieldKeys,
  shouldAutoBarChart,
  toRelativeTimePoints,
  type CustomVizPanel,
  type RunColumnDescriptor,
} from '../../lib/panelBank';
import { groupExplorerRuns } from '../../lib/runExplorer';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../ui/dialog';
import { Input } from '../ui/input';
import { Select } from '../ui/select';
import { Slider } from '../ui/slider';
import { NotebookChart, type LineDashKind, type NotebookBandSeries, type NotebookSeries } from './NotebookChart';
import {
  BarPanelChart,
  BoxPlotPanelChart,
  HeatmapPanelChart,
  HistogramPanelChart,
  ImportancePanelChart,
  ParallelCoordsChart,
  PiePanelChart,
  RadarPanelChart,
  ScalarBarChart,
  ScatterPanelChart,
  type ScalarBarItem,
} from './PanelCharts';

export type PanelEditorMode =
  | { kind: 'create'; defaultSection: string }
  | { kind: 'edit-logged'; metricKey: string; panel: LayoutPanel | undefined; section: string }
  | { kind: 'edit-custom-line'; panel: LayoutPanel; section: string }
  | { kind: 'edit-viz'; panel: CustomVizPanel; section: string };

export interface WorkspaceChartDefaults {
  xAxis: XAxis;
  smoothing: number;
  smoothMethod: SmoothMethod;
  logY: boolean;
  ignoreOutliers: boolean;
  pointAggregation: PointAggregationMethod;
  maxRuns: number;
  useGrouping: boolean;
  groupBy: string;
  groupAgg: GroupAggMode;
  groupShading: GroupShadingMode;
  showLegend: boolean;
  relativeTime: boolean;
}

type EditorChartKind =
  | 'line'
  | 'bar'
  | 'scatter'
  | 'parallel'
  | 'pie'
  | 'histogram'
  | 'boxplot'
  | 'heatmap'
  | 'radar'
  | 'importance';

type LineEditorTab = 'data' | 'display';

const MULTI_METRIC_DASHES: LineDashKind[] = ['solid', 'dashed', 'dotted', 'dashdot'];

function parseOptNum(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function prettyKey(key: string): string {
  const parts = key.split('/');
  if (parts.length <= 1) return key;
  return parts.slice(1).join(' / ');
}

function ToggleSwitch({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors cursor-pointer',
        checked ? 'bg-[var(--accent)]' : 'bg-[var(--border-default)]',
      )}
    >
      <span
        className={cn(
          'inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform',
          checked ? 'translate-x-4.5' : 'translate-x-0.5',
        )}
      />
    </button>
  );
}

export function PanelEditorDialog({
  open,
  mode,
  onClose,
  api,
  projectId,
  runs,
  catalog,
  allSectionNames,
  defaultCustomSection,
  runLabelMap,
  runColorMap,
  groupNameMap,
  groupColorMap,
  cachedScopes,
  appliedRange = null,
  theme,
  defaults,
  onSaveLinePanel,
  onResetLoggedPanel,
  onSaveVizPanel,
}: {
  open: boolean;
  mode: PanelEditorMode | null;
  onClose: () => void;
  api: Api;
  projectId: string;
  runs: Run[];
  catalog: Metric[];
  allSectionNames: string[];
  defaultCustomSection: string;
  runLabelMap: Map<string, string>;
  runColorMap: Map<string, string>;
  groupNameMap?: ReadonlyMap<string, string>;
  groupColorMap?: ReadonlyMap<string, string>;
  cachedScopes?: Map<string, MetricScope>;
  appliedRange?: [number, number] | null;
  theme: 'light' | 'dark';
  defaults: WorkspaceChartDefaults;
  onSaveLinePanel: (payload: {
    mode: 'create' | 'edit-logged' | 'edit-custom-line';
    originalKey?: string;
    panel: LayoutPanel;
    section: string;
  }) => void;
  onResetLoggedPanel?: (metricKey: string) => void;
  onSaveVizPanel: (payload: {
    mode: 'create' | 'edit-viz';
    panel: CustomVizPanel;
    section: string;
  }) => void;
}) {
  const { t, locale } = useI18n();
  const zh = locale === 'zh-CN';

  const numericMetrics = useMemo(() => catalog.filter(m => m.numeric), [catalog]);
  const runFields = useMemo(() => {
    const { configCols, summaryCols } = extractRunColumns(runs);
    return [...configCols, ...summaryCols];
  }, [runs]);
  const duplicateFieldKeys = useMemo(() => findDuplicateFieldKeys(runFields), [runFields]);
  const fieldLabel = (f: RunColumnDescriptor) => (duplicateFieldKeys.has(f.key) ? f.path : f.key);
  const numericFields = useMemo(() => runFields.filter(f => f.numeric), [runFields]);
  const categoricalFields = useMemo(() => runFields.filter(f => !f.numeric), [runFields]);

  // Chart kind & line editor tab
  const [chartKind, setChartKind] = useState<EditorChartKind>('line');
  const [lineTab, setLineTab] = useState<LineEditorTab>('data');

  // Shared metadata
  const [title, setTitle] = useState('');
  const [titleTouched, setTitleTouched] = useState(false);
  const [section, setSection] = useState('');

  // Fixed tall left preview height measurement & Y-picker click-outside ref
  const previewSlotRef = useRef<HTMLDivElement>(null);
  const yPickerRef = useRef<HTMLDivElement>(null);
  const [previewSlotHeight, setPreviewSlotHeight] = useState(420);

  // Line / X-Y panel state
  const [xAxisChoice, setXAxisChoice] = useState<string>(''); // '' (follow global) | 'defined'|'step'|'record'|'timestamp' | 'metric:<key>'
  const [xMin, setXMin] = useState('');
  const [xMax, setXMax] = useState('');
  const [xLabel, setXLabel] = useState('');
  const [logX, setLogX] = useState(false);

  const [yKeys, setYKeys] = useState<string[]>([]);
  const [yQuery, setYQuery] = useState('');
  const [yRegexMode, setYRegexMode] = useState(false);
  const [yDropdownOpen, setYDropdownOpen] = useState(false);
  const [yMin, setYMin] = useState('');
  const [yMax, setYMax] = useState('');
  const [yLabel, setYLabel] = useState('');
  const [logYOverride, setLogYOverride] = useState<boolean | undefined>(undefined);

  const [smoothOverride, setSmoothOverride] = useState<number | undefined>(undefined);
  const [smoothMethodOverride, setSmoothMethodOverride] = useState<SmoothMethod | undefined>(undefined);
  const [chartType, setChartType] = useState<'auto' | 'line' | 'bar'>('auto');
  const [chartStyle, setChartStyle] = useState<ChartStyle>('line');
  const [outliersOverride, setOutliersOverride] = useState<boolean | undefined>(undefined);
  const [maxRunsOverride, setMaxRunsOverride] = useState<number | undefined>(undefined);
  const [groupAggOverride, setGroupAggOverride] = useState<PanelGroupAggMode | undefined>(undefined);
  const [groupShadingOverride, setGroupShadingOverride] = useState<GroupShadingMode | undefined>(undefined);
  const [showLegendOverride, setShowLegendOverride] = useState<boolean | undefined>(undefined);
  const [legendPosition, setLegendPosition] = useState<LegendPosition>('south');
  const [fontSize, setFontSize] = useState<ChartFontSize>('auto');
  const [colorByMetric, setColorByMetric] = useState(false);

  // Analysis Viz state (Bar, Scatter, Parallel, Pie, Histogram, BoxPlot, Heatmap, Radar, Importance)
  const [xPath, setXPath] = useState('');
  const [yPath, setYPath] = useState('');
  const [colorPath, setColorPath] = useState('');
  const [sizePath, setSizePath] = useState('');
  const [groupBy, setGroupBy] = useState('');
  const [orientation, setOrientation] = useState<'horizontal' | 'vertical'>('horizontal');
  const [sortOrder, setSortOrder] = useState<'desc' | 'asc' | 'none'>('desc');
  const [pieMode, setPieMode] = useState<'count' | 'metric'>('count');
  const [pieDonut, setPieDonut] = useState(true);
  const [histBins, setHistBins] = useState('');
  const [radarMetrics, setRadarMetrics] = useState<Set<string>>(new Set());
  const [radarNormalize, setRadarNormalize] = useState(true);
  const [impMethod, setImpMethod] = useState<'pearson' | 'spearman'>('pearson');
  const [showTrendline, setShowTrendline] = useState(true);
  const [parallelDims, setParallelDims] = useState<Set<string>>(new Set());
  const [parallelColor, setParallelColor] = useState('');

  // Preview query state (for live NotebookChart preview on the left)
  const [previewRawByKey, setPreviewRawByKey] = useState<Map<string, { run_id: string; points: MetricPoint[] }[]>>(
    new Map(),
  );
  const [previewAxes, setPreviewAxes] = useState<NonNullable<MetricQueryResult['axis_definitions']>>(
    () => Object.create(null),
  );
  const [previewLoading, setPreviewLoading] = useState(false);

  // Hydrate form state whenever dialog opens with a new mode
  useEffect(() => {
    if (!open || !mode) return;
    setLineTab('data');
    setTitleTouched(false);
    setYQuery('');
    setYDropdownOpen(false);
    setYRegexMode(false);

    if (mode.kind === 'create') {
      setChartKind('line');
      setTitle('');
      setSection(mode.defaultSection || allSectionNames[0] || defaultCustomSection);
      setXAxisChoice('');
      setXMin('');
      setXMax('');
      setXLabel('');
      setLogX(false);
      setYKeys(numericMetrics[0] ? [numericMetrics[0].key] : []);
      setYMin('');
      setYMax('');
      setYLabel('');
      setLogYOverride(undefined);
      setSmoothOverride(undefined);
      setSmoothMethodOverride(undefined);
      setChartType('auto');
      setChartStyle('line');
      setOutliersOverride(undefined);
      setMaxRunsOverride(undefined);
      setGroupAggOverride(undefined);
      setGroupShadingOverride(undefined);
      setShowLegendOverride(undefined);
      setLegendPosition('south');
      setFontSize('auto');
      setColorByMetric(false);

      // Reset viz defaults
      setXPath(numericFields[0]?.path ?? '');
      setYPath(numericFields[1]?.path ?? numericFields[0]?.path ?? '');
      setColorPath('');
      setSizePath('');
      setGroupBy('');
      setOrientation('horizontal');
      setSortOrder('desc');
      setPieMode('count');
      setPieDonut(true);
      setHistBins('');
      setRadarMetrics(new Set(numericFields.slice(0, 3).map(f => f.path)));
      setRadarNormalize(true);
      setImpMethod('pearson');
      setShowTrendline(true);
      setParallelDims(new Set(numericFields.slice(0, 3).map(f => f.path)));
      setParallelColor('');
      return;
    }

    if (mode.kind === 'edit-logged' || mode.kind === 'edit-custom-line') {
      const p = mode.panel;
      setChartKind('line');
      const initialKeys = p?.metric_keys?.length ? [...p.metric_keys] : mode.kind === 'edit-logged' ? [mode.metricKey] : [];
      const autoDefaultTitle = initialKeys.map(prettyKey).join(', ');
      setTitle(p?.title ?? (mode.kind === 'edit-logged' ? prettyKey(mode.metricKey) : ''));
      setTitleTouched(Boolean(p?.title && p.title !== autoDefaultTitle));
      setSection(p?.section ?? mode.section);
      setXAxisChoice(p?.x_metric ? `metric:${p.x_metric}` : (p?.x_axis ?? ''));
      setXMin(p?.x_min !== null && p?.x_min !== undefined ? String(p.x_min) : '');
      setXMax(p?.x_max !== null && p?.x_max !== undefined ? String(p.x_max) : '');
      setXLabel(p?.x_label ?? '');
      setLogX(p?.log_x ?? false);
      setYKeys(p?.metric_keys?.length ? [...p.metric_keys] : mode.kind === 'edit-logged' ? [mode.metricKey] : []);
      setYMin(p?.y_min !== null && p?.y_min !== undefined ? String(p.y_min) : '');
      setYMax(p?.y_max !== null && p?.y_max !== undefined ? String(p.y_max) : '');
      setYLabel(p?.y_label ?? '');
      setLogYOverride(p?.log_y);
      setSmoothOverride(p?.smooth);
      setSmoothMethodOverride(p?.smooth_method);
      setChartType(p?.chart_type ?? 'auto');
      setChartStyle(p?.chart_style ?? 'line');
      setOutliersOverride(p?.ignore_outliers);
      setMaxRunsOverride(p?.max_runs);
      setGroupAggOverride(p?.group_agg);
      setGroupShadingOverride(p?.group_shading);
      setShowLegendOverride(p?.show_legend);
      setLegendPosition(p?.legend_position ?? 'south');
      setFontSize(p?.font_size ?? 'auto');
      setColorByMetric(p?.color_by_metric ?? false);
      return;
    }

    if (mode.kind === 'edit-viz') {
      const vp = mode.panel;
      setChartKind(vp.kind);
      setTitle(vp.title);
      setSection(vp.section ?? mode.section);
      setXPath('');
      setYPath('');
      setColorPath('');
      setSizePath('');
      setGroupBy('');
      setLogX(false);
      setLogYOverride(false);
      setShowTrendline(true);
      switch (vp.kind) {
        case 'scatter':
          setXPath(vp.xPath);
          setYPath(vp.yPath);
          setColorPath(vp.colorPath ?? '');
          setSizePath(vp.sizePath ?? '');
          setLogX(vp.logX ?? false);
          setLogYOverride(vp.logY ?? false);
          setShowTrendline(vp.showTrendline ?? true);
          break;
        case 'bar':
          setYPath(vp.yPath);
          setOrientation(vp.orientation ?? 'horizontal');
          setGroupBy(vp.groupBy ?? '');
          setSortOrder(vp.sort ?? 'desc');
          break;
        case 'parallel':
          setParallelDims(new Set(vp.dimensions));
          setParallelColor(vp.colorPath ?? '');
          break;
        case 'pie':
          setPieMode(vp.mode);
          setGroupBy(vp.groupBy ?? '');
          setYPath(vp.valuePath ?? '');
          setPieDonut(vp.donut ?? true);
          break;
        case 'histogram':
          setYPath(vp.valuePath);
          setHistBins(vp.bins ? String(vp.bins) : '');
          break;
        case 'boxplot':
          setYPath(vp.valuePath);
          setGroupBy(vp.groupBy ?? '');
          break;
        case 'heatmap':
          setXPath(vp.xPath);
          setYPath(vp.yPath);
          setColorPath(vp.valuePath);
          break;
        case 'radar':
          setRadarMetrics(new Set(vp.metricPaths));
          setRadarNormalize(vp.normalize ?? true);
          break;
        case 'importance':
          setYPath(vp.targetPath);
          setImpMethod(vp.method ?? 'pearson');
          break;
      }
    }
  }, [open, mode]);

  // Close Y-axis metric dropdown on outside click or Escape
  useEffect(() => {
    if (!yDropdownOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (yPickerRef.current && !yPickerRef.current.contains(e.target as Node)) {
        setYDropdownOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setYDropdownOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [yDropdownOpen]);

  // Measure left preview slot so the chart stretches tall and stays fixed (never floats)
  useEffect(() => {
    if (!open) return;
    const el = previewSlotRef.current;
    if (!el) return;
    const update = () => {
      const h = Math.floor(el.getBoundingClientRect().height);
      if (h > 160) setPreviewSlotHeight(h);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [open, chartKind]);

  const activeXMetric = xAxisChoice.startsWith('metric:') ? xAxisChoice.slice(7) : '';
  const activeAxis: XAxis = activeXMetric
    ? 'step'
    : ((xAxisChoice || defaults.xAxis) as XAxis);
  const effectiveGroupAgg: PanelGroupAggMode = groupAggOverride ?? 'none';
  const effectiveMaxRuns = maxRunsOverride ?? defaults.maxRuns;

  const catalogRunSetByKey = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const metric of catalog) {
      if (metric.runs.length > 0) {
        map.set(metric.key, new Set(metric.runs));
      }
    }
    return map;
  }, [catalog]);

  const previewMetricKeys = useMemo(() => {
    const set = new Set<string>(yKeys);
    if (activeXMetric) set.add(activeXMetric);
    return [...set];
  }, [yKeys, activeXMetric]);
  const previewMetricKeysKey = useMemo(
    () => [...previewMetricKeys].sort().join(','),
    [previewMetricKeys],
  );

  // Resolve target runs identically to RunsView.resolveRunsForPanel: filter ordered runs to
  // those that actually logged the panel's metrics via catalog BEFORE applying max_runs.
  const previewTargetRuns = useMemo(() => {
    if (runs.length === 0) return [] as Run[];
    let union: Set<string> | null = null;
    let allKnown = previewMetricKeys.length > 0;
    for (const k of previewMetricKeys) {
      const set = catalogRunSetByKey.get(k);
      if (!set) {
        allKnown = false;
        break;
      }
      if (!union) union = new Set(set);
      else for (const rid of set) union.add(rid);
    }
    const candidates = allKnown && union ? runs.filter(r => union.has(r.id)) : runs;
    return effectiveGroupAgg !== 'none' ? candidates : candidates.slice(0, effectiveMaxRuns);
  }, [runs, previewMetricKeys, catalogRunSetByKey, effectiveGroupAgg, effectiveMaxRuns]);

  const previewRunIdsKey = useMemo(
    () => previewTargetRuns.map(r => r.id).join(','),
    [previewTargetRuns],
  );
  const previewRange = activeAxis === defaults.xAxis ? appliedRange : null;
  const previewRangeKey = useMemo(() => JSON.stringify(previewRange), [previewRange]);

  // Instant 0ms hydration from workspace cachedScopes + fast cache-backed fetch only for missing pairs
  useEffect(() => {
    if (!open || chartKind !== 'line') return;
    const runIds = previewRunIdsKey ? previewRunIdsKey.split(',') : [];
    const keys = previewMetricKeysKey ? previewMetricKeysKey.split(',') : [];
    if (runIds.length === 0 || keys.length === 0) {
      setPreviewRawByKey(new Map());
      setPreviewAxes(Object.create(null));
      setPreviewLoading(false);
      return;
    }

    const wantedRunSet = new Set(runIds);
    const seedMap = new Map<string, { run_id: string; points: MetricPoint[] }[]>();
    const seedAxes: NonNullable<MetricQueryResult['axis_definitions']> = Object.create(null);
    const missingRunSet = new Set<string>();
    const missingKeySet = new Set<string>();

    const scopeHit = cachedScopes?.get(metricScopeKey(activeAxis, 0));
    if (scopeHit) {
      for (const rid of runIds) {
        if (scopeHit.axes?.[rid]) {
          seedAxes[rid] = { ...scopeHit.axes[rid] };
        }
      }
      for (const mk of keys) {
        const cachedList = scopeHit.series.get(mk);
        if (cachedList) {
          const matched = cachedList.filter(s => wantedRunSet.has(s.run_id));
          if (matched.length > 0) {
            seedMap.set(
              mk,
              matched.map(s => ({ run_id: s.run_id, points: s.points })),
            );
          }
          const covered = new Set(matched.map(s => s.run_id));
          for (const rid of runIds) {
            if (!covered.has(rid)) {
              missingRunSet.add(rid);
              missingKeySet.add(mk);
            }
          }
        } else {
          missingKeySet.add(mk);
          for (const rid of runIds) missingRunSet.add(rid);
        }
      }
    } else {
      for (const mk of keys) missingKeySet.add(mk);
      for (const rid of runIds) missingRunSet.add(rid);
    }

    if (seedMap.size > 0) {
      setPreviewRawByKey(seedMap);
      setPreviewAxes(seedAxes);
    }

    // All requested (metric, run) pairs are already warm in workspace cache -> 0ms instant open!
    if (missingKeySet.size === 0 || missingRunSet.size === 0) {
      setPreviewLoading(false);
      return;
    }

    const ctrl = new AbortController();
    setPreviewLoading(true);
    // Keep max_points <= 512 so the backend serves from compressed vis_series_cache (<3ms)
    // instead of falling back to a slow full-run raw SQLite json_extract scan.
    const queryRunIds = runIds.filter(rid => missingRunSet.has(rid)).slice(0, 200);
    const queryMetricKeys = keys.filter(mk => missingKeySet.has(mk)).slice(0, 50);
    api
      .query(
        projectId,
        {
          run_ids: queryRunIds,
          metric_keys: queryMetricKeys,
          x_axis: activeAxis,
          max_points: defaults.pointAggregation === 'full' ? 512 : 250,
          smooth: 0,
          ...(previewRange ? { range: previewRange } : {}),
        },
        ctrl.signal,
      )
      .then(res => {
        if (ctrl.signal.aborted) return;
        const merged = new Map<string, { run_id: string; points: MetricPoint[] }[]>();
        for (const [mk, arr] of seedMap.entries()) {
          merged.set(mk, [...arr]);
        }
        const fetchedRunSet = new Set(queryRunIds);
        const byKey = new Map<string, { run_id: string; points: MetricPoint[] }[]>();
        for (const s of res.series) {
          const arr = byKey.get(s.metric_key) ?? [];
          arr.push({ run_id: s.run_id, points: s.points });
          byKey.set(s.metric_key, arr);
        }
        for (const mk of queryMetricKeys) {
          const kept = (merged.get(mk) ?? []).filter(item => !fetchedRunSet.has(item.run_id));
          merged.set(mk, [...kept, ...(byKey.get(mk) ?? [])]);
        }
        const nextAxes: NonNullable<MetricQueryResult['axis_definitions']> = Object.create(null);
        for (const [rid, defs] of Object.entries(seedAxes)) nextAxes[rid] = { ...defs };
        for (const [rid, defs] of Object.entries(res.axis_definitions ?? {})) {
          nextAxes[rid] = { ...nextAxes[rid], ...defs };
        }
        setPreviewRawByKey(merged);
        setPreviewAxes(nextAxes);
      })
      .catch(() => {
        // Keep last preview on transient error
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setPreviewLoading(false);
      });
    return () => ctrl.abort();
  }, [
    open,
    chartKind,
    api,
    projectId,
    previewRunIdsKey,
    previewMetricKeysKey,
    activeAxis,
    defaults.pointAggregation,
    previewRangeKey,
    cachedScopes,
  ]);

  // Build live preview NotebookChart series & bands
  const effectiveLogY = logYOverride ?? defaults.logY;
  const effectiveSmooth = smoothOverride ?? defaults.smoothing;
  const effectiveSmoothMethod = smoothMethodOverride ?? defaults.smoothMethod;
  const effectiveOutliers = outliersOverride ?? defaults.ignoreOutliers;
  const effectiveShowLegend = showLegendOverride ?? (yKeys.length > 1 || defaults.showLegend);
  const effectiveGroupShading: GroupShadingMode = groupShadingOverride ?? defaults.groupShading;
  const previewChartHeight = Math.max(
    280,
    previewSlotHeight - (chartKind === 'line' && effectiveShowLegend ? 88 : 8),
  );
  const xAxisFormat: XAxisFormatMode =
    !activeXMetric && activeAxis === 'timestamp'
      ? (defaults.relativeTime ? 'relative_time' : 'wall_time')
      : 'number';

  const { previewSeries, previewBands, previewBarItems, previewIsBar } = useMemo(() => {
    const visibleRuns = previewTargetRuns;
    const allowedRunIds = new Set(visibleRuns.map(r => r.id));
    const runOrder = new Map(visibleRuns.map((r, idx) => [r.id, idx]));
    const runById = new Map(visibleRuns.map(r => [r.id, r]));
    const xByRun = new Map<string, MetricPoint[]>();
    if (activeXMetric) {
      for (const s of previewRawByKey.get(activeXMetric) ?? []) {
        xByRun.set(s.run_id, s.points);
      }
    }

    const builtSeries: NotebookSeries[] = [];
    const bands: NotebookBandSeries[] = [];
    const metricPalette = getSeriesPalette(theme);

    yKeys.forEach((mk, mIdx) => {
      const rawList = (previewRawByKey.get(mk) ?? [])
        .filter(s => allowedRunIds.has(s.run_id))
        .sort((a, b) => (runOrder.get(a.run_id) ?? Infinity) - (runOrder.get(b.run_id) ?? Infinity));
      const perRunPoints: { runId: string; points: MetricPoint[] }[] = [];

      for (const s of rawList) {
        let pts = activeXMetric
          ? alignMetricXYSeries(xByRun.get(s.run_id) ?? [], s.points)
          : s.points;
        if (!activeXMetric && activeAxis === 'timestamp' && defaults.relativeTime) {
          pts = toRelativeTimePoints(pts);
        }
        pts = applyPointSampling(pts, defaults.pointAggregation);
        if (effectiveSmooth > 0) {
          pts = applySeriesSmoothing(pts, effectiveSmooth, effectiveSmoothMethod);
        }
        if (pts.length > 0) perRunPoints.push({ runId: s.run_id, points: pts });
      }

      if (effectiveGroupAgg !== 'none' && perRunPoints.length >= 2) {
        if (defaults.groupBy) {
          const groupedRuns = groupExplorerRuns(
            perRunPoints.map(p => runById.get(p.runId)).filter((r): r is Run => Boolean(r)),
            defaults.groupBy,
            groupNameMap,
          );
          const ptsByRun = new Map(perRunPoints.map(p => [p.runId, p.points]));
          groupedRuns.forEach(([grpLabel, grpRuns]) => {
            const label = grpLabel ?? 'All';
            const grpPts = grpRuns.map(r => ptsByRun.get(r.id)).filter((p): p is MetricPoint[] => Boolean(p));
            const aggPts = computeAggregatedBandPoints(grpPts, effectiveGroupAgg, effectiveGroupShading);
            if (aggPts.length > 0) {
              bands.push({
                label: yKeys.length > 1
                  ? `${label} · ${prettyKey(mk)} (n=${grpPts.length})`
                  : `${label} (n=${grpPts.length})`,
                color:
                  colorByMetric && yKeys.length > 1
                    ? metricPalette[mIdx % metricPalette.length]
                    : (groupColorMap?.get(label) ?? runColor(`group:${label}`, undefined, theme)),
                points: aggPts,
              });
            }
          });
        } else {
          const aggPts = computeAggregatedBandPoints(
            perRunPoints.map(p => p.points),
            effectiveGroupAgg,
            effectiveGroupShading,
          );
          if (aggPts.length > 0) {
            bands.push({
              label: `${prettyKey(mk)} (${effectiveGroupAgg}, n=${perRunPoints.length})`,
              color: metricPalette[mIdx % metricPalette.length],
              points: aggPts,
            });
          }
        }
      } else {
        for (const item of perRunPoints) {
          const color =
            colorByMetric && yKeys.length > 1
              ? metricPalette[mIdx % metricPalette.length]
              : (runColorMap.get(item.runId) ?? runColor(item.runId, undefined, theme));
          builtSeries.push({
            runId: `${item.runId}:${mk}`,
            baseRunId: item.runId,
            label:
              yKeys.length > 1
                ? `${runLabelMap.get(item.runId) ?? item.runId} · ${prettyKey(mk)}`
                : (runLabelMap.get(item.runId) ?? item.runId),
            color,
            points: item.points,
            dashed: !colorByMetric && yKeys.length > 1 && mIdx > 0,
            lineDash: !colorByMetric && yKeys.length > 1
              ? MULTI_METRIC_DASHES[mIdx % MULTI_METRIC_DASHES.length]
              : 'solid',
          });
        }
      }
    });

    const isBar =
      chartType === 'bar'
      || (chartType === 'auto' && shouldAutoBarChart(builtSeries, bands));

    const barItems: ScalarBarItem[] = [];
    if (isBar) {
      if (bands.length > 0) {
        for (const b of bands) {
          const last = b.points[b.points.length - 1];
          if (last && Number.isFinite(last.mean)) {
            barItems.push({ id: b.label, label: b.label, value: last.mean, std: last.std, color: b.color });
          }
        }
      } else {
        for (const s of builtSeries) {
          let lastVal: number | null = null;
          for (let i = s.points.length - 1; i >= 0; i--) {
            const y = s.points[i].y;
            if (y !== null && Number.isFinite(y)) {
              lastVal = y;
              break;
            }
          }
          if (lastVal !== null) {
            barItems.push({ id: s.runId, label: s.label, value: lastVal, color: s.color, runId: s.baseRunId });
          }
        }
      }
      barItems.sort((a, b) => b.value - a.value);
    }

    return { previewSeries: builtSeries, previewBands: bands, previewBarItems: barItems, previewIsBar: isBar };
  }, [
    previewTargetRuns,
    activeXMetric,
    activeAxis,
    previewRawByKey,
    yKeys,
    defaults.pointAggregation,
    defaults.relativeTime,
    defaults.groupBy,
    groupNameMap,
    groupColorMap,
    theme,
    effectiveSmooth,
    effectiveSmoothMethod,
    effectiveGroupAgg,
    effectiveGroupShading,
    chartType,
    colorByMetric,
    runColorMap,
    runLabelMap,
  ]);

  // Y metric picker filtering
  const filteredYMetrics = useMemo(() => {
    const q = yQuery.trim();
    if (!q) return numericMetrics;
    if (yRegexMode) {
      try {
        const re = new RegExp(q, 'i');
        return numericMetrics.filter(m => re.test(m.key));
      } catch {
        return numericMetrics.filter(m => m.key.toLowerCase().includes(q.toLowerCase()));
      }
    }
    return numericMetrics.filter(m => m.key.toLowerCase().includes(q.toLowerCase()));
  }, [numericMetrics, yQuery, yRegexMode]);

  function addYMetric(key: string) {
    setYKeys(prev => (prev.includes(key) || prev.length >= 50 ? prev : [...prev, key]));
  }

  function removeYMetric(key: string) {
    setYKeys(prev => prev.filter(k => k !== key));
  }

  function addAllMatchingRegex() {
    setYKeys(prev => {
      const next = [...prev];
      for (const m of filteredYMetrics) {
        if (!next.includes(m.key) && next.length < 50) next.push(m.key);
      }
      return next;
    });
    setYQuery('');
    setYDropdownOpen(false);
  }

  // Build preview CustomVizPanel when chartKind !== 'line'
  const draftVizPanel = useMemo<CustomVizPanel | null>(() => {
    if (chartKind === 'line') return null;
    const cleanField = (path: string) => path.replace(/^(config|summary)\./, '');
    const id = mode?.kind === 'edit-viz' ? mode.panel.id : 'preview-viz';
    const sec = section.trim() || allSectionNames[0] || defaultCustomSection;
    switch (chartKind) {
      case 'scatter':
        if (!xPath || !yPath) return null;
        return {
          id,
          kind: 'scatter',
          title: title.trim() || `${cleanField(yPath)} vs ${cleanField(xPath)}`,
          section: sec,
          xPath,
          yPath,
          ...(colorPath ? { colorPath } : {}),
          ...(sizePath ? { sizePath } : {}),
          logX,
          logY: Boolean(logYOverride),
          showTrendline,
        };
      case 'bar':
        if (!yPath) return null;
        return {
          id,
          kind: 'bar',
          title: title.trim() || (groupBy ? `${cleanField(yPath)} by ${cleanField(groupBy)}` : cleanField(yPath)),
          section: sec,
          yPath,
          orientation,
          ...(groupBy ? { groupBy } : {}),
          sort: sortOrder,
        };
      case 'parallel': {
        const dims = [...parallelDims];
        if (dims.length < 2) return null;
        return {
          id,
          kind: 'parallel',
          title: title.trim() || 'Parallel Coordinates',
          section: sec,
          dimensions: dims,
          colorPath: parallelColor || dims[dims.length - 1],
        };
      }
      case 'pie':
        if (pieMode === 'metric' && !yPath) return null;
        return {
          id,
          kind: 'pie',
          title: title.trim() || (pieMode === 'count' ? `Runs by ${cleanField(groupBy || 'status')}` : cleanField(yPath)),
          section: sec,
          mode: pieMode,
          ...(pieMode === 'count' ? { groupBy: groupBy || 'status' } : { valuePath: yPath }),
          donut: pieDonut,
        };
      case 'histogram': {
        if (!yPath) return null;
        const bins = histBins.trim() ? Math.round(Number(histBins)) : undefined;
        return {
          id,
          kind: 'histogram',
          title: title.trim() || `${cleanField(yPath)} Distribution`,
          section: sec,
          valuePath: yPath,
          ...(bins && bins >= 2 && bins <= 100 ? { bins } : {}),
        };
      }
      case 'boxplot':
        if (!yPath) return null;
        return {
          id,
          kind: 'boxplot',
          title: title.trim() || (groupBy ? `${cleanField(yPath)} by ${cleanField(groupBy)}` : `${cleanField(yPath)} Box Plot`),
          section: sec,
          valuePath: yPath,
          ...(groupBy ? { groupBy } : {}),
        };
      case 'heatmap':
        if (!xPath || !yPath || !colorPath) return null;
        return {
          id,
          kind: 'heatmap',
          title: title.trim() || `${cleanField(colorPath)} (${cleanField(xPath)} × ${cleanField(yPath)})`,
          section: sec,
          xPath,
          yPath,
          valuePath: colorPath,
        };
      case 'radar': {
        const mPaths = [...radarMetrics];
        if (mPaths.length < 3) return null;
        return {
          id,
          kind: 'radar',
          title: title.trim() || 'Multi-Metric Radar',
          section: sec,
          metricPaths: mPaths,
          normalize: radarNormalize,
        };
      }
      case 'importance':
        if (!yPath) return null;
        return {
          id,
          kind: 'importance',
          title: title.trim() || `Importance → ${cleanField(yPath)}`,
          section: sec,
          targetPath: yPath,
          method: impMethod,
        };
    }
  }, [
    chartKind,
    mode,
    section,
    allSectionNames,
    defaultCustomSection,
    title,
    xPath,
    yPath,
    colorPath,
    sizePath,
    logX,
    logYOverride,
    showTrendline,
    groupBy,
    orientation,
    sortOrder,
    parallelDims,
    parallelColor,
    pieMode,
    pieDonut,
    histBins,
    radarMetrics,
    radarNormalize,
    impMethod,
  ]);

  function renderVizPreview(vp: CustomVizPanel, h: number) {
    switch (vp.kind) {
      case 'scatter':
        return (
          <ScatterPanelChart
            runs={runs}
            colorMap={runColorMap}
            xPath={vp.xPath}
            yPath={vp.yPath}
            colorPath={vp.colorPath}
            sizePath={vp.sizePath}
            logX={vp.logX}
            logY={vp.logY}
            showTrendline={vp.showTrendline}
            height={Math.max(260, h - 44)}
            theme={theme}
            showLegend={defaults.showLegend}
            maxLegendItems={0}
          />
        );
      case 'bar':
        return (
          <BarPanelChart
            runs={runs}
            colorMap={runColorMap}
            yPath={vp.yPath}
            orientation={vp.orientation}
            groupBy={vp.groupBy}
            sort={vp.sort}
            height={h}
            theme={theme}
          />
        );
      case 'parallel':
        return (
          <ParallelCoordsChart
            runs={runs}
            dimensions={vp.dimensions}
            colorPath={vp.colorPath}
            height={h}
            theme={theme}
          />
        );
      case 'pie':
        return (
          <PiePanelChart
            runs={runs}
            colorMap={runColorMap}
            mode={vp.mode}
            groupBy={vp.groupBy}
            valuePath={vp.valuePath}
            donut={vp.donut}
            height={h}
            theme={theme}
          />
        );
      case 'histogram':
        return (
          <HistogramPanelChart
            runs={runs}
            valuePath={vp.valuePath}
            bins={vp.bins}
            height={h}
            theme={theme}
          />
        );
      case 'boxplot':
        return (
          <BoxPlotPanelChart
            runs={runs}
            valuePath={vp.valuePath}
            groupBy={vp.groupBy}
            height={h}
            theme={theme}
          />
        );
      case 'heatmap':
        return (
          <HeatmapPanelChart
            runs={runs}
            xPath={vp.xPath}
            yPath={vp.yPath}
            valuePath={vp.valuePath}
            height={h}
            theme={theme}
          />
        );
      case 'radar':
        return (
          <RadarPanelChart
            runs={runs}
            colorMap={runColorMap}
            metricPaths={vp.metricPaths}
            normalize={vp.normalize}
            height={h}
            theme={theme}
          />
        );
      case 'importance':
        return (
          <ImportancePanelChart
            runs={runs}
            targetPath={vp.targetPath}
            method={vp.method}
            height={h}
            theme={theme}
          />
        );
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!mode) return;
    const targetSec = section.trim() || allSectionNames[0] || defaultCustomSection;

    if (chartKind === 'line') {
      if (yKeys.length === 0) return;
      const xMinNum = parseOptNum(xMin);
      const xMaxNum = parseOptNum(xMax);
      const yMinNum = parseOptNum(yMin);
      const yMaxNum = parseOptNum(yMax);
      const isCreate = mode.kind === 'create';
      const isCustom = mode.kind === 'create' || mode.kind === 'edit-custom-line';
      const existingId =
        mode.kind === 'edit-logged' || mode.kind === 'edit-custom-line'
          ? mode.panel?.id
          : undefined;
      const defaultTitle = yKeys.map(prettyKey).join(', ');
      const resolvedTitle = titleTouched && title.trim() ? title.trim() : defaultTitle;
      const panel: LayoutPanel = {
        id: existingId ?? crypto.randomUUID(),
        metric_keys: yKeys,
        ...(isCustom || (titleTouched && title.trim() && title.trim() !== prettyKey(yKeys[0]))
          ? { title: resolvedTitle }
          : {}),
        section: targetSec,
        pinned: false,
        ...(isCustom ? { custom: true } : {}),
        ...(activeXMetric
          ? { x_metric: activeXMetric }
          : xAxisChoice
          ? { x_axis: xAxisChoice as XAxis }
          : {}),
        ...(xMinNum !== null ? { x_min: xMinNum } : {}),
        ...(xMaxNum !== null ? { x_max: xMaxNum } : {}),
        ...(yMinNum !== null ? { y_min: yMinNum } : {}),
        ...(yMaxNum !== null ? { y_max: yMaxNum } : {}),
        ...(xLabel.trim() ? { x_label: xLabel.trim() } : {}),
        ...(yLabel.trim() ? { y_label: yLabel.trim() } : {}),
        ...(logX ? { log_x: true } : {}),
        ...(logYOverride !== undefined ? { log_y: logYOverride } : {}),
        ...(smoothOverride !== undefined ? { smooth: smoothOverride } : {}),
        ...(smoothMethodOverride !== undefined ? { smooth_method: smoothMethodOverride } : {}),
        ...(chartType !== 'auto' ? { chart_type: chartType } : {}),
        ...(chartStyle !== 'line' ? { chart_style: chartStyle } : {}),
        ...(outliersOverride !== undefined ? { ignore_outliers: outliersOverride } : {}),
        ...(maxRunsOverride !== undefined ? { max_runs: maxRunsOverride } : {}),
        ...(groupAggOverride !== undefined ? { group_agg: groupAggOverride } : {}),
        ...(groupShadingOverride !== undefined ? { group_shading: groupShadingOverride } : {}),
        ...(showLegendOverride !== undefined ? { show_legend: showLegendOverride } : {}),
        ...(legendPosition !== 'south' ? { legend_position: legendPosition } : {}),
        ...(fontSize !== 'auto' ? { font_size: fontSize } : {}),
        ...(colorByMetric ? { color_by_metric: true } : {}),
      };
      onSaveLinePanel({
        mode: isCreate ? 'create' : mode.kind === 'edit-logged' ? 'edit-logged' : 'edit-custom-line',
        originalKey: mode.kind === 'edit-logged' ? mode.metricKey : undefined,
        panel,
        section: targetSec,
      });
      onClose();
      return;
    }

    if (!draftVizPanel) return;
    const finalViz: CustomVizPanel = {
      ...draftVizPanel,
      id: mode.kind === 'edit-viz' ? mode.panel.id : `viz-${Date.now().toString(36)}`,
      section: targetSec,
    };
    onSaveVizPanel({
      mode: mode.kind === 'edit-viz' ? 'edit-viz' : 'create',
      panel: finalViz,
      section: targetSec,
    });
    onClose();
  }

  const canSubmit = chartKind === 'line' ? yKeys.length > 0 : draftVizPanel !== null;
  const previewTitle =
    (titleTouched && title.trim()) ||
    (chartKind === 'line'
      ? (yKeys.length > 0 ? yKeys.map(prettyKey).join(', ') : (zh ? '折线图预览' : 'Line Plot Preview'))
      : (title.trim() || draftVizPanel?.title || (zh ? '图表预览' : 'Chart Preview')));

  const resolvedXLabel = useMemo(() => {
    if (xLabel.trim()) return xLabel.trim();
    if (activeXMetric) return prettyKey(activeXMetric);
    if (activeAxis === 'defined' && yKeys[0]) {
      for (const r of previewTargetRuns) {
        const defAxis = previewAxes[r.id]?.[yKeys[0]];
        if (defAxis) return defAxis === '_step' ? 'step' : defAxis;
      }
      return 'step';
    }
    if (activeAxis === 'timestamp') {
      return defaults.relativeTime ? t('metrics.relativeTime') : t('metrics.wallTime');
    }
    if (activeAxis === 'record') return t('metrics.axis.record');
    return 'step';
  }, [xLabel, activeXMetric, activeAxis, yKeys, previewTargetRuns, previewAxes, defaults.relativeTime, t]);

  const isEditingLogged = mode?.kind === 'edit-logged';
  const isCreateMode = mode?.kind === 'create';

  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
      <DialogContent
        className="flex h-[86vh] max-h-[86vh] w-[calc(100vw-2.5rem)] max-w-6xl flex-col gap-0 overflow-hidden p-0"
        onOpenAutoFocus={e => e.preventDefault()}
      >
        <DialogHeader className="shrink-0 border-b border-[var(--border-subtle)] px-6 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <DialogTitle className="text-base">
              {isCreateMode ? t('metrics.addPanelTitle') : t('metrics.editPanelTitle')}
            </DialogTitle>
            <div className="flex flex-wrap items-center gap-2">
              {isCreateMode && (
                <div className="flex flex-wrap items-center gap-1 rounded-lg bg-[var(--bg-subtle)] p-1 text-xs">
                  {([
                    ['line', t('metrics.tabLine')],
                    ['bar', t('metrics.tabBar')],
                    ['scatter', t('metrics.tabScatter')],
                    ['parallel', t('metrics.tabParallel')],
                    ['histogram', t('metrics.tabHistogram')],
                    ['boxplot', t('metrics.tabBoxplot')],
                    ['heatmap', t('metrics.tabHeatmap')],
                    ['pie', t('metrics.tabPie')],
                    ['radar', t('metrics.tabRadar')],
                    ['importance', t('metrics.tabImportance')],
                  ] as const).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setChartKind(id)}
                      className={cn(
                        'rounded-md px-2 py-1 font-medium transition-colors cursor-pointer',
                        chartKind === id
                          ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-xs'
                          : 'text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
            {/* LEFT (~64%): Fixed, Stretched, Tall Live Interactive Chart Preview (NEVER floats) */}
            <div className="flex min-h-[300px] min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-surface)] px-5 pb-4 pt-4">
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <div className="mb-3 flex shrink-0 items-center justify-between gap-2">
                  <span className="truncate text-sm font-medium text-[var(--ink-primary)]" title={previewTitle}>
                    {previewTitle}
                  </span>
                  {previewLoading && (
                    <span className="shrink-0 text-[11px] text-[var(--ink-muted)]">{t('metrics.syncing')}</span>
                  )}
                </div>

                <div ref={previewSlotRef} className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  {chartKind === 'line' ? (
                    yKeys.length === 0 ? (
                      <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-[var(--border-subtle)] text-xs text-[var(--ink-muted)]">
                        {zh ? '请在右侧选择至少一个 Y 轴指标' : 'Select at least one Y-axis metric on the right'}
                      </div>
                    ) : previewIsBar ? (
                      <ScalarBarChart
                        items={previewBarItems}
                        height={previewChartHeight}
                        theme={theme}
                      />
                    ) : (
                      <NotebookChart
                        series={previewSeries}
                        bandSeries={previewBands}
                        height={previewChartHeight}
                        theme={theme}
                        logX={logX}
                        logY={effectiveLogY}
                        ignoreOutliers={effectiveOutliers}
                        xMin={parseOptNum(xMin)}
                        xMax={parseOptNum(xMax)}
                        yMin={parseOptNum(yMin)}
                        yMax={parseOptNum(yMax)}
                        chartStyle={chartStyle}
                        showLegend={effectiveShowLegend}
                        legendPosition={legendPosition}
                        maxLegendItems={0}
                        legendScrollable
                        fontSize={fontSize}
                        xAxisFormat={xAxisFormat}
                        xLabel={resolvedXLabel}
                        yLabel={yLabel.trim() || undefined}
                      />
                    )
                  ) : draftVizPanel ? (
                    renderVizPreview(draftVizPanel, previewChartHeight)
                  ) : (
                    <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-[var(--border-subtle)] text-xs text-[var(--ink-muted)]">
                      {zh ? '请在右侧补全图表字段以预览' : 'Complete the fields on the right to preview'}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* RIGHT (~36%): Compact Independently Scrollable Tabbed Configuration Panel */}
            <div className="flex min-h-0 w-full flex-col overflow-hidden border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] md:w-[390px] md:shrink-0 md:border-l md:border-t-0 lg:w-[410px]">
              {chartKind === 'line' ? (
                <>
                  {/* W&B-style underline tabs: Data | Display (grouping lives inside Display) */}
                  <div className="flex shrink-0 border-b border-[var(--border-subtle)] px-4 text-xs">
                    {([
                      ['data', zh ? '数据' : 'Data'],
                      ['display', zh ? '显示' : 'Display'],
                    ] as const).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setLineTab(id)}
                        className={cn(
                          'border-b-2 px-3 py-2.5 font-medium transition-colors cursor-pointer',
                          lineTab === id
                            ? 'border-[var(--accent)] text-[var(--ink-primary)]'
                            : 'border-transparent text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 text-xs">
                    {lineTab === 'data' && (
                      <>
                        {/* Chart title & Section */}
                        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                          <div className="space-y-1">
                            <label className="font-medium text-[var(--ink-secondary)]">{t('metrics.panelTitle')}</label>
                            <Input
                              value={titleTouched ? title : (yKeys.length > 0 ? yKeys.map(prettyKey).join(', ') : title)}
                              onChange={e => {
                                setTitle(e.target.value);
                                setTitleTouched(e.target.value.trim().length > 0);
                              }}
                              placeholder={yKeys.map(prettyKey).join(', ') || (zh ? '自动标题' : 'Auto title')}
                              maxLength={500}
                            />
                          </div>
                          <div className="space-y-1">
                            <label className="font-medium text-[var(--ink-secondary)]">{t('metrics.moveToSection')}</label>
                            <SectionPicker
                              value={section}
                              onChange={setSection}
                              sections={allSectionNames}
                              placeholder={defaultCustomSection}
                              newLabel={t('metrics.newSection')}
                            />
                          </div>
                        </div>

                        {/* X Axis block */}
                        <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-3">
                          <div className="flex items-center justify-between gap-2">
                            <label className="font-medium text-[var(--ink-primary)]">{t('metrics.xAxis')}</label>
                            <div className="flex flex-1 items-center gap-1.5 pl-4">
                              <Select
                                mono
                                value={xAxisChoice}
                                onValueChange={setXAxisChoice}
                                options={[
                                  { value: '', label: `${t('metrics.followWorkspace')} (${t(`metrics.axis.${defaults.xAxis}` as const)})` },
                                  { value: 'defined', label: t('metrics.axis.defined') },
                                  { value: 'step', label: t('metrics.axis.step') },
                                  { value: 'record', label: t('metrics.axis.record') },
                                  { value: 'timestamp', label: t('metrics.axis.timestamp') },
                                  ...numericMetrics.map(m => ({ value: `metric:${m.key}`, label: m.key })),
                                ]}
                                className="w-full"
                              />
                              {xAxisChoice && (
                                <button
                                  type="button"
                                  onClick={() => setXAxisChoice('')}
                                  title={t('metrics.resetDefaults')}
                                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
                                >
                                  <RotateCcw className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          </div>

                          <div className="space-y-2">
                            <div className="flex items-center gap-2">
                              <span className="w-12 shrink-0 text-[var(--ink-muted)]">{zh ? '范围' : 'Range'}</span>
                              <Input
                                value={xMin}
                                onChange={e => setXMin(e.target.value)}
                                placeholder={t('metrics.rangeStart')}
                                className="h-7 font-mono-num text-xs"
                              />
                              <Input
                                value={xMax}
                                onChange={e => setXMax(e.target.value)}
                                placeholder={t('metrics.rangeEnd')}
                                className="h-7 font-mono-num text-xs"
                              />
                              <button
                                type="button"
                                onClick={() => setLogX(v => !v)}
                                title={t('metrics.logX')}
                                className={cn(
                                  'inline-flex h-7 shrink-0 items-center rounded-md border px-2 font-mono-num text-[11px] font-medium transition-colors cursor-pointer',
                                  logX
                                    ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                                    : 'border-[var(--border-subtle)] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
                                )}
                              >
                                {zh ? '对数' : 'Log'}
                              </button>
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="w-12 shrink-0 text-[var(--ink-muted)]">{zh ? '标签' : 'Label'}</span>
                              <Input
                                value={xLabel}
                                onChange={e => setXLabel(e.target.value)}
                                placeholder={resolvedXLabel}
                                className="h-7 text-xs"
                                maxLength={200}
                              />
                            </div>
                          </div>
                        </div>

                        {/* Y Axis block */}
                        <div ref={yPickerRef} className="space-y-2.5 border-t border-[var(--border-subtle)] pt-3">
                          <div className="flex items-center justify-between gap-2">
                            <label className="font-medium text-[var(--ink-primary)]">
                              {t('metrics.yAxis')} ({yKeys.length})
                            </label>
                            <button
                              type="button"
                              onClick={() => setYRegexMode(v => !v)}
                              title={zh ? '正则匹配添加指标' : 'Toggle regex metric filter'}
                              className={cn(
                                'inline-flex h-6 items-center rounded-md border px-1.5 font-mono-num text-[11px] font-medium cursor-pointer',
                                yRegexMode
                                  ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                                  : 'border-[var(--border-subtle)] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
                              )}
                            >
                              .*
                            </button>
                          </div>

                          {/* Selected Y metric chips (bounded scroll so multi-Y never blows out layout) */}
                          <div className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                            {yKeys.map(k => (
                              <span
                                key={k}
                                className="inline-flex max-w-full items-center gap-1 rounded-md bg-[var(--accent-soft)] px-2 py-0.5 font-mono-num text-[11px] text-[var(--accent)]"
                              >
                                <span className="max-w-[200px] truncate">{k}</span>
                                <button
                                  type="button"
                                  onClick={() => removeYMetric(k)}
                                  className="shrink-0 hover:opacity-75 cursor-pointer"
                                  aria-label={`Remove ${k}`}
                                >
                                  <X className="h-3 w-3" />
                                </button>
                              </span>
                            ))}
                            <div className="relative flex min-w-[120px] flex-1 items-center gap-1">
                              <Search className="h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
                              <input
                                type="text"
                                value={yQuery}
                                onFocus={() => setYDropdownOpen(true)}
                                onChange={e => {
                                  setYQuery(e.target.value);
                                  setYDropdownOpen(true);
                                }}
                                onKeyDown={e => {
                                  if (e.key === 'Enter' && yQuery.trim()) {
                                    e.preventDefault();
                                    if (yRegexMode) addAllMatchingRegex();
                                    else if (filteredYMetrics[0]) {
                                      addYMetric(filteredYMetrics[0].key);
                                      setYQuery('');
                                    }
                                  }
                                }}
                                placeholder={yRegexMode ? (zh ? '输入正则回车批量添加…' : 'Regex + Enter to add matching…') : (zh ? '搜索并添加 Y 轴指标…' : 'Search & add Y metrics…')}
                                className="w-full bg-transparent text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
                              />
                              {yRegexMode && yQuery.trim() && filteredYMetrics.length > 0 && (
                                <Button type="button" size="sm" variant="secondary" className="h-5 px-1.5 text-[10px]" onClick={addAllMatchingRegex}>
                                  +{filteredYMetrics.length}
                                </Button>
                              )}
                            </div>
                          </div>

                          {/* Metric dropdown list */}
                          {yDropdownOpen && (
                            <div className="max-h-40 overflow-y-auto rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-1 shadow-xs">
                              <div className="sticky top-0 mb-1 flex items-center justify-between bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] text-[var(--ink-muted)]">
                                <span>{zh ? `${filteredYMetrics.length} 个指标` : `${filteredYMetrics.length} metrics`}</span>
                                <button
                                  type="button"
                                  onClick={() => setYDropdownOpen(false)}
                                  className="hover:text-[var(--ink-primary)] cursor-pointer"
                                >
                                  {t('common.close')}
                                </button>
                              </div>
                              {filteredYMetrics.slice(0, 80).map(m => {
                                const picked = yKeys.includes(m.key);
                                return (
                                  <button
                                    key={m.key}
                                    type="button"
                                    onClick={() => {
                                      if (picked) removeYMetric(m.key);
                                      else addYMetric(m.key);
                                    }}
                                    className={cn(
                                      'flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left font-mono-num text-[11px] cursor-pointer',
                                      picked
                                        ? 'bg-[var(--accent-soft)] text-[var(--accent)] font-medium'
                                        : 'text-[var(--ink-primary)] hover:bg-[var(--bg-hover)]',
                                    )}
                                  >
                                    <span className="min-w-0 truncate">{m.key}</span>
                                    {picked && <Check className="h-3 w-3 shrink-0" />}
                                  </button>
                                );
                              })}
                            </div>
                          )}

                          <div className="space-y-2">
                            <div className="flex items-center gap-2">
                              <span className="w-12 shrink-0 text-[var(--ink-muted)]">{zh ? '范围' : 'Range'}</span>
                              <Input
                                value={yMin}
                                onChange={e => setYMin(e.target.value)}
                                placeholder={t('metrics.rangeStart')}
                                className="h-7 font-mono-num text-xs"
                              />
                              <Input
                                value={yMax}
                                onChange={e => setYMax(e.target.value)}
                                placeholder={t('metrics.rangeEnd')}
                                className="h-7 font-mono-num text-xs"
                              />
                              <button
                                type="button"
                                onClick={() => setLogYOverride(!effectiveLogY)}
                                title={t('metrics.logY')}
                                className={cn(
                                  'inline-flex h-7 shrink-0 items-center rounded-md border px-2 font-mono-num text-[11px] font-medium transition-colors cursor-pointer',
                                  effectiveLogY
                                    ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                                    : 'border-[var(--border-subtle)] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
                                )}
                              >
                                {zh ? '对数' : 'Log'}
                              </button>
                              {logYOverride !== undefined && (
                                <button
                                  type="button"
                                  onClick={() => setLogYOverride(undefined)}
                                  title={t('metrics.resetDefaults')}
                                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] cursor-pointer"
                                >
                                  <RotateCcw className="h-3 w-3" />
                                </button>
                              )}
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="w-12 shrink-0 text-[var(--ink-muted)]">{zh ? '标签' : 'Label'}</span>
                              <Input
                                value={yLabel}
                                onChange={e => setYLabel(e.target.value)}
                                placeholder={zh ? '可选纵轴标题' : 'Optional Y label'}
                                className="h-7 text-xs"
                                maxLength={200}
                              />
                            </div>
                          </div>
                        </div>
                      </>
                    )}

                    {lineTab === 'display' && (
                      <div className="space-y-4">
                        {/* Smoothing */}
                        <div className="space-y-2">
                          <div className="flex items-center justify-between">
                            <span className="font-medium text-[var(--ink-primary)]">{t('metrics.emaSmooth')}</span>
                            {(smoothOverride !== undefined || smoothMethodOverride !== undefined) && (
                              <button
                                type="button"
                                onClick={() => {
                                  setSmoothOverride(undefined);
                                  setSmoothMethodOverride(undefined);
                                }}
                                title={t('metrics.resetDefaults')}
                                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] cursor-pointer"
                              >
                                <RotateCcw className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                          <div className="flex items-center gap-2">
                            <Select
                              value={effectiveSmoothMethod}
                              onValueChange={v => setSmoothMethodOverride(v as SmoothMethod)}
                              options={[
                                { value: 'ema', label: t('metrics.smoothMethod.ema') },
                                { value: 'running_avg', label: t('metrics.smoothMethod.running_avg') },
                                { value: 'gaussian', label: t('metrics.smoothMethod.gaussian') },
                              ]}
                              className="w-44 shrink-0"
                            />
                            <div className="flex-1 px-1">
                              <Slider
                                min={0}
                                max={0.95}
                                step={0.05}
                                value={[effectiveSmooth]}
                                onValueChange={([v]) => setSmoothOverride(v ?? 0)}
                              />
                            </div>
                            <Input
                              type="number"
                              min={0}
                              max={0.99}
                              step={0.05}
                              value={Number(effectiveSmooth.toFixed(2))}
                              onChange={e => {
                                const n = Number(e.target.value);
                                if (Number.isFinite(n) && n >= 0 && n < 1) setSmoothOverride(n);
                              }}
                              className="h-7 w-16 text-center font-mono-num text-xs"
                            />
                          </div>
                        </div>

                        {/* Plot Mode: Auto | Line | Bar */}
                        <div className="flex items-center justify-between gap-4 border-t border-[var(--border-subtle)] pt-3">
                          <span className="font-medium text-[var(--ink-primary)]">{t('metrics.chartMode')}</span>
                          <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-0.5">
                            {(['auto', 'line', 'bar'] as const).map(ct => (
                              <button
                                key={ct}
                                type="button"
                                onClick={() => setChartType(ct)}
                                className={cn(
                                  'rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer',
                                  chartType === ct
                                    ? 'bg-[var(--accent)] text-white shadow-xs'
                                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                                )}
                              >
                                {t(`metrics.chartMode.${ct}`)}
                              </button>
                            ))}
                          </div>
                        </div>

                        {/* Chart Style: Line | Area | Stacked */}
                        <div className="flex items-center justify-between gap-4 border-t border-[var(--border-subtle)] pt-3">
                          <span className="font-medium text-[var(--ink-primary)]">{zh ? '线条样式' : 'Style'}</span>
                          <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-0.5">
                            {([
                              ['line', zh ? '折线' : 'Line'],
                              ['area', zh ? '面积' : 'Area'],
                              ['stacked_area', zh ? '堆叠' : 'Stacked'],
                            ] as const).map(([id, label]) => (
                              <button
                                key={id}
                                type="button"
                                onClick={() => setChartStyle(id)}
                                className={cn(
                                  'rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer',
                                  chartStyle === id
                                    ? 'bg-[var(--accent)] text-white shadow-xs'
                                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                                )}
                              >
                                {label}
                              </button>
                            ))}
                          </div>
                        </div>

                        {/* Outliers */}
                        <div className="flex items-center justify-between gap-4 border-t border-[var(--border-subtle)] pt-3">
                          <div>
                            <div className="font-medium text-[var(--ink-primary)]">{t('metrics.ignoreOutliers')}</div>
                            <div className="text-[11px] text-[var(--ink-muted)]">{t('metrics.ignoreOutliersDesc')}</div>
                          </div>
                          <ToggleSwitch
                            checked={effectiveOutliers}
                            onChange={setOutliersOverride}
                            label={t('metrics.ignoreOutliers')}
                          />
                        </div>

                        {/* Show Legend + Font size + Position + Color by metric */}
                        <div className="space-y-3 border-t border-[var(--border-subtle)] pt-3">
                          <div className="flex items-center justify-between">
                            <span className="font-medium text-[var(--ink-primary)]">{t('metrics.showLegend')}</span>
                            <ToggleSwitch
                              checked={effectiveShowLegend}
                              onChange={setShowLegendOverride}
                              label={t('metrics.showLegend')}
                            />
                          </div>

                          <div className="flex items-center justify-between gap-4">
                            <span className="font-medium text-[var(--ink-secondary)]">{zh ? '字号' : 'Font size'}</span>
                            <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-0.5">
                              {([
                                ['small', zh ? '小' : 'Small'],
                                ['medium', zh ? '中' : 'Medium'],
                                ['large', zh ? '大' : 'Large'],
                                ['auto', t('metrics.auto')],
                              ] as const).map(([sz, label]) => (
                                <button
                                  key={sz}
                                  type="button"
                                  onClick={() => setFontSize(sz)}
                                  className={cn(
                                    'rounded-md px-2.5 py-1 text-xs transition-colors cursor-pointer',
                                    fontSize === sz
                                      ? 'bg-[var(--accent)] text-white shadow-xs'
                                      : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                                  )}
                                >
                                  {label}
                                </button>
                              ))}
                            </div>
                          </div>

                          <div className="flex items-center justify-between gap-4">
                            <span className="font-medium text-[var(--ink-secondary)]">{zh ? '图例位置' : 'Legend position'}</span>
                            <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-0.5">
                              {([
                                ['north', zh ? '上' : 'Top'],
                                ['south', zh ? '下' : 'Bottom'],
                                ['east', zh ? '右' : 'Right'],
                                ['west', zh ? '左' : 'Left'],
                              ] as const).map(([pos, label]) => (
                                <button
                                  key={pos}
                                  type="button"
                                  onClick={() => setLegendPosition(pos)}
                                  className={cn(
                                    'rounded-md px-2.5 py-1 text-xs transition-colors cursor-pointer',
                                    legendPosition === pos
                                      ? 'bg-[var(--accent)] text-white shadow-xs'
                                      : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                                  )}
                                >
                                  {label}
                                </button>
                              ))}
                            </div>
                          </div>

                          <div className="flex items-center justify-between">
                            <span className="font-medium text-[var(--ink-primary)]">{zh ? '按指标着色' : 'Color by metric'}</span>
                            <ToggleSwitch
                              checked={colorByMetric}
                              onChange={setColorByMetric}
                              label={zh ? '按指标着色' : 'Color by metric'}
                            />
                          </div>
                        </div>
                        <div className="space-y-4 border-t border-[var(--border-subtle)] pt-3">
                          <div className="flex items-center justify-between gap-4">
                            <span className="font-medium text-[var(--ink-primary)]">{t('metrics.useGrouping')}</span>
                            <ToggleSwitch
                              checked={effectiveGroupAgg !== 'none'}
                              onChange={on => setGroupAggOverride(on ? (defaults.groupAgg || 'mean') : 'none')}
                              label={t('metrics.useGrouping')}
                            />
                          </div>

                          {effectiveGroupAgg !== 'none' && (
                            <div className="space-y-3">
                              <div className="flex items-center justify-between gap-4">
                                <span className="font-medium text-[var(--ink-secondary)]">{t('metrics.aggregation')}</span>
                                <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-0.5">
                                  {(['mean', 'min', 'max'] as const).map(m => (
                                    <button
                                      key={m}
                                      type="button"
                                      onClick={() => setGroupAggOverride(m)}
                                      className={cn(
                                        'rounded-md px-3 py-1 text-xs font-medium transition-colors cursor-pointer',
                                        effectiveGroupAgg === m
                                          ? 'bg-[var(--accent)] text-white shadow-xs'
                                          : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                                      )}
                                    >
                                      {t(`metrics.agg.${m}`)}
                                    </button>
                                  ))}
                                </div>
                              </div>

                              <div className="flex items-center justify-between gap-4">
                                <span className="font-medium text-[var(--ink-secondary)]">{t('metrics.shading')}</span>
                                <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-0.5">
                                  {(['minmax', 'std', 'stderr', 'none'] as const).map(sh => (
                                    <button
                                      key={sh}
                                      type="button"
                                      onClick={() => setGroupShadingOverride(sh)}
                                      className={cn(
                                        'rounded-md px-2 py-1 text-xs font-medium transition-colors cursor-pointer',
                                        effectiveGroupShading === sh
                                          ? 'bg-[var(--accent)] text-white shadow-xs'
                                          : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                                      )}
                                    >
                                      {t(`metrics.shading.${sh}`)}
                                    </button>
                                  ))}
                                </div>
                              </div>
                            </div>
                          )}

                          <div className="space-y-2 border-t border-[var(--border-subtle)] pt-4">
                            <div className="flex items-center justify-between">
                              <span className="font-medium text-[var(--ink-primary)]">{t('metrics.maxRuns')}</span>
                              <div className="flex items-center gap-1.5">
                                <Input
                                  type="number"
                                  min={1}
                                  max={200}
                                  value={effectiveMaxRuns}
                                  onChange={e => {
                                    const v = Math.max(1, Math.min(200, Math.round(Number(e.target.value) || 1)));
                                    setMaxRunsOverride(v);
                                  }}
                                  className="h-7 w-16 text-center font-mono-num text-xs"
                                />
                                {maxRunsOverride !== undefined && (
                                  <button
                                    type="button"
                                    onClick={() => setMaxRunsOverride(undefined)}
                                    title={t('metrics.resetDefaults')}
                                    className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] cursor-pointer"
                                  >
                                    <RotateCcw className="h-3.5 w-3.5" />
                                  </button>
                                )}
                              </div>
                            </div>
                            <Slider
                              min={1}
                              max={50}
                              step={1}
                              value={[Math.min(50, effectiveMaxRuns)]}
                              onValueChange={([v]) => setMaxRunsOverride(v ?? defaults.maxRuns)}
                            />
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </>
              ) : (
                /* Analysis Viz Form (Bar, Scatter, Parallel, Pie, Histogram, BoxPlot, Heatmap, Radar, Importance) */
                <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 text-xs">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label className="font-medium text-[var(--ink-secondary)]">{t('metrics.panelTitle')}</label>
                      <Input value={title} onChange={e => setTitle(e.target.value)} placeholder={zh ? '自动标题' : 'Auto title'} maxLength={500} />
                    </div>
                    <div className="space-y-1">
                      <label className="font-medium text-[var(--ink-secondary)]">{t('metrics.moveToSection')}</label>
                      <SectionPicker
                        value={section}
                        onChange={setSection}
                        sections={allSectionNames}
                        placeholder={defaultCustomSection}
                        newLabel={t('metrics.newSection')}
                      />
                    </div>
                  </div>

                  {chartKind === 'bar' && (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">{zh ? '指标' : 'Metric'}</label>
                        <Select
                          mono
                          value={yPath}
                          onValueChange={setYPath}
                          options={[{ value: '', label: zh ? '选择指标…' : 'Select metric…' }, ...numericFields.map(f => ({ value: f.path, label: fieldLabel(f) }))]}
                          className="w-full"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">{zh ? '分组（可选）' : 'Group by (optional)'}</label>
                        <Select
                          mono
                          value={groupBy}
                          onValueChange={setGroupBy}
                          options={[
                            { value: '', label: zh ? '不分组（按实验）' : 'None (per run)' },
                            { value: 'status', label: t('runs.fieldStatus') },
                            { value: 'groups', label: t('runs.fieldGroup') },
                            ...runFields.map(f => ({ value: f.path, label: fieldLabel(f) })),
                          ]}
                          className="w-full"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">{zh ? '方向' : 'Orientation'}</label>
                        <Select
                          value={orientation}
                          onValueChange={v => setOrientation(v as 'horizontal' | 'vertical')}
                          options={[
                            { value: 'horizontal', label: zh ? '水平' : 'Horizontal' },
                            { value: 'vertical', label: zh ? '垂直' : 'Vertical' },
                          ]}
                          className="w-full"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">{t('runs.sort')}</label>
                        <Select
                          value={sortOrder}
                          onValueChange={v => setSortOrder(v as 'desc' | 'asc' | 'none')}
                          options={[
                            { value: 'desc', label: t('runs.sortDesc') },
                            { value: 'asc', label: t('runs.sortAsc') },
                            { value: 'none', label: zh ? '原始顺序' : 'Original order' },
                          ]}
                          className="w-full"
                        />
                      </div>
                    </div>
                  )}

                  {chartKind === 'scatter' && (
                    <div className="space-y-3">
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div className="space-y-1">
                          <label className="font-medium text-[var(--ink-secondary)]">{t('metrics.xAxis')}</label>
                          <Select
                            mono
                            value={xPath}
                            onValueChange={setXPath}
                            options={[{ value: '', label: zh ? '选择数值字段…' : 'Select numeric field…' }, ...numericFields.map(f => ({ value: f.path, label: fieldLabel(f) }))]}
                            className="w-full"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="font-medium text-[var(--ink-secondary)]">{t('metrics.yAxis')}</label>
                          <Select
                            mono
                            value={yPath}
                            onValueChange={setYPath}
                            options={[{ value: '', label: zh ? '选择数值字段…' : 'Select numeric field…' }, ...numericFields.map(f => ({ value: f.path, label: fieldLabel(f) }))]}
                            className="w-full"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="font-medium text-[var(--ink-secondary)]">{zh ? '着色（可选）' : 'Color by (optional)'}</label>
                          <Select
                            mono
                            value={colorPath}
                            onValueChange={setColorPath}
                            options={[
                              { value: '', label: zh ? '实验颜色' : 'Run color' },
                              { value: 'status', label: t('runs.fieldStatus') },
                              ...runFields.map(f => ({ value: f.path, label: fieldLabel(f) })),
                            ]}
                            className="w-full"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="font-medium text-[var(--ink-secondary)]">{zh ? '点大小（可选）' : 'Point size (optional)'}</label>
                          <Select
                            mono
                            value={sizePath}
                            onValueChange={setSizePath}
                            options={[{ value: '', label: zh ? '固定大小' : 'Uniform' }, ...numericFields.map(f => ({ value: f.path, label: fieldLabel(f) }))]}
                            className="w-full"
                          />
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-4">
                        <label className="flex items-center gap-1.5 cursor-pointer">
                          <input type="checkbox" checked={showTrendline} onChange={e => setShowTrendline(e.target.checked)} />
                          <span>{zh ? '趋势线与相关系数' : 'Trendline & r / ρ'}</span>
                        </label>
                        <label className="flex items-center gap-1.5 cursor-pointer">
                          <input type="checkbox" checked={logX} onChange={e => setLogX(e.target.checked)} />
                          <span>{t('metrics.logX')}</span>
                        </label>
                        <label className="flex items-center gap-1.5 cursor-pointer">
                          <input type="checkbox" checked={Boolean(logYOverride)} onChange={e => setLogYOverride(e.target.checked)} />
                          <span>{t('metrics.logY')}</span>
                        </label>
                      </div>
                    </div>
                  )}

                  {chartKind === 'parallel' && (
                    <div className="space-y-3">
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">
                          {zh ? `维度 (${parallelDims.size}，至少 2 项)` : `Dimensions (${parallelDims.size}, min 2)`}
                        </label>
                        <div className="max-h-44 space-y-1 overflow-y-auto rounded-lg border border-[var(--border-subtle)] p-2">
                          {numericFields.slice(0, 80).map(f => (
                            <label key={f.path} className="flex items-center gap-2 rounded px-1.5 py-1 hover:bg-[var(--bg-hover)] cursor-pointer">
                              <input
                                type="checkbox"
                                checked={parallelDims.has(f.path)}
                                onChange={e => {
                                  setParallelDims(prev => {
                                    const next = new Set(prev);
                                    if (e.target.checked) next.add(f.path);
                                    else next.delete(f.path);
                                    return next;
                                  });
                                }}
                              />
                              <span className="truncate font-mono-num">{fieldLabel(f)}</span>
                            </label>
                          ))}
                        </div>
                      </div>
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">{zh ? '着色维度' : 'Color dimension'}</label>
                        <Select
                          mono
                          value={parallelColor}
                          onValueChange={setParallelColor}
                          options={[{ value: '', label: zh ? '最后一个维度' : 'Last dimension' }, ...numericFields.map(f => ({ value: f.path, label: fieldLabel(f) }))]}
                          className="w-full"
                        />
                      </div>
                    </div>
                  )}

                  {chartKind === 'pie' && (
                    <div className="space-y-3">
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div className="space-y-1">
                          <label className="font-medium text-[var(--ink-secondary)]">{zh ? '统计方式' : 'Mode'}</label>
                          <Select
                            value={pieMode}
                            onValueChange={v => setPieMode(v as 'count' | 'metric')}
                            options={[
                              { value: 'count', label: zh ? '按分类统计实验数' : 'Run count by category' },
                              { value: 'metric', label: zh ? '按指标占比' : 'Metric share across runs' },
                            ]}
                            className="w-full"
                          />
                        </div>
                        {pieMode === 'count' ? (
                          <div className="space-y-1">
                            <label className="font-medium text-[var(--ink-secondary)]">{zh ? '分类字段' : 'Category field'}</label>
                            <Select
                              mono
                              value={groupBy}
                              onValueChange={setGroupBy}
                              options={[
                                { value: 'status', label: t('runs.fieldStatus') },
                                { value: 'groups', label: t('runs.fieldGroup') },
                                ...categoricalFields.map(f => ({ value: f.path, label: fieldLabel(f) })),
                                ...numericFields.map(f => ({ value: f.path, label: fieldLabel(f) })),
                              ]}
                              className="w-full"
                            />
                          </div>
                        ) : (
                          <div className="space-y-1">
                            <label className="font-medium text-[var(--ink-secondary)]">{zh ? '指标' : 'Metric'}</label>
                            <Select
                              mono
                              value={yPath}
                              onValueChange={setYPath}
                              options={[{ value: '', label: zh ? '选择指标…' : 'Select metric…' }, ...numericFields.map(f => ({ value: f.path, label: fieldLabel(f) }))]}
                              className="w-full"
                            />
                          </div>
                        )}
                      </div>
                      <label className="flex items-center gap-1.5 cursor-pointer">
                        <input type="checkbox" checked={pieDonut} onChange={e => setPieDonut(e.target.checked)} />
                        <span>{zh ? '环图样式' : 'Donut style'}</span>
                      </label>
                    </div>
                  )}

                  {chartKind === 'histogram' && (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">{zh ? '数值字段' : 'Numeric field'}</label>
                        <Select
                          mono
                          value={yPath}
                          onValueChange={setYPath}
                          options={[{ value: '', label: zh ? '选择数值字段…' : 'Select numeric field…' }, ...numericFields.map(f => ({ value: f.path, label: f.key }))]}
                          className="w-full"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">{zh ? '分箱数（2–100）' : 'Bins (optional, 2–100)'}</label>
                        <Input type="number" min={2} max={100} value={histBins} onChange={e => setHistBins(e.target.value)} placeholder={t('metrics.auto')} />
                      </div>
                    </div>
                  )}

                  {chartKind === 'boxplot' && (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">{zh ? '指标' : 'Metric'}</label>
                        <Select
                          mono
                          value={yPath}
                          onValueChange={setYPath}
                          options={[{ value: '', label: zh ? '选择数值字段…' : 'Select numeric field…' }, ...numericFields.map(f => ({ value: f.path, label: f.key }))]}
                          className="w-full"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">{zh ? '分组（可选）' : 'Group by (optional)'}</label>
                        <Select
                          mono
                          value={groupBy}
                          onValueChange={setGroupBy}
                          options={[
                            { value: '', label: zh ? '全部已选实验' : 'All selected runs' },
                            { value: 'status', label: t('runs.fieldStatus') },
                            { value: 'groups', label: t('runs.fieldGroup') },
                            ...runFields.map(f => ({ value: f.path, label: fieldLabel(f) })),
                          ]}
                          className="w-full"
                        />
                      </div>
                    </div>
                  )}

                  {chartKind === 'heatmap' && (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">{zh ? 'X 字段' : 'X field'}</label>
                        <Select
                          mono
                          value={xPath}
                          onValueChange={setXPath}
                          options={[{ value: '', label: zh ? '选择字段…' : 'Select field…' }, ...runFields.map(f => ({ value: f.path, label: fieldLabel(f) }))]}
                          className="w-full"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">{zh ? 'Y 字段' : 'Y field'}</label>
                        <Select
                          mono
                          value={yPath}
                          onValueChange={setYPath}
                          options={[{ value: '', label: zh ? '选择字段…' : 'Select field…' }, ...runFields.map(f => ({ value: f.path, label: fieldLabel(f) }))]}
                          className="w-full"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">{zh ? '数值指标' : 'Value metric'}</label>
                        <Select
                          mono
                          value={colorPath}
                          onValueChange={setColorPath}
                          options={[{ value: '', label: zh ? '选择指标…' : 'Select metric…' }, ...numericFields.map(f => ({ value: f.path, label: fieldLabel(f) }))]}
                          className="w-full"
                        />
                      </div>
                    </div>
                  )}

                  {chartKind === 'radar' && (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <label className="font-medium text-[var(--ink-secondary)]">
                          {zh ? `指标 (${radarMetrics.size}，至少 3 项)` : `Metrics (${radarMetrics.size}, min 3)`}
                        </label>
                        <label className="flex items-center gap-1.5 cursor-pointer text-[var(--ink-muted)]">
                          <input type="checkbox" checked={radarNormalize} onChange={e => setRadarNormalize(e.target.checked)} />
                          <span>{zh ? '归一化 0–100%' : 'Normalize 0–100%'}</span>
                        </label>
                      </div>
                      <div className="max-h-48 space-y-1 overflow-y-auto rounded-lg border border-[var(--border-subtle)] p-2">
                        {numericFields.slice(0, 80).map(f => (
                          <label key={f.path} className="flex items-center gap-2 rounded px-1.5 py-1 hover:bg-[var(--bg-hover)] cursor-pointer">
                            <input
                              type="checkbox"
                              checked={radarMetrics.has(f.path)}
                              onChange={e => {
                                setRadarMetrics(prev => {
                                  const next = new Set(prev);
                                  if (e.target.checked) next.add(f.path);
                                  else next.delete(f.path);
                                  return next;
                                });
                              }}
                            />
                            <span className="truncate font-mono-num">{fieldLabel(f)}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}

                  {chartKind === 'importance' && (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">{zh ? '目标指标' : 'Target metric'}</label>
                        <Select
                          mono
                          value={yPath}
                          onValueChange={setYPath}
                          options={[{ value: '', label: zh ? '选择指标…' : 'Select metric…' }, ...numericFields.map(f => ({ value: f.path, label: fieldLabel(f) }))]}
                          className="w-full"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">{zh ? '相关性方法' : 'Method'}</label>
                        <Select
                          value={impMethod}
                          onValueChange={v => setImpMethod(v as 'pearson' | 'spearman')}
                          options={[
                            { value: 'pearson', label: 'Pearson r' },
                            { value: 'spearman', label: 'Spearman ρ' },
                          ]}
                          className="w-full"
                        />
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-6 py-3">
            <div>
              {isEditingLogged && onResetLoggedPanel && mode?.kind === 'edit-logged' && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    onResetLoggedPanel(mode.metricKey);
                    onClose();
                  }}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>{t('metrics.resetDefaults')}</span>
                </Button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Button type="button" variant="ghost" onClick={onClose}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={!canSubmit}>
                {isCreateMode ? t('common.add') : t('metrics.applySettings')}
              </Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const NEW_SECTION_OPTION = '\u0000new-section';

/** Section chooser styled like the other editor selects; the last option switches to typing a new section name. */
function SectionPicker({
  value,
  onChange,
  sections,
  placeholder,
  newLabel,
}: {
  value: string;
  onChange: (next: string) => void;
  sections: string[];
  placeholder: string;
  newLabel: string;
}) {
  const { t } = useI18n();
  const [creating, setCreating] = useState(() => value.trim() !== '' && !sections.includes(value));
  if (creating || sections.length === 0) {
    return (
      <div className="relative">
        <Input
          autoFocus={creating}
          value={value}
          onChange={e => onChange(e.target.value)}
          placeholder={placeholder}
          maxLength={200}
          className={cn(sections.length > 0 && 'pr-8')}
        />
        {sections.length > 0 && (
          <button
            type="button"
            onClick={() => {
              setCreating(false);
              onChange(sections[0] ?? '');
            }}
            title={t('common.cancel')}
            aria-label={t('common.cancel')}
            className="absolute right-1.5 top-1/2 inline-flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
          >
            <X className="h-3 w-3" />
          </button>
        )}
      </div>
    );
  }
  return (
    <Select
      value={sections.includes(value) ? value : (sections[0] ?? '')}
      onValueChange={next => {
        if (next === NEW_SECTION_OPTION) {
          setCreating(true);
          onChange('');
        } else {
          onChange(next);
        }
      }}
      options={[...sections.map(sec => ({ value: sec, label: sec })), { value: NEW_SECTION_OPTION, label: `+ ${newLabel}…` }]}
      className="w-full text-sm"
    />
  );
}
