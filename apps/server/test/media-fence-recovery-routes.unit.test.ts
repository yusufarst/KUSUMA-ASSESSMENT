import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { QueryResult, QueryResultRow } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { signAccessToken } from '../src/auth/jwt.js';
import type { ApprovedAppRole, AuthDbPool, AuthPoolClient } from '../src/auth/types.js';
import { validateEnv, type ServerConfig } from '../src/config/env.js';
import { DENIED_RPCS } from '../src/gateway/rpcRegistry.js';
import { LocalMediaStore } from '../src/media/localStore.js';

const UUID_ADM = '11111111-1111-4111-8111-111111111111';
const UUID_GRU = '22222222-2222-4222-8222-222222222222';
const UUID_SIS = '33333333-3333-4333-8333-333333333333';
const FENCE_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const FENCE_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';

function makeCfg(mediaRoot: string): ServerConfig {
  return validateEnv({
    NODE_ENV: 'test',
    MAS_SERVER_HOST: '127.0.0.1',
    MAS_SERVER_PORT: '3100',
    MAS_DB_HOST: '127.0.0.1',
    MAS_DB_PORT: '55432',
    MAS_DB_NAME: 'mas_v4_sl2_test_unit',
    MAS_DB_RUNTIME_USER: 'mas_app_runtime',
    MAS_DB_RUNTIME_PASSWORD: 'valid_strong_test_secret_value_123',
    MAS_MEDIA_ROOT: mediaRoot,
  });
}

function makePool(opts?: {
  initialFence?: boolean;
  denyTakeover?: boolean;
  failReconcileLookup?: boolean;
}) {
  let activeFence: string | null = opts?.initialFence === false ? null : FENCE_1;
  const auditEvents: Array<{ action: string; summary: Record<string, unknown> }> = [];
  const idemStore = new Map<string, Record<string, unknown>>();

  const pool: AuthDbPool = {
    totalCount: 2,
    idleCount: 2,
    waitingCount: 0,
    async connect(): Promise<AuthPoolClient> {
      return {
        on: () => undefined,
        off: () => undefined,
        release: () => undefined,
        async query<R extends QueryResultRow = QueryResultRow>(
          q: string | { text?: string },
          values?: unknown[]
        ): Promise<QueryResult<R>> {
          const sql = typeof q === 'string' ? q : String(q.text ?? '');
          const t = sql.trim();
          if (t === 'BEGIN' || t === 'COMMIT' || t === 'ROLLBACK' || t.startsWith('RESET ALL') || t.startsWith('SET LOCAL')) {
            return { command: t.split(' ')[0] ?? 'SET', rowCount: 0, oid: 0, fields: [], rows: [] };
          }
          if (sql.includes('VALIDATE_SESSION')) {
            const p = JSON.parse(String(values?.[0] ?? '{}')) as { user_id?: string; session_id?: string };
            const role: ApprovedAppRole =
              p.user_id === UUID_ADM ? 'ADMIN' : p.user_id === UUID_GRU ? 'GURU' : 'SISWA';
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [
                {
                  result: {
                    valid: true,
                    user_id: p.user_id,
                    session_id: p.session_id,
                    role,
                    linked_entity_id: role,
                    display_name: role,
                    must_change_password: false,
                    credential_state: 'ACTIVE',
                    is_teacher: role === 'GURU',
                    is_proctor: false,
                    assigned_mapel: [],
                    account_env: 'OFFICIAL',
                    auth_version: 1,
                    session_version: 1,
                    last_reauth_at: new Date().toISOString(),
                    device_id: 'd1',
                    client_type: 'WEB_BROWSER',
                  },
                } as unknown as R,
              ],
            };
          }
          if (sql.includes('rpc_get_media_maintenance_fence_status')) {
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [
                {
                  status: activeFence
                    ? {
                        active: true,
                        fence_id: activeFence,
                        actor_user_id: UUID_ADM,
                        actor_session_id: UUID_ADM,
                        actor_session_active: false,
                        owned_by_caller_session: false,
                        owned_by_caller_user: true,
                      }
                    : { active: false, fence_id: null },
                } as unknown as R,
              ],
            };
          }
          if (sql.includes('rpc_recover_media_maintenance_fence')) {
            const expected = String(values?.[0] ?? '');
            const allowTakeover = Boolean(values?.[2]);
            if (!activeFence) {
              return {
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
                rows: [{ recovery: { recovered: false, already_clear: true, expected_fence_id: expected } } as unknown as R],
              };
            }
            if (expected !== activeFence) {
              const err = Object.assign(new Error('ID penanda tidak cocok.'), { code: '55P03' });
              throw err;
            }
            if (opts?.denyTakeover && !allowTakeover) {
              const err = Object.assign(new Error('Pengambilalihan butuh konfirmasi.'), { code: '42501' });
              throw err;
            }
            activeFence = FENCE_2;
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [
                {
                  recovery: {
                    recovered: true,
                    already_clear: false,
                    mode: allowTakeover ? 'REVOKED_SESSION_TAKEOVER' : 'SAME_SESSION_RESUME',
                    previous_fence_id: expected,
                    active_fence_id: FENCE_2,
                    previous_actor_user_id: UUID_ADM,
                    previous_actor_session_id: UUID_ADM,
                  },
                } as unknown as R,
              ],
            };
          }
          if (sql.includes('rpc_claim_operational_action_idempotency')) {
            const key = `${values?.[0]}:${values?.[1]}`;
            const cached = idemStore.get(key);
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [{ res: cached ? { replay: true, response_summary: cached } : { replay: false } } as unknown as R],
            };
          }
          if (sql.includes('rpc_finalize_operational_action_idempotency')) {
            const key = `${values?.[0]}:${values?.[1]}`;
            idemStore.set(key, JSON.parse(String(values?.[4] ?? '{}')) as Record<string, unknown>);
            return { command: 'SELECT', rowCount: 1, oid: 0, fields: [], rows: [{ res: { ok: true } } as unknown as R] };
          }
          if (sql.includes('rpc_lock_exam_maintenance')) {
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [
                {
                  status: {
                    continuity_state: 'INACTIVE',
                    disruptive_ops_blocked: false,
                    active_in_progress_attempts: 0,
                    open_official_sessions: 0,
                    recent_active_heartbeats: 0,
                    server_now: new Date().toISOString(),
                  },
                } as unknown as R,
              ],
            };
          }
          if (sql.includes('rpc_sl5_media_reconcile_lookup')) {
            if (opts?.failReconcileLookup) {
              throw Object.assign(new Error('DB connection lost'), { code: '08006' });
            }
            return { command: 'SELECT', rowCount: 1, oid: 0, fields: [], rows: [{ result: { items: [] } } as unknown as R] };
          }
          if (sql.includes('rpc_record_operational_action_audit')) {
            auditEvents.push({
              action: String(values?.[0] ?? ''),
              summary: JSON.parse(String(values?.[9] ?? '{}')) as Record<string, unknown>,
            });
            return { command: 'SELECT', rowCount: 1, oid: 0, fields: [], rows: [{ res: { ok: true } } as unknown as R] };
          }
          if (sql.includes('rpc_finish_media_maintenance_fence')) {
            const targetFence = String(values?.[0] ?? '');
            const finished = activeFence === targetFence;
            if (finished) activeFence = null;
            return { command: 'SELECT', rowCount: 1, oid: 0, fields: [], rows: [{ finished } as unknown as R] };
          }
          return { command: 'SELECT', rowCount: 0, oid: 0, fields: [], rows: [] };
        },
      };
    },
  };

  return { pool, getFence: () => activeFence, auditEvents };
}

