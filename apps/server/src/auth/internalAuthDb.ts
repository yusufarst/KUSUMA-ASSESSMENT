import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import {
  DbCommitAmbiguousError,
  DbContextValidationError,
  DbTransactionRolledBackError,
  assertCallbackSqlAllowed,
  type DbTransactionClient,
} from '../db/context.js';
import {
  ACCOUNT_ENVS,
  APPROVED_APP_ROLES,
  AuthServiceError,
  CLIENT_TYPES,
  type AccountEnv,
  type ApprovedAppRole,
  type AuthClientType,
  type AuthDbPool,
  type AuthPoolClient,
  type VerifiedAuthSession,
} from './types.js';

export const ALLOWED_INTERNAL_AUTH_RPCS = new Set([
  'auth.rpc_internal_login_prepare',
  'auth.rpc_internal_session_lifecycle',
  'auth.rpc_internal_refresh_rotate',
  'auth.rpc_internal_verify_session_and_credentials',
  'auth.rpc_internal_batch_validate_sessions',
  'auth.rpc_internal_list_active_sessions_filtered',
  'auth.rpc_internal_device_binding',
] as const);

export type InternalAuthRpcName =
  | 'auth.rpc_internal_login_prepare'
  | 'auth.rpc_internal_session_lifecycle'
  | 'auth.rpc_internal_refresh_rotate'
  | 'auth.rpc_internal_verify_session_and_credentials'
  | 'auth.rpc_internal_batch_validate_sessions'
  | 'auth.rpc_internal_list_active_sessions_filtered'
  | 'auth.rpc_internal_device_binding';

export interface ValidateSessionPayload {
  userId: string;
  sessionId: string;
  authVersion: number;
  sessionVersion: number;
  accountEnv: AccountEnv;
  lockForMutation?: boolean;
}

function isConnectionCompromised(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
  const msg = 'message' in err ? String((err as { message?: unknown }).message ?? '') : '';
  return (
    code.startsWith('08') ||
    code.startsWith('57P') ||
    code === '57014' ||
    /connection|terminated|timeout|broken pipe|econnreset|abort/i.test(msg)
  );
}

export const PLAN_PRESERVING_SESSION_HYGIENE_SQL =
  'RESET ALL; CLOSE ALL; UNLISTEN *; DEALLOCATE ALL; DISCARD TEMP; SELECT pg_advisory_unlock_all();';

async function discardSessionHygiene(client: AuthPoolClient): Promise<boolean> {
  try {
    await client.query(PLAN_PRESERVING_SESSION_HYGIENE_SQL);
    return true;
  } catch {
    return false;
  }
}

export async function withInternalAuthRpc<T>(
  pool: AuthDbPool,
  rpcName: InternalAuthRpcName,
  sql: string,
  params: unknown[],
  options?: { statementTimeoutMs?: number }
): Promise<T> {
  if (!ALLOWED_INTERNAL_AUTH_RPCS.has(rpcName)) {
    throw new AuthServiceError('FORBIDDEN_INTERNAL_RPC', 500, 'RPC autentikasi internal tidak terdaftar.');
  }
  const normalizedSql = sql.trim();
  if (!normalizedSql.toUpperCase().startsWith('SELECT ') || !normalizedSql.includes(rpcName)) {
    throw new AuthServiceError('INVALID_INTERNAL_RPC_SQL', 500, 'Bentuk kueri RPC internal tidak sesuai kontrak.');
  }

  const timeoutMs = Math.max(500, Math.min(30_000, Math.trunc(options?.statementTimeoutMs ?? 10_000)));
  const client = await pool.connect();
  let discard = false;
  let txStarted = false;
  const errGuard = () => {
    discard = true;
  };
  client.on('error', errGuard);

  try {
    await client.query('BEGIN');
    txStarted = true;
    await client.query(`SET LOCAL statement_timeout = ${timeoutMs}; SET LOCAL jit = off;`);

    const res = await client.query<{ result: T }>(sql, params);
    const commitRes = await client.query('COMMIT');
    txStarted = false;

    if (commitRes.command === 'ROLLBACK') {
      if (!discard) {
        if (!(await discardSessionHygiene(client))) discard = true;
      }
      throw new DbTransactionRolledBackError('ROLLBACK');
    }
    if (commitRes.command !== 'COMMIT') {
      discard = true;
      throw new DbCommitAmbiguousError(`Unexpected COMMIT tag in ${rpcName}: ${String(commitRes.command)}`);
    }

    if (!discard) {
      if (!(await discardSessionHygiene(client))) discard = true;
    }

    const row = res.rows[0];
    if (!row) {
      throw new AuthServiceError('INTERNAL_RPC_EMPTY', 500, 'Respons RPC autentikasi internal kosong.');
    }
    return row.result;
  } catch (err) {
    if (isConnectionCompromised(err) || err instanceof DbCommitAmbiguousError) {
      discard = true;
    }
    if (txStarted) {
      await client.query('ROLLBACK').catch(() => {
        discard = true;
      });
      if (!discard && !(await discardSessionHygiene(client))) {
        discard = true;
      }
    }
    throw err;
  } finally {
    client.off('error', errGuard);
    client.release(discard);
  }
}

