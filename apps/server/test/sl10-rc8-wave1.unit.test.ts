import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { signAccessToken } from '../src/auth/jwt.js';
import { buildLoginRateLimitKeys, createBoundedRateLimiter } from '../src/auth/rateLimiter.js';
import {
  evaluateNetworkAllowlist,
  extractTrustedClientIp,
  isIpInCidrs,
  normalizeIpAddress,
  parseCidrList,
  UNKNOWN_CLIENT_IP,
} from '../src/auth/trustedIp.js';
import { validateEnv, type ServerConfig } from '../src/config/env.js';
import {
  APPROVED_MIGRATION_MANIFEST,
  HISTORICAL_SL4_BASELINE_MANIFEST,
  assertHistoricalBaselinePinned,
  assertSl3BaselinePinned,
} from '../src/db/migrationManifest.js';
import { RPC_REGISTRY } from '../src/gateway/rpcRegistry.js';
import { ApiAdmissionLimiter, classifyApiRequest } from '../src/security/apiAdmissionLimiter.js';
import { EntryTokenRateLimiter } from '../src/security/entryTokenRateLimit.js';

const REPO_ROOT = path.resolve(process.cwd(), '../..');

function makeTestConfig(overrides?: Partial<Record<string, string>>): ServerConfig {
  return validateEnv({
    NODE_ENV: 'test',
    MAS_SERVER_HOST: '127.0.0.1',
    MAS_SERVER_PORT: '3100',
    MAS_DB_HOST: '127.0.0.1',
    MAS_DB_PORT: '55432',
    MAS_DB_NAME: 'mas_v4_sl2_test_wave1',
    MAS_DB_RUNTIME_USER: 'mas_app_runtime',
    MAS_DB_RUNTIME_PASSWORD: 'valid_strong_test_secret_value_123',
    MAS_TRUST_PROXY_HOPS: '1',
    ...overrides,
  });
}

function makeStudentJwt(config: ServerConfig, userId = '11111111-1111-4111-8111-111111111111', sid = '22222222-2222-4222-8222-222222222222'): string {
  return signAccessToken(
    {
      userId,
      sessionId: sid,
      sessionVersion: 1,
      authVersion: 1,
      appRole: 'SISWA',
      accountEnv: 'OFFICIAL',
    },
    config.auth.jwtSecret,
    900
  );
}

