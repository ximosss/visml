import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { Api, Run } from '../../src/lib/api';
import { I18nProvider } from '../../src/lib/i18n';

interface MockChartInstance {
  setOption: ReturnType<typeof vi.fn>;
  resize: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  isDisposed: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  off: ReturnType<typeof vi.fn>;
  getZr: ReturnType<typeof vi.fn>;
  getWidth: ReturnType<typeof vi.fn>;
  getHeight: ReturnType<typeof vi.fn>;
  getDataURL: ReturnType<typeof vi.fn>;
  containPixel: ReturnType<typeof vi.fn>;
  convertToPixel: ReturnType<typeof vi.fn>;
  convertFromPixel: ReturnType<typeof vi.fn>;
  getModel: ReturnType<typeof vi.fn>;
  group: string;
}

const mockChartInstances: MockChartInstance[] = [];

vi.mock('echarts', () => {
  const init = vi.fn(() => {
    let disposed = false;
    const zr = { on: vi.fn(), off: vi.fn() };
    const inst: MockChartInstance = {
      setOption: vi.fn(),
      resize: vi.fn(),
      dispose: vi.fn(() => {
        disposed = true;
      }),
      isDisposed: vi.fn(() => disposed),
      on: vi.fn(),
      off: vi.fn(),
      getZr: vi.fn(() => zr),
      getWidth: vi.fn(() => 640),
      getHeight: vi.fn(() => 240),
      getDataURL: vi.fn(() => 'data:image/png;base64,AAAA'),
      containPixel: vi.fn(() => true),
      convertToPixel: vi.fn(() => 100),
      convertFromPixel: vi.fn(() => [10, 0.5]),
      getModel: vi.fn(() => ({
        getComponent: () => ({
          axis: { scale: { getTicks: () => [{ value: 0 }, { value: 1 }] } },
        }),
      })),
      group: '',
    };
    mockChartInstances.push(inst);
    return inst;
  });
  return {
    init,
    connect: vi.fn(),
    format: {
      encodeHTML: (s: string) => s,
    },
  };
});

import { NotebookChart, type NotebookSeries } from '../../src/components/notebook/NotebookChart';
import {
  BarPanelChart,
  BoxPlotPanelChart,
  HeatmapPanelChart,
  HistogramPanelChart,
  ParallelCoordsChart,
  ScalarBarChart,
  ScatterPanelChart,
  SystemMetricsGrid,
} from '../../src/components/notebook/PanelCharts';
import { MediaAsset } from '../../src/components/notebook/MediaAsset';

function makeRun(id: string, name: string, config: Record<string, unknown>, summary: Record<string, unknown>): Run {
  return {
    id,
    name,
    status: 'finished',
    config: config as Run['config'],
    summary: summary as Run['summary'],
    shared: null,
    exit_code: 0,
    last_step: 20,
    last_timestamp: '2026-01-01T00:00:20Z',
    row_count: 20,
    revision: 1,
    tags: [],
    notes: '',
    groups: [],
    source: 'local',
    provenance: {},
  };
}

const RUNS: Run[] = [
  makeRun('r1', 'grpo-s1', { lr: 0.0003, batch: 64, method: 'grpo' }, { 'eval/reward': 0.72, 'train/loss': 0.45 }),
  makeRun('r2', 'grpo-s2', { lr: 0.0003, batch: 128, method: 'grpo' }, { 'eval/reward': 0.78, 'train/loss': 0.39 }),
  makeRun('r3', 'ppo-s1', { lr: 0.0001, batch: 64, method: 'ppo' }, { 'eval/reward': 0.89, 'train/loss': 0.25 }),
  makeRun('r4', 'ppo-s2', { lr: 0.0001, batch: 128, method: 'ppo' }, { 'eval/reward': 0.94, 'train/loss': 0.21 }),
];

const COLOR_MAP = new Map<string, string>([
  ['r1', '#2563eb'],
  ['r2', '#0d9488'],
  ['r3', '#d97706'],
  ['r4', '#dc2626'],
]);

