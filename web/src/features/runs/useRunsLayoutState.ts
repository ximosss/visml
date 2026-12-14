import { useCallback, useRef, useState } from 'react';
import type { Api, JsonObject, LayoutPanel, LayoutRecord, Metric, XAxis } from '../../lib/api';
import type {
  GroupAggMode,
  GroupShadingMode,
  PointAggregationMethod,
  SmoothMethod,
  TooltipMode,
} from '../../lib/extendedTypes';
import {
  hasExplicitPanelEdits,
  notebookMetricSearch,
  notebookPanelsForSave,
  splitNotebookPanels,
} from '../../lib/notebookLayout';
import { parseSavedVizPanels, type CustomVizPanel } from '../../lib/panelBank';
import { useRunsLayout } from './useRunsLayout';
import { DEFAULT_MAX_RUNS, DEFAULT_SECTION_PAGE_SIZE } from './runsViewTypes';

export interface UseRunsLayoutStateArgs {
  api: Api;
  projectId: string;
  catalog: Metric[];
  groupsCount: number;
  initialLayout: LayoutRecord | null;
  initialLayoutLoading: boolean;
  onSyncLayout?: (record: LayoutRecord) => void;
  controlledCustomRunColors?: Record<string, string>;
  onSyncCustomRunColors?: (next: Record<string, string>) => void;
  controlledPinnedRunIds?: Set<string>;
  onSyncPinnedRunIds?: (next: Set<string>) => void;
  controlledRunGroupBy?: string;
  onSyncRunGroupBy?: (field: string) => void;
  explorerManaged?: boolean;
}

