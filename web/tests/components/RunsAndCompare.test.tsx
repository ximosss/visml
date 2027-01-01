import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Api, Metric, MetricQuery, MetricQueryResult, Run, RunCompareResult, RunGroup } from '../../src/lib/api';
import { createHoverSyncBus } from '../../src/lib/chartSync';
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

import { Dialog, DialogContent, PageSurface } from '../../src/components/ui/dialog';
import { RunsView } from '../../src/features/runs/RunsView';
import { ExpandedMetricPanelBody } from '../../src/features/runs/RunsExpandedModals';
import { RunCompareDialog } from '../../src/features/runs/RunCompareDialog';
import type { BuiltLineChartView, ExpandedMetricInfo } from '../../src/features/runs/runsViewTypes';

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

  it('ExpandedMetricPanelBody keeps chart steady during live refreshes in both modal and tab modes', () => {
    const hoverBus = createHoverSyncBus();
    const expandedMetric: ExpandedMetricInfo = {
      kind: 'logged',
      metricKey: 'train/loss',
      section: 'train',
      keys: ['train/loss'],
      panel: undefined,
      spec: { keys: ['train/loss'], axis: 'defined', smooth: 0, range: null, runIds: ['base-1'] },
      title: 'loss',
    };
    const baseView: BuiltLineChartView = {
      chartSeries: [],
      bandSeries: [],
      pending: true,
      isBar: false,
      barItems: [],
      hasNaN: false,
      xAxisFormat: 'number',
      logX: false,
      logY: false,
      xMin: null,
      xMax: null,
      yMin: null,
      yMax: null,
      xLabel: 'global_step',
      yLabel: undefined,
      chartStyle: 'line',
      showLegend: true,
      legendPosition: 'south',
      fontSize: 'auto',
      ignoreOutliers: false,
    };
    const loadedView: BuiltLineChartView = {
      ...baseView,
      pending: true,
      chartSeries: [
        {
          runId: 'base-1',
          label: 'baseline-s1',
          color: '#2563eb',
          points: [
            { x: 0, y: 1.0, step: 0, record_id: 1, timestamp: '2026-01-01T00:00:00Z' },
            { x: 1, y: 0.6, step: 1, record_id: 2, timestamp: '2026-01-01T00:00:01Z' },
          ],
        },
      ],
    };

    const commonProps = {
      evidence: false,
      expandedMetric,
      smoothing: 0,
      metricError: null,
      loadingMetrics: true,
      theme: 'light' as const,
      tooltipMode: 'all' as const,
      hoverBus,
      panelRange: () => null,
      runColorMap: new Map([['base-1', '#2563eb']]),
      runLabelMap: new Map([['base-1', 'baseline-s1']]),
      clickedStepJump: null,
      hasSampleTables: false,
      expandedChartHandleRef: { current: null },
      expandedBarHandleRef: { current: null },
      onClose: () => {},
      onClearClickedStepJump: () => {},
      onSetClickedStepJump: () => {},
      onInspectRun: () => {},
      onLegendClick: () => {},
    };

    // 1. Cold open in new tab (focus=true) before any data arrives -> fixed-height Loading placeholder
    const { rerender } = render(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <PageSurface>
          <ExpandedMetricPanelBody {...commonProps} focus view={baseView} />
        </PageSurface>
      </I18nProvider>,
    );
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('Loading');
    expect((status as HTMLElement).style.height).toBe('520px');

    // 2. Once curves are rendered in new tab (focus=true), live refreshes (loadingMetrics=true, pending=true)
    // must NOT render a Loading banner above the chart.
    rerender(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <PageSurface>
          <ExpandedMetricPanelBody {...commonProps} focus view={loadedView} />
        </PageSurface>
      </I18nProvider>,
    );
    expect(screen.queryByRole('status')).toBeNull();

    // 3. Same guarantee in expanded modal (focus=false): no Loading banner while live-refreshing existing curves.
    rerender(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <Dialog open>
          <DialogContent>
            <ExpandedMetricPanelBody {...commonProps} focus={false} view={loadedView} />
          </DialogContent>
        </Dialog>
      </I18nProvider>,
    );
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('RunsView suppresses Syncing indicator flicker during rapid live metric updates', async () => {
    const { api } = buildMockApi();
    let interceptLive = false;
    let resolveNext: (() => void) | null = null;
    let callCount = 0;
    const baseQuery = api.query;
    api.query = vi.fn((projectId: string, body: MetricQuery, signal?: AbortSignal): Promise<MetricQueryResult> => {
      callCount += 1;
      if (!interceptLive) {
        return baseQuery(projectId, body, signal);
      }
      return new Promise<MetricQueryResult>(resolve => {
        resolveNext = () => {
          void baseQuery(projectId, body, signal).then(resolve);
        };
      });
    });
    const store = createApiResourceStore(api);

    const renderView = (liveRev: number) => (
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <ActivityScopeProvider active>
          <ResourceStoreProvider store={store}>
            <RunsView
              api={api}
              projectId="demo-live-no-flicker"
              runs={RUNS}
              groups={GROUPS}
              catalog={CATALOG}
              revision={1}
              liveRunRevisions={new Map([['base-1', liveRev], ['imp-1', 1]])}
              theme="light"
              activeGroupId={null}
              selectedRunIds={new Set(['base-1', 'imp-1'])}
              onSetSelectedRunIds={() => {}}
              onToggleRun={() => {}}
              onSelectGroup={() => {}}
              onInspectRun={() => {}}
            />
          </ResourceStoreProvider>
        </ActivityScopeProvider>
      </I18nProvider>
    );

    const { rerender } = render(renderView(1));
    await waitFor(() => {
      expect(callCount).toBeGreaterThanOrEqual(1);
    });
    // Wait for initial load to settle (including any SYNC_MIN_VISIBLE_MS hold
    // if initial render exceeded SYNC_INITIAL_SHOW_DELAY_MS under heavy CPU load).
    await act(async () => {
      await new Promise(r => window.setTimeout(r, 40));
    });
    await waitFor(() => {
      expect(screen.queryByText(/Syncing/)).toBeNull();
    }, { timeout: 2000 });

    // Trigger a live revision update and genuinely hold the request in-flight for 150ms
    interceptLive = true;
    rerender(renderView(2));
    await waitFor(() => {
      expect(resolveNext).not.toBeNull();
    });
    await act(async () => {
      await new Promise(r => window.setTimeout(r, 150));
    });
    // Must remain calm and not flash Syncing during routine live updates
    expect(screen.queryByText(/Syncing/)).toBeNull();

    const finish = resolveNext as (() => void) | null;
    expect(finish).not.toBeNull();
    finish?.();
    await act(async () => {
      await new Promise(r => window.setTimeout(r, 30));
    });
    expect(screen.queryByText(/Syncing/)).toBeNull();
  });

  it('RunsView focus tab does not re-show Loading for an empty panel during live refreshes', async () => {
    const { api } = buildMockApi();
    let resolveCold: (() => void) | null = null;
    let resolveLive: (() => void) | null = null;
    let callCount = 0;
    api.query = vi.fn((_projectId: string, body: MetricQuery): Promise<MetricQueryResult> => {
      callCount += 1;
      const rev = callCount === 1 ? 1 : 2;
      const emptyResult: MetricQueryResult = {
        x_axis: body.x_axis ?? 'defined',
        axis_definitions: {},
        producer_ids: null,
        smooth: body.smooth ?? 0,
        read_at: 1,
        series: [],
        watermark: Object.fromEntries(body.run_ids.map(rid => [rid, rev])),
      };
      return new Promise<MetricQueryResult>(resolve => {
        if (callCount === 1) {
          resolveCold = () => resolve(emptyResult);
        } else {
          resolveLive = () => resolve(emptyResult);
        }
      });
    });
    const store = createApiResourceStore(api);

    const renderFocus = (liveRev: number) => (
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <ActivityScopeProvider active>
          <ResourceStoreProvider store={store}>
            <RunsView
              api={api}
              projectId="demo-empty-focus-live"
              runs={RUNS}
              groups={GROUPS}
              catalog={CATALOG}
              revision={1}
              liveRunRevisions={new Map([['base-1', liveRev]])}
              theme="light"
              activeGroupId={null}
              selectedRunIds={new Set(['base-1'])}
              focus={{ kind: 'panel', panel: 'logged', id: 'eval/acc' }}
              onSetSelectedRunIds={() => {}}
              onToggleRun={() => {}}
              onSelectGroup={() => {}}
              onInspectRun={() => {}}
            />
          </ResourceStoreProvider>
        </ActivityScopeProvider>
      </I18nProvider>
    );

    const { rerender } = render(renderFocus(1));
    await waitFor(() => {
      expect(resolveCold).not.toBeNull();
    });
    expect(screen.getByRole('status').textContent).toContain('Loading');

    // Finish cold fetch with 0 points for eval/acc
    (resolveCold as (() => void) | null)?.();
    await waitFor(() => {
      expect(screen.queryByRole('status')).toBeNull();
    });

    // Live revision tick arrives while eval/acc still has 0 points: must stay mounted without Loading
    rerender(renderFocus(2));
    await waitFor(() => {
      expect(resolveLive).not.toBeNull();
    });
    expect(screen.queryByRole('status')).toBeNull();

    (resolveLive as (() => void) | null)?.();
    await act(async () => {
      await new Promise(r => window.setTimeout(r, 30));
    });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('RunsView still settles envSettled after a cold catch-up token is superseded by a newer live revision', async () => {
    const { api } = buildMockApi();
    const baseQuery = api.query;
    let mode: 'catchup' | 'succeed' | 'hold' = 'catchup';
    let resolveHeld: (() => void) | null = null;
    let callCount = 0;

    api.query = vi.fn((projectId: string, body: MetricQuery, signal?: AbortSignal): Promise<MetricQueryResult> => {
      callCount += 1;
      if (mode === 'catchup') {
        return baseQuery(projectId, body, signal).then(res => ({
          ...res,
          // base-1 watermark lags behind target liveRev=1, scheduling a 500ms catchup token for rev=1
          watermark: { 'base-1': 0, 'imp-1': 1 },
        }));
      }
      if (mode === 'succeed') {
        return baseQuery(projectId, body, signal).then(res => ({
          ...res,
          watermark: { 'base-1': 2, 'imp-1': 1 },
        }));
      }
      return new Promise<MetricQueryResult>(resolve => {
        resolveHeld = () => {
          void baseQuery(projectId, body, signal).then(res =>
            resolve({ ...res, watermark: { 'base-1': 3, 'imp-1': 1 } }),
          );
        };
      });
    });
    const store = createApiResourceStore(api);

    const renderView = (liveRev: number) => (
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <ActivityScopeProvider active>
          <ResourceStoreProvider store={store}>
            <RunsView
              api={api}
              projectId="demo-catchup-settles"
              runs={RUNS}
              groups={GROUPS}
              catalog={CATALOG}
              revision={1}
              liveRunRevisions={new Map([['base-1', liveRev], ['imp-1', 1]])}
              theme="light"
              activeGroupId={null}
              selectedRunIds={new Set(['base-1', 'imp-1'])}
              onSetSelectedRunIds={() => {}}
              onToggleRun={() => {}}
              onSelectGroup={() => {}}
              onInspectRun={() => {}}
            />
          </ResourceStoreProvider>
        </ActivityScopeProvider>
      </I18nProvider>
    );

    // 1. Cold open gets a lagging watermark -> writes stale rev=1 catchup entry into backoffUntilRef
    const { rerender } = render(renderView(1));
    await waitFor(() => {
      expect(callCount).toBeGreaterThanOrEqual(1);
    });
    await act(async () => {
      await new Promise(r => window.setTimeout(r, 40));
    });

    // 2. Before the 500ms catchup timer expires, a newer WS revision (rev=2) arrives and succeeds
    mode = 'succeed';
    const prevCalls = callCount;
    rerender(renderView(2));
    await waitFor(() => {
      expect(callCount).toBeGreaterThan(prevCalls);
    });
    await act(async () => {
      await new Promise(r => window.setTimeout(r, 40));
    });
    await waitFor(() => {
      expect(screen.queryByText(/Syncing/)).toBeNull();
    }, { timeout: 2000 });

    // 3. A subsequent live refresh (rev=3) held for 500ms (>400ms initial delay, <2500ms live-stall delay)
    // must NOT flash Syncing because envSettled must have transitioned to true.
    mode = 'hold';
    rerender(renderView(3));
    await waitFor(() => {
      expect(resolveHeld).not.toBeNull();
    });
    await act(async () => {
      await new Promise(r => window.setTimeout(r, 500));
    });
    expect(screen.queryByText(/Syncing/)).toBeNull();

    (resolveHeld as (() => void) | null)?.();
    await act(async () => {
      await new Promise(r => window.setTimeout(r, 30));
    });
    expect(screen.queryByText(/Syncing/)).toBeNull();
  });

  it('RunsView focus tab stops showing Loading once initial query fails and retries are exhausted', async () => {
    vi.useFakeTimers();
    try {
      const { api } = buildMockApi();
      let attempts = 0;
      api.query = vi.fn((): Promise<MetricQueryResult> => {
        attempts += 1;
        return Promise.reject(new Error('backend unavailable'));
      });
      const store = createApiResourceStore(api);

      render(
        <I18nProvider locale="en" onChangeLocale={() => {}}>
          <ActivityScopeProvider active>
            <ResourceStoreProvider store={store}>
              <RunsView
                api={api}
                projectId="demo-cold-error-exhausted"
                runs={RUNS}
                groups={GROUPS}
                catalog={CATALOG}
                revision={1}
                theme="light"
                activeGroupId={null}
                selectedRunIds={new Set(['base-1'])}
                focus={{ kind: 'panel', panel: 'logged', id: 'train/loss' }}
                onSetSelectedRunIds={() => {}}
                onToggleRun={() => {}}
                onSelectGroup={() => {}}
                onInspectRun={() => {}}
              />
            </ResourceStoreProvider>
          </ActivityScopeProvider>
        </I18nProvider>,
      );

      // Flush layout load -> initial attempt, then 3 exponential backoff retries (1s, 2s, 4s)
      for (const stepMs of [50, 1_100, 2_100, 4_100, 100]) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(stepMs);
        });
      }

      expect(attempts).toBe(4);
      expect(screen.getByRole('alert').textContent).toContain('backend unavailable');
      expect(screen.queryByRole('status')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('RunsView omits the Preparing metrics banner during background materializing so charts never shift', async () => {
    const { api } = buildMockApi();
    const store = createApiResourceStore(api);

    render(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <ActivityScopeProvider active>
          <ResourceStoreProvider store={store}>
            <RunsView
              api={api}
              projectId="demo-no-materializing-banner"
              runs={RUNS}
              groups={GROUPS}
              catalog={CATALOG}
              indexingProgress={{
                project: 'demo-no-materializing-banner',
                active: true,
                phase: 'materializing',
                runs_done: 359,
                runs_total: 360,
                rows_scanned: 1000,
                rows_total: 1000,
                seq: 1,
                started_at: 1699999990,
                updated_at: 1700000000,
              }}
              revision={1}
              theme="light"
              activeGroupId={null}
              selectedRunIds={new Set(['base-1'])}
              onSetSelectedRunIds={() => {}}
              onToggleRun={() => {}}
              onSelectGroup={() => {}}
              onInspectRun={() => {}}
            />
          </ResourceStoreProvider>
        </ActivityScopeProvider>
      </I18nProvider>,
    );

    expect(await screen.findByText('loss')).toBeTruthy();
    expect(screen.queryByText(/Preparing metrics/i)).toBeNull();
    expect(screen.queryByText(/359\/360/)).toBeNull();
  });
});
