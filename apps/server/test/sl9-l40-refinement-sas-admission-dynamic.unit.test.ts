import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { signAccessToken } from '../src/auth/jwt.js';
import { PLAN_PRESERVING_SESSION_HYGIENE_SQL } from '../src/auth/internalAuthDb.js';
import { createAuthService } from '../src/auth/service.js';
import type { AuthDbPool } from '../src/auth/types.js';
import { validateEnv, type ServerConfig } from '../src/config/env.js';
import {
  APPROVED_MIGRATION_MANIFEST,
  HISTORICAL_SL9_L39_BASELINE_COUNT,
  PRODUCTION_MIGRATION_MANIFEST,
  SL9_L39_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL,
  SL9_L39_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL,
  assertProductionManifestContract,
  assertSl9L39BaselinePinned,
  computeLedgerPrefixDigest,
} from '../src/db/migrationManifest.js';
import { RPC_REGISTRY } from '../src/gateway/rpcRegistry.js';
import { EntryTokenRateLimiter, sharedEntryTokenRateLimiter } from '../src/security/entryTokenRateLimit.js';

const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
const MIG20 = '0020_sl9_refinement_student_sas_admission_and_dynamic_ops.sql';
const sql20Path = path.join(serverRoot, 'db/standalone-migrations', MIG20);
const sql20Buf = fs.readFileSync(sql20Path);
const sql20 = sql20Buf.toString('utf8');
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

function makeTestConfig(): ServerConfig {
  return validateEnv({
    NODE_ENV: 'test',
    MAS_SERVER_HOST: '127.0.0.1',
    MAS_SERVER_PORT: '3310',
    MAS_DB_HOST: '127.0.0.1',
    MAS_DB_PORT: '55432',
    MAS_DB_NAME: 'mas_v4_sl2_test_run_000001',
    MAS_DB_RUNTIME_USER: 'mas_app_runtime',
    MAS_DB_RUNTIME_PASSWORD: `rt_${crypto.randomBytes(24).toString('hex')}`,
    MAS_JWT_SECRET: `jwt_${crypto.randomBytes(32).toString('base64url')}`,
    MAS_COOKIE_SECRET: `ck_${crypto.randomBytes(32).toString('base64url')}`,
    MAS_BOOTSTRAP_SECRET: 'DISABLED',
    MAS_MEDIA_STORAGE_MODE: 'DISABLED',
    MAS_REALTIME_ENABLED: 'false',
  });
}

