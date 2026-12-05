import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import {
  PLAN_PRESERVING_SESSION_HYGIENE_SQL,
  withVerifiedSessionDbContext,
} from '../src/auth/internalAuthDb.js';
import { signAccessToken } from '../src/auth/jwt.js';
import { createAuthService } from '../src/auth/service.js';
import type { AuthDbPool } from '../src/auth/types.js';
import { validateEnv, type ServerConfig } from '../src/config/env.js';
import {
  APPROVED_MIGRATION_MANIFEST,
  HISTORICAL_SL9_L38_BASELINE_COUNT,
  PRODUCTION_MIGRATION_MANIFEST,
  SL9_L38_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL,
  SL9_L38_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL,
  assertProductionManifestContract,
  assertSl9L35BaselinePinned,
  assertSl9L36BaselinePinned,
  assertSl9L37BaselinePinned,
  assertSl9L38BaselinePinned,
  computeLedgerPrefixDigest,
} from '../src/db/migrationManifest.js';
import { registerGatewayRoutes } from '../src/gateway/routes.js';

const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');
const MIG19 = '0019_sl9_proctor_snapshot_and_scale_perf.sql';
const sql19Path = path.join(serverRoot, 'db/standalone-migrations', MIG19);
const sql19Buf = fs.readFileSync(sql19Path);
const sql19 = sql19Buf.toString('utf8');
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

