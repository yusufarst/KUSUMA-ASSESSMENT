import crypto from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { ServerConfig } from './config/env.js';
import { createRuntimePool, verifyDatabaseReadiness } from './db/pool.js';
import { registerAuthRoutes } from './auth/routes.js';
import { withInternalAuthRpc } from './auth/internalAuthDb.js';
import { createAuthService, type AuthService } from './auth/service.js';
import { AuthServiceError, type ApprovedAppRole, type AuthDbPool } from './auth/types.js';
import { extractBearerToken } from './auth/middleware.js';
import { extractTrustedClientIp } from './auth/rateLimiter.js';
import { evaluateNetworkAllowlist } from './auth/trustedIp.js';
import { registerExamRoutes } from './exam/routes.js';
import { GatewayError } from './gateway/errors.js';
import { registerGatewayRoutes } from './gateway/routes.js';
import { ApiAdmissionLimiter, classifyApiRequest } from './security/apiAdmissionLimiter.js';
import { registerSimulationRoutes } from './simulation/routes.js';
import { registerLcrRoutes } from './lcr/routes.js';
import { registerScoringRoutes } from './scoring/routes.js';
import { LocalMediaStore } from './media/localStore.js';
import { registerMediaRoutes } from './media/routes.js';
import { registerAnnouncementRoutes } from './ops/announcementRoutes.js';
import { registerAdminCatalogRoutes } from './catalog/routes.js';
import { registerOpsHealthRoutes } from './ops/healthRoutes.js';
import { MonitoringProjectionCache } from './monitoring/projectionCache.js';
import { createOperationTracer, installOperationTracing } from './ops/tracing.js';
import { registerOpsRumAndObservabilityRoutes } from './ops/rumRoutes.js';
import { PgOutboxNotificationListener, RealtimeHub, type RealtimeHubOptions } from './realtime/hub.js';
import { createVerifiedRealtimeFetcher, registerRealtimeRoutes } from './realtime/routes.js';

export interface BuildAppOptions {
  config: ServerConfig;
  pool?: Pool | AuthDbPool;
  authService?: AuthService;
  readinessProbe?: () => Promise<{ ready: boolean; reason?: string }>;
  logger?: boolean;
  /** SL5: inject a media store (tests) or `null` to force fail-closed; defaults to config.media. */
  mediaStore?: LocalMediaStore | null;
  /** SL5: realtime tuning (tests) and LISTEN/NOTIFY wake-ups (default on). */
  realtime?: Partial<Omit<RealtimeHubOptions, 'fetcher'>> & { notifications?: boolean };
}

