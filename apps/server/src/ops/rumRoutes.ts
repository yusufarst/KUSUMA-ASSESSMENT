import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assertCsrfIfCookieTransport } from '../auth/middleware.js';
import type { AuthService } from '../auth/service.js';
import type { AuthDbPool } from '../auth/types.js';
import type { ServerConfig } from '../config/env.js';
import {
  assertOfficialEnvironmentRequest,
  authenticateGatewayCaller,
  authenticateOfficialGatewayClaimsOnly,
} from '../simulation/routes.js';
import { callVerifiedJsonRpc, mapSl5Error, sendSl5Error, sendSl5Json } from '../sl5/http.js';
import { computePercentile, getRequestTraceContext, type OperationTracer } from './tracing.js';

export const OPS_RUM_INGEST_PATH = '/api/ops/rum';
export const ADMIN_OBSERVABILITY_PATH = '/api/admin/observability';

export const RUM_RETENTION_MS = 24 * 60 * 60 * 1000;
export const RUM_MAX_ROUTE_BUCKETS = 32;
export const RUM_MAX_SAMPLES_PER_BUCKET = 256;
export const RUM_MAX_SAMPLES_PER_POST = 20;
export const RUM_RATE_LIMIT_WINDOW_MS = 60_000;
export const RUM_RATE_LIMIT_MAX_EVENTS = 60;

const SAFE_ROUTE_REGEX = /^\/[a-z0-9/_-]{0,64}$/;

const RumSampleSchema = z.object({
  route: z.string().trim().min(1).max(65).regex(SAFE_ROUTE_REGEX, 'Rute RUM tidak valid.'),
  role: z.enum(['ANON', 'ADMIN', 'GURU', 'PENGAWAS', 'SISWA']).optional().default('ANON'),
  deviceClass: z.enum(['MOBILE', 'TABLET', 'DESKTOP']).optional().default('DESKTOP'),
  lcpMs: z.number().finite().min(0).max(120_000).optional(),
  cls: z.number().finite().min(0).max(10).optional(),
  inpMs: z.number().finite().min(0).max(60_000).optional(),
  ttfbMs: z.number().finite().min(0).max(60_000).optional(),
  apiP95Ms: z.number().finite().min(0).max(60_000).optional(),
}).strict();

const RumIngestBodySchema = z.object({
  samples: z.array(RumSampleSchema).min(1).max(RUM_MAX_SAMPLES_PER_POST),
}).strict();

type ValidatedRumSample = z.infer<typeof RumSampleSchema>;

interface StoredMetricPoint {
  readonly value: number;
  readonly recordedAtMs: number;
}

interface InternalRumBucket {
  readonly key: string;
  readonly route: string;
  readonly deviceClass: 'MOBILE' | 'TABLET' | 'DESKTOP';
  totalAccepted: number;
  lastSeenAtMs: number;
  lcp: StoredMetricPoint[];
  cls: StoredMetricPoint[];
  inp: StoredMetricPoint[];
  ttfb: StoredMetricPoint[];
  apiP95: StoredMetricPoint[];
}

export interface RumBucketSummary {
  readonly route: string;
  readonly deviceClass: 'MOBILE' | 'TABLET' | 'DESKTOP';
  readonly samples: number;
  readonly lcpP75Ms: number | null;
  readonly clsP75: number | null;
  readonly inpP75Ms: number | null;
  readonly ttfbP75Ms: number | null;
  readonly apiP95P75Ms: number | null;
  readonly lastSeenAt: string;
}

export interface LocalRumSnapshot {
  readonly enabled: true;
  readonly retentionHours: number;
  readonly maxBuckets: number;
  readonly maxSamplesPerBucket: number;
  readonly activeBuckets: number;
  readonly totalAcceptedSamples: number;
  readonly droppedByRateLimit: number;
  readonly overall: {
    readonly samples: number;
    readonly lcpP75Ms: number | null;
    readonly clsP75: number | null;
    readonly inpP75Ms: number | null;
    readonly ttfbP75Ms: number | null;
  };
  readonly buckets: readonly RumBucketSummary[];
}

