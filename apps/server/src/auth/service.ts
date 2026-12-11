import crypto from 'node:crypto';
import type { ServerConfig } from '../config/env.js';
import { sharedEntryTokenRateLimiter } from '../security/entryTokenRateLimit.js';
import {
  assertAllowedWritePayload,
  projectRowByAllowlist,
  resolveAllowedSelectColumns,
} from './columnAllowlist.js';
import {
  withInternalAuthRpc,
  withVerifiedSessionDbContext,
  withVerifiedSessionInternalAuthRpc,
  type ValidateSessionPayload,
} from './internalAuthDb.js';
import { signAccessToken, verifyAccessToken } from './jwt.js';
import {
  createPasswordConcurrencyLimiter,
  generateOpaqueToken,
  hashPasswordArgon2id,
  sha256Hex,
  timingSafeEqualStrings,
  validatePasswordStrength,
  verifyDummyPasswordTiming,
  verifyPasswordHash,
  type PasswordConcurrencyLimiter,
} from './password.js';
import {
  buildLoginRateLimitKeys,
  createBoundedRateLimiter,
  type BoundedRateLimiter,
} from './rateLimiter.js';
import {
  ACCOUNT_ENVS,
  APPROVED_APP_ROLES,
  AuthServiceError,
  CLIENT_TYPES,
  type AccountEnv,
  type ApprovedAppRole,
  type AuthClientType,
  type AuthDbPool,
  type TransferAnswerContinuityContract,
  type VerifiedAuthSession,
} from './types.js';

export const UNIFORM_LOGIN_ERROR_MESSAGE =
  'Identitas atau kata sandi tidak sesuai. Silakan periksa kembali atau hubungi Pengawas Ruang.';

export const RATE_LIMIT_ERROR_MESSAGE =
  'Terlalu banyak percobaan masuk yang gagal. Silakan tunggu beberapa menit atau hubungi Pengawas Ruang.';

const SYNTHETIC_DOMAIN_SUFFIX = '.mas.sman1mlati.local';
const VALID_ROLE_HINTS = new Set(['', 'SISWA', 'STUDENT', 'GURU', 'TEACHER', 'PENGAWAS', 'PROCTOR', 'ADMIN', 'STAFF']);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AuthenticatedContext {
  session: VerifiedAuthSession;
  claimContext: ValidateSessionPayload;
}

export interface AuthServiceDeps {
  config: ServerConfig;
  pool: AuthDbPool;
  rateLimiter?: BoundedRateLimiter;
  passwordLimiter?: PasswordConcurrencyLimiter;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  onSessionRevoked?: (event: { sessionIds: string[]; userId?: string }) => void;
}

function normalizeClientType(raw: unknown): AuthClientType {
  if (typeof raw !== 'string' || !raw.trim()) return 'WEB_BROWSER';
  const upper = raw.trim().toUpperCase();
  if (upper === 'MOBILE') return 'ANDROID_APP';
  if ((CLIENT_TYPES as readonly string[]).includes(upper)) {
    return upper as AuthClientType;
  }
  throw new AuthServiceError('INVALID_CLIENT_TYPE', 400, `Kategori klien autentikasi tidak dikenal: ${raw}`);
}

function normalizeDeviceId(rawDeviceId: unknown, clientIp: string, userAgent?: string): string {
  if (typeof rawDeviceId === 'string' && rawDeviceId.trim().length > 0) {
    const clean = rawDeviceId.trim();
    if (clean.length > 128) {
      throw new AuthServiceError('INPUT_INVALID', 400, 'Identitas perangkat melebihi batas panjang.');
    }
    return clean;
  }
  const fp = sha256Hex(`fallback:${clientIp}:${userAgent ?? ''}`).slice(0, 24);
  return `web-${fp}`;
}

function buildSyntheticEmail(role: string, entityId: string, uniqueRotation = false): string {
  const slug = entityId.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '-') || 'akun';
  const suffix = uniqueRotation ? `.${sha256Hex(generateOpaqueToken(8)).slice(0, 8)}` : '';
  if (role === 'SISWA') return `${slug}${suffix}@siswa.mas.sman1mlati.local`;
  if (role === 'GURU') return `${slug}${suffix}@guru.mas.sman1mlati.local`;
  if (role === 'PENGAWAS') return `${slug}${suffix}@pengawas.mas.sman1mlati.local`;
  return `${slug}${suffix}@admin.mas.sman1mlati.local`;
}

function sanitizeLoginOrRefreshResponse(args: {
  accessToken: string;
  refreshToken: string;
  sessionId: string;
  expiresAt?: unknown;
  clientType?: AuthClientType;
  deviceId?: string;
  userId: string;
  authEmail?: string | null;
  role: ApprovedAppRole;
  linkedEntityId: string;
  displayName: string;
  kelas?: string | null;
  credentialState: string;
  mustChangePassword: boolean;
  isTeacher: boolean;
  isProctor: boolean;
  assignedMapel: string[];
  accountEnv: AccountEnv;
  recovered?: boolean;
}): Record<string, unknown> {
  const rawEmail = typeof args.authEmail === 'string' ? args.authEmail : '';
  const isSyntheticInternal = !rawEmail || rawEmail.toLowerCase().endsWith(SYNTHETIC_DOMAIN_SUFFIX);

  return {
    authenticated: true,
    accessToken: args.accessToken,
    refreshToken: args.refreshToken,
    ...(args.recovered !== undefined ? { recovered: args.recovered } : {}),
    session: {
      sessionId: args.sessionId,
      expiresAt: args.expiresAt ?? null,
      clientType: args.clientType ?? null,
      deviceId: args.deviceId ?? null,
    },
    user: {
      id: args.userId,
      email: isSyntheticInternal ? null : rawEmail,
      email_masked: isSyntheticInternal,
      profile: null,
    },
    masProfile: {
      role: args.role,
      linked_entity_id: args.linkedEntityId,
      display_name: args.displayName,
      kelas: args.kelas ?? null,
      credential_state: args.credentialState,
      must_change_password: args.mustChangePassword,
      is_teacher: args.isTeacher,
      is_proctor: args.isProctor,
      assigned_mapel: args.assignedMapel,
      account_env: args.accountEnv,
    },
  };
}