export function buildApp(options: BuildAppOptions): FastifyInstance {
  const { config } = options;
  const pool = options.pool ?? createRuntimePool(config.db);
  const ownsPool = !options.pool;
  const runReadiness =
    options.readinessProbe ??
    (() =>
      verifyDatabaseReadiness(pool as Pool, {
        expectedEnvironment: config.nodeEnv === 'production' ? 'PRODUCTION' : 'NON_PRODUCTION',
      }));

  const app = Fastify({
    logger:
      options.logger === false
        ? false
        : {
            level: config.nodeEnv === 'production' ? 'info' : 'debug',
            redact: {
              paths: [
                'req.headers.authorization',
                'req.headers.cookie',
                'req.headers["x-bootstrap-secret"]',
                'body.password',
                'body.current_password',
                'body.new_password',
                'body.refresh_token',
                'body.refreshToken',
                'body.initial_password',
                'body.reauth_password',
                'body.transfer_ticket',
                'body.kunci_jawaban',
                'body.token_code',
                'body.p_qr_payload',
                'body.qr_payload',
                'body.p_token_code',
                'body.p_session_token',
                'body.session_token',
                'body.reauthPassword',
                'req.headers["x-csrf-token"]',
                'req.headers["x-reauth-password"]',
                'res.headers["set-cookie"]',
              ],
              censor: '[REDACTED]',
            },
          },
    requestIdHeader: 'x-request-id',
    genReqId: () => crypto.randomUUID(),
  });

  const operationTracer = createOperationTracer();
  installOperationTracing(app, operationTracer);

  app.addHook('onSend', async (_request, reply) => {
    reply.header('X-Request-Id', _request.id);
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AuthServiceError || error instanceof GatewayError) {
      if (error.extraHeaders) {
        for (const [k, v] of Object.entries(error.extraHeaders)) {
          reply.header(k, v);
        }
      }
      return reply.code(error.statusCode).send({
        error: error.code,
        code: error.code,
        message: error.message,
        ...(error.details ?? {}),
        requestId: request.id,
      });
    }
    request.log.error({ reqId: request.id, errCode: (error as { code?: string }).code ?? 'INTERNAL_ERROR' }, 'Unhandled request error');
    const statusCode =
      typeof (error as { statusCode?: unknown }).statusCode === 'number' &&
      (error as { statusCode: number }).statusCode >= 400 &&
      (error as { statusCode: number }).statusCode < 600
        ? (error as { statusCode: number }).statusCode
        : 500;

    return reply.code(statusCode).send({
      error: statusCode >= 500 ? 'INTERNAL_SERVER_ERROR' : 'BAD_REQUEST',
      message: statusCode >= 500 ? 'Terjadi kesalahan internal pada server.' : 'Permintaan tidak dapat diproses.',
      requestId: request.id,
      operationalAuthorization: config.ops?.operationalAuthorization ?? 'UNVERIFIED',
    });
  });

  app.get('/healthz', async (_request, reply) => {
    const maintenance = Boolean(config.ops?.maintenanceMode);
    return reply.code(200).send({
      status: 'ok',
      service: 'mas-v4-server',
      liveness: 'alive',
      maintenance,
      operationalAuthorization: config.ops?.operationalAuthorization ?? 'UNVERIFIED',
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/readyz', async (_request, reply) => {
    const maintenance = Boolean(config.ops?.maintenanceMode);
    const operationalAuthorization = config.ops?.operationalAuthorization ?? 'UNVERIFIED';
    if (maintenance) {
      return reply.code(503).send({
        status: 'not_ready',
        liveness: 'alive',
        readiness: 'maintenance',
        degraded: false,
        maintenance: true,
        database: 'skipped',
        operationalAuthorization,
        timestamp: new Date().toISOString(),
      });
    }
    const check = await runReadiness();
    if (!check.ready) {
      return reply.code(503).send({
        status: 'not_ready',
        liveness: 'alive',
        readiness: 'not_ready',
        degraded: true,
        maintenance: false,
        database: 'unavailable',
        operationalAuthorization,
        timestamp: new Date().toISOString(),
      });
    }

    return reply.code(200).send({
      status: 'ready',
      liveness: 'alive',
      readiness: 'ready',
      degraded: false,
      maintenance: false,
      database: 'ok',
      operationalAuthorization,
      timestamp: new Date().toISOString(),
    });
  });

  let realtimeHubRef: RealtimeHub | null = null;
  const authService =
    options.authService ??
    createAuthService({
      config,
      pool,
      onSessionRevoked: ({ sessionIds, userId }) => {
        if (!realtimeHubRef) return;
        for (const sid of sessionIds) {
          realtimeHubRef.revokeSession(sid);
        }
        if (userId) {
          realtimeHubRef.revokeUserSessions(userId);
        }
      },
    });

  const admissionLimiter = new ApiAdmissionLimiter();
  const activeAdmissionReleases = new WeakMap<object, () => void>();
  const staffRoles = new Set(['ADMIN', 'PENGAWAS', 'GURU']);

  const compareSemverLike = (actual: string, minimum: string): number => {
    const parseTuple = (v: string): number[] | null => {
      const m = v.trim().match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/i);
      if (!m) return null;
      return [Number(m[1] ?? 0), Number(m[2] ?? 0), Number(m[3] ?? 0)];
    };
    const a = parseTuple(actual);
    const b = parseTuple(minimum);
    if (a && b) {
      for (let i = 0; i < 3; i += 1) {
        if (a[i]! !== b[i]!) return a[i]! < b[i]! ? -1 : 1;
      }
      return 0;
    }
    return actual.localeCompare(minimum);
  };

  app.addHook('onRequest', async (request, reply) => {
    const pathOnly = (request.url.split('?')[0] ?? '/').trim();
    if (pathOnly === '/healthz' || pathOnly === '/readyz') {
      return;
    }

    const clientIp = extractTrustedClientIp(
      request,
      config.server.trustProxyHops,
      config.server.trustedProxyCidrs
    );

    // Optional #142 network allowlist (OFF by default unless configured non-empty)
    if (config.server.examNetworkAllowlistCidrs && config.server.examNetworkAllowlistCidrs.length > 0) {
      const isExamAdmissionOrAttemptPath =
        pathOnly.startsWith('/api/exam/') ||
        pathOnly.startsWith('/api/auth/student/') ||
        pathOnly === '/api/database/rpc/rpc_resolve_student_session_token' ||
        pathOnly === '/api/database/rpc/rpc_start_official_exam' ||
        pathOnly === '/api/database/rpc/rpc_resume_official_exam' ||
        pathOnly === '/api/database/rpc/rpc_save_answer_batch' ||
        pathOnly === '/api/database/rpc/rpc_submit_exam_attempt';
      if (isExamAdmissionOrAttemptPath) {
        const allowEval = evaluateNetworkAllowlist(clientIp, config.server.examNetworkAllowlistCidrs);
        if (!allowEval.allowed) {
          throw new GatewayError(
            'NETWORK_NOT_ALLOWED',
            403,
            'Akses ujian dibatasi pada jaringan lokal sekolah yang diizinkan.',
            { details: { networkReason: allowEval.reason } }
          );
        }
      }
    }

    // Optional #139 minimum build check (enforced strictly at start/resume boundary, non-blocking during active exam)
    if (config.server.minClientBuild) {
      const hdrRaw = request.headers['x-client-build'];
      const clientBuild = typeof hdrRaw === 'string' ? hdrRaw.trim() : '';
      const isOutdated = !clientBuild || compareSemverLike(clientBuild, config.server.minClientBuild) < 0;
      if (isOutdated) {
        const isStartAdmissionBoundary =
          pathOnly === '/api/database/rpc/rpc_start_official_exam' ||
          pathOnly === '/api/database/rpc/rpc_resolve_student_session_token' ||
          pathOnly === '/api/auth/student/verify-entry-code';
        if (isStartAdmissionBoundary) {
          throw new GatewayError(
            'CLIENT_BUILD_OUTDATED',
            426,
            `Versi aplikasi ujian (${clientBuild || 'tidak dikenal'}) sudah usang. Muat ulang halaman agar versi minimal ${config.server.minClientBuild} aktif sebelum memulai ujian.`,
            { details: { minClientBuild: config.server.minClientBuild, clientBuild: clientBuild || null } }
          );
        }
        reply.header('X-Client-Update-Recommended', 'true');
      }
    }

    if (config.server.apiAdmissionEnabled === false) {
      return;
    }

    let actorKey: string | null = null;
    let verifiedRole: ApprovedAppRole | undefined;
    try {
      const bearer = extractBearerToken(request);
      if (bearer && typeof (authService as { verifyBearerClaimsOnly?: unknown }).verifyBearerClaimsOnly === 'function') {
        const verified = authService.verifyBearerClaimsOnly(bearer);
        actorKey = verified.claimContext.userId;
        verifiedRole = verified.claims.app_role;
      }
    } catch {
      // Unauthenticated or expired bearer falls back to route-normalized per-IP quota cleanly
    }

    const className = classifyApiRequest(request.method, request.url, verifiedRole);
    const decision = admissionLimiter.admit({
      className,
      actorKey,
      ipKey: clientIp,
      isStaff: verifiedRole !== undefined && staffRoles.has(verifiedRole),
    });
    if (!decision.allowed) {
      throw new GatewayError(
        'RATE_LIMITED',
        429,
        'Server sedang padat atau batas permintaan tercapai. Antrean jawaban tetap tersimpan aman di perangkat Anda.',
        {
          extraHeaders: { 'Retry-After': String(decision.retryAfterSeconds) },
          details: { retryAfterSeconds: decision.retryAfterSeconds, admissionClass: decision.className, admissionReason: decision.reason },
        }
      );
    }
    const release = () => {
      if (!activeAdmissionReleases.delete(request)) return;
      reply.raw.off('close', release);
      decision.release();
    };
    activeAdmissionReleases.set(request, release);
    // A disconnected or hijacked response can close without Fastify's finish/error hooks.
    reply.raw.once('close', release);
    if (reply.raw.destroyed) release();
  });

  app.addHook('onResponse', async (request) => {
    activeAdmissionReleases.get(request)?.();
  });

  app.addHook('onError', async (request) => {
    activeAdmissionReleases.get(request)?.();
  });

  registerAuthRoutes(app, {
    config,
    pool,
    authService,
  });

  const monitoringCache = new MonitoringProjectionCache({
    maxEntries: 256,
    maxTotalBytes: 16 * 1024 * 1024,
    ttlMs: 3_000,
    maxInFlight: 32,
  });

  registerGatewayRoutes(app, {
    config,
    pool,
    authService,
    monitoringCache,
  });

  registerExamRoutes(app, {
    config,
    pool,
    authService,
  });

  registerSimulationRoutes(app, {
    config,
    authService,
  });

  // ---------------------------------------------------------------- SL5 media, realtime & LCR
  const mediaStore =
    options.mediaStore !== undefined
      ? options.mediaStore
      : config.media
        ? new LocalMediaStore({
            rootDir: config.media.rootDir,
            minFreeBytes: config.media.minFreeBytes,
            maxConcurrentUploads: config.media.maxConcurrentUploads,
            reconcileGraceMs: config.media.reconcileGraceMs,
          })
        : null;
  registerMediaRoutes(app, { config, pool, authService, store: mediaStore });

  const realtimeFetcher = createVerifiedRealtimeFetcher(pool);
  const { notifications: realtimeNotifications, ...realtimeTuning } = options.realtime ?? {};
  const defaultBatchValidator = async (
    sessions: Array<{ userId: string; sessionId: string; authVersion: number; sessionVersion: number }>
  ): Promise<string[]> => {
    const res = await withInternalAuthRpc<{ ok?: boolean; invalid_session_ids?: unknown }>(
      pool,
      'auth.rpc_internal_batch_validate_sessions',
      `SELECT auth.rpc_internal_batch_validate_sessions($1::jsonb) AS result;`,
      [
        JSON.stringify(
          sessions.map((s) => ({
            session_id: s.sessionId,
            session_version: s.sessionVersion,
            auth_version: s.authVersion,
          }))
        ),
      ],
      { statementTimeoutMs: 4_000 }
    );
    return Array.isArray(res?.invalid_session_ids) ? res.invalid_session_ids.map((id) => String(id)) : [];
  };
  const realtimeHub = new RealtimeHub({
    maxStreams: config.realtime?.maxStreams ?? 700,
    sessionBatchValidator: defaultBatchValidator,
    onChannelNotify: (channel) => {
      monitoringCache.invalidateChannel(channel);
    },
    onWakeAll: () => {
      monitoringCache.invalidateAll();
    },
    ...realtimeTuning,
    fetcher: realtimeFetcher,
  });
  realtimeHubRef = realtimeHub;
  const notificationListener =
    realtimeNotifications === false
      ? null
      : new PgOutboxNotificationListener(
          {
            host: config.db.host,
            port: config.db.port,
            database: config.db.database,
            user: config.db.user,
            password: config.db.password,
          },
          realtimeHub
        );
  if (notificationListener) {
    realtimeHub.onFirstAttach(() => notificationListener.start());
  }
  registerRealtimeRoutes(app, { config, pool, authService, hub: realtimeHub, fetcher: realtimeFetcher });
  registerLcrRoutes(app, { config, pool, authService });
  registerScoringRoutes(app, { config, pool, authService });
  registerOpsHealthRoutes(app, { config, pool, authService, mediaStore, realtimeHub, monitoringCache });
  registerAnnouncementRoutes(app, { config, pool, authService });
  registerAdminCatalogRoutes(app, { config, pool, authService });
  registerOpsRumAndObservabilityRoutes(app, { config, pool, authService, tracer: operationTracer });

  // preClose runs BEFORE Fastify closes the HTTP server: ending every SSE stream first lets server.close() finish
  // (onClose would run after server.close() has already started waiting for those long-lived connections).
  app.addHook('preClose', async () => {
    realtimeHub.close();
    if (notificationListener) {
      await notificationListener.stop();
    }
  });

  app.addHook('onClose', async () => {
    if (ownsPool && typeof (pool as Pool).end === 'function') {
      await (pool as Pool).end();
    }
  });

  return app;
}

