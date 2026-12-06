import type { FastifyRequest } from 'fastify';
import { sha256Hex } from '../auth/password.js';
import { withVerifiedSessionDbContext } from '../auth/internalAuthDb.js';
import type { AuthService, AuthenticatedContext } from '../auth/service.js';
import { AuthServiceError, type ApprovedAppRole, type AuthDbPool } from '../auth/types.js';
import { GatewayError } from './errors.js';

export type ExamContinuityCallerContext =
  | AuthenticatedContext
  | {
      readonly claimContext: AuthenticatedContext['claimContext'];
      readonly claimedRole: ApprovedAppRole;
    };

export type ExamContinuityState = 'ACTIVE' | 'INACTIVE' | 'UNKNOWN';
export type AcxExecutionClass = 'MANUAL_STAFF_OPERATION' | 'AUTOMATIC_SYSTEM_OPERATION';

/**
 * Explicit SL6 client-gateway ACX confirmation, reauthentication & idempotency contract.
 * Manual staff mutations MUST supply confirmation (`X-Action-Confirmed: true` or RPC `_confirm: true`)
 * or be deterministically rejected with HTTP `428 CONFIRMATION_REQUIRED`.
 */
export const SL6_ACX_CLIENT_CONTRACT = Object.freeze({
  confirmationHeader: 'X-Action-Confirmed',
  acceptedConfirmationHeaderValues: ['1', 'true', 'yes', 'confirmed'] as const,
  rejectedConfirmationHeaderValues: ['0', 'false', 'no'] as const,
  confirmationBodyField: '_confirm',
  reauthHeader: 'X-Reauth-Password',
  reauthBodyField: '_reauth_password',
  idempotencyHeader: 'Idempotency-Key',
  idempotencyBodyField: '_idempotency_key',
  idempotencyRequiredForManualStaffMutations: true,
  missingConfirmationErrorCode: 'CONFIRMATION_REQUIRED',
  missingConfirmationHttpStatus: 428,
  missingIdempotencyErrorCode: 'IDEMPOTENCY_KEY_REQUIRED',
  missingIdempotencyHttpStatus: 428,
  idempotencyConflictErrorCode: 'IDEMPOTENCY_KEY_REUSE_CONFLICT',
  continuityBlockedErrorCode: 'EXAM_CONTINUITY_BLOCKED',
});

export interface ExamContinuityStatus {
  continuityState: ExamContinuityState;
  disruptiveOpsBlocked: boolean;
  activeInProgressAttempts: number;
  openOfficialSessions: number;
  recentActiveHeartbeats: number;
  periodId: string | null;
  serverNow: string;
}

export interface AcxMutationContext {
  actionName: string;
  targetResource: string;
  targetId?: string;
  affectedCount: number;
  confirmedExplicitly: boolean;
  reauthVerified: boolean;
  continuityState: ExamContinuityState;
  idempotencyKeyHash?: string;
  requestFingerprintHash?: string;
}

export interface AcxPolicy {
  actionName: string;
  executionClass?: AcxExecutionClass;
  requiresConfirmationForStaff: boolean;
  requiresReauth: boolean;
  blockedDuringActiveExam: boolean;
  /** SL5: evaluate (never block on) Exam Continuity inside the transaction and record the real state in the audit. */
  recordContinuityState?: boolean;
}

export interface PreparedAcxGuard {
  actionName: string;
  executionClass: AcxExecutionClass;
  requiresConfirmationForStaff: boolean;
  requiresReauth: boolean;
  blockedDuringActiveExam: boolean;
  recordContinuityState?: boolean;
  targetId?: string;
  affectedCount: number;
  confirmedExplicitly: boolean;
  reauthVerified: boolean;
  idempotencyKeyHash?: string;
  requestFingerprintHash?: string;
}

export interface AcxTxQueryRunner {
  query: <R extends Record<string, unknown>>(
    sql: string,
    values?: unknown[]
  ) => Promise<{ rows: R[]; rowCount?: number | null }>;
}