function lastOption(instanceIdx = -1): Record<string, unknown> {
  const inst = mockChartInstances.at(instanceIdx);
  expect(inst).toBeTruthy();
  const calls = inst!.setOption.mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  for (let i = calls.length - 1; i >= 0; i--) {
    const opt = calls[i][0] as Record<string, unknown>;
    if (opt && ('series' in opt || 'xAxis' in opt || 'yAxis' in opt)) {
      return opt;
    }
  }
  return calls[calls.length - 1][0] as Record<string, unknown>;
}

const mockApi = {
  projectMediaUrl: (projectId: string, relPath: string, opts?: { preview?: string; maxWidth?: number }) => {
    const qs = new URLSearchParams({ path: relPath });
    if (opts?.preview) qs.set('preview', opts.preview);
    if (opts?.maxWidth) qs.set('max_width', String(opts.maxWidth));
    return `/api/vis/v1/projects/${projectId}/media?${qs.toString()}`;
  },
  runResourceContentUrl: (projectId: string, runId: string, resId: string) =>
    `/api/vis/v1/projects/${projectId}/runs/${runId}/resources/${resId}/content`,
} as unknown as Api;

function pt(x: number, y: number, raw_y?: number) {
  return {
    x,
    step: x,
    record_id: x + 1,
    timestamp: '2026-01-01T00:00:00Z',
    y,
    ...(raw_y !== undefined ? { raw_y } : {}),
  };
}

