import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuthService } from '../auth/service.js';
import type { AuthDbPool } from '../auth/types.js';
import type { ServerConfig } from '../config/env.js';
import { executeStaffAcxInTransaction, prepareStaffAcxMutation } from '../gateway/acxGuard.js';
import { GatewayError } from '../gateway/errors.js';
import { assertOfficialEnvironmentRequest, authenticateGatewayCaller, authenticateOfficialGatewayClaimsOnly } from '../simulation/routes.js';
import { callVerifiedJsonRpc, mapSl5Error, sendSl5Json, throwIfRpcRejected } from '../sl5/http.js';

/**
 * LCR — Live Correction & Revision (owner-approved requirement; backend capability delivered in SL5, UI in SL6).
 *   - Scope: ADMIN all subjects; GURU officially assigned subjects only (authoritative SQL capability).
 *   - Preview is read-only (cancelling has no side effects); commit is an ACX MANUAL_STAFF_OPERATION with explicit
 *     confirmation, reauthentication and Idempotency-Key, optimistic concurrency via `expected_content_sha256`.
 *   - Student answers are preserved (never remapped). F30: EVERY material revision (including answer-key-only)
 *     creates one NEUTRAL notice per affected IN_PROGRESS attempt; the kind of change is never disclosed to students.
 *   - Notices are durable: ACKNOWLEDGED ("Baik, saya mengerti") and DISMISSED (X) are distinct, idempotent by notice id
 *     and persist across refresh/reconnect; offline-queued resolutions are replay-safe.
 */
export const SL5_LCR_CLIENT_CONTRACT = Object.freeze({
  statePath: '/api/lcr/questions/state',
  previewPath: '/api/lcr/questions/preview',
  revisePath: '/api/lcr/questions/revise',
  reviseRequires: ['X-Action-Confirmed: true', 'Idempotency-Key', 'X-Reauth-Password'],
  conflictErrorCode: 'LCR_REVISION_CONFLICT',
  optionSemantics: ['TEXT_CORRECTED_SAME_MEANING', 'MEANING_CHANGED'],
  studentEvent: 'question_revised',
  staffEvent: 'question_revised_staff',
  studentNoticeTitle: 'Pembaruan soal',
  studentNoticeTemplateId: 'Terdapat pembaruan pada soal nomor {display_number}. Jawaban Anda tetap tersimpan.',
  noticesPath: '/api/lcr/attempts/:attemptId/notices',
  resolvePath: '/api/lcr/attempts/:attemptId/notices/resolve',
  acknowledgePath: '/api/lcr/notices/:noticeId/acknowledge',
  noticeResolutions: ['ACKNOWLEDGED', 'DISMISSED'],
  noticeStates: ['CREATED', 'RETRIEVED', 'ACKNOWLEDGED', 'DISMISSED'],
  answerKeyOnlyRevisionsNotify: true,
  studentPayloadForbiddenFields: ['change_kind', 'changed_parts', 'answer_key_changed', 'visible_parts_changed', 'option_changes', 'reason', 'content_sha256', 'kunci_jawaban', 'revision_no'],
});

const SEG = z.string().trim().regex(/^[A-Za-z0-9_-]{1,128}$/);
const SHA = z.string().trim().regex(/^[0-9a-fA-F]{64}$/);
const changesSchema = z
  .object({
    pertanyaan_html: z.string().max(200_000).optional(),
    opsi_a: z.string().max(50_000).optional(),
    opsi_b: z.string().max(50_000).optional(),
    opsi_c: z.string().max(50_000).optional(),
    opsi_d: z.string().max(50_000).optional(),
    opsi_e: z.string().max(50_000).optional(),
    kunci_jawaban: z.string().max(64).optional(),
    media_keys: z.array(z.string().max(512)).max(20).optional(),
  })
  .strict();
// zod v4: z.record(enum, ...) is EXHAUSTIVE (every letter required); declarations are per changed option only.
const semanticsSchema = z
  .partialRecord(z.enum(['A', 'B', 'C', 'D', 'E']), z.enum(['TEXT_CORRECTED_SAME_MEANING', 'MEANING_CHANGED']))
  .optional();
const previewSchema = z
  .object({
    paket_id: SEG,
    id_soal: SEG,
    expected_content_sha256: SHA,
    changes: changesSchema,
    option_semantics: semanticsSchema,
  })
  .strict();
