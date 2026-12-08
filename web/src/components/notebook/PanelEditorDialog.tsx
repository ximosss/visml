import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AreaChart,
  Layers,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import type { Api, LayoutPanel, Metric, MetricPoint, Run, XAxis } from '../../lib/api';
import type {
  ChartFontSize,
  ChartStyle,
  GroupAggMode,
  LegendPosition,
  PanelGroupAggMode,
  PointAggregationMethod,
  SmoothMethod,
} from '../../lib/extendedTypes';
import { cn } from '../../lib/cn';
import { runColor } from '../../lib/colors';
import { useI18n } from '../../lib/i18n';
import {
  alignMetricXYSeries,
  applyPointSampling,
  applySeriesSmoothing,
  computeAggregatedBandPoints,
  extractRunColumns,
  type CustomVizPanel,
} from '../../lib/panelBank';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../ui/dialog';
import { Input } from '../ui/input';
import { Select } from '../ui/select';
import { Slider } from '../ui/slider';
import { NotebookChart, type NotebookBandSeries, type NotebookSeries } from './NotebookChart';
import {
  BarPanelChart,
  BoxPlotPanelChart,
  HeatmapPanelChart,
  HistogramPanelChart,
  ImportancePanelChart,
  ParallelCoordsChart,
  PiePanelChart,
  RadarPanelChart,
  ScatterPanelChart,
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
  ignoreOutliers: boolean;
  pointAggregation: PointAggregationMethod;
  maxRuns: number;
  useGrouping: boolean;
  groupAgg: GroupAggMode;
  showLegend: boolean;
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

type LineEditorTab = 'data' | 'grouping' | 'display';

function parseOptNum(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function prettyKey(key: string): string {
  const slash = key.indexOf('/');
  return slash > 0 && slash < key.length - 1 ? key.slice(slash + 1) : key;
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
  const numericFields = useMemo(() => runFields.filter(f => f.numeric), [runFields]);
  const categoricalFields = useMemo(() => runFields.filter(f => !f.numeric), [runFields]);

  // Chart kind & line editor tab
  const [chartKind, setChartKind] = useState<EditorChartKind>('line');
  const [lineTab, setLineTab] = useState<LineEditorTab>('data');

  // Shared metadata
  const [title, setTitle] = useState('');
  const [section, setSection] = useState('');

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
  const [logY, setLogY] = useState(false);

  const [smoothOverride, setSmoothOverride] = useState<number | undefined>(undefined);
  const [smoothMethodOverride, setSmoothMethodOverride] = useState<SmoothMethod | undefined>(undefined);
  const [chartStyle, setChartStyle] = useState<ChartStyle>('line');
  const [outliersOverride, setOutliersOverride] = useState<boolean | undefined>(undefined);
  const [maxRunsOverride, setMaxRunsOverride] = useState<number | undefined>(undefined);
  const [groupAggOverride, setGroupAggOverride] = useState<PanelGroupAggMode | undefined>(undefined);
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
  const [previewLoading, setPreviewLoading] = useState(false);

  // Hydrate form state whenever dialog opens with a new mode
  useEffect(() => {
    if (!open || !mode) return;
    setLineTab('data');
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
      setLogY(false);
      setSmoothOverride(undefined);
      setSmoothMethodOverride(undefined);
      setChartStyle('line');
      setOutliersOverride(undefined);
      setMaxRunsOverride(undefined);
      setGroupAggOverride(undefined);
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
      setTitle(p?.title ?? (mode.kind === 'edit-logged' ? prettyKey(mode.metricKey) : ''));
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
      setLogY(p?.log_y ?? false);
      setSmoothOverride(p?.smooth);
      setSmoothMethodOverride(p?.smooth_method);
      setChartStyle(p?.chart_style ?? 'line');
      setOutliersOverride(p?.ignore_outliers);
      setMaxRunsOverride(p?.max_runs);
      setGroupAggOverride(p?.group_agg);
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
      setLogY(false);
      setShowTrendline(true);
      switch (vp.kind) {
        case 'scatter':
          setXPath(vp.xPath);
          setYPath(vp.yPath);
          setColorPath(vp.colorPath ?? '');
          setSizePath(vp.sizePath ?? '');
          setLogX(vp.logX ?? false);
          setLogY(vp.logY ?? false);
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

  const activeXMetric = xAxisChoice.startsWith('metric:') ? xAxisChoice.slice(7) : '';
  const activeAxis: XAxis = activeXMetric
    ? 'step'
    : ((xAxisChoice || defaults.xAxis) as XAxis);
  const previewRunIdsKey = useMemo(
    () => runs.slice(0, Math.min(runs.length, maxRunsOverride ?? defaults.maxRuns)).map(r => r.id).join(','),
    [runs, maxRunsOverride, defaults.maxRuns],
  );
  const previewMetricKeysKey = useMemo(() => {
    const set = new Set<string>(yKeys);
    if (activeXMetric) set.add(activeXMetric);
    return [...set].sort().join(',');
  }, [yKeys, activeXMetric]);

  // Fetch raw metric data for live preview whenever Y metrics, X axis, or runs change
  useEffect(() => {
    if (!open || chartKind !== 'line') return;
    const runIds = previewRunIdsKey ? previewRunIdsKey.split(',') : [];
    const keys = previewMetricKeysKey ? previewMetricKeysKey.split(',') : [];
    if (runIds.length === 0 || keys.length === 0) {
      setPreviewRawByKey(new Map());
      return;
    }
    const ctrl = new AbortController();
    setPreviewLoading(true);
    api
      .query(
        projectId,
        {
          run_ids: runIds,
          metric_keys: keys.slice(0, 50),
          x_axis: activeAxis,
          max_points: defaults.pointAggregation === 'full' ? 1200 : 500,
          smooth: 0,
        },
        ctrl.signal,
      )
      .then(res => {
        if (ctrl.signal.aborted) return;
        const map = new Map<string, { run_id: string; points: MetricPoint[] }[]>();
        for (const s of res.series) {
          const arr = map.get(s.metric_key) ?? [];
          arr.push({ run_id: s.run_id, points: s.points });
          map.set(s.metric_key, arr);
        }
        setPreviewRawByKey(map);
      })
      .catch(() => {
        // Keep last preview on transient error
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setPreviewLoading(false);
      });
    return () => ctrl.abort();
  }, [open, chartKind, api, projectId, previewRunIdsKey, previewMetricKeysKey, activeAxis, defaults.pointAggregation]);

  // Build live preview NotebookChart series & bands
  const effectiveSmooth = smoothOverride ?? defaults.smoothing;
  const effectiveSmoothMethod = smoothMethodOverride ?? defaults.smoothMethod;
  const effectiveOutliers = outliersOverride ?? defaults.ignoreOutliers;
  const effectiveMaxRuns = maxRunsOverride ?? defaults.maxRuns;
  const effectiveShowLegend = showLegendOverride ?? (yKeys.length > 1 || defaults.showLegend);
  const effectiveGroupAgg: PanelGroupAggMode =
    groupAggOverride ?? (defaults.useGrouping ? defaults.groupAgg : 'none');

  const { previewSeries, previewBands } = useMemo(() => {
    const allowedRunIds = new Set(runs.slice(0, effectiveMaxRuns).map(r => r.id));
    const xByRun = new Map<string, MetricPoint[]>();
    if (activeXMetric) {
      for (const s of previewRawByKey.get(activeXMetric) ?? []) {
        xByRun.set(s.run_id, s.points);
      }
    }

    const builtSeries: NotebookSeries[] = [];
    const bands: NotebookBandSeries[] = [];
    const metricPalette = ['#2563eb', '#d97706', '#0d9488', '#7c3aed', '#dc2626', '#0284c7', '#16a34a', '#db2777'];

    yKeys.forEach((mk, mIdx) => {
      const rawList = (previewRawByKey.get(mk) ?? []).filter(s => allowedRunIds.has(s.run_id));
      const perRunPoints: { runId: string; points: MetricPoint[] }[] = [];

      for (const s of rawList) {
        let pts = activeXMetric
          ? alignMetricXYSeries(xByRun.get(s.run_id) ?? [], s.points)
          : s.points;
        pts = applyPointSampling(pts, defaults.pointAggregation);
        if (effectiveSmooth > 0) {
          pts = applySeriesSmoothing(pts, effectiveSmooth, effectiveSmoothMethod);
        }
        if (pts.length > 0) perRunPoints.push({ runId: s.run_id, points: pts });
      }

      if (effectiveGroupAgg !== 'none' && perRunPoints.length >= 2) {
        const aggPts = computeAggregatedBandPoints(
          perRunPoints.map(p => p.points),
          effectiveGroupAgg,
        );
        if (aggPts.length > 0) {
          bands.push({
            label: `${prettyKey(mk)} (${effectiveGroupAgg}, n=${perRunPoints.length})`,
            color: metricPalette[mIdx % metricPalette.length],
            points: aggPts,
          });
        }
      } else {
        for (const item of perRunPoints) {
          const color =
            colorByMetric && yKeys.length > 1
              ? metricPalette[mIdx % metricPalette.length]
              : (runColorMap.get(item.runId) ?? runColor(`${item.runId}-${mIdx}`, mIdx));
          builtSeries.push({
            runId: `${item.runId}:${mk}`,
            label:
              yKeys.length > 1
                ? `${runLabelMap.get(item.runId) ?? item.runId} · ${prettyKey(mk)}`
                : (runLabelMap.get(item.runId) ?? item.runId),
            color,
            points: item.points,
            dashed: !colorByMetric && yKeys.length > 1 && mIdx > 0,
          });
        }
      }
    });

    return { previewSeries: builtSeries, previewBands: bands };
  }, [
    runs,
    effectiveMaxRuns,
    activeXMetric,
    previewRawByKey,
    yKeys,
    defaults.pointAggregation,
    effectiveSmooth,
    effectiveSmoothMethod,
    effectiveGroupAgg,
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
          logY,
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
    logY,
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

  function renderVizPreview(vp: CustomVizPanel) {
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
            height={300}
            theme={theme}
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
            height={300}
            theme={theme}
          />
        );
      case 'parallel':
        return (
          <ParallelCoordsChart
            runs={runs}
            dimensions={vp.dimensions}
            colorPath={vp.colorPath}
            height={300}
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
            height={300}
            theme={theme}
          />
        );
      case 'histogram':
        return (
          <HistogramPanelChart
            runs={runs}
            valuePath={vp.valuePath}
            bins={vp.bins}
            height={300}
            theme={theme}
          />
        );
      case 'boxplot':
        return (
          <BoxPlotPanelChart
            runs={runs}
            valuePath={vp.valuePath}
            groupBy={vp.groupBy}
            height={300}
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
            height={300}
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
            height={300}
            theme={theme}
          />
        );
      case 'importance':
        return (
          <ImportancePanelChart
            runs={runs}
            targetPath={vp.targetPath}
            method={vp.method}
            height={300}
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
      const panel: LayoutPanel = {
        id: existingId ?? crypto.randomUUID(),
        metric_keys: yKeys,
        ...(title.trim() && (isCustom || title.trim() !== prettyKey(yKeys[0])) ? { title: title.trim() } : isCustom ? { title: defaultTitle } : {}),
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
        ...(logY ? { log_y: true } : {}),
        ...(smoothOverride !== undefined ? { smooth: smoothOverride } : {}),
        ...(smoothMethodOverride !== undefined ? { smooth_method: smoothMethodOverride } : {}),
        ...(chartStyle !== 'line' ? { chart_style: chartStyle } : {}),
        ...(outliersOverride !== undefined ? { ignore_outliers: outliersOverride } : {}),
        ...(maxRunsOverride !== undefined ? { max_runs: maxRunsOverride } : {}),
        ...(groupAggOverride !== undefined ? { group_agg: groupAggOverride } : {}),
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
    title.trim() ||
    (chartKind === 'line'
      ? (yKeys.length > 0 ? yKeys.map(prettyKey).join(', ') : (zh ? '折线图预览' : 'Line Plot Preview'))
      : (draftVizPanel?.title ?? (zh ? '图表预览' : 'Chart Preview')));

  const resolvedXLabel =
    xLabel.trim() || (activeXMetric ? prettyKey(activeXMetric) : activeAxis === 'defined' ? 'step' : activeAxis);

  const isEditingLogged = mode?.kind === 'edit-logged';
  const isCreateMode = mode?.kind === 'create';

  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
      <DialogContent className="max-w-5xl gap-0 overflow-hidden p-0">
        <DialogHeader className="border-b border-[var(--border-subtle)] px-6 py-4">
          <div className="flex flex-wrap items-center justify-between gap-3 pr-6">
            <DialogTitle className="text-base">
              {isCreateMode ? t('metrics.addPanelTitle') : t('metrics.editPanelTitle')}
            </DialogTitle>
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
        </DialogHeader>

        <form onSubmit={handleSubmit} className="flex flex-col">
          <div className="grid max-h-[72vh] grid-cols-1 divide-y divide-[var(--border-subtle)] overflow-y-auto md:grid-cols-12 md:divide-x md:divide-y-0">
            {/* LEFT: Live Interactive Chart Preview */}
            <div className="flex flex-col justify-center bg-[var(--bg-canvas)]/50 p-5 md:col-span-6">
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 shadow-xs">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="truncate text-sm font-medium text-[var(--ink-primary)]">{previewTitle}</span>
                  {previewLoading && (
                    <span className="text-[11px] text-[var(--ink-muted)]">{t('metrics.syncing')}</span>
                  )}
                </div>

                {chartKind === 'line' ? (
                  yKeys.length === 0 ? (
                    <div className="flex h-[300px] items-center justify-center rounded-lg border border-dashed border-[var(--border-subtle)] text-xs text-[var(--ink-muted)]">
                      {zh ? '请在右侧选择至少一个 Y 轴指标' : 'Select at least one Y-axis metric on the right'}
                    </div>
                  ) : (
                    <NotebookChart
                      series={previewSeries}
                      bandSeries={previewBands}
                      height={290}
                      theme={theme}
                      logX={logX}
                      logY={logY}
                      ignoreOutliers={effectiveOutliers}
                      xMin={parseOptNum(xMin)}
                      xMax={parseOptNum(xMax)}
                      yMin={parseOptNum(yMin)}
                      yMax={parseOptNum(yMax)}
                      chartStyle={chartStyle}
                      showLegend={effectiveShowLegend}
                      legendPosition={legendPosition}
                      fontSize={fontSize}
                      xLabel={resolvedXLabel}
                      yLabel={yLabel.trim() || undefined}
                    />
                  )
                ) : draftVizPanel ? (
                  renderVizPreview(draftVizPanel)
                ) : (
                  <div className="flex h-[300px] items-center justify-center rounded-lg border border-dashed border-[var(--border-subtle)] text-xs text-[var(--ink-muted)]">
                    {zh ? '请在右侧补全图表字段以预览' : 'Complete the fields on the right to preview'}
                  </div>
                )}
              </div>
            </div>

            {/* RIGHT: Tabbed Configuration Panel */}
            <div className="flex flex-col md:col-span-6">
              {chartKind === 'line' ? (
                <>
                  {/* W&B-style underline tabs: Data | Grouping | Display */}
                  <div className="flex border-b border-[var(--border-subtle)] px-5 text-xs">
                    {([
                      ['data', zh ? '数据 (Data)' : 'Data'],
                      ['grouping', zh ? '聚合 (Grouping)' : 'Grouping'],
                      ['display', zh ? '显示 (Display)' : 'Display'],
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

                  <div className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
                    {lineTab === 'data' && (
                      <>
                        {/* Chart title & Section */}
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <div className="space-y-1">
                            <label className="font-medium text-[var(--ink-secondary)]">{t('metrics.panelTitle')}</label>
                            <Input
                              value={title}
                              onChange={e => setTitle(e.target.value)}
                              placeholder={yKeys.map(prettyKey).join(', ') || (zh ? '自动标题' : 'Auto title')}
                              maxLength={500}
                            />
                          </div>
                          <div className="space-y-1">
                            <label className="font-medium text-[var(--ink-secondary)]">{t('metrics.moveToSection')}</label>
                            <Input
                              value={section}
                              list="panel-editor-sections"
                              onChange={e => setSection(e.target.value)}
                              placeholder={allSectionNames[0] ?? defaultCustomSection}
                              className="font-mono-num text-xs"
                            />
                            <datalist id="panel-editor-sections">
                              {allSectionNames.map(sec => <option key={sec} value={sec} />)}
                            </datalist>
                          </div>
                        </div>

                        {/* X Axis block */}
                        <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/40 p-3">
                          <div className="flex items-center justify-between gap-2">
                            <label className="font-medium text-[var(--ink-primary)]">{t('metrics.xAxis')}</label>
                            <div className="flex flex-1 items-center gap-1.5 pl-4">
                              <Select
                                mono
                                value={xAxisChoice}
                                onValueChange={setXAxisChoice}
                                options={[
                                  { value: '', label: `${t('metrics.followWorkspace')} (${defaults.xAxis})` },
                                  { value: 'defined', label: `Axis: ${t('metrics.axis.defined')}` },
                                  { value: 'step', label: `Axis: ${t('metrics.axis.step')}` },
                                  { value: 'record', label: `Axis: ${t('metrics.axis.record')}` },
                                  { value: 'timestamp', label: `Axis: ${t('metrics.axis.timestamp')}` },
                                  ...numericMetrics.map(m => ({ value: `metric:${m.key}`, label: `# ${m.key}` })),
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

                          <div className="ml-2 space-y-2 border-l-2 border-[var(--border-subtle)] pl-3">
                            <div className="flex items-center gap-2">
                              <span className="w-12 shrink-0 text-[var(--ink-muted)]">Range</span>
                              <Input
                                value={xMin}
                                onChange={e => setXMin(e.target.value)}
                                placeholder="min"
                                className="h-7 font-mono-num text-xs"
                              />
                              <Input
                                value={xMax}
                                onChange={e => setXMax(e.target.value)}
                                placeholder="max"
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
                                log
                              </button>
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="w-12 shrink-0 text-[var(--ink-muted)]">Label</span>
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

                        {/* Y Axis block (W&B multi-chip combobox + regex button) */}
                        <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/40 p-3">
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

                          {/* Selected Y metric chips */}
                          <div className="flex flex-wrap gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                            {yKeys.map(k => (
                              <span
                                key={k}
                                className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-soft)] px-2 py-0.5 font-mono-num text-[11px] text-[var(--accent)]"
                              >
                                <span className="max-w-[220px] truncate">{k}</span>
                                <button
                                  type="button"
                                  onClick={() => removeYMetric(k)}
                                  className="hover:opacity-75 cursor-pointer"
                                  aria-label={`Remove ${k}`}
                                >
                                  <X className="h-3 w-3" />
                                </button>
                              </span>
                            ))}
                            <div className="relative flex min-w-[140px] flex-1 items-center gap-1">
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
                            <div className="max-h-36 overflow-y-auto rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-1 shadow-xs">
                              <div className="mb-1 flex items-center justify-between px-2 py-0.5 text-[10px] text-[var(--ink-muted)]">
                                <span>{filteredYMetrics.length} metrics</span>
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
                                      'flex w-full items-center justify-between rounded-md px-2 py-1 text-left font-mono-num text-[11px] cursor-pointer',
                                      picked
                                        ? 'bg-[var(--accent-soft)] text-[var(--accent)] font-medium'
                                        : 'text-[var(--ink-primary)] hover:bg-[var(--bg-hover)]',
                                    )}
                                  >
                                    <span className="truncate"># {m.key}</span>
                                    {picked && <span className="text-[10px]">✓</span>}
                                  </button>
                                );
                              })}
                            </div>
                          )}

                          <div className="ml-2 space-y-2 border-l-2 border-[var(--border-subtle)] pl-3">
                            <div className="flex items-center gap-2">
                              <span className="w-12 shrink-0 text-[var(--ink-muted)]">Range</span>
                              <Input
                                value={yMin}
                                onChange={e => setYMin(e.target.value)}
                                placeholder="min"
                                className="h-7 font-mono-num text-xs"
                              />
                              <Input
                                value={yMax}
                                onChange={e => setYMax(e.target.value)}
                                placeholder="max"
                                className="h-7 font-mono-num text-xs"
                              />
                              <button
                                type="button"
                                onClick={() => setLogY(v => !v)}
                                title={t('metrics.logY')}
                                className={cn(
                                  'inline-flex h-7 shrink-0 items-center rounded-md border px-2 font-mono-num text-[11px] font-medium transition-colors cursor-pointer',
                                  logY
                                    ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                                    : 'border-[var(--border-subtle)] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]',
                                )}
                              >
                                log
                              </button>
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="w-12 shrink-0 text-[var(--ink-muted)]">Label</span>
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

                    {lineTab === 'grouping' && (
                      <div className="space-y-5">
                        <div className="flex items-center justify-between gap-4">
                          <div>
                            <div className="font-medium text-[var(--ink-primary)]">{t('metrics.useGrouping')}</div>
                            <div className="text-[11px] text-[var(--ink-muted)]">
                              {zh ? '将多条实验曲线按 X 轴对齐聚合，并展示包络区间' : 'Align and aggregate selected runs into a summary line with range envelope'}
                            </div>
                          </div>
                          <ToggleSwitch
                            checked={effectiveGroupAgg !== 'none'}
                            onChange={on => setGroupAggOverride(on ? defaults.groupAgg : 'none')}
                            label={t('metrics.useGrouping')}
                          />
                        </div>

                        {effectiveGroupAgg !== 'none' && (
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

                        {/* Chart Style: Line | Area | Stacked area */}
                        <div className="flex items-center justify-between gap-4 border-t border-[var(--border-subtle)] pt-3">
                          <span className="font-medium text-[var(--ink-primary)]">{zh ? '图表样式' : 'Chart type'}</span>
                          <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-0.5">
                            {([
                              ['line', Activity, zh ? '折线' : 'Line'],
                              ['area', AreaChart, zh ? '面积' : 'Area'],
                              ['stacked_area', Layers, zh ? '堆叠' : 'Stacked'],
                            ] as const).map(([id, Icon, label]) => (
                              <button
                                key={id}
                                type="button"
                                onClick={() => setChartStyle(id)}
                                title={label}
                                className={cn(
                                  'inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer',
                                  chartStyle === id
                                    ? 'bg-[var(--accent)] text-white shadow-xs'
                                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                                )}
                              >
                                <Icon className="h-3.5 w-3.5" />
                                <span>{label}</span>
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
                              {(['small', 'medium', 'large', 'auto'] as const).map(sz => (
                                <button
                                  key={sz}
                                  type="button"
                                  onClick={() => setFontSize(sz)}
                                  className={cn(
                                    'rounded-md px-2.5 py-1 text-xs capitalize transition-colors cursor-pointer',
                                    fontSize === sz
                                      ? 'bg-[var(--accent)] text-white shadow-xs'
                                      : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                                  )}
                                >
                                  {sz}
                                </button>
                              ))}
                            </div>
                          </div>

                          <div className="flex items-center justify-between gap-4">
                            <span className="font-medium text-[var(--ink-secondary)]">{zh ? '图例位置' : 'Legend position'}</span>
                            <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-0.5">
                              {([
                                ['north', zh ? '上' : 'North'],
                                ['south', zh ? '下' : 'South'],
                                ['east', zh ? '右' : 'East'],
                                ['west', zh ? '左' : 'West'],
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
                            <div>
                              <div className="font-medium text-[var(--ink-primary)]">{zh ? '按指标着色' : 'Color metrics'}</div>
                              <div className="text-[11px] text-[var(--ink-muted)]">
                                {zh ? '多 Y 指标时，为不同指标分配不同颜色' : 'Assign distinct colors per Y metric when overlaying multiple metrics'}
                              </div>
                            </div>
                            <ToggleSwitch
                              checked={colorByMetric}
                              onChange={setColorByMetric}
                              label="Color metrics"
                            />
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </>
              ) : (
                /* Analysis Viz Form (Bar, Scatter, Parallel, Pie, Histogram, BoxPlot, Heatmap, Radar, Importance) */
                <div className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label className="font-medium text-[var(--ink-secondary)]">{t('metrics.panelTitle')}</label>
                      <Input value={title} onChange={e => setTitle(e.target.value)} placeholder="Auto title" maxLength={500} />
                    </div>
                    <div className="space-y-1">
                      <label className="font-medium text-[var(--ink-secondary)]">{t('metrics.moveToSection')}</label>
                      <Input
                        value={section}
                        list="panel-editor-sections-viz"
                        onChange={e => setSection(e.target.value)}
                        placeholder={allSectionNames[0] ?? defaultCustomSection}
                        className="font-mono-num text-xs"
                      />
                      <datalist id="panel-editor-sections-viz">
                        {allSectionNames.map(sec => <option key={sec} value={sec} />)}
                      </datalist>
                    </div>
                  </div>

                  {chartKind === 'bar' && (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">Metric</label>
                        <Select
                          mono
                          value={yPath}
                          onValueChange={setYPath}
                          options={[{ value: '', label: 'Select metric…' }, ...numericFields.map(f => ({ value: f.path, label: f.path }))]}
                          className="w-full"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">Group by (optional)</label>
                        <Select
                          mono
                          value={groupBy}
                          onValueChange={setGroupBy}
                          options={[
                            { value: '', label: 'None (per run)' },
                            { value: 'status', label: 'status' },
                            { value: 'groups', label: 'groups' },
                            ...runFields.map(f => ({ value: f.path, label: f.path })),
                          ]}
                          className="w-full"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">Orientation</label>
                        <Select
                          value={orientation}
                          onValueChange={v => setOrientation(v as 'horizontal' | 'vertical')}
                          options={[
                            { value: 'horizontal', label: 'Horizontal' },
                            { value: 'vertical', label: 'Vertical' },
                          ]}
                          className="w-full"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">Sort</label>
                        <Select
                          value={sortOrder}
                          onValueChange={v => setSortOrder(v as 'desc' | 'asc' | 'none')}
                          options={[
                            { value: 'desc', label: 'Descending' },
                            { value: 'asc', label: 'Ascending' },
                            { value: 'none', label: 'Original order' },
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
                          <label className="font-medium text-[var(--ink-secondary)]">X axis</label>
                          <Select
                            mono
                            value={xPath}
                            onValueChange={setXPath}
                            options={[{ value: '', label: 'Select numeric field…' }, ...numericFields.map(f => ({ value: f.path, label: f.path }))]}
                            className="w-full"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="font-medium text-[var(--ink-secondary)]">Y axis</label>
                          <Select
                            mono
                            value={yPath}
                            onValueChange={setYPath}
                            options={[{ value: '', label: 'Select numeric field…' }, ...numericFields.map(f => ({ value: f.path, label: f.path }))]}
                            className="w-full"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="font-medium text-[var(--ink-secondary)]">Color by (optional)</label>
                          <Select
                            mono
                            value={colorPath}
                            onValueChange={setColorPath}
                            options={[
                              { value: '', label: 'Run color' },
                              { value: 'status', label: 'status' },
                              ...runFields.map(f => ({ value: f.path, label: f.path })),
                            ]}
                            className="w-full"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="font-medium text-[var(--ink-secondary)]">Point size (optional)</label>
                          <Select
                            mono
                            value={sizePath}
                            onValueChange={setSizePath}
                            options={[{ value: '', label: 'Uniform' }, ...numericFields.map(f => ({ value: f.path, label: f.path }))]}
                            className="w-full"
                          />
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-4">
                        <label className="flex items-center gap-1.5 cursor-pointer">
                          <input type="checkbox" checked={showTrendline} onChange={e => setShowTrendline(e.target.checked)} />
                          <span>Trendline & r / ρ</span>
                        </label>
                        <label className="flex items-center gap-1.5 cursor-pointer">
                          <input type="checkbox" checked={logX} onChange={e => setLogX(e.target.checked)} />
                          <span>Log X</span>
                        </label>
                        <label className="flex items-center gap-1.5 cursor-pointer">
                          <input type="checkbox" checked={logY} onChange={e => setLogY(e.target.checked)} />
                          <span>Log Y</span>
                        </label>
                      </div>
                    </div>
                  )}

                  {chartKind === 'parallel' && (
                    <div className="space-y-3">
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">Dimensions ({parallelDims.size}, min 2)</label>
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
                              <span className="truncate font-mono-num">{f.path}</span>
                            </label>
                          ))}
                        </div>
                      </div>
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">Color dimension</label>
                        <Select
                          mono
                          value={parallelColor}
                          onValueChange={setParallelColor}
                          options={[{ value: '', label: 'Last dimension' }, ...numericFields.map(f => ({ value: f.path, label: f.path }))]}
                          className="w-full"
                        />
                      </div>
                    </div>
                  )}

                  {chartKind === 'pie' && (
                    <div className="space-y-3">
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div className="space-y-1">
                          <label className="font-medium text-[var(--ink-secondary)]">Mode</label>
                          <Select
                            value={pieMode}
                            onValueChange={v => setPieMode(v as 'count' | 'metric')}
                            options={[
                              { value: 'count', label: 'Run count by category' },
                              { value: 'metric', label: 'Metric share across runs' },
                            ]}
                            className="w-full"
                          />
                        </div>
                        {pieMode === 'count' ? (
                          <div className="space-y-1">
                            <label className="font-medium text-[var(--ink-secondary)]">Category field</label>
                            <Select
                              mono
                              value={groupBy}
                              onValueChange={setGroupBy}
                              options={[
                                { value: 'status', label: 'status' },
                                { value: 'groups', label: 'groups' },
                                ...categoricalFields.map(f => ({ value: f.path, label: f.path })),
                                ...numericFields.map(f => ({ value: f.path, label: f.path })),
                              ]}
                              className="w-full"
                            />
                          </div>
                        ) : (
                          <div className="space-y-1">
                            <label className="font-medium text-[var(--ink-secondary)]">Metric</label>
                            <Select
                              mono
                              value={yPath}
                              onValueChange={setYPath}
                              options={[{ value: '', label: 'Select metric…' }, ...numericFields.map(f => ({ value: f.path, label: f.path }))]}
                              className="w-full"
                            />
                          </div>
                        )}
                      </div>
                      <label className="flex items-center gap-1.5 cursor-pointer">
                        <input type="checkbox" checked={pieDonut} onChange={e => setPieDonut(e.target.checked)} />
                        <span>Donut style</span>
                      </label>
                    </div>
                  )}

                  {chartKind === 'histogram' && (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">Numeric field</label>
                        <Select
                          mono
                          value={yPath}
                          onValueChange={setYPath}
                          options={[{ value: '', label: 'Select numeric field…' }, ...numericFields.map(f => ({ value: f.path, label: f.path }))]}
                          className="w-full"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">Bins (optional, 2–100)</label>
                        <Input type="number" min={2} max={100} value={histBins} onChange={e => setHistBins(e.target.value)} placeholder="Auto" />
                      </div>
                    </div>
                  )}

                  {chartKind === 'boxplot' && (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">Metric</label>
                        <Select
                          mono
                          value={yPath}
                          onValueChange={setYPath}
                          options={[{ value: '', label: 'Select numeric field…' }, ...numericFields.map(f => ({ value: f.path, label: f.path }))]}
                          className="w-full"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">Group by (optional)</label>
                        <Select
                          mono
                          value={groupBy}
                          onValueChange={setGroupBy}
                          options={[
                            { value: '', label: 'All selected runs' },
                            { value: 'status', label: 'status' },
                            { value: 'groups', label: 'groups' },
                            ...runFields.map(f => ({ value: f.path, label: f.path })),
                          ]}
                          className="w-full"
                        />
                      </div>
                    </div>
                  )}

                  {chartKind === 'heatmap' && (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">X field</label>
                        <Select
                          mono
                          value={xPath}
                          onValueChange={setXPath}
                          options={[{ value: '', label: 'Select…' }, ...runFields.map(f => ({ value: f.path, label: f.path }))]}
                          className="w-full"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">Y field</label>
                        <Select
                          mono
                          value={yPath}
                          onValueChange={setYPath}
                          options={[{ value: '', label: 'Select…' }, ...runFields.map(f => ({ value: f.path, label: f.path }))]}
                          className="w-full"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">Value metric</label>
                        <Select
                          mono
                          value={colorPath}
                          onValueChange={setColorPath}
                          options={[{ value: '', label: 'Select…' }, ...numericFields.map(f => ({ value: f.path, label: f.path }))]}
                          className="w-full"
                        />
                      </div>
                    </div>
                  )}

                  {chartKind === 'radar' && (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <label className="font-medium text-[var(--ink-secondary)]">Metrics ({radarMetrics.size}, min 3)</label>
                        <label className="flex items-center gap-1.5 cursor-pointer text-[var(--ink-muted)]">
                          <input type="checkbox" checked={radarNormalize} onChange={e => setRadarNormalize(e.target.checked)} />
                          <span>Normalize 0–100%</span>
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
                            <span className="truncate font-mono-num">{f.path}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}

                  {chartKind === 'importance' && (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">Target metric</label>
                        <Select
                          mono
                          value={yPath}
                          onValueChange={setYPath}
                          options={[{ value: '', label: 'Select metric…' }, ...numericFields.map(f => ({ value: f.path, label: f.path }))]}
                          className="w-full"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="font-medium text-[var(--ink-secondary)]">Method</label>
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

          <div className="flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-6 py-3">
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
