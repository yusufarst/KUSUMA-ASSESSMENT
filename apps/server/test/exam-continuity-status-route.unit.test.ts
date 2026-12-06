import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { signAccessToken } from '../src/auth/jwt.js';
import { createAuthService, type AuthService, type AuthenticatedContext } from '../src/auth/service.js';
import { assertDisruptiveOpAllowed } from '../src/gateway/acxGuard.js';
import {
  AuthServiceError,
  type AccountEnv,
  type ApprovedAppRole,
  type AuthDbPool,
  type AuthPoolClient,
  type VerifiedAuthSession,
} from '../src/auth/types.js';
import { validateEnv } from '../src/config/env.js';

const unitConfig = validateEnv({
  NODE_ENV: 'test',
  MAS_SERVER_HOST: '127.0.0.1',
  MAS_SERVER_PORT: '3199',
  MAS_DB_HOST: '127.0.0.1',
  MAS_DB_PORT: '55432',
  MAS_DB_NAME: 'mas_v4_sl2_test',
  MAS_DB_RUNTIME_USER: 'mas_app_runtime',
  MAS_DB_RUNTIME_PASSWORD: 'unit-test-password-placeholder',
  MAS_JWT_SECRET: crypto.randomBytes(32).toString('base64url'),
  MAS_COOKIE_SECRET: crypto.randomBytes(32).toString('base64url'),
  MAS_BOOTSTRAP_SECRET: 'DISABLED',
});

type ContinuityScenarioMode =
  | 'INACTIVE'
  | 'ACTIVE'
  | 'STALE_3H_ATTEMPT'
  | 'MAINTENANCE_FENCE_ACTIVE'
  | 'EXPLICIT_UNKNOWN'
  | 'CONTRADICTORY_HEARTBEAT'
  | 'DB_CONNECT_ERROR'
  | 'PG_QUERY_ERROR'
  | 'PG_TIMEOUT_57014'
  | 'MALFORMED_EMPTY'
  | 'MALFORMED_BAD_SERVER_NOW';

interface ContinuityActorRecord {
  userId: string;
  sessionId: string;
  role: ApprovedAppRole;
  accountEnv: AccountEnv;
  mustChangePassword: boolean;
  revoked?: boolean;
  disabled?: boolean;
  expired?: boolean;
  linkedEntityId: string;
}

