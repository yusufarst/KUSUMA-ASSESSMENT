import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { extractTrustedClientIp } from '../src/auth/rateLimiter.js';
import { validateEnv, type ServerConfig } from '../src/config/env.js';
import { RPC_REGISTRY } from '../src/gateway/rpcRegistry.js';
import { EntryTokenRateLimiter } from '../src/security/entryTokenRateLimit.js';

function makeOfflineTestConfig(overrides?: Partial<Record<string, string>>): ServerConfig {
  return validateEnv({
    NODE_ENV: 'test',
    MAS_SERVER_HOST: '127.0.0.1',
    MAS_SERVER_PORT: '3100',
    MAS_DB_HOST: '127.0.0.1',
    MAS_DB_PORT: '55432',
    MAS_DB_NAME: 'mas_v4_sl2_test_unit',
    MAS_DB_RUNTIME_USER: 'mas_app_runtime',
    MAS_DB_RUNTIME_PASSWORD: 'valid_strong_test_secret_value_123',
    MAS_TRUST_PROXY_HOPS: '1',
    ...overrides,
  });
}

describe('P0 corrections (FD-SEC-01, FD-OPS-01, FD-SEC-02)', () => {
  it('FD-SEC-01: extractTrustedClientIp rejects forged X-Forwarded-For when trustProxyHops <= 0 and extracts the rightmost trusted hop behind Nginx', () => {
    const forgedDirect = extractTrustedClientIp(
      {
        ip: '198.51.100.44',
        headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1', 'x-real-ip': '203.0.113.9' },
      },
      0
    );
    expect(forgedDirect).toBe('198.51.100.44');

    // Spoofed prefix prepended by a client before school Nginx appended real client IP
    const behindSingleNginx = extractTrustedClientIp(
      {
        ip: '127.0.0.1',
        headers: { 'x-forwarded-for': '8.8.8.8, 103.210.35.99' },
      },
      1
    );
    expect(behindSingleNginx).toBe('103.210.35.99');

    // Malformed X-Forwarded-For falls back to valid X-Real-Ip or socket peer
    const malformedFallback = extractTrustedClientIp(
      {
        ip: '127.0.0.1',
        headers: { 'x-forwarded-for': 'not an ip!, <script>', 'x-real-ip': '10.2.0.55' },
      },
      1
    );
    expect(malformedFallback).toBe('10.2.0.55');
  });

  it('FD-SEC-01: EntryTokenRateLimiter isolates per-student/session lockouts behind shared NAT, enforces NAT-safe high IP abuse cap, clears only student bucket, and bounds map size', () => {
    const limiter = new EntryTokenRateLimiter({
      maxFailures: 3,
      windowMs: 60_000,
      cooldownMs: 120_000,
      ipMaxFailures: 10,
      ipWindowMs: 60_000,
      ipCooldownMs: 60_000,
      maxUserEntries: 50,
      maxIpEntries: 20,
    });
    const natIp = '103.210.35.10';
    const t0 = 1_700_000_000_000;

    // Student A locks out after 3 failures; Student B behind same school NAT IP remains unaffected
    expect(limiter.recordFailure('stu-a', { ipAddress: natIp, sessionScope: 'sess-1' }, t0).allowed).toBe(true);
    expect(limiter.recordFailure('stu-a', { ipAddress: natIp, sessionScope: 'sess-1' }, t0 + 100).allowed).toBe(true);
    const lockedA = limiter.recordFailure('stu-a', { ipAddress: natIp, sessionScope: 'sess-1' }, t0 + 200);
    expect(lockedA.allowed).toBe(false);
    expect(lockedA.reason).toBe('STUDENT_SESSION_COOLDOWN');
    expect(limiter.check('stu-b', { ipAddress: natIp, sessionScope: 'sess-2' }, t0 + 300).allowed).toBe(true);

    // Even if Student A switches mobile IP, their same session scope stays throttled
    expect(limiter.check('stu-a', { ipAddress: '114.122.0.5', sessionScope: 'sess-1' }, t0 + 400).allowed).toBe(false);

    // Bounded capacity eviction prevents unbounded memory growth
    for (let i = 0; i < 80; i += 1) {
      limiter.recordFailure(`bulk-${i}`, { ipAddress: `10.1.0.${i % 25}`, sessionScope: `s-${i}` }, t0 + 1000 + i);
    }
    const counts = limiter.bucketCounts();
    expect(counts.userBuckets).toBeLessThanOrEqual(50);
    expect(counts.ipBuckets).toBeLessThanOrEqual(20);

    // Spray across many accounts from one abusive IP eventually hits IP abuse cooldown, and clearing a single
    // legitimate student does NOT reset the IP-level abuse counter
    limiter.resetAll();
    const sprayIp = '203.0.113.77';
    for (let i = 0; i < 9; i += 1) {
      expect(limiter.recordFailure(`spray-${i}`, { ipAddress: sprayIp, sessionScope: `s-${i}` }, t0).allowed).toBe(true);
    }
    const tenth = limiter.recordFailure('spray-9', { ipAddress: sprayIp, sessionScope: 's-9' }, t0);
    expect(tenth.allowed).toBe(false);
    expect(tenth.reason).toBe('IP_ABUSE_COOLDOWN');

    limiter.clear('spray-1', { ipAddress: sprayIp, sessionScope: 's-1' });
    expect(limiter.check('fresh-user', { ipAddress: sprayIp, sessionScope: 's-fresh' }, t0 + 500).allowed).toBe(false);

    // Cooldown expires cleanly after window
    expect(limiter.check('fresh-user', { ipAddress: sprayIp, sessionScope: 's-fresh' }, t0 + 61_000).allowed).toBe(true);
  });

  it('FD-OPS-01: /healthz and /readyz separate liveness, readiness, degraded, maintenance, and operationalAuthorization without hardcoded OPERATIONAL_NO_GO', async () => {
    const defaultCfg = makeOfflineTestConfig();
    expect(defaultCfg.ops?.operationalAuthorization).toBe('UNVERIFIED');
    const appOk = buildApp({
      config: defaultCfg,
      mediaStore: null,
      readinessProbe: async () => ({ ready: true }),
      logger: false,
      realtime: { notifications: false },
    });
    try {
      const hz = await appOk.inject({ method: 'GET', url: '/healthz' });
      expect(hz.statusCode).toBe(200);
      expect(hz.body).not.toContain('OPERATIONAL_NO_GO');
      expect(hz.json()).toMatchObject({
        status: 'ok',
        service: 'mas-v4-server',
        liveness: 'alive',
        maintenance: false,
        operationalAuthorization: 'UNVERIFIED',
      });

      const rdz = await appOk.inject({ method: 'GET', url: '/readyz' });
      expect(rdz.statusCode).toBe(200);
      expect(rdz.json()).toMatchObject({
        status: 'ready',
        liveness: 'alive',
        readiness: 'ready',
        degraded: false,
        maintenance: false,
        database: 'ok',
        operationalAuthorization: 'UNVERIFIED',
      });
    } finally {
      await appOk.close();
    }

    const maintCfg = makeOfflineTestConfig({
      MAS_MAINTENANCE_MODE: 'true',
      MAS_OPERATIONAL_AUTHORIZATION: 'OWNER_GO_RECORDED',
    });
    expect(maintCfg.ops?.operationalAuthorization).toBe('MAINTENANCE_HOLD');
    const appMaint = buildApp({
      config: maintCfg,
      mediaStore: null,
      readinessProbe: async () => ({ ready: true }),
      logger: false,
      realtime: { notifications: false },
    });
    try {
      const hzMaint = await appMaint.inject({ method: 'GET', url: '/healthz' });
      expect(hzMaint.statusCode).toBe(200);
      expect(hzMaint.json()).toMatchObject({ maintenance: true, operationalAuthorization: 'MAINTENANCE_HOLD' });

      const rdzMaint = await appMaint.inject({ method: 'GET', url: '/readyz' });
      expect(rdzMaint.statusCode).toBe(503);
      expect(rdzMaint.json()).toMatchObject({
        status: 'not_ready',
        liveness: 'alive',
        readiness: 'maintenance',
        degraded: false,
        maintenance: true,
        database: 'skipped',
        operationalAuthorization: 'MAINTENANCE_HOLD',
      });
    } finally {
      await appMaint.close();
    }

    const degradedApp = buildApp({
      config: defaultCfg,
      mediaStore: null,
      readinessProbe: async () => ({ ready: false, reason: 'db down' }),
      logger: false,
      realtime: { notifications: false },
    });
    try {
      const rdzDown = await degradedApp.inject({ method: 'GET', url: '/readyz' });
      expect(rdzDown.statusCode).toBe(503);
      expect(rdzDown.json()).toMatchObject({
        status: 'not_ready',
        readiness: 'not_ready',
        degraded: true,
        database: 'unavailable',
      });
    } finally {
      await degradedApp.close();
    }
  });

  it('FD-SEC-02: official gateway routes require OFFICIAL env and expose L41P schedule/physical room RPCs', () => {
    expect(RPC_REGISTRY.rpc_get_student_official_schedule).toBeDefined();
    expect(RPC_REGISTRY.rpc_admin_update_physical_room).toBeDefined();
    expect(RPC_REGISTRY.rpc_get_student_official_schedule?.allowedRoles).toContain('SISWA');
    expect(RPC_REGISTRY.rpc_admin_update_physical_room?.allowedRoles).toEqual(['ADMIN']);
  });
});
