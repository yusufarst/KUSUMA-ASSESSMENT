import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withVerifiedSessionDbContext } from '../auth/internalAuthDb.js';
import type { AuthService } from '../auth/service.js';
import { AuthServiceError, type ApprovedAppRole, type AuthDbPool } from '../auth/types.js';
import type { ServerConfig } from '../config/env.js';
import {
  checkExamContinuityState,
  executeStaffAcxInTransaction,
  prepareStaffAcxMutation,
  type ExamContinuityCallerContext,
} from '../gateway/acxGuard.js';
import { GatewayError, mapPgErrorToGatewayReply, throwIfExamPayloadRejected } from '../gateway/errors.js';
import { canonicalAnswerArraySchema } from '../gateway/rpcRegistry.js';
import {
  assertOfficialEnvironmentRequest,
  authenticateGatewayCaller,
  authenticateOfficialGatewayClaimsOnly,
} from '../simulation/routes.js';

export interface ExamRoutesDeps {
  readonly config: ServerConfig;
  readonly pool: AuthDbPool;
  readonly authService: AuthService;
}

/**
 * Invasive surveillance payloads (`AC-03` & `DI-02`) forbidden by both policy and backend validation.
 * The backend accepts only bounded integrity/telemetry signals without raw camera, audio,
 * screenshots, keystrokes, app inventories, GPS, or personal device data.
 */
export const INVASIVE_SURVEILLANCE_KEYS: ReadonlySet<string> = new Set([
  'camera',
  'camera_frame',
  'camera_snapshot',
  'camera_stream',
  'webcam_stream',
  'getusermedia_video',
  'microphone',
  'microphone_audio',
  'audio_stream',
  'getusermedia_audio',
  'screenshot_data',
  'screen_capture',
  'screen_recording',
  'continuous_screen_capture',
  'installed_apps_list',
  'keystrokes_raw',
  'biometric',
  'biometric_template',
  'face_recognition',
  'facial_embedding',
  'gps_coordinates',
  'contacts_list',
  'sms_messages',
  'call_logs',
  'private_files',
  'personal_files',
  'file_scan',
  'mdm_device_owner',
]);

export function assertNoInvasiveSurveillancePayload(value: unknown, depth = 0): void {
  if (depth > 5 || value === null || typeof value !== 'object') {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoInvasiveSurveillancePayload(item, depth + 1);
    }
    return;
  }
  for (const [rawKey, rawVal] of Object.entries(value as Record<string, unknown>)) {
    const normalized = rawKey.trim().toLowerCase();
    if (
      INVASIVE_SURVEILLANCE_KEYS.has(normalized) &&
      rawVal !== undefined &&
      rawVal !== null &&
      rawVal !== false
    ) {
      throw new GatewayError(
        'INVASIVE_SURVEILLANCE_FORBIDDEN',
        400,
        `Sinyal pengawasan invasif "${rawKey}" dilarang mutlak oleh kebijakan AC-03/DI-02 MlatiGrade.`
      );
    }
    assertNoInvasiveSurveillancePayload(rawVal, depth + 1);
  }
}

const integrityEventSchema = z
  .object({
    attempt_id: z.string().trim().uuid(),
    event_uuid: z.string().trim().uuid(),
    event_category: z.string().trim().min(1).max(64),
    signal_code: z.string().trim().min(1).max(128),
    client_type: z.string().trim().min(1).max(64).optional(),
    device_id: z.string().trim().max(128).nullable().optional(),
    signals: z.record(z.string().max(64), z.unknown()).optional(),
    grace_seconds: z.number().int().min(5).max(60).optional(),
    final_answers: canonicalAnswerArraySchema.optional(),
    expected_reset_count: z.number().int().min(0).max(1_000_000).nullable().optional(),
    expected_answer_reset_at: z.string().max(64).nullable().optional(),
    continuity_nonce: z.string().max(128).nullable().optional(),
    operation_id: z.string().trim().uuid().nullable().optional(),
    writer_lease_epoch: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
  })
  .strict();

const reconcileAnswersSchema = z
  .object({
    attempt_id: z.string().trim().uuid(),
    answers: canonicalAnswerArraySchema,
    continuity_nonce: z.string().max(128).nullable().optional(),
    expected_answer_reset_at: z.string().max(64).nullable().optional(),
    expected_reset_count: z.number().int().min(0).max(1_000_000).nullable().optional(),
    recovery_grant_id: z.string().trim().uuid().nullable().optional(),
    operation_id: z.string().trim().uuid().nullable().optional(),
  })
  .strict();

