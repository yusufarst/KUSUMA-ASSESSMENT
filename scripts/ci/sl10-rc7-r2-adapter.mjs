// Sanitized SL10-RC7-R2 Real Authenticated Application Adapter (Node.js 24, zero mocks/bypasses).
// Executes authentic HTTP/RPC/Media/SSE/Catalog/LCR/Continuity/Recovery flows against RC7 server + disposable PG16.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import {
  CONTINUITY_SAFETY_BOUNDARY,
  decideDualLedgerContinuityOutcome,
  evaluateDualLedgerContinuityContract,
  runContinuityContractSelfTest,
} from './sl10-rc7-r2-continuity-contract.mjs';

export const SL10_RC7_R2_RUNNER_ID = 'MAS-V4-SL10-RC7-R2-1000U-7200S';

export const RC7_R2_RESOURCE_BUDGET = Object.freeze({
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
  note:
    'Batas cgroup eksisting 1536M RAM / 200% CPU / 256 TasksMax per slice + PG max_connections=40 & poolMax=24 dipertahankan tanpa kenaikan. Karena generator uji dan app worker berbagi slice runner pada eksekusi host terisolasi, konkurensi aktual (achievedPeakInFlightRequests) & kejenuhan event loop generator wajib diukur bertahap (Ramp100 -> Ramp1000).',
});

export const RC7_ADAPTIVE_STAGES = Object.freeze([
  { id: 'Ramp100', students: 96, teachers: 2, proctors: 1, admins: 1, totalUsers: 100, defaultSec: 180 },
  { id: 'Ramp250', students: 240, teachers: 5, proctors: 3, admins: 2, totalUsers: 250, defaultSec: 240 },
  { id: 'Ramp427', students: 410, teachers: 8, proctors: 6, admins: 3, totalUsers: 427, defaultSec: 300 },
  { id: 'Ramp500', students: 480, teachers: 10, proctors: 7, admins: 3, totalUsers: 500, defaultSec: 300 },
  { id: 'Ramp750', students: 720, teachers: 15, proctors: 11, admins: 4, totalUsers: 750, defaultSec: 360 },
  { id: 'Ramp850', students: 816, teachers: 17, proctors: 13, admins: 4, totalUsers: 850, defaultSec: 420 },
  { id: 'Ramp1000', students: 960, teachers: 20, proctors: 15, admins: 5, totalUsers: 1000, defaultSec: 600 },
]);

export const RC7_PROFILES = Object.freeze({
  Mixed1000: Object.freeze({ name: 'Mixed1000', students: 960, teachers: 20, proctors: 15, admins: 5, total: 1000 }),
  StudentOnly1000: Object.freeze({ name: 'StudentOnly1000', students: 1000, teachers: 0, proctors: 0, admins: 0, total: 1000 }),
  Endurance7200s: Object.freeze({ name: 'Endurance7200s', students: 960, teachers: 20, proctors: 15, admins: 5, total: 1000, requiredDurationSec: 7200 }),
});

export const RC7_SAFETY_THRESHOLDS = Object.freeze({
  maxUsersCeiling: 1000,
  requiredEnduranceDurationSec: 7200,
  maxUnexpected5xxPct: 0.1,
  maxTimeoutRatePct: 0.2,
  maxLostAnswers: 0,
  maxCrossUserExposure: 0,
  maxDuplicateAcceptedSubmissions: 0,
  maxFalseSavedOrSubmittedIndicators: 0,
  maxUnauthorizedOperations: 0,
  maxUnplannedRestartsInOrdinaryEndurance: 0,
  maxPoolWaitQueueRatio: 0.5,
  maxAutosaveP95Ms: 400,
  maxSubmitP95Ms: 800,
  maxSnapshotP95Ms: 120,
  maxMediaP95Ms: 800,
  maxMemoryGrowthPctDuringEndurance: 30,
  maxGeneratorEventLoopP99Ms: 150,
});

export const RC7_TWENTY_SCENARIOS = Object.freeze([
  { id: 'S01_SYNC_LOGIN_1000', order: 1, title: 'Login tersinkronisasi akun sintetis (SAS + tolak anonim 401)', roles: ['SISWA', 'GURU', 'PENGAWAS', 'ADMIN'], realEndpoints: ['POST /api/auth/login', 'POST /api/database/rpc/rpc_get_my_auth_context'], faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S02_SYNC_ADMISSION', order: 2, title: 'Admisi ujian resmi tersinkronisasi & tolak token salah', roles: ['SISWA'], realEndpoints: ['POST /api/database/rpc/rpc_start_official_exam'], faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S03_QUESTION_DELIVERY', order: 3, title: 'Pengiriman butir soal bersamaan (0 kebocoran kunci/pembahasan)', roles: ['SISWA'], realEndpoints: ['POST /api/database/rpc/rpc_get_attempt_questions'], faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S04_INTENSIVE_NAV', order: 4, title: 'Navigasi intensif bolak-balik & penanda ragu-ragu', roles: ['SISWA'], realEndpoints: ['POST /api/database/rpc/rpc_save_answer_batch'], faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S05_ANSWER_CHURN', order: 5, title: 'Mutasi jawaban berulang & penolakan replay revisi usang', roles: ['SISWA'], realEndpoints: ['POST /api/database/rpc/rpc_save_answer_batch'], faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S06_SYNC_AUTOSAVE', order: 6, title: 'Autosave delta tersinkronisasi + rekonsiliasi langsung DB PG16', roles: ['SISWA'], realEndpoints: ['POST /api/database/rpc/rpc_save_answer_batch'], faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S07_MEDIA_DELIVERY', order: 7, title: 'Pengiriman media privat terotorisasi (PNG valid, 0 false 403, tolak lintas paket 403)', roles: ['SISWA'], realEndpoints: ['GET /functions/exam-media-guard'], faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S08_PAGE_REFRESH', order: 8, title: 'Muat ulang halaman (F5) bersamaan & pemulihan status draf', roles: ['SISWA'], realEndpoints: ['POST /api/database/rpc/rpc_resume_official_exam', 'POST /api/database/rpc/rpc_get_attempt_questions'], faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S09_RECONNECT_SYNC', order: 9, title: 'Rekoneksi terkendali & pengurasan antrean draf luring ke DB', roles: ['SISWA'], realEndpoints: ['POST /api/database/rpc/rpc_resume_official_exam', 'POST /api/database/rpc/rpc_save_answer_batch'], faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S10_TOKEN_REFRESH', order: 10, title: 'Rotasi penyegaran token sah + tolak replay refresh token lama', roles: ['SISWA', 'GURU', 'PENGAWAS', 'ADMIN'], realEndpoints: ['POST /api/auth/refresh', 'GET /api/auth/me'], faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S11_SYNC_SUBMIT', order: 11, title: 'Pengumpulan bersamaan, tanda terima server, pasca-submit 403 & ALREADY_FINALIZED', roles: ['SISWA'], realEndpoints: ['POST /api/database/rpc/rpc_submit_exam_attempt', 'POST /api/database/rpc/rpc_get_attempt_questions'], faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S12_DUP_SUBMIT_IDEMPOTENCY', order: 12, title: 'Pengumpulan ganda terbatas (duplicate=true, 1 hasil/peserta di DB)', roles: ['SISWA'], realEndpoints: ['POST /api/database/rpc/rpc_submit_exam_attempt'], faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S13_MIXED_4_ROLES_960_20_15_5', order: 13, title: 'Beban campuran 4 peran, katalog paginasi server + RLS mapel guru, GET /api/exam/continuity/status langsung, & tolak pemeliharaan saat ACTIVE', roles: ['SISWA', 'GURU', 'PENGAWAS', 'ADMIN'], realEndpoints: ['GET /api/admin/catalog/packages', 'GET /api/admin/catalog/questions', 'POST /api/database/rpc/rpc_get_proctor_room_snapshot', 'GET /api/media/status', 'GET /api/realtime/status', 'GET /api/admin/observability', 'GET /api/exam/continuity/status', 'POST /api/database/rpc/rpc_get_exam_continuity_status', 'POST /api/media/reconcile'], faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S14_LIVE_CORRECTIONS', order: 14, title: 'Koreksi soal live terotorisasi (ACX + hash) & penolakan siswa 403', roles: ['GURU', 'ADMIN'], realEndpoints: ['GET /api/lcr/questions/state', 'POST /api/lcr/questions/revise'], faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S15_TARGETED_NOTICES', order: 15, title: 'Notifikasi revisi terarah (SSE /api/realtime/stream, notices, resolve, announcements)', roles: ['SISWA', 'PENGAWAS'], realEndpoints: ['GET /api/realtime/stream', 'GET /api/lcr/attempts/:attemptId/notices', 'POST /api/lcr/attempts/:attemptId/notices/resolve', 'GET /api/announcements/active'], faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S16_PG_TX_PRESSURE', order: 16, title: 'Tekanan transaksi PG16 & inspeksi pg_stat_activity / locks / deadlocks / max_connections', roles: ['SISWA', 'GURU', 'PENGAWAS', 'ADMIN'], realEndpoints: ['POST /api/database/rpc/rpc_save_answer_batch', 'POST /api/database/rpc/rpc_get_proctor_room_snapshot'], faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S17_CONTROLLED_NET_FAULT', order: 17, title: 'Injeksi latensi & pemutusan TCP terkendali + retry tanpa kehilangan jawaban (bukti terpisah)', roles: ['SISWA'], realEndpoints: ['TCP fault proxy -> POST /api/database/rpc/rpc_save_answer_batch'], faultInjection: true, separateFaultEvidenceRequired: true },
  { id: 'S18_CONTROLLED_WORKER_FAULT', order: 18, title: 'Kegagalan terkendali pekerja backend (SIGKILL + /readyz gagal -> hidup ulang -> /readyz 200, bukti terpisah)', roles: ['SISWA', 'ADMIN'], realEndpoints: ['GET /readyz'], faultInjection: true, separateFaultEvidenceRequired: true },
  { id: 'S19_INTERRUPTION_RECOVERY', order: 19, title: 'Pemulihan sesi & sinkronisasi penuh ke DB setelah worker pulih', roles: ['SISWA', 'PENGAWAS'], realEndpoints: ['POST /api/database/rpc/rpc_resume_official_exam', 'POST /api/database/rpc/rpc_save_answer_batch'], faultInjection: false, separateFaultEvidenceRequired: false },
  { id: 'S20_ENDURANCE_7200S', order: 20, title: 'Endurance berkelanjutan 7.200 detik + konsistensi GET /api/exam/continuity/status & RPC (di CI hanya smoke terbatas 5 dtk; klaim lulus tetap false)', roles: ['SISWA', 'GURU', 'PENGAWAS', 'ADMIN'], realEndpoints: ['GET /api/exam/continuity/status', 'POST /api/database/rpc/rpc_get_exam_continuity_status', 'POST /api/database/rpc/rpc_save_answer_batch', 'POST /api/database/rpc/rpc_get_proctor_room_snapshot', 'GET /api/admin/catalog/packages'], faultInjection: false, separateFaultEvidenceRequired: false },
]);

