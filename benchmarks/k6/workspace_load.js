// Grafana k6 concurrent HTTP + WebSocket load benchmark for Vis-ML (`vis serve`).
// Run via `make benchmark-load` (see docs/development/BENCHMARKS.md).

import http from 'k6/http';
import ws from 'k6/ws';
import { check, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:7861';
const WS_URL = __ENV.WS_URL || BASE_URL.replace(/^http/, 'ws');
const API = `${BASE_URL}/api/vis/v1`;
const PROJECT = __ENV.PROJECT || 'bench-k6';
const RUN_COUNT = Number(__ENV.RUN_COUNT || 24);
const DURATION = __ENV.DURATION || '20s';
const WS_HOLD_MS = Number(__ENV.WS_HOLD_MS || 8000);
const VUS_WORKSPACE = Number(__ENV.VUS_WORKSPACE || 4);
const VUS_ROLLOUTS = Number(__ENV.VUS_ROLLOUTS || 2);
const VUS_WS = Number(__ENV.VUS_WS || 4);

const RUN_IDS = Array.from({ length: RUN_COUNT }, (_, i) => `run-${String(i).padStart(3, '0')}`);
const HALF = Math.max(1, Math.floor(RUN_IDS.length / 2));

const workspaceBootMs = new Trend('visml_workspace_boot_ms', true);
const rolloutsSqlMs = new Trend('visml_rollouts_sql_ms', true);
const rolloutsCellMs = new Trend('visml_rollouts_cell_ms', true);
const wsFirstEventMs = new Trend('visml_ws_first_event_ms', true);
const wsMetricsEvents = new Counter('visml_ws_metrics_changed');
const wsWorkspaceEvents = new Counter('visml_ws_workspace_changed');

export const options = {
  scenarios: {
    workspace_boot: {
      executor: 'constant-vus',
      exec: 'workspaceBoot',
      vus: VUS_WORKSPACE,
      duration: DURATION,
    },
    rollouts_browse: {
      executor: 'constant-vus',
      exec: 'rolloutsBrowse',
      vus: VUS_ROLLOUTS,
      duration: DURATION,
    },
    ws_live_events: {
      executor: 'constant-vus',
      exec: 'wsLiveEvents',
      vus: VUS_WS,
      duration: DURATION,
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
    'http_req_duration{scenario:workspace_boot}': ['p(95)<2000'],
    'http_req_duration{scenario:rollouts_browse}': ['p(95)<2000'],
    visml_ws_first_event_ms: ['p(95)<1500'],
  },
};

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  Origin: BASE_URL,
};

export function workspaceBoot() {
  const t0 = Date.now();
  const responses = http.batch([
    ['GET', `${API}/projects/${PROJECT}/overview`, null, { headers: { Origin: BASE_URL } }],
    [
      'POST',
      `${API}/projects/${PROJECT}/runs/query`,
      JSON.stringify({ limit: 50, offset: 0, sort_by: 'summary.loss', descending: false }),
      { headers: JSON_HEADERS },
    ],
    ['GET', `${API}/projects/${PROJECT}/metrics/catalog`, null, { headers: { Origin: BASE_URL } }],
    ['GET', `${API}/projects/${PROJECT}/layouts/runs`, null, { headers: { Origin: BASE_URL } }],
    ['GET', `${API}/projects/${PROJECT}/groups`, null, { headers: { Origin: BASE_URL } }],
    [
      'POST',
      `${API}/projects/${PROJECT}/metrics/query`,
      JSON.stringify({ run_ids: RUN_IDS.slice(0, HALF), metric_keys: ['loss', 'reward'], max_points: 256 }),
      { headers: JSON_HEADERS },
    ],
    [
      'POST',
      `${API}/projects/${PROJECT}/metrics/query`,
      JSON.stringify({ run_ids: RUN_IDS.slice(HALF), metric_keys: ['loss', 'reward'], max_points: 256 }),
      { headers: JSON_HEADERS },
    ],
    [
      'POST',
      `${API}/projects/${PROJECT}/metrics/query`,
      JSON.stringify({
        run_ids: RUN_IDS.slice(0, Math.min(4, RUN_IDS.length)),
        metric_keys: ['grad_norm', 'kl'],
        smooth: 0.9,
        range: [200, 800],
        max_points: 256,
      }),
      { headers: JSON_HEADERS },
    ],
  ]);
  workspaceBootMs.add(Date.now() - t0);

  check(responses, {
    'workspace boot all 200': (rs) => rs.every((r) => r.status === 200),
    'runs query returns runs': (rs) => rs[1].json('total') === RUN_COUNT,
    'metrics query returns series': (rs) => rs[5].json('series').length === HALF * 2,
  });
  sleep(0.2);
}

export function rolloutsBrowse() {
  const sqlResp = http.post(
    `${API}/projects/${PROJECT}/tables/query`,
    JSON.stringify({
      keys: ['rollouts'],
      search: 'cohort retention',
      sort_by: 'step',
      descending: true,
      limit: 50,
      offset: 100,
    }),
    { headers: JSON_HEADERS },
  );
  rolloutsSqlMs.add(sqlResp.timings.duration);

  const cellResp = http.post(
    `${API}/projects/${PROJECT}/tables/query`,
    JSON.stringify({
      keys: ['rollouts'],
      filters: [{ field: 'score', op: 'gte', value: '0.5' }],
      sort_by: 'score',
      descending: true,
      limit: 50,
      offset: 50,
    }),
    { headers: JSON_HEADERS },
  );
  rolloutsCellMs.add(cellResp.timings.duration);

  const epResp = http.post(
    `${API}/projects/${PROJECT}/episodes/query`,
    JSON.stringify({
      search: 'sql',
      filters: [
        { field: 'status', op: 'eq', value: 'normal' },
        { field: 'reward', op: 'gte', value: '0.5' },
      ],
      sort_by: 'reward',
      descending: true,
      limit: 50,
      offset: 0,
    }),
    { headers: JSON_HEADERS },
  );

  check(
    { sqlResp, cellResp, epResp },
    {
      'tables sql-page 200': ({ sqlResp: r }) => r.status === 200 && r.json('items').length === 50,
      'tables cell-filter 200': ({ cellResp: r }) => r.status === 200 && r.json('items').length === 50,
      'episodes query 200': ({ epResp: r }) => r.status === 200 && r.json('total') > 0,
    },
  );
  sleep(0.2);
}

export function wsLiveEvents() {
  const url = `${WS_URL}/api/vis/v1/events`;
  const startedAt = Date.now();
  let gotInitial = false;

  const res = ws.connect(url, { headers: { Origin: BASE_URL } }, (socket) => {
    socket.on('open', () => {
      socket.send(JSON.stringify({ project: PROJECT }));
    });
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw);
      if (!gotInitial && (msg.type === 'metrics.changed' || msg.type === 'workspace.changed')) {
        gotInitial = true;
        wsFirstEventMs.add(Date.now() - startedAt);
      }
      if (msg.type === 'metrics.changed') {
        wsMetricsEvents.add(1);
      } else if (msg.type === 'workspace.changed') {
        wsWorkspaceEvents.add(1);
      }
    });
    socket.setTimeout(() => {
      socket.close();
    }, WS_HOLD_MS);
  });

  check(res, {
    'ws upgraded 101': (r) => r && r.status === 101,
    'ws received initial state': () => gotInitial,
  });
}