export function mapSessionValidationRow(raw: Record<string, unknown>): VerifiedAuthSession {
  const roleStr = String(raw.role ?? '').toUpperCase();
  const appRole: ApprovedAppRole = (APPROVED_APP_ROLES as readonly string[]).includes(roleStr)
    ? (roleStr as ApprovedAppRole)
    : 'SISWA';
  const envStr = String(raw.account_env ?? 'OFFICIAL').toUpperCase();
  const accountEnv: AccountEnv = (ACCOUNT_ENVS as readonly string[]).includes(envStr)
    ? (envStr as AccountEnv)
    : 'OFFICIAL';
  const cTypeStr = String(raw.client_type ?? 'WEB_BROWSER').toUpperCase();
  const clientType: AuthClientType = (CLIENT_TYPES as readonly string[]).includes(cTypeStr)
    ? (cTypeStr as AuthClientType)
    : 'WEB_BROWSER';

  return {
    userId: String(raw.user_id ?? ''),
    sessionId: String(raw.session_id ?? ''),
    role: appRole,
    linkedEntityId: String(raw.linked_entity_id ?? ''),
    displayName: String(raw.display_name ?? ''),
    mustChangePassword: Boolean(raw.must_change_password),
    credentialState: String(raw.credential_state ?? 'ACTIVE'),
    isTeacher: Boolean(raw.is_teacher),
    isProctor: Boolean(raw.is_proctor),
    assignedMapel: Array.isArray(raw.assigned_mapel)
      ? raw.assigned_mapel.map((m) => String(m ?? ''))
      : [],
    accountEnv,
    authVersion: Number(raw.auth_version ?? 1),
    sessionVersion: Number(raw.session_version ?? 1),
    lastReauthAt: typeof raw.last_reauth_at === 'string' ? raw.last_reauth_at : null,
    deviceId: String(raw.device_id ?? ''),
    clientType,
  };
}

export function mapSessionInvalidError(code: string): AuthServiceError {
  if (code === 'SESSION_EXPIRED') {
    return new AuthServiceError('SESSION_EXPIRED', 401, 'Sesi masuk Anda telah kedaluwarsa. Silakan masuk kembali.');
  }
  if (code === 'ACCOUNT_DISABLED_OR_LOCKED') {
    return new AuthServiceError(
      'ACCOUNT_DISABLED_OR_LOCKED',
      401,
      'Akun Anda sedang dinonaktifkan atau dikunci. Hubungi Administrator atau Pengawas Ruang.'
    );
  }
  if (code === 'ENV_SCOPE_MISMATCH') {
    return new AuthServiceError(
      'ENV_SCOPE_MISMATCH',
      403,
      'Sesi simulasi ditolak mengakses sumber daya ujian resmi.'
    );
  }
  return new AuthServiceError(
    code || 'SESSION_FENCED_OR_REVOKED',
    401,
    'Sesi masuk Anda telah dicabut, diganti, atau dipindahkan ke perangkat lain. Silakan masuk kembali.'
  );
}

/**
 * Transaction-boundary session validation & RLS wrapper (CF-03 + SAS anti-TOCTOU):
 * Executes `auth.rpc_internal_verify_session_and_credentials('VALIDATE_SESSION', ...)`
 * INSIDE the PostgreSQL transaction (with optional `FOR SHARE` row lock) BEFORE switching
 * to `SET LOCAL ROLE authenticated` and invoking callback `fn(tx, verifiedSession)`.
 */
export interface VerifiedTxIdempotencySpec<T> {
  actionName: string;
  idempotencyKeyHash: string;
  requestFingerprintHash: string;
  reauthWindowSeconds: number;
  reauthVerifiedByServer: boolean;
  sanitizeResponse: (out: T) => Record<string, unknown>;
}

