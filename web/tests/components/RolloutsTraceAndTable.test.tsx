import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type {
  Api,
  EpisodeDetail,
  EpisodeSummary,
  Metric,
  Run,
  TableCatalogEntry,
  TableRowRecord,
} from '../../src/lib/api';
import { I18nProvider } from '../../src/lib/i18n';
import { createApiResourceStore, ResourceStoreProvider } from '../../src/lib/useResourceStore';
import { ActivityScopeProvider } from '../../src/lib/useActivity';
import { TraceInspector } from '../../src/components/notebook/TraceViewer';
import { CollapsibleTableSection } from '../../src/components/notebook/DataTablePanel';
import { RolloutsView } from '../../src/features/workspace/RolloutsView';

const RUNS: Run[] = [
  {
    id: 'imp-1',
    name: 'improved-s1',
    status: 'finished',
    config: { method: 'ppo' },
    summary: {},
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
  },
  {
    id: 'base-1',
    name: 'baseline-s1',
    status: 'finished',
    config: { method: 'grpo' },
    summary: {},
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
  },
];

const CATALOG: Metric[] = [{ key: 'eval/reward', section: 'eval', runs: ['imp-1', 'base-1'], count: 10, numeric: true }];

const EPISODE_SUMMARY: EpisodeSummary = {
  id: 'ep-1',
  run_id: 'imp-1',
  step: 12,
  sample_id: 'gsm8k-000',
  split: 'eval',
  sampling_group: null,
  sample_index: 0,
  reward: 0.95,
  reward_components: { format: 0.2, correctness: 0.75 },
  scores: { 'pass@1': 1.0 },
  status: 'normal',
  num_turns: 2,
  num_tokens: 4,
  created_at: 1700000000,
};

const EPISODE_DETAIL: EpisodeDetail = {
  ...EPISODE_SUMMARY,
  messages: [
    { turn: 0, role: 'system', content: 'You are a careful math solver.' },
    { turn: 0, role: 'user', content: 'Compute 6 * 7.' },
    { turn: 1, role: 'assistant', content: 'The product is 42.' },
  ],
  tool_events: [
    { turn: 1, type: 'tool_call', call_id: 'c1', name: 'python_eval', content: '6 * 7' },
    { turn: 1, type: 'tool_result', call_id: 'c1', name: 'python_eval', content: '42' },
  ],
  tokens: ['The', ' product', ' is', ' 42.'],
  streams: {
    logprob: [-0.05, -0.12, -0.02, -0.01],
    entropy: [0.15, 0.35, 0.08, 0.04],
  },
};

const TABLE_ENTRY: TableCatalogEntry = {
  key: 'rollouts',
  section: 'rollouts',
  kind: 'table',
  category: 'sample',
  media_kinds: ['image', 'audio'],
  runs: ['imp-1'],
  columns: ['sample_id', 'prompt', 'score', 'preview'],
  count: 2,
  steps_by_run: { 'imp-1': [10, 11] },
};

const TABLE_ROWS: TableRowRecord[] = [
  {
    id: 'row-1',
    run_id: 'imp-1',
    key: 'rollouts',
    step: 10,
    record_id: 1,
    timestamp: '2026-01-01T00:00:10Z',
    row_index: 0,
    cells: {
      sample_id: 'math-001',
      prompt: 'Solve x^2 - 5x + 6 = 0',
      score: 0.95,
      preview: { _type: 'vis.media', kind: 'image', path: 'media/sample.png', caption: 'Sample preview' },
    },
  },
  {
    id: 'row-2',
    run_id: 'imp-1',
    key: 'rollouts',
    step: 11,
    record_id: 2,
    timestamp: '2026-01-01T00:00:11Z',
    row_index: 1,
    cells: {
      sample_id: 'math-002',
      prompt: 'Compute integral of sin(x)',
      score: 0.88,
      preview: { _type: 'vis.media', kind: 'audio', path: 'media/clip.wav', caption: 'Audio clip' },
    },
  },
];

function buildMockApi() {
  const queryEpisodes = vi.fn(async () => ({
    items: [EPISODE_SUMMARY],
    total: 1,
    limit: 40,
    offset: 0,
  }));
  const getEpisode = vi.fn(async () => EPISODE_DETAIL);
  const tableCatalog = vi.fn(async () => [TABLE_ENTRY]);
  const queryTables = vi.fn(async () => ({
    items: TABLE_ROWS,
    total: TABLE_ROWS.length,
    limit: 50,
    offset: 0,
    columns: TABLE_ENTRY.columns,
    steps: [10, 11],
  }));
  const api = {
    queryEpisodes,
    getEpisode,
    tableCatalog,
    queryTables,
    runs: vi.fn(async () => RUNS),
    groups: vi.fn(async () => []),
    catalog: vi.fn(async () => CATALOG),
    ideas: vi.fn(async () => ({ columns: {}, cards: [] })),
    getLayout: vi.fn(async () => ({ name: 'runs', layout: {}, version: 1 })),
    getExplorerPrefs: vi.fn(async () => ({ prefs: {}, version: 1 })),
    artifacts: vi.fn(async () => []),
    projectMediaUrl: (projectId: string, relPath: string) =>
      `/api/vis/v1/projects/${projectId}/media?path=${encodeURIComponent(relPath)}`,
    runResourceContentUrl: (projectId: string, runId: string, resId: string) =>
      `/api/vis/v1/projects/${projectId}/runs/${runId}/resources/${resId}/content`,
  } as unknown as Api;
  return { api, queryEpisodes, getEpisode, tableCatalog, queryTables };
}