interface RateWindowEntry {
  windowStartMs: number;
  count: number;
}

function pushBoundedMetric(
  target: StoredMetricPoint[],
  value: number | undefined,
  recordedAtMs: number,
  maxSamples: number
): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) return;
  if (target.length >= maxSamples) {
    target.shift();
  }
  target.push({ value, recordedAtMs });
}

function pruneMetricArray(target: StoredMetricPoint[], cutoffMs: number): StoredMetricPoint[] {
  let firstKeep = 0;
  while (firstKeep < target.length && (target[firstKeep]?.recordedAtMs ?? 0) < cutoffMs) {
    firstKeep += 1;
  }
  return firstKeep === 0 ? target : target.slice(firstKeep);
}

function summarizeSeries(points: readonly StoredMetricPoint[], precision = 2): number | null {
  if (points.length === 0) return null;
  const sorted = points.map((p) => p.value).sort((a, b) => a - b);
  return Number(computePercentile(sorted, 0.75).toFixed(precision));
}

export interface LocalRumCollectorOptions {
  readonly retentionMs?: number;
  readonly maxBuckets?: number;
  readonly maxSamplesPerBucket?: number;
}

/**
 * Privacy-preserving in-memory aggregated RUM collector (`PERF-33`).
 * Stores only coarse route/device Web Vitals quantiles (no PII, no raw User-Agent,
 * no session IDs) under a strict 24h retention and bucket capacity cap.
 */
export class LocalRumCollector {
  private readonly retentionMs: number;
  private readonly maxBuckets: number;
  private readonly maxSamplesPerBucket: number;
  private readonly buckets = new Map<string, InternalRumBucket>();
  private readonly rateWindows = new Map<string, RateWindowEntry>();
  private totalAcceptedSamples = 0;
  private droppedByRateLimit = 0;

  constructor(options: LocalRumCollectorOptions = {}) {
    this.retentionMs = Math.max(60_000, options.retentionMs ?? RUM_RETENTION_MS);
    this.maxBuckets = Math.max(4, Math.min(128, options.maxBuckets ?? RUM_MAX_ROUTE_BUCKETS));
    this.maxSamplesPerBucket = Math.max(16, Math.min(512, options.maxSamplesPerBucket ?? RUM_MAX_SAMPLES_PER_BUCKET));
  }

  checkAndConsumeRateLimit(rateKey: string, batchSize: number, nowMs = Date.now()): boolean {
    if (this.rateWindows.size > 512) {
      for (const [k, v] of this.rateWindows.entries()) {
        if (nowMs - v.windowStartMs >= RUM_RATE_LIMIT_WINDOW_MS) {
          this.rateWindows.delete(k);
        }
      }
      if (this.rateWindows.size > 512) {
        this.rateWindows.clear();
      }
    }
    const existing = this.rateWindows.get(rateKey);
    if (!existing || nowMs - existing.windowStartMs >= RUM_RATE_LIMIT_WINDOW_MS) {
      if (batchSize > RUM_RATE_LIMIT_MAX_EVENTS) {
        this.droppedByRateLimit += batchSize;
        return false;
      }
      this.rateWindows.set(rateKey, { windowStartMs: nowMs, count: batchSize });
      return true;
    }
    if (existing.count + batchSize > RUM_RATE_LIMIT_MAX_EVENTS) {
      this.droppedByRateLimit += batchSize;
      return false;
    }
    existing.count += batchSize;
    return true;
  }

