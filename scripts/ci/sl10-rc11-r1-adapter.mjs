// Sanitized SL10-RC11-R1 Real Authenticated Application Adapter (Node.js 24, zero mocks/bypasses).
// Implements ALL 20 approved staging acceptance scenarios (S01-S20) against real RC10 endpoints & RPCs,
// strict authoritative SQL 0025 answer acknowledgement parity (F01), bounded constant-memory latency
// reservoir tracking, multi-scope memory telemetry (generator + app worker /proc + cgroup v2),
// distinct actor coverage per time bucket, full-cohort endurance wave rotation, and conjunctive verdict reducer.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import { channel, tracingChannel } from 'node:diagnostics_channel';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import {
  SL10_RC11_R1_RUNNER_ID,
  assertRc11SafetyBoundary,
  computeRc11RunTimeoutBudget,
} from './sl10-rc11-r1-continuity-contract.mjs';
import { validateSaveAnswerBatchEnvelope } from './sl10-rc11-r1-ack-contract.mjs';

export { SL10_RC11_R1_RUNNER_ID, computeRc11RunTimeoutBudget };

const S13_SAMPLE_LIMIT = 96;
const S13_HEADER = 'x-mas-s13-observation';
const S13_PHASE_FIELDS = [
  'serviceMs', 'beforeHandlerMs', 'handlerToFinishMs', 'poolAcquireMs', 'poolAcquireCount',
  'poolWaitingOnAcquire', 'queryRoundTripMs', 'authQueryMs', 'scopeQueryMs', 'projectionQueryMs',
  'queryCount', 'workerLoopMaxMs', 'workerLoopUtilization', 'workerUserCpuMs', 'workerSystemCpuMs',
];
const roundedMs = (n) => Number(n.toFixed(2));

// Loaded only by the optional diagnostic worker. All measured pg operations use its promise API.
export function installS13WorkerObserver(pg, emit) {
  const records = new WeakMap();
  const ids = new Set();
  const context = new AsyncLocalStorage();
  const handlerStart = tracingChannel('fastify.request.handler').start;
  const requestStart = channel('http.server.request.start');
  const responseFinish = channel('http.server.response.finish');
  const loop = monitorEventLoopDelay({ resolution: 10 });
  let workerBaseline = null;
  const onStart = ({ request }) => {
    const id = Number(request.headers[S13_HEADER]);
    if (!Number.isInteger(id) || id < 1 || id > S13_SAMPLE_LIMIT || ids.has(id)) return;
    if (!workerBaseline) {
      workerBaseline = { loop: performance.eventLoopUtilization(), cpu: process.cpuUsage() };
      loop.enable();
    }
    ids.add(id);
    records.set(request, {
      id, start: performance.now(), handlerAt: null, poolAcquireMs: 0, poolAcquireCount: 0,
      poolWaitingOnAcquire: 0, queryRoundTripMs: 0, authQueryMs: 0, scopeQueryMs: 0,
      projectionQueryMs: 0, queryCount: 0,
    });
  };
  const onFinish = ({ request }) => {
    const sample = records.get(request);
    if (!sample) return;
    records.delete(request);
    const finish = performance.now();
    const { start, handlerAt, ...values } = sample;
    const cpu = process.cpuUsage(workerBaseline.cpu);
    emit({
      ...values,
      serviceMs: finish - start,
      beforeHandlerMs: handlerAt === null ? null : handlerAt - start,
      handlerToFinishMs: handlerAt === null ? null : finish - handlerAt,
      workerLoopMaxMs: loop.max / 1e6,
      workerLoopUtilization: performance.eventLoopUtilization(workerBaseline.loop).utilization,
      workerUserCpuMs: cpu.user / 1000,
      workerSystemCpuMs: cpu.system / 1000,
    });
  };
  requestStart.subscribe(onStart);
  responseFinish.subscribe(onFinish);
  handlerStart.bindStore(context, ({ request }) => {
    const sample = records.get(request.raw);
    if (sample) sample.handlerAt = performance.now();
    return sample;
  });

  const connect = pg.Pool.prototype.connect;
  const query = pg.Client.prototype.query;
  pg.Pool.prototype.connect = function (...args) {
    const sample = context.getStore();
    const start = sample ? performance.now() : 0;
    const waiting = this.waitingCount;
    const result = Reflect.apply(connect, this, args);
    if (sample && result instanceof Promise) {
      sample.poolWaitingOnAcquire = Math.max(sample.poolWaitingOnAcquire, waiting);
      sample.poolAcquireCount += 1;
      const finish = () => { sample.poolAcquireMs += performance.now() - start; };
      result.then(finish, finish);
    }
    return result;
  };
  pg.Client.prototype.query = function (...args) {
    const sample = context.getStore();
    const start = sample ? performance.now() : 0;
    const result = Reflect.apply(query, this, args);
    if (sample && result instanceof Promise) {
      const sql = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
      const phase = /rpc_internal_verify_session_and_credentials/.test(sql) ? 'authQueryMs'
        : /rpc_verify_monitoring_scope/.test(sql) ? 'scopeQueryMs'
          : /rpc_get_(?:proctor_room|admin_monitoring)_snapshot/.test(sql) ? 'projectionQueryMs' : null;
      sample.queryCount += 1;
      const finish = () => {
        const duration = performance.now() - start;
        sample.queryRoundTripMs += duration;
        if (phase) sample[phase] += duration;
      };
      result.then(finish, finish);
    }
    return result;
  };
  return () => {
    loop.disable();
    handlerStart.unbindStore(context);
    requestStart.unsubscribe(onStart);
    responseFinish.unsubscribe(onFinish);
    pg.Pool.prototype.connect = connect;
    pg.Client.prototype.query = query;
  };
}

export function sanitizeS13WorkerSample(sample) {
  if (!Number.isInteger(sample?.id) || sample.id < 1 || sample.id > S13_SAMPLE_LIMIT) return null;
  if (!Number.isFinite(sample.serviceMs) || sample.serviceMs < 0) return null;
  return {
    id: sample.id,
    ...Object.fromEntries(S13_PHASE_FIELDS.map((key) =>
      [key, Number.isFinite(sample[key]) && sample[key] >= 0 ? roundedMs(sample[key]) : null])),
  };
}

export function createS13ClientObserver() {
  const context = new AsyncLocalStorage();
  const requests = new WeakMap();
  const rows = [];
  const create = channel('undici:request:create');
  const send = channel('undici:client:sendHeaders');
  const headers = channel('undici:request:headers');
  const onCreate = ({ request }) => {
    const row = context.getStore();
    if (row) requests.set(request, row);
  };
  const onSend = ({ request }) => {
    const row = requests.get(request);
    if (row && row.sentAt === null) row.sentAt = performance.now();
  };
  const onHeaders = ({ request }) => {
    const row = requests.get(request);
    if (row) row.headersAt = performance.now();
  };
  create.subscribe(onCreate);
  send.subscribe(onSend);
  headers.subscribe(onHeaders);
  return {
    begin(kind, start) {
      if (rows.length >= S13_SAMPLE_LIMIT) return null;
      const row = { id: rows.length + 1, kind, start, sentAt: null, headersAt: null, end: null, status: 0, cache: null };
      rows.push(row);
      return row;
    },
    fetch(row, work) { return context.run(row, work); },
    finish() {
      create.unsubscribe(onCreate);
      send.unsubscribe(onSend);
      headers.unsubscribe(onHeaders);
      return rows.map(({ start, sentAt, headersAt, end, ...row }) => ({
        ...row,
        httpMs: end === null ? null : roundedMs(end - start),
        beforeSendMs: sentAt === null ? null : roundedMs(sentAt - start),
        sendToHeadersMs: sentAt === null || headersAt === null ? null : roundedMs(headersAt - sentAt),
        afterHeadersMs: end === null || headersAt === null ? null : roundedMs(end - headersAt),
      }));
    },
  };
}

function readS13CpuStats() {
  try {
    const cgroup = /^0::(\/[a-zA-Z0-9_.\/-]+)$/m.exec(fs.readFileSync('/proc/self/cgroup', 'utf8'))?.[1];
    if (!cgroup || cgroup.split('/').includes('..')) return null;
    const findStats = (relative) => {
      try {
        const raw = fs.readFileSync('/sys/fs/cgroup' + relative + '/cpu.stat', 'utf8');
        return Object.fromEntries([...raw.matchAll(/^(usage_usec|nr_periods|nr_throttled|throttled_usec) (\d+)$/gm)]
          .map(([, key, value]) => [key, Number(value)]));
      } catch { return null; }
    };
    const slice = /^(.+\/mas-v4-staging-runner\.slice)(?:\/|$)/.exec(cgroup)?.[1];
    return { unit: findStats(cgroup), runnerSlice: slice ? findStats(slice) : null };
  } catch { return null; }
}

if (process.env.SL10_S13_BACKEND_OBSERVER === '1' && typeof process.send === 'function' &&
    process.env.NODE_ENV === 'test' && process.env.MAS_SERVER_HOST === '127.0.0.1' &&
    process.env.MAS_DB_HOST === '127.0.0.1' && process.env.MAS_DB_PORT === '55432' &&
    /^mas_v4_sl2_test_run_[a-f0-9]{12}$/.test(process.env.MAS_DB_NAME ?? '')) {
  const loadBackendModule = createRequire(path.join(process.cwd(), 'apps/server/package.json'));
  const detach = installS13WorkerObserver(loadBackendModule('pg'), (sample) => {
    if (process.connected) process.send({ s13Diagnostic: sanitizeS13WorkerSample(sample) }, () => {});
  });
  process.once('message', (message) => {
    if (message === 'S13_OBSERVATION_COMPLETE') detach();
  });
}

export const RC11_R1_RESOURCE_BUDGET = Object.freeze({
  runnerSliceName: 'mas-v4-staging-runner.slice',
  pgSliceName: 'mas-v4-staging-pg16.slice',
  memoryMaxBytes: 1610612736,
  memoryMaxLabel: '1536M',
  cpuQuotaPerSecUSec: '2s',
  cpuQuotaLabel: '200%',
  tasksMaxPerSlice: 256,
  pgMaxConnections: 40,
  pgSharedBuffers: '256MB',
  serverPoolMax: 24,
  realtimeMaxStreams: 700,
  mediaMaxInflightReads: 48,
  generatorSharesRunnerSlice: true,
  mayIncreaseWithoutOwnerApproval: false,
});

export const RC11_ADAPTIVE_STAGES = Object.freeze([
  { id: 'Ramp100', students: 96, teachers: 2, proctors: 1, admins: 1, totalUsers: 100, defaultSec: 180 },
  { id: 'Ramp250', students: 240, teachers: 5, proctors: 3, admins: 2, totalUsers: 250, defaultSec: 240 },
  { id: 'Operational12Room', students: 427, teachers: 6, proctors: 12, admins: 5, totalUsers: 450, defaultSec: 300 },
  { id: 'Ramp427', students: 410, teachers: 8, proctors: 6, admins: 3, totalUsers: 427, defaultSec: 300 },
  { id: 'Ramp500', students: 480, teachers: 10, proctors: 7, admins: 3, totalUsers: 500, defaultSec: 300 },
  { id: 'Ramp750', students: 720, teachers: 15, proctors: 11, admins: 4, totalUsers: 750, defaultSec: 360 },
  { id: 'Ramp850', students: 816, teachers: 17, proctors: 13, admins: 4, totalUsers: 850, defaultSec: 420 },
  { id: 'Ramp1000', students: 960, teachers: 20, proctors: 15, admins: 5, totalUsers: 1000, defaultSec: 600 },
]);

export const RC11_PROFILES = Object.freeze({
  Mixed1000: Object.freeze({ name: 'Mixed1000', students: 960, teachers: 20, proctors: 15, admins: 5, total: 1000 }),
  StudentOnly1000: Object.freeze({ name: 'StudentOnly1000', students: 1000, teachers: 0, proctors: 0, admins: 0, total: 1000 }),
  Endurance7200s: Object.freeze({ name: 'Endurance7200s', students: 960, teachers: 20, proctors: 15, admins: 5, total: 1000, requiredDurationSec: 7200 }),
});

export const RC11_SAFETY_THRESHOLDS = Object.freeze({
  maxUsersCeiling: 1000,
  requiredEnduranceDurationSec: 7200,
  maxUnexpected5xxPct: 0.1,
  maxTimeoutRatePct: 0.2,
  maxLostAnswers: 0,
  maxCrossUserExposure: 0,
  maxDuplicateAcceptedSubmissions: 0,
  maxFalseSavedOrSubmittedIndicators: 0,
  maxUnauthorizedOperations: 0,
  maxRejectedDomainWrites: 0,
  maxUnplannedRestartsInOrdinaryEndurance: 0,
  maxPoolWaitQueueRatio: 0.5,
  maxAutosaveP95Ms: 400,
  maxSubmitP95Ms: 800,
  maxSnapshotP95Ms: 120,
  maxMediaP95Ms: 800,
  maxMemoryGrowthPctDuringEndurance: 30,
  maxGeneratorEventLoopP99Ms: 150,
});

