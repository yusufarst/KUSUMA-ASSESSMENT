import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ServerConfig } from '../config/env.js';
import { createAuthPreHandler, extractBearerToken } from './middleware.js';
import { extractTrustedClientIp } from './rateLimiter.js';
import { createAuthService, type AuthService } from './service.js';
import { AuthServiceError, type AuthDbPool } from './types.js';

export interface RegisterAuthRoutesOptions {
  config: ServerConfig;
  pool: AuthDbPool;
  authService?: AuthService;
}

function asObjectBody(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AuthServiceError('INVALID_JSON', 400, 'Format body permintaan harus berupa objek JSON.');
  }
  return raw as Record<string, unknown>;
}

/** Re-authentication secret from the body (legacy) or the ACX `X-Reauth-Password` header (SL6 web ACX client). */
function readReauthPassword(request: FastifyRequest, body: Record<string, unknown>): { reauthPassword?: string } {
  if (typeof body.reauth_password === 'string') return { reauthPassword: body.reauth_password };
  const hdr = request.headers['x-reauth-password'];
  return typeof hdr === 'string' && hdr.length > 0 && hdr.length <= 1024 ? { reauthPassword: hdr } : {};
}

function sendAuthError(reply: FastifyReply, err: unknown, requestId: string): FastifyReply {
  if (err instanceof AuthServiceError) {
    if (err.extraHeaders) {
      for (const [k, v] of Object.entries(err.extraHeaders)) {
        reply.header(k, v);
      }
    }
    return reply.code(err.statusCode).send({
      error: err.code,
      message: err.message,
      ...(err.details ?? {}),
      requestId,
    });
  }

  const pgCode =
    err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
  if (pgCode === '42501') {
    return reply.code(403).send({
      error: 'FORBIDDEN',
      message: 'Akses ditolak oleh kebijakan keamanan database.',
      requestId,
    });
  }
  if (pgCode === '23505') {
    return reply.code(409).send({
      error: 'DUPLICATE_CONFLICT',
      message: 'Data konflik atau duplikat sudah terdaftar.',
      requestId,
    });
  }
  if (pgCode === '22023') {
    return reply.code(400).send({
      error: 'INPUT_INVALID',
      message: 'Masukan permintaan tidak valid.',
      requestId,
    });
  }
  if (pgCode === 'P0002') {
    return reply.code(404).send({
      error: 'NOT_FOUND',
      message: 'Data atau target tidak ditemukan.',
      requestId,
    });
  }

  throw err;
}

function parseLoginPayload(request: FastifyRequest, body: Record<string, unknown>, config: ServerConfig) {
  const clientIp = extractTrustedClientIp(request, config.server.trustProxyHops, config.server.trustedProxyCidrs);
  const userAgent = typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : undefined;
  return {
    identifier: String(body.identifier ?? ''),
    password: String(body.password ?? ''),
    ...(typeof body.role_hint === 'string' ? { roleHint: body.role_hint } : {}),
    ...(typeof body.client_type === 'string'
      ? { clientType: body.client_type }
      : typeof request.headers['x-client-type'] === 'string'
        ? { clientType: request.headers['x-client-type'] }
        : {}),
    ...(typeof body.device_id === 'string'
      ? { deviceId: body.device_id }
      : typeof request.headers['x-device-id'] === 'string'
        ? { deviceId: request.headers['x-device-id'] }
        : {}),
    ...(typeof body.device_label === 'string' ? { deviceLabel: body.device_label } : {}),
    ...(typeof body.transfer_ticket === 'string' ? { transferTicket: body.transfer_ticket } : {}),
    clientIp,
    ...(userAgent ? { userAgent } : {}),
  };
}