  ingest(samples: readonly ValidatedRumSample[], nowMs = Date.now()): number {
    this.pruneExpired(nowMs);
    let accepted = 0;

    for (const s of samples) {
      const hasAnyMetric =
        s.lcpMs !== undefined ||
        s.cls !== undefined ||
        s.inpMs !== undefined ||
        s.ttfbMs !== undefined ||
        s.apiP95Ms !== undefined;
      if (!hasAnyMetric) continue;

      const key = `${s.route}|${s.deviceClass}`;
      let bucket = this.buckets.get(key);
      if (!bucket) {
        if (this.buckets.size >= this.maxBuckets) {
          const oldestKey = this.buckets.keys().next().value;
          if (oldestKey !== undefined) {
            this.buckets.delete(oldestKey);
          }
        }
        bucket = {
          key,
          route: s.route,
          deviceClass: s.deviceClass,
          totalAccepted: 0,
          lastSeenAtMs: nowMs,
          lcp: [],
          cls: [],
          inp: [],
          ttfb: [],
          apiP95: [],
        };
        this.buckets.set(key, bucket);
      }

      bucket.totalAccepted += 1;
      bucket.lastSeenAtMs = nowMs;
      pushBoundedMetric(bucket.lcp, s.lcpMs, nowMs, this.maxSamplesPerBucket);
      pushBoundedMetric(bucket.cls, s.cls, nowMs, this.maxSamplesPerBucket);
      pushBoundedMetric(bucket.inp, s.inpMs, nowMs, this.maxSamplesPerBucket);
      pushBoundedMetric(bucket.ttfb, s.ttfbMs, nowMs, this.maxSamplesPerBucket);
      pushBoundedMetric(bucket.apiP95, s.apiP95Ms, nowMs, this.maxSamplesPerBucket);
      accepted += 1;
    }

    this.totalAcceptedSamples += accepted;
    return accepted;
  }

  pruneExpired(nowMs = Date.now()): void {
    const cutoffMs = nowMs - this.retentionMs;
    for (const [key, b] of this.buckets.entries()) {
      b.lcp = pruneMetricArray(b.lcp, cutoffMs);
      b.cls = pruneMetricArray(b.cls, cutoffMs);
      b.inp = pruneMetricArray(b.inp, cutoffMs);
      b.ttfb = pruneMetricArray(b.ttfb, cutoffMs);
      b.apiP95 = pruneMetricArray(b.apiP95, cutoffMs);
      if (
        b.lastSeenAtMs < cutoffMs ||
        (b.lcp.length === 0 && b.cls.length === 0 && b.inp.length === 0 && b.ttfb.length === 0 && b.apiP95.length === 0)
      ) {
        this.buckets.delete(key);
      }
    }
  }

  snapshot(nowMs = Date.now()): LocalRumSnapshot {
    this.pruneExpired(nowMs);

    const allLcp: StoredMetricPoint[] = [];
    const allCls: StoredMetricPoint[] = [];
    const allInp: StoredMetricPoint[] = [];
    const allTtfb: StoredMetricPoint[] = [];

    const buckets: RumBucketSummary[] = [];
    for (const b of this.buckets.values()) {
      allLcp.push(...b.lcp);
      allCls.push(...b.cls);
      allInp.push(...b.inp);
      allTtfb.push(...b.ttfb);
      buckets.push({
        route: b.route,
        deviceClass: b.deviceClass,
        samples: b.totalAccepted,
        lcpP75Ms: summarizeSeries(b.lcp, 2),
        clsP75: summarizeSeries(b.cls, 4),
        inpP75Ms: summarizeSeries(b.inp, 2),
        ttfbP75Ms: summarizeSeries(b.ttfb, 2),
        apiP95P75Ms: summarizeSeries(b.apiP95, 2),
        lastSeenAt: new Date(b.lastSeenAtMs).toISOString(),
      });
    }

    buckets.sort((a, b) => b.samples - a.samples || a.route.localeCompare(b.route));

    return {
      enabled: true,
      retentionHours: Math.round(this.retentionMs / 3_600_000),
      maxBuckets: this.maxBuckets,
      maxSamplesPerBucket: this.maxSamplesPerBucket,
      activeBuckets: buckets.length,
      totalAcceptedSamples: this.totalAcceptedSamples,
      droppedByRateLimit: this.droppedByRateLimit,
      overall: {
        samples: this.totalAcceptedSamples,
        lcpP75Ms: summarizeSeries(allLcp, 2),
        clsP75: summarizeSeries(allCls, 4),
        inpP75Ms: summarizeSeries(allInp, 2),
        ttfbP75Ms: summarizeSeries(allTtfb, 2),
      },
      buckets,
    };
  }
}