export const RC11_TWENTY_SCENARIOS = Object.freeze([
  { id: 'S01_SYNC_LOGIN_1000', order: 1, title: 'Login tersinkronisasi akun sintetis (SAS + tolak anonim 401)', roles: ['SISWA', 'GURU', 'PENGAWAS', 'ADMIN'], endpointClass: 'auth', faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S02_SYNC_ADMISSION', order: 2, title: 'Admisi ujian resmi tersinkronisasi & tolak token salah', roles: ['SISWA'], endpointClass: 'exam_lifecycle', faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S03_QUESTION_DELIVERY', order: 3, title: 'Pengiriman butir soal bersamaan tanpa kebocoran kunci/pembahasan', roles: ['SISWA'], endpointClass: 'exam_read', faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S04_INTENSIVE_NAV', order: 4, title: 'Navigasi intensif & penanda ragu-ragu', roles: ['SISWA'], endpointClass: 'autosave', faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S05_ANSWER_CHURN', order: 5, title: 'Mutasi jawaban berulang & penolakan replay revisi usang', roles: ['SISWA'], endpointClass: 'autosave', faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S06_SYNC_AUTOSAVE', order: 6, title: 'Autosave delta dengan verifikasi revisi per-butir & DB PG16', roles: ['SISWA'], endpointClass: 'autosave', faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S07_MEDIA_DELIVERY', order: 7, title: 'Pengiriman media privat terotorisasi', roles: ['SISWA'], endpointClass: 'media', faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S08_PAGE_REFRESH', order: 8, title: 'Muat ulang & pemulihan status draf', roles: ['SISWA'], endpointClass: 'exam_lifecycle', faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S09_RECONNECT_SYNC', order: 9, title: 'Rekoneksi terkendali & pengurasan draf luring', roles: ['SISWA'], endpointClass: 'autosave', faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S10_TOKEN_REFRESH', order: 10, title: 'Rotasi penyegaran token sah & tolak replay', roles: ['SISWA', 'GURU', 'PENGAWAS', 'ADMIN'], endpointClass: 'auth', faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S11_SYNC_SUBMIT', order: 11, title: 'Pengumpulan bersamaan, tanda terima server, pasca-submit fail-closed', roles: ['SISWA'], endpointClass: 'submit', faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S12_DUP_SUBMIT_IDEMPOTENCY', order: 12, title: 'Pengumpulan ganda terbatas (duplicate=true, 1 hasil)', roles: ['SISWA'], endpointClass: 'submit', faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S13_MIXED_4_ROLES_960_20_15_5', order: 13, title: 'Beban campuran 4 peran, katalog, snapshot, & continuity', roles: ['SISWA', 'GURU', 'PENGAWAS', 'ADMIN'], endpointClass: 'snapshot', faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S14_LIVE_CORRECTIONS', order: 14, title: 'Koreksi soal live terotorisasi (ACX + hash)', roles: ['GURU', 'ADMIN'], endpointClass: 'lcr', faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S15_TARGETED_NOTICES', order: 15, title: 'Notifikasi revisi terarah + SSE', roles: ['SISWA', 'PENGAWAS'], endpointClass: 'realtime', faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S16_PG_TX_PRESSURE', order: 16, title: 'Tekanan transaksi PG16 & inspeksi pg_stat_activity', roles: ['SISWA', 'GURU', 'PENGAWAS', 'ADMIN'], endpointClass: 'autosave', faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S17_CONTROLLED_NET_FAULT', order: 17, title: 'Injeksi gangguan TCP terkendali (bukti terpisah)', roles: ['SISWA'], endpointClass: 'fault_net', faultInjection: true, separateFaultEvidenceRequired: true },
  { id: 'S18_CONTROLLED_WORKER_FAULT', order: 18, title: 'Kegagalan pekerja backend terkendali (bukti terpisah)', roles: ['SISWA', 'ADMIN'], endpointClass: 'fault_worker', faultInjection: true, separateFaultEvidenceRequired: true },
  { id: 'S19_INTERRUPTION_RECOVERY', order: 19, title: 'Pemulihan sesi pasca pekerja hidup ulang', roles: ['SISWA', 'PENGAWAS'], endpointClass: 'autosave', faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S20_ENDURANCE_7200S', order: 20, title: 'Endurance gelombang rotasi penuh & konsistensi continuity', roles: ['SISWA', 'GURU', 'PENGAWAS', 'ADMIN'], endpointClass: 'autosave', faultInjection: false, separateFaultEvidenceRequired: false },
]);

// Route-level & actor-role latency classification (strictly NEVER infers monitoring from scenario endpointClass).
// Keeps autosave/submit/media/proctorSnapshot/adminMonitoring/guruOps/realtime strictly separated so slow monitoring
// or fast student autosaves can never conceal each other.
export function classifyObservedHttpLatency(
  method,
  urlPath,
  { actorRole = null, cacheOutcome = null, faultInjection = false, isExpectedRejection = false } = {}
) {
  if (faultInjection || isExpectedRejection) return null;
  const cleanMethod = String(method || 'GET').toUpperCase();
  const cleanPath = String(urlPath || '').split('?')[0];
  const role = actorRole ? String(actorRole).toUpperCase() : null;
  const phase = cacheOutcome === 'MISS' ? 'cold' : cacheOutcome === 'HIT' ? 'warm' : null;

  if (cleanMethod === 'POST' && cleanPath === '/api/database/rpc/rpc_save_answer_batch') {
    return { bucket: 'autosave', alsoSnapshot: false, cachePhase: null };
  }
  if (cleanMethod === 'POST' && cleanPath === '/api/database/rpc/rpc_submit_exam_attempt') {
    return { bucket: 'submit', alsoSnapshot: false, cachePhase: null };
  }
  if (cleanMethod === 'GET' && cleanPath === '/functions/exam-media-guard') {
    return { bucket: 'media', alsoSnapshot: false, cachePhase: null };
  }
  if (cleanMethod === 'POST' && cleanPath === '/api/database/rpc/rpc_get_admin_monitoring_snapshot') {
    return { bucket: 'adminMonitoring', alsoSnapshot: true, cachePhase: phase };
  }
  if (cleanMethod === 'POST' && cleanPath === '/api/database/rpc/rpc_get_proctor_room_snapshot') {
    return role === 'ADMIN'
      ? { bucket: 'adminMonitoring', alsoSnapshot: true, cachePhase: phase }
      : { bucket: 'proctorSnapshot', alsoSnapshot: true, cachePhase: phase };
  }
  if (cleanMethod === 'GET' && cleanPath === '/api/monitoring/admin/snapshot') {
    return { bucket: 'adminMonitoring', alsoSnapshot: true, cachePhase: phase };
  }
  if (cleanMethod === 'GET' && cleanPath === '/api/monitoring/proctor/snapshot') {
    return { bucket: 'proctorSnapshot', alsoSnapshot: true, cachePhase: phase };
  }
  if ((cleanPath.startsWith('/api/admin/catalog/') || cleanPath.startsWith('/api/lcr/')) && role === 'GURU') {
    return { bucket: 'guruOps', alsoSnapshot: false, cachePhase: null };
  }
  if (cleanMethod === 'GET' && cleanPath === '/api/realtime/stream') {
    return { bucket: 'realtime', alsoSnapshot: false, cachePhase: null };
  }
  return null;
}

const EVIDENCE_ENDPOINTS = new Set([
  '/api/auth/login', '/api/auth/me', '/api/auth/refresh',
  '/api/admin/catalog/packages', '/api/admin/catalog/questions', '/api/admin/observability', '/api/admin/server-health',
  '/api/announcements/active', '/api/exam/continuity/status', '/functions/exam-media-guard',
  '/api/lcr/questions/revise', '/api/lcr/questions/state',
  '/api/lcr/attempts/:attemptId/notices', '/api/lcr/attempts/:attemptId/notices/resolve',
  '/api/media/reconcile', '/api/media/status', '/api/realtime/status', '/api/realtime/stream',
  '/api/monitoring/admin/snapshot', '/api/monitoring/proctor/snapshot',
  ...[
    'rpc_get_admin_monitoring_snapshot', 'rpc_get_attempt_questions', 'rpc_get_exam_continuity_status',
    'rpc_get_my_auth_context', 'rpc_get_proctor_room_snapshot', 'rpc_resume_official_exam',
    'rpc_save_answer_batch', 'rpc_start_official_exam', 'rpc_submit_exam_attempt', 'rpc_verify_monitoring_scope',
  ].map((rpc) => `/api/database/rpc/${rpc}`),
]);
const EVIDENCE_CODES = new Set([
  '42501', '57014', '55P03', '40P01', '40001', '22023', '23505', '23503', '23514', '23502', 'P0002',
  'INTERNAL_SERVER_ERROR', 'INTERNAL_ERROR', 'GATEWAY_TIMEOUT', 'REQUEST_TIMEOUT', 'DB_QUERY_TIMEOUT',
  'DB_COMMIT_AMBIGUOUS', 'DB_TRANSACTION_ROLLED_BACK', 'BAD_REQUEST', 'FORBIDDEN', 'UNAUTHORIZED',
  'NOT_FOUND', 'RATE_LIMITED', 'TOO_MANY_REQUESTS', 'SERVICE_UNAVAILABLE', 'SESSION_FENCED_OR_REVOKED',
  'TRANSPORT_TIMEOUT', 'TRANSPORT_ABORTED', 'TRANSPORT_ERROR', 'UNCLASSIFIED',
  'INVALID_ACCESS_TOKEN', 'ACCESS_TOKEN_EXPIRED', 'INVALID_REFRESH_TOKEN', 'REFRESH_TOKEN_EXPIRED',
  'REFRESH_TOKEN_REPLAY_DETECTED', 'SESSION_EXPIRED', 'SESSION_NOT_ACTIVE',
]);
const ADMISSION_CLASSES = new Set([
  'AUTH_LOGIN', 'AUTH_REFRESH', 'ENTRY_TOKEN', 'ANSWER_SAVE', 'SUBMIT_RECOVERY', 'INTEGRITY_EVENT',
  'READ_CHEAP', 'SNAPSHOT_EXPORT', 'ADMIN_MONITORING', 'PROCTOR_MONITORING', 'STAFF_CATALOG',
  'MEDIA_STREAM', 'SSE_OPEN', 'UNKNOWN_RPC',
]);
const ADMISSION_REASONS = new Set(['CONCURRENCY_SATURATED', 'ACTOR_RATE_LIMITED', 'IP_RATE_LIMITED']);

export function sanitizeRampAdmissionEvidence(status, details, retryAfter) {
  if (status !== 429) return {};
  const retry = typeof retryAfter === 'string' && /^[0-9]{1,5}$/.test(retryAfter) ? Number(retryAfter) : retryAfter;
  return {
    admissionClass: ADMISSION_CLASSES.has(details?.admissionClass) ? details.admissionClass : null,
    admissionReason: ADMISSION_REASONS.has(details?.admissionReason) ? details.admissionReason : null,
    retryAfterSeconds: Number.isInteger(retry) && retry >= 1 && retry <= 86_400 ? retry : null,
  };
}

export function sanitizeRampHttpFailure(method, urlPath, status, ...codes) {
  const cleanPath = String(urlPath ?? '').split('?')[0];
  const normalizedPath = cleanPath.replace(/^\/api\/lcr\/attempts\/[^/]+\/notices(?=\/resolve$|$)/, '/api/lcr/attempts/:attemptId/notices');
  return {
    m: method === 'GET' || method === 'POST' ? method : 'OTHER',
    p: EVIDENCE_ENDPOINTS.has(normalizedPath) ? normalizedPath : 'OTHER',
    st: Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0,
    code: codes.find((code) => EVIDENCE_CODES.has(code)) ?? 'UNCLASSIFIED',
  };
}

// A fetch deadline covers body reads as well as headers and is released when the operation settles.
export async function fetchRampResponse(url, options, timeoutMs, rawBytes) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('Ramp HTTP deadline elapsed', 'TimeoutError')), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    let bytes = null;
    let json = null;
    if (rawBytes && response.ok) {
      bytes = Buffer.from(await response.arrayBuffer());
    } else {
      const body = await response.text();
      try { json = JSON.parse(body); } catch { /* Non-JSON responses carry no parsed envelope. */ }
    }
    return {
      status: response.status, json, bytes, cacheOutcome: response.headers.get('x-mas-monitoring-cache'),
      ...sanitizeRampAdmissionEvidence(response.status, json, response.headers.get('retry-after')),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function summarizeLatenciesMs(samples) {
  const arr = (samples || []).filter((n) => typeof n === 'number' && Number.isFinite(n)).sort((a, b) => a - b);
  if (arr.length === 0) return { p50: 0, p95: 0, p99: 0, max: 0, count: 0 };
  const pct = (p) => arr[Math.min(arr.length - 1, Math.max(0, Math.ceil((p / 100) * arr.length) - 1))];
  return {
    p50: Number(pct(50).toFixed(2)),
    p95: Number(pct(95).toFixed(2)),
    p99: Number(pct(99).toFixed(2)),
    max: Number(arr[arr.length - 1].toFixed(2)),
    count: arr.length,
  };
}

// Constant-memory O(1) latency tracker (Algorithm R reservoir sampling capped at maxReservoir).
// Prevents unbounded array growth across multi-hour endurance workloads (7200s+).
export function createBoundedLatencyTracker(maxReservoir = 4096) {
  const cap = Math.max(64, Math.floor(Number(maxReservoir) || 4096));
  const reservoir = [];
  let totalCount = 0;
  let minVal = Infinity;
  let maxVal = 0;
  let sumVal = 0;
  let prngState = 0x9e3779b9;
  const nextRand = () => {
    // Deterministic xorshift32 (zero crypto overhead in hot path)
    prngState ^= prngState << 13;
    prngState ^= prngState >>> 17;
    prngState ^= prngState << 5;
    return (prngState >>> 0) / 0x100000000;
  };
  return {
    record(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return;
      totalCount += 1;
      if (ms < minVal) minVal = ms;
      if (ms > maxVal) maxVal = ms;
      sumVal += ms;
      if (reservoir.length < cap) {
        reservoir.push(ms);
      } else {
        const j = Math.floor(nextRand() * totalCount);
        if (j < cap) reservoir[j] = ms;
      }
    },
    reservoirSize() {
      return reservoir.length;
    },
    summarize() {
      if (totalCount === 0) {
        return { p50: 0, p95: 0, p99: 0, min: 0, max: 0, mean: 0, count: 0, reservoirSize: 0 };
      }
      const s = summarizeLatenciesMs(reservoir);
      return {
        p50: s.p50,
        p95: s.p95,
        p99: s.p99,
        min: Number(minVal.toFixed(2)),
        max: Number(maxVal.toFixed(2)),
        mean: Number((sumVal / totalCount).toFixed(2)),
        count: totalCount,
        reservoirSize: reservoir.length,
      };
    },
  };
}

export const RC11_POST_RESTART_WARMUP_SEC = 30;

export function resolvePostRestartWarmupSec({ enduranceSec = 180, smokeOnly = false, explicitWarmupSec = null } = {}) {
  if (explicitWarmupSec !== null && explicitWarmupSec !== undefined && Number.isFinite(Number(explicitWarmupSec))) {
    return Math.max(0, Math.min(60, Math.floor(Number(explicitWarmupSec))));
  }
  if (smokeOnly) return 0;
  const dur = Math.max(1, Math.floor(Number(enduranceSec) || 1));
  if (dur >= 60) return RC11_POST_RESTART_WARMUP_SEC;
  return Math.min(2, Math.max(1, Math.floor(dur / 2)));
}

export function resolveConcurrencySchedule({
  totalUsers = 100,
  studentCount = 96,
  explicitConcurrency = null,
  serverPoolMax = RC11_R1_RESOURCE_BUDGET.serverPoolMax,
} = {}) {
  const safeStudents = Math.max(1, Math.floor(Number(studentCount) || 1));
  const safePoolMax = Math.max(1, Math.min(RC11_R1_RESOURCE_BUDGET.serverPoolMax, Math.floor(Number(serverPoolMax) || 24)));
  const hasExplicit = explicitConcurrency !== null && explicitConcurrency !== undefined && Number.isFinite(Number(explicitConcurrency)) && Number(explicitConcurrency) > 0;
  if (hasExplicit) {
    const cap = Math.max(1, Math.min(safePoolMax, Math.floor(Number(explicitConcurrency)), safeStudents));
    return Object.freeze({
      totalUsers: Math.max(safeStudents, Math.floor(Number(totalUsers) || safeStudents)),
      studentCount: safeStudents,
      serverPoolMax: safePoolMax,
      authBurstConcurrency: Math.min(16, cap),
      syncBurstConcurrency: cap,
      steadyWaveConcurrency: cap,
      mediaBurstConcurrency: Math.min(16, cap),
    });
  }
  const syncBurstConcurrency = Math.min(safePoolMax, safeStudents);
  const authBurstConcurrency = Math.min(16, syncBurstConcurrency);
  const mediaBurstConcurrency = Math.min(16, syncBurstConcurrency);
  // Bounded below ApiAdmissionLimiter ANSWER_SAVE actorMaxPerWindow=90/min (~4 waves/sec -> <= 40 req/min/student for Ramp100)
  const steadyWaveConcurrency = Math.min(
    safePoolMax,
    Math.max(Math.min(10, safeStudents), Math.floor(safeStudents / 6)),
    safeStudents
  );
  return Object.freeze({
    totalUsers: Math.max(safeStudents, Math.floor(Number(totalUsers) || safeStudents)),
    studentCount: safeStudents,
    serverPoolMax: safePoolMax,
    authBurstConcurrency,
    syncBurstConcurrency,
    steadyWaveConcurrency,
    mediaBurstConcurrency,
  });
}

// Multi-scope memory snapshot: load generator (Node process.memoryUsage), app worker (/proc/<pid>/status on Linux
// + optional read-only /api/admin/server-health runtime metrics), and cgroup v2 (/sys/fs/cgroup/.../memory.current).
// Never fabricates unavailable host metrics and never calls global.gc().
export function captureMemorySnapshot({
  phase = 'sample',
  appWorkerPid = null,
  backendHealth = null,
  procRoot = '/proc',
  cgroupRoot = '/sys/fs/cgroup',
  procSelfCgroupPath = null,
} = {}) {
  const mu = process.memoryUsage();
  const generator = {
    pid: process.pid,
    rssBytes: mu.rss,
    heapUsedBytes: mu.heapUsed,
    heapTotalBytes: mu.heapTotal,
    externalBytes: mu.external,
    arrayBuffersBytes: mu.arrayBuffers ?? 0,
  };

  let appWorker = {
    available: false,
    pid: Number.isInteger(appWorkerPid) && appWorkerPid > 0 ? appWorkerPid : null,
    vmRssBytes: null,
    rssAnonBytes: null,
    rssFileBytes: null,
    rssShmemBytes: null,
    vmDataBytes: null,
    vmSizeBytes: null,
    vmPeakBytes: null,
    threads: null,
    healthEndpointAvailable: Boolean(backendHealth?.available),
    heapUsedBytes: backendHealth?.available ? backendHealth.heapUsedBytes ?? null : null,
    reportedRssBytes: backendHealth?.available ? backendHealth.rssBytes ?? null : null,
    uptimeSec: backendHealth?.available ? backendHealth.uptimeSec ?? null : null,
    poolTotal: backendHealth?.available ? backendHealth.poolTotal ?? null : null,
    poolIdle: backendHealth?.available ? backendHealth.poolIdle ?? null : null,
    poolWaiting: backendHealth?.available ? backendHealth.poolWaiting ?? null : null,
    realtimeStreams: backendHealth?.available ? backendHealth.realtimeStreams ?? null : null,
    reason: appWorkerPid ? (process.platform === 'linux' || procRoot !== '/proc' ? 'PROC_STATUS_UNAVAILABLE' : 'NON_LINUX_HOST') : 'NO_WORKER_PID',
  };

  if (Number.isInteger(appWorkerPid) && appWorkerPid > 0) {
    const statusPath = path.join(procRoot, String(appWorkerPid), 'status');
    try {
      if (fs.existsSync(statusPath)) {
        const txt = fs.readFileSync(statusPath, 'utf8');
        const parseKb = (key) => {
          const m = new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, 'm').exec(txt);
          return m ? Number(m[1]) * 1024 : null;
        };
        const tMatch = /^Threads:\s+(\d+)/m.exec(txt);
        const vmRssBytes = parseKb('VmRSS');
        if (vmRssBytes !== null) {
          appWorker = {
            ...appWorker,
            available: true,
            pid: appWorkerPid,
            vmRssBytes,
            rssAnonBytes: parseKb('RssAnon'),
            rssFileBytes: parseKb('RssFile'),
            rssShmemBytes: parseKb('RssShmem'),
            vmDataBytes: parseKb('VmData'),
            vmSizeBytes: parseKb('VmSize'),
            vmPeakBytes: parseKb('VmPeak'),
            threads: tMatch ? Number(tMatch[1]) : null,
            reason: 'PROC_STATUS_OK',
          };
        }
      }
    } catch {
      /* keep unavailable marker */
    }
  }

  let cgroup = {
    available: false,
    relPath: null,
    currentBytes: null,
    peakBytes: null,
    maxBytes: null,
  };
  try {
    const cgFile = procSelfCgroupPath ?? path.join(procRoot, 'self', 'cgroup');
    if (fs.existsSync(cgFile)) {
      const line = fs.readFileSync(cgFile, 'utf8').split(/\r?\n/).find((l) => l.startsWith('0:'));
      if (line) {
        const rel = line.split(':').slice(2).join(':').trim();
        if (rel.startsWith('/')) {
          const dir = path.join(cgroupRoot, rel.replace(/^\/+/, ''));
          const curPath = path.join(dir, 'memory.current');
          if (fs.existsSync(curPath)) {
            const curRaw = fs.readFileSync(curPath, 'utf8').trim();
            const pkPath = path.join(dir, 'memory.peak');
            const mxPath = path.join(dir, 'memory.max');
            const pkRaw = fs.existsSync(pkPath) ? fs.readFileSync(pkPath, 'utf8').trim() : null;
            const mxRaw = fs.existsSync(mxPath) ? fs.readFileSync(mxPath, 'utf8').trim() : null;
            cgroup = {
              available: true,
              relPath: rel,
              currentBytes: /^\d+$/.test(curRaw) ? Number(curRaw) : null,
              peakBytes: pkRaw && /^\d+$/.test(pkRaw) ? Number(pkRaw) : null,
              maxBytes: mxRaw && /^\d+$/.test(mxRaw) ? Number(mxRaw) : null,
            };
          }
        }
      }
    }
  } catch {
    /* keep unavailable marker */
  }

  return {
    phase,
    capturedAtUtc: new Date().toISOString(),
    generator,
    appWorker,
    cgroup,
  };
}

// Computes sustained-window memory growth honestly without inflating baselines, calling GC, or discarding raw phases.
// Uses deterministic endurance window (post-fixed-warmup S20 baseline -> S20 terminal reading) when S20 executed;
// reports generator, app worker (/proc/<pid>/status + optional /api/admin/server-health heap/pool), pre-S18 warm,
// post-S18 cold, cold-to-end growth, and cgroup v2 transparently.
export function computeEnduranceMemoryTelemetry({
  coldStart,
  preRestartWarm = null,
  postRestartCold = null,
  warmupStart = null,
  enduranceStart,
  enduranceEnd,
  teardown = null,
  samples = [],
  warmupInfo = null,
} = {}) {
  const base = enduranceStart ?? coldStart;
  const term = enduranceEnd ?? teardown ?? base;
  const windowType = enduranceStart && enduranceEnd ? 'SUSTAINED_ENDURANCE_POST_WARMUP' : 'FULL_RUN_NO_S20';
  const pct = (a, b) => (a > 0 && Number.isFinite(b) ? Number((((b - a) * 100) / a).toFixed(2)) : 0);

  const allSnaps = [coldStart, preRestartWarm, postRestartCold, warmupStart, enduranceStart, ...samples, enduranceEnd, teardown].filter(Boolean);
  const enduranceSnaps = [enduranceStart, ...samples, enduranceEnd].filter(Boolean);

  const genPeakRss = allSnaps.reduce((mx, s) => Math.max(mx, s.generator?.rssBytes ?? 0), 0);
  const genEndurancePeakRss = enduranceSnaps.reduce((mx, s) => Math.max(mx, s.generator?.rssBytes ?? 0), 0);
  const genEnduranceRssGrowthPct = pct(base?.generator?.rssBytes ?? 0, term?.generator?.rssBytes ?? 0);
  const genEnduranceHeapGrowthPct = pct(base?.generator?.heapUsedBytes ?? 0, term?.generator?.heapUsedBytes ?? 0);
  const genColdToEndRssGrowthPct = pct(coldStart?.generator?.rssBytes ?? 0, term?.generator?.rssBytes ?? 0);

  const workerPreRestartRss = preRestartWarm?.appWorker?.available ? preRestartWarm.appWorker.vmRssBytes : null;
  const workerPostRestartColdRss = postRestartCold?.appWorker?.available ? postRestartCold.appWorker.vmRssBytes : null;
  const workerBaseRss = base?.appWorker?.available ? base.appWorker.vmRssBytes : null;
  const workerEndRss = term?.appWorker?.available ? term.appWorker.vmRssBytes : null;
  const workerPeakRss = enduranceSnaps.reduce(
    (mx, s) => (s.appWorker?.available ? Math.max(mx, s.appWorker.vmRssBytes ?? 0) : mx),
    0
  );
  const appWorkerEnduranceRssGrowthPct =
    workerBaseRss !== null && workerEndRss !== null ? pct(workerBaseRss, workerEndRss) : null;
  const appWorkerPostRestartColdToEndPct =
    workerPostRestartColdRss !== null && workerEndRss !== null ? pct(workerPostRestartColdRss, workerEndRss) : null;

  const workerBaseHeap = base?.appWorker?.healthEndpointAvailable ? base.appWorker.heapUsedBytes : null;
  const workerEndHeap = term?.appWorker?.healthEndpointAvailable ? term.appWorker.heapUsedBytes : null;
  const workerPeakHeap = enduranceSnaps.reduce(
    (mx, s) => (s.appWorker?.healthEndpointAvailable && Number.isFinite(s.appWorker.heapUsedBytes) ? Math.max(mx, s.appWorker.heapUsedBytes) : mx),
    0
  );
  const appWorkerEnduranceHeapGrowthPct =
    workerBaseHeap !== null && workerEndHeap !== null ? pct(workerBaseHeap, workerEndHeap) : null;
  const workerPeakPoolTotal = enduranceSnaps.reduce(
    (mx, s) => (s.appWorker?.healthEndpointAvailable && Number.isFinite(s.appWorker.poolTotal) ? Math.max(mx, s.appWorker.poolTotal) : mx),
    -1
  );
  const workerPeakPoolWaiting = enduranceSnaps.reduce(
    (mx, s) => (s.appWorker?.healthEndpointAvailable && Number.isFinite(s.appWorker.poolWaiting) ? Math.max(mx, s.appWorker.poolWaiting) : mx),
    -1
  );

  const cgPeak = allSnaps.reduce((mx, s) => (s.cgroup?.available ? Math.max(mx, s.cgroup.currentBytes ?? 0) : mx), 0);
  const cgLast = [...allSnaps].reverse().find((s) => s.cgroup?.available)?.cgroup ?? null;

  const effectiveEnduranceGrowthPct = Number(
    Math.max(
      0,
      genEnduranceRssGrowthPct,
      appWorkerEnduranceRssGrowthPct !== null ? appWorkerEnduranceRssGrowthPct : 0
    ).toFixed(2)
  );

  // Bounded compact sample series (max 16 points) preserving lifecycle milestones transparently
  const prefixMilestones = [preRestartWarm, postRestartCold, warmupStart].filter(Boolean);
  const maxReportSamples = 16;
  const remainingSlots = Math.max(2, maxReportSamples - prefixMilestones.length);
  const compactEnduranceSamples =
    samples.length <= remainingSlots
      ? samples
      : Array.from({ length: remainingSlots }, (_, i) => samples[Math.floor((i * (samples.length - 1)) / (remainingSlots - 1))]);
  const compactSamples = [...prefixMilestones, ...compactEnduranceSamples].slice(0, maxReportSamples);

  return {
    measurementWindow: windowType,
    thresholdPct: RC11_SAFETY_THRESHOLDS.maxMemoryGrowthPctDuringEndurance,
    effectiveEnduranceGrowthPct,
    warmup: warmupInfo ?? null,
    generator: {
      scope: 'LOAD_GENERATOR_NODE_PROCESS',
      coldStartRssBytes: coldStart?.generator?.rssBytes ?? 0,
      coldStartHeapUsedBytes: coldStart?.generator?.heapUsedBytes ?? 0,
      enduranceBaselineRssBytes: base?.generator?.rssBytes ?? 0,
      enduranceBaselineHeapUsedBytes: base?.generator?.heapUsedBytes ?? 0,
      enduranceBaselineHeapTotalBytes: base?.generator?.heapTotalBytes ?? 0,
      enduranceBaselineExternalBytes: base?.generator?.externalBytes ?? 0,
      enduranceBaselineArrayBuffersBytes: base?.generator?.arrayBuffersBytes ?? 0,
      endurancePeakRssBytes: genEndurancePeakRss,
      enduranceEndRssBytes: term?.generator?.rssBytes ?? 0,
      enduranceEndHeapUsedBytes: term?.generator?.heapUsedBytes ?? 0,
      enduranceEndHeapTotalBytes: term?.generator?.heapTotalBytes ?? 0,
      enduranceEndExternalBytes: term?.generator?.externalBytes ?? 0,
      enduranceEndArrayBuffersBytes: term?.generator?.arrayBuffersBytes ?? 0,
      fullRunPeakRssBytes: genPeakRss,
      teardownRssBytes: teardown?.generator?.rssBytes ?? null,
      enduranceRssGrowthPct: genEnduranceRssGrowthPct,
      enduranceHeapUsedGrowthPct: genEnduranceHeapGrowthPct,
      coldToEndRssGrowthPct: genColdToEndRssGrowthPct,
    },
    appWorker: {
      scope: 'BACKEND_APP_WORKER_PROC_STATUS',
      samplingAvailable: workerBaseRss !== null && workerEndRss !== null,
      pid: term?.appWorker?.pid ?? base?.appWorker?.pid ?? null,
      preRestartWarmPid: preRestartWarm?.appWorker?.pid ?? null,
      preRestartWarmVmRssBytes: workerPreRestartRss,
      postRestartColdVmRssBytes: workerPostRestartColdRss,
      postRestartColdToEndVmRssGrowthPct: appWorkerPostRestartColdToEndPct,
      enduranceBaselineVmRssBytes: workerBaseRss,
      endurancePeakVmRssBytes: workerPeakRss > 0 ? workerPeakRss : null,
      enduranceEndVmRssBytes: workerEndRss,
      enduranceVmRssGrowthPct: appWorkerEnduranceRssGrowthPct,
      enduranceBaselineRssAnonBytes: base?.appWorker?.rssAnonBytes ?? null,
      enduranceEndRssAnonBytes: term?.appWorker?.rssAnonBytes ?? null,
      healthEndpointAvailable: Boolean(workerBaseHeap !== null && workerEndHeap !== null),
      enduranceBaselineHeapUsedBytes: workerBaseHeap,
      endurancePeakHeapUsedBytes: workerPeakHeap > 0 ? workerPeakHeap : null,
      enduranceEndHeapUsedBytes: workerEndHeap,
      enduranceHeapUsedGrowthPct: appWorkerEnduranceHeapGrowthPct,
      endurancePeakPoolTotal: workerPeakPoolTotal >= 0 ? workerPeakPoolTotal : null,
      endurancePeakPoolWaiting: workerPeakPoolWaiting >= 0 ? workerPeakPoolWaiting : null,
    },
    cgroup: {
      scope: 'SYSTEMD_RUNNER_SLICE_CGROUP_V2',
      samplingAvailable: Boolean(cgLast?.available),
      relPath: cgLast?.relPath ?? null,
      currentBytes: cgLast?.currentBytes ?? null,
      peakBytes: cgLast?.peakBytes ?? (cgPeak > 0 ? cgPeak : null),
      limitBytes: cgLast?.maxBytes ?? RC11_R1_RESOURCE_BUDGET.memoryMaxBytes,
    },
    phaseSamples: compactSamples.map((s) => ({
      phase: s.phase,
      t: s.capturedAtUtc,
      genRss: s.generator?.rssBytes ?? 0,
      genHeapUsed: s.generator?.heapUsedBytes ?? 0,
      genHeapTotal: s.generator?.heapTotalBytes ?? 0,
      genExternal: s.generator?.externalBytes ?? 0,
      genArrayBuffers: s.generator?.arrayBuffersBytes ?? 0,
      appVmRss: s.appWorker?.available ? s.appWorker.vmRssBytes : null,
      appRssAnon: s.appWorker?.available ? s.appWorker.rssAnonBytes ?? null : null,
      appHeapUsed: s.appWorker?.healthEndpointAvailable ? s.appWorker.heapUsedBytes ?? null : null,
      appPoolTotal: s.appWorker?.healthEndpointAvailable ? s.appWorker.poolTotal ?? null : null,
      cgCurrent: s.cgroup?.available ? s.cgroup.currentBytes : null,
    })),
  };
}

