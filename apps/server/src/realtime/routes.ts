import type { FastifyInstance } from 'fastify';
import type { AuthService, AuthenticatedContext } from '../auth/service.js';
import type { AuthDbPool, VerifiedAuthSession } from '../auth/types.js';
import type { ServerConfig } from '../config/env.js';
import { GatewayError } from '../gateway/errors.js';
import { assertOfficialEnvironmentRequest, authenticateGatewayCaller, authenticateOfficialGatewayClaimsOnly } from '../simulation/routes.js';
import { callVerifiedJsonRpc, mapSl5Error, readHeader, sendSl5Error, sendSl5Json } from '../sl5/http.js';
import {
  CURSOR_REGEX,
  RealtimeHub,
  RealtimeHubError,
  formatSseEvent,
  type RealtimeEventRow,
  type RealtimeFetcher,
  type RealtimeFetchResult,
  type SseSink,
} from './hub.js';

export const REALTIME_STREAM_PATH = '/api/realtime/stream';
const CHANNEL_REGEX =
  /^(?:exam_session:[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}|attempt_control:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;

/** SAS-bound fetcher: every call re-validates the caller's live session inside its own verified transaction. */
export function createVerifiedRealtimeFetcher(pool: AuthDbPool): RealtimeFetcher {
  return async ({ authCtx, channel, cursor, limit, onSessionVerified }) => {
    let xid: string;
    let id: string;
    if (cursor === 'HEAD') {
      xid = 'HEAD';
      id = '0';
    } else {
      const m = CURSOR_REGEX.exec(cursor);
      if (!m) throw new GatewayError('INPUT_INVALID', 400, 'Kursor realtime tidak valid.');
      xid = m[1]!;
      id = m[2]!;
    }
    const out = await callVerifiedJsonRpc<Record<string, unknown>>(
      pool,
      authCtx,
      `SELECT public.rpc_sl5_fetch_realtime_events($1, $2, $3::bigint, $4::int) AS result;`,
      [channel, xid, id, limit],
      {
        requiredRoles: ['ADMIN', 'PENGAWAS', 'SISWA'],
        statementTimeoutMs: 5_000,
        ...(onSessionVerified ? { onSessionVerified } : {}),
      }
    );
    if (!out || !Array.isArray(out.events) || typeof out.next_cursor !== 'string') {
      throw new GatewayError('UPSTREAM_CONTRACT_INVALID', 503, 'Respons realtime tidak lengkap.');
    }
    const result: RealtimeFetchResult = {
      events: out.events as RealtimeEventRow[],
      nextCursor: out.next_cursor,
      hasMore: out.has_more === true,
      resyncRequired: out.resync_required === true,
      pendingBehindHorizon: out.pending_behind_horizon === true,
      cursorReset: out.cursor_reset === true,
    };
    return result;
  };
}

export interface RealtimeRoutesDeps {
  readonly config: ServerConfig;
  readonly pool: AuthDbPool;
  readonly authService: AuthService;
  readonly hub: RealtimeHub;
  readonly fetcher: RealtimeFetcher;
}

/**
 * GET /api/realtime/stream?channel=<exam_session:..|attempt_control:..>[&cursor=<xid:id>|HEAD]
 * Authorization only via `Authorization: Bearer` (tokens are never accepted in URLs). SL6 clients use a fetch-based
 * SSE reader (EventSource cannot send headers) and resume with `Last-Event-ID`.
 */
export function registerRealtimeRoutes(app: FastifyInstance, deps: RealtimeRoutesDeps): void {
  const { config, authService, hub, fetcher } = deps;

  app.get(REALTIME_STREAM_PATH, async (request, reply) => {
    // Registered before any await: a client that disconnects during the authorization probe is never attached.
    let clientGone = false;
    let attachedId: number | null = null;
    reply.raw.once('close', () => {
      clientGone = true;
      if (attachedId !== null) hub.detach(attachedId);
    });
    let authCtx: AuthenticatedContext;
    let channel: string;
    let cursor: string;
    let initial: RealtimeFetchResult;
    try {
      const claimOnly = authenticateOfficialGatewayClaimsOnly(request, authService, config);
      if (claimOnly) {
        if (!['ADMIN', 'PENGAWAS', 'SISWA'].includes(claimOnly.claims.app_role)) {
          throw new GatewayError('FORBIDDEN_ROLE', 403, 'Peran ini tidak memiliki kanal realtime.');
        }
        const q = (request.query ?? {}) as { channel?: unknown; cursor?: unknown };
        channel = typeof q.channel === 'string' ? q.channel.trim() : '';
        if (!CHANNEL_REGEX.test(channel)) {
          throw new GatewayError('INPUT_INVALID', 400, 'Nama kanal realtime tidak valid.');
        }
        const lastEventId = readHeader(request, 'last-event-id');
        const rawCursor = lastEventId ?? (typeof q.cursor === 'string' ? q.cursor.trim() : 'HEAD');
        if (rawCursor !== 'HEAD' && !CURSOR_REGEX.test(rawCursor)) {
          throw new GatewayError('INPUT_INVALID', 400, 'Kursor realtime tidak valid.');
        }
        hub.assertCapacity(claimOnly.claims.sid, claimOnly.claims.app_role);
        // FD-PERF-01: Single verified TX runs SAS validation + channel authorization + initial catch-up probe.
        let verifiedSession: VerifiedAuthSession | null = null;
        initial = await fetcher({
          authCtx: { claimContext: claimOnly.claimContext },
          channel,
          cursor: rawCursor,
          limit: 100,
          onSessionVerified: (s) => {
            verifiedSession = s;
          },
        });
        const fallbackSession: VerifiedAuthSession = verifiedSession ?? {
          userId: claimOnly.claims.sub,
          sessionId: claimOnly.claims.sid,
          role: claimOnly.claims.app_role,
          linkedEntityId: '',
          displayName: '',
          mustChangePassword: false,
          credentialState: 'ACTIVE',
          isTeacher: claimOnly.claims.app_role === 'GURU',
          isProctor: claimOnly.claims.app_role === 'PENGAWAS',
          assignedMapel: [],
          accountEnv: claimOnly.claims.env,
          authVersion: claimOnly.claims.av,
          sessionVersion: claimOnly.claims.sv,
          lastReauthAt: null,
          deviceId: '',
          clientType: 'WEB_BROWSER',
        };
        authCtx = { session: fallbackSession, claimContext: claimOnly.claimContext };
        cursor = rawCursor === 'HEAD' || initial.cursorReset ? initial.nextCursor : rawCursor;
      } else {
        authCtx = await authenticateGatewayCaller(request, authService, config, { allowMustChangePassword: false });
        assertOfficialEnvironmentRequest(request, authCtx);
        if (!['ADMIN', 'PENGAWAS', 'SISWA'].includes(authCtx.session.role)) {
          throw new GatewayError('FORBIDDEN_ROLE', 403, 'Peran ini tidak memiliki kanal realtime.');
        }
        const q = (request.query ?? {}) as { channel?: unknown; cursor?: unknown };
        channel = typeof q.channel === 'string' ? q.channel.trim() : '';
        if (!CHANNEL_REGEX.test(channel)) {
          throw new GatewayError('INPUT_INVALID', 400, 'Nama kanal realtime tidak valid.');
        }
        const lastEventId = readHeader(request, 'last-event-id');
        const rawCursor = lastEventId ?? (typeof q.cursor === 'string' ? q.cursor.trim() : 'HEAD');
        if (rawCursor !== 'HEAD' && !CURSOR_REGEX.test(rawCursor)) {
          throw new GatewayError('INPUT_INVALID', 400, 'Kursor realtime tidak valid.');
        }
        hub.assertCapacity(authCtx.session.sessionId, authCtx.session.role);
        // Authorization probe BEFORE the stream opens, so denials are real HTTP statuses (403/401), not stream events.
        initial = await fetcher({ authCtx, channel, cursor: rawCursor, limit: 100 });
        cursor = rawCursor === 'HEAD' || initial.cursorReset ? initial.nextCursor : rawCursor;
      }
    } catch (err) {
      if (err instanceof RealtimeHubError) {
        return sendSl5Error(reply, request, err.statusCode, err.code, err.message);
      }
      const pgCode = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
      if (pgCode === '42501') {
        return sendSl5Error(reply, request, 403, 'REALTIME_CHANNEL_FORBIDDEN', 'Anda tidak berhak berlangganan kanal ini.');
      }
      return mapSl5Error(err, reply, request, { busyCode: 'REALTIME_UPSTREAM_BUSY' });
    }

    if (clientGone) {
      reply.hijack();
      return;
    }
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
      'X-Request-Id': request.id,
    });
    const sink: SseSink = {
      write: (chunk) => (raw.destroyed || raw.writableEnded ? false : raw.write(chunk)),
      end: () => {
        if (!raw.writableEnded) raw.end();
      },
      isClosed: () => raw.destroyed || raw.writableEnded,
      onDrain: (cb) => {
        raw.on('drain', cb);
      },
    };
    sink.write('retry: 3000\n\n');
    sink.write(formatSseEvent('ready', { channel, cursor, server_now: new Date().toISOString() }));
    if (initial.resyncRequired) {
      sink.write(formatSseEvent('resync', {
        reason: initial.cursorReset ? 'CURSOR_NOT_ISSUED_BY_THIS_SERVER' : 'CURSOR_OLDER_THAN_RETAINED_EVENTS',
        action: 'RELOAD_SNAPSHOT',
      }));
    }
    let attachCursor = cursor;
    if (cursor !== 'HEAD' && initial.events.length > 0) {
      for (const ev of initial.events) {
        sink.write(formatSseEvent(ev.event_name, ev, ev.cursor));
        attachCursor = ev.cursor;
      }
      if (initial.nextCursor) attachCursor = initial.nextCursor;
    }
    try {
      attachedId = hub.attach({ authCtx, channel, cursor: attachCursor, sink });
    } catch (err) {
      sink.write(formatSseEvent('retry', { code: err instanceof RealtimeHubError ? err.code : 'REALTIME_UNAVAILABLE', retry_after_ms: 5_000 }));
      sink.end();
      return;
    }
    if (clientGone || raw.destroyed) {
      hub.detach(attachedId);
      return;
    }
    // FD-PERF-02: Close the probe-to-attach window by waking ONLY this new stream (not all 400 streams in the channel).
    hub.wakeStream(attachedId);
  });

  app.get('/api/realtime/status', async (request, reply) => {
    try {
      const authCtx = await authenticateGatewayCaller(request, authService, config, { allowMustChangePassword: false });
      assertOfficialEnvironmentRequest(request, authCtx);
      if (authCtx.session.role !== 'ADMIN') {
        throw new GatewayError('FORBIDDEN_ROLE', 403, 'Status realtime hanya untuk Admin.');
      }
      return sendSl5Json(reply, 200, { ...hub.stats(), serverNow: new Date().toISOString() });
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });
}