export function summarizeLatenciesMs(samples) {
  const arr = (samples || []).filter((n) => typeof n === 'number' && Number.isFinite(n)).sort((a, b) => a - b);
  if (arr.length === 0) return { p50: 0, p95: 0, p99: 0, count: 0 };
  const pct = (p) => arr[Math.min(arr.length - 1, Math.max(0, Math.ceil((p / 100) * arr.length) - 1))];
  return { p50: Number(pct(50).toFixed(2)), p95: Number(pct(95).toFixed(2)), p99: Number(pct(99).toFixed(2)), count: arr.length };
}

export function evaluateStopConditions(ctx) {
  const reasons = [];
  if (Number(ctx.targetUsers ?? 0) > RC7_SAFETY_THRESHOLDS.maxUsersCeiling) {
    reasons.push(`STOP_OVER_CEILING:${ctx.targetUsers}>${RC7_SAFETY_THRESHOLDS.maxUsersCeiling}`);
  }
  if (ctx.profile === 'Sustained500_90m') {
    reasons.push('STOP_SUSTAINED500_90M_WAIVED_NOT_TESTED');
  }
  if (ctx.priorStagePassed === false) reasons.push('STOP_PRIOR_STAGE_FAILED');
  if (ctx.isEnduranceClaim && Number(ctx.elapsedSec ?? 0) < RC7_SAFETY_THRESHOLDS.requiredEnduranceDurationSec) {
    reasons.push(`STOP_SHORT_ENDURANCE:${ctx.elapsedSec}<${RC7_SAFETY_THRESHOLDS.requiredEnduranceDurationSec}`);
  }
  if (ctx.prodContinuityState !== undefined && ctx.prodContinuityState !== 'INACTIVE') {
    reasons.push(`STOP_PROD_CONTINUITY_${String(ctx.prodContinuityState).toUpperCase()}`);
  }
  if ((ctx.lostAnswers ?? 0) > 0) reasons.push(`STOP_LOST_ANSWERS:${ctx.lostAnswers}`);
  if ((ctx.crossUserExposure ?? 0) > 0) reasons.push(`STOP_CROSS_USER_EXPOSURE:${ctx.crossUserExposure}`);
  if ((ctx.duplicateAcceptedSubmissions ?? 0) > 0) reasons.push(`STOP_DUPLICATE_SUBMISSION:${ctx.duplicateAcceptedSubmissions}`);
  if ((ctx.falseIndicators ?? 0) > 0) reasons.push(`STOP_FALSE_INDICATORS:${ctx.falseIndicators}`);
  if ((ctx.unauthorizedOps ?? 0) > 0) reasons.push(`STOP_UNAUTHORIZED_OPS:${ctx.unauthorizedOps}`);
  if (!ctx.faultScenario && (ctx.unplannedRestarts ?? 0) > 0) reasons.push(`STOP_UNPLANNED_RESTART:${ctx.unplannedRestarts}`);
  if ((ctx.unexpected5xxPct ?? 0) > RC7_SAFETY_THRESHOLDS.maxUnexpected5xxPct) reasons.push(`STOP_5XX_PCT:${ctx.unexpected5xxPct}`);
  if ((ctx.timeoutRatePct ?? 0) > RC7_SAFETY_THRESHOLDS.maxTimeoutRatePct) reasons.push(`STOP_TIMEOUT_PCT:${ctx.timeoutRatePct}`);
  if (ctx.generatorSaturated === true) reasons.push('STOP_GENERATOR_SATURATED');
  if (ctx.cleanupOk === false) reasons.push('STOP_CLEANUP_FAILED');
  return { shouldStop: reasons.length > 0, reasons };
}

export function assertFailClosedTargetIsolation(cfg) {
  if (!cfg || typeof cfg !== 'object') throw new Error('ISOLATION_GUARD: konfigurasi wajib objek');
  const violations = [];
  const forbiddenOrigins = (cfg.forbiddenOrigins ?? ['assessment.example.invalid']).map((s) => String(s).toLowerCase());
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
  for (const bg of cfg.backgroundAllowlistOrigins ?? [cfg.apiOrigin]) {
    checkLoopbackUrl('backgroundAllowlist', bg);
  }

  const dbPort = Number(cfg.dbPort);
  if (!Number.isInteger(dbPort) || dbPort !== 55432) {
    violations.push(`dbPort: wajib klaster terisolasi 55432 (aktual=${cfg.dbPort})`);
  }
  const dbName = String(cfg.dbName ?? '');
  const forbiddenDbs = new Set(['postgres', 'mas_v4_prod', 'mas_v4_sl2_dev', 'mas_v4_sl2_test', 'template0', 'template1']);
  if (forbiddenDbs.has(dbName.toLowerCase()) || !/^mas_v4_sl2_test_run_[0-9a-f]{8,16}$/.test(dbName)) {
    violations.push(`dbName: wajib database uji sekali pakai mas_v4_sl2_test_run_<8..16hex> (aktual=${dbName})`);
  }

  const mediaRoot = String(cfg.mediaRoot ?? '');
  if (!mediaRoot || mediaRoot.includes('/var/lib/mas-v4/media')) {
    violations.push(`mediaRoot: jalur media tidak terisolasi (${mediaRoot})`);
  }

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
  return {
    isolated: true,
    checkedSurfaceCount: 8,
    surfaces: [
      'httpApiTraffic',
      'authentication',
      'mediaDelivery',
      'realtimeSse',
      'serviceWorkerScope',
      'postgresqlPortAndDb',
      'backgroundRequestsAllowlist',
      'syntheticIdentityAndMediaRoot',
    ],
  };
}

export async function queryAuthoritativeExamContinuity(pgClient, opts = {}) {
  return evaluateDualLedgerContinuityContract(pgClient, opts);
}