// Closes F01: Uses the exact same authoritative SQL 0025 acknowledgement contract as frontend answerAckContract.
// Never infers acceptance from HTTP 200, saved=true, accepted_items, missing item_acks, or submitted request data.
export function verifySaveBatchSemanticOutcome(httpRes, sentItems = [], requestContext = null) {
  const items = Array.isArray(sentItems) ? sentItems : [];
  const transportOk = Boolean(httpRes && httpRes.ok && httpRes.json);
  if (!transportOk) {
    return {
      transportOk: false,
      semanticOk: false,
      kind: 'TRANSPORT_ERROR',
      reason: `HTTP_${httpRes?.status ?? 0}`,
      confirmedCount: 0,
      staleCount: 0,
      unconfirmedCount: items.length,
      validation: null,
    };
  }

  const effCtx = requestContext ?? httpRes.requestContext;
  if (!effCtx || typeof effCtx !== 'object') {
    return {
      transportOk: true,
      semanticOk: false,
      kind: 'MALFORMED',
      reason: 'MISSING_REQUEST_CONTEXT_FOR_ACK_VALIDATION',
      confirmedCount: 0,
      staleCount: 0,
      unconfirmedCount: items.length,
      validation: null,
    };
  }

  const ctxWithSent = {
    attemptId: effCtx.attemptId,
    mode: effCtx.mode ?? 'OFFICIAL',
    sentItems: effCtx.sentItems ?? items,
    expectedOperationId: effCtx.expectedOperationId,
    expectedResetCount: effCtx.expectedResetCount,
    expectedAnswerResetAt: effCtx.expectedAnswerResetAt ?? null,
    expectedWriterLeaseEpoch: effCtx.expectedWriterLeaseEpoch ?? 0,
    heartbeat: effCtx.heartbeat ?? true,
  };

  const validation = validateSaveAnswerBatchEnvelope(httpRes.json, ctxWithSent);

  if (ctxWithSent.sentItems.length === 0) {
    const hbOk = validation.kind === 'HEARTBEAT_ACCEPTED';
    return {
      transportOk: true,
      semanticOk: hbOk,
      isHeartbeatOnly: true,
      kind: validation.kind,
      reason: validation.reason,
      confirmedCount: 0,
      staleCount: 0,
      unconfirmedCount: 0,
      validation,
    };
  }

  const fullOk = validation.kind === 'ALL_CONFIRMED' && validation.confirmedCount === ctxWithSent.sentItems.length;
  return {
    transportOk: true,
    semanticOk: fullOk,
    isHeartbeatOnly: false,
    kind: validation.kind,
    reason: validation.reason,
    confirmedCount: validation.confirmedCount,
    staleCount: validation.staleCount,
    unconfirmedCount: Math.max(0, ctxWithSent.sentItems.length - validation.confirmedCount),
    validation,
  };
}

export function createDistinctActorCoverageTracker({
  expectedRoles = ['SISWA', 'GURU', 'PENGAWAS', 'ADMIN'],
  bucketSec = 30,
  startMs = Date.now(),
  maxRetainedBuckets = 300,
} = {}) {
  const globalByRole = new Map(expectedRoles.map((r) => [r, new Set()]));
  const buckets = new Map();
  let totalSemanticWrites = 0;
  let totalRejectedDomainWrites = 0;

  return {
    recordActorActivity(role, actorId, { semanticWriteOk = null, nowMs = Date.now() } = {}) {
      if (!globalByRole.has(role)) globalByRole.set(role, new Set());
      if (actorId) globalByRole.get(role).add(String(actorId));
      const bIdx = Math.max(0, Math.floor((nowMs - startMs) / (bucketSec * 1000)));
      if (!buckets.has(bIdx)) {
        // Bound retained bucket map for ultra-long runs (keeps finalized counts while dropping old Sets)
        if (buckets.size >= maxRetainedBuckets) {
          const oldestKey = buckets.keys().next().value;
          const old = buckets.get(oldestKey);
          if (old && !old.finalized) {
            buckets.set(oldestKey, {
              bucketIndex: old.bucketIndex,
              finalized: true,
              distinctByRole: Object.fromEntries(Object.entries(old.actorsByRole).map(([k, s]) => [k, s.size])),
              semanticWrites: old.semanticWrites,
              rejectedDomainWrites: old.rejectedDomainWrites,
            });
          }
        }
        buckets.set(bIdx, {
          bucketIndex: bIdx,
          finalized: false,
          actorsByRole: Object.fromEntries(expectedRoles.map((r) => [r, new Set()])),
          semanticWrites: 0,
          rejectedDomainWrites: 0,
        });
      }
      const b = buckets.get(bIdx);
      if (!b.finalized) {
        if (!b.actorsByRole[role]) b.actorsByRole[role] = new Set();
        if (actorId) b.actorsByRole[role].add(String(actorId));
      }
      if (semanticWriteOk === true) {
        b.semanticWrites += 1;
        totalSemanticWrites += 1;
      } else if (semanticWriteOk === false) {
        b.rejectedDomainWrites += 1;
        totalRejectedDomainWrites += 1;
      }
    },
    summarize(configuredByRole = {}) {
      const distinctActiveByRole = {};
      const missingRequiredRoles = [];
      for (const role of expectedRoles) {
        const cnt = globalByRole.get(role)?.size ?? 0;
        distinctActiveByRole[role] = cnt;
        const cfgCnt = Number(configuredByRole[role] ?? 0);
        if (cfgCnt > 0 && cnt === 0) missingRequiredRoles.push(role);
      }
      const timeBuckets = [...buckets.values()]
        .sort((a, b) => a.bucketIndex - b.bucketIndex)
        .map((b) => ({
          bucketIndex: b.bucketIndex,
          distinctByRole: b.finalized
            ? b.distinctByRole
            : Object.fromEntries(Object.entries(b.actorsByRole).map(([k, s]) => [k, s.size])),
          semanticWrites: b.semanticWrites,
          rejectedDomainWrites: b.rejectedDomainWrites,
        }));
      return {
        distinctActiveByRole,
        missingRequiredRoles,
        totalSemanticWrites,
        totalRejectedDomainWrites,
        bucketSec,
        bucketCount: timeBuckets.length,
        timeBuckets: timeBuckets.slice(-24),
      };
    },
  };
}

export function reduceSuiteVerdict(ctx = {}) {
  const reasons = [];
  const smokeOnly = ctx.smokeOnly !== false;
  const hostExecutionOccurred = ctx.hostExecutionOccurred === true && !smokeOnly;

  if (Number(ctx.targetUsers ?? 0) > RC11_SAFETY_THRESHOLDS.maxUsersCeiling) {
    reasons.push(`STOP_OVER_CEILING:${ctx.targetUsers}>${RC11_SAFETY_THRESHOLDS.maxUsersCeiling}`);
  }
  if (ctx.profile === 'Sustained500_90m') {
    reasons.push('STOP_SUSTAINED500_90M_WAIVED_NOT_TESTED');
  }
  if (ctx.priorStagePassed === false) reasons.push('STOP_PRIOR_STAGE_FAILED');
  if (ctx.abortedReason) reasons.push(`STOP_ABORTED:${ctx.abortedReason}`);
  if (ctx.prodContinuityState !== undefined && ctx.prodContinuityState !== 'INACTIVE') {
    reasons.push(`STOP_PROD_CONTINUITY_${String(ctx.prodContinuityState).toUpperCase()}`);
  }

  const integrity = ctx.integrity ?? {};
  if ((integrity.lostAnswers ?? 0) > 0) reasons.push(`STOP_LOST_ANSWERS:${integrity.lostAnswers}`);
  if ((integrity.crossUserExposure ?? 0) > 0) reasons.push(`STOP_CROSS_USER_EXPOSURE:${integrity.crossUserExposure}`);
  if ((integrity.duplicateAcceptedSubmissions ?? 0) > 0) reasons.push(`STOP_DUPLICATE_SUBMISSION:${integrity.duplicateAcceptedSubmissions}`);
  if ((integrity.falseSavedOrSubmittedIndicators ?? 0) > 0) reasons.push(`STOP_FALSE_INDICATORS:${integrity.falseSavedOrSubmittedIndicators}`);
  if ((integrity.unauthorizedOperations ?? 0) > 0) reasons.push(`STOP_UNAUTHORIZED_OPS:${integrity.unauthorizedOperations}`);
  if ((integrity.unverifiedIntegrityChecks ?? 0) > 0) reasons.push(`STOP_UNVERIFIED_INTEGRITY:${integrity.unverifiedIntegrityChecks}`);
  if ((ctx.rejectedDomainWrites ?? 0) > 0) reasons.push(`STOP_REJECTED_DOMAIN_WRITES:${ctx.rejectedDomainWrites}`);
  if (!ctx.faultScenarioOnly && (integrity.unplannedRestarts ?? 0) > 0) {
    reasons.push(`STOP_UNPLANNED_RESTART:${integrity.unplannedRestarts}`);
  }

  const requiredScenarios = Array.isArray(ctx.requiredScenarios) ? ctx.requiredScenarios : [];
  const executedScenarios = Array.isArray(ctx.executedScenarios) ? ctx.executedScenarios : [];
  const execMap = new Map(executedScenarios.map((s) => [s.id, s]));
  for (const reqId of requiredScenarios) {
    const sc = execMap.get(reqId);
    if (!sc) {
      reasons.push(`STOP_MISSING_SCENARIO:${reqId}`);
    } else if (sc.status === 'FAIL' || sc.status === 'SKIPPED') {
      reasons.push(`STOP_SCENARIO_FAILED:${reqId}:${sc.status}`);
    }
  }

  const missingRoles = ctx.missingRequiredRoles ?? [];
  if (Array.isArray(missingRoles) && missingRoles.length > 0) {
    reasons.push(`STOP_MISSING_ROLE_COVERAGE:${missingRoles.join(',')}`);
  }

  const metrics = ctx.metrics ?? {};
  if ((metrics.unexpected5xxPct ?? 0) > RC11_SAFETY_THRESHOLDS.maxUnexpected5xxPct) {
    reasons.push(`STOP_5XX_PCT:${metrics.unexpected5xxPct}`);
  }
  if ((metrics.timeoutRatePct ?? 0) > RC11_SAFETY_THRESHOLDS.maxTimeoutRatePct) {
    reasons.push(`STOP_TIMEOUT_PCT:${metrics.timeoutRatePct}`);
  }
  if (metrics.autosaveP95Ms !== undefined && metrics.autosaveP95Ms > RC11_SAFETY_THRESHOLDS.maxAutosaveP95Ms) {
    reasons.push(`STOP_AUTOSAVE_P95:${metrics.autosaveP95Ms}`);
  }
  if (metrics.submitP95Ms !== undefined && metrics.submitP95Ms > RC11_SAFETY_THRESHOLDS.maxSubmitP95Ms) {
    reasons.push(`STOP_SUBMIT_P95:${metrics.submitP95Ms}`);
  }
  if (metrics.snapshotP95Ms !== undefined && metrics.snapshotP95Ms > RC11_SAFETY_THRESHOLDS.maxSnapshotP95Ms) {
    reasons.push(`STOP_SNAPSHOT_P95:${metrics.snapshotP95Ms}`);
  }
  if (metrics.proctorSnapshotP95Ms !== undefined && metrics.proctorSnapshotP95Ms > RC11_SAFETY_THRESHOLDS.maxSnapshotP95Ms) {
    reasons.push(`STOP_PROCTOR_SNAPSHOT_P95:${metrics.proctorSnapshotP95Ms}`);
  }
  if (metrics.adminMonitoringP95Ms !== undefined && metrics.adminMonitoringP95Ms > RC11_SAFETY_THRESHOLDS.maxSnapshotP95Ms) {
    reasons.push(`STOP_ADMIN_MONITORING_P95:${metrics.adminMonitoringP95Ms}`);
  }
  if (!smokeOnly && ctx.requireProctorMonitoringSamples === true && Number(metrics.proctorSnapshotCount ?? 0) < 1) {
    reasons.push('STOP_MISSING_PROCTOR_SNAPSHOT_SAMPLES:0');
  }
  if (!smokeOnly && ctx.requireAdminMonitoringSamples === true && Number(metrics.adminMonitoringCount ?? 0) < 1) {
    reasons.push('STOP_MISSING_ADMIN_MONITORING_SAMPLES:0');
  }
  if (metrics.mediaP95Ms !== undefined && metrics.mediaP95Ms > RC11_SAFETY_THRESHOLDS.maxMediaP95Ms) {
    reasons.push(`STOP_MEDIA_P95:${metrics.mediaP95Ms}`);
  }
  if (metrics.memoryGrowthPct !== undefined && metrics.memoryGrowthPct > RC11_SAFETY_THRESHOLDS.maxMemoryGrowthPctDuringEndurance) {
    reasons.push(`STOP_MEMORY_GROWTH_PCT:${metrics.memoryGrowthPct}`);
  }
  if (metrics.absoluteMemoryBytes !== undefined && metrics.absoluteMemoryBytes > RC11_R1_RESOURCE_BUDGET.memoryMaxBytes) {
    reasons.push(`STOP_ABSOLUTE_MEMORY_LIMIT:${metrics.absoluteMemoryBytes}>${RC11_R1_RESOURCE_BUDGET.memoryMaxBytes}`);
  }
  if (metrics.poolWaitQueueRatio !== undefined && metrics.poolWaitQueueRatio > RC11_SAFETY_THRESHOLDS.maxPoolWaitQueueRatio) {
    reasons.push(`STOP_POOL_WAIT_RATIO:${metrics.poolWaitQueueRatio}`);
  }
  if (ctx.generatorSaturated === true || (metrics.generatorEventLoopP99Ms ?? 0) > RC11_SAFETY_THRESHOLDS.maxGeneratorEventLoopP99Ms) {
    reasons.push(`STOP_GENERATOR_SATURATED:${metrics.generatorEventLoopP99Ms ?? 'true'}`);
  }
  if (!smokeOnly && ctx.concurrencyShortfallDetected === true) {
    reasons.push('STOP_CONCURRENCY_SHORTFALL');
  }

  const isEnduranceFullClaim = !smokeOnly && ctx.profile === 'Endurance7200s';
  if (isEnduranceFullClaim && Number(ctx.elapsedSec ?? 0) < RC11_SAFETY_THRESHOLDS.requiredEnduranceDurationSec) {
    reasons.push(`STOP_SHORT_ENDURANCE:${ctx.elapsedSec}<${RC11_SAFETY_THRESHOLDS.requiredEnduranceDurationSec}`);
  }
  if (ctx.cleanupOk === false) {
    reasons.push('STOP_CLEANUP_FAILED');
  }

  const dedupedReasons = [...new Set(reasons)];
  const shouldStop = dedupedReasons.length > 0;
  const acceptanceEligible = hostExecutionOccurred && !smokeOnly && !shouldStop;
  const enduranceAccepted = acceptanceEligible && Number(ctx.elapsedSec ?? 0) >= RC11_SAFETY_THRESHOLDS.requiredEnduranceDurationSec;
  const status = shouldStop ? 'STOPPED' : smokeOnly ? 'SMOKE_ONLY_NOT_ACCEPTANCE' : hostExecutionOccurred ? 'PASS' : 'OFFLINE_NON_HOST_PASS';

  const stopEvaluation = { shouldStop, reasons: dedupedReasons, verdictStatus: status };
  return {
    schemaVersion: 'sl10-rc11-r1-verdict-v1',
    status,
    shouldStop,
    reasons: dedupedReasons,
    smokeOnly,
    hostExecutionOccurred,
    acceptanceEligible,
    enduranceAccepted,
    stopEvaluation,
  };
}

export function assertFailClosedTargetIsolation(cfg) {
  if (!cfg || typeof cfg !== 'object') throw new Error('ISOLATION_GUARD: konfigurasi wajib objek');
  const violations = [];
  const forbiddenOrigins = (cfg.forbiddenOrigins ?? ['production-origin.invalid', 'production-origin.invalid']).map((s) => String(s).toLowerCase());
  const checkLoopbackUrl = (label, raw) => {
    try {
      const u = new URL(String(raw ?? ''));
      if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1') {
        violations.push(`${label}: wajib http://127.0.0.1 (aktual=${raw})`);
      }
      if (forbiddenOrigins.some((f) => u.hostname.toLowerCase().includes(f))) {
        violations.push(`${label}: domain terlarang (${u.hostname})`);
      }
    } catch {
      violations.push(`${label}: URL tidak valid (${raw})`);
    }
  };
  checkLoopbackUrl('apiOrigin', cfg.apiOrigin);
  checkLoopbackUrl('authOrigin', cfg.authOrigin ?? cfg.apiOrigin);
  checkLoopbackUrl('mediaOrigin', cfg.mediaOrigin ?? cfg.apiOrigin);
  checkLoopbackUrl('realtimeSseUrl', cfg.realtimeSseUrl ?? `${cfg.apiOrigin}/api/realtime/stream`);
  checkLoopbackUrl('serviceWorkerScopeUrl', cfg.serviceWorkerScopeUrl ?? `${cfg.apiOrigin}/`);
  for (const bg of cfg.backgroundAllowlistOrigins ?? [cfg.apiOrigin]) checkLoopbackUrl('backgroundAllowlist', bg);

  const dbPort = Number(cfg.dbPort);
  if (!Number.isInteger(dbPort) || dbPort !== 55432) violations.push(`dbPort: wajib 55432 (aktual=${cfg.dbPort})`);
  const dbName = String(cfg.dbName ?? '');
  const forbiddenDbs = new Set(['postgres', 'mas_v4_prod', 'mas_v4_sl2_dev', 'mas_v4_sl2_test', 'template0', 'template1']);
  if (forbiddenDbs.has(dbName.toLowerCase()) || !/^mas_v4_sl2_test_run_[0-9a-f]{8,16}$/.test(dbName)) {
    violations.push(`dbName: wajib database uji sekali pakai mas_v4_sl2_test_run_<8..16hex> (aktual=${dbName})`);
  }
  const mediaRoot = String(cfg.mediaRoot ?? '');
  if (!mediaRoot || mediaRoot.includes('/var/lib/mas-v4/media')) violations.push(`mediaRoot: jalur tidak terisolasi (${mediaRoot})`);

  const prefix = String(cfg.syntheticPrefix ?? 'SL10SYN').toUpperCase();
  const suffix = String(cfg.syntheticEmailSuffix ?? '.synthetic.local').toLowerCase();
  const ids = Array.isArray(cfg.identifiers) ? cfg.identifiers : [];
  if (ids.length === 0 || ids.some((id) => !String(id).toUpperCase().startsWith(prefix))) {
    violations.push(`identifiers: wajib awalan sintetis ${prefix}`);
  }
  const emails = Array.isArray(cfg.emails) ? cfg.emails : [];
  if (emails.length === 0 || emails.some((em) => !String(em).toLowerCase().endsWith(suffix))) {
    violations.push(`emails: wajib akhiran domain sintetis ${suffix}`);
  }
  if (violations.length > 0) {
    const err = new Error(`ISOLATION_GUARD_REJECTED: ${violations.join('; ')}`);
    err.violations = violations;
    throw err;
  }
  return { isolated: true, checkedSurfaceCount: 8 };
}