export function createAuthService(deps: AuthServiceDeps) {
  const { config, pool } = deps;
  const rateLimiter = deps.rateLimiter ?? createBoundedRateLimiter({ maxEntries: 5_000, ...(deps.nowFn ? { nowFn: deps.nowFn } : {}) });
  const passwordLimiter =
    deps.passwordLimiter ??
    createPasswordConcurrencyLimiter(config.auth.passwordMaxConcurrency, 64, 5_000);
  const nowFn = deps.nowFn ?? (() => Date.now());
  const sleepFn = deps.sleepFn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  async function waitConstantFloor(startMs: number): Promise<void> {
    const minMs = config.auth.minAuthResponseMs;
    if (minMs <= 0) return;
    const remaining = minMs - (nowFn() - startMs);
    if (remaining > 0) {
      await sleepFn(remaining);
    }
  }

  function buildValidateClaimContext(claims: {
    sub: string;
    sid: string;
    av: number;
    sv: number;
    env: AccountEnv;
  }, lockForMutation = false): ValidateSessionPayload {
    return {
      userId: claims.sub,
      sessionId: claims.sid,
      authVersion: claims.av,
      sessionVersion: claims.sv,
      accountEnv: claims.env,
      lockForMutation,
    };
  }

  async function validateSessionInDb(
    claimContext: ValidateSessionPayload
  ): Promise<VerifiedAuthSession> {
    const res = await withInternalAuthRpc<Record<string, unknown>>(
      pool,
      'auth.rpc_internal_verify_session_and_credentials',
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

    if (!res || res.valid !== true) {
      const code = String(res?.code ?? 'SESSION_FENCED_OR_REVOKED');
      if (code === 'SESSION_EXPIRED') {
        throw new AuthServiceError('SESSION_EXPIRED', 401, 'Sesi masuk Anda telah kedaluwarsa. Silakan masuk kembali.');
      }
      if (code === 'ACCOUNT_DISABLED_OR_LOCKED') {
        throw new AuthServiceError(
          'ACCOUNT_DISABLED_OR_LOCKED',
          401,
          'Akun Anda telah dinonaktifkan atau dikunci.'
        );
      }
      if (code === 'ENV_SCOPE_MISMATCH') {
        throw new AuthServiceError('ENV_SCOPE_MISMATCH', 403, 'Sesi simulasi ditolak pada lingkungan resmi.');
      }
      throw new AuthServiceError(
        code,
        401,
        'Sesi masuk Anda telah dicabut atau dialihkan ke perangkat lain. Silakan masuk kembali.'
      );
    }

    const roleStr = String(res.role ?? '').toUpperCase();
    const appRole: ApprovedAppRole = (APPROVED_APP_ROLES as readonly string[]).includes(roleStr)
      ? (roleStr as ApprovedAppRole)
      : 'SISWA';
    const envStr = String(res.account_env ?? 'OFFICIAL').toUpperCase();
    const accountEnv: AccountEnv = (ACCOUNT_ENVS as readonly string[]).includes(envStr)
      ? (envStr as AccountEnv)
      : 'OFFICIAL';

    return {
      userId: String(res.user_id ?? claimContext.userId),
      sessionId: String(res.session_id ?? claimContext.sessionId),
      role: appRole,
      linkedEntityId: String(res.linked_entity_id ?? ''),
      displayName: String(res.display_name ?? ''),
      mustChangePassword: Boolean(res.must_change_password),
      credentialState: String(res.credential_state ?? 'ACTIVE'),
      isTeacher: Boolean(res.is_teacher),
      isProctor: Boolean(res.is_proctor),
      assignedMapel: Array.isArray(res.assigned_mapel) ? res.assigned_mapel.map((x) => String(x ?? '')) : [],
      accountEnv,
      authVersion: Number(res.auth_version ?? claimContext.authVersion),
      sessionVersion: Number(res.session_version ?? claimContext.sessionVersion),
      lastReauthAt: typeof res.last_reauth_at === 'string' ? res.last_reauth_at : null,
      deviceId: String(res.device_id ?? ''),
      clientType: normalizeClientType(res.client_type),
    };
  }

  function verifyBearerClaimsOnly(
    bearerToken: string,
    options?: {
      requiredEnv?: AccountEnv;
      lockForMutation?: boolean;
    }
  ): {
    claims: ReturnType<typeof verifyAccessToken>;
    claimContext: ValidateSessionPayload;
  } {
    const claims = verifyAccessToken(bearerToken, config.auth.jwtSecret, Math.floor(nowFn() / 1000));
    const expectedEnv = options?.requiredEnv ?? 'OFFICIAL';
    if (claims.env !== expectedEnv) {
      throw new AuthServiceError(
        'ENV_SCOPE_MISMATCH',
        403,
        'Kredensial simulasi dilarang mengakses lingkungan resmi.'
      );
    }
    const claimContext = buildValidateClaimContext(claims, Boolean(options?.lockForMutation));
    return { claims, claimContext };
  }

  async function authenticateBearer(
    bearerToken: string,
    options?: {
      allowMustChangePassword?: boolean;
      requiredEnv?: AccountEnv;
      requiredRoles?: readonly ApprovedAppRole[];
      lockForMutation?: boolean;
    }
  ): Promise<AuthenticatedContext> {
    const claims = verifyAccessToken(bearerToken, config.auth.jwtSecret, Math.floor(nowFn() / 1000));
    const expectedEnv = options?.requiredEnv ?? 'OFFICIAL';
    if (claims.env !== expectedEnv) {
      throw new AuthServiceError(
        'ENV_SCOPE_MISMATCH',
        403,
        'Kredensial simulasi dilarang mengakses lingkungan resmi.'
      );
    }

    const claimContext = buildValidateClaimContext(claims, Boolean(options?.lockForMutation));
    const session = await validateSessionInDb(claimContext);

    if (session.accountEnv !== expectedEnv) {
      throw new AuthServiceError(
        'ENV_SCOPE_MISMATCH',
        403,
        'Akun simulasi dilarang mengakses lingkungan resmi.'
      );
    }

    if (options?.requiredRoles && !options.requiredRoles.includes(session.role)) {
      throw new AuthServiceError(
        'FORBIDDEN',
        403,
        `Akses ditolak: peran ${session.role} tidak berhak menjalankan operasi ini.`
      );
    }

    if (!options?.allowMustChangePassword && session.mustChangePassword) {
      throw new AuthServiceError(
        'PASSWORD_CHANGE_REQUIRED',
        403,
        'Anda wajib mengganti kata sandi awal sebelum melanjutkan.'
      );
    }

    return { session, claimContext };
  }

  async function verifyReauthOrFreshWindow(
    authCtx: AuthenticatedContext,
    reauthPassword?: string
  ): Promise<boolean> {
    if (typeof reauthPassword === 'string' && reauthPassword.length > 0) {
      await reauthenticate(authCtx, reauthPassword);
      return true;
    }

    const lastReauthMs = authCtx.session.lastReauthAt ? Date.parse(authCtx.session.lastReauthAt) : Number.NaN;
    const maxAgeMs = config.auth.reauthWindowSeconds * 1000;
    if (!Number.isFinite(lastReauthMs) || nowFn() - lastReauthMs > maxAgeMs) {
      throw new AuthServiceError(
        'REAUTH_REQUIRED',
        428,
        'Tindakan sensitif memerlukan verifikasi ulang kata sandi (reautentikasi) terlebih dahulu.'
      );
    }
    return false;
  }

  async function reauthenticate(authCtx: AuthenticatedContext, currentPassword: string): Promise<{ lastReauthAt: string }> {
    if (!currentPassword || currentPassword.length > 128) {
      throw new AuthServiceError('INPUT_INVALID', 400, 'Kata sandi saat ini wajib diisi.');
    }
    const rlKey = `reauth:${authCtx.session.userId}`;
    const check = rateLimiter.check([{ key: rlKey }]);
    if (!check.allowed) {
      throw new AuthServiceError('RATE_LIMITED', 429, RATE_LIMIT_ERROR_MESSAGE, {
        extraHeaders: { 'Retry-After': String(check.retryAfterSeconds) },
      });
    }

    const hashInfo = await withInternalAuthRpc<{
      found: boolean;
      password_hash?: string | null;
      auth_version?: number;
    }>(
      pool,
      'auth.rpc_internal_login_prepare',
      `SELECT auth.rpc_internal_login_prepare('GET_PASSWORD_HASH', $1) AS result;`,
      [authCtx.session.userId]
    );

    if (!hashInfo?.found || !hashInfo.password_hash) {
      throw new AuthServiceError('ACCOUNT_DISABLED_OR_LOCKED', 401, 'Akun tidak ditemukan atau tidak aktif.');
    }
    if (typeof hashInfo.auth_version !== 'number' || hashInfo.auth_version !== authCtx.session.authVersion) {
      throw new AuthServiceError(
        'STALE_CREDENTIAL_VERIFICATION',
        401,
        'Status kredensial akun berubah sebelum verifikasi selesai; silakan masuk ulang.'
      );
    }

    const ok = await verifyPasswordHash(currentPassword, hashInfo.password_hash, passwordLimiter);
    if (!ok) {
      rateLimiter.recordFailure([{ key: rlKey, maxFailures: 5, windowMs: 60_000, cooldownMs: 300_000 }]);
      throw new AuthServiceError('INVALID_CURRENT_PASSWORD', 401, 'Kata sandi saat ini tidak sesuai.');
    }

    rateLimiter.clear(rlKey);

    const recRes = await withInternalAuthRpc<{ ok: boolean; code?: string; last_reauth_at?: string }>(
      pool,
      'auth.rpc_internal_session_lifecycle',
      `SELECT auth.rpc_internal_session_lifecycle('RECORD_REAUTH', $1::jsonb) AS result;`,
      [
        JSON.stringify({
          user_id: authCtx.session.userId,
          session_id: authCtx.session.sessionId,
          expected_auth_version: hashInfo.auth_version,
        }),
      ]
    );

    if (!recRes?.ok) {
      const code = recRes?.code ?? 'SESSION_FENCED_OR_REVOKED';
      throw new AuthServiceError(
        code,
        401,
        code === 'STALE_CREDENTIAL_VERIFICATION'
          ? 'Status kredensial berubah sebelum reautentikasi tercatat; silakan masuk ulang.'
          : 'Sesi atau akun sudah tidak aktif.'
      );
    }

    const lastReauthAt = String(recRes.last_reauth_at ?? new Date(nowFn()).toISOString());
    authCtx.session.lastReauthAt = lastReauthAt;
    return { lastReauthAt };
  }

  const FORBIDDEN_IDEMPOTENCY_SECRET_KEYS = new Set([
    'transferticket',
    'transfer_ticket',
    'transfer_ticket_hash',
    'password',
    'password_hash',
    'initial_password',
    'current_password',
    'new_password',
    'reauth_password',
    'accesstoken',
    'access_token',
    'refreshtoken',
    'refresh_token',
    'secret',
  ]);

  const IDEMPOTENCY_RESPONSE_ALLOWLISTS = {
    AUTHORIZE_TRANSFER: [
      'transferred',
      'transferId',
      'fencedSessionId',
      'targetUserId',
      'transferTicketExpiresAt',
      'answerContinuityContract',
    ],
    CANCEL_TRANSFER: ['cancelled', 'transferId', 'targetUserId', 'status'],
    TRANSFER_EXAM_EXECUTION: ['attempt_id', 'owner_session_id', 'generation'],
    REVOKE_SESSION: ['revoked', 'revokedSessionId', 'revokedCount', 'authVersion'],
    ADMIN_PROVISION: [
      'provisioned',
      'user_id',
      'role',
      'linked_entity_id',
      'username',
      'credential_state',
      'must_change_password',
      'is_teacher',
      'is_proctor',
      'assigned_mapel',
    ],
    ADMIN_RESET_CREDENTIAL: [
      'reset',
      'user_id',
      'role',
      'linked_entity_id',
      'credential_state',
      'must_change_password',
      'auth_version',
    ],
    SET_ACCOUNT_STATUS: ['updated', 'user_id', 'role', 'linked_entity_id', 'active', 'auth_version'],
    SET_STAFF_CAPABILITIES: [
      'updated',
      'id_pengawas',
      'auth_user_id',
      'is_teacher',
      'is_proctor',
      'assigned_mapel',
      'active_role',
    ],
  } as const;

  type IdempotentActionName = keyof typeof IDEMPOTENCY_RESPONSE_ALLOWLISTS;

  function stableCanonicalJson(value: unknown): string {
    if (value === null || typeof value !== 'object') {
      return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
      return `[${value.map((item) => stableCanonicalJson(item)).join(',')}]`;
    }
    const obj = value as Record<string, unknown>;
    const sortedKeys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (const k of sortedKeys) {
      if (obj[k] !== undefined) {
        parts.push(`${JSON.stringify(k)}:${stableCanonicalJson(obj[k])}`);
      }
    }
    return `{${parts.join(',')}}`;
  }

  function assertNoNestedSecretKeys(value: unknown, depth = 0): void {
    if (depth > 8 || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) assertNoNestedSecretKeys(item, depth + 1);
      return;
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_IDEMPOTENCY_SECRET_KEYS.has(k.toLowerCase())) {
        throw new AuthServiceError(
          'INTERNAL_SECRET_PERSISTENCE_BLOCKED',
          500,
          'Upaya penyimpanan rahasia polos pada ledger idempoten diblokir.'
        );
      }
      assertNoNestedSecretKeys(v, depth + 1);
    }
  }

  function sanitizeIdempotencyMetadata(
    actionName: IdempotentActionName,
    raw: Record<string, unknown> | undefined
  ): Record<string, unknown> {
    const allowedKeys = IDEMPOTENCY_RESPONSE_ALLOWLISTS[actionName];
    const clean: Record<string, unknown> = {};
    if (!raw) return clean;
    for (const key of allowedKeys) {
      if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined) {
        assertNoNestedSecretKeys(raw[key]);
        clean[key] = raw[key];
      }
    }
    return clean;
  }

  function prepareIdempotencyParams(
    actorUserId: string,
    actionName: IdempotentActionName,
    canonicalPayload: Record<string, unknown>,
    idempotencyKey?: string,
    _sessionId?: string
  ): { idempotencyKeyHash?: string; requestFingerprintHash?: string } {
    if (!idempotencyKey || !idempotencyKey.trim()) {
      return {};
    }
    const cleanKey = idempotencyKey.trim();
    if (cleanKey.length > 128) {
      throw new AuthServiceError('INPUT_INVALID', 400, 'Kunci idempotency terlalu panjang.');
    }
    return {
      idempotencyKeyHash: sha256Hex(`${actorUserId}:${cleanKey}`),
      requestFingerprintHash: sha256Hex(`${actionName}:${stableCanonicalJson(canonicalPayload)}`),
    };
  }

  return {
    getPublicConfig() {
      return {
        disableSignup: true,
        passwordMinLength: 8,
        requireNumber: true,
        singleActiveSession: false,
        singleActiveSessionRoles: [],
        multiSessionRoles: ['ADMIN', 'GURU', 'PENGAWAS', 'SISWA'],
        authMode: 'STANDALONE_SL3',
        clientCategories: [...CLIENT_TYPES],
        minClientBuild: config.server.minClientBuild ?? null,
        serverBuildVersion: config.server.clientBuildVersion ?? null,
        capabilities: {
          deviceKeyBinding: true,
          authoritativeResetEpoch: true,
          itemLevelAnswerAck: true,
          singleWriterLease: true,
          examExecutionOwnership: true,
        },
      };
    },

    async login(input: {
      identifier: string;
      password: string;
      roleHint?: string;
      clientType?: string;
      deviceId?: string;
      deviceLabel?: string;
      transferTicket?: string;
      clientIp: string;
      userAgent?: string;
    }): Promise<Record<string, unknown>> {
      const startMs = nowFn();
      const cleanIdent = typeof input.identifier === 'string' ? input.identifier.trim() : '';
      const password = typeof input.password === 'string' ? input.password : '';
      const roleHint = typeof input.roleHint === 'string' ? input.roleHint.trim().toUpperCase() : '';

      if (
        cleanIdent.length === 0 ||
        cleanIdent.length > 120 ||
        password.length === 0 ||
        password.length > 128 ||
        !VALID_ROLE_HINTS.has(roleHint)
      ) {
        throw new AuthServiceError('INPUT_INVALID', 400, 'Identitas dan kata sandi wajib diisi dengan format yang valid.');
      }

      const clientType = normalizeClientType(input.clientType);
      const deviceId = normalizeDeviceId(input.deviceId, input.clientIp, input.userAgent);
      const deviceLabel =
        typeof input.deviceLabel === 'string' && input.deviceLabel.trim()
          ? input.deviceLabel.trim().slice(0, 100)
          : null;
      const transferTicket =
        typeof input.transferTicket === 'string' && input.transferTicket.trim()
          ? input.transferTicket.trim()
          : null;

      const { identKey, deviceKey, ipKey } = buildLoginRateLimitKeys({
        roleHint,
        normalizedIdentifier: cleanIdent.toLowerCase(),
        deviceId,
        clientIp: input.clientIp,
      });

      const l1Check = rateLimiter.check([{ key: identKey }, { key: deviceKey }, { key: ipKey }]);
      if (!l1Check.allowed) {
        throw new AuthServiceError('RATE_LIMITED', 429, RATE_LIMIT_ERROR_MESSAGE, {
          extraHeaders: { 'Retry-After': String(l1Check.retryAfterSeconds) },
          details: { retry_after_seconds: l1Check.retryAfterSeconds },
        });
      }

      const prep = await withInternalAuthRpc<{
        allowed: boolean;
        retry_after_seconds?: number;
        resolved?: {
          found: boolean;
          user_id?: string;
          auth_email?: string;
          password_hash?: string | null;
          password_algo?: string;
          auth_version?: number;
          account_env?: AccountEnv;
          role?: ApprovedAppRole;
          linked_entity_id?: string;
          display_name?: string;
          kelas?: string | null;
          credential_state?: string;
          must_change_password?: boolean;
          is_teacher?: boolean;
          is_proctor?: boolean;
          assigned_mapel?: string[];
        };
      }>(
        pool,
        'auth.rpc_internal_login_prepare',
        `SELECT auth.rpc_internal_login_prepare('PREPARE', $1, $2, $3, $4, $5, $6, $7, $8) AS result;`,
        [cleanIdent, roleHint || null, identKey, ipKey, 5, 200, 60, 300]
      );

      if (!prep.allowed) {
        const retrySec = Math.max(1, Number(prep.retry_after_seconds ?? 60));
        throw new AuthServiceError('RATE_LIMITED', 429, RATE_LIMIT_ERROR_MESSAGE, {
          extraHeaders: { 'Retry-After': String(retrySec) },
          details: { retry_after_seconds: retrySec },
        });
      }

      const resolved = prep.resolved;
      const recordLoginFailure = async () => {
        rateLimiter.recordFailure([
          { key: identKey, maxFailures: 5, windowMs: 60_000, cooldownMs: 300_000 },
          { key: deviceKey, maxFailures: 25, windowMs: 60_000, cooldownMs: 180_000 },
          { key: ipKey, maxFailures: 200, windowMs: 60_000, cooldownMs: 120_000 },
        ]);
        await withInternalAuthRpc(
          pool,
          'auth.rpc_internal_login_prepare',
          `SELECT auth.rpc_internal_login_prepare('FAIL', NULL, NULL, $1, $2, $3, $4, $5, $6) AS result;`,
          [identKey, ipKey, 5, 200, 60, 300]
        ).catch(() => undefined);
      };

      if (!resolved?.found || !resolved.user_id || !resolved.role || !resolved.password_hash) {
        await verifyDummyPasswordTiming(password, passwordLimiter);
        await recordLoginFailure();
        await waitConstantFloor(startMs);
        throw new AuthServiceError('INVALID_CREDENTIALS', 401, UNIFORM_LOGIN_ERROR_MESSAGE);
      }

      const pwOk = await verifyPasswordHash(password, resolved.password_hash, passwordLimiter);
      if (!pwOk) {
        await recordLoginFailure();
        await waitConstantFloor(startMs);
        throw new AuthServiceError('INVALID_CREDENTIALS', 401, UNIFORM_LOGIN_ERROR_MESSAGE);
      }

      // Clear ONLY per-account and device buckets on success so shared CGNAT peers stay unaffected
      rateLimiter.clear(identKey);
      rateLimiter.clear(deviceKey);
      await withInternalAuthRpc(
        pool,
        'auth.rpc_internal_login_prepare',
        `SELECT auth.rpc_internal_login_prepare('RESET', NULL, NULL, $1, NULL) AS result;`,
        [identKey]
      ).catch(() => undefined);

      const rawRefreshToken = generateOpaqueToken(32);
      const refreshTokenHash = sha256Hex(rawRefreshToken);

      const acq = await withInternalAuthRpc<{
        acquired: boolean;
        code?: string;
        session_id?: string;
        session_version?: number;
        auth_version?: number;
        account_env?: AccountEnv;
        expires_at?: string;
        active_session_summary?: { client_type?: string; started_at?: string; expires_at?: string };
      }>(
        pool,
        'auth.rpc_internal_session_lifecycle',
        `SELECT auth.rpc_internal_session_lifecycle('ACQUIRE', $1::jsonb) AS result;`,
        [
          JSON.stringify({
            user_id: resolved.user_id,
            app_role: resolved.role,
            expected_auth_version: resolved.auth_version ?? null,
            client_type: clientType,
            device_id: deviceId,
            device_label: deviceLabel,
            ip_address: input.clientIp,
            refresh_token_hash: refreshTokenHash,
            transfer_ticket_hash: transferTicket ? sha256Hex(transferTicket) : null,
            session_ttl_seconds: config.auth.refreshTokenTtlSeconds,
          }),
        ]
      );

      if (!acq?.acquired || !acq.session_id) {
        if (acq?.code === 'LEGACY_TRANSFER_DISABLED') {
          throw new AuthServiceError('LEGACY_TRANSFER_DISABLED', 409, 'Masuk kembali tanpa tiket. Jika ujian masih aktif di perangkat lama, minta Admin memindahkan hak pelaksanaan ke sesi baru.');
        }
        if (acq?.code === 'ACTIVE_SESSION_EXISTS') {
          throw new AuthServiceError(
            'ACTIVE_SESSION_EXISTS',
            409,
            'Sesi Anda masih aktif di perangkat lain. Hubungi Admin Sekolah untuk memeriksa sesi sebelum mencoba lagi.',
            {
              details: {
                activeSessionSummary: {
                  clientType: acq.active_session_summary?.client_type ?? null,
                  startedAt: acq.active_session_summary?.started_at ?? null,
                },
                requiresSupervisedTransfer: true,
              },
            }
          );
        }
        if (acq?.code === 'SUPERVISED_TRANSFER_REQUIRED') {
          throw new AuthServiceError(
            'SUPERVISED_TRANSFER_REQUIRED',
            409,
            'Akun sedang berada dalam pemindahan perangkat terkontrol. Hubungi Admin Sekolah untuk memeriksa pemindahan.',
            { details: { requiresSupervisedTransfer: true } }
          );
        }
        if (acq?.code === 'SUPERVISED_TRANSFER_TICKET_EXPIRED') {
          throw new AuthServiceError(
            'SUPERVISED_TRANSFER_TICKET_EXPIRED',
            409,
            'Tiket pemindahan perangkat telah kedaluwarsa. Hubungi Admin Sekolah untuk memeriksa sesi.',
            { details: { requiresSupervisedTransfer: true } }
          );
        }
        if (acq?.code === 'INVALID_OR_EXPIRED_TRANSFER_TICKET') {
          rateLimiter.recordFailure([
            { key: `xfer-tkt:${resolved.user_id}`, maxFailures: 5, windowMs: 300_000, cooldownMs: 300_000 },
          ]);
          throw new AuthServiceError(
            'INVALID_OR_EXPIRED_TRANSFER_TICKET',
            409,
            'Tiket pemindahan perangkat tidak valid, sudah digunakan, atau kedaluwarsa. Minta Pengawas Ruang atau Administrator mengotorisasi ulang pemindahan.',
            { details: { requiresSupervisedTransfer: true } }
          );
        }
        if (acq?.code === 'STALE_CREDENTIAL_VERIFICATION') {
          throw new AuthServiceError('STALE_CREDENTIAL_VERIFICATION', 401, UNIFORM_LOGIN_ERROR_MESSAGE);
        }
        throw new AuthServiceError('ACCOUNT_DISABLED_OR_LOCKED', 401, UNIFORM_LOGIN_ERROR_MESSAGE);
      }

      const accountEnv: AccountEnv = acq.account_env ?? resolved.account_env ?? 'OFFICIAL';
      const accessToken = signAccessToken(
        {
          userId: resolved.user_id,
          sessionId: acq.session_id,
          sessionVersion: Number(acq.session_version ?? 1),
          authVersion: Number(acq.auth_version ?? resolved.auth_version ?? 1),
          appRole: resolved.role,
          accountEnv,
        },
        config.auth.jwtSecret,
        config.auth.accessTokenTtlSeconds,
        Math.floor(nowFn() / 1000)
      );

      await waitConstantFloor(startMs);
      return sanitizeLoginOrRefreshResponse({
        accessToken,
        refreshToken: rawRefreshToken,
        sessionId: acq.session_id,
        expiresAt: acq.expires_at,
        clientType,
        deviceId,
        userId: resolved.user_id,
        authEmail: resolved.auth_email ?? null,
        role: resolved.role,
        linkedEntityId: resolved.linked_entity_id ?? resolved.user_id,
        displayName: resolved.display_name ?? resolved.linked_entity_id ?? 'Pengguna',
        kelas: resolved.kelas ?? null,
        credentialState: resolved.credential_state ?? 'ACTIVE',
        mustChangePassword: Boolean(resolved.must_change_password),
        isTeacher: Boolean(resolved.is_teacher),
        isProctor: Boolean(resolved.is_proctor),
        assignedMapel: Array.isArray(resolved.assigned_mapel) ? resolved.assigned_mapel : [],
        accountEnv,
      });
    },

    async refreshSession(input: {
      refreshToken: string;
      deviceId?: string;
      refreshRequestId?: string;
      clientIp: string;
    }): Promise<Record<string, unknown>> {
      const refreshToken = typeof input.refreshToken === 'string' ? input.refreshToken.trim() : '';
      if (!refreshToken) {
        throw new AuthServiceError('MISSING_REFRESH_TOKEN', 400, 'Token pembaruan sesi tidak tersedia.');
      }

      const cleanDeviceId = typeof input.deviceId === 'string' && input.deviceId.trim() ? input.deviceId.trim() : null;
      const cleanReqId =
        typeof input.refreshRequestId === 'string' && input.refreshRequestId.trim()
          ? input.refreshRequestId.trim()
          : null;

      // Bounded lost-response recovery strictly requires BOTH matching deviceId and matching per-attempt refreshRequestId
      const requestIdHash =
        cleanDeviceId && cleanReqId ? sha256Hex(`${cleanDeviceId}:${cleanReqId}`) : null;

      const tokenHash = sha256Hex(refreshToken);
      const nextRefreshToken = generateOpaqueToken(32);
      const nextTokenHash = sha256Hex(nextRefreshToken);

      const res = await withInternalAuthRpc<{
        ok: boolean;
        code?: string;
        recovered?: boolean;
        user_id?: string;
        session_id?: string;
        session_version?: number;
        auth_version?: number;
        account_env?: AccountEnv;
        role?: ApprovedAppRole;
        linked_entity_id?: string;
        display_name?: string;
        credential_state?: string;
        must_change_password?: boolean;
        is_teacher?: boolean;
        is_proctor?: boolean;
        assigned_mapel?: string[];
      }>(
        pool,
        'auth.rpc_internal_refresh_rotate',
        `SELECT auth.rpc_internal_refresh_rotate($1, $2, $3, $4, $5, $6, $7) AS result;`,
        [
          tokenHash,
          nextTokenHash,
          cleanDeviceId,
          requestIdHash,
          input.clientIp,
          config.auth.refreshTokenTtlSeconds,
          15,
        ]
      );

      if (!res?.ok || !res.user_id || !res.session_id || !res.role) {
        const code = res?.code ?? 'INVALID_REFRESH_TOKEN';
        if (code === 'REFRESH_TOKEN_REPLAY_DETECTED') {
          throw new AuthServiceError(
            'REFRESH_TOKEN_REPLAY_DETECTED',
            401,
            'Sesi dan keluarga token Anda telah dicabut karena terdeteksi penggunaan ulang token yang sudah kedaluwarsa/diputar. Silakan masuk kembali.'
          );
        }
        throw new AuthServiceError(
          code,
          401,
          'Sesi masuk Anda telah kedaluwarsa, dicabut, atau dipindahkan ke perangkat lain. Silakan masuk kembali.'
        );
      }

      const accountEnv: AccountEnv = res.account_env ?? 'OFFICIAL';
      const accessToken = signAccessToken(
        {
          userId: res.user_id,
          sessionId: res.session_id,
          sessionVersion: Number(res.session_version ?? 1),
          authVersion: Number(res.auth_version ?? 1),
          appRole: res.role,
          accountEnv,
        },
        config.auth.jwtSecret,
        config.auth.accessTokenTtlSeconds,
        Math.floor(nowFn() / 1000)
      );

      return sanitizeLoginOrRefreshResponse({
        accessToken,
        refreshToken: nextRefreshToken,
        sessionId: res.session_id,
        userId: res.user_id,
        authEmail: null,
        role: res.role,
        linkedEntityId: res.linked_entity_id ?? res.user_id,
        displayName: res.display_name ?? 'Pengguna',
        credentialState: res.credential_state ?? 'ACTIVE',
        mustChangePassword: Boolean(res.must_change_password),
        isTeacher: Boolean(res.is_teacher),
        isProctor: Boolean(res.is_proctor),
        assignedMapel: Array.isArray(res.assigned_mapel) ? res.assigned_mapel : [],
        accountEnv,
        recovered: Boolean(res.recovered),
      });
    },

    async logout(input: { bearerToken?: string | null; refreshToken?: string | null }): Promise<{ loggedOut: boolean }> {
      let userId: string | null = null;
      let sessionId: string | null = null;

      if (input.bearerToken) {
        try {
          const claims = verifyAccessToken(input.bearerToken, config.auth.jwtSecret, Math.floor(nowFn() / 1000));
          userId = claims.sub;
          sessionId = claims.sid;
        } catch {
          // Allow refresh-token fallback even if access token is already expired
        }
      }

      const refreshHash =
        typeof input.refreshToken === 'string' && input.refreshToken.trim()
          ? sha256Hex(input.refreshToken.trim())
          : null;

      if (!sessionId && !refreshHash) {
        return { loggedOut: true };
      }

      await withInternalAuthRpc(
        pool,
        'auth.rpc_internal_session_lifecycle',
        `SELECT auth.rpc_internal_session_lifecycle('LOGOUT', $1::jsonb) AS result;`,
        [JSON.stringify({ user_id: userId, session_id: sessionId, refresh_token_hash: refreshHash })]
      );
      if (sessionId) {
        deps.onSessionRevoked?.({ sessionIds: [sessionId], ...(userId ? { userId } : {}) });
      }
      return { loggedOut: true };
    },

    authenticateBearer,
    verifyBearerClaimsOnly,
    reauthenticate,
    verifyReauthOrFreshWindow,

    async getMyProfile(authCtx: AuthenticatedContext, requestedSelect?: string): Promise<Record<string, unknown>> {
      const cols = resolveAllowedSelectColumns('auth_profile', authCtx.session.role, requestedSelect);
      const rawCtx = await withVerifiedSessionDbContext(
        pool,
        authCtx.claimContext,
        async (tx) => {
          const res = await tx.query<{ ctx: Record<string, unknown> }>(`SELECT public.rpc_get_my_auth_context() AS ctx;`);
          return res.rows[0]?.ctx ?? {};
        },
        { allowMustChangePassword: true }
      );
      return projectRowByAllowlist(
        {
          ...rawCtx,
          account_env: authCtx.session.accountEnv,
        },
        cols
      );
    },

    /** FD-PERF-01: Single-transaction profile lookup from verified JWT claims (SAS re-validated inside TX). */
    async getMyProfileByClaims(
      claimContext: ValidateSessionPayload,
      requestedSelect?: string
    ): Promise<{ session: VerifiedAuthSession; profile: Record<string, unknown> }> {
      let verifiedSession: VerifiedAuthSession | null = null;
      const rawCtx = await withVerifiedSessionDbContext(
        pool,
        claimContext,
        async (tx, session) => {
          verifiedSession = session;
          const res = await tx.query<{ ctx: Record<string, unknown> }>(`SELECT public.rpc_get_my_auth_context() AS ctx;`);
          return res.rows[0]?.ctx ?? {};
        },
        {
          allowMustChangePassword: true,
          onSessionVerified: (s) => {
            verifiedSession = s;
          },
        }
      );
      if (!verifiedSession) {
        throw new AuthServiceError('SESSION_FENCED_OR_REVOKED', 401, 'Sesi tidak valid.');
      }
      const session: VerifiedAuthSession = verifiedSession;
      const cols = resolveAllowedSelectColumns('auth_profile', session.role, requestedSelect);
      return {
        session,
        profile: projectRowByAllowlist(
          {
            ...rawCtx,
            account_env: session.accountEnv,
          },
          cols
        ),
      };
    },

    async listActiveSessions(
      authCtx: AuthenticatedContext,
      requestedSelect?: string
    ): Promise<Array<Record<string, unknown>>> {
      const cols = resolveAllowedSelectColumns('active_sessions', authCtx.session.role, requestedSelect);
      const res = await withInternalAuthRpc<{ ok: boolean; code?: string; sessions?: Array<Record<string, unknown>> }>(
        pool,
        'auth.rpc_internal_session_lifecycle',
        `SELECT auth.rpc_internal_session_lifecycle('LIST_ACTIVE_SESSIONS', $1::jsonb) AS result;`,
        [
          JSON.stringify({
            caller_user_id: authCtx.session.userId,
            caller_session_id: authCtx.session.sessionId,
          }),
        ]
      );
      if (!res?.ok) {
        throw new AuthServiceError(res?.code ?? 'SESSION_FENCED_OR_REVOKED', 401, 'Sesi tidak aktif.');
      }
      return (res.sessions ?? []).map((row) => projectRowByAllowlist(row, cols));
    },

    /** FD-PERF-01 + FD-ADM-05: Single-transaction filtered & keyset-paginated active sessions across all 4 roles. */
    async listActiveSessionsFiltered(
      claimContext: ValidateSessionPayload,
      options?: {
        role?: string;
        search?: string;
        limit?: number;
        cursorAt?: string;
        cursorId?: string;
        requestedSelect?: string;
      }
    ): Promise<{
      sessions: Array<Record<string, unknown>>;
      total_matching: number;
      has_more: boolean;
      next_cursor_at: string | null;
      next_cursor_id: string | null;
      server_now: string | null;
    }> {
      let verifiedSession: VerifiedAuthSession | null = null;
      const res = await withVerifiedSessionInternalAuthRpc<{
        ok: boolean;
        code?: string;
        sessions?: Array<Record<string, unknown>>;
        total_matching?: number;
        has_more?: boolean;
        next_cursor_at?: string | null;
        next_cursor_id?: string | null;
        server_now?: string | null;
      }>(
        pool,
        claimContext,
        'auth.rpc_internal_list_active_sessions_filtered',
        `SELECT auth.rpc_internal_list_active_sessions_filtered($1::jsonb) AS result;`,
        (session) => [
          JSON.stringify({
            caller_user_id: session.userId,
            caller_session_id: session.sessionId,
            ...(options?.role ? { role: options.role } : {}),
            ...(options?.search ? { search: options.search } : {}),
            ...(options?.limit !== undefined ? { limit: options.limit } : {}),
            ...(options?.cursorAt ? { cursor_at: options.cursorAt } : {}),
            ...(options?.cursorId ? { cursor_id: options.cursorId } : {}),
          }),
        ],
        {
          allowMustChangePassword: false,
          onSessionVerified: (s) => {
            verifiedSession = s;
          },
        }
      );
      if (!res?.ok || !verifiedSession) {
        throw new AuthServiceError(res?.code ?? 'SESSION_FENCED_OR_REVOKED', 401, 'Sesi tidak aktif.');
      }
      const session: VerifiedAuthSession = verifiedSession;
      const cols = resolveAllowedSelectColumns('active_sessions', session.role, options?.requestedSelect);
      return {
        sessions: (res.sessions ?? []).map((row) => projectRowByAllowlist(row, cols)),
        total_matching: Number(res.total_matching ?? 0),
        has_more: Boolean(res.has_more),
        next_cursor_at: typeof res.next_cursor_at === 'string' ? res.next_cursor_at : null,
        next_cursor_id: typeof res.next_cursor_id === 'string' ? res.next_cursor_id : null,
        server_now: typeof res.server_now === 'string' ? res.server_now : null,
      };
    },

    async listAccountDirectory(
      authCtx: AuthenticatedContext,
      kind: 'students' | 'proctors',
      requestedSelect?: string
    ): Promise<Array<Record<string, unknown>>> {
      const resource = kind === 'students' ? 'students_directory' : 'proctors_directory';
      const table = kind === 'students' ? 'public.students' : 'public.proctors';
      const orderCol = kind === 'students' ? 'id_siswa' : 'id_pengawas';

      const cols = resolveAllowedSelectColumns(resource, authCtx.session.role, requestedSelect);
      const sqlCols = cols.join(', ');

      return await withVerifiedSessionDbContext(pool, authCtx.claimContext, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          `SELECT ${sqlCols} FROM ${table} ORDER BY ${orderCol} ASC LIMIT 5000;`
        );
        return res.rows.map((row) => projectRowByAllowlist(row, cols));
      });
    },

    async switchStaffRole(
      authCtx: AuthenticatedContext,
      targetRoleRaw: unknown
    ): Promise<Record<string, unknown>> {
      if (authCtx.session.mustChangePassword) {
        throw new AuthServiceError('PASSWORD_CHANGE_REQUIRED', 403, 'Ganti kata sandi awal sebelum berpindah peran.');
      }
      const targetRole = typeof targetRoleRaw === 'string' ? targetRoleRaw.trim().toUpperCase() : '';
      if (targetRole !== 'GURU' && targetRole !== 'PENGAWAS') {
        throw new AuthServiceError('INPUT_INVALID', 400, 'Target peran staf hanya GURU atau PENGAWAS.');
      }

      const res = await withInternalAuthRpc<{
        ok: boolean;
        code?: string;
        switched?: boolean;
        user_id?: string;
        session_id?: string;
        session_version?: number;
        auth_version?: number;
        account_env?: AccountEnv;
        role?: 'GURU' | 'PENGAWAS';
        linked_entity_id?: string;
        is_teacher?: boolean;
        is_proctor?: boolean;
        assigned_mapel?: string[];
      }>(
        pool,
        'auth.rpc_internal_session_lifecycle',
        `SELECT auth.rpc_internal_session_lifecycle('SYNC_STAFF_ROLE', $1::jsonb) AS result;`,
        [
          JSON.stringify({
            user_id: authCtx.session.userId,
            session_id: authCtx.session.sessionId,
            target_role: targetRole,
          }),
        ]
      );

      if (!res?.ok || !res.role) {
        const code = res?.code ?? 'FORBIDDEN';
        const status = code === 'SESSION_FENCED_OR_REVOKED' ? 401 : 403;
        throw new AuthServiceError(code, status, 'Tidak dapat berpindah mode peran pada akun ini.');
      }

      const newAccessToken = signAccessToken(
        {
          userId: authCtx.session.userId,
          sessionId: authCtx.session.sessionId,
          sessionVersion: Number(res.session_version ?? authCtx.session.sessionVersion + 1),
          authVersion: Number(res.auth_version ?? authCtx.session.authVersion),
          appRole: res.role,
          accountEnv: res.account_env ?? authCtx.session.accountEnv,
        },
        config.auth.jwtSecret,
        config.auth.accessTokenTtlSeconds,
        Math.floor(nowFn() / 1000)
      );

      return {
        switched: true,
        user_id: res.user_id,
        role: res.role,
        linked_entity_id: res.linked_entity_id,
        is_teacher: Boolean(res.is_teacher),
        is_proctor: Boolean(res.is_proctor),
        assigned_mapel: Array.isArray(res.assigned_mapel) ? res.assigned_mapel : [],
        accessToken: newAccessToken,
      };
    },

    async authorizeSessionTransfer(
      authCtx: AuthenticatedContext,
      input: {
        targetUserId: string;
        reason: string;
        examAttemptId?: string | null;
        confirmAction?: boolean;
        reauthPassword?: string;
        idempotencyKey?: string;
      }
    ): Promise<Record<string, unknown>> {
      if (authCtx.session.role !== 'ADMIN') {
        throw new AuthServiceError(
          'TRANSFER_FORBIDDEN_ROLE',
          403,
          'Pemindahan perangkat ujian hanya dapat disahkan Admin Sekolah.'
        );
      }
      if (!UUID_REGEX.test(input.targetUserId ?? '') || typeof input.reason !== 'string' || !input.reason.trim()) {
        throw new AuthServiceError('INPUT_INVALID', 400, 'Target pengguna dan alasan pemindahan sesi wajib valid.');
      }
      if (input.confirmAction !== true) {
        throw new AuthServiceError(
          'CONFIRMATION_REQUIRED',
          400,
          'Konfirmasi operasional eksplisit wajib diberikan sebelum memindahkan sesi perangkat.'
        );
      }

      const targetUserId = input.targetUserId.toLowerCase();
      const reason = input.reason.trim();
      const examAttemptId = input.examAttemptId ?? null;
      const idem = prepareIdempotencyParams(
        authCtx.session.userId,
        'AUTHORIZE_TRANSFER',
        { target_user_id: targetUserId, reason, exam_attempt_id: examAttemptId, confirm_action: true },
        input.idempotencyKey,
        authCtx.session.sessionId
      );

      const reauthVerifiedByServer = await verifyReauthOrFreshWindow(authCtx, input.reauthPassword);
      const transferTicket = generateOpaqueToken(24);
      const transferTicketHash = sha256Hex(transferTicket);

      const res = await withInternalAuthRpc<{
        ok: boolean;
        code?: string;
        idempotent_replay?: boolean;
        response_body?: Record<string, unknown>;
        transfer_id?: string;
        fenced_session_id?: string;
        target_user_id?: string;
        transfer_ticket_expires_at?: string;
      }>(
        pool,
        'auth.rpc_internal_session_lifecycle',
        `SELECT auth.rpc_internal_session_lifecycle('AUTHORIZE_TRANSFER', $1::jsonb) AS result;`,
        [
          JSON.stringify({
            caller_user_id: authCtx.session.userId,
            caller_session_id: authCtx.session.sessionId,
            expected_auth_version: authCtx.session.authVersion,
            target_user_id: targetUserId,
            transfer_ticket_hash: transferTicketHash,
            reason,
            exam_attempt_id: examAttemptId,
            reauth_window_seconds: config.auth.reauthWindowSeconds,
            reauth_verified_by_server: reauthVerifiedByServer,
            ...(idem.idempotencyKeyHash ? { idempotency_key_hash: idem.idempotencyKeyHash } : {}),
            ...(idem.requestFingerprintHash ? { request_fingerprint_hash: idem.requestFingerprintHash } : {}),
          }),
        ]
      );

      if (!res?.ok) {
        const code = res?.code ?? 'TRANSFER_REJECTED';
        const status =
          code === 'REAUTH_REQUIRED'
            ? 428
            : code === 'SESSION_FENCED_OR_REVOKED' ||
                code === 'STALE_CREDENTIAL_VERIFICATION' ||
                code === 'ACCOUNT_DISABLED_OR_LOCKED'
              ? 401
              : code === 'IDEMPOTENCY_KEY_REUSE_CONFLICT' ||
                  code === 'IDEMPOTENCY_RESERVATION_IN_PROGRESS' ||
                  code === 'TARGET_ACCOUNT_NOT_FOUND' ||
                  code === 'NO_ACTIVE_SESSION_TO_TRANSFER'
                ? 409
                : 403;
        throw new AuthServiceError(code, status, 'Otorisasi pemindahan sesi ditolak oleh kontrol keamanan.');
      }

      if (res.idempotent_replay) {
        // F07: Replay NEVER restores plaintext transferTicket from DB idempotency ledger!
        return {
          ...sanitizeIdempotencyMetadata('AUTHORIZE_TRANSFER', res.response_body),
          idempotentReplay: true,
          ticketNotReplayed: true,
        };
      }

      const answerContinuityContract: TransferAnswerContinuityContract = {
        oldDeviceLocalIndexedDb: 'PRESERVE_DO_NOT_WIPE',
        fencedSessionCanRegainAuthority: false,
        pendingAnswerReconcileContract: 'SL4_SL6_SCOPED_SUPERVISED_RECONCILE_ONLY',
        offlineDestroyedDeviceGuarantee: 'NOT_GUARANTEED_BY_SL3_ALONE',
      };

      if (typeof res.fenced_session_id === 'string' && res.fenced_session_id) {
        deps.onSessionRevoked?.({
          sessionIds: [res.fenced_session_id],
        });
      }

      return {
        transferred: true,
        transferId: res.transfer_id,
        fencedSessionId: res.fenced_session_id,
        targetUserId: res.target_user_id,
        transferTicket,
        transferTicketExpiresAt: res.transfer_ticket_expires_at ?? null,
        answerContinuityContract,
      };
    },

    async cancelSessionTransfer(
      authCtx: AuthenticatedContext,
      input: {
        targetUserId: string;
        reason: string;
        confirmAction?: boolean;
        reauthPassword?: string;
        idempotencyKey?: string;
      }
    ): Promise<Record<string, unknown>> {
      if (authCtx.session.role !== 'ADMIN') {
        throw new AuthServiceError(
          'TRANSFER_FORBIDDEN_ROLE',
          403,
          'Pembatalan pemindahan perangkat ujian hanya dapat dilakukan Admin Sekolah.'
        );
      }
      if (!UUID_REGEX.test(input.targetUserId ?? '') || typeof input.reason !== 'string' || !input.reason.trim()) {
        throw new AuthServiceError('INPUT_INVALID', 400, 'Target pengguna dan alasan pembatalan wajib valid.');
      }
      if (input.confirmAction !== true) {
        throw new AuthServiceError(
          'CONFIRMATION_REQUIRED',
          400,
          'Konfirmasi operasional eksplisit wajib diberikan sebelum membatalkan reservasi transfer.'
        );
      }

      const targetUserId = input.targetUserId.toLowerCase();
      const reason = input.reason.trim();
      const idem = prepareIdempotencyParams(
        authCtx.session.userId,
        'CANCEL_TRANSFER',
        { target_user_id: targetUserId, reason, confirm_action: true },
        input.idempotencyKey,
        authCtx.session.sessionId
      );
      const reauthVerifiedByServer = await verifyReauthOrFreshWindow(authCtx, input.reauthPassword);

      const res = await withInternalAuthRpc<{
        ok: boolean;
        code?: string;
        idempotent_replay?: boolean;
        response_body?: Record<string, unknown>;
        transfer_id?: string;
        target_user_id?: string;
        status?: string;
      }>(
        pool,
        'auth.rpc_internal_session_lifecycle',
        `SELECT auth.rpc_internal_session_lifecycle('CANCEL_TRANSFER', $1::jsonb) AS result;`,
        [
          JSON.stringify({
            caller_user_id: authCtx.session.userId,
            caller_session_id: authCtx.session.sessionId,
            expected_auth_version: authCtx.session.authVersion,
            target_user_id: targetUserId,
            reason,
            reauth_window_seconds: config.auth.reauthWindowSeconds,
            reauth_verified_by_server: reauthVerifiedByServer,
            ...(idem.idempotencyKeyHash ? { idempotency_key_hash: idem.idempotencyKeyHash } : {}),
            ...(idem.requestFingerprintHash ? { request_fingerprint_hash: idem.requestFingerprintHash } : {}),
          }),
        ]
      );

      if (!res?.ok) {
        const code = res?.code ?? 'TRANSFER_CANCEL_REJECTED';
        const status =
          code === 'REAUTH_REQUIRED'
            ? 428
            : code === 'SESSION_FENCED_OR_REVOKED' ||
                code === 'STALE_CREDENTIAL_VERIFICATION' ||
                code === 'ACCOUNT_DISABLED_OR_LOCKED'
              ? 401
              : code === 'IDEMPOTENCY_KEY_REUSE_CONFLICT' ||
                  code === 'IDEMPOTENCY_RESERVATION_IN_PROGRESS' ||
                  code === 'TARGET_ACCOUNT_NOT_FOUND' ||
                  code === 'NO_PENDING_TRANSFER_FOUND'
                ? 409
                : 403;
        throw new AuthServiceError(code, status, 'Pembatalan reservasi transfer ditolak.');
      }

      if (res.idempotent_replay) {
        return {
          ...sanitizeIdempotencyMetadata('CANCEL_TRANSFER', res.response_body),
          idempotentReplay: true,
        };
      }

      return {
        cancelled: true,
        transferId: res.transfer_id,
        targetUserId: res.target_user_id,
        status: res.status ?? 'CANCELLED',
      };
    },

    async transferExamExecution(authCtx: AuthenticatedContext, input: {
      attemptId: string;
      targetSessionId: string;
      expectedOwnerSessionId: string | null;
      expectedGeneration: number;
      reason: string;
      confirmAction: boolean;
      reauthPassword?: string;
      idempotencyKey?: string;
    }): Promise<Record<string, unknown>> {
      if (authCtx.session.role !== 'ADMIN') throw new AuthServiceError('FORBIDDEN', 403, 'Pemindahan ujian memerlukan Admin Sekolah.');
      const reason = input.reason.trim();
      if (!UUID_REGEX.test(input.attemptId) || !UUID_REGEX.test(input.targetSessionId) ||
          (input.expectedOwnerSessionId !== null && !UUID_REGEX.test(input.expectedOwnerSessionId)) ||
          !Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration < 0 || reason.length < 8 || reason.length > 500) {
        throw new AuthServiceError('INPUT_INVALID', 400, 'Periksa kembali sesi tujuan, upaya dan alasan pemindahan.');
      }
      if (!input.confirmAction) throw new AuthServiceError('CONFIRMATION_REQUIRED', 400, 'Konfirmasi pemindahan diperlukan.');
      const payload = {
        attempt_id: input.attemptId.toLowerCase(),
        target_session_id: input.targetSessionId.toLowerCase(),
        expected_owner_session_id: input.expectedOwnerSessionId?.toLowerCase() ?? null,
        expected_generation: input.expectedGeneration,
        reason,
        confirm_action: true,
      };
      const idem = prepareIdempotencyParams(authCtx.session.userId, 'TRANSFER_EXAM_EXECUTION', payload, input.idempotencyKey);
      if (!idem.idempotencyKeyHash) throw new AuthServiceError('INPUT_INVALID', 400, 'Kunci pemindahan diperlukan. Muat ulang panel dan coba lagi.');
      const reauthVerifiedByServer = await verifyReauthOrFreshWindow(authCtx, input.reauthPassword);
      const res = await withInternalAuthRpc<{ ok: boolean; code?: string; idempotent_replay?: boolean; response_body?: Record<string, unknown> }>(
        pool, 'auth.rpc_internal_session_lifecycle',
        "SELECT auth.rpc_internal_session_lifecycle('TRANSFER_EXAM_EXECUTION', $1::jsonb) AS result;",
        [JSON.stringify({
          ...payload,
          caller_user_id: authCtx.session.userId,
          caller_session_id: authCtx.session.sessionId,
          expected_auth_version: authCtx.session.authVersion,
          reauth_verified_by_server: reauthVerifiedByServer,
          idempotency_key_hash: idem.idempotencyKeyHash,
          request_fingerprint_hash: idem.requestFingerprintHash,
        })]
      );
      if (!res?.ok) {
        const code = res?.code ?? 'EXAM_TRANSFER_UNAVAILABLE';
        const status = code === 'FORBIDDEN' ? 403 : code === 'REAUTH_REQUIRED' ? 428 : code === 'INPUT_INVALID' ? 400 : 409;
        throw new AuthServiceError(code, status, 'Ujian belum dipindahkan. Periksa kembali sesi tujuan, pemilik ujian, dan status upaya.');
      }
      return { ...sanitizeIdempotencyMetadata('TRANSFER_EXAM_EXECUTION', res.response_body), idempotentReplay: Boolean(res.idempotent_replay) };
    },

    async revokeSessionByAdmin(
      authCtx: AuthenticatedContext,
      input: {
        targetUserId: string;
        targetSessionId?: string;
        revokeAll?: boolean;
        reason?: string;
        confirmAction?: boolean;
        reauthPassword?: string;
        idempotencyKey?: string;
      }
    ): Promise<Record<string, unknown>> {
      if (authCtx.session.role !== 'ADMIN') {
        throw new AuthServiceError('FORBIDDEN', 403, 'Hanya Administrator aktif yang dapat mencabut sesi pengguna.');
      }
      if (!UUID_REGEX.test(input.targetUserId ?? '')) {
        throw new AuthServiceError('INPUT_INVALID', 400, 'Target user_id tidak valid.');
      }
      let targetSessionId: string | undefined;
      if (typeof input.targetSessionId === 'string' && input.targetSessionId.trim().length > 0) {
        if (!UUID_REGEX.test(input.targetSessionId.trim())) {
          throw new AuthServiceError('INPUT_INVALID', 400, 'Target session_id tidak valid.');
        }
        targetSessionId = input.targetSessionId.trim().toLowerCase();
      }
      const revokeAll = Boolean(input.revokeAll);
      if (input.confirmAction !== true) {
        throw new AuthServiceError('CONFIRMATION_REQUIRED', 400, 'Konfirmasi eksplisit wajib diberikan.');
      }
      const targetUserId = input.targetUserId.toLowerCase();
      const reason = input.reason?.trim() || 'ADMIN_REVOKED_SESSION';
      const idem = prepareIdempotencyParams(
        authCtx.session.userId,
        'REVOKE_SESSION',
        {
          target_user_id: targetUserId,
          ...(targetSessionId ? { target_session_id: targetSessionId } : {}),
          ...(revokeAll ? { revoke_all: true } : {}),
          reason,
          confirm_action: true,
        },
        input.idempotencyKey,
        authCtx.session.sessionId
      );

      const reauthVerifiedByServer = await verifyReauthOrFreshWindow(authCtx, input.reauthPassword);

      const res = await withInternalAuthRpc<{
        ok: boolean;
        code?: string;
        idempotent_replay?: boolean;
        response_body?: Record<string, unknown>;
        revoked_session_id?: string;
        revoked_count?: number;
        auth_version?: number;
      }>(
        pool,
        'auth.rpc_internal_session_lifecycle',
        `SELECT auth.rpc_internal_session_lifecycle('REVOKE_SESSION', $1::jsonb) AS result;`,
        [
          JSON.stringify({
            caller_user_id: authCtx.session.userId,
            caller_session_id: authCtx.session.sessionId,
            expected_auth_version: authCtx.session.authVersion,
            target_user_id: targetUserId,
            ...(targetSessionId ? { target_session_id: targetSessionId } : {}),
            ...(revokeAll ? { revoke_all: true } : {}),
            reason,
            reauth_window_seconds: config.auth.reauthWindowSeconds,
            reauth_verified_by_server: reauthVerifiedByServer,
            ...(idem.idempotencyKeyHash ? { idempotency_key_hash: idem.idempotencyKeyHash } : {}),
            ...(idem.requestFingerprintHash ? { request_fingerprint_hash: idem.requestFingerprintHash } : {}),
          }),
        ]
      );

      if (!res?.ok) {
        const code = res?.code ?? 'FORBIDDEN';
        const status =
          code === 'REAUTH_REQUIRED'
            ? 428
            : code === 'TARGET_SESSION_NOT_FOUND'
              ? 404
              : code === 'SESSION_FENCED_OR_REVOKED' ||
                  code === 'STALE_CREDENTIAL_VERIFICATION' ||
                  code === 'ACCOUNT_DISABLED_OR_LOCKED'
                ? 401
                : code === 'IDEMPOTENCY_KEY_REUSE_CONFLICT' || code === 'IDEMPOTENCY_RESERVATION_IN_PROGRESS'
                  ? 409
                  : 403;
        if (code === 'EXAM_EXECUTION_OR_TRANSFER_ACTIVE' || code === 'EXAM_STATE_UNVERIFIED') {
          throw new AuthServiceError(code, 409, 'Sesi tidak dicabut. Ujian atau pemindahan masih aktif, atau keadaan ujian belum dapat diverifikasi.');
        }
        if (code === 'STUDENT_EXACT_SESSION_REQUIRED') {
          throw new AuthServiceError(code, 400, 'Pilih satu sesi siswa yang sudah diverifikasi.');
        }
        throw new AuthServiceError(code, status, 'Gagal mencabut sesi target.');
      }

      if (res.idempotent_replay) {
        return {
          ...sanitizeIdempotencyMetadata('REVOKE_SESSION', res.response_body),
          idempotentReplay: true,
        };
      }

      deps.onSessionRevoked?.({
        sessionIds: typeof res.revoked_session_id === 'string' && res.revoked_session_id ? [res.revoked_session_id] : [],
        ...(revokeAll ? { userId: targetUserId } : {}),
      });

      return {
        revoked: true,
        revokedSessionId: res.revoked_session_id ?? null,
        revokedCount: Number(res.revoked_count ?? 1),
        authVersion: res.auth_version,
      };
    },

    async bootstrapFirstAdmin(
      providedSecret: string,
      payload: Record<string, unknown>
    ): Promise<Record<string, unknown>> {
      const configured = config.auth.bootstrapSecret.trim();
      if (!configured || configured.toUpperCase() === 'DISABLED' || configured.length < 16) {
        throw new AuthServiceError(
          'BOOTSTRAP_DISABLED',
          403,
          'Bootstrap administrator awal dinonaktifkan atau belum dikonfigurasi.'
        );
      }
      if (!timingSafeEqualStrings(providedSecret ?? '', configured)) {
        throw new AuthServiceError('BOOTSTRAP_FORBIDDEN', 403, 'Token bootstrap administrator tidak valid.');
      }

      const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
      const password = typeof payload.password === 'string' ? payload.password : '';
      const entityId = typeof payload.entity_id === 'string' && payload.entity_id.trim() ? payload.entity_id.trim() : 'ADM-01';
      const nama = typeof payload.nama === 'string' ? payload.nama.trim() : '';
      const username = typeof payload.username === 'string' && payload.username.trim() ? payload.username.trim() : email;

      if (!email.includes('@') || !nama || !validatePasswordStrength(password)) {
        throw new AuthServiceError(
          'INPUT_INVALID',
          400,
          'Email admin valid, nama, dan kata sandi (minimal 8 karakter disertai angka) wajib diisi.'
        );
      }

      const pwdHash = await hashPasswordArgon2id(password, passwordLimiter);
      const res = await withInternalAuthRpc<Record<string, unknown>>(
        pool,
        'auth.rpc_internal_verify_session_and_credentials',
        `SELECT auth.rpc_internal_verify_session_and_credentials('BOOTSTRAP_FIRST_ADMIN', $1::jsonb) AS result;`,
        [
          JSON.stringify({
            email,
            entity_id: entityId,
            nama,
            username,
            password_hash: pwdHash,
            password_algo: 'argon2id',
          }),
        ]
      );

      if (!res?.ok) {
        const code = String(res?.code ?? 'BOOTSTRAP_REJECTED');
        throw new AuthServiceError(code, code === 'INPUT_INVALID' ? 400 : 403, 'Bootstrap administrator ditolak.');
      }

      return { ...res, email, ok: undefined };
    },

    async adminProvision(
      authCtx: AuthenticatedContext,
      payload: Record<string, unknown>
    ): Promise<Record<string, unknown>> {
      if (authCtx.session.role !== 'ADMIN') {
        throw new AuthServiceError('FORBIDDEN', 403, 'Hanya Administrator aktif yang dapat memprovisikan akun.');
      }
      assertAllowedWritePayload('account_provision', authCtx.session.role, payload);

      const role = typeof payload.role === 'string' ? payload.role.trim().toUpperCase() : '';
      const entityId = typeof payload.entity_id === 'string' ? payload.entity_id.trim() : '';
      const nama = typeof payload.nama === 'string' ? payload.nama.trim() : '';
      const username = typeof payload.username === 'string' ? payload.username.trim() : '';
      const initialPassword = typeof payload.initial_password === 'string' ? payload.initial_password : '';

      if (!(APPROVED_APP_ROLES as readonly string[]).includes(role)) {
        throw new AuthServiceError(
          'UNSUPPORTED_ROLE',
          400,
          'Hanya peran ADMIN, GURU, PENGAWAS, atau SISWA yang disetujui (peran admin terpisah ditolak).'
        );
      }
      if (!entityId || !nama || !username || !validatePasswordStrength(initialPassword)) {
        throw new AuthServiceError(
          'INPUT_INVALID',
          400,
          'Data akun tidak valid. Kata sandi minimal 8 karakter dan mengandung minimal 1 angka.'
        );
      }

      const authEmail =
        role === 'ADMIN' && typeof payload.email === 'string' && payload.email.includes('@')
          ? payload.email.trim().toLowerCase()
          : buildSyntheticEmail(role, entityId, true);
      const assignedMapel = Array.isArray(payload.assigned_mapel)
        ? payload.assigned_mapel.map((m) => String(m ?? '').trim()).filter(Boolean)
        : null;
      const staffNip = typeof payload.staff_nip === 'string' ? payload.staff_nip.trim() || null : null;
      const mustChg = payload.must_change_password === undefined ? role !== 'ADMIN' : Boolean(payload.must_change_password);
      const markPinPrinted = Boolean(payload.mark_pin_printed);
      const isTeacherOpt = payload.is_teacher === undefined ? null : Boolean(payload.is_teacher);
      const isProctorOpt = payload.is_proctor === undefined ? null : Boolean(payload.is_proctor);

      const idempotencyKey = typeof payload.idempotency_key === 'string' ? payload.idempotency_key : undefined;
      const requestedEmail = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() || null : null;
      const idem = prepareIdempotencyParams(
        authCtx.session.userId,
        'ADMIN_PROVISION',
        {
          role,
          entity_id: entityId,
          nama,
          username,
          email: requestedEmail,
          kelas: payload.kelas ?? null,
          nis: payload.nis ?? null,
          must_change_password: mustChg,
          mark_pin_printed: markPinPrinted,
          is_teacher: isTeacherOpt,
          is_proctor: isProctorOpt,
          assigned_mapel: assignedMapel,
          staff_nip: staffNip,
          password_digest: sha256Hex(initialPassword),
        },
        idempotencyKey,
        authCtx.session.sessionId
      );

      const reauthPassword = typeof payload.reauth_password === 'string' ? payload.reauth_password : undefined;
      const reauthVerifiedByServer = await verifyReauthOrFreshWindow(authCtx, reauthPassword);

      const pwdHash = await hashPasswordArgon2id(initialPassword, passwordLimiter);
      const res = await withInternalAuthRpc<Record<string, unknown>>(
        pool,
        'auth.rpc_internal_verify_session_and_credentials',
        `SELECT auth.rpc_internal_verify_session_and_credentials('ADMIN_PROVISION', $1::jsonb) AS result;`,
        [
          JSON.stringify({
            caller_user_id: authCtx.session.userId,
            caller_session_id: authCtx.session.sessionId,
            expected_auth_version: authCtx.session.authVersion,
            reauth_window_seconds: config.auth.reauthWindowSeconds,
            reauth_verified_by_server: reauthVerifiedByServer,
            role,
            entity_id: entityId,
            nama,
            username,
            email: authEmail,
            kelas: payload.kelas ?? null,
            nis: payload.nis ?? null,
            must_change_password: mustChg,
            mark_pin_printed: markPinPrinted,
            is_teacher: isTeacherOpt,
            is_proctor: isProctorOpt,
            assigned_mapel: assignedMapel,
            staff_nip: staffNip,
            password_hash: pwdHash,
            password_algo: 'argon2id',
            ...(idem.idempotencyKeyHash ? { idempotency_key_hash: idem.idempotencyKeyHash } : {}),
            ...(idem.requestFingerprintHash ? { request_fingerprint_hash: idem.requestFingerprintHash } : {}),
          }),
        ]
      );

      if (!res?.ok) {
        const code = String(res?.code ?? 'ADMIN_PROVISION_FAILED');
        const status =
          code === 'REAUTH_REQUIRED'
            ? 428
            : code === 'SESSION_FENCED_OR_REVOKED' ||
                code === 'STALE_CREDENTIAL_VERIFICATION' ||
                code === 'ACCOUNT_DISABLED_OR_LOCKED'
              ? 401
              : code === 'IDEMPOTENCY_KEY_REUSE_CONFLICT' || code === 'IDEMPOTENCY_RESERVATION_IN_PROGRESS'
                ? 409
                : code === 'FORBIDDEN'
                  ? 403
                  : 400;
        throw new AuthServiceError(code, status, 'Gagal memprovisikan akun pengguna.');
      }

      if (res.idempotent_replay) {
        return {
          ...sanitizeIdempotencyMetadata('ADMIN_PROVISION', res.response_body as Record<string, unknown>),
          idempotentReplay: true,
        };
      }

      return sanitizeIdempotencyMetadata('ADMIN_PROVISION', res);
    },

    async adminResetCredential(
      authCtx: AuthenticatedContext,
      payload: Record<string, unknown>
    ): Promise<Record<string, unknown>> {
      if (authCtx.session.role !== 'ADMIN') {
        throw new AuthServiceError('FORBIDDEN', 403, 'Hanya Administrator aktif yang dapat mereset kredensial.');
      }
      const role = typeof payload.role === 'string' ? payload.role.trim().toUpperCase() : '';
      const entityId = typeof payload.entity_id === 'string' ? payload.entity_id.trim() : '';
      const newPassword = typeof payload.new_password === 'string' ? payload.new_password : '';
      if (!(APPROVED_APP_ROLES as readonly string[]).includes(role) || !entityId || !validatePasswordStrength(newPassword)) {
        throw new AuthServiceError(
          'INPUT_INVALID',
          400,
          'Target akun dan kata sandi baru (minimal 8 karakter + angka) wajib valid.'
        );
      }

      const markPinPrinted = Boolean(payload.mark_pin_printed);
      const unlock = payload.unlock === undefined ? true : Boolean(payload.unlock);
      const idempotencyKey = typeof payload.idempotency_key === 'string' ? payload.idempotency_key : undefined;
      const idem = prepareIdempotencyParams(
        authCtx.session.userId,
        'ADMIN_RESET_CREDENTIAL',
        { target_role: role, entity_id: entityId, mark_pin_printed: markPinPrinted, unlock, password_digest: sha256Hex(newPassword) },
        idempotencyKey,
        authCtx.session.sessionId
      );

      const reauthPassword = typeof payload.reauth_password === 'string' ? payload.reauth_password : undefined;
      const reauthVerifiedByServer = await verifyReauthOrFreshWindow(authCtx, reauthPassword);

      const pwdHash = await hashPasswordArgon2id(newPassword, passwordLimiter);
      const res = await withInternalAuthRpc<Record<string, unknown>>(
        pool,
        'auth.rpc_internal_verify_session_and_credentials',
        `SELECT auth.rpc_internal_verify_session_and_credentials('ADMIN_RESET_CREDENTIAL', $1::jsonb) AS result;`,
        [
          JSON.stringify({
            caller_user_id: authCtx.session.userId,
            caller_session_id: authCtx.session.sessionId,
            expected_auth_version: authCtx.session.authVersion,
            reauth_window_seconds: config.auth.reauthWindowSeconds,
            reauth_verified_by_server: reauthVerifiedByServer,
            target_role: role,
            entity_id: entityId,
            password_hash: pwdHash,
            password_algo: 'argon2id',
            mark_pin_printed: markPinPrinted,
            unlock,
            ...(idem.idempotencyKeyHash ? { idempotency_key_hash: idem.idempotencyKeyHash } : {}),
            ...(idem.requestFingerprintHash ? { request_fingerprint_hash: idem.requestFingerprintHash } : {}),
          }),
        ]
      );

      if (!res?.ok) {
        const code = String(res?.code ?? 'ADMIN_RESET_FAILED');
        const status =
          code === 'REAUTH_REQUIRED'
            ? 428
            : code === 'SESSION_FENCED_OR_REVOKED' ||
                code === 'STALE_CREDENTIAL_VERIFICATION' ||
                code === 'ACCOUNT_DISABLED_OR_LOCKED'
              ? 401
              : code === 'IDEMPOTENCY_KEY_REUSE_CONFLICT' || code === 'IDEMPOTENCY_RESERVATION_IN_PROGRESS'
                ? 409
                : code === 'TARGET_ACCOUNT_NOT_FOUND'
                  ? 404
                  : code === 'FORBIDDEN'
                    ? 403
                    : 400;
        throw new AuthServiceError(code, status, 'Gagal mencatat rotasi kredensial.');
      }

      if (res.idempotent_replay) {
        return {
          ...sanitizeIdempotencyMetadata('ADMIN_RESET_CREDENTIAL', res.response_body as Record<string, unknown>),
          idempotentReplay: true,
        };
      }

      return sanitizeIdempotencyMetadata('ADMIN_RESET_CREDENTIAL', res);
    },

    async changeOwnPassword(
      authCtx: AuthenticatedContext,
      payload: Record<string, unknown>
    ): Promise<Record<string, unknown>> {
      const currentPassword = typeof payload.current_password === 'string' ? payload.current_password : '';
      const newPassword = typeof payload.new_password === 'string' ? payload.new_password : '';

      if (!currentPassword || !validatePasswordStrength(newPassword) || newPassword === currentPassword) {
        throw new AuthServiceError(
          'INPUT_INVALID',
          400,
          'Kata sandi baru minimal 8 karakter, mengandung angka, dan harus berbeda dari sandi lama.'
        );
      }

      const rlKey = `pwchg:${authCtx.session.userId}`;
      const rl = rateLimiter.check([{ key: rlKey }]);
      if (!rl.allowed) {
        throw new AuthServiceError('RATE_LIMITED', 429, RATE_LIMIT_ERROR_MESSAGE, {
          extraHeaders: { 'Retry-After': String(rl.retryAfterSeconds) },
        });
      }

      const hashInfo = await withInternalAuthRpc<{
        found: boolean;
        password_hash?: string | null;
        auth_version?: number;
      }>(
        pool,
        'auth.rpc_internal_login_prepare',
        `SELECT auth.rpc_internal_login_prepare('GET_PASSWORD_HASH', $1) AS result;`,
        [authCtx.session.userId]
      );
      if (!hashInfo?.found || !hashInfo.password_hash) {
        throw new AuthServiceError('ACCOUNT_DISABLED_OR_LOCKED', 401, 'Akun tidak ditemukan.');
      }
      if (typeof hashInfo.auth_version !== 'number' || hashInfo.auth_version !== authCtx.session.authVersion) {
        throw new AuthServiceError(
          'STALE_CREDENTIAL_VERIFICATION',
          401,
          'Status kredensial akun berubah sebelum pembaruan sandi; silakan masuk ulang.'
        );
      }

      const currentValid = await verifyPasswordHash(currentPassword, hashInfo.password_hash, passwordLimiter);
      if (!currentValid) {
        rateLimiter.recordFailure([{ key: rlKey, maxFailures: 5, windowMs: 60_000, cooldownMs: 300_000 }]);
        throw new AuthServiceError('INVALID_CURRENT_PASSWORD', 401, 'Kata sandi saat ini tidak sesuai.');
      }
      rateLimiter.clear(rlKey);

      const nextPwdHash = await hashPasswordArgon2id(newPassword, passwordLimiter);
      const nextRefreshToken = generateOpaqueToken(32);
      const nextRefreshHash = sha256Hex(nextRefreshToken);

      const res = await withInternalAuthRpc<{
        ok: boolean;
        code?: string;
        user_id?: string;
        session_id?: string;
        session_version?: number;
        auth_version?: number;
        account_env?: AccountEnv;
        role?: ApprovedAppRole;
        linked_entity_id?: string;
        display_name?: string;
        is_teacher?: boolean;
        is_proctor?: boolean;
        assigned_mapel?: string[];
      }>(
        pool,
        'auth.rpc_internal_verify_session_and_credentials',
        `SELECT auth.rpc_internal_verify_session_and_credentials('CHANGE_OWN_PASSWORD', $1::jsonb) AS result;`,
        [
          JSON.stringify({
            user_id: authCtx.session.userId,
            session_id: authCtx.session.sessionId,
            expected_auth_version: hashInfo.auth_version,
            password_hash: nextPwdHash,
            password_algo: 'argon2id',
            next_refresh_token_hash: nextRefreshHash,
            session_ttl_seconds: config.auth.refreshTokenTtlSeconds,
          }),
        ]
      );

      if (!res?.ok || !res.user_id || !res.session_id || !res.role) {
        throw new AuthServiceError(
          res?.code ?? 'PASSWORD_CHANGE_FAILED',
          401,
          'Gagal memperbarui kata sandi.'
        );
      }

      const accountEnv: AccountEnv = res.account_env ?? authCtx.session.accountEnv;
      const accessToken = signAccessToken(
        {
          userId: res.user_id,
          sessionId: res.session_id,
          sessionVersion: Number(res.session_version ?? 1),
          authVersion: Number(res.auth_version ?? 1),
          appRole: res.role,
          accountEnv,
        },
        config.auth.jwtSecret,
        config.auth.accessTokenTtlSeconds,
        Math.floor(nowFn() / 1000)
      );

      return {
        ...sanitizeLoginOrRefreshResponse({
          accessToken,
          refreshToken: nextRefreshToken,
          sessionId: res.session_id,
          clientType: authCtx.session.clientType,
          deviceId: authCtx.session.deviceId,
          userId: res.user_id,
          role: res.role,
          linkedEntityId: res.linked_entity_id ?? authCtx.session.linkedEntityId,
          displayName: res.display_name ?? authCtx.session.displayName,
          credentialState: 'ACTIVE',
          mustChangePassword: false,
          isTeacher: Boolean(res.is_teacher),
          isProctor: Boolean(res.is_proctor),
          assignedMapel: Array.isArray(res.assigned_mapel) ? res.assigned_mapel : [],
          accountEnv,
        }),
        password_changed: true,
      };
    },

    async setAccountStatus(
      authCtx: AuthenticatedContext,
      payload: Record<string, unknown>
    ): Promise<Record<string, unknown>> {
      if (authCtx.session.role !== 'ADMIN') {
        throw new AuthServiceError('FORBIDDEN', 403, 'Hanya Administrator aktif yang dapat mengubah status akun.');
      }
      assertAllowedWritePayload('account_status_update', authCtx.session.role, payload);

      const targetUserId = typeof payload.target_user_id === 'string' ? payload.target_user_id.trim() : '';
      if (!UUID_REGEX.test(targetUserId) || typeof payload.active !== 'boolean') {
        throw new AuthServiceError('INPUT_INVALID', 400, 'target_user_id UUID dan status active (boolean) wajib valid.');
      }
      if (payload.confirm_action !== true) {
        throw new AuthServiceError('CONFIRMATION_REQUIRED', 400, 'Konfirmasi eksplisit wajib diberikan.');
      }

      const normalizedTargetUid = targetUserId.toLowerCase();
      const idempotencyKey = typeof payload.idempotency_key === 'string' ? payload.idempotency_key : undefined;
      const idem = prepareIdempotencyParams(
        authCtx.session.userId,
        'SET_ACCOUNT_STATUS',
        { target_user_id: normalizedTargetUid, active: payload.active, confirm_action: true },
        idempotencyKey,
        authCtx.session.sessionId
      );

      const reauthPassword = typeof payload.reauth_password === 'string' ? payload.reauth_password : undefined;
      const reauthVerifiedByServer = await verifyReauthOrFreshWindow(authCtx, reauthPassword);

      const res = await withInternalAuthRpc<Record<string, unknown>>(
        pool,
        'auth.rpc_internal_verify_session_and_credentials',
        `SELECT auth.rpc_internal_verify_session_and_credentials('SET_ACCOUNT_STATUS', $1::jsonb) AS result;`,
        [
          JSON.stringify({
            caller_user_id: authCtx.session.userId,
            caller_session_id: authCtx.session.sessionId,
            expected_auth_version: authCtx.session.authVersion,
            target_user_id: normalizedTargetUid,
            active: payload.active,
            reauth_window_seconds: config.auth.reauthWindowSeconds,
            reauth_verified_by_server: reauthVerifiedByServer,
            ...(idem.idempotencyKeyHash ? { idempotency_key_hash: idem.idempotencyKeyHash } : {}),
            ...(idem.requestFingerprintHash ? { request_fingerprint_hash: idem.requestFingerprintHash } : {}),
          }),
        ]
      );

      if (!res?.ok) {
        const code = String(res?.code ?? 'ACCOUNT_STATUS_UPDATE_FAILED');
        const status =
          code === 'REAUTH_REQUIRED'
            ? 428
            : code === 'SESSION_FENCED_OR_REVOKED' ||
                code === 'STALE_CREDENTIAL_VERIFICATION' ||
                code === 'ACCOUNT_DISABLED_OR_LOCKED'
              ? 401
              : code === 'IDEMPOTENCY_KEY_REUSE_CONFLICT' || code === 'IDEMPOTENCY_RESERVATION_IN_PROGRESS'
                ? 409
                : code === 'TARGET_ACCOUNT_NOT_FOUND'
                  ? 404
                  : 403;
        throw new AuthServiceError(code, status, 'Perubahan status akun ditolak.');
      }

      if (res.idempotent_replay) {
        return {
          ...sanitizeIdempotencyMetadata('SET_ACCOUNT_STATUS', res.response_body as Record<string, unknown>),
          idempotentReplay: true,
        };
      }

      return sanitizeIdempotencyMetadata('SET_ACCOUNT_STATUS', res);
    },

    async setStaffCapabilities(
      authCtx: AuthenticatedContext,
      payload: Record<string, unknown>
    ): Promise<Record<string, unknown>> {
      if (authCtx.session.role !== 'ADMIN') {
        throw new AuthServiceError('FORBIDDEN', 403, 'Hanya Administrator aktif yang dapat mengatur peran staf.');
      }
      assertAllowedWritePayload('staff_capabilities_update', authCtx.session.role, payload);

      const idPengawas = typeof payload.id_pengawas === 'string' ? payload.id_pengawas.trim() : '';
      if (!idPengawas || typeof payload.is_teacher !== 'boolean' || typeof payload.is_proctor !== 'boolean') {
        throw new AuthServiceError('INPUT_INVALID', 400, 'id_pengawas, is_teacher, dan is_proctor wajib diisi.');
      }
      if (payload.confirm_action !== true) {
        throw new AuthServiceError('CONFIRMATION_REQUIRED', 400, 'Konfirmasi eksplisit wajib diberikan.');
      }

      const mapel = Array.isArray(payload.assigned_mapel)
        ? payload.assigned_mapel.map((m) => String(m ?? '').trim()).filter(Boolean)
        : null;
      const nip = typeof payload.staff_nip === 'string' ? payload.staff_nip.trim() || null : null;

      const idempotencyKey = typeof payload.idempotency_key === 'string' ? payload.idempotency_key : undefined;
      const idem = prepareIdempotencyParams(
        authCtx.session.userId,
        'SET_STAFF_CAPABILITIES',
        {
          id_pengawas: idPengawas,
          is_teacher: payload.is_teacher,
          is_proctor: payload.is_proctor,
          assigned_mapel: mapel,
          staff_nip: nip,
          confirm_action: true,
        },
        idempotencyKey,
        authCtx.session.sessionId
      );

      const reauthPassword = typeof payload.reauth_password === 'string' ? payload.reauth_password : undefined;
      const reauthVerifiedByServer = await verifyReauthOrFreshWindow(authCtx, reauthPassword);

      // Atomic transactional idempotency claim + authenticated RLS execution + allowlisted finalize in ONE DB transaction!
      const updated = await withVerifiedSessionDbContext<Record<string, unknown>>(
        pool,
        { ...authCtx.claimContext, lockForMutation: true },
        async (tx) => {
          const r = await tx.query<{ res: Record<string, unknown> }>(
            `SELECT public.rpc_admin_set_staff_capabilities($1, $2, $3, $4::text[], $5) AS res;`,
            [idPengawas, payload.is_teacher, payload.is_proctor, mapel, nip]
          );
          return r.rows[0]?.res ?? {};
        },
        {
          requiredRoles: ['ADMIN'],
          ...(idem.idempotencyKeyHash && idem.requestFingerprintHash
            ? {
                idempotency: {
                  actionName: 'SET_STAFF_CAPABILITIES',
                  idempotencyKeyHash: idem.idempotencyKeyHash,
                  requestFingerprintHash: idem.requestFingerprintHash,
                  reauthWindowSeconds: config.auth.reauthWindowSeconds,
                  reauthVerifiedByServer,
                  sanitizeResponse: (out) => sanitizeIdempotencyMetadata('SET_STAFF_CAPABILITIES', out),
                },
              }
            : {}),
        }
      );

      return updated;
    },

    async verifyStudentEntryCode(
      authCtx: AuthenticatedContext,
      sessionTokenRaw: unknown,
      clientIp?: string
    ): Promise<Record<string, unknown>> {
      const token = typeof sessionTokenRaw === 'string' ? sessionTokenRaw.trim() : '';
      if (!token) {
        throw new AuthServiceError('INPUT_INVALID', 400, 'Kode Masuk Ujian (Token Sesi) wajib diisi.');
      }

      const rateScope = {
        ...(clientIp !== undefined ? { ipAddress: clientIp } : {}),
        sessionScope: authCtx.session.sessionId,
      };
      const rate = sharedEntryTokenRateLimiter.check(authCtx.session.userId, rateScope);
      if (!rate.allowed) {
        throw new AuthServiceError(
          'ENTRY_TOKEN_RATE_LIMITED',
          429,
          `Terlalu banyak percobaan token ujian yang tidak sesuai. Tunggu ${rate.retryAfterSeconds} detik sebelum mencoba kembali.`
        );
      }

      try {
        const res = await withVerifiedSessionDbContext(
          pool,
          authCtx.claimContext,
          async (tx) => {
            const r = await tx.query<{ res: Record<string, unknown> }>(
              `SELECT public.rpc_resolve_student_session_token($1) AS res;`,
              [token]
            );
            return r.rows[0]?.res ?? {};
          },
          { requiredRoles: ['SISWA'] }
        );
        if (res && res.authorized === true) {
          sharedEntryTokenRateLimiter.clear(authCtx.session.userId, rateScope);
        } else {
          const nextRate = sharedEntryTokenRateLimiter.recordFailure(authCtx.session.userId, rateScope);
          if (!nextRate.allowed) {
            throw new AuthServiceError(
              'ENTRY_TOKEN_RATE_LIMITED',
              429,
              `Terlalu banyak percobaan token ujian yang tidak sesuai. Tunggu ${nextRate.retryAfterSeconds} detik sebelum mencoba kembali.`
            );
          }
        }
        return res;
      } catch (err) {
        if (err instanceof AuthServiceError && err.code === 'ENTRY_TOKEN_RATE_LIMITED') {
          throw err;
        }
        const pgCode =
          typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
        if (pgCode === '42501' || pgCode === '22023') {
          const nextRate = sharedEntryTokenRateLimiter.recordFailure(authCtx.session.userId, rateScope);
          if (!nextRate.allowed) {
            throw new AuthServiceError(
              'ENTRY_TOKEN_RATE_LIMITED',
              429,
              `Terlalu banyak percobaan token ujian yang tidak sesuai. Tunggu ${nextRate.retryAfterSeconds} detik sebelum mencoba kembali.`
            );
          }
        }
        throw err;
      }
    },

    async registerDeviceBindingKey(
      authCtx: AuthenticatedContext,
      input: { deviceId: string; publicKeySpkiB64: string }
    ): Promise<Record<string, unknown>> {
      const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim().slice(0, 128) : '';
      const spkiB64 = typeof input.publicKeySpkiB64 === 'string' ? input.publicKeySpkiB64.trim() : '';
      if (!deviceId || !spkiB64 || spkiB64.length > 1024) {
        throw new AuthServiceError('INPUT_INVALID', 400, 'Parameter pengikatan kunci perangkat tidak valid.');
      }

      let spkiDer: Buffer;
      try {
        spkiDer = Buffer.from(spkiB64, 'base64');
        crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
      } catch {
        throw new AuthServiceError('INVALID_PUBLIC_KEY', 400, 'Format kunci publik WebCrypto SPKI tidak valid.');
      }

      const keyFingerprint = crypto.createHash('sha256').update(spkiDer).digest('hex');
      const res = await withInternalAuthRpc<Record<string, unknown>>(
        pool,
        'auth.rpc_internal_device_binding',
        `SELECT auth.rpc_internal_device_binding('REGISTER_KEY', $1::jsonb) AS result;`,
        [
          JSON.stringify({
            user_id: authCtx.session.userId,
            session_id: authCtx.session.sessionId,
            device_id: deviceId,
            public_key_spki_b64: spkiB64,
            key_fingerprint: keyFingerprint,
          }),
        ]
      );
      if (!res?.ok) {
        throw new AuthServiceError(String(res?.code ?? 'DEVICE_BINDING_FAILED'), 400, 'Registrasi kunci perangkat gagal.');
      }
      return {
        registered: true,
        keyId: res.key_id ?? null,
        keyFingerprint,
        deviceId,
        algorithm: 'ECDSA_P256_SHA256',
      };
    },

    async issueDeviceBindingChallenge(
      authCtx: AuthenticatedContext,
      input: { deviceId: string; purpose?: string }
    ): Promise<Record<string, unknown>> {
      const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim().slice(0, 128) : '';
      const purpose = typeof input.purpose === 'string' && input.purpose.trim() ? input.purpose.trim().slice(0, 64) : 'DEVICE_POP';
      if (!deviceId) {
        throw new AuthServiceError('INPUT_INVALID', 400, 'device_id wajib diisi.');
      }
      const challengeB64 = crypto.randomBytes(32).toString('base64url');
      const res = await withInternalAuthRpc<Record<string, unknown>>(
        pool,
        'auth.rpc_internal_device_binding',
        `SELECT auth.rpc_internal_device_binding('ISSUE_CHALLENGE', $1::jsonb) AS result;`,
        [
          JSON.stringify({
            user_id: authCtx.session.userId,
            session_id: authCtx.session.sessionId,
            device_id: deviceId,
            purpose,
            challenge_b64: challengeB64,
          }),
        ]
      );
      if (!res?.ok) {
        throw new AuthServiceError(String(res?.code ?? 'CHALLENGE_ISSUE_FAILED'), 400, 'Gagal menerbitkan tantangan WebCrypto.');
      }
      return {
        challengeId: res.challenge_id,
        challengeB64: res.challenge_b64,
        expiresAt: res.expires_at,
        deviceId,
        purpose,
      };
    },

    async verifyDeviceBindingAssertion(
      authCtx: AuthenticatedContext,
      input: {
        challengeId: string;
        deviceId: string;
        keyFingerprint: string;
        signatureB64: string;
        clientContextDigest?: string;
      }
    ): Promise<Record<string, unknown>> {
      const challengeId = typeof input.challengeId === 'string' ? input.challengeId.trim() : '';
      const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim().slice(0, 128) : '';
      const keyFingerprint = typeof input.keyFingerprint === 'string' ? input.keyFingerprint.trim().toLowerCase() : '';
      const signatureB64 = typeof input.signatureB64 === 'string' ? input.signatureB64.trim() : '';
      if (!challengeId || !deviceId || !/^[0-9a-f]{64}$/.test(keyFingerprint) || !signatureB64) {
        throw new AuthServiceError('INPUT_INVALID', 400, 'Data bukti tanda tangan perangkat tidak lengkap.');
      }

      const res = await withInternalAuthRpc<{
        ok?: boolean;
        code?: string;
        challenge_b64?: string;
        purpose?: string;
        public_key_spki_b64?: string;
        key_fingerprint?: string;
      }>(
        pool,
        'auth.rpc_internal_device_binding',
        `SELECT auth.rpc_internal_device_binding('CONSUME_CHALLENGE', $1::jsonb) AS result;`,
        [
          JSON.stringify({
            user_id: authCtx.session.userId,
            session_id: authCtx.session.sessionId,
            challenge_id: challengeId,
            device_id: deviceId,
            key_fingerprint: keyFingerprint,
          }),
        ]
      );
      if (!res?.ok || !res.challenge_b64 || !res.public_key_spki_b64) {
        throw new AuthServiceError(
          String(res?.code ?? 'CHALLENGE_INVALID'),
          403,
          'Tantangan bukti perangkat tidak berlaku atau sudah terpakai.'
        );
      }

      const publicKey = crypto.createPublicKey({
        key: Buffer.from(res.public_key_spki_b64, 'base64'),
        format: 'der',
        type: 'spki',
      });
      const signedPayload = input.clientContextDigest
        ? `${res.challenge_b64}:${res.purpose ?? 'DEVICE_POP'}:${deviceId}:${input.clientContextDigest}`
        : `${res.challenge_b64}:${res.purpose ?? 'DEVICE_POP'}:${deviceId}`;
      const sigBuf = Buffer.from(signatureB64, 'base64url');
      // Support both DER and WebCrypto IEEE P1363 (64-byte r||s) ECDSA P-256 signatures; treat malformed sigs as invalid (403)
      let verified = false;
      try {
        verified = crypto.verify(
          'sha256',
          Buffer.from(signedPayload, 'utf8'),
          { key: publicKey, dsaEncoding: 'ieee-p1363' },
          sigBuf
        );
      } catch {
        verified = false;
      }
      if (!verified) {
        try {
          verified = crypto.verify('sha256', Buffer.from(signedPayload, 'utf8'), publicKey, sigBuf);
        } catch {
          verified = false;
        }
      }

      if (!verified) {
        throw new AuthServiceError('DEVICE_POP_SIGNATURE_INVALID', 403, 'Tanda tangan bukti kepemilikan perangkat tidak valid.');
      }

      return {
        verified: true,
        deviceId,
        keyFingerprint: res.key_fingerprint ?? keyFingerprint,
        assurance: 'WEBCRYPTO_POP_ORIGIN_KEY',
        hardwareAttestationClaimed: false,
      };
    },
  };
}

export type AuthService = ReturnType<typeof createAuthService>;
