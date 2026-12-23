import { useState } from 'react';
import { X } from 'lucide-react';
import type {
  GroupAggMode,
  GroupShadingMode,
  LayoutPanel,
  PointAggregationMethod,
  SmoothMethod,
  XAxis,
} from '../../lib/types';
import type { CustomVizPanel } from '../../lib/panelBank';
import type { LineDashKind } from './NotebookChart';
import { cn } from '../../lib/cn';
import { useI18n } from '../../lib/i18n';
import { Input } from '../ui/input';
import { Select } from '../ui/select';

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

export type EditorChartKind =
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

export type LineEditorTab = 'data' | 'display';

export const MULTI_METRIC_DASHES: LineDashKind[] = ['solid', 'dashed', 'dotted', 'dashdot'];

export function parseOptNum(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function prettyKey(key: string): string {
  const parts = key.split('/');
  if (parts.length <= 1) return key;
  return parts.slice(1).join(' / ');
}

export function ToggleSwitch({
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

const NEW_SECTION_OPTION = '\u0000new-section';

/** Section chooser styled like editor selects; the last option switches to typing a new section name. */
export function SectionPicker({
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