export function syntheticPngBytes(tag = 'SL10RC10R1') {
  const w = 64;
  const h = 32;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  let seed = crypto.createHash('sha256').update(`SL10-RC11-R1-PNG-${tag}`).digest();
  let off = 0;
  for (let y = 0; y < h; y += 1) {
    const row = y * (w * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x += 1) {
      if (off + 3 > seed.length) {
        seed = crypto.createHash('sha256').update(seed).digest();
        off = 0;
      }
      const b = row + 1 + x * 3;
      raw[b] = (seed[off] + x) & 0xff;
      raw[b + 1] = (seed[off + 1] + y) & 0xff;
      raw[b + 2] = seed[off + 2];
      off += 3;
    }
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c ^= buf[i];
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (t, d) => {
    const l = Buffer.alloc(4);
    l.writeUInt32BE(d.length, 0);
    const body = Buffer.concat([Buffer.from(t, 'latin1'), d]);
    const cr = Buffer.alloc(4);
    cr.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([l, body, cr]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

function ipForActor(idx) {
  const n = (idx % 60000) + 1;
  return `10.2.${Math.floor(n / 250) + 1}.${(n % 250) + 1}`;
}

async function runPooled(items, concurrency, fn, shouldStop = () => false) {
  let cursor = 0;
  const n = Math.max(1, Math.min(concurrency, Math.max(1, items.length)));
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (!shouldStop()) {
        const idx = cursor++;
        if (idx >= items.length) break;
        await fn(items[idx], idx);
      }
    })
  );
}

async function readSseReady(origin, token, channel, timeoutMs = 4000) {
  const t0 = performance.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let status = 0;
  let reader = null;
  const events = [];
  try {
    const res = await fetch(`${origin}/api/realtime/stream?channel=${encodeURIComponent(channel)}&cursor=HEAD`, {
      headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream', connection: 'close' },
      signal: ctrl.signal,
    });
    status = res.status;
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      return { status, ok: false, events, readyLatencyMs: Number((performance.now() - t0).toFixed(2)) };
    }
    reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let sep;
      while ((sep = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        const ev = {};
        for (const line of frame.split('\n')) {
          if (line.startsWith('event:')) ev.event = line.slice(6).trim();
          else if (line.startsWith('id:')) ev.id = line.slice(3).trim();
          else if (line.startsWith('data:')) ev.data = line.slice(5).trim();
        }
        if (ev.event || ev.data) events.push(ev);
      }
      if (events.some((e) => e.event === 'ready')) {
        ctrl.abort();
        break;
      }
    }
  } catch (err) {
    if (err?.name !== 'AbortError') {
      return {
        status,
        ok: false,
        events,
        readyLatencyMs: Number((performance.now() - t0).toFixed(2)),
        error: String(err?.message ?? err),
      };
    }
  } finally {
    clearTimeout(timer);
    if (reader) {
      try { await reader.cancel(); } catch { /* ignore */ }
    }
  }
  return {
    status,
    ok: status === 200 && events.some((e) => e.event === 'ready'),
    events,
    readyLatencyMs: Number((performance.now() - t0).toFixed(2)),
  };
}

export async function startFaultInjectionTcpProxy(targetHost, targetPort) {
  let latencyMs = 0;
  let dropNextCount = 0;
  let droppedConnections = 0;
  const sockets = new Set();
  const srv = net.createServer((clientSock) => {
    sockets.add(clientSock);
    clientSock.on('close', () => sockets.delete(clientSock));
    if (dropNextCount > 0) {
      dropNextCount -= 1;
      droppedConnections += 1;
      setTimeout(() => clientSock.destroy(), 15);
      return;
    }
    const upstream = net.connect({ host: targetHost, port: targetPort });
    sockets.add(upstream);
    upstream.on('close', () => sockets.delete(upstream));
    upstream.on('error', () => clientSock.destroy());
    clientSock.on('error', () => upstream.destroy());
    if (latencyMs > 0) {
      setTimeout(() => {
        if (!clientSock.destroyed && !upstream.destroyed) {
          clientSock.pipe(upstream);
          upstream.pipe(clientSock);
        }
      }, latencyMs);
    } else {
      clientSock.pipe(upstream);
      upstream.pipe(clientSock);
    }
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    setFault({ nextLatencyMs = 0, nextDropCount = 0 }) {
      latencyMs = nextLatencyMs;
      dropNextCount = nextDropCount;
    },
    getStats() {
      return { droppedConnections, latencyMs };
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => srv.close(resolve));
    },
  };
}

// JWT claims only schedule refresh; the application still verifies signatures and sessions.
export function createEnduranceSessionLifecycle({ refresh, onFailure, shouldStop, now = Date.now }) {
  const sessions = new WeakMap();
  const waiters = [];
  const capacity = 4;
  let running = 0;
  let registered = 0;
  const stats = { started: 0, succeeded: 0, failed: 0, peakInFlight: 0, peakQueued: 0 };
  const queueWait = createBoundedLatencyTracker(512);
  const rotationLatency = createBoundedLatencyTracker(512);
  const ttl = { minAccessSeconds: null, maxAccessSeconds: null, minLoginSessionSeconds: null, maxLoginSessionSeconds: null };
  const observe = (min, max, n) => {
    ttl[min] = ttl[min] === null ? n : Math.min(ttl[min], n);
    ttl[max] = ttl[max] === null ? n : Math.max(ttl[max], n);
  };
  const parse = (actor, response, prior) => {
    try {
      const access = response.accessToken;
      const refreshToken = response.refreshToken;
      if (typeof access !== 'string' || access.length > 4096 || typeof refreshToken !== 'string' ||
          !refreshToken || refreshToken.length > 2048 || refreshToken === prior?.refreshToken) return null;
      const claim = JSON.parse(Buffer.from(access.split('.')[1], 'base64url').toString('utf8'));
      const seconds = claim.exp - claim.iat;
      const expiresAt = claim.exp * 1000;
      if (!Number.isSafeInteger(claim.exp) || !Number.isSafeInteger(claim.iat) || seconds < 60 || seconds > 3600 ||
          expiresAt <= now() || typeof claim.sid !== 'string' || typeof claim.sub !== 'string' ||
          claim.sid !== response.session?.sessionId || claim.sub !== response.user?.id ||
          claim.app_role !== actor.role || response.masProfile?.role !== actor.role ||
          typeof claim.env !== 'string' || response.masProfile?.account_env !== claim.env) return null;
      if (prior && (claim.sid !== prior.sid || claim.sub !== prior.sub || claim.env !== prior.env)) return null;
      const device = response.session?.deviceId;
      if ((!prior || device != null) && device !== actor.deviceId) return null;
      const sessionUntil = prior?.sessionUntil ?? Date.parse(response.session?.expiresAt);
      if (!Number.isFinite(sessionUntil) || sessionUntil <= now()) return null;
      const ordinal = prior?.ordinal ?? registered++;
      const spread = ((ordinal * 619) % 997) / 997;
      const renewAt = Math.min(expiresAt, sessionUntil) - seconds * (100 + 200 * spread);
      observe('minAccessSeconds', 'maxAccessSeconds', seconds);
      if (!prior) observe('minLoginSessionSeconds', 'maxLoginSessionSeconds', Math.round((sessionUntil - claim.iat * 1000) / 1000));
      return { access, refreshToken, sid: claim.sid, sub: claim.sub, env: claim.env, expiresAt, sessionUntil, ordinal, renewAt, flight: null };
    } catch {
      return null;
    }
  };
  const install = (actor, state) => {
    sessions.set(actor, state);
    actor.token = state.access;
    actor.refreshToken = state.refreshToken;
  };
  const drain = () => {
    while (running < capacity && waiters.length) {
      const work = waiters.shift();
      if (shouldStop()) {
        work.resolve(null);
        continue;
      }
      running += 1;
      void work.run().then(work.resolve).finally(() => {
        running -= 1;
        drain();
      });
    }
  };
  const due = (actor) => {
    const state = sessions.get(actor);
    return state && now() >= state.renewAt;
  };
  const current = (actor, { force = false } = {}) => {
    if (shouldStop()) return null;
    const state = sessions.get(actor);
    if (!state || now() >= Math.min(state.expiresAt, state.sessionUntil)) {
      onFailure(state ? 'AUTH_REFRESH_DEADLINE' : 'AUTH_SESSION_MISSING', 0);
      return null;
    }
    if (state.flight) return state.flight;
    if (!force && !due(actor)) return state.access;
    const queuedAt = now();
    state.flight = new Promise((resolve) => {
      waiters.push({ resolve, async run() {
        const startedAt = now();
        queueWait.record(startedAt - queuedAt);
        if (sessions.get(actor) !== state || startedAt >= Math.min(state.expiresAt, state.sessionUntil)) {
          onFailure('AUTH_REFRESH_DEADLINE', 0);
          return null;
        }
        stats.started += 1;
        stats.peakInFlight = Math.max(stats.peakInFlight, running);
        let response;
        try {
          response = await refresh(actor, {
            refresh_token: state.refreshToken,
            device_id: actor.deviceId,
            refresh_request_id: crypto.randomUUID(),
          });
        } catch { /* An ambiguous rotation must never be replayed automatically. */ }
        const finishedAt = now();
        rotationLatency.record(finishedAt - startedAt);
        if (finishedAt >= Math.min(state.expiresAt, state.sessionUntil)) {
          stats.failed += 1;
          onFailure('AUTH_REFRESH_DEADLINE', response?.status ?? 0);
          return null;
        }
        const next = response?.status === 200 ? parse(actor, response.json, state) : null;
        if (!next || sessions.get(actor) !== state) {
          stats.failed += 1;
          onFailure(next ? 'AUTH_REFRESH_STATE_CHANGED' : 'AUTH_REFRESH_FAILED', response?.status ?? 0, response?.json);
          return null;
        }
        install(actor, next);
        stats.succeeded += 1;
        return next.access;
      } });
    });
    drain();
    stats.peakQueued = Math.max(stats.peakQueued, waiters.length);
    return state.flight;
  };
  return {
    register(actor, response) {
      const state = parse(actor, response, null);
      if (state) install(actor, state);
      else onFailure('AUTH_LOGIN_CONTRACT', 200);
      return Boolean(state);
    },
    current,
    async refreshDue(actors) {
      await Promise.all(actors.filter(due).slice(0, capacity).map((actor) => current(actor)));
    },
    summary: () => ({ ...stats, ttl: { ...ttl }, queueWaitMs: queueWait.summarize(), rotationLatencyMs: rotationLatency.summarize() }),
  };
}

