import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { QueryResult, QueryResultRow } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { signAccessToken } from '../src/auth/jwt.js';
import type { ApprovedAppRole, AuthDbPool, AuthPoolClient } from '../src/auth/types.js';
import { validateEnv, type ServerConfig } from '../src/config/env.js';
import { LocalMediaStore } from '../src/media/localStore.js';
import { ApiAdmissionLimiter } from '../src/security/apiAdmissionLimiter.js';

const UNIT_CFG: ServerConfig = validateEnv({
  NODE_ENV: 'test',
  MAS_SERVER_HOST: '127.0.0.1',
  MAS_SERVER_PORT: '3100',
  MAS_DB_HOST: '127.0.0.1',
  MAS_DB_PORT: '55432',
  MAS_DB_NAME: 'mas_v4_sl2_test_unit',
  MAS_DB_RUNTIME_USER: 'mas_app_runtime',
  MAS_DB_RUNTIME_PASSWORD: 'valid_strong_test_secret_value_123',
  MAS_TRUST_PROXY_HOPS: '1',
});

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01,
  0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

const MEDIA_KEY = 'packages/PKG-A/SOAL-1/0f8fad5b-d9cb-469f-a165-70867728950e-gambar.png';
const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';

interface SessionBehavior {
  role: ApprovedAppRole;
  userId: string;
  sessionId: string;
  revoked?: boolean;
  mustChangePassword?: boolean;
  accountEnv?: 'OFFICIAL' | 'SIMULATION';
}

