import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { assertCsrfIfCookieTransport, extractBearerToken } from '../auth/middleware.js';
import type { AuthService, AuthenticatedContext } from '../auth/service.js';
import { AuthServiceError, type ApprovedAppRole } from '../auth/types.js';
import type { ServerConfig } from '../config/env.js';
import { GatewayError, mapPgErrorToGatewayReply } from '../gateway/errors.js';

export interface SimulationRoutesDeps {
  readonly config: ServerConfig;
  readonly authService: AuthService;
}

const SIMULATION_ENV_VALUES = new Set(['simulation', 'sim', 'sandbox', 'ds', 'mas_v4_simulation']);
const EXPLICIT_FALSE_VALUES = new Set(['0', 'false', 'no', 'off', 'official']);

function readSingleHeader(request: FastifyRequest, headerName: string): string | undefined {
  const raw = request.headers[headerName.toLowerCase()];
  if (typeof raw === 'string') {
    const t = raw.trim();
    return t.length > 0 ? t : undefined;
  }
  if (Array.isArray(raw) && typeof raw[0] === 'string') {
    const t = raw[0].trim();
    return t.length > 0 ? t : undefined;
  }
  return undefined;
}

export function assertOfficialEnvironmentHeaders(request: FastifyRequest): void {
  const simHeader = readSingleHeader(request, 'x-simulation-mode');
  if (simHeader && !EXPLICIT_FALSE_VALUES.has(simHeader.toLowerCase())) {
    throw new GatewayError(
      'SIMULATION_ISOLATION_VIOLATION',
      403,
      'Header mode simulasi dilarang pada rute gateway dan mesin ujian resmi (SL4 DS isolation).'
    );
  }

  for (const h of ['x-mas-env', 'x-exam-mode', 'x-database-target']) {
    const val = readSingleHeader(request, h);
    if (val && SIMULATION_ENV_VALUES.has(val.toLowerCase())) {
      throw new GatewayError(
        'SIMULATION_ISOLATION_VIOLATION',
        403,
        `Header ${h}=${val} mengarah ke lingkungan simulasi dan ditolak pada layanan resmi.`
      );
    }
  }
}

/**
 * Enforces strict Delegated Simulation (`DS`) boundary on every official database/exam endpoint.
 * Rejects BOTH non-OFFICIAL JWT claims (`env !== 'OFFICIAL'`) AND simulation mode headers.
 */
export function assertOfficialEnvironmentRequest(
  request: FastifyRequest,
  authCtx: AuthenticatedContext
): void {
  if (authCtx.claimContext.accountEnv !== 'OFFICIAL' || authCtx.session.accountEnv !== 'OFFICIAL') {
    throw new GatewayError(
      'SIMULATION_ISOLATION_VIOLATION',
      403,
      'Akses ditolak: token lingkungan SIMULASI (DS) dilarang mengakses atau memutasi data ujian resmi.'
    );
  }

  assertOfficialEnvironmentHeaders(request);
}

export function authenticateOfficialGatewayClaimsOnly(
  request: FastifyRequest,
  authService: AuthService,
  config: ServerConfig,
  options?: { lockForMutation?: boolean }
) {
  assertCsrfIfCookieTransport(request, config);

  const bearer = extractBearerToken(request);
  if (!bearer) {
    throw new AuthServiceError(
      'UNAUTHORIZED',
      401,
      'Sesi terautentikasi diperlukan. Silakan masuk terlebih dahulu.'
    );
  }

  if (typeof authService.verifyBearerClaimsOnly !== 'function') {
    return undefined;
  }

  try {
    const res = authService.verifyBearerClaimsOnly(bearer, {
      requiredEnv: 'OFFICIAL',
      ...(options?.lockForMutation !== undefined ? { lockForMutation: options.lockForMutation } : {}),
    });
    assertOfficialEnvironmentHeaders(request);
    return res;
  } catch (err) {
    if (err instanceof AuthServiceError && err.code === 'INVALID_ACCESS_TOKEN') {
      assertOfficialEnvironmentHeaders(request);
      return undefined;
    }
    throw err;
  }
}

