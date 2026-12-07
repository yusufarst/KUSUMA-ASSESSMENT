import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { QueryResult, QueryResultRow } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { signAccessToken } from '../src/auth/jwt.js';
import { evaluateNetworkAllowlist } from '../src/auth/trustedIp.js';
import type { AuthDbPool, AuthPoolClient } from '../src/auth/types.js';
import { validateEnv, type ServerConfig } from '../src/config/env.js';
import { APPROVED_MIGRATION_MANIFEST } from '../src/db/migrationManifest.js';
import { DENIED_RPCS, RPC_REGISTRY, buildRpcSql } from '../src/gateway/rpcRegistry.js';

const REPO_ROOT = path.resolve(process.cwd(), '../..');
const PATH_0028 = path.join(
  REPO_ROOT,
  'apps/server/db/standalone-migrations/0028_sl10_wp09_post_exam_review_analytics_and_forensics.sql'
);

const UUID_STU = '11111111-1111-4111-8111-111111111151';
const UUID_ADM = '22222222-2222-4222-8222-222222222251';
const UUID_ATT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa51';

function makeCfg(extraEnv?: Record<string, string>): ServerConfig {
  return validateEnv({
    NODE_ENV: 'test',
    MAS_SERVER_HOST: '127.0.0.1',
    MAS_SERVER_PORT: '3100',
    MAS_DB_HOST: '127.0.0.1',
    MAS_DB_PORT: '55432',
    MAS_DB_NAME: 'mas_v4_sl2_test_wave5',
    MAS_DB_RUNTIME_USER: 'mas_app_runtime',
    MAS_DB_RUNTIME_PASSWORD: 'valid_strong_test_secret_value_123',
    MAS_TRUST_PROXY_HOPS: '1',
    ...extraEnv,
  });
}

function signTok(cfg: ServerConfig, appRole: 'SISWA' | 'ADMIN' | 'PENGAWAS' | 'GURU', userId: string): string {
  return signAccessToken(
    {
      userId,
      sessionId: userId,
      sessionVersion: 1,
      authVersion: 1,
      appRole,
      accountEnv: 'OFFICIAL',
    },
    cfg.auth.jwtSecret,
    600,
    Math.floor(Date.now() / 1000)
  );
}

function makeGatewayMockPool(): { pool: AuthDbPool; rpcCalls: string[] } {
  const rpcCalls: string[] = [];
  const pool: AuthDbPool = {
    totalCount: 0,
    idleCount: 0,
    waitingCount: 0,
    async connect(): Promise<AuthPoolClient> {
      return {
        on: () => undefined,
        off: () => undefined,
        release: () => undefined,
        async query<R extends QueryResultRow = QueryResultRow>(
          q: string | { text?: string },
          values: unknown[] = []
        ): Promise<QueryResult<R>> {
          const sql = typeof q === 'string' ? q : String(q.text ?? '');
          const t = sql.trim();
          if (t === 'BEGIN' || t === 'COMMIT' || t === 'ROLLBACK') {
            return { command: t, rowCount: 0, oid: 0, fields: [], rows: [] };
          }
          if (t === 'DISCARD ALL' || t === 'RESET ROLE' || t.startsWith('RESET ALL') || t.startsWith('SET LOCAL') || sql.includes('set_config(')) {
            return { command: 'SET', rowCount: 0, oid: 0, fields: [], rows: [] };
          }
          if (sql.includes('VALIDATE_SESSION')) {
            const parsed = JSON.parse(String(values[0] ?? '{}')) as { session_id?: string };
            const sid = parsed.session_id ?? '';
            const role = sid === UUID_ADM ? 'ADMIN' : 'SISWA';
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [
                {
                  result: {
                    valid: true,
                    user_id: sid,
                    session_id: sid,
                    role,
                    linked_entity_id: role,
                    display_name: role,
                    must_change_password: false,
                    credential_state: 'ACTIVE',
                    is_teacher: false,
                    is_proctor: false,
                    assigned_mapel: [],
                    account_env: 'OFFICIAL',
                    auth_version: 1,
                    session_version: 1,
                    last_reauth_at: null,
                    device_id: 'dev-w5',
                    client_type: 'WEB_BROWSER',
                  },
                } as unknown as R,
              ],
            };
          }
          rpcCalls.push(sql);
          if (sql.includes('rpc_resolve_student_session_token')) {
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [{ result: { authorized: true, sesi_id: 'SES-W5' } } as unknown as R],
            };
          }
          return {
            command: 'SELECT',
            rowCount: 1,
            oid: 0,
            fields: [],
            rows: [{ result: { sample_size: 0, automated_penalty_applied: false } } as unknown as R],
          };
        },
      };
    },
  };
  return { pool, rpcCalls };
}