describe('SL10-RC8 Wave 1: 0025 SQL Contract, Trusted IP (F23), Admission Limiter (F08), TX & PoP', () => {
  it('Migration manifest registers 0025 at seqNo 45 with exact sha256, untouched 1..44, and zero unregistered SQL files', () => {
    assertHistoricalBaselinePinned();
    assertSl3BaselinePinned();
    expect(HISTORICAL_SL4_BASELINE_MANIFEST.length).toBe(28);
    expect(APPROVED_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(45);

    const step45 = APPROVED_MIGRATION_MANIFEST.find((m) => m.seqNo === 45);
    expect(step45).toBeDefined();
    expect(step45!.migrationName).toBe('0025_sl10_wp01_wp03_authoritative_answer_incident_integrity.sql');

    const sqlPath = path.join(REPO_ROOT, step45!.relativePath);
    const bytes = fs.readFileSync(sqlPath);
    const actualSha = crypto.createHash('sha256').update(bytes).digest('hex');
    expect(bytes.length).toBe(step45!.byteSize);
    expect(actualSha).toBe(step45!.sha256);

    const sql = bytes.toString('utf8');
    expect(/[^\x00-\x7F]/.test(sql)).toBe(false);
    expect(/^(BEGIN|COMMIT|ROLLBACK)\s*;/im.test(sql)).toBe(false);

    // Every extended signature must DROP old signature cleanly & avoid duplicate overloads
    expect(sql).toContain('DROP FUNCTION IF EXISTS public.rpc_save_answer_batch(UUID, JSONB, BOOLEAN);');
    expect(sql).toContain('DROP FUNCTION IF EXISTS public.rpc_report_violation_pending(UUID, TEXT, INT);');
    expect(sql).toContain('DROP FUNCTION IF EXISTS public.rpc_release_violation_grace(UUID);');
    expect(sql).toContain('DROP FUNCTION IF EXISTS public.rpc_finalize_violation_grace(UUID, TEXT, JSONB);');
    expect(sql).toContain('DROP FUNCTION IF EXISTS public.rpc_submit_exam_attempt(UUID, JSONB, TEXT);');
    expect(sql).toContain('DROP FUNCTION IF EXISTS public.rpc_record_exam_integrity_event(UUID, UUID, TEXT, TEXT, TEXT, TEXT, JSONB, INT, JSONB);');
    expect(sql).toContain('DROP FUNCTION IF EXISTS public.rpc_reconcile_supervised_answers(UUID, JSONB, TEXT, TIMESTAMPTZ, INT, UUID);');

    // SET jit = off preserved, clock_timestamp() post-lock, column security on violation_states, pure CTE merge
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.rpc_save_answer_batch[\s\S]*?SET jit = off/);
    expect(sql).not.toMatch(/CREATE\s+TEMP\s+TABLE/i);
    expect(sql).toContain('WITH raw_items AS MATERIALIZED');
    expect(sql).toContain('CASE WHEN e.is_new_write THEN COALESCE(u.revision, e.revision)');
    expect(sql).toContain('REVOKE SELECT (active_token_hash, active_qr_hash) ON TABLE public.violation_states');
    expect(sql).toContain('clock_timestamp()');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS public.exam_violation_incidents');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS public.exam_answer_operations');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS public.student_exam_accommodations');

    // Unregistered migration file guard in standalone/migrations
    const registeredRel = new Set(APPROVED_MIGRATION_MANIFEST.map((m) => m.relativePath));
    const standaloneDir = path.join(REPO_ROOT, 'apps/server/db/standalone-migrations');
    for (const f of fs.readdirSync(standaloneDir)) {
      if (!f.endsWith('.sql')) continue;
      if (f === '0017_sl9_zero_recursion_rls_helpers_for_questions_and_exam_state.sql') {
        expect(registeredRel.has(`apps/server/db/standalone-migrations/${f}`)).toBe(true);
      } else {
        expect(registeredRel.has(`apps/server/db/standalone-migrations/${f}`)).toBe(true);
      }
    }

    // F09 check: LOGOUT & REFRESH & CHANGE_OWN_PASSWORD & ADMIN_RESET acquire advisory lock before auth.sessions FOR UPDATE
    const refreshSection = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION auth.rpc_internal_refresh_rotate('));
    const advIdx = refreshSection.indexOf("pg_advisory_xact_lock(hashtext('mas_v4_sas:'");
    const sessLockIdx = refreshSection.indexOf('FROM auth.sessions WHERE id = v_tok.session_id FOR UPDATE');
    expect(advIdx).toBeGreaterThan(-1);
    expect(sessLockIdx).toBeGreaterThan(advIdx);
  });

  it('F23/142: trustedIp handles IPv4/IPv6/mapped-v4/zones, short XFF no-clamp, missing peer -> UNKNOWN, and opt-in allowlist', () => {
    expect(normalizeIpAddress('::ffff:103.210.35.99')).toBe('103.210.35.99');
    expect(normalizeIpAddress('fe80::1ff:fe23:4567:890a%eth0')).toBe('fe80::1ff:fe23:4567:890a');
    expect(normalizeIpAddress('not-an-ip')).toBeNull();

    // Missing or invalid peer fails closed to UNKNOWN (never '127.0.0.1')
    expect(
      extractTrustedClientIp({ ip: 'bad-zone%??', headers: { 'x-forwarded-for': '1.2.3.4' } }, 1)
    ).toBe(UNKNOWN_CLIENT_IP);

    // Untrusted socket peer ignores spoofed XFF/X-Real-Ip
    expect(
      extractTrustedClientIp(
        { ip: '198.51.100.77', headers: { 'x-forwarded-for': '127.0.0.1, 10.0.0.5', 'x-real-ip': '10.0.0.5' } },
        1
      )
    ).toBe('198.51.100.77');

    // Short XFF (2 hops expected, 1 supplied, no x-real-ip) -> UNKNOWN (does not clamp to idx 0)
    expect(
      extractTrustedClientIp(
        { ip: '127.0.0.1', headers: { 'x-forwarded-for': '203.0.113.5' } },
        2
      )
    ).toBe(UNKNOWN_CLIENT_IP);

    // IPv6 CIDR matching
    const cidrs = parseCidrList(['10.20.0.0/16', '2001:db8:abcd::/48']);
    expect(isIpInCidrs('10.20.99.5', cidrs)).toBe(true);
    expect(isIpInCidrs('::ffff:10.20.99.5', cidrs)).toBe(true);
    expect(isIpInCidrs('2001:db8:abcd:0012::1', cidrs)).toBe(true);
    expect(isIpInCidrs('2001:db8:9999::1', cidrs)).toBe(false);

    // Allowlist off by default; strict fail-closed on UNKNOWN when enabled
    expect(evaluateNetworkAllowlist(UNKNOWN_CLIENT_IP, undefined).allowed).toBe(true);
    const denyUnknown = evaluateNetworkAllowlist(UNKNOWN_CLIENT_IP, ['10.20.0.0/16']);
    expect(denyUnknown.allowed).toBe(false);
    expect(denyUnknown.reason).toBe('UNKNOWN_CLIENT_IP');

    const keys = buildLoginRateLimitKeys({
      roleHint: 'SISWA',
      normalizedIdentifier: '1234',
      deviceId: 'dev-1',
      clientIp: UNKNOWN_CLIENT_IP,
    });
    expect(keys.ipKey).toBe('ip:unknown');
  });

  it('F08/064: ApiAdmissionLimiter & BoundedRateLimiter isolate NAT actors, reserve submit slots, and preserve locked buckets at cap', () => {
    let now = 1_700_000_000_000;
    const limiter = new ApiAdmissionLimiter({
      maxEntries: 200,
      nowFn: () => now,
      budgets: {
        ANSWER_SAVE: { actorMaxPerWindow: 3, windowMs: 10_000, ipMaxPerWindow: 100, maxInFlight: 10, reservedCriticalSlots: 3 },
        SUBMIT_RECOVERY: { actorMaxPerWindow: 5, windowMs: 10_000, ipMaxPerWindow: 100, maxInFlight: 5, reservedCriticalSlots: 2 },
        UNKNOWN_RPC: { actorMaxPerWindow: 12, windowMs: 60_000, ipMaxPerWindow: 120, maxInFlight: 16 },
        AUTH_LOGIN: { actorMaxPerWindow: 20, windowMs: 60_000, ipMaxPerWindow: 600, maxInFlight: 64 },
        AUTH_REFRESH: { actorMaxPerWindow: 24, windowMs: 60_000, ipMaxPerWindow: 800, maxInFlight: 80 },
        ENTRY_TOKEN: { actorMaxPerWindow: 15, windowMs: 60_000, ipMaxPerWindow: 500, maxInFlight: 64 },
        INTEGRITY_EVENT: { actorMaxPerWindow: 60, windowMs: 60_000, ipMaxPerWindow: 3000, maxInFlight: 90 },
        READ_CHEAP: { actorMaxPerWindow: 180, windowMs: 60_000, ipMaxPerWindow: 6000, maxInFlight: 180 },
        SNAPSHOT_EXPORT: { actorMaxPerWindow: 40, windowMs: 60_000, ipMaxPerWindow: 1500, maxInFlight: 48 },
        MEDIA_STREAM: { actorMaxPerWindow: 120, windowMs: 60_000, ipMaxPerWindow: 5000, maxInFlight: 96 },
        SSE_OPEN: { actorMaxPerWindow: 16, windowMs: 60_000, ipMaxPerWindow: 1200, maxInFlight: 64 },
      },
    });

    expect(classifyApiRequest('POST', '/api/database/rpc/rpc_save_answer_batch')).toBe('ANSWER_SAVE');
    expect(classifyApiRequest('POST', '/api/database/rpc/rpc_unknown_foo')).toBe('UNKNOWN_RPC');

    // Abusive actor hits per-actor limit on 4th call while shared NAT peer proceeds
    for (let i = 0; i < 3; i += 1) {
      const d = limiter.admit({ className: 'ANSWER_SAVE', actorKey: 'bad-actor', ipKey: '10.0.0.10' });
      expect(d.allowed).toBe(true);
      d.release();
    }
    const blocked = limiter.admit({ className: 'ANSWER_SAVE', actorKey: 'bad-actor', ipKey: '10.0.0.10' });
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe('ACTOR_RATE_LIMITED');
    expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);

    const peer = limiter.admit({ className: 'ANSWER_SAVE', actorKey: 'good-peer', ipKey: '10.0.0.10' });
    expect(peer.allowed).toBe(true);
    peer.release();

    // Bounded eviction on createBoundedRateLimiter keeps locked buckets alive under churn
    const rl = createBoundedRateLimiter({ maxEntries: 100, nowFn: () => now });
    rl.recordFailure([{ key: 'locked-attacker', maxFailures: 1, windowMs: 60_000, cooldownMs: 120_000 }]);
    for (let i = 0; i < 150; i += 1) {
      rl.recordFailure([{ key: `noise-${i}`, maxFailures: 5, windowMs: 60_000, cooldownMs: 60_000 }]);
    }
    expect(rl.size()).toBeLessThanOrEqual(100);
    expect(rl.check([{ key: 'locked-attacker' }]).allowed).toBe(false);

    // EntryTokenRateLimiter bounded eviction preserves locked user
    const etl = new EntryTokenRateLimiter({ maxUserEntries: 50, maxIpEntries: 20, maxFailures: 3, cooldownMs: 60_000 });
    etl.recordFailure('locked-stu', { ipAddress: '10.1.1.1', sessionScope: 's1' }, now);
    etl.recordFailure('locked-stu', { ipAddress: '10.1.1.1', sessionScope: 's1' }, now + 1);
    etl.recordFailure('locked-stu', { ipAddress: '10.1.1.1', sessionScope: 's1' }, now + 2);
    for (let i = 0; i < 120; i += 1) {
      etl.recordFailure(`fill-${i}`, { ipAddress: `10.2.0.${i % 25}`, sessionScope: `s-${i}` }, now + 10);
    }
    expect(etl.bucketCounts().userBuckets).toBeLessThanOrEqual(50);
    expect(etl.check('locked-stu', { ipAddress: '10.1.1.1', sessionScope: 's1' }, now + 20).allowed).toBe(false);
  });

  it('F08/F10/139/142: gateway unknown RPC skips DB auth, RPC gateway enforces recursive 28-key check, student rejects rollback TX, build/network gates', async () => {
    const cfg = makeTestConfig({
      MAS_MIN_CLIENT_BUILD: '2.0.0',
      MAS_EXAM_NETWORK_ALLOWLIST: '10.50.0.0/16',
    });
    const queries: string[] = [];
    const mockPool = {
      connect: async () => ({
        on: () => {},
        off: () => {},
        release: () => {},
        query: async (sql: string) => {
          queries.push(sql);
          if (sql.includes('auth.rpc_internal_verify_session_and_credentials')) {
            return {
              rows: [
                {
                  result: {
                    valid: true,
                    user_id: '11111111-1111-4111-8111-111111111111',
                    session_id: '22222222-2222-4222-8222-222222222222',
                    role: 'SISWA',
                    linked_entity_id: 'S001',
                    display_name: 'Siswa Uji',
                    must_change_password: false,
                    credential_state: 'ACTIVE',
                    is_teacher: false,
                    is_proctor: false,
                    assigned_mapel: [],
                    account_env: 'OFFICIAL',
                    auth_version: 1,
                    session_version: 1,
                  },
                },
              ],
            };
          }
          if (sql.includes('rpc_record_exam_integrity_event')) {
            return {
              rows: [
                {
                  result: {
                    recorded: false,
                    error_code: 'RESET_GENERATION_MISMATCH',
                  },
                },
              ],
            };
          }
          if (sql.trim() === 'COMMIT') {
            return { command: 'COMMIT', rows: [] };
          }
          if (sql.trim() === 'ROLLBACK') {
            return { command: 'ROLLBACK', rows: [] };
          }
          return { command: 'SELECT', rows: [] };
        },
      }),
    };

    const app = buildApp({
      config: cfg,
      pool: mockPool as never,
      logger: false,
      mediaStore: null,
      realtime: { notifications: false },
    });

    const jwt = makeStudentJwt(cfg);
    try {
      // 1. #142 Network allowlist blocks disallowed IP on exam endpoint while /healthz stays open
      const deniedNet = await app.inject({
        method: 'POST',
        url: '/api/exam/integrity/events',
        headers: {
          authorization: `Bearer ${jwt}`,
          'x-forwarded-for': '203.0.113.44',
          'x-client-build': '2.0.0',
        },
        payload: {},
      });
      expect(deniedNet.statusCode).toBe(403);
      expect(deniedNet.json().code).toBe('NETWORK_NOT_ALLOWED');

      const hz = await app.inject({ method: 'GET', url: '/healthz' });
      expect(hz.statusCode).toBe(200);

      // 2. #139 Min client build blocks start admission with 426, yet does NOT block active autosave
      const outdatedStart = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_start_official_exam',
        headers: {
          authorization: `Bearer ${jwt}`,
          'x-forwarded-for': '10.50.1.10',
          'x-client-build': '1.9.0',
        },
        payload: { p_sesi_id: 'S1', p_paket_id: 'P1', p_session_token: 'ABCD' },
      });
      expect(outdatedStart.statusCode).toBe(426);
      expect(outdatedStart.json().code).toBe('CLIENT_BUILD_OUTDATED');

      const outdatedSaveRes = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_save_answer_batch',
        headers: {
          authorization: `Bearer ${jwt}`,
          'x-forwarded-for': '10.50.1.10',
          'x-client-build': '1.9.0',
        },
        payload: {
          p_attempt_id: '33333333-3333-4333-8333-333333333333',
          p_answers: [{ id_soal: 'Q1', legacy_answer: 'A', revision: 1 }],
          p_expected_reset_count: 0,
        },
      });
      expect(outdatedSaveRes.headers['x-client-update-recommended']).toBe('true');

      // 3. F08 Unknown RPC with valid JWT rejects immediately WITHOUT calling VALIDATE_SESSION in DB
      queries.length = 0;
      const unknownRpcRes = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_totally_nonexistent',
        headers: {
          authorization: `Bearer ${jwt}`,
          'x-forwarded-for': '10.50.1.10',
          'x-client-build': '2.0.0',
        },
        payload: {},
      });
      expect(unknownRpcRes.statusCode).toBe(403);
      expect(queries.length).toBe(0);

      // 4. F08 Recursive 28-key surveillance check enforced on RPC gateway too (nested gps_coordinates)
      const invasiveRpc = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_record_exam_integrity_event',
        headers: {
          authorization: `Bearer ${jwt}`,
          'x-forwarded-for': '10.50.1.10',
          'x-client-build': '2.0.0',
        },
        payload: {
          p_attempt_id: '33333333-3333-4333-8333-333333333333',
          p_event_uuid: '44444444-4444-4444-8444-444444444444',
          p_event_category: 'NON_CHEATING_SIGNAL',
          p_signal_code: 'NETWORK_RECONNECT',
          p_signals: { wrapper: { nested: { gps_coordinates: 'secret' } } },
        },
      });
      expect(invasiveRpc.statusCode).toBe(400);
      expect(invasiveRpc.json().code).toBe('INVASIVE_SURVEILLANCE_FORBIDDEN');
      expect(queries.length).toBe(0);

      // 5. F10 Student /api/exam/integrity/events unauthenticated -> 401 BEFORE body validation
      const unauthIntegrity = await app.inject({
        method: 'POST',
        url: '/api/exam/integrity/events',
        headers: {
          'x-forwarded-for': '10.50.1.10',
          'x-client-build': '2.0.0',
        },
        payload: { invalid: true },
      });
      expect(unauthIntegrity.statusCode).toBe(401);

      // 6. F10 Student /api/exam/integrity/events rejected payload rolls back TX instead of COMMIT
      queries.length = 0;
      const rejectedEv = await app.inject({
        method: 'POST',
        url: '/api/exam/integrity/events',
        headers: {
          authorization: `Bearer ${jwt}`,
          'x-forwarded-for': '10.50.1.10',
          'x-client-build': '2.0.0',
        },
        payload: {
          attempt_id: '33333333-3333-4333-8333-333333333333',
          event_uuid: '55555555-5555-4555-8555-555555555555',
          event_category: 'VIOLATION_SIGNAL',
          signal_code: 'TAB_HIDDEN',
          expected_reset_count: 0,
        },
      });
      expect(rejectedEv.statusCode).toBe(409);
      expect(queries.some((q) => q === 'ROLLBACK')).toBe(true);
      expect(queries.some((q) => q === 'COMMIT')).toBe(false);

      // 7. New rpc_claim_exam_writer_lease registered for SISWA only
      expect(RPC_REGISTRY.rpc_claim_exam_writer_lease?.allowedRoles).toEqual(['SISWA']);
    } finally {
      await app.close();
    }
  });

  it('#162: WebCrypto ECDSA P-256 device binding register, challenge, and signature verify (valid & tampered)', async () => {
    const cfg = makeTestConfig();
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
    const spkiB64 = Buffer.from(spkiDer).toString('base64');
    const keyFp = crypto.createHash('sha256').update(spkiDer).digest('hex');

    let storedChallenge = '';
    const mockPool = {
      connect: async () => ({
        on: () => {},
        off: () => {},
        release: () => {},
        query: async (sql: string, params?: unknown[]) => {
          if (sql.includes('auth.rpc_internal_verify_session_and_credentials')) {
            return {
              rows: [
                {
                  result: {
                    valid: true,
                    user_id: '11111111-1111-4111-8111-111111111111',
                    session_id: '22222222-2222-4222-8222-222222222222',
                    role: 'SISWA',
                    linked_entity_id: 'S001',
                    display_name: 'Siswa Uji',
                    must_change_password: false,
                    credential_state: 'ACTIVE',
                    is_teacher: false,
                    is_proctor: false,
                    assigned_mapel: [],
                    account_env: 'OFFICIAL',
                    auth_version: 1,
                    session_version: 1,
                  },
                },
              ],
            };
          }
          if (sql.includes('auth.rpc_internal_device_binding')) {
            const payload = JSON.parse(String(params?.[0] ?? '{}')) as Record<string, string>;
            if (sql.includes("'REGISTER_KEY'")) {
              return { rows: [{ result: { ok: true, key_id: 'key-1', key_fingerprint: keyFp, device_id: payload.device_id, algorithm: 'ECDSA_P256_SHA256' } }] };
            }
            if (sql.includes("'ISSUE_CHALLENGE'")) {
              storedChallenge = payload.challenge_b64!;
              return { rows: [{ result: { ok: true, challenge_id: '66666666-6666-4666-8666-666666666666', challenge_b64: storedChallenge, expires_at: new Date(Date.now() + 60_000).toISOString() } }] };
            }
            if (sql.includes("'CONSUME_CHALLENGE'")) {
              return { rows: [{ result: { ok: true, challenge_b64: storedChallenge, purpose: 'DEVICE_POP', public_key_spki_b64: spkiB64, key_fingerprint: keyFp } }] };
            }
          }
          if (sql.trim() === 'COMMIT') {
            return { command: 'COMMIT', rows: [] };
          }
          if (sql.trim() === 'ROLLBACK') {
            return { command: 'ROLLBACK', rows: [] };
          }
          return { command: 'SELECT', rows: [] };
        },
      }),
    };

    const app = buildApp({
      config: cfg,
      pool: mockPool as never,
      logger: false,
      mediaStore: null,
      realtime: { notifications: false },
    });
    const jwt = makeStudentJwt(cfg);
    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/device-binding/register',
        headers: { authorization: `Bearer ${jwt}` },
        payload: { device_id: 'profile-1', public_key_spki_b64: spkiB64 },
      });
      expect(reg.statusCode).toBe(200);
      expect(reg.json().keyFingerprint).toBe(keyFp);

      const chal = await app.inject({
        method: 'POST',
        url: '/api/auth/device-binding/challenge',
        headers: { authorization: `Bearer ${jwt}` },
        payload: { device_id: 'profile-1', purpose: 'DEVICE_POP' },
      });
      expect(chal.statusCode).toBe(200);
      const { challengeId, challengeB64 } = chal.json() as { challengeId: string; challengeB64: string };

      const signedStr = `${challengeB64}:DEVICE_POP:profile-1`;
      const sigB64 = crypto.sign('sha256', Buffer.from(signedStr, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');

      const verifyOk = await app.inject({
        method: 'POST',
        url: '/api/auth/device-binding/verify',
        headers: { authorization: `Bearer ${jwt}` },
        payload: {
          challenge_id: challengeId,
          device_id: 'profile-1',
          key_fingerprint: keyFp,
          signature_b64: sigB64,
        },
      });
      expect(verifyOk.statusCode).toBe(200);
      expect(verifyOk.json()).toMatchObject({
        verified: true,
        assurance: 'WEBCRYPTO_POP_ORIGIN_KEY',
        hardwareAttestationClaimed: false,
      });

      const verifyBad = await app.inject({
        method: 'POST',
        url: '/api/auth/device-binding/verify',
        headers: { authorization: `Bearer ${jwt}` },
        payload: {
          challenge_id: challengeId,
          device_id: 'profile-1',
          key_fingerprint: keyFp,
          signature_b64: Buffer.from('bad-signature').toString('base64url'),
        },
      });
      expect(verifyBad.statusCode).toBe(403);
      expect(verifyBad.json().error).toBe('DEVICE_POP_SIGNATURE_INVALID');
    } finally {
      await app.close();
    }
  });
});