describe('NotebookChart, PanelCharts & MediaAsset', () => {
  beforeEach(() => {
    mockChartInstances.length = 0;
  });

  it('NotebookChart filters non-positive points in logY mode and clamps outliers when ignoreOutliers is enabled', () => {
    const series: NotebookSeries[] = [
      {
        runId: 'r1',
        label: 'grpo-s1',
        color: '#2563eb',
        points: [
          pt(0, -0.5),
          pt(1, 0),
          pt(2, 0.01),
          pt(3, 0.1),
          pt(4, 1.0),
          pt(5, 10.0),
        ],
      },
    ];

    const { rerender } = render(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <NotebookChart series={series} logY showLegend />
      </I18nProvider>,
    );

    const optLog = lastOption();
    const yAxisLog = optLog.yAxis as { type?: string };
    expect(yAxisLog.type).toBe('log');
    const plotted = (optLog.series as Array<{ data: Array<[number, number | null]> }>)[0].data;
    expect(plotted[0]).toEqual([0, null]);
    expect(plotted[1]).toEqual([1, null]);
    expect(plotted[2]).toEqual([2, 0.01]);
    expect(plotted[5]).toEqual([5, 10.0]);
    expect(screen.getByText('grpo-s1')).toBeTruthy();

    const noisySeries: NotebookSeries[] = [
      {
        runId: 'r1',
        label: 'grpo-s1',
        color: '#2563eb',
        points: Array.from({ length: 40 }, (_, i) => pt(i, i === 20 ? 5000 : 1 + (i % 4) * 0.05)),
      },
    ];
    rerender(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <NotebookChart series={noisySeries} logY={false} ignoreOutliers />
      </I18nProvider>,
    );
    const optOutlier = lastOption();
    const yAxisOut = optOutlier.yAxis as { min?: number; max?: number };
    expect(typeof yAxisOut.max).toBe('number');
    expect(yAxisOut.max!).toBeLessThan(100);
  });

  it('NotebookChart renders raw ghost line alongside smoothed points and seed aggregation bands', () => {
    const series: NotebookSeries[] = [
      {
        runId: 'r1',
        label: 'smoothed-run',
        color: '#2563eb',
        points: [
          pt(0, 0.9, 1.0),
          pt(1, 0.7, 0.4),
          pt(2, 0.5, 0.2),
        ],
      },
    ];
    render(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <NotebookChart
          series={series}
          bandSeries={[
            {
              label: 'ppo-seeds',
              color: '#0d9488',
              points: [
                { x: 0, mean: 0.5, std: 0.05, low: 0.45, high: 0.55 },
                { x: 1, mean: 0.7, std: 0.04, low: 0.66, high: 0.74 },
              ],
            },
          ]}
        />
      </I18nProvider>,
    );

    const opt = lastOption();
    const seriesList = opt.series as Array<{ id?: string; type?: string }>;
    expect(seriesList.some(s => s.id?.startsWith('raw:'))).toBe(true);
    expect(seriesList.some(s => s.id?.startsWith('line:'))).toBe(true);
    expect(seriesList.some(s => s.id?.startsWith('band-poly:') && s.type === 'custom')).toBe(true);
    expect(seriesList.some(s => s.id?.startsWith('band-line:'))).toBe(true);
  });

  it('PanelCharts mount Scatter, Bar, ScalarBar, BoxPlot, Histogram, Heatmap, ParallelCoords and SystemMetricsGrid with valid ECharts options', () => {
    render(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <div>
          <ScalarBarChart items={[{ id: 'r1', runId: 'r1', label: 'grpo-s1', value: 0.72, std: 0.02, color: '#2563eb' }]} />
          <ScatterPanelChart runs={RUNS} colorMap={COLOR_MAP} xPath="config.lr" yPath="summary.eval/reward" showTrendline />
          <BarPanelChart runs={RUNS} colorMap={COLOR_MAP} yPath="summary.eval/reward" groupBy="config.method" />
          <BoxPlotPanelChart runs={RUNS} valuePath="summary.eval/reward" groupBy="config.method" />
          <HistogramPanelChart runs={RUNS} valuePath="summary.eval/reward" bins={4} />
          <HeatmapPanelChart runs={RUNS} xPath="config.method" yPath="config.batch" valuePath="summary.eval/reward" />
          <ParallelCoordsChart runs={RUNS} dimensions={['config.lr', 'config.batch', 'summary.eval/reward']} colorPath="summary.eval/reward" />
          <SystemMetricsGrid
            items={[
              { id: 1, timestamp: '2026-01-01T00:00:00Z', data: { 'gpu/0/utilization': 82, 'cpu/utilization': 45 } },
              { id: 2, timestamp: '2026-01-01T00:00:05Z', data: { 'gpu/0/utilization': 91, 'cpu/utilization': 50 } },
            ]}
          />
        </div>
      </I18nProvider>,
    );

    expect(mockChartInstances.length).toBeGreaterThanOrEqual(9);
    const allSeriesTypes = mockChartInstances.flatMap(inst => {
      const opt = inst.setOption.mock.calls.at(-1)?.[0] as { series?: Array<{ type?: string }> } | undefined;
      return (opt?.series ?? []).map(s => s.type);
    });
    expect(allSeriesTypes).toContain('scatter');
    expect(allSeriesTypes).toContain('bar');
    expect(allSeriesTypes).toContain('boxplot');
    expect(allSeriesTypes).toContain('heatmap');
    expect(allSeriesTypes).toContain('parallel');
    expect(screen.getByText('gpu/0/utilization')).toBeTruthy();
    expect(screen.getByText('cpu/utilization')).toBeTruthy();
  });

  it('MediaAsset renders image, audio, compact video poster -> inline video toggle, and error fallback', () => {
    const { container } = render(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <div>
          <MediaAsset api={mockApi} projectId="demo" media={{ kind: 'image', path: 'img/plot.png', caption: 'Reward plot' }} />
          <MediaAsset api={mockApi} projectId="demo" media={{ kind: 'audio', path: 'audio/sample.wav', caption: 'Speech clip' }} />
          <MediaAsset api={mockApi} projectId="demo" media={{ kind: 'video', path: 'video/rollout.webm', caption: 'Agent rollout' }} compact />
        </div>
      </I18nProvider>,
    );

    const img = container.querySelector('img[alt="Reward plot"]') as HTMLImageElement;
    expect(img).toBeTruthy();
    expect(img.getAttribute('src')).toContain('/api/vis/v1/projects/demo/media');

    const audio = container.querySelector('audio') as HTMLAudioElement;
    expect(audio).toBeTruthy();
    expect(audio.controls).toBe(true);
    expect(audio.getAttribute('src')).toContain('sample.wav');

    expect(container.querySelector('video')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Play video' }));
    const video = container.querySelector('video') as HTMLVideoElement;
    expect(video).toBeTruthy();
    expect(video.getAttribute('src')).toContain('rollout.webm');

    fireEvent.error(img);
    expect(container.querySelector('img[alt="Reward plot"]')).toBeNull();
    expect(screen.getByTitle('Unable to load image')).toBeTruthy();
  });
});