describe('SL10 RC8 Wave 5 — Post-Exam Review Analytics, Forensics, Capability Readiness & #142 Network Allowlist', () => {
  const closeQueue: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closeQueue.length > 0) {
      const fn = closeQueue.pop();
      if (fn) await fn();
    }
  });

  it('registers migration 0028 at seqNo 48 with exact sha256, pure ASCII/LF hygiene, and zero temp/TX statements', () => {
    const buf = fs.readFileSync(PATH_0028);
    const txt = buf.toString('utf8');
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();

    const entry48 = APPROVED_MIGRATION_MANIFEST.find((m) => m.seqNo === 48);
    expect(entry48).toBeDefined();
    expect(entry48?.migrationName).toBe('0028_sl10_wp09_post_exam_review_analytics_and_forensics.sql');
    expect(entry48?.byteSize).toBe(buf.length);
    expect(entry48?.sha256).toBe(sha256);

    expect(/[^\x00-\x7F]/.test(txt)).toBe(false);
    expect(txt.includes('\r')).toBe(false);
    expect(/CREATE\s+(?:TEMP|TEMPORARY)\s+TABLE/i.test(txt)).toBe(false);
    expect(/(?:^|\n)\s*(?:BEGIN|COMMIT|ROLLBACK)\s*;/i.test(txt)).toBe(false);
  });

  it('enforces WP-09 SQL invariants: small-cell n<5 suppression, zero answer-key projection, transition trigger guard, and deferred exclusions', () => {
    const txt = fs.readFileSync(PATH_0028, 'utf8');

    expect(txt).toContain("IF v_sample_size >= 5 THEN");
    expect(txt).toContain("'SMALL_COHORT_N_LT_5'");
    expect(txt).toContain("'automated_penalty_applied', FALSE");
    expect(txt).toContain("'human_review_required', TRUE");
    expect(txt).toContain("'NO_TELEMETRY_OBSERVED_NOT_ZERO_GUARANTEE'");
    expect(txt).toContain("'OFFLINE_OR_BATCH_FLUSH_DETECTED'");
    expect(txt).toContain('CREATE TRIGGER trg_sl10_exam_answers_change_count');
    expect(txt).toContain('COALESCE(NEW.revision, 0) > COALESCE(OLD.revision, 0)');
    expect(txt).toContain("'111_SEAT_PROXIMITY_INFERENCE'");
    expect(txt).toContain("'122_COLLUSION_GRAPH'");
    expect(txt).toContain("'160_AUTO_CLICKER_CLASSIFIER'");
    expect(txt).toContain("'excluded_restricted_fields'");
    expect(txt).not.toContain('normalized_key');
  });

  it('registers WP-09 read-only RPCs for staff roles and keeps _sl10_track_answer_transition in DENIED_RPCS', () => {
    const analyticsSpec = RPC_REGISTRY.rpc_staff_get_post_exam_review_analytics!;
    expect(analyticsSpec).toBeDefined();
    expect(analyticsSpec.allowedRoles).toEqual(['ADMIN', 'PENGAWAS', 'GURU']);
    expect(analyticsSpec.isMutation).toBe(false);
    expect(buildRpcSql(analyticsSpec)).toContain('public.rpc_staff_get_post_exam_review_analytics(');

    const parsedAnalytics = analyticsSpec.paramsSchema.safeParse({
      p_paket_id: 'PKT-MTK-01',
      p_sesi_id: 'SES-01',
      p_limit: 50,
    });
    expect(parsedAnalytics.success).toBe(true);

    const forensicSpec = RPC_REGISTRY.rpc_staff_get_attempt_forensic_report!;
    expect(forensicSpec).toBeDefined();
    expect(forensicSpec.allowedRoles).toEqual(['ADMIN', 'PENGAWAS', 'GURU']);
    expect(forensicSpec.isMutation).toBe(false);
    expect(forensicSpec.paramsSchema.safeParse({ p_attempt_id: UUID_ATT }).success).toBe(true);

    expect(DENIED_RPCS._sl10_track_answer_transition?.category).toBe('INTERNAL_ONLY');
  });

  it('keeps #142 network allowlist disabled by default and enforces trusted proxy CIDR on entry/resume routes only when configured', async () => {
    const defaultCfg = makeCfg();
    expect(defaultCfg.server.examNetworkAllowlistCidrs).toBeUndefined();
    expect(evaluateNetworkAllowlist('203.0.113.55', defaultCfg.server.examNetworkAllowlistCidrs).allowed).toBe(true);

    const strictCfg = makeCfg({ MAS_EXAM_NETWORK_ALLOWLIST: '10.2.0.0/21' });
    expect(evaluateNetworkAllowlist('10.2.1.44', strictCfg.server.examNetworkAllowlistCidrs).allowed).toBe(true);
    expect(evaluateNetworkAllowlist('203.0.113.55', strictCfg.server.examNetworkAllowlistCidrs)).toMatchObject({
      enforced: true,
      allowed: false,
      reason: 'IP_OUTSIDE_ALLOWLIST',
    });

    const { pool, rpcCalls } = makeGatewayMockPool();
    const app = buildApp({
      config: strictCfg,
      pool,
      logger: false,
      mediaStore: null,
      realtime: { notifications: false },
    });
    closeQueue.push(() => app.close());

    const stuToken = signTok(strictCfg, 'SISWA', UUID_STU);
    const blockedResolve = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_resolve_student_session_token',
      headers: {
        authorization: `Bearer ${stuToken}`,
        'x-forwarded-for': '203.0.113.55',
      },
      payload: { p_session_token: 'TOKEN26' },
    });
    expect(blockedResolve.statusCode).toBe(403);
    expect(blockedResolve.json()).toMatchObject({
      error: 'NETWORK_NOT_ALLOWED',
    });

    const blockedResume = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_resume_official_exam',
      headers: {
        authorization: `Bearer ${stuToken}`,
        'x-forwarded-for': '203.0.113.55',
      },
      payload: { p_sesi_id: 'SES-1', p_paket_id: 'PKT-1', p_continuity_nonce: 'nonce-1' },
    });
    expect(blockedResume.statusCode).toBe(403);
    expect(blockedResume.json()).toMatchObject({
      error: 'NETWORK_NOT_ALLOWED',
    });
    expect(rpcCalls.length).toBe(0);

    const allowedRes = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_resolve_student_session_token',
      headers: {
        authorization: `Bearer ${stuToken}`,
        'x-forwarded-for': '10.2.1.44',
      },
      payload: { p_session_token: 'TOKEN26' },
    });
    expect(allowedRes.statusCode).toBe(200);
    expect(rpcCalls.some((s) => s.includes('rpc_resolve_student_session_token'))).toBe(true);

    const admToken = signTok(strictCfg, 'ADMIN', UUID_ADM);
    const adminRes = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_staff_get_post_exam_review_analytics',
      headers: {
        authorization: `Bearer ${admToken}`,
        'x-forwarded-for': '203.0.113.55',
      },
      payload: { p_paket_id: 'PKT-MTK-01' },
    });
    expect(adminRes.statusCode).toBe(200);
  });
});