function createContinuityHarness() {
  const actors = new Map<string, ContinuityActorRecord>();
  const recordedContinuityPeriodArgs: Array<string | null> = [];
  const modeState: { value: ContinuityScenarioMode } = { value: 'INACTIVE' };

  function addActor(
    role: ApprovedAppRole,
    opts?: Partial<Pick<ContinuityActorRecord, 'accountEnv' | 'mustChangePassword' | 'revoked' | 'disabled' | 'expired'>>
  ): ContinuityActorRecord {
    const rec: ContinuityActorRecord = {
      userId: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
      role,
      accountEnv: opts?.accountEnv ?? 'OFFICIAL',
      mustChangePassword: Boolean(opts?.mustChangePassword),
      revoked: opts?.revoked,
      disabled: opts?.disabled,
      expired: opts?.expired,
      linkedEntityId: `${role}-${crypto.randomUUID().slice(0, 6)}`,
    };
    actors.set(`${rec.userId}:${rec.sessionId}`, rec);
    return rec;
  }

  function mintJwt(actor: ContinuityActorRecord, ttlSeconds = 900, nowEpochSec = Math.floor(Date.now() / 1000)): string {
    return signAccessToken(
      {
        userId: actor.userId,
        sessionId: actor.sessionId,
        sessionVersion: 1,
        authVersion: 1,
        appRole: actor.role,
        accountEnv: actor.accountEnv,
      },
      unitConfig.auth.jwtSecret,
      ttlSeconds,
      nowEpochSec
    );
  }

  function buildRpcPayload(periodArg: string | null): Record<string, unknown> {
    const serverNow = '2026-12-06T12:00:00.000Z';
    switch (modeState.value) {
      case 'INACTIVE':
        return {
          continuity_state: 'INACTIVE',
          disruptive_ops_blocked: false,
          active_in_progress_attempts: 0,
          open_official_sessions: 0,
          recent_active_heartbeats: 0,
          period_id: periodArg,
          server_now: serverNow,
        };
      case 'ACTIVE':
        return {
          continuity_state: 'ACTIVE',
          disruptive_ops_blocked: true,
          active_in_progress_attempts: 4,
          open_official_sessions: 1,
          recent_active_heartbeats: 3,
          period_id: periodArg,
          server_now: serverNow,
        };
      case 'STALE_3H_ATTEMPT':
        // Replicates L44 & L42 rule: 3h old IN_PROGRESS attempt with 0 recent heartbeats MUST stay ACTIVE
        return {
          continuity_state: 'ACTIVE',
          disruptive_ops_blocked: true,
          active_in_progress_attempts: 1,
          open_official_sessions: 0,
          recent_active_heartbeats: 0,
          period_id: periodArg,
          server_now: serverNow,
        };
      case 'MAINTENANCE_FENCE_ACTIVE':
        return {
          continuity_state: 'UNKNOWN',
          disruptive_ops_blocked: true,
          active_in_progress_attempts: 0,
          open_official_sessions: 0,
          recent_active_heartbeats: 0,
          period_id: periodArg,
          server_now: serverNow,
        };
      case 'EXPLICIT_UNKNOWN':
        return {
          continuity_state: 'UNKNOWN',
          disruptive_ops_blocked: true,
          active_in_progress_attempts: 0,
          open_official_sessions: 0,
          recent_active_heartbeats: 0,
          period_id: periodArg,
          server_now: serverNow,
        };
      case 'CONTRADICTORY_HEARTBEAT':
        return {
          continuity_state: 'INACTIVE',
          disruptive_ops_blocked: false,
          active_in_progress_attempts: 0,
          open_official_sessions: 0,
          recent_active_heartbeats: 5,
          period_id: periodArg,
          server_now: serverNow,
        };
      case 'MALFORMED_EMPTY':
        return {};
      case 'MALFORMED_BAD_SERVER_NOW':
        return {
          continuity_state: 'INACTIVE',
          disruptive_ops_blocked: false,
          active_in_progress_attempts: 0,
          open_official_sessions: 0,
          recent_active_heartbeats: 0,
          period_id: periodArg,
          server_now: 'not-a-timestamp',
        };
      default:
        throw new Error(`UNREACHABLE_MODE:${modeState.value}`);
    }
  }

  const pool: AuthDbPool = {
    async connect(): Promise<AuthPoolClient> {
      let validatedSession: VerifiedAuthSession | null = null;

      return {
        async query(queryTextOrConfig, values) {
          const sql = typeof queryTextOrConfig === 'string' ? queryTextOrConfig : queryTextOrConfig.text;
          const params = Array.isArray(values)
            ? values
            : typeof queryTextOrConfig === 'object' && Array.isArray(queryTextOrConfig.values)
              ? queryTextOrConfig.values
              : [];

          const upper = sql.trim().toUpperCase();
          if (
            /^(BEGIN|COMMIT|ROLLBACK|DISCARD|SAVEPOINT|RELEASE)\b/.test(upper) ||
            upper.startsWith('RESET ALL;') ||
            sql.includes('SET LOCAL') ||
            sql.includes('set_config(')
          ) {
            return { rows: [], command: upper.split(/\s+/)[0] ?? 'OK', rowCount: 0, oid: 0, fields: [] } as never;
          }

          if (sql.includes('auth.rpc_internal_verify_session_and_credentials')) {
            const payload = JSON.parse(String(params[0] ?? '{}')) as {
              user_id?: string;
              session_id?: string;
            };
            const actor = actors.get(`${payload.user_id}:${payload.session_id}`);
            if (!actor || actor.revoked) {
              return {
                rows: [{ result: { valid: false, code: 'SESSION_FENCED_OR_REVOKED' } }],
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
              } as never;
            }
            if (actor.expired) {
              return {
                rows: [{ result: { valid: false, code: 'SESSION_EXPIRED' } }],
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
              } as never;
            }
            if (actor.disabled) {
              return {
                rows: [{ result: { valid: false, code: 'ACCOUNT_DISABLED_OR_LOCKED' } }],
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
              } as never;
            }

            validatedSession = {
              userId: actor.userId,
              sessionId: actor.sessionId,
              role: actor.role,
              linkedEntityId: actor.linkedEntityId,
              displayName: `Synthetic ${actor.role}`,
              mustChangePassword: actor.mustChangePassword,
              credentialState: 'ACTIVE',
              isTeacher: actor.role === 'GURU',
              isProctor: actor.role === 'PENGAWAS',
              assignedMapel: actor.role === 'GURU' ? ['MTK'] : [],
              accountEnv: actor.accountEnv,
              authVersion: 1,
              sessionVersion: 1,
              lastReauthAt: new Date().toISOString(),
              deviceId: 'unit-device',
              clientType: 'WEB_BROWSER',
            };

            return {
              rows: [
                {
                  result: {
                    valid: true,
                    user_id: actor.userId,
                    session_id: actor.sessionId,
                    role: actor.role,
                    linked_entity_id: actor.linkedEntityId,
                    display_name: validatedSession.displayName,
                    must_change_password: actor.mustChangePassword,
                    credential_state: 'ACTIVE',
                    is_teacher: validatedSession.isTeacher,
                    is_proctor: validatedSession.isProctor,
                    assigned_mapel: validatedSession.assignedMapel,
                    account_env: actor.accountEnv,
                    auth_version: 1,
                    session_version: 1,
                    last_reauth_at: validatedSession.lastReauthAt,
                    device_id: 'unit-device',
                    client_type: 'WEB_BROWSER',
                  },
                },
              ],
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
            } as never;
          }

          if (
            sql.includes('public.rpc_get_exam_continuity_status') ||
            sql.includes('public.rpc_lock_exam_maintenance')
          ) {
            const periodArg = params[0] === undefined || params[0] === null ? null : String(params[0]);
            recordedContinuityPeriodArgs.push(periodArg);

            if (modeState.value === 'PG_QUERY_ERROR') {
              throw Object.assign(new Error('relation "public.exam_maintenance_fence" query failure'), { code: '42P01' });
            }
            if (modeState.value === 'PG_TIMEOUT_57014') {
              throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
            }
            const payload = buildRpcPayload(periodArg);
            return {
              rows: [{ status: payload, result: payload }],
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
            } as never;
          }

          if (sql.includes('public.rpc_claim_operational_action_idempotency')) {
            return {
              rows: [{ res: { claimed: true, replay: false, conflict: false } }],
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
            } as never;
          }

          if (sql.includes('public.rpc_finalize_operational_action_idempotency')) {
            return {
              rows: [{ res: { finalized: true } }],
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
            } as never;
          }

          if (sql.includes('public.rpc_record_operational_action_audit')) {
            return {
              rows: [{ res: { recorded: true, audit_id: crypto.randomUUID() } }],
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
            } as never;
          }

          if (sql.includes('public.rpc_admin_archive_operational_exam_data')) {
            return {
              rows: [{ result: { archived: true } }],
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
            } as never;
          }

          throw new Error(`UNEXPECTED_UNIT_SQL:${sql}`);
        },
        release() {},
        on() {
          return this;
        },
        off() {
          return this;
        },
      };
    },
  };

  // Override connect conditionally when testing DB_CONNECT_ERROR AFTER session validation fallback vs claims-only
  let connectCallCount = 0;
  const wrappedPool: AuthDbPool = {
    async connect(): Promise<AuthPoolClient> {
      connectCallCount += 1;
      if (modeState.value === 'DB_CONNECT_ERROR') {
        throw Object.assign(new Error('ECONNREFUSED 127.0.0.1:55432'), { code: 'ECONNREFUSED' });
      }
      return pool.connect();
    },
  };

  const claimsOnlyAuthService = createAuthService({ config: unitConfig, pool: wrappedPool });

  // Full-bearer fallback AuthService (omits verifyBearerClaimsOnly)
  const fallbackAuthService: AuthService = {
    async loginWithPassword() {
      throw new AuthServiceError('NOT_IMPLEMENTED', 500, 'Not used in unit test');
    },
    async bootstrapFirstAdmin() {
      throw new AuthServiceError('NOT_IMPLEMENTED', 500, 'Not used in unit test');
    },
    async refreshTokens() {
      throw new AuthServiceError('NOT_IMPLEMENTED', 500, 'Not used in unit test');
    },
    async logoutSession() {},
    async authenticateBearer(token, options) {
      return claimsOnlyAuthService.authenticateBearer(token, options);
    },
    async getMyAuthContext(authCtx: AuthenticatedContext) {
      return claimsOnlyAuthService.getMyAuthContext(authCtx);
    },
    async changeOwnPassword() {
      throw new AuthServiceError('NOT_IMPLEMENTED', 500, 'Not used in unit test');
    },
    async reauthenticate(authCtx, pw) {
      return claimsOnlyAuthService.reauthenticate(authCtx, pw);
    },
    async verifyReauthOrFreshWindow(authCtx, pw) {
      return claimsOnlyAuthService.verifyReauthOrFreshWindow(authCtx, pw);
    },
    async adminIssueStudentAdmissionBatch() {
      throw new AuthServiceError('NOT_IMPLEMENTED', 500, 'Not used in unit test');
    },
  };

  return {
    pool: wrappedPool,
    claimsOnlyAuthService,
    fallbackAuthService,
    addActor,
    mintJwt,
    modeState,
    recordedContinuityPeriodArgs,
    resetConnectCount: () => {
      connectCallCount = 0;
    },
    getConnectCount: () => connectCallCount,
  };
}