export function syntheticPngBytes(tag = 'SL10RC7R2') {
  const w = 128;
  const h = 64;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  let seed = crypto.createHash('sha256').update(`SL10-RC7-R2-PNG-${tag}`).digest();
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

function ipForActor(idx) {
  const n = (idx % 60000) + 1;
  return `10.2.${Math.floor(n / 250) + 1}.${(n % 250) + 1}`;
}

async function runPooled(items, concurrency, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const n = Math.max(1, Math.min(concurrency, Math.max(1, items.length)));
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= items.length) break;
        out[idx] = await fn(items[idx], idx);
      }
    })
  );
  return out;
}

async function readSseReady(origin, token, channel, timeoutMs = 4000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let status = 0;
  const events = [];
  try {
    const res = await fetch(`${origin}/api/realtime/stream?channel=${encodeURIComponent(channel)}&cursor=HEAD`, {
      headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
      signal: ctrl.signal,
    });
    status = res.status;
    if (!res.ok || !res.body) return { status, ok: false, events };
    const reader = res.body.getReader();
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
    if (err?.name !== 'AbortError') return { status, ok: false, events, error: String(err?.message ?? err) };
  } finally {
    clearTimeout(timer);
  }
  return { status, ok: status === 200 && events.some((e) => e.event === 'ready'), events };
}