describe('SL9 ledger 40 (L40P) - student-only SAS, multi-session staff, decoupled resume & dynamic ops', () => {
  it('appends step 40 while pinning immutable 39-step L39P baseline and maintaining strict ASCII/LF hygiene', () => {
    expect(APPROVED_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(40);
    expect(PRODUCTION_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(40);
    expect(HISTORICAL_SL9_L39_BASELINE_COUNT).toBe(39);

    assertSl9L39BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    assertProductionManifestContract(PRODUCTION_MIGRATION_MANIFEST);

    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 39, 'SQL_STRING_AGG')).toBe(
      SL9_L39_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL
    );
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 39, 'PSQL_TERMINAL_NEWLINE')).toBe(
      SL9_L39_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL
    );

    const step40 = APPROVED_MIGRATION_MANIFEST[39]!;
    expect(step40).toMatchObject({
      seqNo: 40,
      migrationName: MIG20,
      sourceCategory: 'STANDALONE_POST_HARDENING',
      executionRole: 'mas_migrator',
      approvalClassification: 'APPROVED_STANDALONE',
    });
    expect(sql20Buf.includes(0x0d)).toBe(false);
    expect(Array.from(sql20Buf).every((byte) => byte === 0x09 || byte === 0x0a || (byte >= 0x20 && byte <= 0x7e))).toBe(true);
    expect(sql20Buf.length).toBe(step40.byteSize);
    expect(sha(sql20Buf)).toBe(step40.sha256);
    expect(PRODUCTION_MIGRATION_MANIFEST[39]).toBe(step40);

    for (const idx of [0, 22, 37, 38]) {
      const tampered = APPROVED_MIGRATION_MANIFEST.map((m, i) => (i === idx ? { ...m, sha256: '0'.repeat(64) } : m));
      expect(() => assertSl9L39BaselinePinned(tampered)).toThrow(expect.objectContaining({ code: 'HISTORICAL_BASELINE_MODIFIED' }));
    }
    expect(() => assertSl9L39BaselinePinned(APPROVED_MIGRATION_MANIFEST.slice(0, 38))).toThrow(
      expect.objectContaining({ code: 'HISTORICAL_BASELINE_TRUNCATED' })
    );
  });

  it('0020 enforces student-only SAS, session-scoped role switches, decoupled resume without touching 0013 deadline_at, motto & 8 Admin RPCs', () => {
    const code = sql20.replace(/^--.*$/gm, '');
    expect(code).not.toMatch(/\b(CONCURRENTLY|DROP\s+TABLE|TRUNCATE|DELETE\s+FROM|GRANT\s+ALL)\b/i);
    expect(code).not.toMatch(/\b(COMMIT|ROLLBACK|SAVEPOINT|START\s+TRANSACTION)\b/i);
    expect(code).not.toContain('CREATE OR REPLACE FUNCTION public.rpc_start_official_exam(');
    expect(code).toContain('DROP INDEX IF EXISTS auth.uq_auth_sessions_single_active_per_user;');
    expect(code).toContain("WHERE status = 'ACTIVE' AND app_role = 'SISWA'");
    expect(code).toContain('TRANSFER_ONLY_FOR_STUDENT');
    expect(code).toContain('SET app_role = v_target_role, session_version = session_version + 1');
    expect(code).not.toMatch(/UPDATE public\.user_roles\s+SET role = v_target_role/);
    expect(code).toContain("Berakhlak Mulia, Unggul dalam Prestasi, dan Berdaya Juang Tinggi");
    expect(code).toContain('CREATE OR REPLACE FUNCTION public.rpc_resume_official_exam(');
    expect(code).toContain('CREATE OR REPLACE FUNCTION public.rpc_admin_create_exam_period(');
    expect(code).toContain('CREATE OR REPLACE FUNCTION public.rpc_admin_update_exam_period(');
    expect(code).toContain('CREATE OR REPLACE FUNCTION public.rpc_admin_create_physical_room(');
    expect(code).toContain('CREATE OR REPLACE FUNCTION public.rpc_admin_set_physical_room_status(');
    expect(code).toContain('CREATE OR REPLACE FUNCTION public.rpc_admin_create_placement_group(');
    expect(code).toContain('CREATE OR REPLACE FUNCTION public.rpc_admin_rotate_session_token(');
    expect(code).toContain('CREATE OR REPLACE FUNCTION public.rpc_admin_set_session_status(');
    expect(code).toContain('CREATE OR REPLACE FUNCTION public.rpc_admin_assign_physical_room_proctor(');
    expect(code).toContain('public.current_app_role()');
  });

  it('registers all 8 Admin CRUD RPCs and rpc_resume_official_exam in static RPC registry', () => {
    const expectedAdminRpcs = [
      'rpc_admin_create_exam_period',
      'rpc_admin_update_exam_period',
      'rpc_admin_create_physical_room',
      'rpc_admin_set_physical_room_status',
      'rpc_admin_create_placement_group',
      'rpc_admin_rotate_session_token',
      'rpc_admin_set_session_status',
      'rpc_admin_assign_physical_room_proctor',
    ];
    for (const fnName of expectedAdminRpcs) {
      expect(RPC_REGISTRY[fnName]).toBeDefined();
      expect(RPC_REGISTRY[fnName]?.allowedRoles).toEqual(['ADMIN']);
      expect(RPC_REGISTRY[fnName]?.isMutation).toBe(true);
    }
    expect(RPC_REGISTRY.rpc_resume_official_exam?.allowedRoles).toEqual(['SISWA']);
    expect(() =>
      RPC_REGISTRY.rpc_start_official_exam!.paramsSchema.parse({
        p_sesi_id: 'Sesi1',
        p_paket_id: 'PKT1',
        p_session_token: '',
      })
    ).toThrow();
    expect(() =>
      RPC_REGISTRY.rpc_resume_official_exam!.paramsSchema.parse({
        p_sesi_id: 'Sesi1',
        p_paket_id: 'PKT1',
        p_continuity_nonce: 'nonce-123',
      })
    ).not.toThrow();
  });

  it('exposes multi-session staff role lists in public auth config and enforces entry-token rate limiter + 409 PATCH OCC', async () => {
    const limiter = new EntryTokenRateLimiter({ maxFailures: 3, windowMs: 60_000, cooldownMs: 120_000 });
    expect(limiter.check('u1', '127.0.0.1').allowed).toBe(true);
    expect(limiter.recordFailure('u1', '127.0.0.1').allowed).toBe(true);
    expect(limiter.recordFailure('u1', '127.0.0.1').allowed).toBe(true);
    expect(limiter.recordFailure('u1', '127.0.0.1').allowed).toBe(false);
    expect(limiter.check('u1', '127.0.0.1').allowed).toBe(false);
    limiter.clear('u1', '127.0.0.1');
    expect(limiter.check('u1', '127.0.0.1').allowed).toBe(true);

    sharedEntryTokenRateLimiter.resetAll();
    const cfg = makeTestConfig();
    const adminUid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const adminSid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const stuUid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const stuSid = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

    const pool: AuthDbPool = {
      async connect() {
        let activeCtxUserId = '';
        return {
          async query(q: string | { text?: string; values?: unknown[] }, values?: unknown[]) {
            const sqlText = typeof q === 'string' ? q : String(q?.text ?? '');
            const params = Array.isArray(values)
              ? values
              : typeof q === 'object' && Array.isArray(q.values)
                ? q.values
                : [];
            if (sqlText.includes("set_config('request.jwt.claims'")) {
              const parsed = JSON.parse(String(params[0] ?? '{}')) as { sub?: string };
              activeCtxUserId = parsed.sub ?? '';
              return { rows: [], command: 'SELECT' } as never;
            }
            if (/^(BEGIN|COMMIT|ROLLBACK|SET|RESET|DISCARD)\b/i.test(sqlText.trim()) || sqlText === PLAN_PRESERVING_SESSION_HYGIENE_SQL || sqlText.includes('set_config(')) {
              const cmd = sqlText.trim().toUpperCase().replace(/;$/, '').split(/\s+/)[0] || 'SELECT';
              return { rows: [], command: cmd } as never;
            }
            if (sqlText.includes('auth.rpc_internal_verify_session_and_credentials')) {
              const p = JSON.parse(String(params[0] ?? '{}')) as { user_id?: string };
              const ctxId = p.user_id || activeCtxUserId;
              const isAdmin = ctxId === adminUid;
              return {
                rows: [{
                  result: {
                    valid: true,
                    user_id: isAdmin ? adminUid : stuUid,
                    session_id: isAdmin ? adminSid : stuSid,
                    role: isAdmin ? 'ADMIN' : 'SISWA',
                    linked_entity_id: isAdmin ? 'admin' : 'SIS-1',
                    display_name: isAdmin ? 'Administrator' : 'Siswa Uji',
                    must_change_password: false,
                    credential_state: 'ACTIVE',
                    is_teacher: false,
                    is_proctor: false,
                    assigned_mapel: [],
                    account_env: 'OFFICIAL',
                    auth_version: 1,
                    session_version: 1,
                    last_reauth_at: new Date().toISOString(),
                    device_id: 'dev-1',
                    client_type: 'WEB_BROWSER',
                  },
                }],
              } as never;
            }
            if (sqlText.includes('public.rpc_get_exam_continuity_status')) {
              return {
                rows: [{
                  status: {
                    continuity_state: 'INACTIVE',
                    disruptive_ops_blocked: false,
                    active_in_progress_attempts: 0,
                    open_official_sessions: 0,
                    recent_active_heartbeats: 0,
                    server_now: '2026-11-29T10:00:00.000Z',
                  },
                  result: { continuity_state: 'INACTIVE', disruptive_ops_blocked: false },
                }],
              } as never;
            }
            if (sqlText.includes('public.rpc_claim_operational_action_idempotency')) {
              return { rows: [{ res: { claimed: true, replay: false, conflict: false } }] } as never;
            }
            if (sqlText.includes('public.rpc_finalize_operational_action_idempotency')) {
              return { rows: [{ res: { finalized: true } }] } as never;
            }
            if (sqlText.includes('rpc_record_operational_action_audit')) {
              return { rows: [{ res: { recorded: true, audit_id: crypto.randomUUID() } }] } as never;
            }
            if (sqlText.includes('UPDATE public."school_settings"')) {
              return { rows: [], rowCount: 0, command: 'UPDATE' } as never;
            }
            if (sqlText.includes('SELECT 1 AS hit FROM public."school_settings"')) {
              return { rows: [{ hit: 1 }], rowCount: 1, command: 'SELECT' } as never;
            }
            if (sqlText.includes('public.rpc_resolve_student_session_token')) {
              return { rows: [{ result: { authorized: false, reason: 'INVALID_TOKEN' } }] } as never;
            }
            return { rows: [], command: 'SELECT' } as never;
          },
          release() {},
          on() { return this; },
          off() { return this; },
        };
      },
    };

    const authService = createAuthService({ config: cfg, pool });
    const app = buildApp({
      config: cfg,
      pool,
      authService,
      readinessProbe: async () => ({ ready: true }),
      logger: false,
      mediaStore: null,
    });
    expect(authService.getPublicConfig()).toMatchObject({
      singleActiveSessionRoles: ['SISWA'],
      multiSessionRoles: ['ADMIN', 'GURU', 'PENGAWAS'],
    });

    const admToken = signAccessToken(
      { userId: adminUid, sessionId: adminSid, sessionVersion: 1, authVersion: 1, appRole: 'ADMIN', accountEnv: 'OFFICIAL' },
      cfg.auth.jwtSecret,
      900
    );
    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/api/database/records/school_settings?key=eq.school_motto',
      headers: {
        authorization: `Bearer ${admToken}`,
        'x-action-confirmed': 'true',
        'idempotency-key': crypto.randomUUID(),
        'x-expected-updated-at': '2026-12-01T00:00:00.000Z',
      },
      payload: { value: 'New Motto' },
    });
    expect(patchRes.statusCode, JSON.stringify(patchRes.json())).toBe(409);
    expect(patchRes.json().error).toBe('CONCURRENCY_CONFLICT');

    const stuToken = signAccessToken(
      { userId: stuUid, sessionId: stuSid, sessionVersion: 1, authVersion: 1, appRole: 'SISWA', accountEnv: 'OFFICIAL' },
      cfg.auth.jwtSecret,
      900
    );
    let lastStatus = 200;
    for (let i = 0; i < 10; i += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_resolve_student_session_token',
        headers: { authorization: `Bearer ${stuToken}` },
        payload: { p_session_token: `WRONG-${i}` },
      });
      lastStatus = res.statusCode;
    }
    expect(lastStatus).toBe(429);
    sharedEntryTokenRateLimiter.resetAll();
    await app.close();
  });
});