export async function withVerifiedSessionDbContext<T>(
  pool: AuthDbPool,
  claimContext: ValidateSessionPayload,
  fn: (tx: DbTransactionClient, session: VerifiedAuthSession) => Promise<T>,
  options?: {
    requiredRoles?: readonly ApprovedAppRole[];
    allowMustChangePassword?: boolean;
    statementTimeoutMs?: number;
    batchSetup?: boolean;
    idempotency?: VerifiedTxIdempotencySpec<T>;
    onSessionVerified?: (session: VerifiedAuthSession) => void;
  }
): Promise<T> {
  const timeoutMs = Math.max(500, Math.min(60_000, Math.trunc(options?.statementTimeoutMs ?? 15_000)));
  const client = await pool.connect();
  let discard = false;
  let txStarted = false;
  let callbackActive = false;
  let inFlightQueries = 0;

  const errGuard = () => {
    discard = true;
  };
  client.on('error', errGuard);

  const scopedClient: DbTransactionClient = Object.freeze({
    query<R extends QueryResultRow = QueryResultRow, I extends unknown[] = unknown[]>(
      queryTextOrConfig: string | Parameters<PoolClient['query']>[0],
      values?: I
    ): Promise<QueryResult<R>> {
      if (!callbackActive) {
        return Promise.reject(
          new DbContextValidationError('TRANSACTION_CONTEXT_CLOSED', 'Koneksi transaksi sudah ditutup.')
        );
      }
      const sqlText = typeof queryTextOrConfig === 'string' ? queryTextOrConfig : (queryTextOrConfig as { text?: string })?.text;
      if (typeof sqlText !== 'string' || !sqlText.trim()) {
        return Promise.reject(new DbContextValidationError('INVALID_SQL_QUERY', 'Query SQL tidak boleh kosong.'));
      }
      try {
        assertCallbackSqlAllowed(sqlText);
      } catch (e) {
        return Promise.reject(e);
      }
      inFlightQueries += 1;
      const p =
        typeof queryTextOrConfig === 'string'
          ? values !== undefined
            ? client.query(queryTextOrConfig, values)
            : client.query(queryTextOrConfig)
          : client.query(queryTextOrConfig as never);
      return p.finally(() => {
        inFlightQueries = Math.max(0, inFlightQueries - 1);
      }) as Promise<QueryResult<R>>;
    },
  });

  try {
    const localSettings = `SET LOCAL statement_timeout = ${timeoutMs}; SET LOCAL jit = off;`;
    if (options?.batchSetup && !claimContext.lockForMutation && !options.idempotency) {
      // BEGIN may succeed before a later statement in the same message fails.
      txStarted = true;
      await client.query(`BEGIN; ${localSettings}`);
    } else {
      await client.query('BEGIN');
      txStarted = true;
      await client.query(localSettings);
    }

    const valRes = await client.query<{ result: Record<string, unknown> }>(
      `SELECT auth.rpc_internal_verify_session_and_credentials('VALIDATE_SESSION', $1::jsonb) AS result;`,
      [
        JSON.stringify({
          user_id: claimContext.userId,
          session_id: claimContext.sessionId,
          auth_version: claimContext.authVersion,
          session_version: claimContext.sessionVersion,
          account_env: claimContext.accountEnv,
          lock_for_mutation: Boolean(claimContext.lockForMutation),
        }),
      ]
    );
    const valRow = valRes.rows[0]?.result;
    if (!valRow || valRow.valid !== true) {
      throw mapSessionInvalidError(String(valRow?.code ?? 'SESSION_FENCED_OR_REVOKED'));
    }

    const verifiedSession = mapSessionValidationRow(valRow);
    if (verifiedSession.accountEnv !== claimContext.accountEnv) {
      throw mapSessionInvalidError('ENV_SCOPE_MISMATCH');
    }
    if (options?.requiredRoles && !options.requiredRoles.includes(verifiedSession.role)) {
      throw new AuthServiceError(
        'FORBIDDEN',
        403,
        `Akses ditolak: peran ${verifiedSession.role} tidak berhak menjalankan operasi ini.`
      );
    }
    if (!options?.allowMustChangePassword && verifiedSession.mustChangePassword) {
      throw new AuthServiceError(
        'PASSWORD_CHANGE_REQUIRED',
        403,
        'Anda wajib mengganti kata sandi awal sebelum mengakses fitur lain.'
      );
    }

    options?.onSessionVerified?.(verifiedSession);

    if (options?.idempotency) {
      const idemSpec = options.idempotency;
      const beginRes = await client.query<{
        result: { ok: boolean; code?: string; replay?: boolean; response_body?: Record<string, unknown> };
      }>(
        `SELECT auth.rpc_internal_session_lifecycle('BEGIN_IDEMPOTENT_TX', $1::jsonb) AS result;`,
        [
          JSON.stringify({
            caller_user_id: verifiedSession.userId,
            caller_session_id: verifiedSession.sessionId,
            expected_auth_version: verifiedSession.authVersion,
            action_name: idemSpec.actionName,
            idempotency_key_hash: idemSpec.idempotencyKeyHash,
            request_fingerprint_hash: idemSpec.requestFingerprintHash,
            reauth_window_seconds: idemSpec.reauthWindowSeconds,
            reauth_verified_by_server: idemSpec.reauthVerifiedByServer,
          }),
        ]
      );
      const b = beginRes.rows[0]?.result;
      if (!b?.ok) {
        const bCode = String(b?.code ?? 'IDEMPOTENCY_REJECTED');
        const status =
          bCode === 'IDEMPOTENCY_KEY_REUSE_CONFLICT' || bCode === 'IDEMPOTENCY_RESERVATION_IN_PROGRESS'
            ? 409
            : bCode === 'REAUTH_REQUIRED'
              ? 428
              : bCode === 'SESSION_FENCED_OR_REVOKED' ||
                  bCode === 'STALE_CREDENTIAL_VERIFICATION' ||
                  bCode === 'ACCOUNT_DISABLED_OR_LOCKED'
                ? 401
                : 403;
        throw new AuthServiceError(bCode, status, 'Operasi idempoten ditolak di batas transaksi.');
      }
      if (b.replay) {
        await client.query('ROLLBACK').catch(() => {
          discard = true;
        });
        txStarted = false;
        if (!discard && !(await discardSessionHygiene(client))) {
          discard = true;
        }
        return { ...(b.response_body ?? {}), idempotentReplay: true } as T;
      }
    }

    const claimsJson = JSON.stringify({
      sub: verifiedSession.userId,
      role: 'authenticated',
      app_role: verifiedSession.role,
      sid: verifiedSession.sessionId,
      env: verifiedSession.accountEnv,
    });

    await client.query(
      `SELECT
        set_config('role', 'authenticated', true),
        set_config('request.jwt.claims', $1, true),
        set_config('request.jwt.claim.sub', $2, true),
        set_config('request.jwt.claim.role', 'authenticated', true);`,
      [claimsJson, verifiedSession.userId]
    );

    callbackActive = true;
    let out: T;
    try {
      out = await fn(scopedClient, verifiedSession);
    } finally {
      callbackActive = false;
    }

    if (inFlightQueries > 0) {
      discard = true;
      throw new DbContextValidationError('UNAWAITED_TRANSACTION_QUERIES', 'Terdapat query transaksi yang belum selesai.');
    }

    if (options?.idempotency) {
      const sanitizedMeta = options.idempotency.sanitizeResponse(out);
      await client.query('RESET ROLE');
      await client.query(
        `SELECT auth.rpc_internal_session_lifecycle('FINALIZE_IDEMPOTENCY', $1::jsonb) AS result;`,
        [
          JSON.stringify({
            caller_user_id: verifiedSession.userId,
            caller_session_id: verifiedSession.sessionId,
            action_name: options.idempotency.actionName,
            idempotency_key_hash: options.idempotency.idempotencyKeyHash,
            request_fingerprint_hash: options.idempotency.requestFingerprintHash,
            response_status: 200,
            response_body: sanitizedMeta,
          }),
        ]
      );
    }

    const commitRes = await client.query('COMMIT');
    txStarted = false;
    if (commitRes.command === 'ROLLBACK') {
      if (!discard && !(await discardSessionHygiene(client))) discard = true;
      throw new DbTransactionRolledBackError('ROLLBACK');
    }
    if (commitRes.command !== 'COMMIT') {
      discard = true;
      throw new DbCommitAmbiguousError(`Unexpected COMMIT tag: ${String(commitRes.command)}`);
    }

    if (!discard && !(await discardSessionHygiene(client))) {
      discard = true;
    }
    return out;
  } catch (err) {
    callbackActive = false;
    if (isConnectionCompromised(err) || err instanceof DbCommitAmbiguousError) {
      discard = true;
    }
    if (txStarted) {
      await client.query('ROLLBACK').catch(() => {
        discard = true;
      });
      if (!discard && !(await discardSessionHygiene(client))) {
        discard = true;
      }
    }
    throw err;
  } finally {
    client.off('error', errGuard);
    client.release(discard);
  }
}