describe('GET /api/exam/continuity/status — claims-only + fallback dual-path regression', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const a = apps.pop();
      if (a) await a.close();
    }
  });

  for (const authPath of ['CLAIMS_ONLY', 'FULL_BEARER_FALLBACK'] as const) {
    describe(`authPath=${authPath}`, () => {
      it('allows authorized official ADMIN, GURU, and PENGAWAS (200) and forwards optional period_id', async () => {
        const h = createContinuityHarness();
        const app = buildApp({
          config: unitConfig,
          pool: h.pool,
          authService: authPath === 'CLAIMS_ONLY' ? h.claimsOnlyAuthService : h.fallbackAuthService,
          logger: false,
        });
        apps.push(app);

        for (const role of ['ADMIN', 'GURU', 'PENGAWAS'] as const) {
          const actor = h.addActor(role);
          const tok = h.mintJwt(actor);

          h.modeState.value = 'INACTIVE';
          const resInactive = await app.inject({
            method: 'GET',
            url: '/api/exam/continuity/status?period_id=%20SAS-2026-GENAP%20',
            headers: { authorization: `Bearer ${tok}` },
          });
          expect(resInactive.statusCode).toBe(200);
          expect(resInactive.json()).toMatchObject({
            continuityState: 'INACTIVE',
            disruptiveOpsBlocked: false,
            activeInProgressAttempts: 0,
            openOfficialSessions: 0,
            recentActiveHeartbeats: 0,
            periodId: 'SAS-2026-GENAP',
          });
        }

        expect(h.recordedContinuityPeriodArgs.slice(-3)).toEqual([
          'SAS-2026-GENAP',
          'SAS-2026-GENAP',
          'SAS-2026-GENAP',
        ]);

        // Blank period_id normalizes to null
        const admin = h.addActor('ADMIN');
        const blankRes = await app.inject({
          method: 'GET',
          url: '/api/exam/continuity/status?period_id=%20%20',
          headers: { authorization: `Bearer ${h.mintJwt(admin)}` },
        });
        expect(blankRes.statusCode).toBe(200);
        expect(h.recordedContinuityPeriodArgs.at(-1)).toBeNull();
      });

      it('denies SISWA (403), anonymous (401), revoked session (401), expired/invalid credentials (401), mustChangePassword (403), and SIMULATION env (403)', async () => {
        const h = createContinuityHarness();
        const app = buildApp({
          config: unitConfig,
          pool: h.pool,
          authService: authPath === 'CLAIMS_ONLY' ? h.claimsOnlyAuthService : h.fallbackAuthService,
          logger: false,
        });
        apps.push(app);

        // 1. SISWA denial
        const siswa = h.addActor('SISWA');
        const siswaRes = await app.inject({
          method: 'GET',
          url: '/api/exam/continuity/status',
          headers: { authorization: `Bearer ${h.mintJwt(siswa)}` },
        });
        expect(siswaRes.statusCode).toBe(403);
        expect(['FORBIDDEN', 'FORBIDDEN_ROLE']).toContain(siswaRes.json().code);

        // 2. Anonymous denial
        const anonRes = await app.inject({
          method: 'GET',
          url: '/api/exam/continuity/status',
        });
        expect(anonRes.statusCode).toBe(401);
        expect(anonRes.json().code).toBe('UNAUTHORIZED');

        // 3. Revoked session MUST return 401 (NEVER swallowed into 200 UNKNOWN!)
        const revokedAdmin = h.addActor('ADMIN', { revoked: true });
        const revokedRes = await app.inject({
          method: 'GET',
          url: '/api/exam/continuity/status',
          headers: { authorization: `Bearer ${h.mintJwt(revokedAdmin)}` },
        });
        expect(revokedRes.statusCode).toBe(401);
        expect(revokedRes.json().code).toBe('SESSION_FENCED_OR_REVOKED');

        // 4. DB-expired session & disabled account MUST return 401
        const dbExpiredAdmin = h.addActor('ADMIN', { expired: true });
        const dbExpiredRes = await app.inject({
          method: 'GET',
          url: '/api/exam/continuity/status',
          headers: { authorization: `Bearer ${h.mintJwt(dbExpiredAdmin)}` },
        });
        expect(dbExpiredRes.statusCode).toBe(401);
        expect(dbExpiredRes.json().code).toBe('SESSION_EXPIRED');

        const disabledAdmin = h.addActor('ADMIN', { disabled: true });
        const disabledRes = await app.inject({
          method: 'GET',
          url: '/api/exam/continuity/status',
          headers: { authorization: `Bearer ${h.mintJwt(disabledAdmin)}` },
        });
        expect(disabledRes.statusCode).toBe(401);
        expect(disabledRes.json().code).toBe('ACCOUNT_DISABLED_OR_LOCKED');

        // 5. Expired JWT & malformed bearer MUST return 401
        const activeAdmin = h.addActor('ADMIN');
        const pastEpoch = Math.floor(Date.now() / 1000) - 3600;
        const expiredJwt = h.mintJwt(activeAdmin, 60, pastEpoch);
        const expiredJwtRes = await app.inject({
          method: 'GET',
          url: '/api/exam/continuity/status',
          headers: { authorization: `Bearer ${expiredJwt}` },
        });
        expect(expiredJwtRes.statusCode).toBe(401);

        const garbageRes = await app.inject({
          method: 'GET',
          url: '/api/exam/continuity/status',
          headers: { authorization: 'Bearer not-a-jwt' },
        });
        expect(garbageRes.statusCode).toBe(401);

        // 6. mustChangePassword MUST return 403 PASSWORD_CHANGE_REQUIRED
        const mustChangeAdmin = h.addActor('ADMIN', { mustChangePassword: true });
        const mcpRes = await app.inject({
          method: 'GET',
          url: '/api/exam/continuity/status',
          headers: { authorization: `Bearer ${h.mintJwt(mustChangeAdmin)}` },
        });
        expect(mcpRes.statusCode).toBe(403);
        expect(mcpRes.json().code).toBe('PASSWORD_CHANGE_REQUIRED');

        // 7. SIMULATION token & SIMULATION headers MUST return 403
        const simAdmin = h.addActor('ADMIN', { accountEnv: 'SIMULATION' });
        const simTokRes = await app.inject({
          method: 'GET',
          url: '/api/exam/continuity/status',
          headers: { authorization: `Bearer ${h.mintJwt(simAdmin)}` },
        });
        expect(simTokRes.statusCode).toBe(403);
        expect(simTokRes.json().code).toBe('ENV_SCOPE_MISMATCH');

        for (const [hdrName, hdrVal] of [
          ['x-simulation-mode', 'true'],
          ['x-mas-env', 'SIMULATION'],
          ['x-exam-mode', 'simulation'],
          ['x-database-target', 'mas_v4_simulation'],
        ] as const) {
          const simHeaderRes = await app.inject({
            method: 'GET',
            url: '/api/exam/continuity/status',
            headers: {
              authorization: `Bearer ${h.mintJwt(activeAdmin)}`,
              [hdrName]: hdrVal,
            },
          });
          expect(simHeaderRes.statusCode).toBe(403);
          expect(simHeaderRes.json().code).toBe('SIMULATION_ISOLATION_VIOLATION');
        }

        // 8. Demoted DB role (JWT claims ADMIN, DB returns SISWA) MUST return 403 FORBIDDEN & not swallow into UNKNOWN
        const demotedToken = signAccessToken(
          {
            userId: siswa.userId,
            sessionId: siswa.sessionId,
            sessionVersion: 1,
            authVersion: 1,
            appRole: 'ADMIN',
            accountEnv: 'OFFICIAL',
          },
          unitConfig.auth.jwtSecret,
          900
        );
        const demotedRes = await app.inject({
          method: 'GET',
          url: '/api/exam/continuity/status',
          headers: { authorization: `Bearer ${demotedToken}` },
        });
        expect(demotedRes.statusCode).toBe(403);
        expect(
          authPath === 'CLAIMS_ONLY' ? demotedRes.json().code === 'FORBIDDEN' : demotedRes.json().code === 'FORBIDDEN_ROLE'
        ).toBe(true);

        // 9. assertDisruptiveOpAllowed propagates revoked session (401) rather than masking it
        await expect(
          assertDisruptiveOpAllowed(h.pool, {
            session: {
              userId: revokedAdmin.userId,
              sessionId: revokedAdmin.sessionId,
              role: 'ADMIN',
              linkedEntityId: revokedAdmin.linkedEntityId,
              displayName: 'Revoked Admin',
              mustChangePassword: false,
              credentialState: 'ACTIVE',
              isTeacher: false,
              isProctor: false,
              assignedMapel: [],
              accountEnv: 'OFFICIAL',
              authVersion: 1,
              sessionVersion: 1,
              lastReauthAt: new Date().toISOString(),
              deviceId: 'unit-device',
              clientType: 'WEB_BROWSER',
            },
            claimContext: {
              userId: revokedAdmin.userId,
              sessionId: revokedAdmin.sessionId,
              authVersion: 1,
              sessionVersion: 1,
              accountEnv: 'OFFICIAL',
              lockForMutation: false,
            },
          })
        ).rejects.toMatchObject({ statusCode: 401, code: 'SESSION_FENCED_OR_REVOKED' });
      });

      it('reflects ACTIVE, INACTIVE, UNKNOWN, stale 3h IN_PROGRESS attempts, maintenance fence, and DB/timeout/malformed fail-closed states identically with RPC parity & ACX blocking', async () => {
        const h = createContinuityHarness();
        const app = buildApp({
          config: unitConfig,
          pool: h.pool,
          authService: authPath === 'CLAIMS_ONLY' ? h.claimsOnlyAuthService : h.fallbackAuthService,
          logger: false,
        });
        apps.push(app);

        const admin = h.addActor('ADMIN');
        const tok = h.mintJwt(admin);

        // ACTIVE state + parity with rpc_get_exam_continuity_status + ACX block
        h.modeState.value = 'ACTIVE';
        const routeActive = await app.inject({
          method: 'GET',
          url: '/api/exam/continuity/status',
          headers: { authorization: `Bearer ${tok}` },
        });
        const rpcActive = await app.inject({
          method: 'POST',
          url: '/api/database/rpc/rpc_get_exam_continuity_status',
          headers: { authorization: `Bearer ${tok}` },
          payload: {},
        });
        expect(routeActive.statusCode).toBe(200);
        expect(rpcActive.statusCode).toBe(200);
        expect(routeActive.json()).toMatchObject({
          continuityState: 'ACTIVE',
          disruptiveOpsBlocked: true,
          activeInProgressAttempts: 4,
          openOfficialSessions: 1,
        });
        expect(rpcActive.json()).toMatchObject({
          continuity_state: 'ACTIVE',
          disruptive_ops_blocked: true,
        });

        const blockedUnderActive = await app.inject({
          method: 'POST',
          url: '/api/database/rpc/rpc_admin_archive_operational_exam_data',
          headers: {
            authorization: `Bearer ${tok}`,
            'x-action-confirmed': 'true',
            'idempotency-key': `idem-active-${authPath}`,
          },
          payload: { p_reason: 'BLOCKED_TEST' },
        });
        expect(blockedUnderActive.statusCode).toBe(409);
        expect(blockedUnderActive.json().code).toBe('EXAM_CONTINUITY_BLOCKED');

        // Stale 3h IN_PROGRESS attempt remains ACTIVE (no 20-minute loophole)
        h.modeState.value = 'STALE_3H_ATTEMPT';
        const staleRes = await app.inject({
          method: 'GET',
          url: '/api/exam/continuity/status',
          headers: { authorization: `Bearer ${tok}` },
        });
        expect(staleRes.statusCode).toBe(200);
        expect(staleRes.json()).toMatchObject({
          continuityState: 'ACTIVE',
          disruptiveOpsBlocked: true,
          activeInProgressAttempts: 1,
          recentActiveHeartbeats: 0,
        });

        // Maintenance fence present -> UNKNOWN fail-closed & blocks disruptive ops
        h.modeState.value = 'MAINTENANCE_FENCE_ACTIVE';
        const fenceRes = await app.inject({
          method: 'GET',
          url: '/api/exam/continuity/status',
          headers: { authorization: `Bearer ${tok}` },
        });
        expect(fenceRes.statusCode).toBe(200);
        expect(fenceRes.json()).toMatchObject({
          continuityState: 'UNKNOWN',
          disruptiveOpsBlocked: true,
        });

        const blockedUnderFence = await app.inject({
          method: 'POST',
          url: '/api/database/rpc/rpc_admin_archive_operational_exam_data',
          headers: {
            authorization: `Bearer ${tok}`,
            'x-action-confirmed': 'true',
            'idempotency-key': `idem-fence-${authPath}`,
          },
          payload: { p_reason: 'BLOCKED_FENCE_TEST' },
        });
        expect(blockedUnderFence.statusCode).toBe(409);
        expect(blockedUnderFence.json().code).toBe('EXAM_CONTINUITY_BLOCKED');

        // Explicit UNKNOWN, contradictory heartbeat, PG error, statement timeout, malformed payloads
        for (const failMode of [
          'EXPLICIT_UNKNOWN',
          'CONTRADICTORY_HEARTBEAT',
          'PG_QUERY_ERROR',
          'PG_TIMEOUT_57014',
          'MALFORMED_EMPTY',
          'MALFORMED_BAD_SERVER_NOW',
        ] as const) {
          h.modeState.value = failMode;
          const failRes = await app.inject({
            method: 'GET',
            url: '/api/exam/continuity/status',
            headers: { authorization: `Bearer ${tok}` },
          });
          expect(failRes.statusCode, `Expected 200 fail-closed UNKNOWN for ${failMode}`).toBe(200);
          expect(failRes.json()).toMatchObject({
            continuityState: 'UNKNOWN',
            disruptiveOpsBlocked: true,
          });
        }

        // Claims-only DB connect failure also fails closed cleanly to 200 UNKNOWN
        if (authPath === 'CLAIMS_ONLY') {
          h.modeState.value = 'DB_CONNECT_ERROR';
          const connErrRes = await app.inject({
            method: 'GET',
            url: '/api/exam/continuity/status',
            headers: { authorization: `Bearer ${tok}` },
          });
          expect(connErrRes.statusCode).toBe(200);
          expect(connErrRes.json()).toMatchObject({
            continuityState: 'UNKNOWN',
            disruptiveOpsBlocked: true,
          });
        }

        // Authoritative INACTIVE allows disruptive ops (when confirmed & idempotent)
        h.modeState.value = 'INACTIVE';
        const routeInactive = await app.inject({
          method: 'GET',
          url: '/api/exam/continuity/status',
          headers: { authorization: `Bearer ${tok}` },
        });
        expect(routeInactive.statusCode).toBe(200);
        expect(routeInactive.json()).toMatchObject({
          continuityState: 'INACTIVE',
          disruptiveOpsBlocked: false,
        });

        const allowedOp = await app.inject({
          method: 'POST',
          url: '/api/database/rpc/rpc_admin_archive_operational_exam_data',
          headers: {
            authorization: `Bearer ${tok}`,
            'x-action-confirmed': 'true',
            'idempotency-key': `idem-ok-${authPath}`,
          },
          payload: { p_reason: 'ALLOWED_INACTIVE' },
        });
        expect(allowedOp.statusCode).toBe(200);
      });
    });
  }
});
