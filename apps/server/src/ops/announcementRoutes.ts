import type { FastifyInstance } from 'fastify';
import type { AuthService } from '../auth/service.js';
import type { AuthDbPool } from '../auth/types.js';
import type { ServerConfig } from '../config/env.js';
import {
  assertOfficialEnvironmentRequest,
  authenticateGatewayCaller,
  authenticateOfficialGatewayClaimsOnly,
} from '../simulation/routes.js';
import { callVerifiedJsonRpc, mapSl5Error, sendSl5Json } from '../sl5/http.js';

export const ACTIVE_ANNOUNCEMENTS_PATH = '/api/announcements/active';
const ANNOUNCEMENTS_CACHE_TTL_MS = 30_000;
const MAX_CACHE_ROLES = 16;

interface CachedAnnouncementEntry {
  items: unknown[];
  periodId: string | null;
  enabled: boolean;
  serverNow: string;
  fetchedAtMs: number;
}

const announcementCache = new Map<string, CachedAnnouncementEntry>();

export function invalidateAnnouncementsCache(): void {
  announcementCache.clear();
}

export interface AnnouncementRoutesDeps {
  readonly config: ServerConfig;
  readonly pool: AuthDbPool;
  readonly authService: AuthService;
}

export function registerAnnouncementRoutes(app: FastifyInstance, deps: AnnouncementRoutesDeps): void {
  const { config, pool, authService } = deps;

  app.get(ACTIVE_ANNOUNCEMENTS_PATH, async (request, reply) => {
    try {
      const claimOnly = authenticateOfficialGatewayClaimsOnly(request, authService, config);
      let roleForKey: string;
      let callerCtx: Parameters<typeof callVerifiedJsonRpc>[1];

      if (claimOnly) {
        roleForKey = claimOnly.claims.app_role;
        const cached = announcementCache.get(roleForKey);
        if (cached && Date.now() - cached.fetchedAtMs < ANNOUNCEMENTS_CACHE_TTL_MS) {
          // Validate caller session SAS even on cache hit so revoked/fenced tokens fail closed cleanly,
          // while skipping any query against `public.school_announcements`.
          await callVerifiedJsonRpc(pool, { claimContext: claimOnly.claimContext }, `SELECT jsonb_build_object('ok', TRUE) AS result;`, [], {
            requiredRoles: ['ADMIN', 'GURU', 'PENGAWAS', 'SISWA'],
            statementTimeoutMs: 4_000,
          });
          return sendSl5Json(reply, 200, {
            items: cached.items,
            period_id: cached.periodId,
            enabled: cached.enabled,
            server_now: new Date().toISOString(),
            cached: true,
          });
        }
        callerCtx = { claimContext: claimOnly.claimContext };
      } else {
        const authCtx = await authenticateGatewayCaller(request, authService, config, { allowMustChangePassword: false });
        assertOfficialEnvironmentRequest(request, authCtx);
        roleForKey = authCtx.session.role;
        const cached = announcementCache.get(roleForKey);
        if (cached && Date.now() - cached.fetchedAtMs < ANNOUNCEMENTS_CACHE_TTL_MS) {
          return sendSl5Json(reply, 200, {
            items: cached.items,
            period_id: cached.periodId,
            enabled: cached.enabled,
            server_now: new Date().toISOString(),
            cached: true,
          });
        }
        callerCtx = authCtx;
      }

      const raw = await callVerifiedJsonRpc<Record<string, unknown>>(
        pool,
        callerCtx,
        `SELECT public.rpc_list_active_announcements() AS result;`,
        [],
        { requiredRoles: ['ADMIN', 'GURU', 'PENGAWAS', 'SISWA'], statementTimeoutMs: 5_000 }
      );
      const items = Array.isArray(raw?.items) ? raw.items : [];
      const periodId = typeof raw?.period_id === 'string' ? raw.period_id : null;
      const enabled = raw?.enabled !== false;
      const serverNow = typeof raw?.server_now === 'string' ? raw.server_now : new Date().toISOString();

      if (announcementCache.size >= MAX_CACHE_ROLES) {
        announcementCache.clear();
      }
      announcementCache.set(roleForKey, {
        items,
        periodId,
        enabled,
        serverNow,
        fetchedAtMs: Date.now(),
      });

      return sendSl5Json(reply, 200, {
        items,
        period_id: periodId,
        enabled,
        server_now: serverNow,
        cached: false,
      });
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });
}
