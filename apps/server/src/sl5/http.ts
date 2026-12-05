import type { FastifyReply, FastifyRequest } from 'fastify';
import { withVerifiedSessionDbContext } from '../auth/internalAuthDb.js';
import type { AuthenticatedContext } from '../auth/service.js';
import { AuthServiceError, type ApprovedAppRole, type AuthDbPool, type VerifiedAuthSession } from '../auth/types.js';
import { DbCommitAmbiguousError, DbContextValidationError, DbTransactionRolledBackError } from '../db/context.js';
import { GatewayError } from '../gateway/errors.js';
import { MediaStoreError } from '../media/localStore.js';

export const SL5_JSON_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Cache-Control': 'private, no-store, no-cache, must-revalidate',
  Pragma: 'no-cache',
  Vary: 'Authorization',
  'X-Content-Type-Options': 'nosniff',
});

export function sendSl5Json(
  reply: FastifyReply,
  status: number,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {}
): FastifyReply {
  for (const [k, v] of Object.entries({ ...SL5_JSON_SECURITY_HEADERS, ...extraHeaders })) {
    reply.header(k, v);
  }
  return reply.code(status).type('application/json; charset=utf-8').send(body);
}

export function sendSl5Error(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {}
): FastifyReply {
  const headers: Record<string, string> = status === 503 ? { 'Retry-After': '2' } : {};
  return sendSl5Json(
    reply,
    status,
    { error: code, code, message, ...(status === 503 ? { retryable: true } : {}), ...extra, requestId: request.id },
    headers
  );
}

function pgCodeOf(err: unknown): string {
  if (err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code;
  }
  return '';
}

function isTransientDbError(err: unknown): boolean {
  const code = pgCodeOf(err);
  const msg = err instanceof Error ? err.message : '';
  return (
    code.startsWith('08') ||
    code.startsWith('57P') ||
    code === '57014' ||
    code === '53300' ||
    /timeout|terminated|ECONNREFUSED|ECONNRESET|connection/i.test(msg)
  );
}

/**
 * Sanitized SL5 error mapping. Infrastructure/availability failures always map to 503 (retryable) and are NEVER
 * converted into 403, so a DB hiccup can never look like an authorization decision (and vice versa).
 */
export function mapSl5Error(
  err: unknown,
  reply: FastifyReply,
  request: FastifyRequest,
  options: { unknownAs503?: boolean; busyCode?: string } = {}
): FastifyReply {
  const busyCode = options.busyCode ?? 'SERVICE_BUSY';
  if (err instanceof AuthServiceError) {
    return sendSl5Error(reply, request, err.statusCode, err.code, err.message, err.details ?? {});
  }
  if (err instanceof GatewayError) {
    return sendSl5Error(reply, request, err.statusCode, err.code, err.message, err.details ?? {});
  }
  if (err instanceof MediaStoreError) {
    return sendSl5Error(reply, request, err.statusCode, err.code, err.message);
  }
  if (err instanceof DbTransactionRolledBackError) {
    return sendSl5Error(reply, request, 409, err.code, 'Transaksi dibatalkan oleh database; tidak ada perubahan yang disimpan.');
  }
  if (err instanceof DbCommitAmbiguousError) {
    return sendSl5Error(reply, request, 503, err.code, 'Status penyimpanan tidak dapat dipastikan; ulangi dengan kunci idempotensi yang sama.');
  }
  if (err instanceof DbContextValidationError) {
    return sendSl5Error(reply, request, 400, err.code, err.message);
  }
  const code = pgCodeOf(err);
  if (code === '42501') {
    return sendSl5Error(reply, request, 403, 'FORBIDDEN', 'Akses ditolak oleh kebijakan keamanan server.');
  }
  if (code === '22023' || code === '22P02' || code === '22001' || code === '23514') {
    return sendSl5Error(reply, request, 400, 'INPUT_INVALID', 'Format parameter masukan tidak valid.');
  }
  if (code === '23505') {
    return sendSl5Error(reply, request, 409, 'DUPLICATE_CONFLICT', 'Data konflik atau duplikat sudah terdaftar.');
  }
  if (code === '55P03' || code === '40P01' || code === '40001') {
    return sendSl5Error(reply, request, 409, 'CONCURRENCY_CONFLICT', 'Data sedang diproses bersamaan; muat ulang lalu coba lagi.');
  }
  if (isTransientDbError(err) || options.unknownAs503) {
    return sendSl5Error(reply, request, 503, busyCode, 'Server sedang sibuk. Silakan coba lagi sebentar.');
  }
  request.log.error({ reqId: request.id, errCode: code || 'UNEXPECTED' }, 'SL5 unexpected error');
  return sendSl5Error(reply, request, 500, 'INTERNAL_ERROR', 'Terjadi kesalahan internal pada server.');
}

