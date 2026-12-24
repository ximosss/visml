import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Api, Metric, Run, RunCompareResult, RunGroup } from '../../src/lib/api';
import { I18nProvider } from '../../src/lib/i18n';
import { createApiResourceStore, ResourceStoreProvider } from '../../src/lib/useResourceStore';
import { ActivityScopeProvider } from '../../src/lib/useActivity';

vi.mock('echarts', () => ({
  init: vi.fn(() => {
    let disposed = false;
    return {
      setOption: vi.fn(),
      resize: vi.fn(),
      dispose: vi.fn(() => {
        disposed = true;
      }),
      isDisposed: vi.fn(() => disposed),
      on: vi.fn(),
      off: vi.fn(),
      getZr: vi.fn(() => ({ on: vi.fn(), off: vi.fn() })),
      getWidth: vi.fn(() => 600),
      getHeight: vi.fn(() => 220),
      getDataURL: vi.fn(() => 'data:image/png;base64,AAAA'),
      containPixel: vi.fn(() => true),
      convertToPixel: vi.fn(() => 100),
      convertFromPixel: vi.fn(() => [1, 0.5]),
      getModel: vi.fn(() => ({ getComponent: () => null })),
      group: '',
    };
  }),
  connect: vi.fn(),
  format: { encodeHTML: (s: string) => s },
}));

import { RunsView } from '../../src/features/runs/RunsView';
import { RunCompareDialog } from '../../src/features/runs/RunCompareDialog';

const RUNS: Run[] = [
  {
    id: 'base-1',
    name: 'baseline-s1',
    status: 'finished',
    config: { lr: 0.0003, method: 'grpo', seed: 1 },
    summary: { 'eval/reward': 0.75, 'train/loss': 0.55 },
    shared: null,
    exit_code: 0,
    last_step: 20,
    last_timestamp: '2026-01-01T00:00:20Z',
    row_count: 20,
    revision: 1,
    tags: [],
    notes: '',
    groups: ['g-seeds'],
    source: 'local',
    provenance: {},
  },
  {
    id: 'imp-1',
    name: 'improved-s1',
    status: 'finished',
    config: { lr: 0.0001, method: 'ppo', seed: 2 },
    summary: { 'eval/reward': 0.92, 'train/loss': 0.28 },
    shared: null,
    exit_code: 0,
    last_step: 20,
    last_timestamp: '2026-01-01T00:00:20Z',
    row_count: 20,
    revision: 1,
    tags: [],
    notes: '',
    groups: ['g-seeds'],
    source: 'local',
    provenance: {},
  },
];

const GROUPS: RunGroup[] = [
  {
    id: 'g-seeds',
    name: 'ppo-seeds',
    replicate_key: 'seed',
    runs: ['base-1', 'imp-1'],
  },
];

const CATALOG: Metric[] = [
  { key: 'eval/reward', section: 'eval', runs: ['base-1', 'imp-1'], count: 20, numeric: true },
  { key: 'train/loss', section: 'train', runs: ['base-1', 'imp-1'], count: 20, numeric: true },
];

function buildMockApi() {
  const query = vi.fn(async (_projectId: string, body: { metric_keys: string[]; run_ids: string[]; x_axis?: string }) => ({
    x_axis: body.x_axis ?? 'defined',
    series: body.metric_keys.flatMap(metric_key =>
      body.run_ids.map(run_id => ({
        run_id,
        metric_key,
        points: [
          { x: 0, step: 0, y: 0.4 },
          { x: 1, step: 1, y: 0.6 },
          { x: 2, step: 2, y: 0.85 },
        ],
        total_points: 3,
        downsampled: false,
      })),
    ),
    axis_definitions: {},
  }));

  const aggregateGroup = vi.fn(async () => ({
    group_id: 'g-seeds',
    metrics: [
      {
        metric_key: 'eval/reward',
        points: [
          { x: 0, mean: 0.4, std: 0.05, low: 0.35, high: 0.45, n: 2 },
          { x: 1, mean: 0.7, std: 0.04, low: 0.66, high: 0.74, n: 2 },
        ],
      },
    ],
    skipped_metrics: [],
  }));

  const compareResult: RunCompareResult = {
    left: { id: 'base-1', version_flags: [], provenance: {}, config: RUNS[0].config },
    right: { id: 'imp-1', version_flags: [], provenance: {}, config: RUNS[1].config },
    config_diff: [
      { key: 'lr', left: 0.0003, right: 0.0001, left_present: true, right_present: true },
      { key: 'method', left: 'grpo', right: 'ppo', left_present: true, right_present: true },
    ],
    metrics: [
      {
        metric_key: 'eval/reward',
        definition_status: 'same',
        left_definition: { status: 'defined', value: { step_metric: '_step' } },
        right_definition: { status: 'defined', value: { step_metric: '_step' } },
        left: { n: 3, min: 0.3, max: 0.75, mean: 0.5167, std: 0.18 },
        right: { n: 3, min: 0.4, max: 0.92, mean: 0.6567, std: 0.21 },
        stored_summary: { left_present: true, right_present: true, left: 0.75, right: 0.92, delta: 0.17 },
        common_x_count: 3,
        total_common_x_count: 3,
        final_common: { x: 2, left: 0.75, right: 0.92, delta: 0.17 },
        x_bounds: [0, 2],
        delta_points: [
          { x: 0, left: 0.3, right: 0.4, delta: 0.1 },
          { x: 1, left: 0.5, right: 0.65, delta: 0.15 },
          { x: 2, left: 0.75, right: 0.92, delta: 0.17 },
        ],
      },
    ],
    code: { status: 'disabled', left_flags: [], right_flags: [] },
    x_axis: 'step',
    alignment: 'exact',
    limits: {},
  };

  const compareRuns = vi.fn(async () => compareResult);
  const saveLayout = vi.fn(async (_projectId: string, _name: string, payload: unknown) => ({
    name: 'runs',
    layout: payload,
    version: 2,
  }));

  const api = {
    query,
    aggregateGroup,
    compareRuns,
    saveLayout,
    commitLayout: vi.fn(async (_projectId: string, _name: string, body: { layout: unknown }) => ({
      name: 'runs',
      layout: body.layout,
      version: 2,
    })),
    getLayout: vi.fn(async () => ({
      name: 'runs',
      payload: { panels: [] },
      generated: true,
      updated_at: 1,
      version: 1,
    })),
    getExplorerPrefs: vi.fn(async () => ({ prefs: {}, version: 1 })),
    commitExplorerPrefs: vi.fn(async () => ({ prefs: {}, version: 2 })),
    tableCatalog: vi.fn(async () => []),
    runs: vi.fn(async () => RUNS),
    groups: vi.fn(async () => GROUPS),
    catalog: vi.fn(async () => CATALOG),
    ideas: vi.fn(async () => ({ columns: {}, cards: [] })),
    artifacts: vi.fn(async () => []),
    projectMediaUrl: vi.fn(() => '/media'),
    runResourceContentUrl: vi.fn(() => '/res'),
  } as unknown as Api;

  return { api, query, aggregateGroup, compareRuns, saveLayout };
}