function createCountingMockPool(
  sessions: Map<string, SessionBehavior>,
  monitor?: {
    scope: (room: unknown) => Promise<object>;
    snapshot: () => Promise<object>;
    batchSetup?: () => void;
    save?: (answers: unknown) => object;
    maxConnections?: number;
  }
) {
  let connectCount = 0;
  let beginCount = 0;
  let commitCount = 0;
  let active = 0;
  const released: boolean[] = [];
  const waiting: (() => void)[] = [];
  const queries: string[] = [];

  const pool: AuthDbPool = {
    totalCount: 4,
    idleCount: 3,
    waitingCount: 0,
    async connect(): Promise<AuthPoolClient> {
      if (active >= (monitor?.maxConnections ?? Infinity)) {
        await new Promise<void>((resolve) => { waiting.push(resolve); });
      } else {
        active += 1;
      }
      connectCount += 1;
      return {
        on: () => undefined,
        off: () => undefined,
        release: (discard) => {
          released.push(Boolean(discard));
          const next = waiting.shift();
          if (next) next();
          else active -= 1;
        },
        async query<R extends QueryResultRow = QueryResultRow>(
          q: string | { text?: string },
          values?: unknown[]
        ): Promise<QueryResult<R>> {
          const sql = typeof q === 'string' ? q : String(q.text ?? '');
          queries.push(sql.trim());
          if (sql.trim() === 'BEGIN' || sql.startsWith('BEGIN; SET LOCAL statement_timeout = ')) {
            beginCount += 1;
            if (sql !== 'BEGIN') monitor?.batchSetup?.();
            return { command: 'BEGIN', rowCount: 0, oid: 0, fields: [], rows: [] };
          }
          if (sql.trim() === 'COMMIT') {
            commitCount += 1;
            return { command: 'COMMIT', rowCount: 0, oid: 0, fields: [], rows: [] };
          }
          if (sql.trim() === 'ROLLBACK' || sql.trim().startsWith('RESET ALL') || sql.trim().startsWith('SET LOCAL')) {
            return { command: 'SET', rowCount: 0, oid: 0, fields: [], rows: [] };
          }
          if (sql.includes("VALIDATE_SESSION")) {
            const payload = JSON.parse(String(values?.[0] ?? '{}')) as { session_id?: string };
            const s = sessions.get(payload.session_id ?? '');
            if (!s || s.revoked) {
              return {
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
                rows: [{ result: { valid: false, code: 'SESSION_FENCED_OR_REVOKED' } } as unknown as R],
              };
            }
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [
                {
                  result: {
                    valid: true,
                    user_id: s.userId,
                    session_id: s.sessionId,
                    role: s.role,
                    linked_entity_id: s.role === 'SISWA' ? 'SIS-01' : s.role === 'ADMIN' ? 'ADM-01' : 'GRU-01',
                    display_name: `User ${s.role}`,
                    must_change_password: Boolean(s.mustChangePassword),
                    credential_state: 'ACTIVE',
                    is_teacher: s.role === 'GURU' || s.role === 'ADMIN',
                    is_proctor: s.role === 'PENGAWAS',
                    assigned_mapel: s.role === 'GURU' ? ['MATEMATIKA'] : [],
                    account_env: s.accountEnv ?? 'OFFICIAL',
                    auth_version: 1,
                    session_version: 1,
                    last_reauth_at: new Date().toISOString(),
                    device_id: 'dev-unit',
                    client_type: 'WEB_BROWSER',
                  },
                } as unknown as R,
              ],
            };
          }
          if (sql.includes('rpc_get_my_auth_context')) {
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [
                {
                  ctx: {
                    user_id: UUID_1,
                    role: 'SISWA',
                    linked_entity_id: 'SIS-01',
                    display_name: 'Siswa Uji',
                    must_change_password: false,
                    credential_state: 'ACTIVE',
                    is_teacher: false,
                    is_proctor: false,
                    assigned_mapel: [],
                    account_status: 'AKTIF',
                  },
                } as unknown as R,
              ],
            };
          }
          if (monitor && sql.includes('rpc_verify_monitoring_scope')) {
            const result = await monitor.scope(values?.[1]);
            return { command: 'SELECT', rowCount: 1, oid: 0, fields: [], rows: [{ result } as unknown as R] };
          }
          if (monitor && sql.includes('rpc_get_proctor_room_snapshot')) {
            const result = await monitor.snapshot();
            return { command: 'SELECT', rowCount: 1, oid: 0, fields: [], rows: [{ result } as unknown as R] };
          }
          if (monitor?.save && sql.includes('public.rpc_save_answer_batch(')) {
            const result = monitor.save(values?.[1]);
            return { command: 'SELECT', rowCount: 1, oid: 0, fields: [], rows: [{ result } as unknown as R] };
          }
          if (sql.includes('rpc_internal_list_active_sessions_filtered')) {
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [
                {
                  result: {
                    ok: true,
                    sessions: [
                      {
                        session_id: UUID_2,
                        user_id: UUID_1,
                        app_role: 'SISWA',
                        display_name: 'Siswa Uji',
                        linked_entity_id: 'SIS-01',
                        kelas: 'X/A',
                        policy_label: 'SINGLE_ACTIVE_SESSION',
                        client_type: 'WEB_BROWSER',
                        device_id: 'dev-1',
                        status: 'ACTIVE',
                        created_at: new Date().toISOString(),
                        last_seen_at: new Date().toISOString(),
                        expires_at: new Date(Date.now() + 3600_000).toISOString(),
                        account_env: 'OFFICIAL',
                      },
                    ],
                    total_matching: 1,
                    has_more: false,
                    next_cursor_at: null,
                    next_cursor_id: null,
                    server_now: new Date().toISOString(),
                  },
                } as unknown as R,
              ],
            };
          }
          if (sql.includes('rpc_sl5_authorize_exam_media_object')) {
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [
                {
                  result: {
                    allowed: true,
                    object_key: MEDIA_KEY,
                    mime_type: 'image/png',
                    size_bytes: PNG_BYTES.length,
                  },
                } as unknown as R,
              ],
            };
          }
          if (sql.includes('rpc_sl5_fetch_realtime_events')) {
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [
                {
                  result: {
                    events: [],
                    next_cursor: '10:0',
                    has_more: false,
                    resync_required: false,
                    pending_behind_horizon: false,
                    cursor_reset: false,
                  },
                } as unknown as R,
              ],
            };
          }
          if (sql.includes('rpc_reconcile_supervised_answers')) {
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [{ result: { reconciled: true, saved_count: 1 } } as unknown as R],
            };
          }
          if (sql.includes('rpc_sl5_lcr_get_question_state')) {
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [{ result: { ok: true, paket_id: 'PKG-A', id_soal: 'SOAL-1' } } as unknown as R],
            };
          }
          if (sql.includes('rpc_sl5_scoring_history')) {
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [{ result: { ok: true, runs: [] } } as unknown as R],
            };
          }
          return { command: 'SELECT', rowCount: 1, oid: 0, fields: [], rows: [{ result: { ok: true } } as unknown as R] };
        },
      };
    },
  };

  return {
    pool,
    resetCounters() {
      connectCount = 0;
      beginCount = 0;
      commitCount = 0;
      queries.length = 0;
      released.length = 0;
    },
    counts: () => ({ connectCount, beginCount, commitCount, queries: [...queries] }),
    lifecycle: () => ({ active, released: [...released], waiting: waiting.length }),
  };
}

function issueJwt(role: ApprovedAppRole, userId: string, sessionId: string, accountEnv: 'OFFICIAL' | 'SIMULATION' = 'OFFICIAL'): string {
  return signAccessToken(
    { userId, sessionId, sessionVersion: 1, authVersion: 1, appRole: role, accountEnv },
    UNIT_CFG.auth.jwtSecret,
    600,
    Math.floor(Date.now() / 1000)
  );
}