const reviseSchema = z
  .object({
    paket_id: SEG,
    id_soal: SEG,
    expected_content_sha256: SHA,
    changes: changesSchema,
    option_semantics: semanticsSchema,
    reason: z.string().trim().min(3).max(500),
    _confirm: z.boolean().optional(),
    _idempotency_key: z.string().max(128).optional(),
    _reauth_password: z.string().max(256).optional(),
  })
  .strict();
const UUID = z.string().trim().uuid();
const resolveSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            notice_id: UUID,
            resolution: z.enum(['ACKNOWLEDGED', 'DISMISSED']),
            client_resolved_at: z.string().max(40).optional(),
            channel: z.enum(['ONLINE', 'OFFLINE_QUEUE']).optional(),
          })
          .strict()
      )
      .min(1)
      .max(100),
  })
  .strict();

/** Exported for contract unit tests (request validation happens before ACX and before any database access). */
export const LCR_PREVIEW_BODY_SCHEMA = previewSchema;
export const LCR_REVISE_BODY_SCHEMA = reviseSchema;
export const LCR_NOTICE_RESOLVE_BODY_SCHEMA = resolveSchema;

export interface LcrRoutesDeps {
  readonly config: ServerConfig;
  readonly pool: AuthDbPool;
  readonly authService: AuthService;
}

