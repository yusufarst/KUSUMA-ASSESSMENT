import crypto from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';

export interface ParsedTraceparent {
  readonly version: '00';
  readonly traceId: string;
  readonly parentSpanId: string;
  readonly traceFlags: '00' | '01';
}

export interface RequestTraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly traceFlags: '00' | '01';
  readonly traceparent: string;
  readonly startedAtNs: bigint;
}

export interface RecordedOperationSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly operation: string;
  readonly method: string;
  readonly statusCode: number;
  readonly durationMs: number;
  readonly recordedAt: string;
}

export interface OperationMetricsSummary {
  readonly operation: string;
  readonly count: number;
  readonly errorCount: number;
  readonly lastStatusCode: number;
  readonly avgMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
  readonly lastSeenAt: string;
}

export interface OperationTracingSnapshot {
  readonly enabled: true;
  readonly maxSpans: number;
  readonly retainedSpans: number;
  readonly maxOperations: number;
  readonly totalRecordedCount: number;
  readonly operations: readonly OperationMetricsSummary[];
  readonly recentSpans: readonly RecordedOperationSpan[];
}

const TRACEPARENT_REGEX = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ALL_ZERO_TRACE_ID = '00000000000000000000000000000000';
const ALL_ZERO_SPAN_ID = '0000000000000000';

export const DEFAULT_MAX_TRACED_SPANS = 200;
export const DEFAULT_MAX_OPERATIONS = 64;
export const DEFAULT_MAX_DURATION_RESERVOIR = 256;

const TRACE_CONTEXT_KEY = Symbol('mas.ops.traceContext');

type TracedRequest = FastifyRequest & {
  [TRACE_CONTEXT_KEY]?: RequestTraceContext;
};

function randomNonZeroHex(byteLength: number): string {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const hex = crypto.randomBytes(byteLength).toString('hex');
    if (!/^0+$/.test(hex)) {
      return hex;
    }
  }
  return byteLength === 16
    ? '10000000000000000000000000000001'
    : '1000000000000001';
}

/**
 * Validates an inbound W3C `traceparent` header (version 00 only, lowercase hex,
 * non-zero trace-id and parent-id). Returns `null` when missing or malformed.
 */
export function parseTraceparentHeader(rawHeader: string | string[] | undefined): ParsedTraceparent | null {
  const raw = typeof rawHeader === 'string'
    ? rawHeader.trim()
    : Array.isArray(rawHeader) && typeof rawHeader[0] === 'string'
      ? rawHeader[0].trim()
      : '';
  if (!raw || raw.length > 64) {
    return null;
  }
  const match = TRACEPARENT_REGEX.exec(raw.toLowerCase());
  if (!match) {
    return null;
  }
  const traceId = match[1];
  const parentSpanId = match[2];
  const rawFlags = match[3];
  if (!traceId || !parentSpanId || !rawFlags) {
    return null;
  }
  if (traceId === ALL_ZERO_TRACE_ID || parentSpanId === ALL_ZERO_SPAN_ID) {
    return null;
  }
  const traceFlags: '00' | '01' = (Number.parseInt(rawFlags, 16) & 1) === 1 ? '01' : '00';
  return {
    version: '00',
    traceId,
    parentSpanId,
    traceFlags,
  };
}

export function createRequestTraceContext(rawTraceparent: string | string[] | undefined): RequestTraceContext {
  const parsed = parseTraceparentHeader(rawTraceparent);
  const traceId = parsed ? parsed.traceId : randomNonZeroHex(16);
  const spanId = randomNonZeroHex(8);
  const parentSpanId = parsed ? parsed.parentSpanId : null;
  const traceFlags: '00' | '01' = parsed ? parsed.traceFlags : '01';
  return {
    traceId,
    spanId,
    parentSpanId,
    traceFlags,
    traceparent: `00-${traceId}-${spanId}-${traceFlags}`,
    startedAtNs: process.hrtime.bigint(),
  };
}

/**
 * Normalizes a request path into a low-cardinality, PII-free operation label.
 * Strips query parameters and collapses dynamic UUID/numeric path segments.
 */
export function normalizeOperationLabel(method: string, routeTemplate: string | undefined, rawUrl: string): string {
  const upperMethod = (method || 'GET').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 12) || 'GET';
  const rawPath = (routeTemplate && routeTemplate.length > 0 ? routeTemplate : rawUrl.split('?')[0] ?? '/')
    .slice(0, 160);
  const normalizedPath = rawPath
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, '/:id')
    .replace(/\/[0-9]+(?=\/|$)/g, '/:n')
    .replace(/[^A-Za-z0-9/_.:-]/g, '_');
  const cleanPath = normalizedPath.startsWith('/') ? normalizedPath : `/${normalizedPath}`;
  return `${upperMethod} ${cleanPath}`;
}

export function computePercentile(sortedValues: readonly number[], percentile: number): number {
  if (sortedValues.length === 0) return 0;
  const clamped = Math.max(0, Math.min(1, percentile));
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil(clamped * sortedValues.length) - 1)
  );
  return Number((sortedValues[idx] ?? 0).toFixed(2));
}

interface InternalOpBucket {
  readonly operation: string;
  count: number;
  errorCount: number;
  lastStatusCode: number;
  totalDurationMs: number;
  maxMs: number;
  lastSeenAt: string;
  durations: number[];
}

export interface OperationTracerOptions {
  readonly maxSpans?: number;
  readonly maxOperations?: number;
  readonly maxDurationsPerOperation?: number;
}

