import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { signAccessToken } from '../src/auth/jwt.js';
import { PLAN_PRESERVING_SESSION_HYGIENE_SQL } from '../src/auth/internalAuthDb.js';
import { createAuthService } from '../src/auth/service.js';
import type { AuthDbPool } from '../src/auth/types.js';
import {
  APPROVED_MIGRATION_MANIFEST,
  HISTORICAL_SL9_L37_BASELINE_COUNT,
  PRODUCTION_MIGRATION_MANIFEST,
  SL9_L37_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL,
  SL9_L37_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL,
  assertProductionManifestContract,
  assertSl9L35BaselinePinned,
  assertSl9L36BaselinePinned,
  assertSl9L37BaselinePinned,
  computeLedgerPrefixDigest,
} from '../src/db/migrationManifest.js';
import type { ServerConfig } from '../src/config/env.js';
import { registerGatewayRoutes } from '../src/gateway/routes.js';

const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
const MIG18 = '0018_sl9_proctor_snapshot_and_autosave_perf.sql';
const sql18Path = path.join(serverRoot, 'db/standalone-migrations', MIG18);
const sql18Buf = fs.readFileSync(sql18Path);
const sql18 = sql18Buf.toString('utf8');
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

function makeTestConfig(): ServerConfig {
  return {
    nodeEnv: 'production',
    host: '127.0.0.1',
    port: 3310,
    trustProxy: false,
    corsAllowedOrigins: ['https://assessment.example.invalid'],
    database: {
      host: '127.0.0.1',
      port: 55432,
      name: 'mas_v4_sl2_test_run_000001',
      user: 'mas_app_runtime',
      password: 'test-password',
      sslMode: 'disable',
      poolMax: 10,
      idleTimeoutMs: 10000,
      connectionTimeoutMs: 5000,
    },
    auth: {
      jwtSecret: 'test-jwt-secret-minimum-32-chars-ok',
      accessTtlSeconds: 900,
      refreshTtlSeconds: 86400,
      minAuthResponseMs: 0,
      reauthWindowSeconds: 300,
      passwordMaxConcurrency: 2,
      cookieTransport: false,
      cookieSecure: true,
      cookieSameSite: 'lax',
      csrfHeaderName: 'x-csrf-token',
    },
    media: {
      storageMode: 'DISABLED',
      maxBytes: 5 * 1024 * 1024,
      localRootDir: undefined,
    },
    realtime: {
      enabled: false,
    },
  } as unknown as ServerConfig;
}

