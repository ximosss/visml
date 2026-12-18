import {
  ArrowUpRight,
  FolderPlus,
  Layers,
  LayoutGrid,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import type { RunGroup, XAxis } from '../../lib/api';
import type { SmoothMethod, TooltipMode } from '../../lib/extendedTypes';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { Select } from '../../components/ui/select';
import { Slider } from '../../components/ui/slider';

export interface RunsToolbarProps {
  search: string;
  onChangeSearch: (value: string) => void;
  activeGroup: RunGroup | null;
  xAxis: XAxis;
  relativeTime: boolean;
  onChangeXAxis: (axis: XAxis, nextRelativeTime?: boolean) => void;
  aggregateEnabled: boolean;
  onToggleAggregate: () => void;
  onOpenNewSection: () => void;
  onOpenAddPanel: () => void;
  showSavingIndicator: boolean;
  appliedRange: [number, number] | null;
  onClearRange: () => void;
  clickedStepJump: { step: number; runId?: string } | null;
  hasSampleTables: boolean;
  onOpenRolloutsAt?: (opts: { runId?: string | null; step?: number | null; rolloutTab?: 'traces' | 'samples' | null }) => void;
  onClearClickedStepJump: () => void;
  smoothing: number;
  onChangeSmoothing: (value: number, delayMs?: number) => void;
  smoothMethod: SmoothMethod;
  onChangeSmoothMethod: (method: SmoothMethod) => void;
  ignoreOutliers: boolean;
  onToggleIgnoreOutliers: () => void;
  maxRuns: number;
  onChangeMaxRuns: (value: number) => void;
  overriddenPanelsCount: number;
  onClearAllPanelOverrides: () => void;
  hiddenMetrics: string[];
  onRestoreAllHiddenMetrics: () => void;
  onRestoreHiddenMetric: (metricKey: string) => void;
  gridCols: 1 | 2 | 3 | 4;
  onChangeGridCols: (cols: 1 | 2 | 3 | 4) => void;
  sectionPageSize: 6 | 8;
  onChangeSectionPageSize: (size: 6 | 8) => void;
  logY: boolean;
  onChangeLogY: (checked: boolean) => void;
  showLegend: boolean;
  onChangeShowLegend: (checked: boolean) => void;
  syncCrosshair: boolean;
  onChangeSyncCrosshair: (checked: boolean) => void;
  tooltipMode: TooltipMode;
  onChangeTooltipMode: (mode: TooltipMode) => void;
  rangeDraft: [string, string];
  onChangeRangeDraft: (next: [string, string]) => void;
  onApplyRange: () => void;
}

export function RunsToolbar({
  search,
  onChangeSearch,
  activeGroup,
  xAxis,
  relativeTime,
  onChangeXAxis,
  aggregateEnabled,
  onToggleAggregate,
  onOpenNewSection,
  onOpenAddPanel,
  showSavingIndicator,
  appliedRange,
  onClearRange,
  clickedStepJump,
  hasSampleTables,
  onOpenRolloutsAt,
  onClearClickedStepJump,
  smoothing,
  onChangeSmoothing,
  smoothMethod,
  onChangeSmoothMethod,
  ignoreOutliers,
  onToggleIgnoreOutliers,
  maxRuns,
  onChangeMaxRuns,
  overriddenPanelsCount,
  onClearAllPanelOverrides,
  hiddenMetrics,
  onRestoreAllHiddenMetrics,
  onRestoreHiddenMetric,
  gridCols,
  onChangeGridCols,
  sectionPageSize,
  onChangeSectionPageSize,
  logY,
  onChangeLogY,
  showLegend,
  onChangeShowLegend,
  syncCrosshair,
  onChangeSyncCrosshair,
  tooltipMode,
  onChangeTooltipMode,
  rangeDraft,
  onChangeRangeDraft,
  onApplyRange,
}: RunsToolbarProps) {
  const { rootFontPx, t } = useI18n();
  const actionLabelClass = rootFontPx >= 24
    ? 'hidden @[58rem]:inline'
    : rootFontPx >= 21
      ? 'hidden @[50rem]:inline'
      : rootFontPx >= 18
        ? 'hidden @[44rem]:inline'
        : 'hidden @[40rem]:inline';
  const aggregateLabelClass = rootFontPx >= 24
    ? 'hidden @[62rem]:inline'
    : rootFontPx >= 21
      ? 'hidden @[54rem]:inline'
      : rootFontPx >= 18
        ? 'hidden @[48rem]:inline'
        : 'hidden @[44rem]:inline';

  return (
    <div className="@container shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]">
      <div className="flex h-10 items-center justify-between gap-2 px-5">
        <div className="flex min-w-0 flex-1 items-center justify-between gap-3 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div className="flex w-[7rem] min-w-[7rem] max-w-sm flex-1 items-center gap-2 text-[var(--ink-muted)]">
          <Search className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
          <input
            type="text"
            size={1}
            value={search}
            onChange={e => onChangeSearch(e.target.value)}
            placeholder={t('metrics.searchPlaceholder')}
            className="w-full min-w-0 bg-transparent text-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
          />
          {search && (
            <button type="button" onClick={() => onChangeSearch('')} className="shrink-0 hover:text-[var(--ink-primary)] cursor-pointer">
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {activeGroup?.replicate_key && xAxis !== 'record' && (
            <Button
              size="sm"
              variant={aggregateEnabled ? 'default' : 'outline'}
              onClick={onToggleAggregate}
              title={t('metrics.seedAggregate')}
              aria-label={t('metrics.seedAggregate')}
              className="shrink-0"
            >
              <Layers className="h-3.5 w-3.5 shrink-0" />
              <span className={aggregateLabelClass}>{t('metrics.seedAggregate')}</span>
            </Button>
          )}

          <Button size="sm" variant="ghost" onClick={onOpenNewSection} title={t('metrics.newSection')} aria-label={t('metrics.newSection')} className="shrink-0">
            <FolderPlus className="h-3.5 w-3.5 shrink-0" />
            <span className={actionLabelClass}>{t('metrics.newSection')}</span>
          </Button>

          <Button size="sm" variant="ghost" onClick={onOpenAddPanel} title={t('metrics.addPanel')} aria-label={t('metrics.addPanel')} className="shrink-0">
            <Plus className="h-3.5 w-3.5 shrink-0" />
            <span className={actionLabelClass}>{t('metrics.addPanel')}</span>
          </Button>

        {showSavingIndicator && (
          <span className="px-1.5 text-xs text-[var(--ink-muted)]" role="status">
            {t('metrics.savingLayout')}
          </span>
        )}

        {appliedRange && (
          <button
            type="button"
            onClick={onClearRange}
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono-num text-xs cursor-pointer"
            style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            X: {appliedRange[0]}–{appliedRange[1]} <X className="h-3 w-3" />
          </button>
        )}

        {clickedStepJump && onOpenRolloutsAt && (
          <span className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-xs text-[var(--accent)]">
            <button
              type="button"
              onClick={() => {
                const step = clickedStepJump.step;
                onClearClickedStepJump();
                onOpenRolloutsAt({
                  step,
                  rolloutTab: hasSampleTables ? 'samples' : 'traces',
                });
              }}
              className="inline-flex items-center gap-1 font-mono-num font-medium cursor-pointer"
            >
              <span>{t(hasSampleTables ? 'metrics.inspectSamplesAtStep' : 'metrics.inspectRolloutsAtStep', { step: clickedStepJump.step })}</span>
              <ArrowUpRight className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onClearClickedStepJump}
              className="ml-0.5 opacity-70 hover:opacity-100 cursor-pointer"
              aria-label={t('common.close')}
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        )}

        </div>
        </div>

        <Popover>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="icon-sm" className="shrink-0" aria-label={t('metrics.settings')} title={t('metrics.settings')}>
              <MoreHorizontal className="h-4 w-4" strokeWidth={1.65} />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="max-h-[82vh] w-[340px] space-y-4 overflow-y-auto p-4 text-xs">
            {/* X Axis */}
            <div className="space-y-1.5">
              <div className="font-medium text-[var(--ink-primary)]">{t('metrics.xAxis')}</div>
              <Select
                mono
                value={xAxis === 'timestamp' ? (relativeTime ? 'timestamp:rel' : 'timestamp:wall') : xAxis}
                onValueChange={val => {
                  if (val === 'timestamp:rel') onChangeXAxis('timestamp', true);
                  else if (val === 'timestamp:wall') onChangeXAxis('timestamp', false);
                  else onChangeXAxis(val as XAxis);
                }}
                options={[
                  { value: 'defined', label: t('metrics.axis.defined') },
                  { value: 'step', label: t('metrics.axis.step') },
                  { value: 'timestamp:rel', label: t('metrics.relativeTime') },
                  { value: 'timestamp:wall', label: t('metrics.wallTime') },
                  { value: 'record', label: t('metrics.axis.record') },
                ]}
                className="w-full"
              />
            </div>

            {/* Smoothing */}
            <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
              <div className="flex items-center justify-between">
                <span className="font-medium text-[var(--ink-primary)]">{t('metrics.emaSmooth')}</span>
                {smoothing > 0 && (
                  <button
                    type="button"
                    onClick={() => onChangeSmoothing(0, 800)}
                    className="text-[11px] text-[var(--accent)] hover:underline cursor-pointer"
                  >
                    {t('common.reset')}
                  </button>
                )}
              </div>
              <div className="flex items-center gap-2">
                <Select
                  value={smoothMethod}
                  onValueChange={v => onChangeSmoothMethod(v as SmoothMethod)}
                  options={[
                    { value: 'ema', label: t('metrics.smoothMethod.ema') },
                    { value: 'running_avg', label: t('metrics.smoothMethod.running_avg') },
                    { value: 'gaussian', label: t('metrics.smoothMethod.gaussian') },
                  ]}
                  className="w-36 shrink-0"
                />
                <div className="flex-1 px-1">
                  <Slider
                    min={0}
                    max={0.95}
                    step={0.05}
                    value={[smoothing]}
                    onValueChange={([v]) => onChangeSmoothing(v ?? 0, 1500)}
                  />
                </div>
                <Input
                  type="number"
                  min={0}
                  max={0.99}
                  step={0.05}
                  value={Number(smoothing.toFixed(2))}
                  onChange={e => {
                    const n = Number(e.target.value);
                    if (Number.isFinite(n) && n >= 0 && n < 1) {
                      onChangeSmoothing(n, 1500);
                    }
                  }}
                  className="h-7 w-14 text-center font-mono-num text-xs"
                />
              </div>
            </div>

            {/* Outliers */}
            <div className="flex items-center justify-between gap-3 border-t border-[var(--border-subtle)] pt-3">
              <div>
                <div className="font-medium text-[var(--ink-primary)]">{t('metrics.ignoreOutliers')}</div>
                <div className="text-[11px] text-[var(--ink-muted)]">{t('metrics.ignoreOutliersDesc')}</div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={ignoreOutliers}
                onClick={onToggleIgnoreOutliers}
                className={cn(
                  'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors cursor-pointer',
                  ignoreOutliers ? 'bg-[var(--accent)]' : 'bg-[var(--border-default)]',
                )}
              >
                <span
                  className={cn(
                    'inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform',
                    ignoreOutliers ? 'translate-x-4.5' : 'translate-x-0.5',
                  )}
                />
              </button>
            </div>

            {/* Max number of runs or groups */}
            <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-[var(--ink-primary)]">{t('metrics.maxRuns')}</span>
                <Input
                  type="number"
                  min={1}
                  max={200}
                  value={maxRuns}
                  onChange={e => {
                    const v = Math.max(1, Math.min(200, Math.round(Number(e.target.value) || 1)));
                    onChangeMaxRuns(v);
                  }}
                  className="h-7 w-14 text-center font-mono-num text-xs"
                />
              </div>
              <Slider
                min={1}
                max={50}
                step={1}
                value={[Math.min(50, maxRuns)]}
                onValueChange={([v]) => onChangeMaxRuns(v ?? 20)}
              />
            </div>

            {(overriddenPanelsCount > 0 || hiddenMetrics.length > 0) && (
              <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
                {overriddenPanelsCount > 0 && (
                  <div className="flex items-center gap-1.5 text-[11px] text-[var(--ink-muted)]">
                    <span>{t('metrics.overridesCount', { n: overriddenPanelsCount })}</span>
                    <button
                      type="button"
                      onClick={onClearAllPanelOverrides}
                      className="font-medium text-[var(--accent)] hover:underline cursor-pointer"
                    >
                      {t('metrics.clearAll')}
                    </button>
                  </div>
                )}
                {hiddenMetrics.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1.5 text-[11px] text-[var(--ink-muted)]">
                      <span>{t('metrics.hiddenPanelsCount', { n: hiddenMetrics.length })}</span>
                      <button
                        type="button"
                        onClick={onRestoreAllHiddenMetrics}
                        className="font-medium text-[var(--accent)] hover:underline cursor-pointer"
                      >
                        {t('metrics.restoreAll')}
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {hiddenMetrics.slice(0, 12).map(mk => (
                        <button
                          key={mk}
                          type="button"
                          onClick={() => onRestoreHiddenMetric(mk)}
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono-num text-[10px] text-[var(--ink-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)] cursor-pointer"
                        >
                          <RotateCcw className="h-2.5 w-2.5" />
                          <span className="max-w-[140px] truncate">{mk}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Columns & Display toggles */}
            <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-3">
              <div className="flex items-center justify-between text-[var(--ink-secondary)]">
                <span className="inline-flex items-center gap-1"><LayoutGrid className="h-3 w-3" />{t('metrics.columns')}</span>
                <div className="flex gap-1">
                  {([1, 2, 3, 4] as const).map(n => (
                    <button
                      key={n}
                      type="button"
                      onClick={() => onChangeGridCols(n)}
                      className={cn(
                        'h-6 w-6 rounded font-mono-num text-xs cursor-pointer',
                        gridCols === n ? 'bg-[var(--accent-soft)] font-semibold text-[var(--accent)]' : 'hover:bg-[var(--bg-hover)] text-[var(--ink-muted)]',
                      )}
                    >
                      {n}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-between text-[var(--ink-secondary)]">
                <span>{t('metrics.cardsPerPage')}</span>
                <div className="flex gap-1">
                  {([6, 8] as const).map(sz => (
                    <button
                      key={sz}
                      type="button"
                      onClick={() => onChangeSectionPageSize(sz)}
                      className={cn(
                        'h-6 w-7 rounded font-mono-num text-xs cursor-pointer',
                        sectionPageSize === sz
                          ? 'bg-[var(--accent-soft)] font-semibold text-[var(--accent)]'
                          : 'hover:bg-[var(--bg-hover)] text-[var(--ink-muted)]',
                      )}
                    >
                      {sz}
                    </button>
                  ))}
                </div>
              </div>

              <label className="flex items-center justify-between cursor-pointer">
                <span className="text-[var(--ink-secondary)]">{t('metrics.logY')}</span>
                <input type="checkbox" checked={logY} onChange={e => onChangeLogY(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" />
              </label>
              <label className="flex items-center justify-between cursor-pointer">
                <span className="text-[var(--ink-secondary)]">{t('metrics.showLegend')}</span>
                <input type="checkbox" checked={showLegend} onChange={e => onChangeShowLegend(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" />
              </label>
              <label className="flex items-center justify-between cursor-pointer">
                <span className="text-[var(--ink-secondary)]">{t('metrics.syncCrosshair')}</span>
                <input type="checkbox" checked={syncCrosshair} onChange={e => onChangeSyncCrosshair(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" />
              </label>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[var(--ink-secondary)]">{t('metrics.tooltipMode')}</span>
                <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-0.5">
                  {(['all', 'closest'] as const).map(tm => (
                    <button
                      key={tm}
                      type="button"
                      onClick={() => onChangeTooltipMode(tm)}
                      className={cn(
                        'rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer',
                        tooltipMode === tm
                          ? 'bg-[var(--accent)] text-white shadow-xs'
                          : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]',
                      )}
                    >
                      {t(`metrics.tooltipMode.${tm}`)}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* X range filter */}
            <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
              <div className="text-[var(--ink-secondary)]">{t('metrics.xRange')}</div>
              <div className="flex items-center gap-1.5">
                <Input
                  value={rangeDraft[0]}
                  onChange={e => onChangeRangeDraft([e.target.value, rangeDraft[1]])}
                  placeholder={t('metrics.rangeStart')}
                  className="h-7 font-mono-num text-xs"
                />
                <span className="text-[var(--ink-muted)]">–</span>
                <Input
                  value={rangeDraft[1]}
                  onChange={e => onChangeRangeDraft([rangeDraft[0], e.target.value])}
                  placeholder={t('metrics.rangeEnd')}
                  className="h-7 font-mono-num text-xs"
                />
                <Button size="sm" variant="secondary" onClick={onApplyRange}>{t('common.apply')}</Button>
              </div>
            </div>
          </PopoverContent>
        </Popover>
      </div>
    </div>
  );
}
