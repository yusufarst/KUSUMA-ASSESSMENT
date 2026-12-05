import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AuthService } from '../auth/service.js';
import type { AuthDbPool } from '../auth/types.js';
import type { ServerConfig } from '../config/env.js';
import { executeStaffAcxInTransaction, prepareStaffAcxMutation } from '../gateway/acxGuard.js';
import { GatewayError } from '../gateway/errors.js';
import { assertOfficialEnvironmentRequest, authenticateGatewayCaller, authenticateOfficialGatewayClaimsOnly } from '../simulation/routes.js';
import { callVerifiedJsonRpc, mapSl5Error, sendSl5Json, throwIfRpcRejected } from '../sl5/http.js';

/**
 * SL5 F31 — reviewed reassessment and versioned bonus credit (backend capability; UI in SL6).
 *   - ONE authoritative scorer shared with exam finalization (`_sl5_score_item`); PG/PGK/BS weights and 2-decimal
 *     normalization unchanged; previews are read-only and bound to an exact `preview_sha256`.
 *   - ADMIN all subjects; GURU officially assigned subjects only (authoritative SQL capability); PENGAWAS-only and SISWA
 *     never mutate. Execution is an ACX MANUAL_STAFF_OPERATION: explicit confirmation, Idempotency-Key and
 *     reauthentication; stale previews are rejected; bounded resumable batches report truthful PARTIAL/COMPLETED status.
 *   - Original answers, grading evidence and every previous score version are preserved; nothing is silently changed.
 */
export const SL5_SCORING_CLIENT_CONTRACT = Object.freeze({
  reassessmentPreviewPath: '/api/scoring/reassessment/preview',
  reassessmentExecutePath: '/api/scoring/reassessment/execute',
  reassessmentRunPath: '/api/scoring/reassessment/runs/:runId',
  reassessmentResumePath: '/api/scoring/reassessment/runs/:runId/resume',
  bonusPreviewPath: '/api/scoring/bonus/preview',
  bonusCommitPath: '/api/scoring/bonus/commit',
  historyPath: '/api/scoring/history',
  resultVersionsPath: '/api/scoring/results/:resultId/versions',
  authorizationGapsPath: '/api/scoring/authorization-gaps',
  executeRequires: ['X-Action-Confirmed: true', 'Idempotency-Key', 'X-Reauth-Password'],
  staleErrorCode: 'REASSESSMENT_PREVIEW_STALE',
  bonusPolicyDefault: 'FULL_ITEM_CREDIT_ALL_ASSIGNED',
  maxItemsPerBatch: 500,
  defaultItemsPerBatch: 200,
  sl6Labels: Object.freeze([
    'Jadikan Soal Bonus',
    'Pilih Soal',
    'Simulasi Nilai',
    'Nilai Sebelum/Sesudah',
    'Selisih Nilai',
    'Alasan Pemberian Bonus',
    'Konfirmasi Penilaian Ulang',
    'Riwayat Penilaian',
  ]),
});

const SEG = z.string().trim().regex(/^[A-Za-z0-9_-]{1,128}$/);
const SHA = z.string().trim().regex(/^[0-9a-fA-F]{64}$/);
const UUID = z.string().trim().uuid();
const MAX_ITEMS = z.number().int().min(1).max(500).optional();
const REASON = z.string().trim().min(3).max(500);
const ACX_FIELDS = {
  _confirm: z.boolean().optional(),
  _idempotency_key: z.string().max(128).optional(),
  _reauth_password: z.string().max(256).optional(),
};

const executeSchema = z
  .object({ paket_id: SEG, expected_preview_sha256: SHA, reason: REASON, max_items: MAX_ITEMS, ...ACX_FIELDS })
  .strict();
const resumeSchema = z.object({ max_items: MAX_ITEMS, ...ACX_FIELDS }).strict();
const bonusPreviewSchema = z
  .object({ paket_id: SEG, id_soal: z.array(SEG).min(1).max(50), action: z.enum(['GRANT', 'REVOKE']) })
  .strict();
const bonusCommitSchema = z
  .object({
    paket_id: SEG,
    id_soal: z.array(SEG).min(1).max(50),
    action: z.enum(['GRANT', 'REVOKE']),
    expected_preview_sha256: SHA,
    reason: REASON,
    max_items: MAX_ITEMS,
    ...ACX_FIELDS,
  })
  .strict();

/** Exported for contract unit tests (validation happens before ACX and before any database access). */
export const SCORING_EXECUTE_BODY_SCHEMA = executeSchema;
export const SCORING_BONUS_COMMIT_BODY_SCHEMA = bonusCommitSchema;
export const SCORING_BONUS_PREVIEW_BODY_SCHEMA = bonusPreviewSchema;

export interface ScoringRoutesDeps {
  readonly config: ServerConfig;
  readonly pool: AuthDbPool;
  readonly authService: AuthService;
}