const redeemProctorTokenSchema = z
  .object({
    attempt_id: z.string().trim().uuid(),
    token_code: z.string().trim().min(1).max(16),
    new_continuity_nonce: z.string().max(128).nullable().optional(),
  })
  .strict();

function assertAllowedExamRole(role: ApprovedAppRole, allowed: readonly ApprovedAppRole[], opName: string): void {
  if (!allowed.includes(role)) {
    throw new GatewayError(
      'FORBIDDEN_ROLE',
      403,
      `Peran ${role} tidak diizinkan mengakses ${opName}.`
    );
  }
}

export function registerExamRoutes(app: FastifyInstance, deps: ExamRoutesDeps): void {
  const { config, pool, authService } = deps;

  // 1. Server-authoritative Exam Integrity & Device Integrity (`AC` + `DI`) Event Endpoint
  app.post('/api/exam/integrity/events', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      // Authenticate caller BEFORE parsing/validating body so unauthenticated calls return 401
      const claimOnly = authenticateOfficialGatewayClaimsOnly(request, authService, config, { lockForMutation: true });
      let verifiedAuthCtx: Awaited<ReturnType<typeof authenticateGatewayCaller>> | null = null;
      if (!claimOnly) {
        verifiedAuthCtx = await authenticateGatewayCaller(request, authService, config, {
          allowMustChangePassword: false,
        });
        assertOfficialEnvironmentRequest(request, verifiedAuthCtx);
        assertAllowedExamRole(verifiedAuthCtx.session.role, ['SISWA', 'PENGAWAS', 'ADMIN'], '/api/exam/integrity/events');
      }

      const parsed = integrityEventSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        throw new GatewayError('INPUT_INVALID', 400, 'Payload event integritas ujian tidak valid.', {
          details: { issues: parsed.error.issues.slice(0, 5) },
        });
      }

      const d = parsed.data;
      const signals = d.signals ?? {};
      assertNoInvasiveSurveillancePayload(signals);

      const rpcSql = `SELECT public.rpc_record_exam_integrity_event($1::uuid, $2::uuid, $3::text, $4::text, $5::text, $6::text, $7::jsonb, $8::int, $9::jsonb, $10::int, $11::timestamptz, $12::text, $13::uuid, $14::bigint) AS result;`;
      const rpcValues = [
        d.attempt_id,
        d.event_uuid,
        d.event_category,
        d.signal_code,
        d.client_type ?? 'WEB_BROWSER',
        d.device_id ?? null,
        JSON.stringify(signals),
        d.grace_seconds ?? 25,
        JSON.stringify(d.final_answers ?? []),
        d.expected_reset_count ?? null,
        d.expected_answer_reset_at ?? null,
        d.continuity_nonce ?? null,
        d.operation_id ?? null,
        d.writer_lease_epoch ?? null,
      ];

      let result: Record<string, unknown>;
      if (claimOnly && claimOnly.claims.app_role === 'SISWA') {
        // FD-PERF-01: Single-TX verified execution for student integrity events; rollback atomically if rejected (F10).
        result = await withVerifiedSessionDbContext<Record<string, unknown>>(
          pool,
          { ...claimOnly.claimContext, lockForMutation: true },
          async (tx) => {
            const r = await tx.query<{ result: Record<string, unknown> }>(rpcSql, rpcValues);
            const out = r.rows[0]?.result ?? {};
            throwIfExamPayloadRejected(out, 'Kejadian integritas ujian ditolak oleh validasi mesin ujian.');
            return out;
          },
          {
            requiredRoles: ['SISWA'],
            statementTimeoutMs: 10_000,
          }
        );
      } else {
        const authCtx =
          verifiedAuthCtx ??
          (await (async () => {
            const ctx = await authenticateGatewayCaller(request, authService, config, {
              allowMustChangePassword: false,
            });
            assertOfficialEnvironmentRequest(request, ctx);
            assertAllowedExamRole(ctx.session.role, ['SISWA', 'PENGAWAS', 'ADMIN'], '/api/exam/integrity/events');
            return ctx;
          })());

        const isStaff = ['ADMIN', 'PENGAWAS', 'GURU'].includes(authCtx.session.role);
        if (isStaff) {
          const guard = await prepareStaffAcxMutation({
            request,
            authCtx,
            authService,
            policy: {
              actionName: 'RECORD_EXAM_INTEGRITY_EVENT',
              requiresConfirmationForStaff: true,
              requiresReauth: false,
              blockedDuringActiveExam: false,
            },
            canonicalPayload: d,
            targetId: d.attempt_id,
            affectedCount: 1,
          });
          const txExec = await executeStaffAcxInTransaction<Record<string, unknown>>({
            pool,
            authCtx,
            guard,
            targetResource: '/api/exam/integrity/events',
            requiredRoles: ['SISWA', 'PENGAWAS', 'ADMIN'],
            statementTimeoutMs: 10_000,
            executeMutation: async (tx) => {
              const r = await tx.query<{ result: Record<string, unknown> }>(rpcSql, rpcValues);
              const out = r.rows[0]?.result ?? {};
              throwIfExamPayloadRejected(out, 'Kejadian integritas ujian ditolak oleh validasi mesin ujian.');
              return {
                result: out,
                auditSummary: {
                  attempt_id: d.attempt_id,
                  event_uuid: d.event_uuid,
                  server_verdict: out.server_verdict ?? null,
                  penalty_applied: out.penalty_applied ?? false,
                },
                responseStatusForIdem: 200,
              };
            },
          });
          if (txExec.idempotentReplay) {
            return reply.code(200).send({
              ...txExec.cachedResponseSummary,
              idempotentReplay: true,
            });
          }
          result = txExec.result;
        } else {
          result = await withVerifiedSessionDbContext<Record<string, unknown>>(
            pool,
            { ...authCtx.claimContext, lockForMutation: true },
            async (tx) => {
              const r = await tx.query<{ result: Record<string, unknown> }>(rpcSql, rpcValues);
              const out = r.rows[0]?.result ?? {};
              throwIfExamPayloadRejected(out, 'Kejadian integritas ujian ditolak oleh validasi mesin ujian.');
              return out;
            },
            {
              requiredRoles: ['SISWA', 'PENGAWAS', 'ADMIN'],
              statementTimeoutMs: 10_000,
            }
          );
        }
      }

      return reply.code(200).send(result);
    } catch (err) {
      return mapPgErrorToGatewayReply(err, reply, request.id);
    }
  });

  // 2. Supervised Draft Reconcile Endpoint (Student Owner + Transfer/Reset Fenced Only)
  app.post('/api/exam/continuity/reconcile-answers', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const claimOnly = authenticateOfficialGatewayClaimsOnly(request, authService, config, { lockForMutation: true });
      let claimContext = claimOnly?.claimContext;
      if (claimOnly) {
        assertAllowedExamRole(claimOnly.claims.app_role, ['SISWA'], '/api/exam/continuity/reconcile-answers');
      } else {
        const authCtx = await authenticateGatewayCaller(request, authService, config, {
          allowMustChangePassword: false,
        });
        assertOfficialEnvironmentRequest(request, authCtx);
        assertAllowedExamRole(authCtx.session.role, ['SISWA'], '/api/exam/continuity/reconcile-answers');
        claimContext = { ...authCtx.claimContext, lockForMutation: true };
      }

      const parsed = reconcileAnswersSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        throw new GatewayError('INPUT_INVALID', 400, 'Payload rekonsiliasi jawaban tidak valid.', {
          details: { issues: parsed.error.issues.slice(0, 5) },
        });
      }

      const d = parsed.data;
      const result = await withVerifiedSessionDbContext<Record<string, unknown>>(
        pool,
        claimContext!,
        async (tx) => {
          const r = await tx.query<{ result: Record<string, unknown> }>(
            `SELECT public.rpc_reconcile_supervised_answers($1::uuid, $2::jsonb, $3::text, $4::timestamptz, $5::int, $6::uuid, $7::uuid) AS result;`,
            [
              d.attempt_id,
              JSON.stringify(d.answers),
              d.continuity_nonce ?? null,
              d.expected_answer_reset_at ?? null,
              d.expected_reset_count ?? null,
              d.recovery_grant_id ?? null,
              d.operation_id ?? null,
            ]
          );
          const out = r.rows[0]?.result ?? {};
          throwIfExamPayloadRejected(out, 'Rekonsiliasi jawaban ditolak oleh pagar integritas ujian.');
          return out;
        },
        {
          requiredRoles: ['SISWA'],
          statementTimeoutMs: 10_000,
        }
      );

      return reply.code(200).send(result);
    } catch (err) {
      return mapPgErrorToGatewayReply(err, reply, request.id);
    }
  });

  // 3. Server-Authoritative Exam Continuity Status Endpoint (`ACTIVE` / `INACTIVE` / `UNKNOWN`)
  app.get('/api/exam/continuity/status', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const claimOnly = authenticateOfficialGatewayClaimsOnly(request, authService, config);
      let callerCtx: ExamContinuityCallerContext;
      if (claimOnly) {
        assertAllowedExamRole(claimOnly.claims.app_role, ['ADMIN', 'PENGAWAS', 'GURU'], '/api/exam/continuity/status');
        callerCtx = {
          claimContext: claimOnly.claimContext,
          claimedRole: claimOnly.claims.app_role,
        };
      } else {
        const authCtx = await authenticateGatewayCaller(request, authService, config, {
          allowMustChangePassword: false,
        });
        assertOfficialEnvironmentRequest(request, authCtx);
        assertAllowedExamRole(authCtx.session.role, ['ADMIN', 'PENGAWAS', 'GURU'], '/api/exam/continuity/status');

        if (authCtx.session.mustChangePassword) {
          throw new AuthServiceError(
            'PASSWORD_CHANGE_REQUIRED',
            403,
            'Anda wajib mengganti kata sandi awal.'
          );
        }
        callerCtx = authCtx;
      }

      const query = (request.query as { period_id?: unknown } | undefined) ?? {};
      const periodId =
        typeof query.period_id === 'string' && query.period_id.trim().length > 0
          ? query.period_id.trim().slice(0, 128)
          : undefined;

      const status = await checkExamContinuityState(pool, callerCtx, periodId);
      return reply.code(200).send(status);
    } catch (err) {
      return mapPgErrorToGatewayReply(err, reply, request.id);
    }
  });

  // 4. Proctor Token Redemption Domain Endpoint (Max 5 Attempts Commit-Before-Error)
  app.post('/api/exam/proctor-token/redeem', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const claimOnly = authenticateOfficialGatewayClaimsOnly(request, authService, config, { lockForMutation: true });
      let claimContext = claimOnly?.claimContext;
      if (claimOnly) {
        assertAllowedExamRole(claimOnly.claims.app_role, ['SISWA'], '/api/exam/proctor-token/redeem');
      } else {
        const authCtx = await authenticateGatewayCaller(request, authService, config, {
          allowMustChangePassword: false,
        });
        assertOfficialEnvironmentRequest(request, authCtx);
        assertAllowedExamRole(authCtx.session.role, ['SISWA'], '/api/exam/proctor-token/redeem');
        claimContext = { ...authCtx.claimContext, lockForMutation: true };
      }

      const parsed = redeemProctorTokenSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        throw new GatewayError('INPUT_INVALID', 400, 'Payload penukaran kode pengawas tidak valid.', {
          details: { issues: parsed.error.issues.slice(0, 5) },
        });
      }

      const d = parsed.data;
      const result = await withVerifiedSessionDbContext<Record<string, unknown>>(
        pool,
        claimContext!,
        async (tx) => {
          const r = await tx.query<{ result: Record<string, unknown> }>(
            `SELECT public.rpc_redeem_proctor_token($1::uuid, $2::text, $3::text) AS result;`,
            [d.attempt_id, d.token_code, d.new_continuity_nonce ?? null]
          );
          return r.rows[0]?.result ?? {};
        },
        {
          requiredRoles: ['SISWA'],
          statementTimeoutMs: 8_000,
        }
      );

      if (result.redeemed === false) {
        const errorCode = String(result.error_code ?? 'TOKEN_INVALID');
        const statusCode = errorCode === 'TOKEN_ATTEMPTS_EXHAUSTED' ? 429 : 403;
        return reply.code(statusCode).send({
          error: errorCode,
          code: errorCode,
          message: String(result.message ?? 'Kode pembuka kunci tidak valid.'),
          ...result,
          requestId: request.id,
        });
      }

      return reply.code(200).send(result);
    } catch (err) {
      return mapPgErrorToGatewayReply(err, reply, request.id);
    }
  });
}
