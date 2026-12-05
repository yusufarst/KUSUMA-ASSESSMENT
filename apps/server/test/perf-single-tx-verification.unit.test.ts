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

function createCountingMockPool(sessions: Map<string, SessionBehavior>) {
  let connectCount = 0;
  let beginCount = 0;
  let commitCount = 0;
  const queries: string[] = [];

  const pool: AuthDbPool = {
    totalCount: 4,
    idleCount: 3,
    waitingCount: 0,
    async connect(): Promise<AuthPoolClient> {
      connectCount += 1;
      return {
        on: () => undefined,
        off: () => undefined,
        release: () => undefined,
        async query<R extends QueryResultRow = QueryResultRow>(
          q: string | { text?: string },
          values?: unknown[]
        ): Promise<QueryResult<R>> {
          const sql = typeof q === 'string' ? q : String(q.text ?? '');
          queries.push(sql.trim());
          if (sql.trim() === 'BEGIN') {
            beginCount += 1;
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
    },
    counts: () => ({ connectCount, beginCount, commitCount, queries: [...queries] }),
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