const HEADER_CONFIRM_TRUE = new Set(['1', 'true', 'yes', 'confirmed']);
const HEADER_CONFIRM_FALSE = new Set(['0', 'false', 'no']);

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

function readSingleHeader(request: FastifyRequest, headerName: string): string | undefined {
  const val = request.headers[headerName.toLowerCase()];
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(val) && typeof val[0] === 'string') {
    const trimmed = val[0].trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function parseContinuityStatusPayload(raw: Record<string, unknown>): ExamContinuityStatus {
  const stateStr = String(raw.continuity_state ?? '').toUpperCase();
  const continuityState: ExamContinuityState =
    stateStr === 'ACTIVE' ? 'ACTIVE' : stateStr === 'INACTIVE' ? 'INACTIVE' : 'UNKNOWN';

  if (continuityState === 'INACTIVE' && (
    raw.disruptive_ops_blocked !== false
    || raw.active_in_progress_attempts !== 0
    || raw.open_official_sessions !== 0
    || raw.recent_active_heartbeats !== 0
    || typeof raw.server_now !== 'string'
    || !Number.isFinite(Date.parse(raw.server_now))
  )) {
    return unknownContinuityStatus();
  }

  return {
    continuityState,
    disruptiveOpsBlocked: continuityState !== 'INACTIVE',
    activeInProgressAttempts: Number(raw.active_in_progress_attempts ?? 0) || 0,
    openOfficialSessions: Number(raw.open_official_sessions ?? 0) || 0,
    recentActiveHeartbeats: Number(raw.recent_active_heartbeats ?? 0) || 0,
    periodId: typeof raw.period_id === 'string' ? raw.period_id : null,
    serverNow: typeof raw.server_now === 'string' ? raw.server_now : new Date().toISOString(),
  };
}

function unknownContinuityStatus(): ExamContinuityStatus {
  return {
    continuityState: 'UNKNOWN',
    disruptiveOpsBlocked: true,
    activeInProgressAttempts: 0,
    openOfficialSessions: 0,
    recentActiveHeartbeats: 0,
    periodId: null,
    serverNow: new Date().toISOString(),
  };
}

function throwIfDisruptiveBlocked(status: ExamContinuityStatus): void {
  if (status.disruptiveOpsBlocked || status.continuityState !== 'INACTIVE') {
    throw new GatewayError(
      'EXAM_CONTINUITY_BLOCKED',
      409,
      status.continuityState === 'ACTIVE'
        ? `Operasi disruptif ditolak karena ujian resmi sedang berlangsung (${status.activeInProgressAttempts} peserta aktif, ${status.openOfficialSessions} sesi terbuka).`
        : 'Operasi disruptif ditolak karena status kontinuitas ujian tidak dapat dipastikan (UNKNOWN fail-closed).',
      {
        details: {
          continuityState: status.continuityState,
          disruptiveOpsBlocked: true,
          activeInProgressAttempts: status.activeInProgressAttempts,
          openOfficialSessions: status.openOfficialSessions,
        },
      }
    );
  }
}

/**
 * Queries server-authoritative exam continuity state (`ACTIVE` vs `INACTIVE` vs `UNKNOWN`).
 * CRITICAL INVARIANT (`EC-01..04`): `UNKNOWN` MUST NEVER be treated as `INACTIVE`; any DB error,
 * timeout, or malformed payload fails closed to `continuityState: 'UNKNOWN'` with `disruptiveOpsBlocked: true`.
 */
export async function checkExamContinuityState(
  pool: AuthDbPool,
  authCtx: ExamContinuityCallerContext,
  periodId?: string
): Promise<ExamContinuityStatus> {
  const callerRole = 'session' in authCtx ? authCtx.session.role : authCtx.claimedRole;
  if (!['ADMIN', 'PENGAWAS', 'GURU'].includes(callerRole)) {
    return unknownContinuityStatus();
  }

  try {
    const raw = await withVerifiedSessionDbContext<Record<string, unknown>>(
      pool,
      authCtx.claimContext,
      async (tx) => {
        const res = await tx.query<{ status: Record<string, unknown> }>(
          `SELECT public.rpc_get_exam_continuity_status($1) AS status;`,
          [periodId ?? null]
        );
        return res.rows[0]?.status ?? {};
      },
      {
        requiredRoles: ['ADMIN', 'PENGAWAS', 'GURU'],
        allowMustChangePassword: false,
        statementTimeoutMs: 5_000,
      }
    );

    return parseContinuityStatusPayload(raw);
  } catch (err) {
    if (err instanceof AuthServiceError || err instanceof GatewayError) {
      throw err;
    }
    return unknownContinuityStatus();
  }
}

export async function checkExamContinuityStateInTx(
  tx: AcxTxQueryRunner,
  periodId?: string
): Promise<ExamContinuityStatus> {
  // Use SAVEPOINT inside the open mutation transaction so any PG error does not poison the tx with 25P02
  await tx.query('SAVEPOINT sl4_acx_ec_check');
  try {
    const res = await tx.query<{ status: Record<string, unknown> }>(
      `SELECT public.rpc_get_exam_continuity_status($1) AS status;`,
      [periodId ?? null]
    );
    await tx.query('RELEASE SAVEPOINT sl4_acx_ec_check');
    return parseContinuityStatusPayload(res.rows[0]?.status ?? {});
  } catch {
    await tx.query('ROLLBACK TO SAVEPOINT sl4_acx_ec_check').catch(() => undefined);
    await tx.query('RELEASE SAVEPOINT sl4_acx_ec_check').catch(() => undefined);
    return unknownContinuityStatus();
  }
}

async function lockDisruptiveMaintenanceInTx(
  tx: AcxTxQueryRunner,
  maintenanceFenceId?: string
): Promise<ExamContinuityStatus> {
  try {
    const result = await tx.query<{ status: Record<string, unknown> }>(
      'SELECT public.rpc_lock_exam_maintenance($1::uuid) AS status;',
      [maintenanceFenceId ?? null]
    );
    return parseContinuityStatusPayload(result.rows[0]?.status ?? {});
  } catch {
    // The calling transaction rolls back. A missing lock, failed query or missing migration never authorizes writes.
    return unknownContinuityStatus();
  }
}

export async function withDurableMediaMaintenanceFence<T>(
  pool: AuthDbPool,
  authCtx: AuthenticatedContext,
  run: (fenceId: string, verifyBudget: () => void) => Promise<T>
): Promise<T> {
  const started = performance.now();
  const claims = { ...authCtx.claimContext, lockForMutation: true };
  const options = { requiredRoles: ['ADMIN'] as AuthenticatedContext['session']['role'][], statementTimeoutMs: 5_000 };
  const fence = await withVerifiedSessionDbContext(pool, claims, async (tx) => {
    const result = await tx.query<{ fence: string }>('SELECT public.rpc_begin_media_maintenance_fence() AS fence;');
    const id = result.rows[0]?.fence;
    if (typeof id !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) {
      throw new GatewayError('EXAM_CONTINUITY_BLOCKED', 409, 'Pengunci pemeliharaan tidak dapat dikonfirmasi.');
    }
    return id;
  }, options);

  // Keep the committed fence if a worker fails, loses its connection, or exhausts the verified quiet window.
  const verifyBudget = () => {
    if (performance.now() - started >= 90_000) {
      throw new GatewayError('EXAM_CONTINUITY_BLOCKED', 409, 'Batas waktu pemeliharaan tercapai. Status perlu diperiksa panitia.');
    }
  };
  const result = await run(fence, verifyBudget);
  await withVerifiedSessionDbContext(pool, claims, async (tx) => {
    const finished = await tx.query<{ finished: boolean }>(
      'SELECT public.rpc_finish_media_maintenance_fence($1::uuid) AS finished;', [fence]
    );
    if (finished.rows[0]?.finished !== true) {
      throw new GatewayError('EXAM_CONTINUITY_BLOCKED', 409, 'Penyelesaian pemeliharaan belum dapat dikonfirmasi.');
    }
  }, options);
  return result;
}

export interface RecoveredMediaMaintenanceFenceInfo {
  alreadyClear: boolean;
  mode?: 'SAME_SESSION_RESUME' | 'REVOKED_SESSION_TAKEOVER';
  previousFenceId?: string;
  activeFenceId?: string;
  previousActorUserId?: string;
  previousActorSessionId?: string;
}

export async function withRecoveredMediaMaintenanceFence<T>(
  pool: AuthDbPool,
  authCtx: AuthenticatedContext,
  opts: { expectedFenceId: string; reason: string; allowTakeover: boolean },
  run: (recovery: RecoveredMediaMaintenanceFenceInfo, verifyBudget: () => void) => Promise<T>
): Promise<T> {
  const started = performance.now();
  const claims = { ...authCtx.claimContext, lockForMutation: true };
  const options = { requiredRoles: ['ADMIN'] as AuthenticatedContext['session']['role'][], statementTimeoutMs: 5_000 };
  const rec = await withVerifiedSessionDbContext(pool, claims, async (tx) => {
    const res = await tx.query<{ recovery: Record<string, unknown> }>(
      'SELECT public.rpc_recover_media_maintenance_fence($1::uuid, $2::text, $3::boolean) AS recovery;',
      [opts.expectedFenceId, opts.reason, opts.allowTakeover]
    );
    return res.rows[0]?.recovery ?? {};
  }, options);

  const verifyBudget = () => {
    if (performance.now() - started >= 90_000) {
      throw new GatewayError('EXAM_CONTINUITY_BLOCKED', 409, 'Batas waktu pemeliharaan tercapai. Status perlu diperiksa panitia.');
    }
  };

  if (rec.already_clear === true) {
    return run({ alreadyClear: true }, verifyBudget);
  }

  const activeFenceId = rec.active_fence_id;
  if (
    rec.recovered !== true ||
    typeof activeFenceId !== 'string' ||
    !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(activeFenceId)
  ) {
    throw new GatewayError('EXAM_CONTINUITY_BLOCKED', 409, 'Pemulihan pengunci pemeliharaan tidak dapat dikonfirmasi.');
  }

  const info: RecoveredMediaMaintenanceFenceInfo = {
    alreadyClear: false,
    mode: rec.mode === 'SAME_SESSION_RESUME' ? 'SAME_SESSION_RESUME' : 'REVOKED_SESSION_TAKEOVER',
    activeFenceId,
    ...(typeof rec.previous_fence_id === 'string' ? { previousFenceId: rec.previous_fence_id } : {}),
    ...(typeof rec.previous_actor_user_id === 'string' ? { previousActorUserId: rec.previous_actor_user_id } : {}),
    ...(typeof rec.previous_actor_session_id === 'string'
      ? { previousActorSessionId: rec.previous_actor_session_id }
      : {}),
  };

  const result = await run(info, verifyBudget);
  await withVerifiedSessionDbContext(pool, claims, async (tx) => {
    const finished = await tx.query<{ finished: boolean }>(
      'SELECT public.rpc_finish_media_maintenance_fence($1::uuid) AS finished;',
      [activeFenceId]
    );
    if (finished.rows[0]?.finished !== true) {
      throw new GatewayError('EXAM_CONTINUITY_BLOCKED', 409, 'Penyelesaian pemeliharaan pascapemulihan belum dapat dikonfirmasi.');
    }
  }, options);
  return result;
}

export async function assertDisruptiveOpAllowed(
  pool: AuthDbPool,
  authCtx: AuthenticatedContext
): Promise<ExamContinuityStatus> {
  const status = await checkExamContinuityState(pool, authCtx);
  throwIfDisruptiveBlocked(status);
  return status;
}

export async function prepareStaffAcxMutation(args: {
  request: FastifyRequest;
  authCtx: AuthenticatedContext;
  authService: AuthService;
  policy: AcxPolicy;
  canonicalPayload: unknown;
  targetId?: string;
  affectedCount?: number;
  bodyConfirmFlag?: unknown;
  bodyReauthPassword?: unknown;
  bodyIdempotencyKey?: unknown;
}): Promise<PreparedAcxGuard> {
  const { request, authCtx, authService, policy } = args;
  const isStaffRole = ['ADMIN', 'GURU', 'PENGAWAS'].includes(authCtx.session.role);
  const executionClass: AcxExecutionClass = policy.executionClass ?? 'MANUAL_STAFF_OPERATION';

  const confirmHdr = readSingleHeader(request, 'x-action-confirmed')?.toLowerCase();
  const explicitlyDenied =
    args.bodyConfirmFlag === false ||
    (confirmHdr !== undefined && HEADER_CONFIRM_FALSE.has(confirmHdr));

  if (explicitlyDenied) {
    throw new GatewayError(
      'CONFIRMATION_REQUIRED',
      428,
      'Tindakan operasional dibatalkan atau belum mendapat konfirmasi eksplisit (ACX).'
    );
  }

  const explicitlyConfirmed =
    args.bodyConfirmFlag === true ||
    (confirmHdr !== undefined && HEADER_CONFIRM_TRUE.has(confirmHdr));

  const mustRequireConfirmation =
    isStaffRole &&
    executionClass === 'MANUAL_STAFF_OPERATION' &&
    (policy.requiresConfirmationForStaff || policy.requiresReauth);

  if (mustRequireConfirmation && !explicitlyConfirmed) {
    throw new GatewayError(
      'CONFIRMATION_REQUIRED',
      428,
      policy.requiresReauth
        ? `Tindakan berisiko tinggi "${policy.actionName}" memerlukan konfirmasi dampak eksplisit dan verifikasi ulang kata sandi (ACX).`
        : `Tindakan operasional "${policy.actionName}" memerlukan konfirmasi eksplisit (${SL6_ACX_CLIENT_CONTRACT.confirmationHeader}: true atau _confirm: true).`,
      {
        details: {
          requiresConfirmation: true,
          actionName: policy.actionName,
          requiresReauth: policy.requiresReauth,
        },
      }
    );
  }

  // Truthful audit value only — never fabricate confirmed_explicitly = true
  const confirmedExplicitly = explicitlyConfirmed;

  const rawIdemKey =
    typeof args.bodyIdempotencyKey === 'string' && args.bodyIdempotencyKey.trim()
      ? args.bodyIdempotencyKey.trim()
      : readSingleHeader(request, 'idempotency-key');

  const mustRequireIdempotency =
    isStaffRole && executionClass === 'MANUAL_STAFF_OPERATION';

  if (mustRequireIdempotency && !rawIdemKey) {
    throw new GatewayError(
      'IDEMPOTENCY_KEY_REQUIRED',
      428,
      `Mutasi staf "${policy.actionName}" wajib menyertakan kunci idempotensi (${SL6_ACX_CLIENT_CONTRACT.idempotencyHeader} atau ${SL6_ACX_CLIENT_CONTRACT.idempotencyBodyField}) untuk jaminan atomik.`,
      { details: { requiresIdempotencyKey: true, actionName: policy.actionName } }
    );
  }

  let reauthVerified = false;
  if (policy.requiresReauth && isStaffRole) {
    const hdrReauth = readSingleHeader(request, 'x-reauth-password');
    const pw =
      typeof args.bodyReauthPassword === 'string' && args.bodyReauthPassword.length > 0
        ? args.bodyReauthPassword
        : hdrReauth;
    reauthVerified = await authService.verifyReauthOrFreshWindow(authCtx, pw);
  }

  let idempotencyKeyHash: string | undefined;
  let requestFingerprintHash: string | undefined;

  if (rawIdemKey) {
    if (rawIdemKey.length > 128) {
      throw new GatewayError('INPUT_INVALID', 400, 'Header Idempotency-Key melebihi batas 128 karakter.');
    }
    idempotencyKeyHash = sha256Hex(`${authCtx.session.userId}:${authCtx.session.sessionId}:${policy.actionName}:${rawIdemKey}`);
    requestFingerprintHash = sha256Hex(
      `${policy.actionName}:${stableCanonicalJson(args.canonicalPayload)}`
    );
  }

  return {
    actionName: policy.actionName,
    executionClass,
    requiresConfirmationForStaff: policy.requiresConfirmationForStaff,
    requiresReauth: policy.requiresReauth,
    blockedDuringActiveExam: policy.blockedDuringActiveExam,
    ...(policy.recordContinuityState ? { recordContinuityState: true } : {}),
    ...(args.targetId !== undefined ? { targetId: args.targetId } : {}),
    affectedCount: args.affectedCount ?? 1,
    confirmedExplicitly,
    reauthVerified,
    ...(idempotencyKeyHash !== undefined ? { idempotencyKeyHash } : {}),
    ...(requestFingerprintHash !== undefined ? { requestFingerprintHash } : {}),
  };
}

export async function executeStaffAcxInTransaction<T>(args: {
  pool: AuthDbPool;
  authCtx: AuthenticatedContext;
  guard: PreparedAcxGuard;
  targetResource: string;
  requiredRoles: readonly ('ADMIN' | 'GURU' | 'PENGAWAS' | 'SISWA')[];
  allowMustChangePassword?: boolean;
  statementTimeoutMs?: number;
  executeMutation: (tx: AcxTxQueryRunner) => Promise<{
    result: T;
    auditSummary: Record<string, unknown>;
    responseStatusForIdem?: number;
  }>;
  maintenanceFenceId?: string;
}): Promise<
  | { idempotentReplay: true; cachedResponseSummary: Record<string, unknown> }
  | { idempotentReplay: false; result: T }
> {
  const { pool, authCtx, guard, targetResource } = args;

  if (
    guard.executionClass === 'MANUAL_STAFF_OPERATION' &&
    (!guard.idempotencyKeyHash || !guard.requestFingerprintHash)
  ) {
    throw new GatewayError(
      'IDEMPOTENCY_KEY_REQUIRED',
      428,
      `Mutasi staf "${guard.actionName}" wajib terikat pada Idempotency-Key sebelum membuka transaksi.`,
      { details: { requiresIdempotencyKey: true, actionName: guard.actionName } }
    );
  }

  return withVerifiedSessionDbContext(
    pool,
    { ...authCtx.claimContext, lockForMutation: true },
    async (tx) => {
      if (guard.idempotencyKeyHash && guard.requestFingerprintHash) {
        const claimRes = await tx.query<{ res: Record<string, unknown> }>(
          `SELECT public.rpc_claim_operational_action_idempotency($1, $2, $3) AS res;`,
          [guard.actionName, guard.idempotencyKeyHash, guard.requestFingerprintHash]
        );
        const claim = claimRes.rows[0]?.res ?? {};
        if (claim.conflict === true) {
          const code = typeof claim.code === 'string' ? claim.code : 'IDEMPOTENCY_KEY_REUSE_CONFLICT';
          throw new GatewayError(
            code === 'INPUT_INVALID' ? 'INPUT_INVALID' : 'IDEMPOTENCY_KEY_REUSE_CONFLICT',
            409,
            code === 'IDEMPOTENCY_RESERVATION_IN_PROGRESS'
              ? 'Permintaan dengan Idempotency-Key yang sama masih diproses.'
              : 'Idempotency-Key sudah pernah digunakan untuk payload yang berbeda.'
          );
        }
        if (claim.replay === true) {
          return {
            idempotentReplay: true as const,
            cachedResponseSummary:
              claim.response_summary && typeof claim.response_summary === 'object'
                ? (claim.response_summary as Record<string, unknown>)
                : {},
          };
        }
      }

      // SL5 F33: the audit always records the VERIFIED continuity state (ACTIVE / INACTIVE) or UNKNOWN when it cannot be
      // determined — never a default. Disruptive operations still fail closed on anything but a verified INACTIVE.
      // `recordContinuityState` is retained for explicit documentation at call sites (it no longer changes behaviour).
      const ecStatus = guard.blockedDuringActiveExam
        ? await lockDisruptiveMaintenanceInTx(tx, args.maintenanceFenceId)
        : await checkExamContinuityStateInTx(tx);
      if (guard.blockedDuringActiveExam) {
        throwIfDisruptiveBlocked(ecStatus);
      }
      const continuityState: ExamContinuityState = ecStatus.continuityState;

      const outcome = await args.executeMutation(tx);

      const acxContext: AcxMutationContext = {
        actionName: guard.actionName,
        targetResource,
        ...(guard.targetId !== undefined ? { targetId: guard.targetId } : {}),
        affectedCount: guard.affectedCount,
        confirmedExplicitly: guard.confirmedExplicitly,
        reauthVerified: guard.reauthVerified,
        continuityState,
        ...(guard.idempotencyKeyHash !== undefined ? { idempotencyKeyHash: guard.idempotencyKeyHash } : {}),
        ...(guard.requestFingerprintHash !== undefined
          ? { requestFingerprintHash: guard.requestFingerprintHash }
          : {}),
      };

      await recordVerifiedStaffAudit(tx, authCtx, acxContext, targetResource, outcome.auditSummary);

      if (guard.idempotencyKeyHash && guard.requestFingerprintHash) {
        await tx.query(
          `SELECT public.rpc_finalize_operational_action_idempotency($1, $2, $3, $4, $5::jsonb) AS res;`,
          [
            guard.actionName,
            guard.idempotencyKeyHash,
            guard.requestFingerprintHash,
            outcome.responseStatusForIdem ?? 200,
            JSON.stringify(outcome.auditSummary),
          ]
        );
      }

      return {
        idempotentReplay: false as const,
        result: outcome.result,
      };
    },
    {
      requiredRoles: [...args.requiredRoles],
      ...(args.allowMustChangePassword !== undefined
        ? { allowMustChangePassword: args.allowMustChangePassword }
        : {}),
      ...(args.statementTimeoutMs !== undefined
        ? { statementTimeoutMs: args.statementTimeoutMs }
        : {}),
    }
  );
}

export async function recordVerifiedStaffAudit(
  tx: AcxTxQueryRunner,
  authCtx: AuthenticatedContext,
  acx: AcxMutationContext,
  targetResource: string,
  responseSummary: Record<string, unknown>
): Promise<void> {
  if (!['ADMIN', 'GURU', 'PENGAWAS'].includes(authCtx.session.role)) {
    return;
  }
  await tx.query(
    `SELECT public.rpc_record_operational_action_audit($1, $2, $3, $4, $5, $6, $7, $8, $9, 'VERIFIED_COMMITTED', $10::jsonb);`,
    [
      acx.actionName,
      targetResource,
      acx.targetId ?? null,
      Math.max(0, Math.floor(acx.affectedCount)),
      acx.confirmedExplicitly,
      acx.reauthVerified,
      acx.continuityState,
      acx.idempotencyKeyHash ?? null,
      acx.requestFingerprintHash ?? null,
      JSON.stringify(responseSummary),
    ]
  );
}

