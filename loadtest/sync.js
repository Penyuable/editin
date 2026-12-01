// k6 load test for the project sync endpoints (TUGAS 7.2).
//   k6 run -e BASE_URL=https://staging-api.klipr.app loadtest/sync.js
// Each VU registers once, then loops: delta list, PUT with If-Match (creates/updates),
// deliberate stale PUT (expects 409), GET by id.
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend } from 'k6/metrics';
import exec from 'k6/execution';

const BASE = __ENV.BASE_URL || 'http://localhost:8080';
const putLatency = new Trend('put_project_ms');

export const options = {
  scenarios: {
    sync: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '1m', target: 50 },
        { duration: '3m', target: 200 },
        { duration: '1m', target: 0 },
      ],
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    'http_req_duration{name:list}': ['p(95)<300'],
    'http_req_duration{name:put}': ['p(95)<500'],
    'http_req_duration{name:get}': ['p(95)<300'],
  },
};

function uid() {
  return Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 12);
}

function projectDoc(id, name) {
  const clips = [];
  for (let i = 0; i < 20; i++) {
    clips.push({ id: `clp_${i}`, kind: 'video', mediaId: 'med_1', start: i * 3, in: 0, out: 3, speed: 1,
      transform: { position: { value: [0, 0] }, scale: { value: 1 }, rotation: { value: 0 }, opacity: { value: 1 } },
      effects: [], grade: { exposure: 0.1, contrast: 0, highlights: 0, shadows: 0, temperature: 0, tint: 0, saturation: 0, curves: {}, hsl: {} },
      volume: 1, fadeIn: 0, fadeOut: 0 });
  }
  return { name, data: { schemaVersion: 1, id, name, canvas: { width: 1080, height: 1920, fps: 30, background: '#000000ff' },
    tracks: [{ id: 'trk_v1', type: 'video', muted: false, hidden: false, clips }],
    media: [{ id: 'med_1', kind: 'video', localUri: 'file:///x.mp4', hash: 'sha256:' + '0'.repeat(64), duration: 60, width: 1920, height: 1080, fps: 30, hasAudio: true }] } };
}

const state = {};

function session() {
  const vu = exec.vu.idInTest;
  if (state[vu]) return state[vu];
  const email = `load_${vu}_${uid()}@example.com`;
  const r = http.post(`${BASE}/v1/auth/register`, JSON.stringify({ email, password: 'load-test-password' }), { headers: { 'Content-Type': 'application/json' }, tags: { name: 'register' } });
  check(r, { registered: (x) => x.status === 201 });
  state[vu] = { token: r.json('accessToken'), projectId: `prj_${uid()}`, version: 0 };
  return state[vu];
}

export default function () {
  const s = session();
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${s.token}` };

  const list = http.get(`${BASE}/v1/projects?updated_since=1970-01-01T00:00:00Z&limit=50`, { headers, tags: { name: 'list' } });
  check(list, { 'list 200': (r) => r.status === 200 });

  const put = http.put(`${BASE}/v1/projects/${s.projectId}`, JSON.stringify(projectDoc(s.projectId, `load ${Date.now()}`)),
    { headers: { ...headers, 'If-Match': String(s.version) }, tags: { name: 'put' } });
  putLatency.add(put.timings.duration);
  check(put, { 'put 200/201': (r) => r.status === 200 || r.status === 201 });
  if (put.status === 200 || put.status === 201) s.version = put.json('version');

  const stale = http.put(`${BASE}/v1/projects/${s.projectId}`, JSON.stringify(projectDoc(s.projectId, 'stale')),
    { headers: { ...headers, 'If-Match': String(Math.max(0, s.version - 1)) }, tags: { name: 'put_stale' }, responseCallback: http.expectedStatuses(409) });
  check(stale, { 'stale put 409': (r) => r.status === 409 });

  const get = http.get(`${BASE}/v1/projects/${s.projectId}`, { headers, tags: { name: 'get' } });
  check(get, { 'get 200': (r) => r.status === 200 });

  sleep(1);
}