export function registerScoringRoutes(app: FastifyInstance, deps: ScoringRoutesDeps): void {
  const { config, pool, authService } = deps;
  // PENGAWAS-only sessions reach SQL so the authoritative subject capability (not the route) denies them.
  const STAFF = ['ADMIN', 'GURU', 'PENGAWAS'] as const;
  const STATEMENT_TIMEOUT_MS = 30_000;

  async function staffCtx(request: FastifyRequest) {
    const authCtx = await authenticateGatewayCaller(request, authService, config, { allowMustChangePassword: false });
    assertOfficialEnvironmentRequest(request, authCtx);
    if (!(STAFF as readonly string[]).includes(authCtx.session.role)) {
      throw new GatewayError('FORBIDDEN_ROLE', 403, 'Peran ini tidak berhak mengelola penilaian.');
    }
    return authCtx;
  }

  function parseOr400<T>(schema: z.ZodType<T>, value: unknown): T {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw new GatewayError('INPUT_INVALID', 400, 'Payload penilaian tidak valid.', {
        details: { issues: parsed.error.issues.slice(0, 5).map((i) => ({ path: i.path.join('.'), code: i.code })) },
      });
    }
    return parsed.data;
  }

  async function readRpc(
    request: FastifyRequest,
    reply: FastifyReply,
    sql: string,
    values: unknown[],
    fallback: string
  ): Promise<FastifyReply> {
    const claimOnly = authenticateOfficialGatewayClaimsOnly(request, authService, config);
    const callerCtx = claimOnly
      ? (() => {
          if (!(STAFF as readonly string[]).includes(claimOnly.claims.app_role)) {
            throw new GatewayError('FORBIDDEN_ROLE', 403, 'Peran ini tidak berhak mengelola penilaian.');
          }
          return { claimContext: claimOnly.claimContext };
        })()
      : await staffCtx(request);
    const out = throwIfRpcRejected(
      await callVerifiedJsonRpc(pool, callerCtx, sql, values, { requiredRoles: STAFF, statementTimeoutMs: STATEMENT_TIMEOUT_MS }),
      fallback
    );
    return sendSl5Json(reply, 200, out);
  }

  async function mutate(args: {
    request: FastifyRequest;
    reply: FastifyReply;
    actionName: string;
    targetId: string;
    targetResource: string;
    canonicalPayload: Record<string, unknown>;
    acx: { _confirm?: boolean | undefined; _idempotency_key?: string | undefined; _reauth_password?: string | undefined };
    sql: string;
    values: unknown[];
    auditExtra: Record<string, unknown>;
    fallback: string;
  }): Promise<FastifyReply> {
    const authCtx = await staffCtx(args.request);
    const guard = await prepareStaffAcxMutation({
      request: args.request,
      authCtx,
      authService,
      policy: {
        actionName: args.actionName,
        requiresConfirmationForStaff: true,
        requiresReauth: true,
        // Not disruptive to live examinations (finalized results only); the real continuity state is recorded.
        blockedDuringActiveExam: false,
        recordContinuityState: true,
      },
      canonicalPayload: args.canonicalPayload,
      targetId: args.targetId,
      affectedCount: 1,
      bodyConfirmFlag: args.acx._confirm,
      bodyIdempotencyKey: args.acx._idempotency_key,
      bodyReauthPassword: args.acx._reauth_password,
    });
    const txExec = await executeStaffAcxInTransaction<Record<string, unknown>>({
      pool,
      authCtx,
      guard,
      targetResource: args.targetResource,
      requiredRoles: STAFF,
      statementTimeoutMs: STATEMENT_TIMEOUT_MS,
      executeMutation: async (tx) => {
        const r = throwIfRpcRejected(
          (await tx.query<{ result: Record<string, unknown> }>(args.sql, args.values)).rows[0]?.result,
          args.fallback
        );
        return {
          result: r,
          // Audit: actor/effective role/subject/package/run/counts/reason (no keys, no per-student scores).
          auditSummary: {
            ...args.auditExtra,
            run_id: r.run_id ?? null,
            subject_mapel: r.subject_mapel ?? null,
            paket_id: r.paket_id ?? args.auditExtra.paket_id ?? null,
            run_kind: r.run_kind ?? null,
            status: r.status ?? null,
            total_items: r.total_items ?? null,
            applied_items: r.applied_items ?? null,
            stale_items: r.stale_items ?? null,
            pending_items: r.pending_items ?? null,
            increased: r.increased ?? null,
            decreased: r.decreased ?? null,
            unchanged: r.unchanged ?? null,
            ambiguous: r.ambiguous ?? null,
            excluded: r.excluded ?? null,
            idempotent_replay: r.idempotent_replay ?? false,
            actor_role: authCtx.session.role,
          },
          responseStatusForIdem: 200,
        };
      },
    });
    if (txExec.idempotentReplay) {
      return sendSl5Json(args.reply, 200, { ...txExec.cachedResponseSummary, idempotentReplay: true });
    }
    return sendSl5Json(args.reply, 200, txExec.result);
  }

  app.get('/api/scoring/reassessment/preview', async (request, reply) => {
    try {
      const q = parseOr400(z.object({ paket_id: SEG }).strict(), request.query ?? {});
      return await readRpc(request, reply, `SELECT public.rpc_sl5_reassessment_preview($1) AS result;`, [q.paket_id], 'Pratinjau penilaian ulang ditolak.');
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  app.post('/api/scoring/reassessment/execute', async (request, reply) => {
    try {
      const b = parseOr400(executeSchema, request.body ?? {});
      return await mutate({
        request,
        reply,
        actionName: 'SCORING_REASSESSMENT_EXECUTE',
        targetId: b.paket_id,
        targetResource: '/api/scoring/reassessment/execute',
        canonicalPayload: { paket_id: b.paket_id, expected_preview_sha256: b.expected_preview_sha256.toLowerCase(), reason: b.reason, max_items: b.max_items ?? null },
        acx: b,
        sql: `SELECT public.rpc_sl5_reassessment_execute($1, $2, $3, $4) AS result;`,
        values: [b.paket_id, b.expected_preview_sha256.toLowerCase(), b.reason, b.max_items ?? null],
        auditExtra: { paket_id: b.paket_id, reason: b.reason, preview_sha256: b.expected_preview_sha256.toLowerCase() },
        fallback: 'Penilaian ulang ditolak server.',
      });
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  app.get('/api/scoring/reassessment/runs/:runId', async (request, reply) => {
    try {
      const id = parseOr400(UUID, (request.params as { runId?: unknown }).runId);
      return await readRpc(request, reply, `SELECT public.rpc_sl5_reassessment_run_status($1::uuid) AS result;`, [id], 'Status penilaian ulang ditolak.');
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  app.post('/api/scoring/reassessment/runs/:runId/resume', async (request, reply) => {
    try {
      const id = parseOr400(UUID, (request.params as { runId?: unknown }).runId);
      const b = parseOr400(resumeSchema, request.body ?? {});
      return await mutate({
        request,
        reply,
        actionName: 'SCORING_REASSESSMENT_RESUME',
        targetId: id,
        targetResource: '/api/scoring/reassessment/runs/resume',
        canonicalPayload: { run_id: id, max_items: b.max_items ?? null },
        acx: b,
        sql: `SELECT public.rpc_sl5_reassessment_resume($1::uuid, $2) AS result;`,
        values: [id, b.max_items ?? null],
        auditExtra: { run_id: id },
        fallback: 'Lanjutan penilaian ulang ditolak server.',
      });
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  app.post('/api/scoring/bonus/preview', async (request, reply) => {
    try {
      const b = parseOr400(bonusPreviewSchema, request.body ?? {});
      return await readRpc(
        request,
        reply,
        `SELECT public.rpc_sl5_bonus_preview($1, $2::text[], $3) AS result;`,
        [b.paket_id, b.id_soal, b.action],
        'Simulasi nilai bonus ditolak.'
      );
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  app.post('/api/scoring/bonus/commit', async (request, reply) => {
    try {
      const b = parseOr400(bonusCommitSchema, request.body ?? {});
      const soal = [...new Set(b.id_soal)].sort();
      return await mutate({
        request,
        reply,
        actionName: b.action === 'GRANT' ? 'SCORING_BONUS_GRANT' : 'SCORING_BONUS_REVOKE',
        targetId: `${b.paket_id}/${soal.join(',')}`.slice(0, 500),
        targetResource: '/api/scoring/bonus/commit',
        canonicalPayload: { paket_id: b.paket_id, id_soal: soal, action: b.action, expected_preview_sha256: b.expected_preview_sha256.toLowerCase(), reason: b.reason, max_items: b.max_items ?? null },
        acx: b,
        sql: `SELECT public.rpc_sl5_bonus_commit($1, $2::text[], $3, $4, $5, $6) AS result;`,
        values: [b.paket_id, soal, b.action, b.expected_preview_sha256.toLowerCase(), b.reason, b.max_items ?? null],
        auditExtra: { paket_id: b.paket_id, id_soal: soal, bonus_action: b.action, reason: b.reason, preview_sha256: b.expected_preview_sha256.toLowerCase() },
        fallback: 'Keputusan soal bonus ditolak server.',
      });
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  app.get('/api/scoring/history', async (request, reply) => {
    try {
      const q = parseOr400(z.object({ paket_id: SEG }).strict(), request.query ?? {});
      return await readRpc(request, reply, `SELECT public.rpc_sl5_scoring_history($1) AS result;`, [q.paket_id], 'Riwayat penilaian ditolak.');
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  app.get('/api/scoring/results/:resultId/versions', async (request, reply) => {
    try {
      const id = parseOr400(UUID, (request.params as { resultId?: unknown }).resultId);
      return await readRpc(request, reply, `SELECT public.rpc_sl5_result_score_versions($1::uuid) AS result;`, [id], 'Riwayat nilai ditolak.');
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  app.get('/api/scoring/authorization-gaps', async (request, reply) => {
    try {
      return await readRpc(request, reply, `SELECT public.rpc_sl5_bank_soal_authorization_gaps() AS result;`, [], 'Laporan otorisasi ditolak.');
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });
}