export async function runRealAppScenarioSuite(cfg) {
  const smokeOnly = cfg.smokeOnly !== false;
  const hostExecutionOccurred = cfg.hostExecutionOccurred === true && !smokeOnly;
  const scenariosSubset = Array.isArray(cfg.scenariosSubset) ? new Set(cfg.scenariosSubset) : null;
  const requiredScenarios = scenariosSubset ? [...scenariosSubset] : RC11_TWENTY_SCENARIOS.map((s) => s.id);
  const hasSc = (id) => !scenariosSubset || scenariosSubset.has(id);
  const scenarioMeta = new Map(RC11_TWENTY_SCENARIOS.map((s) => [s.id, s]));
  const elMon = monitorEventLoopDelay({ resolution: 20 });
  elMon.enable();

  const resolveWorkerPid = () =>
    typeof cfg.getAppWorkerPid === 'function' ? cfg.getAppWorkerPid() : cfg.appWorkerPid ?? null;
  const fetchBackendHealth = async () => {
    if (authLifecycle && abortedReason) return null;
    const admin = adminTokens[0];
    const adTok = admin ? await currentToken(admin) : null;
    if (!adTok || !cfg.origin) return null;
    if (authLifecycle && abortedReason) return null;
    if (authLifecycle) healthOps.started += 1;
    try {
      const res = await fetch(`${cfg.origin}/api/admin/server-health?refresh=1`, {
        method: 'GET',
        headers: { authorization: `Bearer ${adTok}`, connection: 'close', ...(authLifecycle ? admin.ipHdr : {}) },
        signal: AbortSignal.timeout(2000),
      });
      if (!res.ok) {
        await res.body?.cancel();
        if (authLifecycle && res.status === 401) stopForAuth('HEALTH_UNEXPECTED_401', res.status, 'GET', '/api/admin/server-health');
        return null;
      }
      const j = await res.json().catch(() => null);
      if (!j || typeof j !== 'object') return null;
      if (authLifecycle) healthOps.succeeded += 1;
      return {
        available: true,
        rssBytes: typeof j.runtime?.processRssBytes === 'number' ? j.runtime.processRssBytes : null,
        heapUsedBytes: typeof j.runtime?.processHeapUsedBytes === 'number' ? j.runtime.processHeapUsedBytes : null,
        uptimeSec: typeof j.runtime?.processUptimeSeconds === 'number' ? j.runtime.processUptimeSeconds : null,
        poolTotal: typeof j.database?.poolTotal === 'number' ? j.database.poolTotal : null,
        poolIdle: typeof j.database?.poolIdle === 'number' ? j.database.poolIdle : null,
        poolWaiting: typeof j.database?.poolWaiting === 'number' ? j.database.poolWaiting : null,
        realtimeStreams: typeof j.realtime?.streams === 'number' ? j.realtime.streams : null,
      };
    } catch {
      return null;
    }
  };
  const sampleMem = (phase, backendHealth = null) =>
    captureMemorySnapshot({
      phase,
      appWorkerPid: resolveWorkerPid(),
      backendHealth,
      procRoot: cfg.procRoot ?? '/proc',
      cgroupRoot: cfg.cgroupRoot ?? '/sys/fs/cgroup',
    });
  const sampleMemWithHealth = async (phase) => sampleMem(phase, await fetchBackendHealth());

  const stuList = (cfg.students || []).map((s, idx) => ({
    ...s,
    idx,
    role: 'SISWA',
    ipHdr: { 'x-forwarded-for': ipForActor(idx + 10) },
    deviceId: `sl10rc11r1-dev-${s.id}`,
    token: null,
    refreshToken: null,
    attemptId: null,
    continuityNonce: null,
    resetCount: 0,
    answerResetAt: null,
    writerLeaseEpoch: 0,
    revision: 0,
    expectedAnswers: {},
  }));
  const teacherTokens = [];
  const proctorTokens = [];
  const adminTokens = [];
  const configuredByRole = {
    SISWA: stuList.length,
    GURU: cfg.teachers?.length ?? 0,
    PENGAWAS: cfg.proctors?.length ?? 0,
    ADMIN: cfg.admins?.length ?? 0,
  };
  const coverage = createDistinctActorCoverageTracker({
    expectedRoles: Object.entries(configuredByRole).filter(([, c]) => c > 0).map(([r]) => r),
    bucketSec: 30,
  });

  const recorded = [];
  const faultEvidence = {};
  const integrity = {
    lostAnswers: 0,
    crossUserExposure: 0,
    duplicateAcceptedSubmissions: 0,
    falseSavedOrSubmittedIndicators: 0,
    unauthorizedOperations: 0,
    unplannedRestarts: 0,
    unverifiedIntegrityChecks: 0,
  };
  let rejectedDomainWrites = 0;
  let abortedReason = null;
  let firstAuthFailure = null;
  const healthOps = { started: 0, succeeded: 0 };
  const realtimeOps = { started: 0, succeeded: 0 };
  const stopForAuth = (reason, status, method, endpoint, json = null) => {
    firstAuthFailure ??= { reason, ...sanitizeRampHttpFailure(method, endpoint, status, json?.code, json?.error) };
    abortedReason ??= reason;
  };
  const authLifecycle = cfg.profile === 'Endurance7200s' ? createEnduranceSessionLifecycle({
    shouldStop: () => abortedReason !== null,
    onFailure: (reason, status, json) => stopForAuth(reason, status, 'POST',
      reason === 'AUTH_LOGIN_CONTRACT' ? '/api/auth/login' : '/api/auth/refresh', json),
    refresh: (actor, body) => fetchRampResponse(`${cfg.origin}/api/auth/refresh`, {
      method: 'POST', headers: { ...actor.ipHdr, 'content-type': 'application/json' }, body: JSON.stringify(body),
    }, 5000, false),
  }) : null;
  const currentToken = (actor) => authLifecycle ? authLifecycle.current(actor) : actor?.token;
  const registerSession = (actor, result) => {
    if (authLifecycle) return authLifecycle.register(actor, result);
    actor.token = result.accessToken;
    actor.refreshToken = result.refreshToken || null;
    return true;
  };
  const runScenarioPool = (items, concurrency, work) =>
    runPooled(items, concurrency, work, () => Boolean(authLifecycle && abortedReason));
  let globalInFlight = 0;
  let globalPeakInFlight = 0;
  let maxElP99Ms = 0;
  let s16PgMetrics = null;
  let totalOpsAll = 0;
  let total5xxAll = 0;
  let totalTimeoutsAll = 0;

  // Bounded O(1) latency trackers separated strictly by route & actor role (zero cross-contamination)
  const autosaveTracker = createBoundedLatencyTracker(4096);
  const submitTracker = createBoundedLatencyTracker(4096);
  const snapshotTracker = createBoundedLatencyTracker(4096);
  const mediaTracker = createBoundedLatencyTracker(4096);
  const proctorSnapshotTracker = createBoundedLatencyTracker(4096);
  const proctorSnapshotColdTracker = createBoundedLatencyTracker(2048);
  const proctorSnapshotWarmTracker = createBoundedLatencyTracker(2048);
  const adminMonitoringTracker = createBoundedLatencyTracker(4096);
  const adminMonitoringColdTracker = createBoundedLatencyTracker(2048);
  const adminMonitoringWarmTracker = createBoundedLatencyTracker(2048);
  const guruOpsTracker = createBoundedLatencyTracker(4096);
  const realtimeTracker = createBoundedLatencyTracker(2048);
  const activeMonitoringActors = {
    proctors: new Set(),
    admins: new Set(),
    teachers: new Set(),
  };
  const monitoringCacheStats = {
    miss: 0,
    hit: 0,
    coalesced: 0,
    bypass: 0,
    headerMissing: 0,
  };
  const distinctRoomSet = new Set([
    ...((Array.isArray(cfg.roomIds) ? cfg.roomIds : []).filter(Boolean)),
    ...((cfg.proctors || []).map((p) => p?.ruangId).filter(Boolean)),
    ...(stuList.map((s) => s.ruangId).filter(Boolean)),
  ]);
  const distinctRooms = [...distinctRoomSet];

  const memColdStart = sampleMem('suite_start_cold');
  let memPreRestartWarm = null;
  let memPostRestartCold = null;
  let memWarmupStart = null;
  let memEnduranceStart = null;
  let memEnduranceEnd = null;
  let warmupSummary = null;
  const enduranceMemSamples = [];

  const execScenario = async (id, concSpec, runner) => {
    if (!hasSc(id) || (authLifecycle && abortedReason)) return null;
    const meta = scenarioMeta.get(id);
    const offeredCohortActors = typeof concSpec === 'object' && concSpec !== null ? Number(concSpec.offeredActors ?? 1) : Number(concSpec ?? 1);
    const targetInFlightConcurrency = typeof concSpec === 'object' && concSpec !== null ? Number(concSpec.targetInFlight ?? offeredCohortActors) : offeredCohortActors;
    const t0 = performance.now();
    const scLatTracker = createBoundedLatencyTracker(2048);
    const scFailedLatTracker = createBoundedLatencyTracker(512);
    const scRejectionLatTracker = createBoundedLatencyTracker(128);
    const mixedReads = meta.order === 13 ? {
      adminMonitoring: createBoundedLatencyTracker(128),
      proctorSnapshot: createBoundedLatencyTracker(128),
      guruOps: createBoundedLatencyTracker(128),
    } : null;
    const clientObserver = mixedReads && cfg.s13Diagnostics ? createS13ClientObserver() : null;
    const cpuBefore = clientObserver ? readS13CpuStats() : null;
    const loopBefore = clientObserver ? performance.eventLoopUtilization() : null;
    const userCpuBefore = clientObserver ? process.cpuUsage() : null;
    const s13GeneratorDelay = clientObserver ? monitorEventLoopDelay({ resolution: 10 }) : null;
    s13GeneratorDelay?.enable();
    let inFlight = 0;
    let peakConcurrency = 0;
    let totalOperations = 0;
    let successfulOperations = 0;
    let expectedRejections = 0;
    let semanticWritesConfirmed = 0;
    let semanticWritesRejected = 0;
    let staleItemRejections = 0;
    let unexpected5xx = 0;
    let unexpected4xx = 0;
    let timeouts = 0;
    let retries = 0;
    const badRequests = [];
    const recordBadRequest = (method, urlPath, status, json, admission) => {
      const sample = {
        ...sanitizeRampHttpFailure(method, urlPath, status, json?.code, json?.error),
        ...sanitizeRampAdmissionEvidence(status, admission, admission?.retryAfterSeconds),
      };
      const existing = badRequests.find((item) =>
        item.m === sample.m && item.p === sample.p && item.st === sample.st && item.code === sample.code &&
        item.admissionClass === sample.admissionClass && item.admissionReason === sample.admissionReason);
      if (existing) existing.count += 1;
      else if (badRequests.length < 6) badRequests.push({ ...sample, count: 1 });
    };

    const http = async (
      method,
      urlPath,
      { baseOrigin = cfg.origin, token, actor, body, headers = {}, timeoutMs = 15000, expectStatus = null, rawBytes = false, metricRole = null } = {}
    ) => {
      if (authLifecycle && abortedReason) return { status: 0, ok: false, json: null, skipped: true };
      if (actor) {
        const candidate = currentToken(actor);
        token = typeof candidate === 'string' ? candidate : await candidate;
        if (authLifecycle && (!token || abortedReason)) return { status: 0, ok: false, json: null, skipped: true };
      }
      inFlight += 1;
      globalInFlight += 1;
      if (inFlight > peakConcurrency) peakConcurrency = inFlight;
      if (globalInFlight > globalPeakInFlight) globalPeakInFlight = globalInFlight;
      totalOperations += 1;
      totalOpsAll += 1;
      const opT0 = performance.now();
      const kind = clientObserver ? classifyObservedHttpLatency(method, urlPath, { actorRole: metricRole })?.bucket : null;
      const observation = kind === 'adminMonitoring' || kind === 'proctorSnapshot' || kind === 'guruOps'
        ? clientObserver.begin(kind, opT0) : null;
      try {
        const payload = body !== undefined ? JSON.stringify(body) : undefined;
        const url = `${baseOrigin}${urlPath}`;
        const requestOptions = {
          method,
          headers: {
            ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...headers,
            ...(observation ? { [S13_HEADER]: String(observation.id) } : {}),
          },
          body: payload,
        };
        const response = observation
          ? await clientObserver.fetch(observation, () => fetchRampResponse(url, requestOptions, timeoutMs, rawBytes))
          : await fetchRampResponse(url, requestOptions, timeoutMs, rawBytes);
        const { status, json, bytes, cacheOutcome } = response;
        const dt = performance.now() - opT0;
        if (observation) {
          observation.end = opT0 + dt;
          observation.status = status;
          observation.cache = ['HIT', 'MISS', 'COALESCED', 'BYPASS'].includes(cacheOutcome) ? cacheOutcome : null;
        }
        const okExpected = Array.isArray(expectStatus)
          ? expectStatus.includes(status)
          : expectStatus !== null
            ? status === expectStatus
            : status >= 200 && status < 300;
        const success = okExpected && status >= 200 && status < 300;
        const expectedRejection = okExpected && status >= 400;
        const metricClass = classifyObservedHttpLatency(method, urlPath, {
          actorRole: metricRole,
          cacheOutcome,
          faultInjection: Boolean(meta.faultInjection),
          isExpectedRejection: expectedRejection,
        });
        if (metricClass?.alsoSnapshot) {
          if (cacheOutcome === 'HIT') monitoringCacheStats.hit += 1;
          else if (cacheOutcome === 'MISS') monitoringCacheStats.miss += 1;
          else if (cacheOutcome === 'COALESCED') monitoringCacheStats.coalesced += 1;
          else if (cacheOutcome === 'BYPASS') monitoringCacheStats.bypass += 1;
          else monitoringCacheStats.headerMissing += 1;
        }
        if (success && metricClass) {
          mixedReads?.[metricClass.bucket]?.record(dt);
          if (metricClass.bucket === 'autosave') autosaveTracker.record(dt);
          else if (metricClass.bucket === 'submit') submitTracker.record(dt);
          else if (metricClass.bucket === 'media') mediaTracker.record(dt);
          else if (metricClass.bucket === 'proctorSnapshot') {
            proctorSnapshotTracker.record(dt);
            if (metricClass.cachePhase === 'cold') proctorSnapshotColdTracker.record(dt);
            else if (metricClass.cachePhase === 'warm') proctorSnapshotWarmTracker.record(dt);
          } else if (metricClass.bucket === 'adminMonitoring') {
            adminMonitoringTracker.record(dt);
            if (metricClass.cachePhase === 'cold') adminMonitoringColdTracker.record(dt);
            else if (metricClass.cachePhase === 'warm') adminMonitoringWarmTracker.record(dt);
          } else if (metricClass.bucket === 'guruOps') {
            guruOpsTracker.record(dt);
          } else if (metricClass.bucket === 'realtime') {
            realtimeTracker.record(dt);
          }
          if (metricClass.alsoSnapshot) snapshotTracker.record(dt);
        }
        if (success) {
          successfulOperations += 1;
          scLatTracker.record(dt);
        } else if (expectedRejection) {
          expectedRejections += 1;
          scRejectionLatTracker.record(dt);
        } else {
          scFailedLatTracker.record(dt);
          if (!okExpected && status >= 500) {
            unexpected5xx += 1;
            total5xxAll += 1;
          } else if (!okExpected && status >= 400) {
            unexpected4xx += 1;
          }
          recordBadRequest(method, urlPath, status, json, response);
          if (authLifecycle && status === 401) stopForAuth('UNEXPECTED_HTTP_401', status, method, urlPath, json);
          if (authLifecycle && meta.order === 20 && status >= 400) abortedReason ??= 'S20_UNEXPECTED_HTTP_STATUS';
        }
        return { status, ok: okExpected, json, bytes };
      } catch (err) {
        if (observation) observation.end = performance.now();
        scFailedLatTracker.record(performance.now() - opT0);
        const code = err?.name === 'TimeoutError' ? 'TRANSPORT_TIMEOUT' : err?.name === 'AbortError' ? 'TRANSPORT_ABORTED' : 'TRANSPORT_ERROR';
        recordBadRequest(method, urlPath, 0, { code });
        if (meta.faultInjection) retries += 1;
        else {
          timeouts += 1;
          totalTimeoutsAll += 1;
        }
        return { status: 0, ok: false, json: null, bytes: null };
      } finally {
        inFlight -= 1;
        globalInFlight -= 1;
      }
    };

    const details = {};
    let passed = true;
    try {
      await runner({
        http,
        details,
        workloadCounts: () => ({
          total: totalOperations,
          successful: successfulOperations,
          failed: totalOperations - successfulOperations - expectedRejections,
        }),
        markFail: () => {
          passed = false;
          if (authLifecycle && meta.order === 20) abortedReason ??= 'S20_CHECK_FAILED';
        },
        markVerificationFailed: () => {
          integrity.unverifiedIntegrityChecks += 1;
          passed = false;
        },
        bumpRetry: () => { retries += 1; },
        recordSaveOutcome: (actorId, res, items, { expectStaleRejection = false } = {}) => {
          const sem = verifySaveBatchSemanticOutcome(res, items);
          if (res.skipped) return sem;
          staleItemRejections += sem.staleCount ?? 0;
          if (expectStaleRejection) {
            if (sem.transportOk && !sem.semanticOk && (sem.staleCount ?? 0) >= items.length) {
              coverage.recordActorActivity('SISWA', actorId);
            } else {
              if (res.ok && res.json?.saved === true) integrity.falseSavedOrSubmittedIndicators += 1;
              else integrity.unverifiedIntegrityChecks += 1;
              passed = false;
            }
            return sem;
          }
          if (sem.semanticOk) {
            semanticWritesConfirmed += 1;
            coverage.recordActorActivity('SISWA', actorId, { semanticWriteOk: true });
          } else {
            const rejected = sem.kind === 'DOMAIN_REJECTED' || sem.kind === 'PARTIAL_CONFLICT';
            if (rejected) {
              semanticWritesRejected += 1;
              rejectedDomainWrites += 1;
              coverage.recordActorActivity('SISWA', actorId, { semanticWriteOk: false });
            }
            if (res.ok && res.json?.saved === true) integrity.falseSavedOrSubmittedIndicators += 1;
            else if (!rejected) integrity.unverifiedIntegrityChecks += 1;
            passed = false;
            if (authLifecycle && meta.order === 20) abortedReason ??= 'S20_AUTOSAVE_NOT_CONFIRMED';
          }
          return sem;
        },
      });
    } catch {
      passed = false;
      details.error = 'SCENARIO_EXECUTION_ERROR';
    }
    if (badRequests.length > 0) details.badRequests = badRequests;
    if (mixedReads) {
      details.successfulMixedReadLatencyMs = Object.fromEntries(
        Object.entries(mixedReads).map(([kind, tracker]) => [kind, tracker.summarize()]),
      );
    }

    const durationMs = Number(Math.max(1, performance.now() - t0).toFixed(2));
    const elP99Ms = Number((elMon.percentile(99) / 1e6).toFixed(2));
    if (elP99Ms > maxElP99Ms) maxElP99Ms = elP99Ms;
    if (clientObserver) {
      s13GeneratorDelay.disable();
      const clients = clientObserver.finish();
      const cpuAfter = readS13CpuStats();
      const userCpu = process.cpuUsage(userCpuBefore);
      const generator = {
        loopUtilization: roundedMs(performance.eventLoopUtilization(loopBefore).utilization),
        loopP99Ms: roundedMs(s13GeneratorDelay.percentile(99) / 1e6),
        loopMaxMs: roundedMs(s13GeneratorDelay.max / 1e6),
        userCpuMs: roundedMs(userCpu.user / 1000),
        systemCpuMs: roundedMs(userCpu.system / 1000),
      };
      const deltas = Object.fromEntries(['unit', 'runnerSlice'].map((key) => {
        const start = cpuBefore?.[key];
        const end = cpuAfter?.[key];
        return [key, start && end
          ? Object.fromEntries(Object.entries(start).filter(([name, value]) => end[name] >= value)
            .map(([name, value]) => [name, end[name] - value]))
          : null];
      }));
      const workers = await cfg.s13Diagnostics.finish(clients.length);
      details.s13Diagnostic = {
        generator,
        cpuStatDelta: deltas,
        rows: clients.map((row) => ({ ...row, server: workers.get(row.id) ?? null })),
        paired: clients.filter((row) => workers.has(row.id)).length,
      };
    }
    const entry = {
      id: meta.id,
      order: meta.order,
      status: !passed || unexpected5xx > 0 || unexpected4xx > 0 ? 'FAIL' : smokeOnly ? 'PASS_CI_SMOKE' : 'PASS',
      offeredCohortActors,
      targetInFlightConcurrency,
      offeredConcurrency: offeredCohortActors,
      achievedConcurrency: peakConcurrency,
      achievedPeakInFlightRequests: peakConcurrency,
      totalOperations,
      successfulOperations,
      expectedRejections,
      transportSucceeded: successfulOperations,
      semanticWritesConfirmed,
      semanticWritesRejected,
      staleItemRejections,
      unexpected4xx,
      unexpected5xx,
      timeouts,
      retries,
      durationMs,
      latencyMs: scLatTracker.summarize(),
      failedLatencyMs: scFailedLatTracker.summarize(),
      expectedRejectionLatencyMs: scRejectionLatTracker.summarize(),
      generatorEventLoopP99Ms: elP99Ms,
      details,
    };
    if (meta.separateFaultEvidenceRequired) faultEvidence[meta.id] = entry;
    else recorded.push(entry);
    if (authLifecycle && entry.status === 'FAIL') abortedReason ??= `REQUIRED_SCENARIO_FAILED:${id}`;
    return entry;
  };

  const concSchedule = resolveConcurrencySchedule({
    totalUsers: cfg.offeredUsers ?? (stuList.length + (cfg.admins?.length ?? 0) + (cfg.teachers?.length ?? 0) + (cfg.proctors?.length ?? 0)),
    studentCount: stuList.length,
    explicitConcurrency: cfg.concurrency ?? null,
  });
  const conc = concSchedule.syncBurstConcurrency;
  const authConc = concSchedule.authBurstConcurrency;
  const mediaConc = concSchedule.mediaBurstConcurrency;
  const steadyWaveConc = concSchedule.steadyWaveConcurrency;
  const saveAnswerRpc = async (http, st, answers, { baseOrigin = cfg.origin, timeoutMs = 15000, operationId = null } = {}) => {
    const opId = operationId ?? crypto.randomUUID();
    const body = {
      p_attempt_id: st.attemptId,
      p_answers: answers,
      p_heartbeat: true,
      p_expected_reset_count: st.resetCount ?? 0,
      ...(st.answerResetAt ? { p_expected_answer_reset_at: st.answerResetAt } : {}),
      p_continuity_nonce: st.continuityNonce,
      p_operation_id: opId,
      ...(st.writerLeaseEpoch > 0 ? { p_writer_lease_epoch: st.writerLeaseEpoch } : {}),
    };
    const res = await http('POST', '/api/database/rpc/rpc_save_answer_batch', {
      baseOrigin,
      actor: st,
      headers: st.ipHdr,
      body,
      timeoutMs,
      expectStatus: 200,
      metricRole: 'SISWA',
    });
    res.requestContext = {
      attemptId: st.attemptId,
      mode: 'OFFICIAL',
      sentItems: answers,
      expectedOperationId: opId,
      expectedResetCount: st.resetCount ?? 0,
      expectedAnswerResetAt: st.answerResetAt ?? null,
      expectedWriterLeaseEpoch: st.writerLeaseEpoch ?? 0,
      heartbeat: true,
    };
    return res;
  };

  const submitExamRpc = async (http, st, operationId = null) =>
    http('POST', '/api/database/rpc/rpc_submit_exam_attempt', {
      actor: st,
      headers: st.ipHdr,
      metricRole: 'SISWA',
      body: {
        p_attempt_id: st.attemptId,
        p_final_answers: [],
        p_status: 'SELESAI',
        p_expected_reset_count: st.resetCount ?? 0,
        ...(st.answerResetAt ? { p_expected_answer_reset_at: st.answerResetAt } : {}),
        p_continuity_nonce: st.continuityNonce,
        p_operation_id: operationId ?? crypto.randomUUID(),
        ...(st.writerLeaseEpoch > 0 ? { p_writer_lease_epoch: st.writerLeaseEpoch } : {}),
      },
      expectStatus: 200,
    });

  // S01: Authenticated real login + anon 401 + duplicate SAS rejection
  await execScenario('S01_SYNC_LOGIN_1000', { offeredActors: Math.max(1, stuList.length + (cfg.admins?.length ?? 0) + (cfg.teachers?.length ?? 0) + (cfg.proctors?.length ?? 0)), targetInFlight: authConc }, async ({ http, details, markFail }) => {
    const anon = await http('POST', '/api/database/rpc/rpc_get_my_auth_context', { body: {}, expectStatus: 401 });
    if (!anon.ok) { integrity.unauthorizedOperations += 1; markFail(); }
    for (const [role, arr, out] of [
      ['ADMIN', cfg.admins || [], adminTokens],
      ['GURU', cfg.teachers || [], teacherTokens],
      ['PENGAWAS', cfg.proctors || [], proctorTokens],
    ]) {
      await runScenarioPool(arr, Math.min(8, Math.max(1, arr.length)), async (acc, i) => {
        const ipHdr = { 'x-forwarded-for': ipForActor(50000 + out.length + i) };
        const deviceId = `sl10rc11r1-staff-${acc.id}`;
        const r = await http('POST', '/api/auth/login', {
          headers: ipHdr,
          body: { identifier: acc.id, password: acc.password, role_hint: role, client_type: 'WEB_BROWSER', device_id: deviceId },
          expectStatus: 200,
        });
        const actor = { ...acc, role, ipHdr, deviceId };
        if (!r.ok || !r.json?.accessToken || !registerSession(actor, r.json)) markFail();
        else {
          out.push(actor);
          coverage.recordActorActivity(role, acc.id);
        }
      });
    }
    await runScenarioPool(stuList, authConc, async (st) => {
      const r = await http('POST', '/api/auth/login', {
        headers: st.ipHdr,
        body: { identifier: st.id, password: st.password, role_hint: 'SISWA', client_type: 'WEB_BROWSER', device_id: st.deviceId },
        expectStatus: 200,
      });
      if (!r.ok || !r.json?.accessToken || !registerSession(st, r.json)) markFail();
      else {
        coverage.recordActorActivity('SISWA', st.id);
      }
    });
    if (stuList[0]?.token) {
      const sasDup = await http('POST', '/api/auth/login', {
        headers: { 'x-forwarded-for': ipForActor(49999) },
        body: { identifier: stuList[0].id, password: stuList[0].password, role_hint: 'SISWA', client_type: 'WEB_BROWSER', device_id: `${stuList[0].deviceId}-dup` },
        expectStatus: [403, 409],
      });
      details.sasDupStatus = sasDup.status;
      if (!sasDup.ok) { integrity.unauthorizedOperations += 1; markFail(); }
    }
    details.loggedIn = {
      students: stuList.filter((s) => s.token).length,
      teachers: teacherTokens.length,
      proctors: proctorTokens.length,
      admins: adminTokens.length,
    };
  });

  // S02: Official exam admission + wrong token negative check + DB verification
  await execScenario('S02_SYNC_ADMISSION', { offeredActors: Math.max(1, stuList.length), targetInFlight: conc }, async ({ http, details, markFail }) => {
    if (stuList[0]?.token) {
      const badTok = await http('POST', '/api/database/rpc/rpc_start_official_exam', {
        actor: stuList[0],
        headers: stuList[0].ipHdr,
        body: { p_sesi_id: cfg.sesiId, p_paket_id: cfg.paketId, p_session_token: 'WRONG_TOK', p_continuity_nonce: 'bad-nonce' },
        expectStatus: [400, 403],
      });
      details.badTokenStatus = badTok.status;
      if (!badTok.ok) { integrity.unauthorizedOperations += 1; markFail(); }
    }
    await runScenarioPool(stuList, conc, async (st) => {
      st.continuityNonce = `nonce-${st.id}-${crypto.randomBytes(8).toString('hex')}`;
      const r = await http('POST', '/api/database/rpc/rpc_start_official_exam', {
        actor: st,
        headers: st.ipHdr,
        body: { p_sesi_id: cfg.sesiId, p_paket_id: cfg.paketId, p_session_token: cfg.sessionToken, p_continuity_nonce: st.continuityNonce },
        expectStatus: 200,
      });
      const aid = String(r.json?.attempt?.id ?? r.json?.attempt_id ?? '');
      if (!r.ok || !aid) markFail();
      else {
        st.attemptId = aid;
        st.resetCount = Number(r.json?.attempt?.reset_count ?? r.json?.reset_count ?? 0);
        st.answerResetAt = r.json?.attempt?.answer_reset_at ?? r.json?.answer_reset_at ?? null;
        st.writerLeaseEpoch = Number(r.json?.attempt?.active_writer_lease_epoch ?? r.json?.active_writer_lease_epoch ?? 0);
        coverage.recordActorActivity('SISWA', st.id);
      }
    });
    if (cfg.pgClient && stuList.length > 0) {
      const dbCheck = await cfg.pgClient.query(
        "SELECT count(*)::int AS cnt FROM public.exam_attempts WHERE id = ANY($1::uuid[]) AND status = 'IN_PROGRESS';",
        [stuList.map((s) => s.attemptId).filter(Boolean)]
      );
      details.admittedDbRows = dbCheck.rows[0]?.cnt ?? 0;
      if (details.admittedDbRows !== stuList.length) markFail();
    }
  });

  // S03: Concurrent question delivery without answer-key / pembahasan leakage
  await execScenario('S03_QUESTION_DELIVERY', { offeredActors: Math.max(1, stuList.length), targetInFlight: conc }, async ({ http, details, markFail }) => {
    await runScenarioPool(stuList, conc, async (st) => {
      const r = await http('POST', '/api/database/rpc/rpc_get_attempt_questions', {
        actor: st,
        headers: st.ipHdr,
        body: { p_attempt_id: st.attemptId },
        expectStatus: 200,
      });
      const txt = JSON.stringify(r.json || {});
      if (!r.ok || !Array.isArray(r.json?.questions) || r.json.questions.length < 3 || /kunci_jawaban|answer_key|pembahasan/i.test(txt)) {
        if (/kunci_jawaban|answer_key/i.test(txt)) integrity.crossUserExposure += 1;
        markFail();
      } else {
        coverage.recordActorActivity('SISWA', st.id);
      }
    });
    details.questionLeakFree = integrity.crossUserExposure === 0;
  });

  // S04: Intensive navigation & ragu-ragu toggle with strict SQL 0025 ACK validation
  await execScenario('S04_INTENSIVE_NAV', { offeredActors: Math.max(1, stuList.length), targetInFlight: conc }, async ({ http, details, recordSaveOutcome }) => {
    await runScenarioPool(stuList, conc, async (st) => {
      for (const isDoubt of [true, false]) {
        st.revision += 1;
        const items = [
          { id_soal: 'Q1', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', is_doubt: isDoubt, revision: st.revision, source: 'CLIENT_AUTOSAVE' },
          { id_soal: 'Q2', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: isDoubt, revision: st.revision, source: 'CLIENT_AUTOSAVE' },
        ];
        const r = await saveAnswerRpc(http, st, items);
        recordSaveOutcome(st.id, r, items);
      }
    });
    details.navDoubtToggled = true;
  });

  // S05: Answer churn & stale revision rejection guard
  await execScenario('S05_ANSWER_CHURN', { offeredActors: Math.max(1, stuList.length), targetInFlight: conc }, async ({ http, details, recordSaveOutcome, markFail }) => {
    await runScenarioPool(stuList, conc, async (st) => {
      for (const val of ['C', 'B']) {
        st.revision += 1;
        st.expectedAnswers.Q1 = val;
        const items = [{ id_soal: 'Q1', answer_json: { type: 'PG', value: val }, legacy_answer: val, is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' }];
        const r = await saveAnswerRpc(http, st, items);
        recordSaveOutcome(st.id, r, items);
      }
      const staleItems = [{ id_soal: 'Q1', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', is_doubt: false, revision: Math.max(1, st.revision - 1), source: 'CLIENT_AUTOSAVE' }];
      const stale = await saveAnswerRpc(http, st, staleItems);
      recordSaveOutcome(st.id, stale, staleItems, { expectStaleRejection: true });
    });
    if (cfg.pgClient && stuList.length > 0) {
      const dbQ1 = await cfg.pgClient.query(
        "SELECT count(*)::int AS matching FROM public.exam_answers WHERE attempt_id = ANY($1::uuid[]) AND id_soal = 'Q1' AND legacy_answer = 'B';",
        [stuList.map((s) => s.attemptId).filter(Boolean)]
      );
      details.stalePreservedBCount = dbQ1.rows[0]?.matching ?? 0;
      if (details.stalePreservedBCount !== stuList.length) {
        integrity.lostAnswers += stuList.length - details.stalePreservedBCount;
        markFail();
      }
    }
  });

  // S06: Synchronized autosave & full DB reconciliation
  await execScenario('S06_SYNC_AUTOSAVE', { offeredActors: Math.max(1, stuList.length), targetInFlight: conc }, async ({ http, details, recordSaveOutcome, markFail }) => {
    await runScenarioPool(stuList, conc, async (st) => {
      st.revision += 1;
      st.expectedAnswers = { Q1: 'B', Q2: 'C', Q3: 'D' };
      const items = [
        { id_soal: 'Q1', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' },
        { id_soal: 'Q2', answer_json: { type: 'PG', value: 'C' }, legacy_answer: 'C', is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' },
        { id_soal: 'Q3', answer_json: { type: 'PG', value: 'D' }, legacy_answer: 'D', is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' },
      ];
      const r = await saveAnswerRpc(http, st, items);
      recordSaveOutcome(st.id, r, items);
    });
    if (cfg.pgClient && stuList.length > 0) {
      const dbAns = await cfg.pgClient.query(
        'SELECT attempt_id, id_soal, legacy_answer FROM public.exam_answers WHERE attempt_id = ANY($1::uuid[]);',
        [stuList.map((s) => s.attemptId).filter(Boolean)]
      );
      const seen = new Set(dbAns.rows.map((r) => `${r.attempt_id}:${r.id_soal}:${r.legacy_answer}`));
      let missing = 0;
      for (const st of stuList) {
        for (const [q, v] of Object.entries(st.expectedAnswers)) {
          if (!seen.has(`${st.attemptId}:${q}:${v}`)) missing += 1;
        }
      }
      integrity.lostAnswers += missing;
      details.dbVerifiedAnswers = seen.size;
      details.lostAnswers = missing;
      if (missing > 0) markFail();
    }
  });

  // S07: Private authorized exam media delivery + cross-package 403 guard
  await execScenario('S07_MEDIA_DELIVERY', { offeredActors: Math.max(1, stuList.length), targetInFlight: mediaConc }, async ({ http, details, markFail }) => {
    if (!cfg.mediaKey) {
      details.error = 'MEDIA_KEY_MISSING_FOR_S07';
      markFail();
      return;
    }
    let false403 = 0;
    await runScenarioPool(stuList, mediaConc, async (st) => {
      const m = await http('GET', `/functions/exam-media-guard?key=${encodeURIComponent(cfg.mediaKey)}`, {
        actor: st,
        headers: st.ipHdr,
        rawBytes: true,
        expectStatus: 200,
        metricRole: 'SISWA',
      });
      if (m.status === 403) false403 += 1;
      if (!m.ok || m.bytes.subarray(0, 4).toString('hex') !== '89504e47') markFail();
      else coverage.recordActorActivity('SISWA', st.id);
    });
    if (stuList[0]?.token) {
      const forged = await http('GET', `/functions/exam-media-guard?key=${encodeURIComponent('packages/OTHER-FORBID/Q1/00000000-0000-4000-8000-000000000000-x.png')}`, {
        actor: stuList[0],
        headers: stuList[0].ipHdr,
        expectStatus: 403,
      });
      details.forgedMediaStatus = forged.status;
      if (!forged.ok) { integrity.unauthorizedOperations += 1; markFail(); }
    }
    details.false403 = false403;
    if (false403 > 0) markFail();
  });

  // S08: Concurrent page refresh & resume with saved_answers recovery
  await execScenario('S08_PAGE_REFRESH', { offeredActors: Math.max(1, stuList.length), targetInFlight: conc }, async ({ http, details, markFail }) => {
    await runScenarioPool(stuList, conc, async (st) => {
      const res = await http('POST', '/api/database/rpc/rpc_resume_official_exam', {
        actor: st,
        headers: st.ipHdr,
        body: { p_sesi_id: cfg.sesiId, p_paket_id: cfg.paketId, p_continuity_nonce: st.continuityNonce },
        expectStatus: 200,
      });
      const aid = String(res.json?.attempt?.id ?? res.json?.attempt_id ?? '');
      if (res.ok && res.json?.attempt) {
        st.resetCount = Number(res.json.attempt.reset_count ?? st.resetCount);
        st.answerResetAt = res.json.attempt.answer_reset_at ?? st.answerResetAt;
        st.writerLeaseEpoch = Number(res.json.attempt.active_writer_lease_epoch ?? st.writerLeaseEpoch);
      }
      const q = await http('POST', '/api/database/rpc/rpc_get_attempt_questions', {
        actor: st,
        headers: st.ipHdr,
        body: { p_attempt_id: st.attemptId },
        expectStatus: 200,
      });
      if (!res.ok || aid !== st.attemptId || !q.ok || !Array.isArray(q.json?.saved_answers)) markFail();
      else coverage.recordActorActivity('SISWA', st.id);
    });
    details.resumedMatch = true;
  });

  // S09: Controlled offline reconnect + delta queue flush
  await execScenario('S09_RECONNECT_SYNC', { offeredActors: Math.max(1, stuList.length), targetInFlight: conc }, async ({ http, details, recordSaveOutcome, markFail }) => {
    await runScenarioPool(stuList, conc, async (st) => {
      const res = await http('POST', '/api/database/rpc/rpc_resume_official_exam', {
        actor: st,
        headers: st.ipHdr,
        body: { p_sesi_id: cfg.sesiId, p_paket_id: cfg.paketId, p_continuity_nonce: st.continuityNonce },
        expectStatus: 200,
      });
      if (!res.ok) markFail();
      st.revision += 1;
      const items = [{ id_soal: 'Q2', answer_json: { type: 'PG', value: 'C' }, legacy_answer: 'C', is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' }];
      const fl = await saveAnswerRpc(http, st, items);
      recordSaveOutcome(st.id, fl, items);
    });
    details.reconnectedAndFlushed = stuList.length;
  });

  // S10: Concurrent token refresh rotation & old token replay rejection (students + staff)
  await execScenario('S10_TOKEN_REFRESH', {
    offeredActors: Math.max(1, stuList.length + (authLifecycle ? adminTokens.length + teacherTokens.length + proctorTokens.length : 0)),
    targetInFlight: conc,
  }, async ({ http, details, markFail }) => {
    for (const staffArr of [adminTokens, teacherTokens, proctorTokens]) {
      if (authLifecycle) {
        await runScenarioPool(staffArr, Math.min(4, conc), async (acc) => {
          if (await authLifecycle.current(acc, { force: true })) coverage.recordActorActivity(acc.role, acc.id);
          else markFail();
        });
        continue;
      }
      for (const acc of staffArr.slice(0, 1)) {
        if (!acc.refreshToken) continue;
        const oldRt = acc.refreshToken;
        const rf = await http('POST', '/api/auth/refresh', {
          headers: acc.ipHdr,
          body: { refresh_token: oldRt, device_id: acc.deviceId },
          expectStatus: 200,
        });
        if (!rf.ok || !rf.json?.accessToken || !rf.json?.refreshToken || rf.json.refreshToken === oldRt) {
          markFail();
        } else {
          acc.token = rf.json.accessToken;
          acc.refreshToken = rf.json.refreshToken;
          coverage.recordActorActivity(acc.role, acc.id);
        }
      }
    }
    await runScenarioPool(stuList, conc, async (st) => {
      if (!st.refreshToken) { markFail(); return; }
      const oldRt = st.refreshToken;
      if (authLifecycle) {
        if (!await authLifecycle.current(st, { force: true })) { markFail(); return; }
      } else {
        const rf = await http('POST', '/api/auth/refresh', {
          headers: st.ipHdr,
          body: { refresh_token: oldRt, device_id: st.deviceId },
          expectStatus: 200,
        });
        if (!rf.ok || !rf.json?.accessToken || !rf.json?.refreshToken || rf.json.refreshToken === oldRt) {
          markFail();
          return;
        }
        st.token = rf.json.accessToken;
        st.refreshToken = rf.json.refreshToken;
      }
      const me = await http('GET', '/api/auth/me', { actor: st, headers: st.ipHdr, expectStatus: 200 });
      if (!me.ok) markFail();
      else coverage.recordActorActivity('SISWA', st.id);
      if (st.idx === 0) {
        const replay = await http('POST', '/api/auth/refresh', {
          headers: st.ipHdr,
          body: { refresh_token: oldRt, device_id: st.deviceId },
          expectStatus: [401, 403, 409],
        });
        details.oldRefreshReplayStatus = replay.status;
        if (!replay.ok) {
          integrity.unauthorizedOperations += 1;
          markFail();
        } else {
          const revMe = await http('GET', '/api/auth/me', {
            token: st.token,
            headers: st.ipHdr,
            expectStatus: [200, 401],
          });
          details.postReplayRevokedMeStatus = revMe.status;
          if (revMe.status === 401) {
            const reLogin = await http('POST', '/api/auth/login', {
              headers: st.ipHdr,
              body: { identifier: st.id, password: st.password, role_hint: 'SISWA', client_type: 'WEB_BROWSER', device_id: st.deviceId },
              expectStatus: 200,
            });
            if (!reLogin.ok || !reLogin.json?.accessToken || !registerSession(st, reLogin.json)) markFail();
            else {
              details.postReplayReLoginStatus = reLogin.status;
            }
          }
        }
      }
    });
  });

  // S13: Concurrent Mixed 4 roles — ALL Pengawas (cold+warm assigned room), ALL Admin (cold+warm), ALL Guru, & 100% Student autosaves + continuity + negative checks
  await execScenario('S13_MIXED_4_ROLES_960_20_15_5', { offeredActors: Math.max(1, stuList.length + teacherTokens.length + proctorTokens.length + adminTokens.length), targetInFlight: conc }, async ({ http, details, recordSaveOutcome, markFail }) => {
    const monT0 = performance.now();
    const validRooms = distinctRooms.length > 0 ? distinctRooms : [stuList[0]?.ruangId].filter(Boolean);
    const stuTask = runScenarioPool(stuList, conc, async (st) => {
      st.revision += 1;
      const items = [{ id_soal: 'Q3', answer_json: { type: 'PG', value: 'D' }, legacy_answer: 'D', is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' }];
      const r = await saveAnswerRpc(http, st, items);
      recordSaveOutcome(st.id, r, items);
    });
    const guruTask = (async () => {
      if (teacherTokens.length === 0) {
        if ((cfg.teachers?.length ?? 0) > 0) markFail();
        if (stuList[0]?.token) {
          const sCat = await http('GET', '/api/admin/catalog/packages?page=1&pageSize=25', { actor: stuList[0], headers: stuList[0].ipHdr, expectStatus: 403 });
          const sCont = await http('GET', '/api/exam/continuity/status', { actor: stuList[0], headers: stuList[0].ipHdr, expectStatus: 403 });
          if (!sCat.ok || !sCont.ok) { integrity.unauthorizedOperations += 1; markFail(); }
        }
        const aCont = await http('GET', '/api/exam/continuity/status', { expectStatus: 401 });
        if (!aCont.ok) { integrity.unauthorizedOperations += 1; markFail(); }
        return;
      }
      await runScenarioPool(teacherTokens, Math.min(teacherTokens.length, 10), async (t) => {
        const pRes = await http('GET', '/api/admin/catalog/packages?page=1&pageSize=25&periodScope=ACTIVE_ONLY', { actor: t, headers: t.ipHdr, expectStatus: 200, metricRole: 'GURU' });
        const qRes = await http('GET', `/api/admin/catalog/questions?paketId=${encodeURIComponent(cfg.paketId)}&page=1&pageSize=25`, { actor: t, headers: t.ipHdr, expectStatus: 200, metricRole: 'GURU' });
        const tCont = await http('GET', '/api/exam/continuity/status', { actor: t, headers: t.ipHdr, expectStatus: 200, metricRole: 'GURU' });
        if (t.id === teacherTokens[0].id) details.teacherContinuityStatus = tCont.status;
        if (!pRes.ok || !qRes.ok || !tCont.ok || tCont.json?.continuityState !== 'ACTIVE' || tCont.json?.disruptiveOpsBlocked !== true) {
          markFail();
        } else {
          coverage.recordActorActivity('GURU', t.id);
          activeMonitoringActors.teachers.add(t.id);
        }
        if (cfg.forbiddenPaketId && JSON.stringify(pRes.json?.rows || []).includes(cfg.forbiddenPaketId)) {
          integrity.crossUserExposure += 1;
          markFail();
        }
      });
      if (cfg.forbiddenPaketId && teacherTokens[0]) {
        const fRes = await http('GET', `/api/admin/catalog/questions?paketId=${encodeURIComponent(cfg.forbiddenPaketId)}&page=1&pageSize=25`, { actor: teacherTokens[0], headers: teacherTokens[0].ipHdr, expectStatus: 403, metricRole: 'GURU' });
        details.teacherCrossPackageStatus = fRes.status;
        if (!fRes.ok) { integrity.unauthorizedOperations += 1; markFail(); }
      }
      if (stuList[0]?.token) {
        const sCat = await http('GET', '/api/admin/catalog/packages?page=1&pageSize=25', { actor: stuList[0], headers: stuList[0].ipHdr, expectStatus: 403 });
        const sCont = await http('GET', '/api/exam/continuity/status', { actor: stuList[0], headers: stuList[0].ipHdr, expectStatus: 403 });
        details.studentContinuityDeniedStatus = sCont.status;
        if (!sCat.ok || !sCont.ok) { integrity.unauthorizedOperations += 1; markFail(); }
      }
      const aCont = await http('GET', '/api/exam/continuity/status', { expectStatus: 401 });
      details.anonContinuityDeniedStatus = aCont.status;
      if (!aCont.ok) { integrity.unauthorizedOperations += 1; markFail(); }
    })();
    const procTask = (async () => {
      if (proctorTokens.length > 0) {
        const procConc = Math.min(proctorTokens.length, 16);
        // Wave 1 (cold-cache concurrent assigned-room snapshot across ALL proctors)
        await runScenarioPool(proctorTokens, procConc, async (pr) => {
          const snap = await http('POST', '/api/database/rpc/rpc_get_proctor_room_snapshot', {
            actor: pr,
            headers: pr.ipHdr,
            body: { p_sesi_id: cfg.sesiId, p_ruang_id: pr.ruangId },
            expectStatus: 200,
            metricRole: 'PENGAWAS',
          });
          if (!snap.ok) markFail();
          else {
            coverage.recordActorActivity('PENGAWAS', pr.id);
            activeMonitoringActors.proctors.add(pr.id);
          }
        });
        // Wave 2 (warm-cache / repeat refresh concurrent burst across ALL proctors)
        await runScenarioPool(proctorTokens, procConc, async (pr) => {
          const snap = await http('POST', '/api/database/rpc/rpc_get_proctor_room_snapshot', {
            actor: pr,
            headers: pr.ipHdr,
            body: { p_sesi_id: cfg.sesiId, p_ruang_id: pr.ruangId },
            expectStatus: 200,
            metricRole: 'PENGAWAS',
          });
          if (!snap.ok) markFail();
        });
        if (validRooms.length >= 2) {
          const pr0 = proctorTokens[0];
          const otherRoom = validRooms.find((r) => r !== pr0.ruangId);
          if (otherRoom) {
            const crossRes = await http('POST', '/api/database/rpc/rpc_get_proctor_room_snapshot', {
              actor: pr0,
              headers: pr0.ipHdr,
              body: { p_sesi_id: cfg.sesiId, p_ruang_id: otherRoom },
              expectStatus: 403,
              metricRole: 'PENGAWAS',
            });
            details.proctorCrossRoomDeniedStatus = crossRes.status;
            if (!crossRes.ok) {
              integrity.unauthorizedOperations += 1;
              markFail();
            }
          }
        }
        const pCont = await http('GET', '/api/exam/continuity/status', { actor: proctorTokens[0], headers: proctorTokens[0].ipHdr, expectStatus: 200, metricRole: 'PENGAWAS' });
        details.proctorContinuityStatus = pCont.status;
        if (!pCont.ok || pCont.json?.continuityState !== 'ACTIVE' || pCont.json?.disruptiveOpsBlocked !== true) markFail();
        // RC11 RBAC guard: PENGAWAS denied ADMIN monitoring RPC and internal scope RPC
        const pDeniedAdm = await http('POST', '/api/database/rpc/rpc_get_admin_monitoring_snapshot', {
          actor: proctorTokens[0],
          headers: proctorTokens[0].ipHdr,
          body: { p_sesi_id: cfg.sesiId, p_limit: 50, p_offset: 0 },
          expectStatus: 403,
          metricRole: 'PENGAWAS',
        });
        if (!pDeniedAdm.ok) { integrity.unauthorizedOperations += 1; markFail(); }
      }
      if (stuList[0]?.token) {
        const sProc = await http('POST', '/api/database/rpc/rpc_get_proctor_room_snapshot', { actor: stuList[0], headers: stuList[0].ipHdr, body: { p_sesi_id: cfg.sesiId, p_ruang_id: stuList[0].ruangId }, expectStatus: 403, metricRole: 'SISWA' });
        if (!sProc.ok) { integrity.unauthorizedOperations += 1; markFail(); }
      }
    })();
    const admTask = (async () => {
      if (adminTokens.length === 0) {
        if ((cfg.admins?.length ?? 0) > 0) markFail();
        return;
      }
      const admConc = Math.min(adminTokens.length, 8);
      // RC11 Wave 1: actual frontend Admin paginated monitoring RPC (cold-cache)
      await runScenarioPool(adminTokens, admConc, async (ad, idx) => {
        const snap = await http('POST', '/api/database/rpc/rpc_get_admin_monitoring_snapshot', {
          actor: ad,
          headers: ad.ipHdr,
          body: { p_sesi_id: cfg.sesiId, p_physical_room_id: null, p_ruang_id: null, p_status_filter: 'ALL', p_search: null, p_limit: 50, p_offset: 0 },
          expectStatus: 200,
          metricRole: 'ADMIN',
        });
        const routeCont = await http('GET', '/api/exam/continuity/status', { actor: ad, headers: ad.ipHdr, expectStatus: 200, metricRole: 'ADMIN' });
        const rpcCont = await http('POST', '/api/database/rpc/rpc_get_exam_continuity_status', { actor: ad, headers: ad.ipHdr, body: {}, expectStatus: 200, metricRole: 'ADMIN' });
        if (idx === 0) {
          details.directRouteContinuityHttp = routeCont.status;
          details.directRouteContinuityState = routeCont.json?.continuityState ?? null;
          details.continuityRpcState = rpcCont.json?.continuity_state ?? null;
          details.adminMonitoringTotalMatching = snap.json?.total_matching ?? null;
        }
        if (
          !snap.ok || !routeCont.ok || !rpcCont.ok ||
          routeCont.json?.continuityState !== 'ACTIVE' ||
          routeCont.json?.disruptiveOpsBlocked !== true ||
          rpcCont.json?.continuity_state !== 'ACTIVE' ||
          routeCont.json?.continuityState !== rpcCont.json?.continuity_state
        ) {
          markFail();
        } else {
          coverage.recordActorActivity('ADMIN', ad.id);
          activeMonitoringActors.admins.add(ad.id);
        }
      });
      // RC11 Wave 2: warm-cache / coalesced concurrent Admin monitoring burst + internal-only RPC denial
      await runScenarioPool(adminTokens, admConc, async (ad) => {
        const snap = await http('POST', '/api/database/rpc/rpc_get_admin_monitoring_snapshot', {
          actor: ad,
          headers: ad.ipHdr,
          body: { p_sesi_id: cfg.sesiId, p_physical_room_id: null, p_ruang_id: null, p_status_filter: 'ALL', p_search: null, p_limit: 50, p_offset: 0 },
          expectStatus: 200,
          metricRole: 'ADMIN',
        });
        if (!snap.ok) markFail();
      });
      const admInternalDeny = await http('POST', '/api/database/rpc/rpc_verify_monitoring_scope', {
        actor: adminTokens[0],
        headers: adminTokens[0].ipHdr,
        body: { p_sesi_id: cfg.sesiId, p_ruang_id: validRooms[0] ?? null },
        expectStatus: 403,
        metricRole: 'ADMIN',
      });
      if (!admInternalDeny.ok) { integrity.unauthorizedOperations += 1; markFail(); }
      const ad0 = adminTokens[0];
      const ms = await http('GET', '/api/media/status', { actor: ad0, headers: ad0.ipHdr, expectStatus: 200, metricRole: 'ADMIN' });
      const rs = await http('GET', '/api/realtime/status', { actor: ad0, headers: ad0.ipHdr, expectStatus: 200, metricRole: 'ADMIN' });
      const obs = await http('GET', '/api/admin/observability', { actor: ad0, headers: ad0.ipHdr, expectStatus: 200, metricRole: 'ADMIN' });
      const maint = await http('POST', '/api/media/reconcile', {
        actor: ad0,
        headers: { ...ad0.ipHdr, 'x-action-confirmed': 'true', 'idempotency-key': `sl10rc11r1-maint-${crypto.randomBytes(6).toString('hex')}`, 'x-reauth-password': ad0.password },
        body: {},
        expectStatus: [409, 423, 503],
        metricRole: 'ADMIN',
      });
      details.disruptiveMaintDuringActiveStatus = maint.status;
      if (!ms.ok || !rs.ok || !obs.ok || !maint.ok) markFail();
    })();
    const dbSamples = [];
    let sampled = 0;
    let dbSampleRunning = null;
    const timer = cfg.pgClient ? setInterval(() => {
      if (sampled >= 8 || dbSampleRunning) return;
      sampled += 1;
      const atMs = Math.round(performance.now() - monT0);
      dbSampleRunning = cfg.pgClient.query({
        text: `SELECT count(*)::int AS connections,
          ${cfg.s13Diagnostics ? 'count(state)::int AS visible,' : ''}
          count(*) FILTER (WHERE state = 'active')::int AS active,
          count(*) FILTER (WHERE state = 'active' AND wait_event_type = 'Lock')::int AS locks,
          count(*) FILTER (WHERE state = 'active' AND wait_event_type = 'IO')::int AS io,
          count(*) FILTER (WHERE state = 'active' AND wait_event_type IN ('LWLock','IPC','BufferPin'))::int AS internal
          FROM pg_stat_activity
          WHERE datname = current_database() AND usename = 'mas_app_runtime'`,
        query_timeout: 400,
      }).then(({ rows }) => {
        if (rows[0]) {
          const { visible, ...data } = rows[0];
          dbSamples.push(cfg.s13Diagnostics ? { atMs, ...data, visible } : { atMs, ...data });
        }
      }).catch(() => {}).finally(() => { dbSampleRunning = null; });
    }, 100) : null;
    try {
      await Promise.all([stuTask, guruTask, procTask, admTask]);
    } finally {
      if (timer) clearInterval(timer);
      await dbSampleRunning;
      details.mixedPostgresWaitSamples = dbSamples;
    }
    details.monitoringCohortDurationMs = Number((performance.now() - monT0).toFixed(2));
    details.activeMonitoringActors = {
      proctors: activeMonitoringActors.proctors.size,
      admins: activeMonitoringActors.admins.size,
      teachers: activeMonitoringActors.teachers.size,
      distinctRooms: validRooms.length,
    };
  });

  // S14: Authorized live question revision (ACX + expected_content_sha256) & student 403 denial
  await execScenario('S14_LIVE_CORRECTIONS', 2, async ({ http, details, markFail }) => {
    if (stuList[0]?.token) {
      const stuState = await http('GET', `/api/lcr/questions/state?paket_id=${encodeURIComponent(cfg.paketId)}&id_soal=Q1`, {
        actor: stuList[0],
        headers: stuList[0].ipHdr,
        expectStatus: 403,
      });
      details.studentLcrDeniedStatus = stuState.status;
      if (!stuState.ok) { integrity.unauthorizedOperations += 1; markFail(); }
    }
    const actor = teacherTokens[0] || adminTokens[0];
    if (!actor) {
      if ((cfg.teachers?.length ?? 0) > 0 || (cfg.admins?.length ?? 0) > 0) markFail();
      else details.studentOnlyProfileNoStaffLcr = true;
      return;
    }
    const stRes = await http('GET', `/api/lcr/questions/state?paket_id=${encodeURIComponent(cfg.paketId)}&id_soal=Q1`, { actor, expectStatus: 200 });
    const shaBefore = stRes.json?.content_sha256;
    if (!stRes.ok || !shaBefore) { markFail(); return; }
    const revRes = await http('POST', '/api/lcr/questions/revise', {
      actor,
      headers: {
        'x-action-confirmed': 'true',
        'idempotency-key': `sl10rc11r1-lcr-${crypto.randomBytes(6).toString('hex')}`,
        'x-reauth-password': actor.password,
      },
      body: {
        paket_id: cfg.paketId,
        id_soal: 'Q1',
        expected_content_sha256: shaBefore,
        changes: { pertanyaan_html: '<p>Q1 (revisi resmi terotorisasi SL10-RC11-R1)</p>' },
        reason: 'Uji revisi live SL10-RC11-R1',
      },
      expectStatus: 200,
    });
    details.lcrRevisedOk = revRes.ok;
    details.newRevisionNo = revRes.json?.revision_no ?? null;
    if (!revRes.ok) markFail();
    else coverage.recordActorActivity(actor.role, actor.id);
  });

  // S15: Targeted revision notices + real SSE stream + active announcements
  await execScenario('S15_TARGETED_NOTICES', Math.min(8, Math.max(1, stuList.length)), async ({ http, details, markFail }) => {
    const sample = stuList.slice(0, Math.min(6, stuList.length));
    let sseReadyCount = 0;
    let noticesResolvedCount = 0;
    await runScenarioPool(sample, 4, async (st) => {
      const access = await currentToken(st);
      if (authLifecycle && (!access || abortedReason)) return;
      if (authLifecycle) realtimeOps.started += 1;
      const sse = await readSseReady(cfg.origin, access, `attempt_control:${st.attemptId}`, 4000);
      if (authLifecycle && sse.status === 401) stopForAuth('SSE_UNEXPECTED_401', sse.status, 'GET', '/api/realtime/stream');
      if (authLifecycle && sse.ok) realtimeOps.succeeded += 1;
      if (sse.ok) {
        sseReadyCount += 1;
        realtimeTracker.record(sse.readyLatencyMs);
      }
      const nt = await http('GET', `/api/lcr/attempts/${st.attemptId}/notices`, { actor: st, headers: st.ipHdr, expectStatus: 200 });
      const ann = await http('GET', '/api/announcements/active', { actor: st, headers: st.ipHdr, expectStatus: 200 });
      if (!nt.ok || !ann.ok) markFail();
      else coverage.recordActorActivity('SISWA', st.id);
      const items = Array.isArray(nt.json?.notices) ? nt.json.notices : [];
      if (items.length > 0) {
        const res = await http('POST', `/api/lcr/attempts/${st.attemptId}/notices/resolve`, {
          actor: st,
          headers: st.ipHdr,
          body: { items: [{ notice_id: items[0].notice_id, resolution: 'ACKNOWLEDGED', channel: 'ONLINE' }] },
          expectStatus: 200,
        });
        if (res.ok) noticesResolvedCount += 1;
      }
    });
    details.sseReadyCount = sseReadyCount;
    details.noticesResolvedCount = noticesResolvedCount;
    const expectsNotices = Boolean(teacherTokens[0] || adminTokens[0]);
    if (sseReadyCount === 0 || (expectsNotices && noticesResolvedCount === 0)) markFail();
  });

  // S16: PG transaction & pool pressure + pg_stat_* inspection
  await execScenario('S16_PG_TX_PRESSURE', { offeredActors: Math.max(1, stuList.length), targetInFlight: conc }, async ({ http, details, recordSaveOutcome, markFail }) => {
    await runScenarioPool(stuList, conc, async (st) => {
      st.revision += 1;
      const items = [{ id_soal: 'Q1', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' }];
      const sv = await saveAnswerRpc(http, st, items);
      recordSaveOutcome(st.id, sv, items);
    });
    if (cfg.pgClient) {
      const pgStats = await cfg.pgClient.query(`
        SELECT
          current_setting('max_connections')::int AS max_connections,
          (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()) AS active_db_connections,
          (SELECT count(*)::int FROM pg_locks WHERE NOT granted) AS waiting_locks,
          (SELECT deadlocks::bigint FROM pg_stat_database WHERE datname = current_database())::text AS deadlocks
      `);
      s16PgMetrics = pgStats.rows[0] ?? null;
      details.pgMetrics = s16PgMetrics;
      if (Number(s16PgMetrics?.deadlocks ?? 0) > 0) markFail();
    }
  });

  // S17: Controlled TCP fault proxy injection (separate fault evidence)
  await execScenario('S17_CONTROLLED_NET_FAULT', 2, async ({ http, details, recordSaveOutcome, markFail, bumpRetry }) => {
    const u = new URL(cfg.origin);
    const proxy = await startFaultInjectionTcpProxy(u.hostname, Number(u.port));
    try {
      const st = stuList[0];
      if (!st) { markFail(); return; }
      proxy.setFault({ nextLatencyMs: 80, nextDropCount: 2 });
      st.revision += 1;
      const opId = crypto.randomUUID();
      const items = [{ id_soal: 'Q2', answer_json: { type: 'PG', value: 'C' }, legacy_answer: 'C', is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' }];
      const firstTry = await saveAnswerRpc(http, st, items, { baseOrigin: proxy.origin, timeoutMs: 2500, operationId: opId });
      if (firstTry.status === 0) bumpRetry();
      proxy.setFault({ nextLatencyMs: 90, nextDropCount: 0 });
      const retry = await saveAnswerRpc(http, st, items, { baseOrigin: proxy.origin, timeoutMs: 4000, operationId: opId });
      const sem = recordSaveOutcome(st.id, retry, items);
      details.proxyStats = proxy.getStats();
      details.firstAttemptStatus = firstTry.status;
      details.retrySemanticOk = sem.semanticOk;
      if (proxy.getStats().droppedConnections < 1 || !sem.semanticOk) markFail();
    } finally {
      await proxy.close();
    }
  });

  // Capture pre-restart warmed worker telemetry on oldPid right before S18 terminates it
  if (hasSc('S18_CONTROLLED_WORKER_FAULT')) {
    memPreRestartWarm = await sampleMemWithHealth('pre_s18_warm');
  }

  // S18: Controlled worker fault & restart (separate fault evidence)
  await execScenario('S18_CONTROLLED_WORKER_FAULT', { offeredActors: 1, targetInFlight: 1 }, async ({ details, markFail }) => {
    if (typeof cfg.restartWorker !== 'function') {
      markFail();
      details.error = 'restartWorker hook missing';
      return;
    }
    const r = await cfg.restartWorker();
    details.downObservedReadyzFailed = r.downObserved === true;
    details.oldWorkerPid = r.oldPid ?? null;
    details.newWorkerPid = r.newPid ?? null;
    details.recoveryTimeMs = r.recoveryTimeMs ?? null;
    if (!r.downObserved || !r.recoveredReadyz200) markFail();
  });

  // Capture cold post-restart baseline on newPid immediately after S18 spawns it
  if (hasSc('S18_CONTROLLED_WORKER_FAULT')) {
    memPostRestartCold = await sampleMemWithHealth('post_s18_cold');
  }

  // S19: Full session resume & answer sync post worker restart
  await execScenario('S19_INTERRUPTION_RECOVERY', { offeredActors: Math.max(1, stuList.length), targetInFlight: conc }, async ({ http, details, recordSaveOutcome, markFail }) => {
    await runScenarioPool(stuList, conc, async (st) => {
      const res = await http('POST', '/api/database/rpc/rpc_resume_official_exam', {
        actor: st,
        headers: st.ipHdr,
        body: { p_sesi_id: cfg.sesiId, p_paket_id: cfg.paketId, p_continuity_nonce: st.continuityNonce },
        expectStatus: 200,
      });
      if (!res.ok) markFail();
      st.revision += 1;
      const items = [{ id_soal: 'Q3', answer_json: { type: 'PG', value: 'D' }, legacy_answer: 'D', is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' }];
      const sv = await saveAnswerRpc(http, st, items);
      recordSaveOutcome(st.id, sv, items);
    });
    if (!abortedReason && cfg.pgClient && stuList.length > 0) {
      const dbCheck = await cfg.pgClient.query(
        "SELECT count(*)::int AS cnt FROM public.exam_answers WHERE attempt_id = ANY($1::uuid[]) AND id_soal IN ('Q1','Q2','Q3');",
        [stuList.map((s) => s.attemptId).filter(Boolean)]
      );
      details.postRecoveryAnswerRows = dbCheck.rows[0]?.cnt ?? 0;
      if (details.postRecoveryAnswerRows !== stuList.length * 3) {
        integrity.lostAnswers += Math.max(1, stuList.length * 3 - details.postRecoveryAnswerRows);
        markFail();
      }
    }
  });

  // S20: Predefined fixed post-restart warm-up + FULL measured endurance + continuity parity + bounded multi-scope memory tracking
  let enduranceElapsedSec = 0;
  let enduranceMeasuredStudentOps = 0;
  let enduranceMeasuredTotalOps = 0;
  await execScenario('S20_ENDURANCE_7200S', { offeredActors: Math.max(1, stuList.length), targetInFlight: steadyWaveConc }, async ({ http, details, recordSaveOutcome, markFail, workloadCounts }) => {
    const configuredEnduranceSec = Math.max(1, Number(cfg.enduranceSec ?? (smokeOnly ? 2 : 7200)));
    const targetDurMs = configuredEnduranceSec * 1000;
    const configuredWarmupSec = resolvePostRestartWarmupSec({
      enduranceSec: configuredEnduranceSec,
      smokeOnly,
      explicitWarmupSec: cfg.enduranceWarmupSec ?? null,
    });
    const warmupDurMs = configuredWarmupSec * 1000;

    let offset = 0;
    let directContinuityChecks = 0;
    let abortedMidS20 = false;
    const activeActors = authLifecycle ? [...stuList, ...teacherTokens, ...proctorTokens, ...adminTokens] : [];
    const sampleEnduranceMemory = async (phase) => {
      const snapshot = await sampleMemWithHealth(phase);
      // A previously observed cgroup peak cannot recover below the existing absolute limit.
      if (authLifecycle && hostExecutionOccurred && snapshot.cgroup?.peakBytes > RC11_R1_RESOURCE_BUDGET.memoryMaxBytes) {
        abortedReason ??= 'S20_ABSOLUTE_MEMORY_PEAK';
        markFail();
      }
      return snapshot;
    };

    const runEnduranceWave = async (waveIndex, countMeasured) => {
      if (typeof cfg.recheckProdSafety === 'function') {
        const cont = await cfg.recheckProdSafety();
        if (cont?.continuityState !== 'INACTIVE') {
          abortedReason = `MID_RUN_SAFETY_STOP:${cont?.continuityState ?? 'UNKNOWN'}:${cont?.reasonCode ?? ''}`;
          markFail();
          abortedMidS20 = true;
          return { studentOps: 0, staffOps: 0, aborted: true };
        }
      }
      if (authLifecycle) {
        await authLifecycle.refreshDue(activeActors);
        if (abortedReason) return { studentOps: 0, staffOps: 0, aborted: true };
      }
      const initialRequests = workloadCounts().total;
      const waveSize = Math.min(steadyWaveConc, stuList.length);
      const waveStudents = [];
      for (let k = 0; k < waveSize; k += 1) waveStudents.push(stuList[(offset + k) % stuList.length]);
      offset = (offset + waveSize) % stuList.length;

      let studentOps = 0;
      await runScenarioPool(waveStudents, waveSize, async (st) => {
        if (!st?.token || !st?.attemptId) return;
        st.revision += 1;
        const items = [{ id_soal: 'Q1', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' }];
        const sv = await saveAnswerRpc(http, st, items);
        recordSaveOutcome(st.id, sv, items);
        if (!sv.skipped) studentOps += 1;
      });

      let staffOps = 0;
      if (authLifecycle && abortedReason) return { studentOps, staffOps, aborted: true };
      if (waveIndex % 10 === 1) {
        const staffRoundIdx = Math.floor((waveIndex - 1) / 10);
        const validRooms = distinctRooms.length > 0 ? distinctRooms : [stuList[0]?.ruangId].filter(Boolean);
        const staffWork = [];
        if (adminTokens.length > 0) {
          const ad = adminTokens[staffRoundIdx % adminTokens.length];
          staffWork.push((async () => {
            const adSnap = await http('POST', '/api/database/rpc/rpc_get_admin_monitoring_snapshot', {
              actor: ad,
              headers: ad.ipHdr,
              body: { p_sesi_id: cfg.sesiId, p_physical_room_id: null, p_ruang_id: null, p_status_filter: 'ALL', p_search: null, p_limit: 50, p_offset: 0 },
              expectStatus: 200,
              metricRole: 'ADMIN',
            });
            const routeCont = await http('GET', '/api/exam/continuity/status', { actor: ad, headers: ad.ipHdr, expectStatus: 200, metricRole: 'ADMIN' });
            const rpcCont = await http('POST', '/api/database/rpc/rpc_get_exam_continuity_status', { actor: ad, headers: ad.ipHdr, body: {}, expectStatus: 200, metricRole: 'ADMIN' });
            staffOps += 3;
            if (!adSnap.ok || !routeCont.ok || !rpcCont.ok || routeCont.json?.continuityState !== rpcCont.json?.continuity_state) {
              markFail();
            } else {
              if (countMeasured) directContinuityChecks += 1;
              coverage.recordActorActivity('ADMIN', ad.id);
              activeMonitoringActors.admins.add(ad.id);
            }
          })());
        }
        if (proctorTokens.length > 0) {
          const procBatchSize = Math.min(proctorTokens.length, 4);
          for (let k = 0; k < procBatchSize; k += 1) {
            const pr = proctorTokens[(staffRoundIdx * procBatchSize + k) % proctorTokens.length];
            staffWork.push((async () => {
              const snap = await http('POST', '/api/database/rpc/rpc_get_proctor_room_snapshot', {
                actor: pr,
                headers: pr.ipHdr,
                body: { p_sesi_id: cfg.sesiId, p_ruang_id: pr.ruangId },
                expectStatus: 200,
                metricRole: 'PENGAWAS',
              });
              staffOps += 1;
              if (snap.ok) {
                coverage.recordActorActivity('PENGAWAS', pr.id);
                activeMonitoringActors.proctors.add(pr.id);
              }
            })());
          }
        }
        if (teacherTokens.length > 0) {
          const t = teacherTokens[staffRoundIdx % teacherTokens.length];
          staffWork.push((async () => {
            const cat = await http('GET', '/api/admin/catalog/packages?page=1&pageSize=25&periodScope=ACTIVE_ONLY', {
              actor: t,
              headers: t.ipHdr,
              expectStatus: 200,
              metricRole: 'GURU',
            });
            staffOps += 1;
            if (cat.ok) {
              coverage.recordActorActivity('GURU', t.id);
              activeMonitoringActors.teachers.add(t.id);
            }
          })());
        }
        await Promise.all(staffWork);
      }
      if (authLifecycle) staffOps = workloadCounts().total - initialRequests - studentOps;
      return { studentOps, staffOps, aborted: Boolean(authLifecycle && abortedReason) };
    };

    // Phase A: Predefined, fixed, bounded, reproducible post-restart warm-up BEFORE endurance_baseline & BEFORE the measured clock.
    // Never adaptive, never calls GC, never hides errors, and never reduces the full measured endurance duration.
    let warmupWaves = 0;
    let warmupOps = 0;
    let warmupStaffChecks = 0;
    let actualWarmupSec = 0;
    if (warmupDurMs > 0 && stuList.length > 0) {
      memWarmupStart = await sampleEnduranceMemory('post_s19_warmup_start');
      const warmStartMs = Date.now();
      while (Date.now() - warmStartMs < warmupDurMs && !abortedMidS20 && !(authLifecycle && abortedReason)) {
        warmupWaves += 1;
        const wRes = await runEnduranceWave(warmupWaves, false);
        warmupOps += wRes.studentOps + wRes.staffOps;
        if (wRes.staffOps > 0) warmupStaffChecks += 1;
        if (wRes.aborted) { abortedMidS20 = true; break; }
        const remW = warmupDurMs - (Date.now() - warmStartMs);
        if (remW > 100) await new Promise((r) => setTimeout(r, Math.min(250, remW)));
      }
      actualWarmupSec = Number(((Date.now() - warmStartMs) / 1000).toFixed(2));
    }

    warmupSummary = {
      policy: configuredWarmupSec > 0 ? 'FIXED_DURATION_POST_RESTART_WARMUP' : 'SMOKE_ZERO_WARMUP',
      configuredSec: configuredWarmupSec,
      actualSec: actualWarmupSec,
      waves: warmupWaves,
      operations: warmupOps,
      staffCheckRounds: warmupStaffChecks,
      stopReason: abortedMidS20 ? 'ABORTED_BY_SAFETY_STOP' : configuredWarmupSec > 0 ? 'FIXED_DURATION_ELAPSED' : 'SMOKE_BYPASSED',
    };

    // Capture deterministic endurance baseline strictly at end of fixed warm-up (before measured clock starts)
    if (!abortedMidS20 && configuredWarmupSec > 0) {
      memEnduranceStart = await sampleEnduranceMemory('endurance_baseline');
      enduranceMemSamples.push(memEnduranceStart);
    }

    // Phase B: FULL measured endurance duration executed strictly AFTER fixed warm-up completes
    const measuredStartMs = Date.now();
    let iterations = 0;
    const sampleIntervalMs = Math.max(2000, Math.floor(targetDurMs / 12));
    let lastSampleMs = measuredStartMs;
    let nextProgressAt = measuredStartMs;
    const measuredBaseline = workloadCounts();
    const progress = (state) => {
      if (!authLifecycle) return;
      const counts = workloadCounts();
      const auth = authLifecycle.summary();
      const line = `ENDURANCE_PROGRESS|state=${state}|elapsedSec=${Math.floor((Date.now() - measuredStartMs) / 1000)}|ok=${counts.successful - measuredBaseline.successful}|failed=${counts.failed - measuredBaseline.failed}|refreshOk=${auth.succeeded}|refreshFailed=${auth.failed}|healthOk=${healthOps.succeeded}|healthFailed=${healthOps.started - healthOps.succeeded}`;
      if (hostExecutionOccurred) console.log(line);
    };
    if (!abortedReason) progress('START');

    while (!abortedMidS20 && !(authLifecycle && abortedReason) && Date.now() - measuredStartMs < targetDurMs && stuList.length > 0) {
      iterations += 1;
      const mRes = await runEnduranceWave(iterations, true);
      enduranceMeasuredStudentOps += mRes.studentOps;
      enduranceMeasuredTotalOps += mRes.studentOps + mRes.staffOps;
      if (mRes.aborted) { abortedMidS20 = true; break; }

      if (!memEnduranceStart) {
        memEnduranceStart = await sampleEnduranceMemory('endurance_baseline');
        enduranceMemSamples.push(memEnduranceStart);
        lastSampleMs = Date.now();
      }

      const nowMs = Date.now();
      if (nowMs >= nextProgressAt + 60_000) {
        progress('RUNNING');
        nextProgressAt = nowMs;
      }
      if (nowMs - lastSampleMs >= sampleIntervalMs && enduranceMemSamples.length < 24) {
        enduranceMemSamples.push(await sampleEnduranceMemory(`endurance_sample_${enduranceMemSamples.length}`));
        lastSampleMs = nowMs;
      }

      const rem = targetDurMs - (Date.now() - measuredStartMs);
      if (rem > 100) await new Promise((r) => setTimeout(r, Math.min(250, rem)));
    }
    enduranceElapsedSec = abortedMidS20 && iterations === 0 ? 0 : Number(((Date.now() - measuredStartMs) / 1000).toFixed(2));
    if (!memEnduranceStart) memEnduranceStart = await sampleMemWithHealth('endurance_baseline');
    memEnduranceEnd = await sampleMemWithHealth('endurance_end');
    enduranceMemSamples.push(memEnduranceEnd);
    progress(abortedReason ? 'STOPPED' : 'COMPLETE');
    details.warmup = warmupSummary;
    details.configuredSec = configuredEnduranceSec;
    details.actualElapsedSec = enduranceElapsedSec;
    details.iterations = iterations;
    details.measuredOperations = enduranceMeasuredTotalOps;
    details.cohortRotationsCompleted = Number((enduranceMeasuredStudentOps / Math.max(1, stuList.length)).toFixed(2));
    details.directContinuityChecks = directContinuityChecks;
    details.enduranceAccepted = !smokeOnly && hostExecutionOccurred && enduranceElapsedSec >= RC11_SAFETY_THRESHOLDS.requiredEnduranceDurationSec && !abortedReason;
  });

  const checkFinalResultRows = async (details, key, markVerificationFailed, markFail) => {
    if (abortedReason || !cfg.pgClient || stuList.length === 0) return;
    const resDb = await cfg.pgClient.query(
      `SELECT coalesce(sum(n),0)::int AS total,
              count(*)::int AS distinct_attempts,
              coalesce(sum(n - 1),0)::int AS extra_results
         FROM (SELECT count(*)::int AS n FROM public.exam_results
                WHERE attempt_id = ANY($1::uuid[]) GROUP BY attempt_id) AS results;`,
      [stuList.map((s) => s.attemptId).filter(Boolean)],
    );
    const row = resDb.rows[0];
    details[key] = row?.total ?? null;
    if (row?.extra_results > 0) {
      integrity.duplicateAcceptedSubmissions += row.extra_results;
      markFail();
    }
    if (row?.distinct_attempts !== stuList.length) markVerificationFailed();
  };

  // S11: Synchronized submit + post-submit fail-closed checks (403 questions & ALREADY_FINALIZED save)
  await execScenario('S11_SYNC_SUBMIT', { offeredActors: Math.max(1, stuList.length), targetInFlight: conc }, async ({ http, details, markFail, markVerificationFailed }) => {
    await runScenarioPool(stuList, conc, async (st) => {
      const sub = await submitExamRpc(http, st);
      if (sub.skipped) return;
      if (!sub.ok || sub.json?.submitted !== true) {
        if (sub.ok && sub.json?.submitted === false) {
          rejectedDomainWrites += 1;
          markFail();
        } else markVerificationFailed();
        if (authLifecycle) return;
      } else {
        coverage.recordActorActivity('SISWA', st.id);
      }
      const qAfter = await http('POST', '/api/database/rpc/rpc_get_attempt_questions', {
        actor: st,
        headers: st.ipHdr,
        body: { p_attempt_id: st.attemptId },
        expectStatus: 403,
      });
      if (!qAfter.ok && !qAfter.skipped) {
        if (qAfter.status >= 200 && qAfter.status < 300 && qAfter.json?.questions?.length > 0 && Array.isArray(qAfter.json.questions)) {
          integrity.crossUserExposure += 1;
          markFail();
        } else markVerificationFailed();
      }
      const svAfter = await saveAnswerRpc(http, st, [
        { id_soal: 'Q1', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', is_doubt: false, revision: st.revision + 5, source: 'CLIENT_AUTOSAVE' },
      ]);
      if (!svAfter.skipped && (!svAfter.ok || svAfter.json?.saved !== false || svAfter.json?.reason !== 'ALREADY_FINALIZED')) {
        if (svAfter.ok && svAfter.json?.saved === true) {
          integrity.falseSavedOrSubmittedIndicators += 1;
          markFail();
        } else markVerificationFailed();
      }
    });
    await checkFinalResultRows(details, 'examResultsCount', markVerificationFailed, markFail);
  });

  // S12: Bounded duplicate submit idempotency (duplicate=true, 1 exam_results row per student)
  await execScenario('S12_DUP_SUBMIT_IDEMPOTENCY', { offeredActors: Math.max(1, stuList.length), targetInFlight: conc }, async ({ http, details, markFail, markVerificationFailed }) => {
    await runScenarioPool(stuList, conc, async (st) => {
      const dup = await submitExamRpc(http, st);
      if (!dup.skipped && (!dup.ok || dup.json?.duplicate !== true)) markVerificationFailed();
    });
    await checkFinalResultRows(details, 'examResultsCountAfterDup', markVerificationFailed, markFail);
  });

  elMon.disable();
  recorded.sort((a, b) => a.order - b.order);

  const memTeardown = sampleMem('suite_teardown');
  const memoryTelemetry = computeEnduranceMemoryTelemetry({
    coldStart: memColdStart,
    preRestartWarm: memPreRestartWarm,
    postRestartCold: memPostRestartCold,
    warmupStart: memWarmupStart,
    enduranceStart: memEnduranceStart,
    enduranceEnd: memEnduranceEnd,
    teardown: memTeardown,
    samples: enduranceMemSamples,
    warmupInfo: warmupSummary,
  });

  const covSummary = coverage.summarize(configuredByRole);
  const configuredAccounts = Object.values(configuredByRole).reduce((a, b) => a + b, 0);
  const achievedActiveAuthenticatedUsers = Object.values(covSummary.distinctActiveByRole).reduce((a, b) => a + b, 0);
  const offeredUsers = cfg.offeredUsers ?? configuredAccounts;
  const maxScenarioConc = [...recorded, ...Object.values(faultEvidence)].reduce((mx, sc) => Math.max(mx, sc.achievedConcurrency ?? 0), 0);
  const peakInFlight = Math.max(globalPeakInFlight, maxScenarioConc);
  const burstIds = new Set(['S02_SYNC_ADMISSION', 'S03_QUESTION_DELIVERY', 'S06_SYNC_AUTOSAVE', 'S11_SYNC_SUBMIT', 'S13_MIXED_4_ROLES_960_20_15_5', 'S16_PG_TX_PRESSURE', 'S19_INTERRUPTION_RECOVERY']);
  const burstScenarios = recorded.filter((sc) => burstIds.has(sc.id));
  const achievedSyncBurstPeakInFlight = burstScenarios.reduce((mx, sc) => Math.max(mx, sc.achievedConcurrency ?? 0), 0);
  const s20Scenario = recorded.find((sc) => sc.id === 'S20_ENDURANCE_7200S') ?? null;
  const achievedSteadyWavePeakInFlight = s20Scenario?.achievedConcurrency ?? 0;
  const expectedBurstFloor = Math.min(conc, Math.max(1, stuList.length));
  const expectedSteadyFloor = Math.min(steadyWaveConc, Math.max(1, stuList.length));
  const concurrencyShortfallDetected =
    achievedActiveAuthenticatedUsers < configuredAccounts ||
    (!smokeOnly && burstScenarios.length > 0 && Math.max(peakInFlight, achievedSyncBurstPeakInFlight) < expectedBurstFloor) ||
    (!smokeOnly && Boolean(s20Scenario) && achievedSteadyWavePeakInFlight < expectedSteadyFloor);

  const unexpected5xxPct = totalOpsAll > 0 ? Number(((total5xxAll * 100) / totalOpsAll).toFixed(4)) : 0;
  const timeoutRatePct = totalOpsAll > 0 ? Number(((totalTimeoutsAll * 100) / totalOpsAll).toFixed(4)) : 0;
  const autosaveStats = autosaveTracker.summarize();
  const submitStats = submitTracker.summarize();
  const snapshotStats = snapshotTracker.summarize();
  const mediaStats = mediaTracker.summarize();
  const proctorSnapshotStats = proctorSnapshotTracker.summarize();
  const proctorSnapshotColdStats = proctorSnapshotColdTracker.summarize();
  const proctorSnapshotWarmStats = proctorSnapshotWarmTracker.summarize();
  const adminMonitoringStats = adminMonitoringTracker.summarize();
  const adminMonitoringColdStats = adminMonitoringColdTracker.summarize();
  const adminMonitoringWarmStats = adminMonitoringWarmTracker.summarize();
  const guruOpsStats = guruOpsTracker.summarize();
  const realtimeStats = realtimeTracker.summarize();
  const activeMonitoringSummary = {
    configuredProctors: cfg.proctors?.length ?? 0,
    activeMonitoringProctors: activeMonitoringActors.proctors.size,
    configuredAdmins: cfg.admins?.length ?? 0,
    activeMonitoringAdmins: activeMonitoringActors.admins.size,
    configuredTeachers: cfg.teachers?.length ?? 0,
    activeTeachers: activeMonitoringActors.teachers.size,
    distinctPhysicalRooms: Math.max(1, distinctRooms.length),
  };

  const verdict = reduceSuiteVerdict({
    profile: cfg.profile ?? 'Mixed1000',
    targetUsers: offeredUsers,
    smokeOnly,
    hostExecutionOccurred,
    elapsedSec: enduranceElapsedSec,
    priorStagePassed: true,
    abortedReason,
    integrity,
    rejectedDomainWrites,
    requiredScenarios,
    executedScenarios: [...recorded, ...Object.values(faultEvidence)],
    missingRequiredRoles: covSummary.missingRequiredRoles,
    concurrencyShortfallDetected,
    requireProctorMonitoringSamples: proctorTokens.length > 0,
    requireAdminMonitoringSamples: adminTokens.length > 0,
    metrics: {
      unexpected5xxPct,
      timeoutRatePct,
      autosaveP95Ms: autosaveStats.p95,
      submitP95Ms: submitStats.p95,
      snapshotP95Ms: snapshotStats.p95,
      proctorSnapshotP95Ms: proctorSnapshotStats.p95,
      proctorSnapshotCount: proctorSnapshotStats.count,
      adminMonitoringP95Ms: adminMonitoringStats.p95,
      adminMonitoringCount: adminMonitoringStats.count,
      mediaP95Ms: mediaStats.p95,
      generatorEventLoopP99Ms: maxElP99Ms,
      memoryGrowthPct: memoryTelemetry.effectiveEnduranceGrowthPct,
      absoluteMemoryBytes: memoryTelemetry.cgroup.peakBytes ?? memoryTelemetry.generator.fullRunPeakRssBytes,
    },
  });

  return {
    runnerId: SL10_RC11_R1_RUNNER_ID,
    profile: cfg.profile ?? 'Mixed1000',
    executionMode: cfg.executionMode ?? (smokeOnly ? 'REAL_APP_LOOPBACK_CI_SMOKE' : hostExecutionOccurred ? 'REAL_APP_STAGING_HOST' : 'LOCAL_ISOLATED_NON_HOST'),
    usesRealAppEndpoints: true,
    hostExecutionOccurred: verdict.hostExecutionOccurred,
    acceptanceEligible: verdict.acceptanceEligible,
    enduranceAccepted: verdict.enduranceAccepted,
    verdict,
    stopEvaluation: verdict.stopEvaluation,
    ...(authLifecycle ? {
      authentication: {
        refresh: authLifecycle.summary(),
        health: { ...healthOps, failed: healthOps.started - healthOps.succeeded },
        realtime: { ...realtimeOps, failed: realtimeOps.started - realtimeOps.succeeded },
        firstFailure: firstAuthFailure,
        workloadHttpOperations: totalOpsAll,
        allSuiteHttpOperations: totalOpsAll + authLifecycle.summary().started + healthOps.started + realtimeOps.started,
      },
    } : {}),
    actorCoverage: covSummary,
    concurrencyTelemetry: {
      semanticsModel: 'COHORT_USERS_MULTIPLEXED_OVER_BOUNDED_POOL',
      configuredAccounts,
      offeredUsers,
      achievedActiveAuthenticatedUsers,
      targetPoolConcurrency: conc,
      authBurstConcurrency: authConc,
      syncBurstConcurrency: conc,
      steadyWaveConcurrency: steadyWaveConc,
      mediaBurstConcurrency: mediaConc,
      achievedPeakInFlightRequests: peakInFlight,
      achievedSyncBurstPeakInFlight,
      achievedSteadyWavePeakInFlight,
      enduranceCohortRotations: Number((enduranceMeasuredStudentOps / Math.max(1, stuList.length)).toFixed(2)),
      enduranceEffectiveRps: enduranceElapsedSec > 0 ? Number((enduranceMeasuredTotalOps / enduranceElapsedSec).toFixed(2)) : 0,
      totalOperations: totalOpsAll,
      unexpected5xxPct,
      timeoutRatePct,
      concurrencyShortfallDetected,
    },
    memoryTelemetry,
    generatorTelemetry: {
      scope: 'LOAD_GENERATOR_ONLY_NOT_APP_OR_PG',
      maxEventLoopP99Ms: maxElP99Ms,
      eventLoopSaturated: maxElP99Ms > RC11_SAFETY_THRESHOLDS.maxGeneratorEventLoopP99Ms,
      rssStartBytes: memoryTelemetry.generator.coldStartRssBytes,
      enduranceBaselineRssBytes: memoryTelemetry.generator.enduranceBaselineRssBytes,
      rssPeakBytes: memoryTelemetry.generator.fullRunPeakRssBytes,
      rssEndBytes: memoryTelemetry.generator.enduranceEndRssBytes,
      rssGrowthPct: memoryTelemetry.generator.enduranceRssGrowthPct,
      coldToEndRssGrowthPct: memoryTelemetry.generator.coldToEndRssGrowthPct,
    },
    appWorkerTelemetry: {
      scope: 'APP_WORKER_METRICS_MEASURED_ON_HOST_SLICE',
      measuredOnHost: hostExecutionOccurred,
      memory: memoryTelemetry.appWorker,
      observedLatenciesMs: {
        classificationPolicy: 'ROUTE_AND_ROLE_LEVEL_SEPARATED_V2',
        autosave: autosaveStats,
        submit: submitStats,
        snapshot: snapshotStats,
        media: mediaStats,
        proctorSnapshot: proctorSnapshotStats,
        proctorSnapshotCold: proctorSnapshotColdStats,
        proctorSnapshotWarm: proctorSnapshotWarmStats,
        adminMonitoring: adminMonitoringStats,
        adminMonitoringCold: adminMonitoringColdStats,
        adminMonitoringWarm: adminMonitoringWarmStats,
        guruOps: guruOpsStats,
        realtime: realtimeStats,
        monitoringCacheStats,
      },
    },
    activeMonitoringSummary,
    postgresTelemetry: {
      scope: 'PG16_STAGING_METRICS_SEPARATE_FROM_GENERATOR',
      observedPgMetricsS16: s16PgMetrics,
    },
    resourceBudgetAssessment: RC11_R1_RESOURCE_BUDGET,
    continuitySafetyBoundary: assertRc11SafetyBoundary(),
    scenarios: recorded,
    faultEvidence,
    integrity,
    rejectedDomainWrites,
    abortedReason,
  };
}

export function runRc10AdapterSelfTest() {
  const ctx = {
    attemptId: 'att-st-1',
    mode: 'OFFICIAL',
    sentItems: [{ id_soal: 'Q1', revision: 3, legacy_answer: 'B', is_doubt: false }],
    expectedOperationId: 'op-st-1',
    expectedResetCount: 0,
    expectedAnswerResetAt: null,
    expectedWriterLeaseEpoch: 1,
  };

  // F01: missing item_acks (even with saved=true and accepted_items) MUST fail semantic validation
  const badMissingAcks = verifySaveBatchSemanticOutcome(
    { ok: true, status: 200, json: { saved: true, accepted_items: [{ id_soal: 'Q1', revision: 3 }], op_id: 'op-st-1', replayed_op: false, reset_count: 0, answer_reset_at: null, writer_lease_epoch: 1, server_now: '2026-12-07T11:00:00Z' } },
    ctx.sentItems,
    ctx
  );
  assert.equal(badMissingAcks.transportOk, true);
  assert.equal(badMissingAcks.semanticOk, false);
  assert.equal(badMissingAcks.confirmedCount, 0);

  // STALE must NEVER count as semantic acceptance
  const badStale = verifySaveBatchSemanticOutcome(
    {
      ok: true,
      status: 200,
      json: {
        saved: true,
        upserted_count: 0,
        idempotent_replays: 0,
        stale_rejected: 1,
        item_acks: [{ id_soal: 'Q1', revision: 3, status: 'STALE', server_revision: 5 }],
        stale_items: [{ id_soal: 'Q1', revision: 3, server_revision: 5 }],
        op_id: 'op-st-1',
        replayed_op: false,
        reset_count: 0,
        answer_reset_at: null,
        writer_lease_epoch: 1,
        server_now: '2026-12-07T11:00:00Z',
      },
    },
    ctx.sentItems,
    ctx
  );
  assert.equal(badStale.semanticOk, false);
  assert.equal(badStale.staleCount, 1);

  const okSave = verifySaveBatchSemanticOutcome(
    {
      ok: true,
      status: 200,
      json: {
        saved: true,
        upserted_count: 1,
        idempotent_replays: 0,
        stale_rejected: 0,
        item_acks: [{ id_soal: 'Q1', revision: 3, status: 'ACCEPTED', server_revision: 3 }],
        accepted_items: [{ id_soal: 'Q1', revision: 3 }],
        replayed_items: [],
        stale_items: [],
        op_id: 'op-st-1',
        replayed_op: false,
        reset_count: 0,
        answer_reset_at: null,
        writer_lease_epoch: 1,
        server_now: '2026-12-07T11:00:00Z',
      },
    },
    ctx.sentItems,
    ctx
  );
  assert.equal(okSave.semanticOk, true);
  assert.equal(okSave.confirmedCount, 1);

  // Bounded latency tracker stays constant-size even under 20,000 samples
  const tr = createBoundedLatencyTracker(256);
  for (let i = 1; i <= 20000; i += 1) tr.record(i % 100);
  const trSum = tr.summarize();
  assert.equal(trSum.count, 20000);
  assert.equal(trSum.reservoirSize, 256);

  // Memory growth > 30% threshold MUST still trigger STOP_MEMORY_GROWTH_PCT
  const vMemOver = reduceSuiteVerdict({ profile: 'Ramp100', targetUsers: 100, smokeOnly: false, hostExecutionOccurred: true, metrics: { memoryGrowthPct: 30.1 } });
  assert.equal(vMemOver.shouldStop, true);
  assert.ok(vMemOver.reasons.includes('STOP_MEMORY_GROWTH_PCT:30.1'));

  const vSmoke = reduceSuiteVerdict({ profile: 'Mixed1000', targetUsers: 1000, smokeOnly: true, hostExecutionOccurred: true });
  assert.equal(vSmoke.hostExecutionOccurred, false);
  assert.equal(vSmoke.acceptanceEligible, false);

  const endBudget = computeRc11RunTimeoutBudget({ profile: 'Endurance7200s', enduranceSec: 7200, smokeOnly: false });
  assert.equal(endBudget.psSshTimeoutMs, 8760000);

  assert.equal(resolvePostRestartWarmupSec({ enduranceSec: 180, smokeOnly: false }), RC11_POST_RESTART_WARMUP_SEC);
  assert.equal(resolvePostRestartWarmupSec({ enduranceSec: 7200, smokeOnly: false }), RC11_POST_RESTART_WARMUP_SEC);
  assert.equal(resolvePostRestartWarmupSec({ enduranceSec: 180, smokeOnly: true }), 0);

  const sched100 = resolveConcurrencySchedule({ totalUsers: 100, studentCount: 96 });
  assert.equal(sched100.syncBurstConcurrency, 24);
  assert.equal(sched100.authBurstConcurrency, 16);
  assert.equal(sched100.steadyWaveConcurrency, 16);
  const sched1000 = resolveConcurrencySchedule({ totalUsers: 1000, studentCount: 960 });
  assert.equal(sched1000.syncBurstConcurrency, 24);
  assert.equal(sched1000.steadyWaveConcurrency, 24);

  assert.deepEqual(
    classifyObservedHttpLatency('POST', '/api/database/rpc/rpc_save_answer_batch', { actorRole: 'SISWA' }),
    { bucket: 'autosave', alsoSnapshot: false, cachePhase: null }
  );
  assert.deepEqual(
    classifyObservedHttpLatency('POST', '/api/database/rpc/rpc_get_proctor_room_snapshot', { actorRole: 'PENGAWAS', cacheOutcome: 'MISS' }),
    { bucket: 'proctorSnapshot', alsoSnapshot: true, cachePhase: 'cold' }
  );
  assert.deepEqual(
    classifyObservedHttpLatency('POST', '/api/database/rpc/rpc_get_proctor_room_snapshot', { actorRole: 'ADMIN', cacheOutcome: 'HIT' }),
    { bucket: 'adminMonitoring', alsoSnapshot: true, cachePhase: 'warm' }
  );
  assert.equal(classifyObservedHttpLatency('POST', '/api/database/rpc/rpc_get_proctor_room_snapshot', { actorRole: 'SISWA', isExpectedRejection: true }), null);
  assert.equal(classifyObservedHttpLatency('GET', '/api/admin/observability', { actorRole: 'ADMIN' }), null);
  for (const cacheOutcome of [null, 'COALESCED', 'BYPASS', 'warm']) {
    assert.equal(classifyObservedHttpLatency('POST', '/api/database/rpc/rpc_get_admin_monitoring_snapshot', { cacheOutcome }).cachePhase, null);
  }

  const vAdmSlow = reduceSuiteVerdict({ profile: 'Ramp500', targetUsers: 500, smokeOnly: false, hostExecutionOccurred: true, metrics: { snapshotP95Ms: 40, proctorSnapshotP95Ms: 25, adminMonitoringP95Ms: 145 } });
  assert.equal(vAdmSlow.shouldStop, true);
  assert.ok(vAdmSlow.reasons.includes('STOP_ADMIN_MONITORING_P95:145'));
  const vProcSlow = reduceSuiteVerdict({ profile: 'Ramp500', targetUsers: 500, smokeOnly: false, hostExecutionOccurred: true, metrics: { snapshotP95Ms: 40, proctorSnapshotP95Ms: 132, adminMonitoringP95Ms: 20 } });
  assert.equal(vProcSlow.shouldStop, true);
  assert.ok(vProcSlow.reasons.includes('STOP_PROCTOR_SNAPSHOT_P95:132'));

  return {
    selfTest: 'PASS',
    runnerId: SL10_RC11_R1_RUNNER_ID,
    scenarioCount: RC11_TWENTY_SCENARIOS.length,
    boundedLatencyVerified: true,
    postRestartWarmupSec: RC11_POST_RESTART_WARMUP_SEC,
    ramp100Schedule: sched100,
    enduranceBudget: endBudget,
    strictAckContractVerified: true,
  };
}

const _isDirectCliAdapter = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
})();

if (_isDirectCliAdapter && process.argv.includes('--self-test')) {
  const result = runRc10AdapterSelfTest();
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const server = createServer((request, response) => {
    if (request.url === '/timeout') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.write('{');
    } else if (request.url === '/media') {
      response.end(syntheticPngBytes());
    } else {
      response.writeHead(500, { 'Content-Type': 'application/json' });
      response.end('{"error":"INTERNAL_SERVER_ERROR"}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const failure = await fetchRampResponse(origin + '/failure', {}, 2000, false);
    assert.equal(failure.status, 500);
    assert.equal(failure.json.error, 'INTERNAL_SERVER_ERROR');
    assert.equal(failure.cacheOutcome, null);
    const media = await fetchRampResponse(origin + '/media', {}, 2000, true);
    assert.equal(media.bytes.subarray(0, 4).toString('hex'), '89504e47');
    await assert.rejects(fetchRampResponse(origin + '/timeout', {}, 100, false), { name: 'TimeoutError' });
  } finally {
    server.closeAllConnections();
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
  console.log(JSON.stringify({ ...result, loopbackHttpDeadlineVerified: true }, null, 2));
}