describe('FD-PERF-01: Single-TX session verification collapses 2 TX -> 1 TX while preserving fail-closed security', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('executes strictly 1 DB connect/BEGIN per request across /api/auth/me, /api/auth/sessions/active, media, exam, LCR, and scoring routes', async () => {
    const adminSid = UUID_1;
    const guruSid = UUID_2;
    const siswaSid = UUID_3;
    const sessions = new Map<string, SessionBehavior>([
      [adminSid, { role: 'ADMIN', userId: UUID_1, sessionId: adminSid }],
      [guruSid, { role: 'GURU', userId: UUID_2, sessionId: guruSid }],
      [siswaSid, { role: 'SISWA', userId: UUID_3, sessionId: siswaSid }],
    ]);
    const mock = createCountingMockPool(sessions);

    const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mas-perf-media-'));
    tempDirs.push(mediaDir);
    const store = new LocalMediaStore({ rootDir: mediaDir, minFreeBytes: 0, reconcileGraceMs: 0 });
    await store.init();
    const shaHex = crypto.createHash('sha256').update(PNG_BYTES).digest('hex');
    const staged = await store.stageBytes(store.newIntentId(), PNG_BYTES, shaHex);
    await store.publishStaged(staged, MEDIA_KEY);

    const app = buildApp({
      config: {
        ...UNIT_CFG,
        media: {
          rootDir: mediaDir,
          delivery: 'node-stream',
          xAccelPrefix: '/_mas_internal_media/exam-media/',
          minFreeBytes: 0,
          maxConcurrentUploads: 2,
          maxInflightReads: 16,
          reconcileGraceMs: 60_000,
        },
      },
      pool: mock.pool,
      mediaStore: store,
      logger: false,
      realtime: { notifications: false },
    });

    try {
      const adminTok = issueJwt('ADMIN', UUID_1, adminSid);
      const guruTok = issueJwt('GURU', UUID_2, guruSid);
      const siswaTok = issueJwt('SISWA', UUID_3, siswaSid);

      // 1. GET /api/auth/me (SISWA)
      mock.resetCounters();
      const meRes = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${siswaTok}` } });
      expect(meRes.statusCode).toBe(200);
      expect(mock.counts()).toMatchObject({ connectCount: 1, beginCount: 1, commitCount: 1 });

      // 2. GET /api/auth/sessions/active?role=SISWA&limit=20 (ADMIN)
      mock.resetCounters();
      const sessRes = await app.inject({
        method: 'GET',
        url: '/api/auth/sessions/active?role=SISWA&limit=20',
        headers: { authorization: `Bearer ${adminTok}` },
      });
      expect(sessRes.statusCode).toBe(200);
      expect(sessRes.json().sessions).toHaveLength(1);
      expect(mock.counts()).toMatchObject({ connectCount: 1, beginCount: 1, commitCount: 1 });

      // 3. GET /functions/exam-media-guard (SISWA)
      mock.resetCounters();
      const mediaRes = await app.inject({
        method: 'GET',
        url: `/functions/exam-media-guard?key=${encodeURIComponent(MEDIA_KEY)}`,
        headers: { authorization: `Bearer ${siswaTok}` },
      });
      expect(mediaRes.statusCode).toBe(200);
      expect(mock.counts()).toMatchObject({ connectCount: 1, beginCount: 1, commitCount: 1 });

      // 4. POST /api/exam/continuity/reconcile-answers (SISWA)
      mock.resetCounters();
      const recRes = await app.inject({
        method: 'POST',
        url: '/api/exam/continuity/reconcile-answers',
        headers: { authorization: `Bearer ${siswaTok}` },
        payload: {
          attempt_id: UUID_1,
          answers: [{ id_soal: 'SOAL-1', legacy_answer: 'A' }],
        },
      });
      expect(recRes.statusCode).toBe(200);
      expect(mock.counts()).toMatchObject({ connectCount: 1, beginCount: 1, commitCount: 1 });

      // 5. GET /api/lcr/questions/state (GURU)
      mock.resetCounters();
      const lcrRes = await app.inject({
        method: 'GET',
        url: '/api/lcr/questions/state?paket_id=PKG-A&id_soal=SOAL-1',
        headers: { authorization: `Bearer ${guruTok}` },
      });
      expect(lcrRes.statusCode).toBe(200);
      expect(mock.counts()).toMatchObject({ connectCount: 1, beginCount: 1, commitCount: 1 });

      // 6. GET /api/scoring/history (GURU)
      mock.resetCounters();
      const scoreRes = await app.inject({
        method: 'GET',
        url: '/api/scoring/history?paket_id=PKG-A',
        headers: { authorization: `Bearer ${guruTok}` },
      });
      expect(scoreRes.statusCode).toBe(200);
      expect(mock.counts()).toMatchObject({ connectCount: 1, beginCount: 1, commitCount: 1 });

      // 7. GET /api/realtime/stream live probe (connect/BEGIN = 1)
      mock.resetCounters();
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const ac = new AbortController();
      const streamRes = await fetch(
        `${address}/api/realtime/stream?channel=${encodeURIComponent(`attempt_control:${UUID_1}`)}`,
        {
          headers: { authorization: `Bearer ${siswaTok}` },
          signal: ac.signal,
        }
      );
      expect(streamRes.status).toBe(200);
      const reader = streamRes.body!.getReader();
      const first = await reader.read();
      const chunkText = Buffer.from(first.value ?? []).toString('utf8');
      expect(chunkText).toContain('event: ready');
      // 1st TX: claims-only SAS validation + authorization probe; 2nd TX: single-stream window catchup (wakeStream only, 0 room-wide wake, 0 separate pre-auth TX)
      await new Promise((r) => setTimeout(r, 30));
      ac.abort();
      await reader.cancel().catch(() => undefined);
      expect(mock.counts().connectCount).toBeLessThanOrEqual(2);
      expect(mock.counts().beginCount).toBeLessThanOrEqual(2);
    } finally {
      await app.close();
    }
  });

  it('still fails closed on revoked sessions, SIMULATION tokens, mustChangePassword, and wrong roles under single-TX', async () => {
    const revSid = UUID_1;
    const mustChgSid = UUID_2;
    const guruSid = UUID_3;
    const sessions = new Map<string, SessionBehavior>([
      [revSid, { role: 'SISWA', userId: UUID_1, sessionId: revSid, revoked: true }],
      [mustChgSid, { role: 'SISWA', userId: UUID_2, sessionId: mustChgSid, mustChangePassword: true }],
      [guruSid, { role: 'GURU', userId: UUID_3, sessionId: guruSid }],
    ]);
    const mock = createCountingMockPool(sessions);
    const app = buildApp({ config: UNIT_CFG, pool: mock.pool, mediaStore: null, logger: false, realtime: { notifications: false } });
    try {
      const revTok = issueJwt('SISWA', UUID_1, revSid);
      const mustChgTok = issueJwt('SISWA', UUID_2, mustChgSid);
      const guruTok = issueJwt('GURU', UUID_3, guruSid);
      const simTok = issueJwt('SISWA', UUID_1, revSid, 'SIMULATION');

      // Revoked -> 401
      const rRev = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${revTok}` } });
      expect(rRev.statusCode).toBe(401);

      // mustChangePassword allowed on /api/auth/me, denied on operational endpoints -> 403 PASSWORD_CHANGE_REQUIRED
      const rMePwd = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${mustChgTok}` } });
      expect(rMePwd.statusCode).toBe(200);
      const rExamPwd = await app.inject({
        method: 'POST',
        url: '/api/exam/continuity/reconcile-answers',
        headers: { authorization: `Bearer ${mustChgTok}` },
        payload: { attempt_id: UUID_1, answers: [] },
      });
      expect(rExamPwd.statusCode).toBe(403);
      expect(rExamPwd.json().code).toBe('PASSWORD_CHANGE_REQUIRED');

      // SIMULATION token rejected before DB -> 403
      mock.resetCounters();
      const rSim = await app.inject({
        method: 'GET',
        url: '/api/realtime/stream?channel=attempt_control:' + UUID_1,
        headers: { authorization: `Bearer ${simTok}` },
      });
      expect(rSim.statusCode).toBe(403);
      expect(mock.counts().connectCount).toBe(0);

      // Wrong role rejected cleanly before DB -> 403
      mock.resetCounters();
      const rRole = await app.inject({
        method: 'POST',
        url: '/api/exam/continuity/reconcile-answers',
        headers: { authorization: `Bearer ${guruTok}` },
        payload: { attempt_id: UUID_1, answers: [] },
      });
      expect(rRole.statusCode).toBe(403);
      expect(mock.counts().connectCount).toBe(0);
    } finally {
      await app.close();
    }
  });
});

it('keeps verified monitoring POSTs alive after the request body closes, and isolates disconnected waiters', async () => {
  const session: SessionBehavior = { role: 'PENGAWAS', userId: UUID_1, sessionId: UUID_1 };
  const student: SessionBehavior = { role: 'SISWA', userId: UUID_2, sessionId: UUID_2 };
  const sessions = new Map([[UUID_1, session], [UUID_2, student]]);
  let incomingCloses = 0;
  let disconnected = 0;
  const monitoringErrors: string[] = [];
  let snapshots = 0;
  let setupFailureCode: string | null = null;
  const answers = [{ id_soal: 'Q1', answer_json: { type: 'PG', value: 'B' }, legacy_answer: 'B', revision: 1 }];
  let heldSnapshot: Promise<void> | undefined;
  let releaseSnapshot = () => {};
  const mock = createCountingMockPool(sessions, {
    maxConnections: 2,
    batchSetup() {
      if (setupFailureCode) {
        const code = setupFailureCode;
        setupFailureCode = null;
        throw Object.assign(new Error('SET LOCAL failed after BEGIN'), { code });
      }
    },
    save(payload) {
      expect(typeof payload === 'string' ? JSON.parse(payload) : payload).toMatchObject(answers);
      return { saved: true, upserted_count: 1 };
    },
    async scope(room) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (room === 'ROOM-DENIED') throw Object.assign(new Error('Scope denied'), { code: '42501' });
      return { authorized: true, scope_key: `PENGAWAS:SESSION-SYNTH:${room}` };
    },
    async snapshot() {
      const revision = ++snapshots;
      await heldSnapshot;
      return { revision };
    },
  });
  const app = buildApp({ config: UNIT_CFG, pool: mock.pool, mediaStore: null, logger: false, realtime: { notifications: false } });
  app.addHook('preHandler', (request, reply, done) => {
    request.raw.once('close', () => { if (request.raw.complete) incomingCloses += 1; });
    reply.raw.once('close', () => { if (!reply.raw.writableFinished) disconnected += 1; });
    done();
  });
  app.addHook('onError', async (_request, _reply, error) => { monitoringErrors.push(error.name); });
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const post = (rpc: string, body: object, actor: SessionBehavior, signal?: AbortSignal) =>
    fetch(`${base}/api/database/rpc/${rpc}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${issueJwt(actor.role, actor.userId, actor.sessionId)}` },
      body: JSON.stringify(body),
      signal,
    });
  const monitor = (room: string, signal?: AbortSignal) =>
    post('rpc_get_proctor_room_snapshot', { p_sesi_id: 'SESSION-SYNTH', p_ruang_id: room }, session, signal);
  const check = async (response: Response, cache: string, revision: number) => {
    expect(response.status, JSON.stringify({ body: await response.clone().json(), incomingCloses, monitoringErrors })).toBe(200);
    expect(response.headers.get('x-mas-monitoring-cache')).toBe(cache);
    expect(await response.json()).toEqual({ revision });
  };
  const controller = new AbortController();
  try {
    await check(await monitor('ROOM-A'), 'MISS', 1);
    expect(incomingCloses).toBeGreaterThan(0);
    expect(mock.counts()).toMatchObject({ connectCount: 2, beginCount: 2, commitCount: 2 });
    const coldQueries = mock.counts().queries;
    expect(coldQueries).toHaveLength(12);
    expect(coldQueries[0]).toBe('BEGIN; SET LOCAL statement_timeout = 4000; SET LOCAL jit = off;');
    expect(coldQueries[6]).toBe('BEGIN; SET LOCAL statement_timeout = 8000; SET LOCAL jit = off;');
    expect(coldQueries.filter((query) => query.includes('VALIDATE_SESSION'))).toHaveLength(2);
    expect(mock.lifecycle()).toEqual({ active: 0, waiting: 0, released: [false, false] });
    mock.resetCounters();
    await check(await monitor('ROOM-A'), 'HIT', 1);
    expect(mock.counts().queries).toEqual(coldQueries.slice(0, 6));
    expect(mock.lifecycle()).toEqual({ active: 0, waiting: 0, released: [false] });
    const denied = await monitor('ROOM-DENIED');
    expect(denied.status).toBe(403);
    expect(denied.headers.get('x-mas-monitoring-cache')).toBeNull();
    await denied.text();

    heldSnapshot = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
    mock.resetCounters();
    const departing = expect(monitor('ROOM-B', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await expect.poll(() => snapshots).toBe(2);
    const follower = monitor('ROOM-B');
    await expect.poll(() => incomingCloses).toBe(5);
    await expect.poll(() => mock.lifecycle()).toEqual({ active: 1, waiting: 0, released: [false, false] });
    const write = await post('rpc_save_answer_batch', { p_attempt_id: UUID_3, p_answers: answers }, student);
    expect(write.status).toBe(200);
    expect(await write.json()).toMatchObject({ saved: true, upserted_count: 1 });
    expect(mock.counts().queries).toContain('BEGIN');
    expect(mock.lifecycle()).toEqual({ active: 1, waiting: 0, released: [false, false, false] });
    controller.abort();
    await departing;
    await expect.poll(() => disconnected).toBe(1);
    expect(mock.lifecycle().active).toBe(1);
    releaseSnapshot();
    await check(await follower, 'COALESCED', 2);
    // 12 producer calls + 6 follower calls + 7 unchanged student calls.
    expect(mock.counts().queries).toHaveLength(25);
    expect(mock.lifecycle()).toEqual({ active: 0, waiting: 0, released: [false, false, false, false] });
    await check(await monitor('ROOM-B'), 'HIT', 2);

    heldSnapshot = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
    const stale = monitor('ROOM-C');
    await expect.poll(() => snapshots).toBe(3);
    const invalidation = await post('rpc_submit_exam_attempt', { p_attempt_id: UUID_3 }, student);
    expect(invalidation.status, await invalidation.text()).toBe(200);
    releaseSnapshot();
    await check(await stale, 'MISS', 3);
    await check(await monitor('ROOM-C'), 'MISS', 4);
    await check(await monitor('ROOM-C'), 'HIT', 4);

    session.role = 'GURU';
    const roleRevoked = await post('rpc_get_proctor_room_snapshot', { p_sesi_id: 'SESSION-SYNTH', p_ruang_id: 'ROOM-C' },
      { ...session, role: 'PENGAWAS' });
    expect(roleRevoked.status).toBeGreaterThanOrEqual(400);
    expect(roleRevoked.status).toBeLessThan(500);
    expect(roleRevoked.headers.get('x-mas-monitoring-cache')).toBeNull();
    await roleRevoked.text();
    session.role = 'PENGAWAS';
    session.revoked = true;
    const revoked = await monitor('ROOM-C');
    expect(revoked.status).toBe(401);
    expect(revoked.headers.get('x-mas-monitoring-cache')).toBeNull();
    await revoked.text();
    expect(snapshots).toBe(4);
    expect(monitoringErrors).not.toContain('AbortError');
    session.revoked = false;
    mock.resetCounters();
    setupFailureCode = 'XX000';
    const failed = await monitor('ROOM-C');
    expect(failed.status).toBe(500);
    expect(failed.headers.get('x-mas-monitoring-cache')).toBeNull();
    await failed.text();
    expect(mock.counts().queries).toEqual([coldQueries[0], 'ROLLBACK', coldQueries[5]]);
    expect(mock.lifecycle()).toEqual({ active: 0, waiting: 0, released: [false] });
    await check(await monitor('ROOM-C'), 'HIT', 4);
    mock.resetCounters();
    setupFailureCode = '08006';
    await (await monitor('ROOM-C')).text();
    expect(mock.counts().queries).toEqual([coldQueries[0], 'ROLLBACK']);
    expect(mock.lifecycle()).toEqual({ active: 0, waiting: 0, released: [true] });
  } finally {
    controller.abort();
    releaseSnapshot();
    await app.close();
  }
});

const S13_STAFF_ENVELOPES = [
  ['Ramp427', 410, 8, 6, 3],
  ['Operational12Room', 427, 6, 12, 5],
  ['Ramp500', 480, 10, 7, 3],
  ['Ramp750', 720, 15, 11, 4],
  ['Ramp850', 816, 17, 13, 4],
  ['Ramp1000', 960, 20, 15, 5],
  ['Mixed1000', 960, 20, 15, 5],
  ['StudentOnly1000', 1000, 0, 0, 0],
  ['Endurance7200s', 960, 20, 15, 5],
] as const;

function makeHttpActors(sessions: Map<string, SessionBehavior>, role: ApprovedAppRole, count: number) {
  return Array.from({ length: count }, () => {
    const session: SessionBehavior = { role, userId: crypto.randomUUID(), sessionId: crypto.randomUUID() };
    sessions.set(session.sessionId, session);
    return { ...session, token: issueJwt(role, session.userId, session.sessionId) };
  });
}

it.each(S13_STAFF_ENVELOPES)('admits the concurrent %s S13 mix behind one IP', async (_profile, studentCount, teachers, proctors, admins) => {
  const sessions = new Map<string, SessionBehavior>();
  const teacherActors = makeHttpActors(sessions, 'GURU', teachers);
  const proctorActors = makeHttpActors(sessions, 'PENGAWAS', proctors);
  const adminActors = makeHttpActors(sessions, 'ADMIN', admins);
  const students = makeHttpActors(sessions, 'SISWA', studentCount);
  const mock = createCountingMockPool(sessions, {
    async scope(room) { return { authorized: true, scope_key: String(room ?? 'ADMIN') }; },
    async snapshot() { return { participants: [] }; },
  });
  const app = buildApp({ config: UNIT_CFG, pool: mock.pool, mediaStore: null, logger: false, realtime: { notifications: false } });
  let inspected = 0;
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  app.addHook('preHandler', async (request) => {
    if (request.headers['x-test-burst'] === 'yes') {
      inspected += 1;
      await held;
    }
  });
  app.addHook('onError', async (request) => {
    if (request.headers['x-test-burst'] === 'yes') inspected += 1;
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const request = async (token: string, path: string, body?: object) => {
    const response = await fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-test-burst': 'yes' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, retry: response.headers.get('retry-after'), body: await response.json() };
  };
  const packages = (token: string) => request(token, '/api/admin/catalog/packages?page=1&pageSize=25');
  const questions = (token: string) => request(token, '/api/admin/catalog/questions?paketId=PKG-SYNTH&page=1&pageSize=25');
  const proctor = (token: string, i: number) =>
    request(token, '/api/database/rpc/rpc_get_proctor_room_snapshot', { p_sesi_id: 'SYNTH', p_ruang_id: `ROOM-${i}` });
  const admin = (token: string) => request(token, '/api/database/rpc/rpc_get_admin_monitoring_snapshot', { p_sesi_id: 'SYNTH' });
  const save = (token: string) => request(token, '/api/database/rpc/rpc_save_answer_batch', { p_attempt_id: UUID_3, p_answers: [] });
  const requests = [
    ...teacherActors.slice(0, 10).map(({ token }) => packages(token)),
    ...proctorActors.map(({ token }, i) => proctor(token, i)),
    ...adminActors.map(({ token }) => admin(token)),
    ...students.slice(0, 24).map(({ token }) => save(token)),
  ];
  try {
    await expect.poll(() => inspected).toBe(requests.length);
    release();
    const results = await Promise.all(requests);
    const failures = results.filter(({ status }) => status !== 200);
    expect(failures).toEqual([]);
    const checkStudentWaves = async () => {
      for (let offset = 24; offset < studentCount; offset += 24) {
        const wave = await Promise.all(students.slice(offset, offset + 24).map(({ token }) => save(token)));
        expect(wave.every(({ status }) => status === 200)).toBe(true);
      }
    };
    const checkStaffWaves = async () => {
      const monitoring = await Promise.all([
        ...proctorActors.map(({ token }, i) => proctor(token, i)),
        ...adminActors.map(({ token }) => admin(token)),
      ]);
      expect(monitoring.every(({ status }) => status === 200)).toBe(true);
      for (let offset = 0; offset < teachers; offset += 10) {
        const checks = await Promise.all(teacherActors.slice(offset, offset + 10).map(async ({ token }, i) => {
          if (offset + i >= 10) expect((await packages(token)).status).toBe(200);
          return questions(token);
        }));
        expect(checks.every(({ status }) => status === 200)).toBe(true);
      }
    };
    await Promise.all([checkStudentWaves(), checkStaffWaves()]);
    expect(mock.counts().queries.filter((sql) => sql.includes('public.rpc_save_answer_batch('))).toHaveLength(studentCount);
  } finally {
    release();
    await Promise.allSettled(requests);
    await app.close();
  }
}, 20_000);

it('keeps the original shared staff actor and IP rates across the separate classes', () => {
  let now = 0;
  const limiter = new ApiAdmissionLimiter({ nowFn: () => now });
  for (let i = 0; i < 120; i += 1) {
    const decision = limiter.admit({
      className: i % 2 === 0 ? 'ADMIN_MONITORING' : 'STAFF_CATALOG',
      actorKey: 'ACTOR-SYNTH', ipKey: 'IP-SYNTH', isStaff: true,
    });
    expect(decision.allowed).toBe(true);
    decision.release();
  }
  expect(limiter.admit({ className: 'SNAPSHOT_EXPORT', actorKey: 'ACTOR-SYNTH', ipKey: 'IP-SYNTH', isStaff: true }))
    .toMatchObject({ allowed: false, reason: 'ACTOR_RATE_LIMITED', retryAfterSeconds: 60 });
  for (let i = 120; i < 2000; i += 1) {
    const decision = limiter.admit({
      className: i % 2 === 0 ? 'PROCTOR_MONITORING' : 'SNAPSHOT_EXPORT',
      actorKey: `ACTOR-${i}`, ipKey: 'IP-SYNTH', isStaff: true,
    });
    expect(decision.allowed).toBe(true);
    decision.release();
  }
  expect(limiter.admit({ className: 'STAFF_CATALOG', actorKey: 'ACTOR-OTHER', ipKey: 'IP-SYNTH', isStaff: true }))
    .toMatchObject({ allowed: false, reason: 'IP_RATE_LIMITED', retryAfterSeconds: 60 });
  expect(limiter.stats().totalInFlight).toBe(0);
  now = 60_000;
  const afterWindow = limiter.admit({ className: 'STAFF_CATALOG', actorKey: 'ACTOR-SYNTH', ipKey: 'IP-SYNTH', isStaff: true });
  expect(afterWindow.allowed).toBe(true);
  afterWindow.release();
});

it('caps export and proctor overload independently and reclaims a disconnected HTTP slot', async () => {
  const sessions = new Map<string, SessionBehavior>();
  const [admin] = makeHttpActors(sessions, 'ADMIN', 1);
  const [student] = makeHttpActors(sessions, 'SISWA', 1);
  const proctors = makeHttpActors(sessions, 'PENGAWAS', 17);
  let exportsEntered = 0;
  let snapshotsEntered = 0;
  let disconnected = 0;
  let releaseExports = () => {};
  let releaseSnapshots = () => {};
  const heldExports = new Promise<void>((resolve) => { releaseExports = resolve; });
  const heldSnapshots = new Promise<void>((resolve) => { releaseSnapshots = resolve; });
  const mock = createCountingMockPool(sessions, {
    async scope(room) { return { authorized: true, scope_key: String(room ?? 'ADMIN') }; },
    async snapshot() {
      snapshotsEntered += 1;
      await heldSnapshots;
      return { participants: [] };
    },
  });
  const app = buildApp({ config: UNIT_CFG, pool: mock.pool, mediaStore: null, logger: false, realtime: { notifications: false } });
  app.addHook('preHandler', async (request, reply) => {
    if (request.url.endsWith('/export-intent')) {
      exportsEntered += 1;
      await heldExports;
    }
    if (request.url.endsWith('/rpc_get_proctor_room_snapshot')) {
      reply.raw.once('close', () => { if (!reply.raw.writableFinished) disconnected += 1; });
    }
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const post = async (path: string, token: string, payload: object, signal?: AbortSignal) => {
    const response = await fetch(origin + path, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
    return { status: response.status, retry: response.headers.get('retry-after'), payload: await response.json() };
  };
  const rpc = (name: string, token: string, payload: object, signal?: AbortSignal) =>
    post('/api/database/rpc/' + name, token, payload, signal);
  const exportIntent = () => post('/api/admin/catalog/packages/PKG-SYNTH/export-intent', admin!.token, {});
  const snapshot = (token: string, room: number, signal?: AbortSignal) =>
    rpc('rpc_get_proctor_room_snapshot', token, { p_sesi_id: 'SYNTH', p_ruang_id: `ROOM-${room}` }, signal);
  const controller = new AbortController();
  const outstanding: Promise<unknown>[] = [];
  try {
    const exports = Array.from({ length: 14 }, exportIntent);
    outstanding.push(...exports);
    await expect.poll(() => exportsEntered).toBe(14);
    expect(await exportIntent()).toMatchObject({
      status: 429, retry: '2', payload: { admissionClass: 'SNAPSHOT_EXPORT', admissionReason: 'CONCURRENCY_SATURATED' },
    });

    const departed = snapshot(proctors[0]!.token, 0, controller.signal);
    const departing = expect(departed).rejects.toMatchObject({ name: 'AbortError' });
    const continuing = proctors.slice(1, 16).map(({ token }, i) => snapshot(token, i + 1));
    outstanding.push(departing, ...continuing);
    await expect.poll(() => snapshotsEntered).toBe(16);
    expect(await snapshot(proctors[16]!.token, 16)).toMatchObject({
      status: 429, retry: '2', payload: { admissionClass: 'PROCTOR_MONITORING', admissionReason: 'CONCURRENCY_SATURATED' },
    });
    expect((await rpc('rpc_get_admin_monitoring_snapshot', admin!.token, { p_sesi_id: 'SYNTH' })).status).toBe(200);
    expect((await rpc('rpc_save_answer_batch', student!.token, { p_attempt_id: UUID_3, p_answers: [] })).status).toBe(200);
    expect((await rpc('rpc_submit_exam_attempt', student!.token, { p_attempt_id: UUID_3 })).status).toBe(200);

    controller.abort();
    await departing;
    await expect.poll(() => disconnected).toBe(1);
    const replacement = snapshot(proctors[16]!.token, 16);
    outstanding.push(replacement);
    await expect.poll(() => snapshotsEntered).toBe(17);
    releaseSnapshots();
    const surviving = await Promise.all([...continuing, replacement]);
    expect(surviving.every(({ status }) => status === 200)).toBe(true);

    releaseExports();
    await Promise.all(exports);
    const nextExport = await exportIntent();
    expect(exportsEntered).toBe(15);
    expect(nextExport.status).not.toBe(429);
  } finally {
    controller.abort();
    releaseSnapshots();
    releaseExports();
    await Promise.allSettled(outstanding);
    await app.close();
  }
}, 15_000);