export async function authenticateGatewayCaller(
  request: FastifyRequest,
  authService: AuthService,
  config: ServerConfig,
  options?: {
    allowMustChangePassword?: boolean;
    requiredRoles?: readonly ApprovedAppRole[];
  }
): Promise<AuthenticatedContext> {
  assertCsrfIfCookieTransport(request, config);

  const bearer = extractBearerToken(request);
  if (!bearer) {
    throw new AuthServiceError(
      'UNAUTHORIZED',
      401,
      'Sesi terautentikasi diperlukan. Silakan masuk terlebih dahulu.'
    );
  }

  return authService.authenticateBearer(bearer, {
    allowMustChangePassword: Boolean(options?.allowMustChangePassword),
    ...(options?.requiredRoles ? { requiredRoles: options.requiredRoles } : {}),
  });
}

const sandboxPreviewSchema = z
  .object({
    target_action: z.enum([
      'INSPECT_ISOLATION',
      'PREVIEW_PACKET_METADATA',
      'VALIDATE_SIMULATION_HEADER',
    ]),
    target_table: z.string().trim().max(64).optional(),
    paket_id: z.string().trim().max(128).optional(),
  })
  .strict();

export function registerSimulationRoutes(
  app: FastifyInstance,
  deps: SimulationRoutesDeps
): void {
  const { config, authService } = deps;

  app.get('/api/simulation/isolation-status', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      let authCtx: AuthenticatedContext;
      try {
        authCtx = await authenticateGatewayCaller(request, authService, config, {
          allowMustChangePassword: true,
        });
      } catch (err) {
        if (err instanceof AuthServiceError && err.code === 'ENV_SCOPE_MISMATCH') {
          const bearer = extractBearerToken(request);
          if (!bearer) throw err;
          authCtx = await authService.authenticateBearer(bearer, {
            allowMustChangePassword: true,
            requiredEnv: 'SIMULATION',
          });
        } else {
          throw err;
        }
      }

      return reply.code(200).send({
        isolated: true,
        officialDatabaseIsolated: true,
        simulationDatabaseName: 'mas_v4_simulation',
        officialWritesPermittedFromSimulation: false,
        crossDbRoutingBlocked: true,
        callerEnv: authCtx.session.accountEnv,
        callerRole: authCtx.session.role,
        callerHasOfficialAccess: authCtx.claimContext.accountEnv === 'OFFICIAL',
        simulationSandboxMode: 'READ_ONLY_CONTRACT_BOUNDARY',
        serverNow: new Date().toISOString(),
      });
    } catch (err) {
      return mapPgErrorToGatewayReply(err, reply, request.id);
    }
  });

  app.post('/api/simulation/sandbox/preview', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const authCtx = await authenticateGatewayCaller(request, authService, config, {
        allowMustChangePassword: false,
        requiredRoles: ['ADMIN', 'GURU', 'PENGAWAS'],
      });

      const parsed = sandboxPreviewSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        throw new GatewayError(
          'INPUT_INVALID',
          400,
          'Payload pratinjau simulasi tidak valid.',
          { details: { issues: parsed.error.issues.slice(0, 5) } }
        );
      }

      if (parsed.data.target_table) {
        return reply.code(403).send({
          error: 'SIMULATION_ISOLATION_VIOLATION',
          code: 'SIMULATION_ISOLATION_VIOLATION',
          message: `Rute simulasi tidak mengizinkan akses langsung atau mutasi tabel resmi (${parsed.data.target_table}).`,
          requestId: request.id,
        });
      }

      return reply.code(200).send({
        dryRunOnly: true,
        officialDbMutated: false,
        simulationDatabaseName: 'mas_v4_simulation',
        action: parsed.data.target_action,
        callerEnv: authCtx.session.accountEnv,
        callerRole: authCtx.session.role,
        status: 'ISOLATED_NO_OFFICIAL_SIDE_EFFECT',
        validatedAt: new Date().toISOString(),
      });
    } catch (err) {
      return mapPgErrorToGatewayReply(err, reply, request.id);
    }
  });
}
