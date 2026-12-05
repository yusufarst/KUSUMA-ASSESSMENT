import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ServerConfig } from '../config/env.js';
import type { AuthService, AuthenticatedContext } from './service.js';
import { AuthServiceError, type ApprovedAppRole } from './types.js';

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthenticatedContext;
  }
}

export function extractBearerToken(request: Pick<FastifyRequest, 'headers'>): string | null {
  const raw = request.headers.authorization;
  if (typeof raw !== 'string') return null;
  if (!raw.toLowerCase().startsWith('bearer ')) return null;
  const tok = raw.slice(7).trim();
  return tok.length > 0 ? tok : null;
}

export function assertCsrfIfCookieTransport(
  request: Pick<FastifyRequest, 'method' | 'headers'>,
  config: ServerConfig
): void {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return;
  }

  const hasCookie = typeof request.headers.cookie === 'string' && request.headers.cookie.trim().length > 0;
  if (!hasCookie) {
    return;
  }

  // When cookies are attached on a mutating request, require matching Origin + explicit custom CSRF header
  const origin = typeof request.headers.origin === 'string' ? request.headers.origin.trim().replace(/\/$/, '') : '';
  const allowedOrigin = config.server.publicOrigin.replace(/\/$/, '');
  const isDevLoopbackOrigin =
    config.nodeEnv !== 'production' && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin);

  if (origin !== allowedOrigin && !isDevLoopbackOrigin) {
    throw new AuthServiceError(
      'CSRF_ORIGIN_MISMATCH',
      403,
      'Permintaan mutasi dari origin eksternal ditolak (CSRF protection).'
    );
  }

  const csrfToken = request.headers['x-csrf-token'];
  if (typeof csrfToken !== 'string' || csrfToken.trim().length < 8) {
    throw new AuthServiceError(
      'CSRF_TOKEN_MISSING',
      403,
      'Header verifikasi CSRF diperlukan saat menggunakan transportasi cookie.'
    );
  }
}

export function createAuthPreHandler(
  authService: AuthService,
  config: ServerConfig,
  options?: {
    allowMustChangePassword?: boolean;
    requiredRoles?: readonly ApprovedAppRole[];
    lockForMutation?: boolean;
  }
) {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    assertCsrfIfCookieTransport(request, config);

    const bearer = extractBearerToken(request);
    if (!bearer) {
      throw new AuthServiceError('UNAUTHORIZED', 401, 'Sesi terautentikasi diperlukan. Silakan masuk terlebih dahulu.');
    }

    request.auth = await authService.authenticateBearer(bearer, {
      allowMustChangePassword: Boolean(options?.allowMustChangePassword),
      requiredEnv: 'OFFICIAL',
      ...(options?.requiredRoles ? { requiredRoles: options.requiredRoles } : {}),
      lockForMutation: Boolean(options?.lockForMutation),
    });
  };
}