function parseRefreshPayload(request: FastifyRequest, body: Record<string, unknown>, config: ServerConfig) {
  const token =
    typeof body.refresh_token === 'string'
      ? body.refresh_token
      : typeof body.refreshToken === 'string'
        ? body.refreshToken
        : '';
  const devId =
    typeof body.device_id === 'string'
      ? body.device_id
      : typeof request.headers['x-device-id'] === 'string'
        ? request.headers['x-device-id']
        : undefined;
  const reqId =
    typeof body.refresh_request_id === 'string'
      ? body.refresh_request_id
      : typeof request.headers['x-refresh-request-id'] === 'string'
        ? request.headers['x-refresh-request-id']
        : undefined;

  return {
    refreshToken: token,
    ...(devId ? { deviceId: devId } : {}),
    ...(reqId ? { refreshRequestId: reqId } : {}),
    clientIp: extractTrustedClientIp(request, config.server.trustProxyHops, config.server.trustedProxyCidrs),
  };
}

export function registerAuthRoutes(app: FastifyInstance, options: RegisterAuthRoutesOptions): AuthService {
  const { config, pool } = options;
  const authService = options.authService ?? createAuthService({ config, pool });

  const requireAuthAnyState = createAuthPreHandler(authService, config, { allowMustChangePassword: true });
  const requireAuthActive = createAuthPreHandler(authService, config, { allowMustChangePassword: false });
  const requireAdmin = createAuthPreHandler(authService, config, {
    requiredRoles: ['ADMIN'],
    allowMustChangePassword: false,
    lockForMutation: true,
  });
  const requireStaff = createAuthPreHandler(authService, config, {
    requiredRoles: ['GURU', 'PENGAWAS'],
    allowMustChangePassword: false,
    lockForMutation: true,
  });
  const requireStudent = createAuthPreHandler(authService, config, {
    requiredRoles: ['SISWA'],
    allowMustChangePassword: false,
  });

  app.get('/api/auth/public-config', async (_request, reply) => {
    return reply.code(200).send(authService.getPublicConfig());
  });

  app.post('/api/auth/login', async (request, reply) => {
    try {
      const body = asObjectBody(request.body);
      const out = await authService.login(parseLoginPayload(request, body, config));
      return reply.code(200).send(out);
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.post('/api/auth/refresh', async (request, reply) => {
    try {
      const body = asObjectBody(request.body);
      const out = await authService.refreshSession(parseRefreshPayload(request, body, config));
      return reply.code(200).send(out);
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.post('/api/auth/logout', async (request, reply) => {
    try {
      const body = request.body && typeof request.body === 'object' && !Array.isArray(request.body)
        ? (request.body as Record<string, unknown>)
        : {};
      const refreshToken =
        typeof body.refresh_token === 'string'
          ? body.refresh_token
          : typeof body.refreshToken === 'string'
            ? body.refreshToken
            : null;
      const out = await authService.logout({
        bearerToken: extractBearerToken(request),
        refreshToken,
      });
      return reply.code(200).send(out);
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.get('/api/auth/me', async (request, reply) => {
    try {
      const q = (request.query ?? {}) as { select?: unknown };
      const select = typeof q.select === 'string' ? q.select : undefined;
      if (typeof authService.verifyBearerClaimsOnly === 'function' && typeof authService.getMyProfileByClaims === 'function') {
        const bearer = extractBearerToken(request);
        if (!bearer) {
          throw new AuthServiceError('UNAUTHORIZED', 401, 'Sesi terautentikasi diperlukan. Silakan masuk terlebih dahulu.');
        }
        const { claimContext } = authService.verifyBearerClaimsOnly(bearer, { requiredEnv: 'OFFICIAL' });
        const { session, profile } = await authService.getMyProfileByClaims(claimContext, select);
        return reply.code(200).send({ user: { id: session.userId }, masProfile: profile });
      }
      await requireAuthAnyState(request, reply);
      const profile = await authService.getMyProfile(request.auth!, select);
      return reply.code(200).send({ user: { id: request.auth!.session.userId }, masProfile: profile });
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.get('/api/auth/sessions/current', async (request, reply) => {
    try {
      if (typeof authService.verifyBearerClaimsOnly === 'function' && typeof authService.getMyProfileByClaims === 'function') {
        const bearer = extractBearerToken(request);
        if (!bearer) {
          throw new AuthServiceError('UNAUTHORIZED', 401, 'Sesi terautentikasi diperlukan. Silakan masuk terlebih dahulu.');
        }
        const { claimContext } = authService.verifyBearerClaimsOnly(bearer, { requiredEnv: 'OFFICIAL' });
        const { session, profile } = await authService.getMyProfileByClaims(claimContext);
        return reply.code(200).send({
          user: {
            id: session.userId,
            email: null,
            email_masked: true,
          },
          session: {
            sessionId: session.sessionId,
            clientType: session.clientType,
            deviceId: session.deviceId,
          },
          masProfile: profile,
        });
      }
      await requireAuthAnyState(request, reply);
      const profile = await authService.getMyProfile(request.auth!);
      return reply.code(200).send({
        user: {
          id: request.auth!.session.userId,
          email: null,
          email_masked: true,
        },
        session: {
          sessionId: request.auth!.session.sessionId,
          clientType: request.auth!.session.clientType,
          deviceId: request.auth!.session.deviceId,
        },
        masProfile: profile,
      });
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.post('/api/auth/reauth', { preHandler: [requireAuthActive] }, async (request, reply) => {
    try {
      const body = asObjectBody(request.body);
      const pw = typeof body.current_password === 'string'
        ? body.current_password
        : typeof body.password === 'string'
          ? body.password
          : '';
      const out = await authService.reauthenticate(request.auth!, pw);
      return reply.code(200).send({ reauthenticated: true, ...out });
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.post('/api/auth/change-password', { preHandler: [requireAuthAnyState] }, async (request, reply) => {
    try {
      const body = asObjectBody(request.body);
      const out = await authService.changeOwnPassword(request.auth!, body);
      return reply.code(200).send(out);
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.post('/api/auth/staff/switch-role', { preHandler: [requireStaff] }, async (request, reply) => {
    try {
      const body = asObjectBody(request.body);
      const out = await authService.switchStaffRole(request.auth!, body.target_role ?? body.p_target_role);
      return reply.code(200).send(out);
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.get('/api/auth/sessions/active', async (request, reply) => {
    try {
      const q = (request.query ?? {}) as {
        select?: unknown;
        role?: unknown;
        search?: unknown;
        limit?: unknown;
        cursor_at?: unknown;
        cursor_id?: unknown;
      };
      const select = typeof q.select === 'string' ? q.select : undefined;
      const roleFilter = typeof q.role === 'string' ? q.role.trim().toUpperCase() : undefined;
      const search = typeof q.search === 'string' ? q.search.trim().slice(0, 120) : undefined;
      const limitRaw = typeof q.limit === 'string' ? Number.parseInt(q.limit, 10) : typeof q.limit === 'number' ? q.limit : undefined;
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.trunc(limitRaw!))) : undefined;
      const cursorAt = typeof q.cursor_at === 'string' && q.cursor_at.trim() ? q.cursor_at.trim() : undefined;
      const cursorId = typeof q.cursor_id === 'string' && q.cursor_id.trim() ? q.cursor_id.trim() : undefined;

      if (typeof authService.verifyBearerClaimsOnly === 'function' && typeof authService.listActiveSessionsFiltered === 'function') {
        const bearer = extractBearerToken(request);
        if (!bearer) {
          throw new AuthServiceError('UNAUTHORIZED', 401, 'Sesi terautentikasi diperlukan. Silakan masuk terlebih dahulu.');
        }
        const { claimContext } = authService.verifyBearerClaimsOnly(bearer, { requiredEnv: 'OFFICIAL' });
        const out = await authService.listActiveSessionsFiltered(claimContext, {
          ...(roleFilter ? { role: roleFilter } : {}),
          ...(search ? { search } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(cursorAt ? { cursorAt } : {}),
          ...(cursorId ? { cursorId } : {}),
          ...(select ? { requestedSelect: select } : {}),
        });
        return reply.code(200).send(out);
      }

      await requireAuthActive(request, reply);
      const sessions = await authService.listActiveSessions(request.auth!, select);
      return reply.code(200).send({
        sessions,
        total_matching: sessions.length,
        has_more: false,
        next_cursor_at: null,
        next_cursor_id: null,
      });
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.post('/api/auth/sessions/transfer', { preHandler: [requireAdmin] }, async (request, reply) => {
    try {
      const body = asObjectBody(request.body);
      const idemHdr = typeof request.headers['idempotency-key'] === 'string' ? request.headers['idempotency-key'] : undefined;
      const out = await authService.authorizeSessionTransfer(request.auth!, {
        targetUserId: String(body.target_user_id ?? ''),
        reason: String(body.reason ?? ''),
        ...(typeof body.exam_attempt_id === 'string' ? { examAttemptId: body.exam_attempt_id } : {}),
        ...(typeof body.confirm_action === 'boolean' ? { confirmAction: body.confirm_action } : {}),
        ...readReauthPassword(request, body),
        ...(typeof body.idempotency_key === 'string'
          ? { idempotencyKey: body.idempotency_key }
          : idemHdr
            ? { idempotencyKey: idemHdr }
            : {}),
      });
      return reply.code(200).send(out);
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.post('/api/auth/sessions/transfer/cancel', { preHandler: [requireAdmin] }, async (request, reply) => {
    try {
      const body = asObjectBody(request.body);
      const idemHdr = typeof request.headers['idempotency-key'] === 'string' ? request.headers['idempotency-key'] : undefined;
      const out = await authService.cancelSessionTransfer(request.auth!, {
        targetUserId: String(body.target_user_id ?? ''),
        reason: String(body.reason ?? ''),
        ...(typeof body.confirm_action === 'boolean' ? { confirmAction: body.confirm_action } : {}),
        ...readReauthPassword(request, body),
        ...(typeof body.idempotency_key === 'string'
          ? { idempotencyKey: body.idempotency_key }
          : idemHdr
            ? { idempotencyKey: idemHdr }
            : {}),
      });
      return reply.code(200).send(out);
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.post('/api/auth/sessions/exam-transfer', { preHandler: [requireAdmin] }, async (request, reply) => {
    try {
      const body = asObjectBody(request.body);
      const out = await authService.transferExamExecution(request.auth!, {
        attemptId: String(body.attempt_id ?? ''),
        targetSessionId: String(body.target_session_id ?? ''),
        expectedOwnerSessionId: typeof body.expected_owner_session_id === 'string' ? body.expected_owner_session_id : null,
        expectedGeneration: typeof body.expected_generation === 'number' ? body.expected_generation : NaN,
        reason: String(body.reason ?? ''),
        confirmAction: body.confirm_action === true,
        ...readReauthPassword(request, body),
        ...(typeof request.headers['idempotency-key'] === 'string' ? { idempotencyKey: request.headers['idempotency-key'] } : {}),
      });
      return reply.code(200).send(out);
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.post('/api/auth/sessions/revoke', { preHandler: [requireAdmin] }, async (request, reply) => {
    try {
      const body = asObjectBody(request.body);
      const idemHdr = typeof request.headers['idempotency-key'] === 'string' ? request.headers['idempotency-key'] : undefined;
      const targetSessionId =
        typeof body.target_session_id === 'string'
          ? body.target_session_id
          : typeof body.targetSessionId === 'string'
            ? body.targetSessionId
            : undefined;
      const revokeAll =
        typeof body.revoke_all === 'boolean'
          ? body.revoke_all
          : typeof body.revokeAll === 'boolean'
            ? body.revokeAll
            : undefined;
      const out = await authService.revokeSessionByAdmin(request.auth!, {
        targetUserId: String(body.target_user_id ?? ''),
        ...(targetSessionId ? { targetSessionId } : {}),
        ...(typeof revokeAll === 'boolean' ? { revokeAll } : {}),
        ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
        ...(typeof body.confirm_action === 'boolean' ? { confirmAction: body.confirm_action } : {}),
        ...readReauthPassword(request, body),
        ...(typeof body.idempotency_key === 'string'
          ? { idempotencyKey: body.idempotency_key }
          : idemHdr
            ? { idempotencyKey: idemHdr }
            : {}),
      });
      return reply.code(200).send(out);
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.post('/api/auth/accounts/bootstrap-first-admin', async (request, reply) => {
    try {
      const body = asObjectBody(request.body);
      const secret = typeof request.headers['x-bootstrap-secret'] === 'string' ? request.headers['x-bootstrap-secret'] : '';
      const out = await authService.bootstrapFirstAdmin(secret, body);
      return reply.code(200).send(out);
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.post('/api/auth/accounts/provision', { preHandler: [requireAdmin] }, async (request, reply) => {
    try {
      const body = asObjectBody(request.body);
      const idemHdr = typeof request.headers['idempotency-key'] === 'string' ? request.headers['idempotency-key'] : undefined;
      const merged = idemHdr && !body.idempotency_key ? { ...body, idempotency_key: idemHdr } : body;
      const out = await authService.adminProvision(request.auth!, merged);
      return reply.code(200).send(out);
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.post('/api/auth/accounts/reset-credential', { preHandler: [requireAdmin] }, async (request, reply) => {
    try {
      const body = asObjectBody(request.body);
      const idemHdr = typeof request.headers['idempotency-key'] === 'string' ? request.headers['idempotency-key'] : undefined;
      const merged = idemHdr && !body.idempotency_key ? { ...body, idempotency_key: idemHdr } : body;
      const out = await authService.adminResetCredential(request.auth!, merged);
      return reply.code(200).send(out);
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.post('/api/auth/accounts/status', { preHandler: [requireAdmin] }, async (request, reply) => {
    try {
      const body = asObjectBody(request.body);
      const idemHdr = typeof request.headers['idempotency-key'] === 'string' ? request.headers['idempotency-key'] : undefined;
      const merged = idemHdr && !body.idempotency_key ? { ...body, idempotency_key: idemHdr } : body;
      const out = await authService.setAccountStatus(request.auth!, merged);
      return reply.code(200).send(out);
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.post('/api/auth/accounts/staff-capabilities', { preHandler: [requireAdmin] }, async (request, reply) => {
    try {
      const body = asObjectBody(request.body);
      const idemHdr = typeof request.headers['idempotency-key'] === 'string' ? request.headers['idempotency-key'] : undefined;
      const merged = idemHdr && !body.idempotency_key ? { ...body, idempotency_key: idemHdr } : body;
      const out = await authService.setStaffCapabilities(request.auth!, merged);
      return reply.code(200).send(out);
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.get('/api/auth/accounts/directory', { preHandler: [requireAuthActive] }, async (request, reply) => {
    try {
      const q = (request.query ?? {}) as { kind?: unknown; select?: unknown };
      const kindStr = typeof q.kind === 'string' ? q.kind.trim().toLowerCase() : 'students';
      if (kindStr !== 'students' && kindStr !== 'proctors') {
        throw new AuthServiceError('INPUT_INVALID', 400, 'Parameter kind harus students atau proctors.');
      }
      const select = typeof q.select === 'string' ? q.select : undefined;
      const records = await authService.listAccountDirectory(request.auth!, kindStr, select);
      return reply.code(200).send({ records });
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.post('/api/auth/student/verify-entry-code', { preHandler: [requireStudent] }, async (request, reply) => {
    try {
      const body = asObjectBody(request.body);
      const trustedIp = extractTrustedClientIp(request, config.server.trustProxyHops, config.server.trustedProxyCidrs);
      const out = await authService.verifyStudentEntryCode(
        request.auth!,
        body.session_token ?? body.p_session_token,
        trustedIp
      );
      return reply.code(200).send(out);
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.post('/api/auth/device-binding/register', { preHandler: [requireAuthActive] }, async (request, reply) => {
    try {
      const body = asObjectBody(request.body);
      const out = await authService.registerDeviceBindingKey(request.auth!, {
        deviceId: String(body.device_id ?? request.headers['x-device-id'] ?? ''),
        publicKeySpkiB64: String(body.public_key_spki_b64 ?? ''),
      });
      return reply.code(200).send(out);
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.post('/api/auth/device-binding/challenge', { preHandler: [requireAuthActive] }, async (request, reply) => {
    try {
      const body = asObjectBody(request.body);
      const out = await authService.issueDeviceBindingChallenge(request.auth!, {
        deviceId: String(body.device_id ?? request.headers['x-device-id'] ?? ''),
        ...(typeof body.purpose === 'string' ? { purpose: body.purpose } : {}),
      });
      return reply.code(200).send(out);
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  app.post('/api/auth/device-binding/verify', { preHandler: [requireAuthActive] }, async (request, reply) => {
    try {
      const body = asObjectBody(request.body);
      const out = await authService.verifyDeviceBindingAssertion(request.auth!, {
        challengeId: String(body.challenge_id ?? ''),
        deviceId: String(body.device_id ?? request.headers['x-device-id'] ?? ''),
        keyFingerprint: String(body.key_fingerprint ?? ''),
        signatureB64: String(body.signature_b64 ?? ''),
        ...(typeof body.context_digest === 'string' ? { clientContextDigest: body.context_digest } : {}),
      });
      return reply.code(200).send(out);
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  // Compatibility bridge preserving existing frontend `/functions/auth-resolve-login` contract cleanly
  app.post('/functions/auth-resolve-login', async (request, reply) => {
    try {
      const body = asObjectBody(request.body);
      const action = typeof body.action === 'string' ? body.action : 'login';
      const { action: _ignoredAction, ...restBody } = body;
      void _ignoredAction;
      const idemHdr = typeof request.headers['idempotency-key'] === 'string' ? request.headers['idempotency-key'] : undefined;
      const cleanBody = idemHdr && !restBody.idempotency_key ? { ...restBody, idempotency_key: idemHdr } : restBody;

      if (action === 'login') {
        return reply.code(200).send(await authService.login(parseLoginPayload(request, body, config)));
      }
      if (action === 'refresh_session') {
        return reply.code(200).send(await authService.refreshSession(parseRefreshPayload(request, body, config)));
      }
      if (action === 'bootstrap_first_admin') {
        const secret = typeof request.headers['x-bootstrap-secret'] === 'string' ? request.headers['x-bootstrap-secret'] : '';
        return reply.code(200).send(await authService.bootstrapFirstAdmin(secret, cleanBody));
      }

      const preHandler =
        action === 'change_own_password' || action === 'logout' ? requireAuthAnyState : requireAdmin;
      await preHandler(request, reply);

      if (action === 'change_own_password') {
        return reply.code(200).send(await authService.changeOwnPassword(request.auth!, cleanBody));
      }
      if (action === 'logout') {
        const rt =
          typeof body.refresh_token === 'string'
            ? body.refresh_token
            : typeof body.refreshToken === 'string'
              ? body.refreshToken
              : null;
        return reply.code(200).send(await authService.logout({ bearerToken: extractBearerToken(request), refreshToken: rt }));
      }
      if (action === 'admin_provision') {
        return reply.code(200).send(await authService.adminProvision(request.auth!, cleanBody));
      }
      if (action === 'admin_reset_credential') {
        return reply.code(200).send(await authService.adminResetCredential(request.auth!, cleanBody));
      }

      throw new AuthServiceError('UNSUPPORTED_ACTION', 400, 'Aksi autentikasi tidak dikenal.');
    } catch (err) {
      return sendAuthError(reply, err, request.id);
    }
  });

  return authService;
}