export async function runRealAppScenarioSuite(cfg) {
  const smokeOnly = cfg.smokeOnly !== false;
  const scenariosSubset = Array.isArray(cfg.scenariosSubset) ? new Set(cfg.scenariosSubset) : null;
  const hasSc = (id) => !scenariosSubset || scenariosSubset.has(id);
  const scenarioMeta = new Map(RC7_TWENTY_SCENARIOS.map((s) => [s.id, s]));
  const elMon = monitorEventLoopDelay({ resolution: 20 });
  elMon.enable();

  const recorded = [];
  const faultEvidence = {};
  const integrity = {
    lostAnswers: 0,
    crossUserExposure: 0,
    duplicateAcceptedSubmissions: 0,
    falseSavedOrSubmittedIndicators: 0,
    unauthorizedOperations: 0,
    unplannedRestarts: 0,
  };
  let abortedReason = null;
  let globalInFlight = 0;
  let globalPeakInFlight = 0;
  let maxElP99Ms = 0;
  const suiteRssStart = process.memoryUsage().rss;
  let suiteRssPeak = suiteRssStart;
  let s16PgMetrics = null;

  const execScenario = async (id, offeredConcurrency, runner) => {
    if (!hasSc(id)) return null;
    const meta = scenarioMeta.get(id);
    const t0 = performance.now();
    const memBefore = process.memoryUsage().rss;
    const lats = [];
    let inFlight = 0;
    let peakConcurrency = 0;
    let totalOperations = 0;
    let successfulOperations = 0;
    let expectedRejections = 0;
    let rateLimit429 = 0;
    let unexpected4xx = 0;
    let unexpected5xx = 0;
    let timeouts = 0;
    let retries = 0;
    const badRequests = [];

    const http = async (method, urlPath, { baseOrigin = cfg.origin, token, body, headers = {}, timeoutMs = 15000, expectStatus = null, rawBytes = false } = {}) => {
      inFlight += 1;
      globalInFlight += 1;
      if (inFlight > peakConcurrency) peakConcurrency = inFlight;
      if (globalInFlight > globalPeakInFlight) globalPeakInFlight = globalInFlight;
      totalOperations += 1;
      const opT0 = performance.now();
      const payload = body !== undefined ? JSON.stringify(body) : undefined;
      try {
        const res = await fetch(`${baseOrigin}${urlPath}`, {
          method,
          headers: {
            ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...headers,
          },
          body: payload,
          signal: AbortSignal.timeout(timeoutMs),
        });
        const buf = Buffer.from(await res.arrayBuffer());
        lats.push(performance.now() - opT0);
        let json = null;
        if (!rawBytes && buf.length > 0) {
          try {
            json = JSON.parse(buf.toString('utf8'));
          } catch {
            json = null;
          }
        }
        const okExpected = Array.isArray(expectStatus)
          ? expectStatus.includes(res.status)
          : expectStatus !== null
            ? res.status === expectStatus
            : res.status >= 200 && res.status < 300;
        if (okExpected) {
          if (res.status >= 400 && res.status < 500) expectedRejections += 1;
          else successfulOperations += 1;
        } else if (res.status === 429) {
          rateLimit429 += 1;
        } else if (res.status >= 500) {
          unexpected5xx += 1;
          if (badRequests.length < 5) badRequests.push({ m: method, p: urlPath.split('?')[0], st: res.status, code: json?.code ?? json?.error ?? null });
        } else if (res.status >= 400) {
          unexpected4xx += 1;
          if (badRequests.length < 5) badRequests.push({ m: method, p: urlPath.split('?')[0], st: res.status, code: json?.code ?? json?.error ?? null });
        }
        return { status: res.status, ok: okExpected, json, bytes: buf, headers: res.headers };
      } catch (err) {
        lats.push(performance.now() - opT0);
        if (meta.faultInjection) retries += 1;
        else {
          timeouts += 1;
          if (badRequests.length < 5) badRequests.push({ m: method, p: urlPath.split('?')[0], st: 0, code: String(err?.message ?? err).slice(0, 80) });
        }
        return { status: 0, ok: false, json: null, bytes: Buffer.alloc(0), error: String(err?.message ?? err) };
      } finally {
        inFlight -= 1;
        globalInFlight -= 1;
      }
    };

    const details = {};
    let passed = true;
    try {
      await runner({ http, details, markFail: () => { passed = false; }, bumpRetry: () => { retries += 1; } });
    } catch (err) {
      passed = false;
      details.error = String(err?.message ?? err).slice(0, 260);
    }
    if (badRequests.length > 0) details.badRequests = badRequests;

    const durationMs = Number(Math.max(1, performance.now() - t0).toFixed(2));
    const elP99Ms = Number((elMon.percentile(99) / 1e6).toFixed(2));
    if (elP99Ms > maxElP99Ms) maxElP99Ms = elP99Ms;
    const rssNow = process.memoryUsage().rss;
    if (rssNow > suiteRssPeak) suiteRssPeak = rssNow;
    const generatorSaturated = elP99Ms > RC7_SAFETY_THRESHOLDS.maxGeneratorEventLoopP99Ms;
    const entry = {
      id: meta.id,
      order: meta.order,
      title: meta.title,
      roles: meta.roles,
      realEndpoints: meta.realEndpoints,
      faultInjection: meta.faultInjection,
      separateFaultEvidenceRequired: meta.separateFaultEvidenceRequired,
      status: !passed || unexpected5xx > 0 || unexpected4xx > 0 ? 'FAIL' : smokeOnly ? 'PASS_CI_SMOKE' : 'PASS',
      offeredConcurrency,
      achievedConcurrency: peakConcurrency,
      totalOperations,
      successfulOperations,
      expectedRejections,
      rateLimit429,
      unexpected4xx,
      unexpected5xx,
      timeouts,
      retries,
      durationMs,
      throughputRps: Number(((totalOperations * 1000) / durationMs).toFixed(2)),
      latencyMs: summarizeLatenciesMs(lats),
      generatorEventLoopP99Ms: elP99Ms,
      generatorSaturated,
      memoryGrowthBytes: Math.max(0, rssNow - memBefore),
      details,
    };
    if (meta.separateFaultEvidenceRequired) {
      faultEvidence[meta.id] = entry;
    } else {
      recorded.push(entry);
    }
    return entry;
  };

  const stuList = (cfg.students || []).map((s, idx) => ({
    ...s,
    idx,
    ipHdr: { 'x-forwarded-for': ipForActor(idx + 10) },
    deviceId: `sl10rc7r2-dev-${s.id}`,
    token: null,
    refreshToken: null,
    attemptId: null,
    continuityNonce: null,
    revision: 0,
    expectedAnswers: {},
  }));
  const teacherTokens = [];
  const proctorTokens = [];
  const adminTokens = [];
  const configuredAccounts = stuList.length + (cfg.teachers?.length ?? 0) + (cfg.proctors?.length ?? 0) + (cfg.admins?.length ?? 0);
  const conc = Math.min(Number(cfg.concurrency ?? 12), Math.max(1, stuList.length));

  // S01: Authenticated real login + negative anon 401 + duplicate SAS rejection
  await execScenario('S01_SYNC_LOGIN_1000', Math.max(1, configuredAccounts), async ({ http, details, markFail }) => {
    const anon = await http('POST', '/api/database/rpc/rpc_get_my_auth_context', { body: {}, expectStatus: 401 });
    if (anon.status !== 401) { integrity.unauthorizedOperations += 1; markFail(); }

    for (const [role, arr, out] of [
      ['ADMIN', cfg.admins || [], adminTokens],
      ['GURU', cfg.teachers || [], teacherTokens],
      ['PENGAWAS', cfg.proctors || [], proctorTokens],
    ]) {
      await runPooled(arr, Math.min(8, Math.max(1, arr.length)), async (acc, i) => {
        const r = await http('POST', '/api/auth/login', {
          headers: { 'x-forwarded-for': ipForActor(50000 + out.length + i) },
          body: { identifier: acc.id, password: acc.password, role_hint: role, client_type: 'WEB_BROWSER', device_id: `sl10rc7r2-staff-${acc.id}` },
          expectStatus: 200,
        });
        if (!r.ok || !r.json?.accessToken) markFail();
        else out.push({ ...acc, token: r.json.accessToken, refreshToken: r.json.refreshToken || null });
      });
    }

    await runPooled(stuList, conc, async (st) => {
      const r = await http('POST', '/api/auth/login', {
        headers: st.ipHdr,
        body: { identifier: st.id, password: st.password, role_hint: 'SISWA', client_type: 'WEB_BROWSER', device_id: st.deviceId },
        expectStatus: 200,
      });
      if (!r.ok || !r.json?.accessToken) markFail();
      else {
        st.token = r.json.accessToken;
        st.refreshToken = r.json.refreshToken || null;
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
    details.loggedIn = { students: stuList.filter((s) => s.token).length, teachers: teacherTokens.length, proctors: proctorTokens.length, admins: adminTokens.length };
  });

  // S02: Official exam admission + invalid token negative check
  await execScenario('S02_SYNC_ADMISSION', Math.max(1, stuList.length), async ({ http, details, markFail }) => {
    if (stuList[0]?.token) {
      const badTok = await http('POST', '/api/database/rpc/rpc_start_official_exam', {
        token: stuList[0].token,
        headers: stuList[0].ipHdr,
        body: { p_sesi_id: cfg.sesiId, p_paket_id: cfg.paketId, p_session_token: 'WRONG_TOK', p_continuity_nonce: 'bad-nonce' },
        expectStatus: [400, 403],
      });
      details.badTokenStatus = badTok.status;
      if (!badTok.ok) { integrity.unauthorizedOperations += 1; markFail(); }
    }
    await runPooled(stuList, conc, async (st) => {
      st.continuityNonce = `nonce-${st.id}-${crypto.randomBytes(8).toString('hex')}`;
      const r = await http('POST', '/api/database/rpc/rpc_start_official_exam', {
        token: st.token,
        headers: st.ipHdr,
        body: { p_sesi_id: cfg.sesiId, p_paket_id: cfg.paketId, p_session_token: cfg.sessionToken, p_continuity_nonce: st.continuityNonce },
        expectStatus: 200,
      });
      const aid = String(r.json?.attempt?.id ?? r.json?.attempt_id ?? '');
      if (!r.ok || !aid) markFail();
      else st.attemptId = aid;
    });
    const dbCheck = await cfg.pgClient.query("SELECT count(*)::int AS cnt FROM public.exam_attempts WHERE id = ANY($1::uuid[]) AND status = 'IN_PROGRESS';", [stuList.map((s) => s.attemptId).filter(Boolean)]);
    details.admittedDbRows = dbCheck.rows[0].cnt;
    if (dbCheck.rows[0].cnt !== stuList.length) markFail();
  });

  // S03: Concurrent question delivery without answer-key leakage
  await execScenario('S03_QUESTION_DELIVERY', Math.max(1, stuList.length), async ({ http, details, markFail }) => {
    await runPooled(stuList, conc, async (st) => {
      const r = await http('POST', '/api/database/rpc/rpc_get_attempt_questions', {
        token: st.token,
        headers: st.ipHdr,
        body: { p_attempt_id: st.attemptId },
        expectStatus: 200,
      });
      const txt = JSON.stringify(r.json || {});
      if (!r.ok || !Array.isArray(r.json?.questions) || r.json.questions.length < 3 || /kunci_jawaban|answer_key|pembahasan/i.test(txt)) {
        if (/kunci_jawaban|answer_key/i.test(txt)) integrity.crossUserExposure += 1;
        markFail();
      }
    });
    details.questionLeakFree = integrity.crossUserExposure === 0;
  });

  // S04: Intensive navigation & ragu-ragu toggle
  await execScenario('S04_INTENSIVE_NAV', Math.max(1, stuList.length), async ({ http, details, markFail }) => {
    await runPooled(stuList, conc, async (st) => {
      for (const isDoubt of [true, false]) {
        st.revision += 1;
        const r = await http('POST', '/api/database/rpc/rpc_save_answer_batch', {
          token: st.token,
          headers: st.ipHdr,
          body: {
            p_attempt_id: st.attemptId,
            p_answers: [
              { id_soal: 'Q1', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', is_doubt: isDoubt, revision: st.revision, source: 'CLIENT_AUTOSAVE' },
              { id_soal: 'Q2', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: isDoubt, revision: st.revision, source: 'CLIENT_AUTOSAVE' },
            ],
            p_heartbeat: true,
          },
          expectStatus: 200,
        });
        if (!r.ok || r.json?.saved !== true) { integrity.falseSavedOrSubmittedIndicators += 1; markFail(); }
      }
    });
    details.navDoubtToggled = true;
  });

  // S05: Answer churn & stale revision guard
  await execScenario('S05_ANSWER_CHURN', Math.max(1, stuList.length), async ({ http, details, markFail }) => {
    await runPooled(stuList, conc, async (st) => {
      for (const val of ['C', 'B']) {
        st.revision += 1;
        st.expectedAnswers.Q1 = val;
        const r = await http('POST', '/api/database/rpc/rpc_save_answer_batch', {
          token: st.token,
          headers: st.ipHdr,
          body: {
            p_attempt_id: st.attemptId,
            p_answers: [{ id_soal: 'Q1', answer_json: { type: 'PG', value: val }, legacy_answer: val, is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' }],
          },
          expectStatus: 200,
        });
        if (!r.ok || r.json?.saved !== true) markFail();
      }
      const stale = await http('POST', '/api/database/rpc/rpc_save_answer_batch', {
        token: st.token,
        headers: st.ipHdr,
        body: {
          p_attempt_id: st.attemptId,
          p_answers: [{ id_soal: 'Q1', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', is_doubt: false, revision: Math.max(1, st.revision - 1), source: 'CLIENT_AUTOSAVE' }],
        },
        expectStatus: 200,
      });
      if (!stale.ok) markFail();
    });
    const dbQ1 = await cfg.pgClient.query("SELECT count(*)::int AS matching FROM public.exam_answers WHERE attempt_id = ANY($1::uuid[]) AND id_soal = 'Q1' AND legacy_answer = 'B';", [stuList.map((s) => s.attemptId).filter(Boolean)]);
    details.stalePreservedBCount = dbQ1.rows[0].matching;
    if (dbQ1.rows[0].matching !== stuList.length) { integrity.lostAnswers += stuList.length - dbQ1.rows[0].matching; markFail(); }
  });

  // S06: Synchronized autosave & full DB reconciliation
  await execScenario('S06_SYNC_AUTOSAVE', Math.max(1, stuList.length), async ({ http, details, markFail }) => {
    await runPooled(stuList, conc, async (st) => {
      st.revision += 1;
      st.expectedAnswers = { Q1: 'B', Q2: 'C', Q3: 'D' };
      const r = await http('POST', '/api/database/rpc/rpc_save_answer_batch', {
        token: st.token,
        headers: st.ipHdr,
        body: {
          p_attempt_id: st.attemptId,
          p_answers: [
            { id_soal: 'Q1', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' },
            { id_soal: 'Q2', answer_json: { type: 'PG', value: 'C' }, legacy_answer: 'C', is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' },
            { id_soal: 'Q3', answer_json: { type: 'PG', value: 'D' }, legacy_answer: 'D', is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' },
          ],
          p_heartbeat: true,
        },
        expectStatus: 200,
      });
      if (!r.ok || r.json?.saved !== true) { integrity.falseSavedOrSubmittedIndicators += 1; markFail(); }
    });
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
  });

  // S07: Private exam media delivery + cross-package 403
  await execScenario('S07_MEDIA_DELIVERY', Math.max(1, stuList.length), async ({ http, details, markFail }) => {
    if (!cfg.mediaKey) { details.skipped = 'NO_MEDIA_KEY'; return; }
    let false403 = 0;
    await runPooled(stuList, Math.min(conc, 16), async (st) => {
      const m = await http('GET', `/functions/exam-media-guard?key=${encodeURIComponent(cfg.mediaKey)}`, {
        token: st.token,
        headers: st.ipHdr,
        rawBytes: true,
        expectStatus: 200,
      });
      if (m.status === 403) false403 += 1;
      if (!m.ok || m.bytes.subarray(0, 4).toString('hex') !== '89504e47') markFail();
    });
    if (stuList[0]?.token) {
      const forged = await http('GET', `/functions/exam-media-guard?key=${encodeURIComponent('packages/OTHER-FORBID/Q1/00000000-0000-4000-8000-000000000000-x.png')}`, {
        token: stuList[0].token,
        expectStatus: 403,
      });
      details.forgedMediaStatus = forged.status;
      if (!forged.ok) { integrity.unauthorizedOperations += 1; markFail(); }
    }
    details.false403 = false403;
    if (false403 > 0) markFail();
  });

  // S08: Concurrent F5 refresh & resume
  await execScenario('S08_PAGE_REFRESH', Math.max(1, stuList.length), async ({ http, details, markFail }) => {
    await runPooled(stuList, conc, async (st) => {
      const res = await http('POST', '/api/database/rpc/rpc_resume_official_exam', {
        token: st.token,
        headers: st.ipHdr,
        body: { p_sesi_id: cfg.sesiId, p_paket_id: cfg.paketId, p_continuity_nonce: st.continuityNonce },
        expectStatus: 200,
      });
      const aid = String(res.json?.attempt?.id ?? res.json?.attempt_id ?? '');
      const q = await http('POST', '/api/database/rpc/rpc_get_attempt_questions', {
        token: st.token,
        headers: st.ipHdr,
        body: { p_attempt_id: st.attemptId },
        expectStatus: 200,
      });
      if (!res.ok || aid !== st.attemptId || !q.ok || !Array.isArray(q.json?.saved_answers)) markFail();
    });
    details.resumedMatch = true;
  });

  // S09: Controlled offline reconnect + queue flush
  await execScenario('S09_RECONNECT_SYNC', Math.max(1, stuList.length), async ({ http, details, markFail }) => {
    await runPooled(stuList, conc, async (st) => {
      const res = await http('POST', '/api/database/rpc/rpc_resume_official_exam', {
        token: st.token,
        headers: st.ipHdr,
        body: { p_sesi_id: cfg.sesiId, p_paket_id: cfg.paketId, p_continuity_nonce: st.continuityNonce },
        expectStatus: 200,
      });
      st.revision += 1;
      const fl = await http('POST', '/api/database/rpc/rpc_save_answer_batch', {
        token: st.token,
        headers: st.ipHdr,
        body: {
          p_attempt_id: st.attemptId,
          p_answers: [{ id_soal: 'Q2', answer_json: { type: 'PG', value: 'C' }, legacy_answer: 'C', is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' }],
          p_heartbeat: true,
        },
        expectStatus: 200,
      });
      if (!res.ok || !fl.ok || fl.json?.saved !== true) markFail();
    });
    details.reconnectedAndFlushed = stuList.length;
  });

  // S10: Concurrent token refresh rotation & old token replay rejection
  await execScenario('S10_TOKEN_REFRESH', Math.max(1, stuList.length), async ({ http, details, markFail }) => {
    await runPooled(stuList, conc, async (st) => {
      if (!st.refreshToken) { markFail(); return; }
      const oldRt = st.refreshToken;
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
      const me = await http('GET', '/api/auth/me', { token: st.token, headers: st.ipHdr, expectStatus: 200 });
      if (!me.ok) markFail();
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
            if (!reLogin.ok || !reLogin.json?.accessToken) markFail();
            else {
              st.token = reLogin.json.accessToken;
              st.refreshToken = reLogin.json.refreshToken || null;
              details.postReplayReLoginStatus = reLogin.status;
            }
          }
        }
      }
    });
  });

  // S13: Mixed 4 roles + server-side catalog pagination + teacher RLS + DIRECT GET /api/exam/continuity/status + active maintenance block
  await execScenario('S13_MIXED_4_ROLES_960_20_15_5', Math.max(1, configuredAccounts), async ({ http, details, markFail }) => {
    const stuTask = runPooled(stuList, conc, async (st) => {
      st.revision += 1;
      const r = await http('POST', '/api/database/rpc/rpc_save_answer_batch', {
        token: st.token,
        headers: st.ipHdr,
        body: { p_attempt_id: st.attemptId, p_answers: [{ id_soal: 'Q3', answer_json: { type: 'PG', value: 'D' }, legacy_answer: 'D', is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' }] },
        expectStatus: 200,
      });
      if (!r.ok || r.json?.saved !== true) markFail();
    });
    const guruTask = (async () => {
      const t0 = teacherTokens[0];
      if (!t0) { markFail(); return; }
      const pRes = await http('GET', '/api/admin/catalog/packages?page=1&pageSize=25&periodScope=ACTIVE_ONLY', { token: t0.token, expectStatus: 200 });
      const qRes = await http('GET', `/api/admin/catalog/questions?paketId=${encodeURIComponent(cfg.paketId)}&page=1&pageSize=25`, { token: t0.token, expectStatus: 200 });
      const tCont = await http('GET', '/api/exam/continuity/status', { token: t0.token, expectStatus: 200 });
      details.teacherContinuityStatus = tCont.status;
      if (!pRes.ok || !qRes.ok || !tCont.ok || tCont.json?.continuityState !== 'ACTIVE' || tCont.json?.disruptiveOpsBlocked !== true) markFail();
      if (cfg.forbiddenPaketId) {
        if (JSON.stringify(pRes.json?.rows || []).includes(cfg.forbiddenPaketId)) {
          integrity.crossUserExposure += 1;
          markFail();
        }
        const fRes = await http('GET', `/api/admin/catalog/questions?paketId=${encodeURIComponent(cfg.forbiddenPaketId)}&page=1&pageSize=25`, { token: t0.token, expectStatus: 403 });
        details.teacherCrossPackageStatus = fRes.status;
        if (!fRes.ok) { integrity.unauthorizedOperations += 1; markFail(); }
      }
      if (stuList[0]?.token) {
        const sCat = await http('GET', '/api/admin/catalog/packages?page=1&pageSize=25', { token: stuList[0].token, expectStatus: 403 });
        const sCont = await http('GET', '/api/exam/continuity/status', { token: stuList[0].token, expectStatus: 403 });
        details.studentContinuityDeniedStatus = sCont.status;
        if (!sCat.ok || !sCont.ok) { integrity.unauthorizedOperations += 1; markFail(); }
      }
      const aCont = await http('GET', '/api/exam/continuity/status', { expectStatus: 401 });
      details.anonContinuityDeniedStatus = aCont.status;
      if (!aCont.ok) { integrity.unauthorizedOperations += 1; markFail(); }
    })();
    const procTask = (async () => {
      for (const pr of proctorTokens) {
        const snap = await http('POST', '/api/database/rpc/rpc_get_proctor_room_snapshot', { token: pr.token, body: { p_sesi_id: cfg.sesiId, p_ruang_id: pr.ruangId }, expectStatus: 200 });
        if (!snap.ok) markFail();
      }
      if (proctorTokens[0]?.token) {
        const pCont = await http('GET', '/api/exam/continuity/status', { token: proctorTokens[0].token, expectStatus: 200 });
        details.proctorContinuityStatus = pCont.status;
        if (!pCont.ok || pCont.json?.continuityState !== 'ACTIVE' || pCont.json?.disruptiveOpsBlocked !== true) markFail();
      }
      if (stuList[0]?.token) {
        const sProc = await http('POST', '/api/database/rpc/rpc_get_proctor_room_snapshot', { token: stuList[0].token, body: { p_sesi_id: cfg.sesiId, p_ruang_id: stuList[0].ruangId }, expectStatus: 403 });
        if (!sProc.ok) { integrity.unauthorizedOperations += 1; markFail(); }
      }
    })();
    const admTask = (async () => {
      const ad = adminTokens[0];
      if (!ad) { markFail(); return; }
      const ms = await http('GET', '/api/media/status', { token: ad.token, expectStatus: 200 });
      const rs = await http('GET', '/api/realtime/status', { token: ad.token, expectStatus: 200 });
      const obs = await http('GET', '/api/admin/observability', { token: ad.token, expectStatus: 200 });
      const routeCont = await http('GET', '/api/exam/continuity/status', { token: ad.token, expectStatus: 200 });
      const rpcCont = await http('POST', '/api/database/rpc/rpc_get_exam_continuity_status', { token: ad.token, body: {}, expectStatus: 200 });
      const maint = await http('POST', '/api/media/reconcile', {
        token: ad.token,
        headers: { 'x-action-confirmed': 'true', 'idempotency-key': `sl10rc7r2-maint-${crypto.randomBytes(6).toString('hex')}`, 'x-reauth-password': ad.password },
        body: {},
        expectStatus: [409, 423, 503],
      });
      details.directRouteContinuityHttp = routeCont.status;
      details.directRouteContinuityState = routeCont.json?.continuityState ?? null;
      details.directRouteDisruptiveBlocked = routeCont.json?.disruptiveOpsBlocked ?? null;
      details.continuityRpcState = rpcCont.json?.continuity_state ?? null;
      details.disruptiveMaintDuringActiveStatus = maint.status;
      if (
        !ms.ok ||
        !rs.ok ||
        !obs.ok ||
        !routeCont.ok ||
        !rpcCont.ok ||
        routeCont.json?.continuityState !== 'ACTIVE' ||
        routeCont.json?.disruptiveOpsBlocked !== true ||
        rpcCont.json?.continuity_state !== 'ACTIVE' ||
        routeCont.json?.continuityState !== rpcCont.json?.continuity_state ||
        !maint.ok
      ) {
        markFail();
      }
    })();
    await Promise.all([stuTask, guruTask, procTask, admTask]);
  });

  // S14: Authorized live question revision & student 403 denial
  await execScenario('S14_LIVE_CORRECTIONS', 2, async ({ http, details, markFail }) => {
    const t0 = teacherTokens[0];
    if (!t0) { markFail(); return; }
    if (stuList[0]?.token) {
      const stuState = await http('GET', `/api/lcr/questions/state?paket_id=${encodeURIComponent(cfg.paketId)}&id_soal=Q1`, { token: stuList[0].token, expectStatus: 403 });
      if (!stuState.ok) { integrity.unauthorizedOperations += 1; markFail(); }
    }
    const stRes = await http('GET', `/api/lcr/questions/state?paket_id=${encodeURIComponent(cfg.paketId)}&id_soal=Q1`, { token: t0.token, expectStatus: 200 });
    const shaBefore = stRes.json?.content_sha256;
    if (!stRes.ok || !shaBefore) { markFail(); return; }
    const revRes = await http('POST', '/api/lcr/questions/revise', {
      token: t0.token,
      headers: { 'x-action-confirmed': 'true', 'idempotency-key': `sl10rc7r2-lcr-${crypto.randomBytes(6).toString('hex')}`, 'x-reauth-password': t0.password },
      body: { paket_id: cfg.paketId, id_soal: 'Q1', expected_content_sha256: shaBefore, changes: { pertanyaan_html: '<p>2 + 2 = ? (revisi resmi terotorisasi SL10-RC7-R2)</p>' }, reason: 'Uji revisi live SL10-RC7-R2' },
      expectStatus: 200,
    });
    details.lcrRevisedOk = revRes.ok;
    details.newRevisionNo = revRes.json?.revision_no ?? null;
    if (!revRes.ok) markFail();
  });

  // S15: Targeted revision notices + real SSE stream + announcements
  await execScenario('S15_TARGETED_NOTICES', Math.min(8, stuList.length), async ({ http, details, markFail }) => {
    const sample = stuList.slice(0, Math.min(6, stuList.length));
    let sseReadyCount = 0;
    let noticesResolvedCount = 0;
    await runPooled(sample, 4, async (st) => {
      const sse = await readSseReady(cfg.origin, st.token, `attempt_control:${st.attemptId}`, 3500);
      if (sse.ok) sseReadyCount += 1;
      const nt = await http('GET', `/api/lcr/attempts/${st.attemptId}/notices`, { token: st.token, headers: st.ipHdr, expectStatus: 200 });
      const ann = await http('GET', '/api/announcements/active', { token: st.token, headers: st.ipHdr, expectStatus: 200 });
      if (!nt.ok || !ann.ok) markFail();
      const items = Array.isArray(nt.json?.notices) ? nt.json.notices : [];
      if (items.length > 0) {
        const res = await http('POST', `/api/lcr/attempts/${st.attemptId}/notices/resolve`, {
          token: st.token,
          headers: st.ipHdr,
          body: { items: [{ notice_id: items[0].notice_id, resolution: 'ACKNOWLEDGED', channel: 'ONLINE' }] },
          expectStatus: 200,
        });
        if (res.ok) noticesResolvedCount += 1;
      }
    });
    details.sseReadyCount = sseReadyCount;
    details.noticesResolvedCount = noticesResolvedCount;
    if (sseReadyCount === 0 || noticesResolvedCount === 0) markFail();
  });

  // S16: PG transaction & pool pressure + pg_stat_* inspection
  await execScenario('S16_PG_TX_PRESSURE', Math.max(1, stuList.length), async ({ http, details, markFail }) => {
    await runPooled(stuList, conc, async (st) => {
      st.revision += 1;
      const sv = await http('POST', '/api/database/rpc/rpc_save_answer_batch', {
        token: st.token,
        headers: st.ipHdr,
        body: { p_attempt_id: st.attemptId, p_answers: [{ id_soal: 'Q1', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' }] },
        expectStatus: 200,
      });
      if (!sv.ok) markFail();
    });
    const pgStats = await cfg.pgClient.query(`
      SELECT
        current_setting('max_connections')::int AS max_connections,
        (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()) AS active_db_connections,
        (SELECT count(*)::int FROM pg_locks WHERE NOT granted) AS waiting_locks,
        (SELECT deadlocks::bigint FROM pg_stat_database WHERE datname = current_database())::text AS deadlocks
    `);
    s16PgMetrics = pgStats.rows[0];
    details.pgMetrics = pgStats.rows[0];
    if (Number(pgStats.rows[0].deadlocks) > 0) markFail();
  });

  // S17: Controlled TCP fault proxy injection (separate fault evidence)
  await execScenario('S17_CONTROLLED_NET_FAULT', 2, async ({ http, details, markFail, bumpRetry }) => {
    const u = new URL(cfg.origin);
    const proxy = await startFaultInjectionTcpProxy(u.hostname, Number(u.port));
    try {
      const st = stuList[0];
      if (!st) { markFail(); return; }
      proxy.setFault({ nextLatencyMs: 80, nextDropCount: 2 });
      st.revision += 1;
      const firstTry = await http('POST', '/api/database/rpc/rpc_save_answer_batch', {
        baseOrigin: proxy.origin,
        token: st.token,
        headers: st.ipHdr,
        timeoutMs: 2500,
        body: { p_attempt_id: st.attemptId, p_answers: [{ id_soal: 'Q2', answer_json: { type: 'PG', value: 'C' }, legacy_answer: 'C', is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' }] },
      });
      if (firstTry.status === 0) bumpRetry();
      proxy.setFault({ nextLatencyMs: 90, nextDropCount: 0 });
      const retry = await http('POST', '/api/database/rpc/rpc_save_answer_batch', {
        baseOrigin: proxy.origin,
        token: st.token,
        headers: st.ipHdr,
        timeoutMs: 4000,
        body: { p_attempt_id: st.attemptId, p_answers: [{ id_soal: 'Q2', answer_json: { type: 'PG', value: 'C' }, legacy_answer: 'C', is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' }] },
        expectStatus: 200,
      });
      details.proxyStats = proxy.getStats();
      details.firstAttemptStatus = firstTry.status;
      details.retrySaved = retry.json?.saved === true;
      if (proxy.getStats().droppedConnections < 1 || retry.json?.saved !== true) markFail();
    } finally {
      await proxy.close();
    }
  });

  // S18: Controlled worker SIGKILL & restart (separate fault evidence)
  await execScenario('S18_CONTROLLED_WORKER_FAULT', 1, async ({ details, markFail }) => {
    if (typeof cfg.restartWorker !== 'function') {
      markFail();
      details.error = 'restartWorker hook missing';
      return;
    }
    const r = await cfg.restartWorker();
    details.downObservedReadyzFailed = r.downObserved === true;
    details.newWorkerPid = r.newPid;
    details.recoveryTimeMs = r.recoveryTimeMs;
    if (!r.downObserved || !r.recoveredReadyz200) markFail();
  });

  // S19: Full session resume & answer sync post worker restart
  await execScenario('S19_INTERRUPTION_RECOVERY', Math.max(1, stuList.length), async ({ http, details, markFail }) => {
    await runPooled(stuList, conc, async (st) => {
      const res = await http('POST', '/api/database/rpc/rpc_resume_official_exam', {
        token: st.token,
        headers: st.ipHdr,
        body: { p_sesi_id: cfg.sesiId, p_paket_id: cfg.paketId, p_continuity_nonce: st.continuityNonce },
        expectStatus: 200,
      });
      st.revision += 1;
      const sv = await http('POST', '/api/database/rpc/rpc_save_answer_batch', {
        token: st.token,
        headers: st.ipHdr,
        body: { p_attempt_id: st.attemptId, p_answers: [{ id_soal: 'Q3', answer_json: { type: 'PG', value: 'D' }, legacy_answer: 'D', is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' }] },
        expectStatus: 200,
      });
      if (!res.ok || !sv.ok || sv.json?.saved !== true) markFail();
    });
    const dbCheck = await cfg.pgClient.query(
      "SELECT count(*)::int AS cnt FROM public.exam_answers WHERE attempt_id = ANY($1::uuid[]) AND id_soal IN ('Q1','Q2','Q3');",
      [stuList.map((s) => s.attemptId).filter(Boolean)]
    );
    details.postRecoveryAnswerRows = dbCheck.rows[0].cnt;
    if (dbCheck.rows[0].cnt !== stuList.length * 3) { integrity.lostAnswers += 1; markFail(); }
  });

  // S20: Pooled concurrent endurance loop + direct GET /api/exam/continuity/status + RPC parity
  let enduranceElapsedSec = 0;
  await execScenario('S20_ENDURANCE_7200S', Math.max(1, stuList.length), async ({ http, details, markFail }) => {
    const startMs = Date.now();
    const targetDurMs = Math.max(1000, Number(cfg.enduranceSec ?? (smokeOnly ? 5 : 7200)) * 1000);
    const rssStart = process.memoryUsage().rss;
    let rssPeak = rssStart;
    let iterations = 0;
    let directContinuityChecks = 0;
    const waveStudents = stuList.slice(0, Math.min(conc, stuList.length));
    while (Date.now() - startMs < targetDurMs) {
      iterations += 1;
      if (typeof cfg.recheckProdSafety === 'function') {
        const cont = await cfg.recheckProdSafety();
        if (cont?.continuityState !== 'INACTIVE') {
          abortedReason = `MID_RUN_SAFETY_STOP:${cont?.continuityState ?? 'UNKNOWN'}:${cont?.reasonCode ?? ''}`;
          markFail();
          break;
        }
      }
      await runPooled(waveStudents, Math.min(conc, waveStudents.length), async (st) => {
        if (!st?.token) return;
        st.revision += 1;
        const sv = await http('POST', '/api/database/rpc/rpc_save_answer_batch', {
          token: st.token,
          headers: st.ipHdr,
          body: { p_attempt_id: st.attemptId, p_answers: [{ id_soal: 'Q1', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', is_doubt: false, revision: st.revision, source: 'CLIENT_AUTOSAVE' }] },
          expectStatus: 200,
        });
        if (!sv.ok) markFail();
      });
      if (adminTokens[0]?.token) {
        const routeCont = await http('GET', '/api/exam/continuity/status', { token: adminTokens[0].token, expectStatus: 200 });
        const rpcCont = await http('POST', '/api/database/rpc/rpc_get_exam_continuity_status', { token: adminTokens[0].token, body: {}, expectStatus: 200 });
        if (!routeCont.ok || !rpcCont.ok || routeCont.json?.continuityState !== rpcCont.json?.continuity_state) {
          markFail();
        } else {
          directContinuityChecks += 1;
        }
      }
      const curRss = process.memoryUsage().rss;
      if (curRss > rssPeak) rssPeak = curRss;
      const rem = targetDurMs - (Date.now() - startMs);
      if (rem > 250) await new Promise((r) => setTimeout(r, Math.min(500, rem)));
    }
    enduranceElapsedSec = Number(((Date.now() - startMs) / 1000).toFixed(2));
    const rssEnd = process.memoryUsage().rss;
    details.smokeOnly = smokeOnly;
    details.configuredSec = Math.round(targetDurMs / 1000);
    details.actualElapsedSec = enduranceElapsedSec;
    details.iterations = iterations;
    details.pooledStudentsPerWave = waveStudents.length;
    details.directContinuityChecks = directContinuityChecks;
    details.rssStartBytes = rssStart;
    details.rssPeakBytes = rssPeak;
    details.rssEndBytes = rssEnd;
    details.memoryGrowthPct = Number((((rssEnd - rssStart) * 100) / Math.max(1, rssStart)).toFixed(2));
    details.enduranceAccepted = !smokeOnly && cfg.hostExecutionOccurred === true && enduranceElapsedSec >= 7200 && !abortedReason;
  });

  // S11: Synchronized submit + receipt + post-submit fail-closed checks (403 questions & ALREADY_FINALIZED save)
  await execScenario('S11_SYNC_SUBMIT', Math.max(1, stuList.length), async ({ http, details, markFail }) => {
    await runPooled(stuList, conc, async (st) => {
      const sub = await http('POST', '/api/database/rpc/rpc_submit_exam_attempt', {
        token: st.token,
        headers: st.ipHdr,
        body: { p_attempt_id: st.attemptId, p_final_answers: [], p_status: 'SELESAI' },
        expectStatus: 200,
      });
      if (!sub.ok || sub.json?.submitted !== true) { integrity.falseSavedOrSubmittedIndicators += 1; markFail(); }
      const qAfter = await http('POST', '/api/database/rpc/rpc_get_attempt_questions', {
        token: st.token,
        headers: st.ipHdr,
        body: { p_attempt_id: st.attemptId },
        expectStatus: 403,
      });
      if (!qAfter.ok) { integrity.crossUserExposure += 1; markFail(); }
      const svAfter = await http('POST', '/api/database/rpc/rpc_save_answer_batch', {
        token: st.token,
        headers: st.ipHdr,
        body: { p_attempt_id: st.attemptId, p_answers: [{ id_soal: 'Q1', answer_json: { type: 'PG', value: 'A' }, legacy_answer: 'A', is_doubt: false, revision: st.revision + 5, source: 'CLIENT_AUTOSAVE' }] },
        expectStatus: 200,
      });
      if (!svAfter.ok || svAfter.json?.saved !== false || svAfter.json?.reason !== 'ALREADY_FINALIZED') markFail();
    });
    const resDb = await cfg.pgClient.query('SELECT count(*)::int AS cnt FROM public.exam_results WHERE attempt_id = ANY($1::uuid[]);', [stuList.map((s) => s.attemptId).filter(Boolean)]);
    details.examResultsCount = resDb.rows[0].cnt;
    if (resDb.rows[0].cnt !== stuList.length) markFail();
  });

  // S12: Bounded duplicate submit idempotency
  await execScenario('S12_DUP_SUBMIT_IDEMPOTENCY', Math.max(1, stuList.length), async ({ http, details, markFail }) => {
    await runPooled(stuList, conc, async (st) => {
      const dup = await http('POST', '/api/database/rpc/rpc_submit_exam_attempt', {
        token: st.token,
        headers: st.ipHdr,
        body: { p_attempt_id: st.attemptId, p_final_answers: [], p_status: 'SELESAI' },
        expectStatus: 200,
      });
      if (!dup.ok || dup.json?.duplicate !== true) { integrity.duplicateAcceptedSubmissions += 1; markFail(); }
    });
    const resDb = await cfg.pgClient.query('SELECT count(*)::int AS cnt FROM public.exam_results WHERE attempt_id = ANY($1::uuid[]);', [stuList.map((s) => s.attemptId).filter(Boolean)]);
    details.examResultsCountAfterDup = resDb.rows[0].cnt;
    if (resDb.rows[0].cnt !== stuList.length) { integrity.duplicateAcceptedSubmissions += 1; markFail(); }
  });

  elMon.disable();
  recorded.sort((a, b) => a.order - b.order);

  const achievedActiveAuthenticatedUsers =
    stuList.filter((s) => Boolean(s.token)).length +
    teacherTokens.length +
    proctorTokens.length +
    adminTokens.length;
  const targetUsers = cfg.offeredUsers ?? configuredAccounts;
  const maxScenarioAchievedConcurrency = [...recorded, ...Object.values(faultEvidence)].reduce(
    (mx, sc) => Math.max(mx, sc.achievedConcurrency ?? 0),
    0
  );
  const suiteRssEnd = process.memoryUsage().rss;
  const stopEvaluation = evaluateStopConditions({
    targetUsers,
    profile: cfg.profile ?? 'Mixed',
    priorStagePassed: true,
    isEnduranceClaim: !smokeOnly && cfg.profile === 'Endurance7200s',
    elapsedSec: enduranceElapsedSec,
    lostAnswers: integrity.lostAnswers,
    crossUserExposure: integrity.crossUserExposure,
    duplicateAcceptedSubmissions: integrity.duplicateAcceptedSubmissions,
    falseIndicators: integrity.falseSavedOrSubmittedIndicators,
    unauthorizedOps: integrity.unauthorizedOperations,
    unplannedRestarts: integrity.unplannedRestarts,
  });

  const concurrencyTelemetry = {
    configuredAccounts,
    offeredUsers: targetUsers,
    targetPoolConcurrency: conc,
    achievedActiveAuthenticatedUsers,
    achievedPeakInFlightRequests: Math.max(globalPeakInFlight, maxScenarioAchievedConcurrency),
    concurrencyShortfallDetected: achievedActiveAuthenticatedUsers < configuredAccounts || (smokeOnly === false && globalPeakInFlight < Math.min(conc, targetUsers)),
    note: smokeOnly
      ? 'CI smoke bounded run: mengukur konkurensi in-flight aktual vs pool terbatas; BUKAN klaim kapasitas 1.000 pengguna simultan.'
      : 'Mengukur akun aktif terautentikasi serta puncak permintaan HTTP paralel (achievedPeakInFlightRequests) dibandingkan pool target dan pengguna ditawarkan.',
  };

  const generatorSaturation = {
    maxEventLoopP99Ms: maxElP99Ms,
    eventLoopSaturated: maxElP99Ms > RC7_SAFETY_THRESHOLDS.maxGeneratorEventLoopP99Ms,
    rssStartBytes: suiteRssStart,
    rssPeakBytes: suiteRssPeak,
    rssEndBytes: suiteRssEnd,
    rssGrowthPct: Number((((suiteRssPeak - suiteRssStart) * 100) / Math.max(1, suiteRssStart)).toFixed(2)),
    observedPgMetricsS16: s16PgMetrics,
  };

  return {
    runnerId: SL10_RC7_R2_RUNNER_ID,
    profile: cfg.profile ?? 'Mixed',
    executionMode: cfg.executionMode ?? (smokeOnly ? 'REAL_APP_LOOPBACK_CI_SMOKE' : 'REAL_APP_STAGING_HOST'),
    usesRealAppEndpoints: true,
    hostExecutionOccurred: Boolean(cfg.hostExecutionOccurred),
    acceptanceEligible: !smokeOnly && Boolean(cfg.hostExecutionOccurred) && !abortedReason && !stopEvaluation.shouldStop,
    enduranceAccepted: !smokeOnly && Boolean(cfg.hostExecutionOccurred) && enduranceElapsedSec >= 7200 && !abortedReason && !stopEvaluation.shouldStop,
    offeredUsers: targetUsers,
    concurrencyTelemetry,
    generatorSaturation,
    resourceBudgetAssessment: RC7_R2_RESOURCE_BUDGET,
    continuitySafetyBoundary: CONTINUITY_SAFETY_BOUNDARY,
    scenariosExecuted: recorded.length + Object.keys(faultEvidence).length,
    ordinaryScenariosCount: recorded.length,
    faultSeparatedCount: Object.keys(faultEvidence).length,
    scenarios: recorded,
    faultEvidence,
    integrity,
    stopEvaluation,
    abortedReason,
  };
}

export function runAdapterSelfTest() {
  const contractSelf = runContinuityContractSelfTest();
  assert.equal(contractSelf.selfTest, 'PASS');
  assert.equal(contractSelf.ledger35RejectedAsUnsupported, true);
  assert.equal(contractSelf.strictActivityFieldValidationVerified, true);
  assert.equal(RC7_TWENTY_SCENARIOS.length, 20);
  assert.equal(RC7_PROFILES.Mixed1000.students, 960);
  assert.equal(RC7_PROFILES.Mixed1000.teachers, 20);
  assert.equal(RC7_PROFILES.Mixed1000.proctors, 15);
  assert.equal(RC7_PROFILES.Mixed1000.admins, 5);
  assert.equal(RC7_PROFILES.Mixed1000.total, 1000);
  assert.equal(RC7_PROFILES.StudentOnly1000.total, 1000);
  assert.equal(RC7_ADAPTIVE_STAGES.map((s) => s.totalUsers).join(','), '100,250,427,500,750,850,1000');

  assert.equal(evaluateStopConditions({ targetUsers: 1001, profile: 'Mixed1000' }).shouldStop, true);
  assert.equal(evaluateStopConditions({ targetUsers: 500, profile: 'Sustained500_90m' }).shouldStop, true);
  assert.equal(evaluateStopConditions({ targetUsers: 1000, profile: 'Endurance7200s', isEnduranceClaim: true, elapsedSec: 3600 }).shouldStop, true);
  assert.equal(evaluateStopConditions({ targetUsers: 100, profile: 'Ramp100', prodContinuityState: 'ACTIVE' }).shouldStop, true);
  assert.equal(evaluateStopConditions({ targetUsers: 100, profile: 'Ramp100', prodContinuityState: 'UNKNOWN' }).shouldStop, true);
  assert.equal(evaluateStopConditions({ targetUsers: 100, profile: 'Ramp100', prodContinuityState: 'INACTIVE', cleanupOk: false }).shouldStop, true);
  assert.equal(evaluateStopConditions({ targetUsers: 1000, profile: 'Endurance7200s', isEnduranceClaim: true, elapsedSec: 7200, prodContinuityState: 'INACTIVE', cleanupOk: true }).shouldStop, false);

  const isoOk = assertFailClosedTargetIsolation({
    apiOrigin: 'http://127.0.0.1:3310',
    dbPort: 55432,
    dbName: 'mas_v4_sl2_test_run_000c70a2',
    mediaRoot: '/tmp/sl10-media',
    identifiers: ['SL10SYN-001'],
    emails: ['sl10syn@ci.synthetic.local'],
  });
  assert.equal(isoOk.checkedSurfaceCount, 8);
  assert.throws(() => assertFailClosedTargetIsolation({ apiOrigin: 'https://assessment.example.invalid', dbPort: 55432, dbName: 'mas_v4_sl2_test_run_000c70a2', mediaRoot: '/tmp/x', identifiers: ['SL10SYN-1'], emails: ['a@ci.synthetic.local'] }));
  assert.throws(() => assertFailClosedTargetIsolation({ apiOrigin: 'http://127.0.0.1:3310', dbPort: 5432, dbName: 'mas_v4_prod', mediaRoot: '/var/lib/mas-v4/media', identifiers: ['SL10SYN-1'], emails: ['a@ci.synthetic.local'] }));
  assert.throws(() => assertFailClosedTargetIsolation({ apiOrigin: 'http://127.0.0.1:3310', dbPort: 55432, dbName: 'mas_v4_sl2_test', mediaRoot: '/tmp/x', identifiers: ['SL10SYN-1'], emails: ['a@ci.synthetic.local'] }));
  assert.throws(() => assertFailClosedTargetIsolation({ apiOrigin: 'http://127.0.0.1:3310', dbPort: 55432, dbName: 'mas_v4_sl2_dev', mediaRoot: '/tmp/x', identifiers: ['SL10SYN-1'], emails: ['a@ci.synthetic.local'] }));

  const l35Decision = decideDualLedgerContinuityOutcome(
    { contract_status: 'UNSUPPORTED_LEDGER_35', ledger_profile: 'L35_STAGING_LEGACY', steps: 35 },
    null
  );
  assert.equal(l35Decision.continuityState, 'UNKNOWN');

  return {
    selfTest: 'PASS',
    runnerId: SL10_RC7_R2_RUNNER_ID,
    usesRealAppEndpoints: true,
    hostExecutionOccurred: false,
    scenarioCount: RC7_TWENTY_SCENARIOS.length,
    faultSeparatedIds: RC7_TWENTY_SCENARIOS.filter((s) => s.separateFaultEvidenceRequired).map((s) => s.id),
    stopConditionsVerified: true,
    isolationSurfacesVerified: isoOk.checkedSurfaceCount,
    achievedConcurrencyTelemetrySupported: true,
    resourceBudgetMaxConnections: RC7_R2_RESOURCE_BUDGET.pgMaxConnections,
    continuityContract: contractSelf,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv.includes('--self-test')) {
  console.log(JSON.stringify(runAdapterSelfTest(), null, 2));
}
