import type { QueryResult, QueryResultRow } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { signAccessToken } from '../src/auth/jwt.js';
import type { ApprovedAppRole, AuthDbPool, AuthPoolClient } from '../src/auth/types.js';
import { validateEnv, type ServerConfig } from '../src/config/env.js';
import {
  ADMIN_OBSERVABILITY_PATH,
  LocalRumCollector,
  OPS_RUM_INGEST_PATH,
  RUM_MAX_SAMPLES_PER_POST,
  RUM_RATE_LIMIT_MAX_EVENTS,
} from '../src/ops/rumRoutes.js';
import {
  createOperationTracer,
  normalizeOperationLabel,
  parseTraceparentHeader,
} from '../src/ops/tracing.js';

const UUID_ADM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UUID_GRU = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_SIS = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function makeCfg(): ServerConfig {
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
  });
}

function makePool(): AuthDbPool {
  return {
    totalCount: 4,
    idleCount: 3,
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
          if (t === 'BEGIN') return { command: 'BEGIN', rowCount: 0, oid: 0, fields: [], rows: [] };
          if (t === 'COMMIT') return { command: 'COMMIT', rowCount: 0, oid: 0, fields: [], rows: [] };
          if (t === 'ROLLBACK' || t.startsWith('RESET ALL') || t.startsWith('SET LOCAL')) {
            return { command: 'SET', rowCount: 0, oid: 0, fields: [], rows: [] };
          }
          if (sql.includes('VALIDATE_SESSION')) {
            const p = JSON.parse(String(values?.[0] ?? '{}')) as { session_id?: string };
            const role: ApprovedAppRole =
              p.session_id === UUID_ADM ? 'ADMIN' : p.session_id === UUID_GRU ? 'GURU' : 'SISWA';
            return {
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
              rows: [
                {
                  result: {
                    valid: true,
                    user_id: p.session_id,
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
                    last_reauth_at: null,
                    device_id: 'd1',
                    client_type: 'WEB_BROWSER',
                  },
                } as unknown as R,
              ],
            };
          }
          return { command: 'SELECT', rowCount: 1, oid: 0, fields: [], rows: [{ result: { ok: true } } as unknown as R] };
        },
      };
    },
  };
}

function signTok(cfg: ServerConfig, role: ApprovedAppRole, id: string, accountEnv: 'OFFICIAL' | 'SIMULATION' = 'OFFICIAL'): string {
  return signAccessToken(
    { userId: id, sessionId: id, sessionVersion: 1, authVersion: 1, appRole: role, accountEnv },
    cfg.auth.jwtSecret,
    600,
    Math.floor(Date.now() / 1000)
  );
}