export function createLocalRumCollector(options: LocalRumCollectorOptions = {}): LocalRumCollector {
  return new LocalRumCollector(options);
}

export interface OpsRumAndObservabilityDeps {
  readonly config: ServerConfig;
  readonly pool: AuthDbPool;
  readonly authService: AuthService;
  readonly tracer: OperationTracer;
  readonly rumCollector?: LocalRumCollector;
}

export function registerOpsRumAndObservabilityRoutes(
  app: FastifyInstance,
  deps: OpsRumAndObservabilityDeps
): { readonly rumCollector: LocalRumCollector } {
  const { config, pool, authService, tracer } = deps;
  const rumCollector = deps.rumCollector ?? createLocalRumCollector();

  app.post(OPS_RUM_INGEST_PATH, { bodyLimit: 8192 }, async (request, reply) => {
    try {
      const claimOnly = authenticateOfficialGatewayClaimsOnly(request, authService, config);
      let rateSubject: string;

      if (claimOnly) {
        assertCsrfIfCookieTransport(request, config);
        await callVerifiedJsonRpc(pool, { claimContext: claimOnly.claimContext }, `SELECT jsonb_build_object('ok', TRUE) AS result;`, [], {
          requiredRoles: ['ADMIN', 'GURU', 'PENGAWAS', 'SISWA'],
          statementTimeoutMs: 4_000,
        });
        rateSubject = claimOnly.claims.sid;
      } else {
        const authCtx = await authenticateGatewayCaller(request, authService, config, {
          allowMustChangePassword: false,
          requiredRoles: ['ADMIN', 'GURU', 'PENGAWAS', 'SISWA'],
        });
        assertOfficialEnvironmentRequest(request, authCtx);
        rateSubject = authCtx.session.sessionId;
      }

      const parsed = RumIngestBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return sendSl5Error(reply, request, 400, 'INVALID_RUM_PAYLOAD', 'Payload RUM lokal tidak memenuhi skema.');
      }

      const clientIp = request.ip || 'unknown';
      const allowed = rumCollector.checkAndConsumeRateLimit(
        `${rateSubject}:${clientIp}`,
        parsed.data.samples.length
      );
      if (!allowed) {
        return sendSl5Error(
          reply,
          request,
          429,
          'RUM_RATE_LIMIT_EXCEEDED',
          'Batas pengiriman telemetri RUM lokal tercapai.'
        );
      }

      const accepted = rumCollector.ingest(parsed.data.samples);
      const traceCtx = getRequestTraceContext(request);

      return sendSl5Json(reply, 202, {
        ok: true,
        accepted,
        dropped: parsed.data.samples.length - accepted,
        traceparent: traceCtx?.traceparent ?? null,
      });
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  app.get(ADMIN_OBSERVABILITY_PATH, async (request, reply) => {
    try {
      const callerCtx = await authenticateGatewayCaller(request, authService, config, {
        allowMustChangePassword: false,
        requiredRoles: ['ADMIN'],
      });
      assertOfficialEnvironmentRequest(request, callerCtx);

      return sendSl5Json(reply, 200, {
        ok: true,
        serverNow: new Date().toISOString(),
        tracing: tracer.snapshot(),
        rum: rumCollector.snapshot(),
      });
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  return { rumCollector };
}