describe('TraceViewer, DataTablePanel & RolloutsView', () => {
  beforeAll(() => {
    // Happy-DOM does not compute layout intersections; report observed sections as visible.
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
  it('TraceInspector displays messages, tool events, reward breakdown, collapse/expand, and token stream view', () => {
    const { api } = buildMockApi();
    const onInspectRun = vi.fn();

    const { container } = render(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <TraceInspector
          api={api}
          projectId="demo-rl"
          detail={EPISODE_DETAIL}
          runLabel="improved-s1"
          runDotColor="#2563eb"
          defaultSystemExpanded={false}
          onInspectRun={onInspectRun}
        />
      </I18nProvider>,
    );

    expect(screen.getByText('gsm8k-000')).toBeTruthy();
    expect(screen.getByText('Compute 6 * 7.')).toBeTruthy();
    expect(screen.getByText('The product is 42.')).toBeTruthy();
    expect(screen.getAllByText('python_eval').length).toBeGreaterThan(0);

    // System message starts collapsed (shown as header preview span, no <pre> body)
    const preTextsBefore = Array.from(container.querySelectorAll('pre')).map(el => el.textContent);
    expect(preTextsBefore).not.toContain('You are a careful math solver.');
    fireEvent.click(screen.getAllByRole('button', { name: 'Expand' })[0]);
    const preTextsAfter = Array.from(container.querySelectorAll('pre')).map(el => el.textContent);
    expect(preTextsAfter).toContain('You are a careful math solver.');

    // Switch to Tokens mode and verify colored token spans
    fireEvent.click(screen.getByRole('button', { name: /Tokens/i }));
    expect(screen.getByText('42.')).toBeTruthy();
    expect(screen.getAllByText('logprob').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'improved-s1' }));
    expect(onInspectRun).toHaveBeenCalledWith('imp-1');
  });

  it('CollapsibleTableSection queries rows, renders multimodal media cells, and handles sort clicks', async () => {
    const { api, queryTables } = buildMockApi();

    const { container } = render(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <ActivityScopeProvider active>
          <CollapsibleTableSection
            api={api}
            projectId="demo-rl"
            runs={RUNS}
            selectedRunIds={['imp-1']}
            entry={TABLE_ENTRY}
            revision={1}
            expanded
            onToggleExpanded={() => {}}
          />
        </ActivityScopeProvider>
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(queryTables).toHaveBeenCalled();
    });
    expect(await screen.findByText('math-001')).toBeTruthy();
    expect(screen.getByText('Solve x^2 - 5x + 6 = 0')).toBeTruthy();
    expect(container.querySelector('img[alt="Sample preview"]')).toBeTruthy();
    expect(container.querySelector('audio')).toBeTruthy();
  });

  it('RolloutsView lists traces, opens trace inspector, and switches to Samples multimodal tables', async () => {
    const { api, queryEpisodes, getEpisode, queryTables } = buildMockApi();
    const store = createApiResourceStore(api);

    render(
      <I18nProvider locale="en" onChangeLocale={() => {}}>
        <ActivityScopeProvider active>
          <ResourceStoreProvider store={store}>
            <RolloutsView
              api={api}
              projectId="demo-rl"
              runs={RUNS}
              groups={[]}
              catalog={CATALOG}
              revision={1}
              theme="light"
              activeGroupId={null}
              selectedRunIds={new Set(['imp-1', 'base-1'])}
              onSetSelectedRunIds={() => {}}
              onToggleRun={() => {}}
              runColorMap={new Map([['imp-1', '#2563eb'], ['base-1', '#0d9488']])}
              groupColorMap={new Map()}
              customRunColors={{}}
              onChangeRunColor={() => {}}
              pinnedRunIds={new Set()}
              onTogglePinRun={() => {}}
              runGroupBy=""
              onChangeRunGroupBy={() => {}}
              sidebarWidth={240}
              onChangeSidebarWidth={() => {}}
              onSelectGroup={() => {}}
              onInspectRun={() => {}}
            />
          </ResourceStoreProvider>
        </ActivityScopeProvider>
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(queryEpisodes).toHaveBeenCalled();
    });
    const traceCell = await screen.findByText('gsm8k-000');
    fireEvent.click(traceCell);
    await waitFor(() => {
      expect(getEpisode).toHaveBeenCalledWith('demo-rl', 'ep-1', expect.anything());
    });
    expect(await screen.findByText('The product is 42.')).toBeTruthy();

    // Close trace inspector dialog before switching to Samples tab
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    // Switch to Samples tab
    fireEvent.click(screen.getByRole('button', { name: 'Samples' }));
    await waitFor(() => {
      expect(queryTables).toHaveBeenCalled();
    });
    expect(await screen.findByText('math-001')).toBeTruthy();
  });
});