export class OperationTracer {
  private readonly maxSpans: number;
  private readonly maxOperations: number;
  private readonly maxDurationsPerOperation: number;
  private readonly recentSpans: RecordedOperationSpan[] = [];
  private readonly opBuckets = new Map<string, InternalOpBucket>();
  private totalRecordedCount = 0;

  constructor(options: OperationTracingOptionsArg = {}) {
    this.maxSpans = Math.max(10, Math.min(1000, options.maxSpans ?? DEFAULT_MAX_TRACED_SPANS));
    this.maxOperations = Math.max(8, Math.min(256, options.maxOperations ?? DEFAULT_MAX_OPERATIONS));
    this.maxDurationsPerOperation = Math.max(
      16,
      Math.min(1024, options.maxDurationsPerOperation ?? DEFAULT_MAX_DURATION_RESERVOIR)
    );
  }

  record(span: RecordedOperationSpan): void {
    this.totalRecordedCount += 1;
    if (this.recentSpans.length >= this.maxSpans) {
      this.recentSpans.shift();
    }
    this.recentSpans.push(span);

    let bucket = this.opBuckets.get(span.operation);
    if (!bucket) {
      if (this.opBuckets.size >= this.maxOperations) {
        const oldestKey = this.opBuckets.keys().next().value;
        if (oldestKey !== undefined) {
          this.opBuckets.delete(oldestKey);
        }
      }
      bucket = {
        operation: span.operation,
        count: 0,
        errorCount: 0,
        lastStatusCode: span.statusCode,
        totalDurationMs: 0,
        maxMs: 0,
        lastSeenAt: span.recordedAt,
        durations: [],
      };
      this.opBuckets.set(span.operation, bucket);
    }

    bucket.count += 1;
    if (span.statusCode >= 500) {
      bucket.errorCount += 1;
    }
    bucket.lastStatusCode = span.statusCode;
    bucket.totalDurationMs += span.durationMs;
    if (span.durationMs > bucket.maxMs) {
      bucket.maxMs = span.durationMs;
    }
    bucket.lastSeenAt = span.recordedAt;
    if (bucket.durations.length >= this.maxDurationsPerOperation) {
      bucket.durations.shift();
    }
    bucket.durations.push(span.durationMs);
  }

  snapshot(): OperationTracingSnapshot {
    const operations: OperationMetricsSummary[] = Array.from(this.opBuckets.values())
      .map((b) => {
        const sorted = [...b.durations].sort((a, c) => a - c);
        return {
          operation: b.operation,
          count: b.count,
          errorCount: b.errorCount,
          lastStatusCode: b.lastStatusCode,
          avgMs: b.count > 0 ? Number((b.totalDurationMs / b.count).toFixed(2)) : 0,
          p50Ms: computePercentile(sorted, 0.5),
          p95Ms: computePercentile(sorted, 0.95),
          maxMs: Number(b.maxMs.toFixed(2)),
          lastSeenAt: b.lastSeenAt,
        };
      })
      .sort((a, b) => b.count - a.count || b.p95Ms - a.p95Ms);

    return {
      enabled: true,
      maxSpans: this.maxSpans,
      retainedSpans: this.recentSpans.length,
      maxOperations: this.maxOperations,
      totalRecordedCount: this.totalRecordedCount,
      operations,
      recentSpans: [...this.recentSpans].reverse().slice(0, 20),
    };
  }
}

export type OperationTracingOptionsArg = OperationTracerOptions;

export function createOperationTracer(options: OperationTracerOptions = {}): OperationTracer {
  return new OperationTracer(options);
}

export function getRequestTraceContext(request: FastifyRequest): RequestTraceContext | null {
  return (request as TracedRequest)[TRACE_CONTEXT_KEY] ?? null;
}

/**
 * Installs lightweight W3C `traceparent` propagation and bounded per-operation
 * latency tracing hooks onto Fastify without modifying `config/env.ts` or
 * logging sensitive request payloads.
 */
export function installOperationTracing(app: FastifyInstance, tracer: OperationTracer): void {
  app.addHook('onRequest', async (request, reply) => {
    const ctx = createRequestTraceContext(request.headers.traceparent);
    (request as TracedRequest)[TRACE_CONTEXT_KEY] = ctx;
    reply.header('traceparent', ctx.traceparent);
  });

  app.addHook('onSend', async (request, reply, payload) => {
    const ctx = (request as TracedRequest)[TRACE_CONTEXT_KEY];
    if (ctx && !reply.hasHeader('traceparent')) {
      reply.header('traceparent', ctx.traceparent);
    }
    return payload;
  });

  app.addHook('onResponse', async (request, reply) => {
    const ctx = (request as TracedRequest)[TRACE_CONTEXT_KEY];
    if (!ctx) return;
    const elapsedNs = process.hrtime.bigint() - ctx.startedAtNs;
    const durationMs = Number((Number(elapsedNs) / 1_000_000).toFixed(2));
    const routeUrl = request.routeOptions?.url;
    tracer.record({
      traceId: ctx.traceId,
      spanId: ctx.spanId,
      parentSpanId: ctx.parentSpanId,
      operation: normalizeOperationLabel(request.method, routeUrl, request.url),
      method: request.method.toUpperCase(),
      statusCode: reply.statusCode,
      durationMs: Math.max(0, durationMs),
      recordedAt: new Date().toISOString(),
    });
  });
}