function makeToken(cfg: ServerConfig, role: ApprovedAppRole, uid: string): string {
  return signAccessToken(
    { userId: uid, sessionId: uid, sessionVersion: 1, authVersion: 1, appRole: role, accountEnv: 'OFFICIAL' },
    cfg.auth.jwtSecret,
    300
  );
}

describe('Rute inspeksi dan pemulihan penanda pemeliharaan media (/api/media/reconcile/fence|recover)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('menempatkan RPC pemulihan penanda pada DENIED_RPCS dan menolak akses non-Admin', async () => {
    expect(DENIED_RPCS.rpc_get_media_maintenance_fence_status?.category).toBe('SL5_MEDIA_ONLY');
    expect(DENIED_RPCS.rpc_recover_media_maintenance_fence?.category).toBe('SL5_MEDIA_ONLY');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mas-fence-route-'));
    dirs.push(root);
    const cfg = makeCfg(root);
    const { pool } = makePool();
    const app = buildApp({
      config: cfg,
      pool,
      mediaStore: new LocalMediaStore({ rootDir: root }),
      logger: false,
      realtime: { notifications: false },
    });
    try {
      expect((await app.inject({ method: 'GET', url: '/api/media/reconcile/fence' })).statusCode).toBe(401);
      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/api/media/reconcile/fence',
            headers: { authorization: `Bearer ${makeToken(cfg, 'GURU', UUID_GRU)}` },
          })
        ).statusCode
      ).toBe(403);
      const admGet = await app.inject({
        method: 'GET',
        url: '/api/media/reconcile/fence',
        headers: { authorization: `Bearer ${makeToken(cfg, 'ADMIN', UUID_ADM)}` },
      });
      expect(admGet.statusCode).toBe(200);
      expect(admGet.json()).toMatchObject({ ok: true, active: true, fence_id: FENCE_1 });

      const stuPost = await app.inject({
        method: 'POST',
        url: '/api/media/reconcile/recover',
        headers: { authorization: `Bearer ${makeToken(cfg, 'SISWA', UUID_SIS)}` },
        payload: { expected_fence_id: FENCE_1, reason: 'Uji ditolak untuk siswa' },
      });
      expect(stuPost.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('memvalidasi UUID, alasan, konfirmasi ACX, memulihkan penanda + audit, dan memelihara idempotensi', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mas-fence-recover-'));
    dirs.push(root);
    const cfg = makeCfg(root);
    const { pool, getFence, auditEvents } = makePool({ initialFence: true, denyTakeover: true });
    const app = buildApp({
      config: cfg,
      pool,
      mediaStore: new LocalMediaStore({ rootDir: root }),
      logger: false,
      realtime: { notifications: false },
    });
    const tok = makeToken(cfg, 'ADMIN', UUID_ADM);
    try {
      const badUuid = await app.inject({
        method: 'POST',
        url: '/api/media/reconcile/recover',
        headers: { authorization: `Bearer ${tok}`, 'x-action-confirmed': 'true', 'idempotency-key': 'k-bad' },
        payload: { expected_fence_id: 'not-uuid', reason: 'Alasan sah panjangnya' },
      });
      expect(badUuid.statusCode).toBe(400);

      const shortReason = await app.inject({
        method: 'POST',
        url: '/api/media/reconcile/recover',
        headers: { authorization: `Bearer ${tok}`, 'x-action-confirmed': 'true', 'idempotency-key': 'k-short' },
        payload: { expected_fence_id: FENCE_1, reason: 'pendek' },
      });
      expect(shortReason.statusCode).toBe(400);

      const noConfirm = await app.inject({
        method: 'POST',
        url: '/api/media/reconcile/recover',
        headers: { authorization: `Bearer ${tok}`, 'idempotency-key': 'k-noconfirm' },
        payload: { expected_fence_id: FENCE_1, reason: 'Alasan sah minimal sepuluh karakter', takeover_revoked_session: true },
      });
      expect(noConfirm.statusCode).toBe(428);

      const deniedTakeover = await app.inject({
        method: 'POST',
        url: '/api/media/reconcile/recover',
        headers: { authorization: `Bearer ${tok}`, 'x-action-confirmed': 'true', 'idempotency-key': 'k-notakeover' },
        payload: { expected_fence_id: FENCE_1, reason: 'Alasan sah minimal sepuluh karakter', takeover_revoked_session: false },
      });
      expect(deniedTakeover.statusCode).toBe(403);
      expect(getFence()).toBe(FENCE_1);

      const okRecover = await app.inject({
        method: 'POST',
        url: '/api/media/reconcile/recover',
        headers: { authorization: `Bearer ${tok}`, 'x-action-confirmed': 'true', 'idempotency-key': 'k-recover-1' },
        payload: { expected_fence_id: FENCE_1, reason: 'Pekerja media sebelumnya mati mendadak', takeover_revoked_session: true },
      });
      expect(okRecover.statusCode).toBe(200);
      expect(okRecover.json()).toMatchObject({
        ok: true,
        recovered: true,
        alreadyClear: false,
        mode: 'REVOKED_SESSION_TAKEOVER',
        previousFenceId: FENCE_1,
        activeFenceId: FENCE_2,
      });
      expect(getFence()).toBeNull();
      expect(auditEvents).toHaveLength(1);
      expect(auditEvents[0]?.action).toBe('MEDIA_RECONCILE_RECOVER');

      const replay = await app.inject({
        method: 'POST',
        url: '/api/media/reconcile/recover',
        headers: { authorization: `Bearer ${tok}`, 'x-action-confirmed': 'true', 'idempotency-key': 'k-recover-1' },
        payload: { expected_fence_id: FENCE_1, reason: 'Pekerja media sebelumnya mati mendadak', takeover_revoked_session: true },
      });
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toMatchObject({ idempotentReplay: true, recovered: true, activeFenceId: FENCE_2 });
    } finally {
      await app.close();
    }
  });

  it('mempertahankan penanda terotasi jika lookup rekonsiliasi gagal di tengah jalan', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mas-fence-fail-'));
    dirs.push(root);
    const cfg = makeCfg(root);
    const { pool, getFence } = makePool({ initialFence: true, failReconcileLookup: true });
    const store = new LocalMediaStore({ rootDir: root, reconcileGraceMs: 0 });
    await store.init();
    const journalEntry = store.newJournalEntry({
      intentId: store.newIntentId(),
      kind: 'RETIRE',
      state: 'RETIRE_COMMIT_AMBIGUOUS',
      objectKey: 'packages/PK1/SOAL1/00000000-0000-4000-8000-000000000001-img.png',
      actorUserId: UUID_ADM,
    });
    await store.writeJournal(journalEntry);
    const app = buildApp({
      config: cfg,
      pool,
      mediaStore: store,
      logger: false,
      realtime: { notifications: false },
    });
    const tok = makeToken(cfg, 'ADMIN', UUID_ADM);
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/media/reconcile/recover',
        headers: { authorization: `Bearer ${tok}`, 'x-action-confirmed': 'true', 'idempotency-key': 'k-fail-1' },
        payload: { expected_fence_id: FENCE_1, reason: 'Simulasi putus DB di tengah pemulihan', takeover_revoked_session: true },
      });
      expect(res.statusCode).toBe(503);
      expect(getFence()).toBe(FENCE_2);
    } finally {
      await app.close();
    }
  });
});