describe('RunsView & RunCompareDialog', () => {
  beforeAll(() => {
    class ImmediateIntersectionObserver {
      private cb: IntersectionObserverCallback;
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        this.cb(
          [{ target, isIntersecting: true, intersectionRatio: 1 } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      }
      unobserve() {}
      disconnect() {}
      takeRecords() { return []; }
    }
    vi.stubGlobal('IntersectionObserver', ImmediateIntersectionObserver);
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    window.localStorage.clear();
  });

  it('RunsView renders metric panels, filters by search, opens settings popover, and toggles seed aggregation', async () => {
    const { api, query, aggregateGroup } = buildMockApi();
    const store = createApiResourceStore(api);

    render(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <ActivityScopeProvider active>
          <ResourceStoreProvider store={store}>
            <RunsView
              api={api}
              projectId="demo-rl"
              runs={RUNS}
              groups={GROUPS}
              catalog={CATALOG}
              revision={1}
              theme="light"
              activeGroupId="g-seeds"
              selectedRunIds={new Set(['base-1', 'imp-1'])}
              onSetSelectedRunIds={() => {}}
              onToggleRun={() => {}}
              onSelectGroup={() => {}}
              onInspectRun={() => {}}
            />
          </ResourceStoreProvider>
        </ActivityScopeProvider>
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(query).toHaveBeenCalled();
    });
    expect(screen.getAllByText(/reward/i).length).toBeGreaterThan(0);

    // Search filters visible metric cards (toolbar filter input, distinct from sidebar run search)
    const search = screen.getByPlaceholderText(/Filter metrics|Search metrics/i);
    fireEvent.change(search, { target: { value: 'loss' } });
    expect(screen.getAllByText(/loss/i).length).toBeGreaterThan(0);
    fireEvent.change(search, { target: { value: '' } });

    // Toggle Seed aggregate triggers backend aggregateGroup
    const aggBtn = screen.getByRole('button', { name: 'Seed aggregate' });
    fireEvent.click(aggBtn);
    await waitFor(() => {
      expect(aggregateGroup).toHaveBeenCalled();
    });

    // Open toolbar settings popover and verify Log Y axis & Outliers controls exist
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(await screen.findByText('Outliers')).toBeTruthy();
    expect(screen.getByText('Log Y axis')).toBeTruthy();
  });

  it('RunCompareDialog loads config diffs and metric deltas and switches tabs cleanly', async () => {
    const { api, compareRuns } = buildMockApi();

    render(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <RunCompareDialog
          api={api}
          projectId="demo-rl"
          open
          onOpenChange={() => {}}
          runs={RUNS}
          catalog={CATALOG}
          initialLeftId="base-1"
          initialRightId="imp-1"
          asPage
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(compareRuns).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText('Config Diff (2)')).toBeTruthy();
    expect(screen.getByText('"grpo"')).toBeTruthy();
    expect(screen.getByText('"ppo"')).toBeTruthy();

    // Switch to Metric Deltas tab (Radix activates TabsTrigger on mouseDown/focus)
    const metricsTab = screen.getByRole('tab', { name: 'Metric Deltas (1)' });
    fireEvent.mouseDown(metricsTab, { button: 0 });
    fireEvent.click(metricsTab);
    expect(await screen.findByText('+0.17')).toBeTruthy();
    expect(screen.getByText('Matching')).toBeTruthy();
  });
});