function makeConfig(): ServerConfig {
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
      poolMax: 24,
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

describe('SL9 ledger 39 (L39P) - covering indexes, OR-join elimination, plan-preserving hygiene & scale config', () => {
  it('appends step 39 without modifying immutable steps 1..38', () => {
    expect(APPROVED_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(39);
    expect(PRODUCTION_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(39);
    expect(HISTORICAL_SL9_L38_BASELINE_COUNT).toBe(38);

    assertSl9L35BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    assertSl9L36BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    assertSl9L37BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    assertSl9L38BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    assertProductionManifestContract(PRODUCTION_MIGRATION_MANIFEST);

    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 38, 'SQL_STRING_AGG')).toBe(
      SL9_L38_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL
    );
    expect(computeLedgerPrefixDigest(APPROVED_MIGRATION_MANIFEST, 38, 'PSQL_TERMINAL_NEWLINE')).toBe(
      SL9_L38_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL
    );

    const step39 = APPROVED_MIGRATION_MANIFEST[38]!;
    expect(step39).toMatchObject({
      seqNo: 39,
      migrationName: MIG19,
      sourceCategory: 'STANDALONE_POST_HARDENING',
      executionRole: 'mas_migrator',
      approvalClassification: 'APPROVED_STANDALONE',
    });
    expect(sql19Buf.includes(0x0d)).toBe(false);
    expect(Array.from(sql19Buf).every((byte) => byte === 0x09 || byte === 0x0a || (byte >= 0x20 && byte <= 0x7e))).toBe(true);
    expect(sql19Buf.length).toBe(step39.byteSize);
    expect(sha(sql19Buf)).toBe(step39.sha256);
    expect(PRODUCTION_MIGRATION_MANIFEST[38]).toBe(step39);
  });

  it('rejects any edit or truncation of the accepted 38-step L38P prefix', () => {
    for (const idx of [0, 22, 34, 35, 36, 37]) {
      const tampered = APPROVED_MIGRATION_MANIFEST.map((m, i) =>
        i === idx ? { ...m, sha256: '0'.repeat(64) } : m
      );
      expect(() => assertSl9L38BaselinePinned(tampered), `step ${idx + 1}`).toThrow(
        expect.objectContaining({ code: 'HISTORICAL_BASELINE_MODIFIED' })
      );
    }
    expect(() =>
      assertSl9L38BaselinePinned(APPROVED_MIGRATION_MANIFEST.slice(0, 37))
    ).toThrow(expect.objectContaining({ code: 'HISTORICAL_BASELINE_TRUNCATED' }));
  });

  it('step 39 SQL creates 4 covering indexes, removes OR joins, sets jit=off, and preserves snapshot contract', () => {
    const code = sql19.replace(/^--.*$/gm, '');
    expect(code).not.toMatch(/\b(BEGIN|COMMIT|ROLLBACK)\s*;/i);
    expect(code).not.toMatch(/\b(COMMIT|ROLLBACK|SAVEPOINT|START\s+TRANSACTION)\b/i);
    expect(code).not.toMatch(/\b(CONCURRENTLY|DROP\s+TABLE|TRUNCATE|DELETE\s+FROM|GRANT\s+ALL)\b/i);

    expect(code).toContain('idx_m39_exam_participants_sesi_ruang_active_cov');
    expect(code).toContain('idx_m39_exam_attempts_official_sesi_ruang_cov');
    expect(code).toContain('idx_m39_proctor_assign_pengawas_sesi_cov');
    expect(code).toContain('idx_m39_rooms_phys_period_active_cov');

    // No OR-join between r1 and r2 in room expansion CTEs
    const assignedBlock = code.match(/WITH assigned_rooms AS MATERIALIZED[\s\S]*?INTO v_proctor_all_rooms/)?.[0] ?? '';
    const selectedBlock = code.match(/WITH selected_room AS MATERIALIZED[\s\S]*?INTO v_target_rooms/)?.[0] ?? '';
    expect(assignedBlock).toContain('expanded_proctor_rooms');
    expect(selectedBlock).toContain('target_room_union');
    expect(assignedBlock).not.toMatch(/\bOR\b/i);
    expect(selectedBlock).not.toMatch(/\bOR\b/i);
    expect(code).toContain('WITH assigned_rooms AS MATERIALIZED');
    expect(code).toContain('WITH selected_room AS MATERIALIZED');
    expect(code).toContain('SET jit = off');
    expect(code).toContain('ALTER FUNCTION public.rpc_save_answer_batch(UUID, JSONB, BOOLEAN) SET jit = off;');
    expect(code).toContain('PERFORM public.assert_official_jwt_env();');
    expect(code).toContain('REVOKE ALL ON FUNCTION public.rpc_get_proctor_room_snapshot(TEXT, TEXT)');
    expect(code).toContain('FROM PUBLIC, anon, mas_app_runtime, mas_maintenance;');

    // Exact frontend snapshot keys preserved without truncation
    for (const key of [
      "'period_id'",
      "'server_now'",
      "'target_room_ids'",
      "'participants'",
      "'attempts'",
      "'students'",
      "'rooms'",
      "'packages'",
      "'violation_states'",
      "'violation_logs'",
      "'results'",
      "'room_metrics'",
    ]) {
      expect(code).toContain(key);
    }
    const snapshotBody = code.slice(code.indexOf('WITH ep_room AS MATERIALIZED'));
    expect(snapshotBody.length).toBeGreaterThan(200);
    expect(snapshotBody).not.toMatch(/\bLIMIT\s+\d+\b/i);
  });

  it('uses plan-preserving session hygiene (without DISCARD ALL), SET LOCAL jit=off, and single role+claims roundtrip', async () => {
    expect(PLAN_PRESERVING_SESSION_HYGIENE_SQL).toContain('RESET ALL;');
    expect(PLAN_PRESERVING_SESSION_HYGIENE_SQL).toContain('DISCARD TEMP;');
    expect(PLAN_PRESERVING_SESSION_HYGIENE_SQL).not.toContain('DISCARD ALL');
    expect(PLAN_PRESERVING_SESSION_HYGIENE_SQL).not.toContain('DISCARD PLANS');

    const executedSql: string[] = [];
    const cfg = makeConfig();
    const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const sessionId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    const pool: AuthDbPool = {
      async connect() {
        return {
          async query(q: string | { text?: string }) {
            const sqlText = typeof q === 'string' ? q : String(q?.text ?? '');
            executedSql.push(sqlText);
            if (sqlText === 'BEGIN') return { rows: [], command: 'BEGIN' } as never;
            if (sqlText === 'COMMIT') return { rows: [], command: 'COMMIT' } as never;
            if (sqlText === 'ROLLBACK') return { rows: [], command: 'ROLLBACK' } as never;
            if (sqlText === 'DISCARD ALL' || sqlText === PLAN_PRESERVING_SESSION_HYGIENE_SQL) {
              return { rows: [], command: 'DISCARD' } as never;
            }
            if (sqlText.startsWith('SET LOCAL ')) return { rows: [], command: 'SET' } as never;
            if (sqlText.includes('set_config(')) return { rows: [{}], command: 'SELECT' } as never;
            if (sqlText.includes('VALIDATE_SESSION')) {
              return {
                rows: [
                  {
                    result: {
                      valid: true,
                      user_id: userId,
                      session_id: sessionId,
                      role: 'PENGAWAS',
                      linked_entity_id: 'PGW-01',
                      display_name: 'Pengawas Test',
                      must_change_password: false,
                      credential_state: 'ACTIVE',
                      is_teacher: false,
                      is_proctor: true,
                      assigned_mapel: [],
                      account_env: 'OFFICIAL',
                      auth_version: 1,
                      session_version: 1,
                      last_reauth_at: null,
                      device_id: 'dev-p1',
                      client_type: 'WEB_BROWSER',
                    },
                  },
                ],
                command: 'SELECT',
              } as never;
            }
            if (sqlText.includes('rpc_get_proctor_room_snapshot')) {
              return { rows: [{ result: { participants: [], attempts: [], room_metrics: [] } }], command: 'SELECT' } as never;
            }
            return { rows: [{}], command: 'SELECT' } as never;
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

    const proctorJwt = signAccessToken(
      {
        userId,
        sessionId,
        sessionVersion: 1,
        authVersion: 1,
        appRole: 'PENGAWAS',
        accountEnv: 'OFFICIAL',
      },
      cfg.auth.jwtSecret,
      900
    );

    const res = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_get_proctor_room_snapshot',
      headers: { authorization: `Bearer ${proctorJwt}` },
      payload: { p_sesi_id: 'Sesi15', p_ruang_id: 'R1' },
    });
    expect(res.statusCode).toBe(200);
    expect(executedSql.some((s) => s.includes('SET LOCAL jit = off'))).toBe(true);
    expect(executedSql.some((s) => s.includes("set_config('role', 'authenticated', true)"))).toBe(true);
    expect(executedSql).not.toContain('SET LOCAL ROLE authenticated');
    expect(executedSql).not.toContain('DISCARD ALL');
    expect(executedSql).toContain(PLAN_PRESERVING_SESSION_HYGIENE_SQL);

    // Direct helper invocation verifies the same hygiene path
    const directOut = await withVerifiedSessionDbContext(
      pool,
      {
        userId,
        sessionId,
        authVersion: 1,
        sessionVersion: 1,
        accountEnv: 'OFFICIAL',
      },
      async () => 'ok'
    );
    expect(directOut).toBe('ok');
    await app.close();
  });

  it('env config raises poolMax default to 24 and allows MAS_DB_POOL_MAX<=200 and MAS_REALTIME_MAX_STREAMS<=6000', () => {
    const baseEnv = {
      NODE_ENV: 'production',
      MAS_SERVER_HOST: '127.0.0.1',
      MAS_SERVER_PORT: '3100',
      MAS_PUBLIC_ORIGIN: 'https://assessment.example.invalid',
      MAS_DB_HOST: '127.0.0.1',
      MAS_DB_PORT: '5432',
      MAS_DB_NAME: 'mas_v4_prod',
      MAS_DB_RUNTIME_USER: 'mas_app_runtime',
      MAS_DB_RUNTIME_PASSWORD: 'StrongRuntimePassword123456',
      MAS_JWT_SECRET: 'a'.repeat(40),
      MAS_COOKIE_SECRET: 'b'.repeat(40),
    };
    const defaultCfg = validateEnv(baseEnv);
    expect(defaultCfg.db.poolMax).toBe(24);
    expect(defaultCfg.realtime.maxStreams).toBe(700);

    const highCfg = validateEnv({
      ...baseEnv,
      MAS_DB_POOL_MAX: '200',
      MAS_REALTIME_MAX_STREAMS: '6000',
    });
    expect(highCfg.db.poolMax).toBe(200);
    expect(highCfg.realtime.maxStreams).toBe(6000);
    expect(() => validateEnv({ ...baseEnv, MAS_DB_POOL_MAX: '201' })).toThrow();
    expect(() => validateEnv({ ...baseEnv, MAS_REALTIME_MAX_STREAMS: '6001' })).toThrow();
  });
});