export function useRunsLayoutState({
  api,
  projectId,
  catalog,
  groupsCount,
  initialLayout,
  initialLayoutLoading,
  onSyncLayout,
  controlledCustomRunColors,
  onSyncCustomRunColors,
  controlledPinnedRunIds,
  onSyncPinnedRunIds,
  controlledRunGroupBy,
  onSyncRunGroupBy,
  explorerManaged = false,
}: UseRunsLayoutStateArgs) {
  const initialSplitRef = useRef<ReturnType<typeof splitNotebookPanels> | null | undefined>(undefined);
  if (initialSplitRef.current === undefined) {
    initialSplitRef.current = initialLayout ? splitNotebookPanels(initialLayout.payload.panels) : null;
  }
  const initPayload = initialLayout?.payload;
  const initGridCols = initPayload?.grid_cols ?? 3;

  const [search, setSearch] = useState(() => initPayload?.filter_regex ?? '');
  const [smoothing, setSmoothing] = useState(() => initPayload?.global_smooth ?? 0);
  const [smoothMethod, setSmoothMethod] = useState<SmoothMethod>(() => initPayload?.global_smooth_method ?? 'ema');
  const [xAxis, setXAxis] = useState<XAxis>(() => initPayload?.x_axis ?? 'defined');
  const [logY, setLogY] = useState(() => initPayload?.global_log_y ?? false);
  const [ignoreOutliers, setIgnoreOutliers] = useState(() => initPayload?.ignore_outliers ?? false);
  const [pointAggregation, setPointAggregation] = useState<PointAggregationMethod>(() => initPayload?.point_aggregation ?? 'full');
  const [maxRuns, setMaxRuns] = useState(() => initPayload?.max_runs ?? DEFAULT_MAX_RUNS);
  const [sectionPageSize, setSectionPageSize] = useState<6 | 8>(() => (initGridCols === 4 ? 8 : DEFAULT_SECTION_PAGE_SIZE));
  const [useGrouping, setUseGrouping] = useState(() => initPayload?.use_grouping ?? false);
  const [internalRunGroupBy, setInternalRunGroupBy] = useState(() =>
    initialLayout
      ? (initialLayout.generated && initialLayout.payload.group_by === undefined && groupsCount > 0
          ? 'groups'
          : (initialLayout.payload.group_by ?? ''))
      : '',
  );
  const runGroupBy = controlledRunGroupBy !== undefined ? controlledRunGroupBy : internalRunGroupBy;
  const setRunGroupBy = (field: string) => {
    setInternalRunGroupBy(field);
    onSyncRunGroupBy?.(field);
  };
  const [groupAgg, setGroupAgg] = useState<GroupAggMode>(() => initPayload?.group_agg ?? 'mean');
  const [groupShading, setGroupShading] = useState<GroupShadingMode>(() => initPayload?.group_shading ?? 'minmax');
  const [showLegend, setShowLegend] = useState(() => initPayload?.show_legend ?? true);
  const [syncCrosshair, setSyncCrosshair] = useState(() => initPayload?.sync_crosshair ?? false);
  const [tooltipMode, setTooltipMode] = useState<TooltipMode>(() => initPayload?.tooltip_mode ?? 'all');
  const [relativeTime, setRelativeTime] = useState(() => initPayload?.relative_time ?? true);
  const [gridCols, setGridCols] = useState<1 | 2 | 3 | 4>(() => initGridCols);
  const [internalCustomRunColors, setInternalCustomRunColors] = useState<Record<string, string>>(
    () => initPayload?.run_colors ?? {},
  );
  const customRunColors = controlledCustomRunColors ?? internalCustomRunColors;
  const [internalPinnedRunIds, setInternalPinnedRunIds] = useState<Set<string>>(
    () => new Set(initPayload?.pinned_runs ?? []),
  );
  const pinnedRunIds = controlledPinnedRunIds ?? internalPinnedRunIds;

  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(
    () => new Set(initPayload?.collapsed_sections ?? []),
  );
  const autoCollapseAppliedRef = useRef(Boolean(initialLayout && !initialLayout.generated && initialLayout.revision > 0));
  const [sectionOrder, setSectionOrder] = useState<string[]>(() => initPayload?.section_order ?? []);
  const [pinnedSections, setPinnedSections] = useState<string[]>(() => initPayload?.pinned_sections ?? []);
  const [customSectionNames, setCustomSectionNames] = useState<string[]>(() => initPayload?.custom_sections ?? []);
  const [sectionRenames, setSectionRenames] = useState<Record<string, string>>(() => initPayload?.section_renames ?? {});
  const [hiddenMetrics, setHiddenMetrics] = useState<string[]>(() => initPayload?.hidden_metrics ?? []);
  const [metricOrder, setMetricOrder] = useState<string[]>(() =>
    initialSplitRef.current ? [...initialSplitRef.current.automatic.keys()] : [],
  );
  const [summaryTableOrder, setSummaryTableOrder] = useState<string[]>(() => initPayload?.summary_table_order ?? []);
  const [tableSectionOverrides, setTableSectionOverrides] = useState<Record<string, string>>(
    () => initPayload?.table_section_overrides ?? {},
  );
  const [autoPanels, setAutoPanels] = useState<Map<string, LayoutPanel>>(
    () => initialSplitRef.current?.automatic ?? new Map(),
  );
  const [customPanels, setCustomPanels] = useState<LayoutPanel[]>(() =>
    initialSplitRef.current
      ? initialSplitRef.current.pinned
          .filter(p => p.custom || p.metric_keys.length !== 1)
          .map(p => ({ ...p, custom: true, pinned: false }))
      : [],
  );
  const [vizPanels, setVizPanels] = useState<CustomVizPanel[]>(
    () => (initPayload ? parseSavedVizPanels(initPayload.viz_panels) : []),
  );

  const groupsCountRef = useRef(groupsCount);
  groupsCountRef.current = groupsCount;
  const allSectionNamesRef = useRef<string[]>([]);

  const applyLayoutRecord = useCallback((record: LayoutRecord, draft?: LayoutRecord['payload']) => {
    const payload = draft ?? record.payload;
    const { automatic, pinned } = splitNotebookPanels(payload.panels);
    setAutoPanels(automatic);
    setMetricOrder([...automatic.keys()]);
    setCustomPanels(
      pinned
        .filter(p => p.custom || p.metric_keys.length !== 1)
        .map(p => ({ ...p, custom: true, pinned: false })),
    );
    setVizPanels(parseSavedVizPanels(payload.viz_panels));
    setCustomSectionNames(payload.custom_sections ?? []);
    setSectionRenames(payload.section_renames ?? {});
    setHiddenMetrics(payload.hidden_metrics ?? []);
    setSmoothing(payload.global_smooth ?? 0);
    setSmoothMethod(payload.global_smooth_method ?? 'ema');
    setLogY(payload.global_log_y ?? false);
    setIgnoreOutliers(payload.ignore_outliers ?? false);
    setPointAggregation(payload.point_aggregation ?? 'full');
    setMaxRuns(payload.max_runs ?? DEFAULT_MAX_RUNS);
    setUseGrouping(payload.use_grouping ?? false);
    if (!explorerManaged) {
      const loadedGroupBy = record.generated && payload.group_by === undefined && groupsCountRef.current > 0
        ? 'groups'
        : (payload.group_by ?? '');
      setInternalRunGroupBy(loadedGroupBy);
      if (payload.group_by !== undefined || !record.generated) {
        onSyncRunGroupBy?.(loadedGroupBy);
      }
    }
    setGroupAgg(payload.group_agg ?? 'mean');
    setGroupShading(payload.group_shading ?? 'minmax');
    setShowLegend(payload.show_legend ?? true);
    setSyncCrosshair(payload.sync_crosshair ?? false);
    setTooltipMode(payload.tooltip_mode ?? 'all');
    setRelativeTime(payload.relative_time ?? true);
    const loadedCols = payload.grid_cols ?? 3;
    setGridCols(loadedCols);
    setSectionPageSize(loadedCols === 4 ? 8 : 6);
    if (!explorerManaged) {
      const loadedColors = payload.run_colors ?? {};
      setInternalCustomRunColors(loadedColors);
      onSyncCustomRunColors?.(loadedColors);
      const loadedPinned = new Set(payload.pinned_runs ?? []);
      setInternalPinnedRunIds(loadedPinned);
      onSyncPinnedRunIds?.(loadedPinned);
    }
    setTableSectionOverrides(payload.table_section_overrides ?? {});
    setSummaryTableOrder(payload.summary_table_order ?? []);
    setXAxis(payload.x_axis ?? 'defined');
    if (!explorerManaged) {
      setSearch(payload.filter_regex ?? '');
    }
    setCollapsedSections(new Set(payload.collapsed_sections ?? []));
    autoCollapseAppliedRef.current = !record.generated && record.revision > 0;
    setSectionOrder(payload.section_order ?? []);
    setPinnedSections(payload.pinned_sections ?? []);
  }, [explorerManaged, onSyncRunGroupBy, onSyncCustomRunColors, onSyncPinnedRunIds]);

  const editedMetricPanels = [...autoPanels.values()].filter(hasExplicitPanelEdits).length;

  function buildLayoutDraft(record: LayoutRecord): LayoutRecord['payload'] {
    if (customPanels.length + editedMetricPanels > 500) throw new Error('Layout exceeds 500 edited panels');
    const catalogKeys = new Set(catalog.map(m => m.key));
    const orderedAuto = new Map<string, LayoutPanel>();
    for (const key of metricOrder) {
      const p = autoPanels.get(key);
      if (p) orderedAuto.set(key, p);
      else if (catalogKeys.has(key)) orderedAuto.set(key, { id: crypto.randomUUID(), metric_keys: [key] });
    }
    for (const [k, v] of autoPanels.entries()) if (!orderedAuto.has(k)) orderedAuto.set(k, v);
    return {
      panels: notebookPanelsForSave(record, catalog, orderedAuto, customPanels, () => crypto.randomUUID()),
      viz_panels: vizPanels as unknown as JsonObject[],
      custom_sections: customSectionNames,
      section_renames: sectionRenames,
      hidden_metrics: hiddenMetrics,
      collapsed_sections: [...collapsedSections],
      section_order: allSectionNamesRef.current,
      pinned_sections: pinnedSections,
      global_smooth: smoothing,
      global_smooth_method: smoothMethod,
      global_log_y: logY,
      ignore_outliers: ignoreOutliers,
      point_aggregation: pointAggregation,
      max_runs: maxRuns,
      use_grouping: useGrouping,
      group_agg: groupAgg,
      group_shading: groupShading,
      show_legend: showLegend,
      sync_crosshair: syncCrosshair,
      tooltip_mode: tooltipMode,
      relative_time: relativeTime,
      grid_cols: gridCols,
      x_axis: xAxis,
      table_section_overrides: tableSectionOverrides,
      summary_table_order: summaryTableOrder,
      ...(explorerManaged
        ? {}
        : {
            group_by: runGroupBy,
            filter_regex: notebookMetricSearch(search)?.source ?? '',
            run_colors: customRunColors,
            pinned_runs: [...pinnedRunIds],
          }),
    };
  }

  const layoutSync = useRunsLayout({
    api, projectId, initialLayout, initialLayoutLoading, onSyncLayout,
    hydrate: applyLayoutRecord, buildDraft: buildLayoutDraft,
  });

  function handleChangeRunColor(runId: string, color: string | null) {
    const next = { ...customRunColors };
    if (!color) delete next[runId];
    else next[runId] = color;
    setInternalCustomRunColors(next);
    onSyncCustomRunColors?.(next);
    layoutSync.markLayoutDirty(800);
  }

  function handleTogglePinRun(runId: string) {
    const next = new Set(pinnedRunIds);
    if (next.has(runId)) next.delete(runId);
    else next.add(runId);
    setInternalPinnedRunIds(next);
    onSyncPinnedRunIds?.(next);
    layoutSync.markLayoutDirty(800);
  }

  return {
    ...layoutSync,
    allSectionNamesRef,
    autoCollapseAppliedRef,
    editedMetricPanels,
    search, setSearch,
    smoothing, setSmoothing,
    smoothMethod, setSmoothMethod,
    xAxis, setXAxis,
    logY, setLogY,
    ignoreOutliers, setIgnoreOutliers,
    pointAggregation,
    maxRuns, setMaxRuns,
    sectionPageSize, setSectionPageSize,
    useGrouping,
    runGroupBy, setRunGroupBy,
    groupAgg,
    groupShading,
    showLegend, setShowLegend,
    syncCrosshair, setSyncCrosshair,
    tooltipMode, setTooltipMode,
    relativeTime, setRelativeTime,
    gridCols, setGridCols,
    customRunColors,
    pinnedRunIds,
    handleChangeRunColor,
    handleTogglePinRun,
    collapsedSections, setCollapsedSections,
    sectionOrder, setSectionOrder,
    pinnedSections, setPinnedSections,
    customSectionNames, setCustomSectionNames,
    sectionRenames, setSectionRenames,
    hiddenMetrics, setHiddenMetrics,
    metricOrder, setMetricOrder,
    summaryTableOrder, setSummaryTableOrder,
    tableSectionOverrides, setTableSectionOverrides,
    autoPanels, setAutoPanels,
    customPanels, setCustomPanels,
    vizPanels, setVizPanels,
  };
}