/** Read-only RPC under the caller's verified live session (SAS re-validated inside the transaction). */
export async function callVerifiedJsonRpc<T = Record<string, unknown>>(
  pool: AuthDbPool,
  authCtx: Pick<AuthenticatedContext, 'claimContext'>,
  sql: string,
  values: unknown[],
  options: {
    requiredRoles: readonly ApprovedAppRole[];
    allowMustChangePassword?: boolean;
    statementTimeoutMs?: number;
    lockForMutation?: boolean;
    onSessionVerified?: (session: VerifiedAuthSession) => void;
  }
): Promise<T | null> {
  return withVerifiedSessionDbContext<T | null>(
    pool,
    { ...authCtx.claimContext, lockForMutation: Boolean(options.lockForMutation) },
    async (tx) => {
      const res = await tx.query<{ result: T }>(sql, values);
      return res.rows[0]?.result ?? null;
    },
    {
      requiredRoles: options.requiredRoles,
      ...(options.allowMustChangePassword !== undefined ? { allowMustChangePassword: options.allowMustChangePassword } : {}),
      statementTimeoutMs: options.statementTimeoutMs ?? 8_000,
      ...(options.onSessionVerified ? { onSessionVerified: options.onSessionVerified } : {}),
    }
  );
}

/** Maps a `{ ok:false, error_code }` SQL result to an HTTP error (never leaks SQL details). */
export const SL5_RPC_ERROR_STATUS: Readonly<Record<string, number>> = Object.freeze({
  INPUT_INVALID: 400,
  LCR_FIELD_NOT_REVISABLE: 400,
  LCR_OPTION_SEMANTICS_REQUIRED: 400,
  LCR_ANSWER_KEY_INVALID: 400,
  LCR_MEDIA_REFERENCE_INVALID: 400,
  LCR_REASON_REQUIRED: 400,
  LCR_CONTENT_UNSAFE: 400,
  SCORING_REASON_REQUIRED: 400,
  MEDIA_SUBJECT_FORBIDDEN: 403,
  MEDIA_SUBJECT_UNRESOLVED: 403,
  LCR_SUBJECT_FORBIDDEN: 403,
  SCORING_SUBJECT_FORBIDDEN: 403,
  MEDIA_NOT_FOUND: 404,
  LCR_QUESTION_NOT_FOUND: 404,
  LCR_REVISION_NOT_FOUND: 404,
  REASSESSMENT_RUN_NOT_FOUND: 404,
  BONUS_QUESTION_NOT_FOUND: 404,
  ACTIVE_EXAM_MEDIA_LOCKED: 409,
  MEDIA_REFERENCED_BY_QUESTION: 409,
  MEDIA_REFERENCED_BY_REVISION_HISTORY: 409,
  LCR_REVISION_CONFLICT: 409,
  REASSESSMENT_PREVIEW_STALE: 409,
  REASSESSMENT_SCOPE_TOO_LARGE: 409,
  BONUS_ALREADY_GRANTED: 409,
  BONUS_NOT_ACTIVE: 409,
  MEDIA_STORAGE_DISABLED_FAIL_CLOSED: 503,
});

export function throwIfRpcRejected(result: unknown, fallbackMessage: string): Record<string, unknown> {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new GatewayError('UPSTREAM_CONTRACT_INVALID', 503, 'Respons server tidak lengkap; coba lagi.');
  }
  const obj = result as Record<string, unknown>;
  if (obj.ok === false) {
    const code = typeof obj.error_code === 'string' && /^[A-Z0-9_]{2,64}$/.test(obj.error_code) ? obj.error_code : 'FORBIDDEN';
    const status = SL5_RPC_ERROR_STATUS[code] ?? 403;
    const details: Record<string, unknown> = {};
    for (const k of ['field', 'option', 'current_content_sha256', 'current_preview_sha256']) {
      if (typeof obj[k] === 'string') details[k] = obj[k];
    }
    throw new GatewayError(code, status, fallbackMessage, { details });
  }
  return obj;
}

export function readHeader(request: FastifyRequest, name: string): string | undefined {
  const v = request.headers[name.toLowerCase()];
  if (typeof v === 'string' && v.trim()) return v.trim();
  if (Array.isArray(v) && typeof v[0] === 'string' && v[0].trim()) return v[0].trim();
  return undefined;
}