describe('PERF-32 & PERF-33: W3C traceparent tracing and privacy-preserving local RUM', () => {
  const appsToClose: Array<ReturnType<typeof buildApp>> = [];

  afterEach(async () => {
    while (appsToClose.length > 0) {
      await appsToClose.pop()!.close();
    }
  });

  it('validates W3C traceparent strictly and normalizes operation paths without query strings or PII', () => {
    const valid = parseTraceparentHeader('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
    expect(valid).toEqual({
      version: '00',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      parentSpanId: '00f067aa0ba902b7',
      traceFlags: '01',
    });

    expect(parseTraceparentHeader('00-00000000000000000000000000000000-00f067aa0ba902b7-01')).toBeNull();
    expect(parseTraceparentHeader('00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01')).toBeNull();
    expect(parseTraceparentHeader('01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')).toBeNull();
    expect(parseTraceparentHeader('malformed-header')).toBeNull();

    expect(
      normalizeOperationLabel(
        'GET',
        undefined,
        `/api/exams/${UUID_SIS}/items/12345?token=secret-token&nisn=99887766`
      )
    ).toBe('GET /api/exams/:id/items/:n');
  });

  it('bounds tracer spans/operations ring buffers and computes deterministic latency quantiles', () => {
    const tracer = createOperationTracer({ maxSpans: 10, maxOperations: 8, maxDurationsPerOperation: 32 });
    for (let i = 1; i <= 25; i += 1) {
      tracer.record({
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: `00000000000000${String(i).padStart(2, '0')}`,
        parentSpanId: null,
        operation: i % 2 === 0 ? 'GET /healthz' : 'POST /api/ops/rum',
        method: i % 2 === 0 ? 'GET' : 'POST',
        statusCode: i === 25 ? 500 : 200,
        durationMs: i * 2,
        recordedAt: '2026-12-06T12:00:00.000Z',
      });
    }
    const snap = tracer.snapshot();
    expect(snap.enabled).toBe(true);
    expect(snap.totalRecordedCount).toBe(25);
    expect(snap.retainedSpans).toBe(10);
    expect(snap.operations.length).toBe(2);
    const rumOp = snap.operations.find((o) => o.operation === 'POST /api/ops/rum');
    expect(rumOp?.errorCount).toBe(1);
    expect(rumOp?.p95Ms).toBeGreaterThanOrEqual(rumOp?.p50Ms ?? 0);
  });

  it('enforces bounded capacity, retention expiration, and strict rate limiting in LocalRumCollector', () => {
    const collector = new LocalRumCollector({ retentionMs: 60_000, maxBuckets: 4, maxSamplesPerBucket: 16 });
    const t0 = 1_700_000_000_000;

    collector.ingest(
      [
        { route: '/login', role: 'ANON', deviceClass: 'MOBILE', lcpMs: 320, cls: 0.02, inpMs: 28, ttfbMs: 45 },
        { route: '/admin/server-health', role: 'ADMIN', deviceClass: 'DESKTOP', lcpMs: 410, cls: 0.01, ttfbMs: 60 },
      ],
      t0
    );
    const snapActive = collector.snapshot(t0 + 10_000);
    expect(snapActive.activeBuckets).toBe(2);
    expect(snapActive.totalAcceptedSamples).toBe(2);
    expect(snapActive.overall.lcpP75Ms).toBe(410);

    // Retention cutoff evicts expired samples cleanly
    const snapExpired = collector.snapshot(t0 + 65_000);
    expect(snapExpired.activeBuckets).toBe(0);

    // Rate limiting caps flood attempts fail-closed
    expect(collector.checkAndConsumeRateLimit('sess-1', RUM_RATE_LIMIT_MAX_EVENTS, t0)).toBe(true);
    expect(collector.checkAndConsumeRateLimit('sess-1', 1, t0 + 1000)).toBe(false);
    expect(collector.snapshot(t0 + 1000).droppedByRateLimit).toBe(1);
  });

  it('propagates traceparent end-to-end and protects /api/ops/rum and /api/admin/observability routes', async () => {
    const cfg = makeCfg();
    const pool = makePool();
    const app = buildApp({
      config: cfg,
      pool,
      mediaStore: null,
      logger: false,
      realtime: { notifications: false },
      readinessProbe: async () => ({ ready: true }),
    });
    appsToClose.push(app);

    // 1. Inbound W3C traceparent propagates traceId with new spanId on /healthz
    const inboundTraceId = '11223344556677889900aabbccddeeff';
    const inboundParentId = '0102030405060708';
    const healthRes = await app.inject({
      method: 'GET',
      url: '/healthz',
      headers: { traceparent: `00-${inboundTraceId}-${inboundParentId}-01` },
    });
    expect(healthRes.statusCode).toBe(200);
    const outTp = String(healthRes.headers.traceparent ?? '');
    const parsedOut = parseTraceparentHeader(outTp);
    expect(parsedOut?.traceId).toBe(inboundTraceId);
    expect(parsedOut?.parentSpanId).not.toBe(inboundParentId);

    // 2. Unauthenticated RUM & observability requests fail closed (401)
    const unauthRum = await app.inject({
      method: 'POST',
      url: OPS_RUM_INGEST_PATH,
      payload: { samples: [{ route: '/login', lcpMs: 300 }] },
    });
    expect(unauthRum.statusCode).toBe(401);

    const unauthObs = await app.inject({ method: 'GET', url: ADMIN_OBSERVABILITY_PATH });
    expect(unauthObs.statusCode).toBe(401);

    // 3. Non-ADMIN denied on /api/admin/observability (403)
    const siswaToken = signTok(cfg, 'SISWA', UUID_SIS);
    const siswaObs = await app.inject({
      method: 'GET',
      url: ADMIN_OBSERVABILITY_PATH,
      headers: { authorization: `Bearer ${siswaToken}` },
    });
    expect(siswaObs.statusCode).toBe(403);

    // 4. Simulation token/header rejected fail-closed (403)
    const simToken = signTok(cfg, 'SISWA', UUID_SIS, 'SIMULATION');
    const simRum = await app.inject({
      method: 'POST',
      url: OPS_RUM_INGEST_PATH,
      headers: { authorization: `Bearer ${simToken}` },
      payload: { samples: [{ route: '/student', lcpMs: 280 }] },
    });
    expect(simRum.statusCode).toBe(403);

    // 5. Rejects unknown/PII properties and oversized sample arrays (400)
    const invalidRum = await app.inject({
      method: 'POST',
      url: OPS_RUM_INGEST_PATH,
      headers: { authorization: `Bearer ${siswaToken}` },
      payload: {
        samples: [{ route: '/student', lcpMs: 250, nisn: '123456' }],
      },
    });
    expect(invalidRum.statusCode).toBe(400);

    const tooManySamples = Array.from({ length: RUM_MAX_SAMPLES_PER_POST + 1 }, () => ({
      route: '/student',
      lcpMs: 200,
    }));
    const overBatchRum = await app.inject({
      method: 'POST',
      url: OPS_RUM_INGEST_PATH,
      headers: { authorization: `Bearer ${siswaToken}` },
      payload: { samples: tooManySamples },
    });
    expect(overBatchRum.statusCode).toBe(400);

    // 6. Valid SISWA & GURU RUM ingestion succeeds (202) and ADMIN reads aggregated snapshot
    const guruToken = signTok(cfg, 'GURU', UUID_GRU);
    const okRum = await app.inject({
      method: 'POST',
      url: OPS_RUM_INGEST_PATH,
      headers: { authorization: `Bearer ${guruToken}` },
      payload: {
        samples: [
          { route: '/teacher/packages', role: 'GURU', deviceClass: 'DESKTOP', lcpMs: 390, cls: 0.015, inpMs: 32, ttfbMs: 42 },
          { route: '/student/exam', role: 'SISWA', deviceClass: 'MOBILE', lcpMs: 440, cls: 0.01, inpMs: 48, apiP95Ms: 85 },
        ],
      },
    });
    expect(okRum.statusCode).toBe(202);
    expect(okRum.json().accepted).toBe(2);
    expect(parseTraceparentHeader(String(okRum.headers.traceparent ?? ''))).not.toBeNull();

    const adminToken = signTok(cfg, 'ADMIN', UUID_ADM);
    const adminObs = await app.inject({
      method: 'GET',
      url: ADMIN_OBSERVABILITY_PATH,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(adminObs.statusCode).toBe(200);
    const obsBody = adminObs.json();
    expect(obsBody.ok).toBe(true);
    expect(obsBody.rum.totalAcceptedSamples).toBe(2);
    expect(obsBody.rum.buckets.length).toBe(2);
    expect(obsBody.tracing.totalRecordedCount).toBeGreaterThanOrEqual(4);
    expect(obsBody.tracing.operations.some((op: { operation: string }) => op.operation.includes('/healthz'))).toBe(true);
  });
});