export function registerLcrRoutes(app: FastifyInstance, deps: LcrRoutesDeps): void {
  const { config, pool, authService } = deps;
  const STAFF = ['ADMIN', 'GURU', 'PENGAWAS'] as const;

  async function staffCtx(request: Parameters<typeof authenticateGatewayCaller>[0]) {
    const authCtx = await authenticateGatewayCaller(request, authService, config, { allowMustChangePassword: false });
    assertOfficialEnvironmentRequest(request, authCtx);
    if (!(STAFF as readonly string[]).includes(authCtx.session.role)) {
      throw new GatewayError('FORBIDDEN_ROLE', 403, 'Peran ini tidak berhak melakukan revisi soal.');
    }
    return authCtx;
  }

  /** FD-PERF-01: Single-TX caller context when claims-only JWT verification is available (falls back cleanly to `staffCtx`). */
  async function singleTxCtx(
    request: Parameters<typeof authenticateGatewayCaller>[0],
    allowedRoles: readonly ('ADMIN' | 'GURU' | 'PENGAWAS' | 'SISWA')[],
    deniedMessage: string
  ) {
    const claimOnly = authenticateOfficialGatewayClaimsOnly(request, authService, config);
    if (claimOnly) {
      if (!allowedRoles.includes(claimOnly.claims.app_role)) {
        throw new GatewayError('FORBIDDEN_ROLE', 403, deniedMessage);
      }
      return { claimContext: claimOnly.claimContext };
    }
    const authCtx = await authenticateGatewayCaller(request, authService, config, { allowMustChangePassword: false });
    assertOfficialEnvironmentRequest(request, authCtx);
    if (!allowedRoles.includes(authCtx.session.role)) {
      throw new GatewayError('FORBIDDEN_ROLE', 403, deniedMessage);
    }
    return authCtx;
  }

  function parseOr400<T>(schema: z.ZodType<T>, value: unknown): T {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw new GatewayError('INPUT_INVALID', 400, 'Payload revisi soal tidak valid.', {
        details: { issues: parsed.error.issues.slice(0, 5).map((i) => ({ path: i.path.join('.'), code: i.code })) },
      });
    }
    return parsed.data;
  }

  app.get('/api/lcr/questions/state', async (request, reply) => {
    try {
      const callerCtx = await singleTxCtx(request, STAFF, 'Peran ini tidak berhak melakukan revisi soal.');
      const q = parseOr400(z.object({ paket_id: SEG, id_soal: SEG }).strict(), request.query ?? {});
      const out = throwIfRpcRejected(
        await callVerifiedJsonRpc(pool, callerCtx, `SELECT public.rpc_sl5_lcr_get_question_state($1, $2) AS result;`, [q.paket_id, q.id_soal], {
          requiredRoles: STAFF,
        }),
        'Akses revisi soal ditolak.'
      );
      return sendSl5Json(reply, 200, out);
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  app.post('/api/lcr/questions/preview', async (request, reply) => {
    try {
      const callerCtx = await singleTxCtx(request, STAFF, 'Peran ini tidak berhak melakukan revisi soal.');
      const b = parseOr400(previewSchema, request.body ?? {});
      const out = throwIfRpcRejected(
        await callVerifiedJsonRpc(
          pool,
          callerCtx,
          `SELECT public.rpc_sl5_lcr_preview_question_revision($1, $2, $3, $4::jsonb, $5::jsonb) AS result;`,
          [b.paket_id, b.id_soal, b.expected_content_sha256.toLowerCase(), JSON.stringify(b.changes), JSON.stringify(b.option_semantics ?? {})],
          { requiredRoles: STAFF }
        ),
        'Pratinjau revisi soal ditolak.'
      );
      return sendSl5Json(reply, 200, out);
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  app.post('/api/lcr/questions/revise', async (request, reply) => {
    try {
      const authCtx = await staffCtx(request);
      const b = parseOr400(reviseSchema, request.body ?? {});
      const guard = await prepareStaffAcxMutation({
        request,
        authCtx,
        authService,
        policy: {
          actionName: 'LCR_QUESTION_REVISION',
          requiresConfirmationForStaff: true,
          requiresReauth: true,
          // LCR is the explicit authorized path WHILE exams are active (not blocked by Exam Continuity),
          // but the actual continuity state is evaluated and recorded truthfully in the ACX audit.
          blockedDuringActiveExam: false,
          recordContinuityState: true,
        },
        canonicalPayload: {
          paket_id: b.paket_id,
          id_soal: b.id_soal,
          expected_content_sha256: b.expected_content_sha256.toLowerCase(),
          changes: b.changes,
          option_semantics: b.option_semantics ?? {},
          reason: b.reason,
        },
        targetId: `${b.paket_id}/${b.id_soal}`,
        affectedCount: 1,
        bodyConfirmFlag: b._confirm,
        bodyIdempotencyKey: b._idempotency_key,
        bodyReauthPassword: b._reauth_password,
      });
      const txExec = await executeStaffAcxInTransaction<Record<string, unknown>>({
        pool,
        authCtx,
        guard,
        targetResource: '/api/lcr/questions/revise',
        requiredRoles: STAFF,
        statementTimeoutMs: 20_000,
        executeMutation: async (tx) => {
          const r = throwIfRpcRejected(
            (
              await tx.query<{ result: Record<string, unknown> }>(
                `SELECT public.rpc_sl5_lcr_commit_question_revision($1, $2, $3, $4::jsonb, $5::jsonb, $6) AS result;`,
                [
                  b.paket_id,
                  b.id_soal,
                  b.expected_content_sha256.toLowerCase(),
                  JSON.stringify(b.changes),
                  JSON.stringify(b.option_semantics ?? {}),
                  b.reason,
                ]
              )
            ).rows[0]?.result,
            'Revisi soal ditolak server.'
          );
          return {
            result: r,
            // Audit: actor/role/subject/previous+new revision/reason/scope/broadcast (no answer key, no content).
            auditSummary: {
              paket_id: b.paket_id,
              id_soal: b.id_soal,
              subject_mapel: r.subject_mapel ?? null,
              revision_id: r.revision_id ?? null,
              revision_no: r.revision_no ?? null,
              previous_content_sha256: r.previous_content_sha256 ?? b.expected_content_sha256.toLowerCase(),
              content_sha256: r.content_sha256 ?? null,
              change_kind: r.change_kind ?? (r.no_change === true ? 'NO_CHANGE' : null),
              reason: b.reason,
              exam_active: r.exam_active ?? null,
              verified_in_progress_attempts: r.verified_in_progress_attempts ?? null,
              verified_finalized_attempts: r.verified_finalized_attempts ?? null,
              student_notices_created: r.student_notices_created ?? 0,
              staff_events_created: r.staff_events_created ?? 0,
              answers_flagged_for_review: r.answers_flagged_for_review ?? 0,
              reassessment_status: r.reassessment_status ?? null,
              actor_role: authCtx.session.role,
            },
            responseStatusForIdem: 200,
          };
        },
      });
      if (txExec.idempotentReplay) {
        return sendSl5Json(reply, 200, { ...txExec.cachedResponseSummary, idempotentReplay: true });
      }
      return sendSl5Json(reply, 200, txExec.result);
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  app.get('/api/lcr/revisions/:revisionId/delivery', async (request, reply) => {
    try {
      const callerCtx = await singleTxCtx(request, STAFF, 'Peran ini tidak berhak melakukan revisi soal.');
      const id = parseOr400(UUID, (request.params as { revisionId?: unknown }).revisionId);
      const out = throwIfRpcRejected(
        await callVerifiedJsonRpc(pool, callerCtx, `SELECT public.rpc_sl5_lcr_revision_delivery_status($1::uuid) AS result;`, [id], {
          requiredRoles: STAFF,
        }),
        'Status pengiriman revisi ditolak.'
      );
      return sendSl5Json(reply, 200, out);
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  app.get('/api/lcr/revisions/:revisionId/detail', async (request, reply) => {
    try {
      const callerCtx = await singleTxCtx(request, STAFF, 'Peran ini tidak berhak melihat detail revisi soal.');
      const id = parseOr400(UUID, (request.params as { revisionId?: unknown }).revisionId);
      const out = throwIfRpcRejected(
        await callVerifiedJsonRpc(pool, callerCtx, `SELECT public.rpc_sl6_lcr_get_revision_detail($1::uuid) AS result;`, [id], {
          requiredRoles: STAFF,
        }),
        'Detail revisi soal ditolak.'
      );
      return sendSl5Json(reply, 200, out);
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  app.get('/api/lcr/revisions/:revisionId/reassessment-preview', async (request, reply) => {
    try {
      const callerCtx = await singleTxCtx(request, STAFF, 'Peran ini tidak berhak melakukan revisi soal.');
      const id = parseOr400(UUID, (request.params as { revisionId?: unknown }).revisionId);
      const out = throwIfRpcRejected(
        await callVerifiedJsonRpc(pool, callerCtx, `SELECT public.rpc_sl5_lcr_reassessment_preview($1::uuid) AS result;`, [id], {
          requiredRoles: STAFF,
        }),
        'Pratinjau penilaian ulang ditolak.'
      );
      return sendSl5Json(reply, 200, out);
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  app.get('/api/lcr/attempts/:attemptId/notices', async (request, reply) => {
    try {
      const callerCtx = await singleTxCtx(request, ['SISWA'], 'Notifikasi revisi hanya untuk peserta.');
      const id = parseOr400(UUID, (request.params as { attemptId?: unknown }).attemptId);
      const out = await callVerifiedJsonRpc(pool, callerCtx, `SELECT public.rpc_sl5_lcr_my_revision_notices($1::uuid) AS result;`, [id], {
        requiredRoles: ['SISWA'],
        lockForMutation: true,
      });
      return sendSl5Json(reply, 200, out ?? { notices: [] });
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  app.post('/api/lcr/attempts/:attemptId/notices/resolve', async (request, reply) => {
    try {
      const callerCtx = await singleTxCtx(request, ['SISWA'], 'Notifikasi revisi hanya untuk peserta.');
      const id = parseOr400(UUID, (request.params as { attemptId?: unknown }).attemptId);
      const b = parseOr400(resolveSchema, request.body ?? {});
      const out = await callVerifiedJsonRpc(
        pool,
        callerCtx,
        `SELECT public.rpc_sl5_lcr_resolve_revision_notices($1::uuid, $2::jsonb) AS result;`,
        [id, JSON.stringify(b.items)],
        { requiredRoles: ['SISWA'], lockForMutation: true }
      );
      return sendSl5Json(reply, 200, out ?? { results: [] });
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  app.post('/api/lcr/notices/:noticeId/acknowledge', async (request, reply) => {
    try {
      const callerCtx = await singleTxCtx(request, ['SISWA'], 'Notifikasi revisi hanya untuk peserta.');
      const id = parseOr400(UUID, (request.params as { noticeId?: unknown }).noticeId);
      const out = await callVerifiedJsonRpc(pool, callerCtx, `SELECT public.rpc_sl5_lcr_acknowledge_revision_notice($1::uuid) AS result;`, [id], {
        requiredRoles: ['SISWA'],
        lockForMutation: true,
      });
      return sendSl5Json(reply, 200, out ?? {});
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });
}