/**
 * Single-TX verified internal `auth.*` RPC execution (`FD-PERF-01`):
 * Validates SAS (`VALIDATE_SESSION`) and executes a whitelisted `auth.rpc_internal_*` function inside
 * ONE atomic `BEGIN..COMMIT` transaction as `mas_app_runtime` (without switching to `authenticated`).
 */
export async function withVerifiedSessionInternalAuthRpc<T>(
  pool: AuthDbPool,
  claimContext: ValidateSessionPayload,
  rpcName: InternalAuthRpcName,
  sql: string,
  buildParams: (session: VerifiedAuthSession) => unknown[],
  options?: {
    requiredRoles?: readonly ApprovedAppRole[];
    allowMustChangePassword?: boolean;
    statementTimeoutMs?: number;
    onSessionVerified?: (session: VerifiedAuthSession) => void;
  }
): Promise<T> {
  if (!ALLOWED_INTERNAL_AUTH_RPCS.has(rpcName)) {
    throw new AuthServiceError('FORBIDDEN_INTERNAL_RPC', 500, 'RPC autentikasi internal tidak terdaftar.');
  }
  const normalizedSql = sql.trim();
  if (!normalizedSql.toUpperCase().startsWith('SELECT ') || !normalizedSql.includes(rpcName)) {
    throw new AuthServiceError('INVALID_INTERNAL_RPC_SQL', 500, 'Bentuk kueri RPC internal tidak sesuai kontrak.');
  }

  const timeoutMs = Math.max(500, Math.min(30_000, Math.trunc(options?.statementTimeoutMs ?? 10_000)));
  const client = await pool.connect();
  let discard = false;
  let txStarted = false;
  const errGuard = () => {
    discard = true;
  };
  client.on('error', errGuard);

  try {
    await client.query('BEGIN');
    txStarted = true;
    await client.query(`SET LOCAL statement_timeout = ${timeoutMs}; SET LOCAL jit = off;`);

    const valRes = await client.query<{ result: Record<string, unknown> }>(
      `SELECT auth.rpc_internal_verify_session_and_credentials('VALIDATE_SESSION', $1::jsonb) AS result;`,
      [
        JSON.stringify({
          user_id: claimContext.userId,
          session_id: claimContext.sessionId,
          auth_version: claimContext.authVersion,
          session_version: claimContext.sessionVersion,
          account_env: claimContext.accountEnv,
          lock_for_mutation: Boolean(claimContext.lockForMutation),
        }),
      ]
    );
    const valRow = valRes.rows[0]?.result;
    if (!valRow || valRow.valid !== true) {
      throw mapSessionInvalidError(String(valRow?.code ?? 'SESSION_FENCED_OR_REVOKED'));
    }

    const verifiedSession = mapSessionValidationRow(valRow);
    if (verifiedSession.accountEnv !== claimContext.accountEnv) {
      throw mapSessionInvalidError('ENV_SCOPE_MISMATCH');
    }
    if (options?.requiredRoles && !options.requiredRoles.includes(verifiedSession.role)) {
      throw new AuthServiceError(
        'FORBIDDEN',
        403,
        `Akses ditolak: peran ${verifiedSession.role} tidak berhak menjalankan operasi ini.`
      );
    }
    if (!options?.allowMustChangePassword && verifiedSession.mustChangePassword) {
      throw new AuthServiceError(
        'PASSWORD_CHANGE_REQUIRED',
        403,
        'Anda wajib mengganti kata sandi awal sebelum mengakses fitur lain.'
      );
    }

    options?.onSessionVerified?.(verifiedSession);

    const params = buildParams(verifiedSession);
    const res = await client.query<{ result: T }>(sql, params);
    const commitRes = await client.query('COMMIT');
    txStarted = false;

    if (commitRes.command === 'ROLLBACK') {
      if (!discard && !(await discardSessionHygiene(client))) discard = true;
      throw new DbTransactionRolledBackError('ROLLBACK');
    }
    if (commitRes.command !== 'COMMIT') {
      discard = true;
      throw new DbCommitAmbiguousError(`Unexpected COMMIT tag in ${rpcName}: ${String(commitRes.command)}`);
    }

    if (!discard && !(await discardSessionHygiene(client))) {
      discard = true;
    }

    const row = res.rows[0];
    if (!row) {
      throw new AuthServiceError('INTERNAL_RPC_EMPTY', 500, 'Respons RPC autentikasi internal kosong.');
    }
    return row.result;
  } catch (err) {
    if (isConnectionCompromised(err) || err instanceof DbCommitAmbiguousError) {
      discard = true;
    }
    if (txStarted) {
      await client.query('ROLLBACK').catch(() => {
        discard = true;
      });
      if (!discard && !(await discardSessionHygiene(client))) {
        discard = true;
      }
    }
    throw err;
  } finally {
    client.off('error', errGuard);
    client.release(discard);
  }
}