describe('SL9 ledger 38 (L38P) - compact CTE proctor snapshot and single-tx gateway RPC/REST GET', () => {
  it('appends step 38 without modifying immutable steps 1..37 (L37P-R2 baseline)', () => {
    expect(APPROVED_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(38);
    expect(PRODUCTION_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(38);
    expect(HISTORICAL_SL9_L37_BASELINE_COUNT).toBe(37);

    assertSl9L35BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    assertSl9L36BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    assertSl9L37BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    assertProductionManifestContract(PRODUCTION_MIGRATION_MANIFEST);

    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 37, 'SQL_STRING_AGG')).toBe(
      SL9_L37_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL
    );
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 37, 'PSQL_TERMINAL_NEWLINE')).toBe(
      SL9_L37_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL
    );

    const step38 = APPROVED_MIGRATION_MANIFEST[37]!;
    expect(step38).toMatchObject({
      seqNo: 38,
      migrationName: MIG18,
      sourceCategory: 'STANDALONE_POST_HARDENING',
      executionRole: 'mas_migrator',
      approvalClassification: 'APPROVED_STANDALONE',
    });
    expect(sql18Buf.includes(0x0d)).toBe(false);
    expect(Array.from(sql18Buf).every((byte) => byte === 0x09 || byte === 0x0a || (byte >= 0x20 && byte <= 0x7e))).toBe(true);
    expect(sql18Buf.length).toBe(step38.byteSize);
    expect(sha(sql18Buf)).toBe(step38.sha256);
    expect(PRODUCTION_MIGRATION_MANIFEST[37]).toBe(step38);
  });

  it('rejects any edit or truncation of the accepted 37-step L37P-R2 prefix', () => {
    for (const idx of [0, 22, 34, 35, 36]) {
      const tampered = APPROVED_MIGRATION_MANIFEST.map((m, i) =>
        i === idx ? { ...m, sha256: '0'.repeat(64) } : m
      );
      expect(() => assertSl9L37BaselinePinned(tampered), `step ${idx + 1}`).toThrow(
        expect.objectContaining({ code: 'HISTORICAL_BASELINE_MODIFIED' })
      );
    }
    expect(() =>
      assertSl9L37BaselinePinned(APPROVED_MIGRATION_MANIFEST.slice(0, 36))
    ).toThrow(expect.objectContaining({ code: 'HISTORICAL_BASELINE_TRUNCATED' }));
  });

  it('step 38 SQL uses transactional non-destructive DDL, 3 M38 indexes, single-pass CTEs, and strict SECURITY DEFINER grants', () => {
    const code = sql18.replace(/^--.*$/gm, '');
    expect(code).not.toMatch(/\b(BEGIN|COMMIT|ROLLBACK)\s*;/i);
    expect(code).not.toMatch(/\b(COMMIT|ROLLBACK|SAVEPOINT|START\s+TRANSACTION)\b/i);
    expect(code).not.toMatch(/\b(CONCURRENTLY|DROP\s+TABLE|TRUNCATE|DELETE\s+FROM|GRANT\s+ALL)\b/i);

    expect(code).toContain('idx_m38_exam_results_official_sesi_ruang_active');
    expect(code).toContain('idx_m38_violation_logs_sesi_ruang_created');
    expect(code).toContain('idx_m38_exam_attempts_official_sesi_ruang_siswa');

    expect(code).toContain('WITH ep_room AS MATERIALIZED');
    expect(code).toContain('jsonb_strip_nulls');
    expect(code).toContain('PERFORM public.assert_official_jwt_env();');
    expect(code).toContain('REVOKE ALL ON FUNCTION public.rpc_get_proctor_room_snapshot(TEXT, TEXT)');
    expect(code).toContain('REVOKE ALL ON FUNCTION public.rpc_save_answer_batch(UUID, JSONB, BOOLEAN)');
    expect(code).toContain('FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;');
  });

  it('executes single-tx VALIDATE_SESSION + RPC on allowed student/read-only RPCs and REST GET while preserving security boundaries', async () => {
    const cfg = makeTestConfig();
    const userId = '11111111-1111-4111-8111-111111111111';
    const sessionId = '22222222-2222-4222-8222-222222222222';
    let poolConnectCalls = 0;
    let validateSessionCalls = 0;
    let sessionValid = true;
    const executedSql: string[] = [];

    const pool: AuthDbPool = {
      async connect() {
        poolConnectCalls += 1;
        return {
          async query(q: string | { text?: string }) {
            const sqlText = typeof q === 'string' ? q : String(q?.text ?? '');
            executedSql.push(sqlText);
            if (sqlText === 'BEGIN') return { rows: [], command: 'BEGIN' } as never;
            if (sqlText === 'COMMIT') return { rows: [], command: 'COMMIT' } as never;
            if (sqlText === 'ROLLBACK') return { rows: [], command: 'ROLLBACK' } as never;
            if (sqlText === 'DISCARD ALL' || sqlText === PLAN_PRESERVING_SESSION_HYGIENE_SQL) return { rows: [], command: 'DISCARD' } as never;
            if (sqlText.startsWith('SET LOCAL ')) return { rows: [], command: 'SET' } as never;
            if (sqlText.includes('set_config(')) return { rows: [{}], command: 'SELECT' } as never;
            if (sqlText.includes('VALIDATE_SESSION')) {
              validateSessionCalls += 1;
              return {
                rows: [
                  {
                    result: sessionValid
                      ? {
                          valid: true,
                          user_id: userId,
                          session_id: sessionId,
                          role: 'SISWA',
                          linked_entity_id: 'SIS-001',
                          display_name: 'Siswa Test',
                          must_change_password: false,
                          credential_state: 'ACTIVE',
                          is_teacher: false,
                          is_proctor: false,
                          assigned_mapel: [],
                          account_env: 'OFFICIAL',
                          auth_version: 1,
                          session_version: 1,
                          last_reauth_at: null,
                          device_id: 'dev-1',
                          client_type: 'WEB_BROWSER',
                        }
                      : { valid: false, code: 'SESSION_FENCED_OR_REVOKED' },
                  },
                ],
                command: 'SELECT',
              } as never;
            }
            if (sqlText.includes('public.rpc_save_answer_batch')) {
              return {
                rows: [{ result: { saved: true, upserted_count: 1, highest_revision: 2 } }],
                command: 'SELECT',
              } as never;
            }
            if (sqlText.includes('FROM public."school_settings"')) {
              return {
                rows: [{ key: 'nama_sekolah', value: 'SMA N 1 Mlati' }],
                command: 'SELECT',
              } as never;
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
    const app = Fastify();
    registerGatewayRoutes(app, { config: cfg, pool, authService });
    await app.ready();

    const studentJwt = signAccessToken(
      {
        userId,
        sessionId,
        sessionVersion: 1,
        authVersion: 1,
        appRole: 'SISWA',
        accountEnv: 'OFFICIAL',
      },
      cfg.auth.jwtSecret,
      900
    );

    const saveRes = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_save_answer_batch',
      headers: { authorization: `Bearer ${studentJwt}` },
      payload: {
        p_attempt_id: '33333333-3333-4333-8333-333333333333',
        p_answers: [{ id_soal: 'Q1', answer_json: { type: 'PG', value: 'A' }, revision: 1 }],
      },
    });
    expect(saveRes.statusCode).toBe(200);
    expect(poolConnectCalls).toBe(1);
    expect(validateSessionCalls).toBe(1);
    expect(executedSql).toContain(PLAN_PRESERVING_SESSION_HYGIENE_SQL);

    poolConnectCalls = 0;
    validateSessionCalls = 0;
    const restRes = await app.inject({
      method: 'GET',
      url: '/api/database/records/school_settings?select=key,value',
      headers: { authorization: `Bearer ${studentJwt}` },
    });
    expect(restRes.statusCode).toBe(200);
    expect(poolConnectCalls).toBe(1);
    expect(validateSessionCalls).toBe(1);

    // Simulation JWT must fail closed 403 without touching DB
    poolConnectCalls = 0;
    const simJwt = signAccessToken(
      {
        userId,
        sessionId,
        sessionVersion: 1,
        authVersion: 1,
        appRole: 'SISWA',
        accountEnv: 'SIMULATION',
      },
      cfg.auth.jwtSecret,
      900
    );
    const simRes = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_save_answer_batch',
      headers: { authorization: `Bearer ${simJwt}` },
      payload: {
        p_attempt_id: '33333333-3333-4333-8333-333333333333',
        p_answers: [],
      },
    });
    expect(simRes.statusCode).toBe(403);
    expect(poolConnectCalls).toBe(0);

    // Revoked session in DB still returns 401 inside single transaction
    sessionValid = false;
    const revokedRes = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_save_answer_batch',
      headers: { authorization: `Bearer ${studentJwt}` },
      payload: {
        p_attempt_id: '33333333-3333-4333-8333-333333333333',
        p_answers: [],
      },
    });
    expect(revokedRes.statusCode).toBe(401);

    await app.close();
  });
});
