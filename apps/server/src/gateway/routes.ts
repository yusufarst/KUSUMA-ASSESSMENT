import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { withVerifiedSessionDbContext } from '../auth/internalAuthDb.js';
import type { AuthService, AuthenticatedContext } from '../auth/service.js';
import { AuthServiceError, type ApprovedAppRole, type AuthDbPool } from '../auth/types.js';
import type { ServerConfig } from '../config/env.js';
import { extractTrustedClientIp } from '../auth/rateLimiter.js';
import { assertNoInvasiveSurveillancePayload } from '../exam/routes.js';
import { sharedEntryTokenRateLimiter } from '../security/entryTokenRateLimit.js';
import {
  assertOfficialEnvironmentRequest,
  authenticateGatewayCaller,
  authenticateOfficialGatewayClaimsOnly,
} from '../simulation/routes.js';
import {
  executeStaffAcxInTransaction,
  prepareStaffAcxMutation,
  type AcxPolicy,
  type AcxTxQueryRunner,
} from './acxGuard.js';
import { GatewayError, mapPgErrorToGatewayReply, throwIfExamPayloadRejected } from './errors.js';
import { invalidateAnnouncementsCache } from '../ops/announcementRoutes.js';
import {
  buildCanonicalParamsHash,
  type MonitoringProjectionCache,
} from '../monitoring/projectionCache.js';
import {
  assertWriteRowsValid,
  coerceWriteValue,
  parseRestQueryParams,
} from './queryParser.js';
import {
  buildRpcParamValues,
  buildRpcSql,
  DENIED_RPCS,
  RPC_REGISTRY,
  sanitizeRpcAuditSummary,
} from './rpcRegistry.js';
import {
  REST_TABLE_REGISTRY,
  type RestHttpMethod,
  type TableContractSpec,
} from './tableRegistry.js';

export interface GatewayRoutesDeps {
  readonly config: ServerConfig;
  readonly pool: AuthDbPool;
  readonly authService: AuthService;
  readonly monitoringCache?: MonitoringProjectionCache;
}

const MONITORING_CACHEABLE_RPCS = new Set([
  'rpc_get_proctor_room_snapshot',
  'rpc_get_admin_monitoring_snapshot',
]);

const MONITORING_INVALIDATING_RPCS = new Set([
  'rpc_start_official_exam',
  'rpc_submit_exam_attempt',
  'rpc_report_violation_pending',
  'rpc_release_violation_grace',
  'rpc_finalize_violation_grace',
  'rpc_record_exam_integrity_event',
  'rpc_issue_proctor_unlock_token',
  'rpc_redeem_proctor_token',
  'rpc_sl6_redeem_exam_unlock_qr',
  'rpc_proctor_stop_attempt',
  'rpc_proctor_reset_attempt',
  'rpc_authorize_exam_recovery_grant',
  'rpc_reopen_student_attempt',
]);

const MONITORING_INVALIDATING_TABLES = new Set([
  'exam_sessions',
  'rooms',
  'physical_rooms',
  'exam_participants',
  'proctor_session_assignments',
  'exam_attempts',
  'violation_states',
  'violation_logs',
]);

const STAFF_ROLE_SET = new Set<ApprovedAppRole>(['ADMIN', 'GURU', 'PENGAWAS']);
// FD-PERF-04: Audited against `REST_TABLE_REGISTRY`: only tables allowing `DELETE` remain reachable here
// (exam_periods, physical_rooms, question_packages, students, proctors, user_roles have no DELETE method).
const HIGH_RISK_DELETE_TABLES = new Set([
  'exam_sessions',
  'rooms',
  'exam_participants',
  'questions',
]);

function quoteIdent(ident: string): string {
  return `"${ident}"`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function recordsSelectSql(tableName: string, columns: readonly string[]): string {
  return columns.map((column) => {
    const identifier = quoteIdent(column);
    // Preserve the exact revision used by the examination update RPCs.
    return column === 'updated_at' && (tableName === 'exam_periods' || tableName === 'exam_sessions')
      ? `to_jsonb(${identifier}) AS ${identifier}`
      : identifier;
  }).join(', ');
}

function appendSchoolSettingsPredicate(whereSql: string, tableName: string): string {
  if (tableName !== 'school_settings') {
    return whereSql;
  }
  const guard =
    "(key NOT LIKE 'auth\\_%' ESCAPE '\\' AND key NOT LIKE 'exam\\_media\\_%' ESCAPE '\\' AND key <> 'production_cutover_locked')";
  return whereSql ? `${whereSql} AND ${guard}` : `WHERE ${guard}`;
}

function resolveRestMutationAcxPolicy(
  tableName: string,
  method: 'POST' | 'PATCH' | 'DELETE'
): AcxPolicy {
  if (method === 'DELETE' && HIGH_RISK_DELETE_TABLES.has(tableName)) {
    return {
      actionName: `REST_DELETE_${tableName.toUpperCase()}`,
      requiresConfirmationForStaff: true,
      requiresReauth: true,
      blockedDuringActiveExam: true,
    };
  }
  return {
    actionName: `REST_${method}_${tableName.toUpperCase()}`,
    requiresConfirmationForStaff: true,
    requiresReauth: false,
    blockedDuringActiveExam: false,
  };
}

/**
 * SL5 F35 — Bank Soal subject boundary for REST writes by teachers.
 *
 * The authoritative predicate is `public.can_manage_exam_content_for_package` (exact assigned subject; ownership or
 * `'*'` never authorize) — the same function the `questions_teacher_*` RLS policies use. RLS WITH CHECK is evaluated
 * only AFTER the BEFORE-ROW triggers, and the historical invoker-rights trigger `trg_questions_sync_package`
 * (`public.sync_question_package_id()`) raises
 * SQLSTATE 23503 ("Question package mismatch or missing") when the caller cannot even SEE the package (e.g. a teacher
 * whose assignment was revoked). Without this pre-check such a pure authorization denial surfaced as HTTP 409
 * FOREIGN_KEY_CONFLICT. The pre-check evaluates the same predicate first, inside the same ACX transaction, so the
 * denial is a deterministic 403 BANK_SOAL_SUBJECT_FORBIDDEN with no side effects; RLS remains the final enforcement
 * layer (defense in depth). Applies to GURU only — Admin behaviour is unchanged. UPDATE/DELETE row filters keep the
 * documented RLS row-invisibility contract (zero affected rows); only a PATCH that MOVES a question (`paket_id` /
 * `package_id`) is pre-checked against its target package.
 */
export const SL5_BANK_SOAL_REST_CONTRACT = Object.freeze({
  subjectDenialCode: 'BANK_SOAL_SUBJECT_FORBIDDEN',
  subjectDenialHttpStatus: 403,
  appliesToRole: 'GURU',
  preCheckedMutations: [
    'POST questions (every row, including on_conflict upserts)',
    'PATCH questions setting paket_id or package_id (target package)',
  ],
  rowFilteredMutations: 'UPDATE/DELETE without a package move keep RLS row invisibility (zero affected rows, HTTP 200 [])',
  restDeleteDuringActiveExam: 'HTTP 409 EXAM_CONTINUITY_BLOCKED (separate continuity contract, evaluated before any row access)',
  dataConflictForAuthorizedCaller:
    'HTTP 409 FOREIGN_KEY_CONFLICT (23503) remains ONLY for an authorized teacher whose package_id / paket_id do not reference the same existing package (a data conflict, never an authorization outcome)',
  packageTableDenial: 'question_packages writes keep the RLS denial HTTP 403 with code 42501 (sl5_is_assigned_teacher_subject); their BEFORE triggers are SECURITY DEFINER',
  predicate: 'public.can_manage_exam_content_for_package(paket_id)',
});

interface BankSoalTarget {
  paket_id: string | null;
  package_id: string | null;
}

// The exact submitted values are checked (no trimming), so the pre-check and the INSERT/UPDATE see the same identifiers.
function toBankSoalTarget(row: Record<string, unknown>): BankSoalTarget {
  const paket = typeof row.paket_id === 'string' && row.paket_id.trim() !== '' ? row.paket_id : null;
  const pkg = typeof row.package_id === 'string' && row.package_id.trim() !== '' ? row.package_id : null;
  return { paket_id: paket, package_id: pkg };
}

async function assertTeacherBankSoalSubjectScope(tx: AcxTxQueryRunner, targets: BankSoalTarget[]): Promise<void> {
  if (targets.length === 0) return;
  // A target given only by package_id is resolved under the caller's own read visibility; an invisible or unknown
  // package resolves to NULL and the predicate returns FALSE (fail closed, no existence oracle: both are 403).
  const res = await tx.query<{ result: { ok?: unknown } | null }>(
    `SELECT jsonb_build_object('ok', COALESCE(bool_and(public.can_manage_exam_content_for_package(t.paket_id)), FALSE)) AS result
       FROM (
         SELECT COALESCE(r.paket_id, (SELECT qp.paket_id FROM public.question_packages qp WHERE qp.id = r.package_id)) AS paket_id
           FROM jsonb_to_recordset($1::jsonb) AS r(paket_id TEXT, package_id UUID)
       ) t;`,
    [JSON.stringify(targets)]
  );
  if (res.rows[0]?.result?.ok !== true) {
    throw new GatewayError(
      SL5_BANK_SOAL_REST_CONTRACT.subjectDenialCode,
      SL5_BANK_SOAL_REST_CONTRACT.subjectDenialHttpStatus,
      'Mutasi Bank Soal ditolak: akun guru hanya dapat menambah atau memindahkan soal pada mata pelajaran yang ditugaskan secara resmi.',
      { details: { requiredCapability: 'ASSIGNED_SUBJECT' } }
    );
  }
}

function extractRestAuditSummary(
  tableName: string,
  method: string,
  rowCount: number,
  rows: Array<Record<string, unknown>>
): Record<string, unknown> {
  const sampleIds: string[] = [];
  for (const r of rows.slice(0, 10)) {
    const cand = r.id ?? r.paket_id ?? r.sesi_id ?? r.ruang_id ?? r.id_siswa ?? r.key ?? r.period_id;
    if (typeof cand === 'string' || typeof cand === 'number') {
      sampleIds.push(String(cand));
    }
  }
  return {
    table: tableName,
    method,
    rowCount,
    sampleIds,
  };
}

function buildRestReturningClause(spec: TableContractSpec, role: ApprovedAppRole, returnMinimal: boolean): string {
  if (returnMinimal) {
    return '';
  }
  const readable = spec.readColumnsByRole[role] ?? [];
  if (readable.length === 0) {
    return '';
  }
  return ` RETURNING ${readable.map(quoteIdent).join(', ')}`;
}

async function authenticateOfficialGateway(
  request: FastifyRequest,
  authService: AuthService,
  config: ServerConfig
): Promise<AuthenticatedContext> {
  const authCtx = await authenticateGatewayCaller(request, authService, config, {
    allowMustChangePassword: true,
  });
  assertOfficialEnvironmentRequest(request, authCtx);
  return authCtx;
}

export function registerGatewayRoutes(app: FastifyInstance, deps: GatewayRoutesDeps): void {
  const { config, pool, authService, monitoringCache } = deps;

  // ==========================================================================
  // 1. Static Allowlisted RPC Gateway (`POST /api/database/rpc/:fnName`)
  // ==========================================================================
  app.post('/api/database/rpc/:fnName', async (request: FastifyRequest, reply: FastifyReply) => {
    const rawFnNameForRate = String((request.params as { fnName?: unknown }).fnName ?? '').trim();
    const isEntryTokenRpc =
      rawFnNameForRate === 'rpc_resolve_student_session_token' ||
      rawFnNameForRate === 'rpc_start_official_exam';
    let entryTokenRateUserId: string | undefined;
    let entryTokenRateScope: { ipAddress: string; sessionScope?: string } | undefined;
    let entryTokenInputText = '';

    try {
      const claimOnly = authenticateOfficialGatewayClaimsOnly(request, authService, config);
      const rawFnName = rawFnNameForRate;
      const spec = Object.prototype.hasOwnProperty.call(RPC_REGISTRY, rawFnName)
        ? RPC_REGISTRY[rawFnName]!
        : undefined;

      const rawBody = request.body === undefined || request.body === null ? {} : request.body;
      entryTokenRateUserId = claimOnly?.claims.sub;
      const trustedClientIp = extractTrustedClientIp(
        request,
        config.server?.trustProxyHops ?? 0,
        config.server?.trustedProxyCidrs
      );
      entryTokenRateScope = {
        ipAddress: trustedClientIp,
        ...(claimOnly?.claims.sid ? { sessionScope: claimOnly.claims.sid } : {}),
      };
      if (isPlainObject(rawBody) && typeof rawBody.p_session_token === 'string') {
        entryTokenInputText = rawBody.p_session_token.trim();
      }
      if (isEntryTokenRpc && entryTokenRateUserId && entryTokenRateScope) {
        const rateStatus = sharedEntryTokenRateLimiter.check(entryTokenRateUserId, entryTokenRateScope);
        if (!rateStatus.allowed) {
          throw new GatewayError(
            'ENTRY_TOKEN_RATE_LIMITED',
            429,
            `Terlalu banyak percobaan token sesi ujian. Tunggu ${rateStatus.retryAfterSeconds} detik sebelum mencoba kembali.`
          );
        }
      }
      if (claimOnly && !spec) {
        const deniedEntry = Object.prototype.hasOwnProperty.call(DENIED_RPCS, rawFnName)
          ? DENIED_RPCS[rawFnName]
          : undefined;
        throw new GatewayError(
          'FORBIDDEN_RPC',
          403,
          deniedEntry
            ? `RPC "${rawFnName}" ditolak pada gateway (${deniedEntry.category}): ${deniedEntry.reason}`
            : `RPC "${rawFnName}" tidak terdaftar pada daftar izin eksplisit SL4 (fail-closed).`
        );
      }
      let parsedFast: ReturnType<NonNullable<typeof spec>['paramsSchema']['safeParse']> | undefined;
      if (spec && isPlainObject(rawBody)) {
        const bodyCopy: Record<string, unknown> = { ...rawBody };
        delete bodyCopy._confirm;
        delete bodyCopy._reauth_password;
        delete bodyCopy._idempotency_key;
        parsedFast = spec.paramsSchema.safeParse(bodyCopy);
      }

      const canUseSingleTxRpc =
        Boolean(claimOnly) &&
        Boolean(spec) &&
        spec!.allowedRoles.includes(claimOnly!.claims.app_role) &&
        !(spec!.isMutation && STAFF_ROLE_SET.has(claimOnly!.claims.app_role)) &&
        parsedFast?.success === true;

      let payload: unknown;

      if (canUseSingleTxRpc && claimOnly && spec && parsedFast?.success) {
        if (spec.rpcName === 'rpc_record_exam_integrity_event') {
          assertNoInvasiveSurveillancePayload(parsedFast.data.p_signals ?? {});
        }
        const sql = buildRpcSql(spec, parsedFast.data);
        const values = buildRpcParamValues(spec, parsedFast.data);
        const claimCtx = spec.isMutation
          ? { ...claimOnly.claimContext, lockForMutation: true }
          : claimOnly.claimContext;

        const isMonitoringCacheable =
          Boolean(monitoringCache) &&
          MONITORING_CACHEABLE_RPCS.has(spec.rpcName) &&
          !spec.isMutation;

        if (isMonitoringCacheable && monitoringCache) {
          const role = claimOnly.claims.app_role;
          const sesiParam =
            typeof parsedFast.data.p_sesi_id === 'string' && parsedFast.data.p_sesi_id.trim()
              ? parsedFast.data.p_sesi_id.trim()
              : 'ALL';
          const ruangParam =
            typeof parsedFast.data.p_ruang_id === 'string' && parsedFast.data.p_ruang_id.trim()
              ? parsedFast.data.p_ruang_id.trim()
              : null;
          const paramsHash = buildCanonicalParamsHash(parsedFast.data);
          const periodParam = spec.rpcName === 'rpc_get_admin_monitoring_snapshot' &&
            typeof parsedFast.data.p_period_id === 'string' ? parsedFast.data.p_period_id : null;
          const cacheTags =
            spec.rpcName === 'rpc_get_proctor_room_snapshot' && sesiParam !== 'ALL' && ruangParam
              ? [`session:${sesiParam}`, `room:${sesiParam}:${ruangParam}`, 'admin:all']
              : sesiParam !== 'ALL'
                ? [`session:${sesiParam}`, 'admin:all']
                : ['admin:all'];

          const abortCtrl = new AbortController();
          const onClose = () => {
            if (!reply.raw.writableFinished) abortCtrl.abort();
          };
          // A fully received POST body also closes IncomingMessage while its response is still pending.
          reply.raw.once('close', onClose);
          if (reply.raw.destroyed) onClose();
          let scopeVerified = false;
          let canonicalScopeKey = `${role}:${sesiParam}:${ruangParam ?? 'ALL'}`;
          try {
            try {
              const scopeRes = await withVerifiedSessionDbContext<unknown>(
                pool,
                claimCtx,
                async (tx) => {
                  if (periodParam !== null) {
                    const period = await tx.query(
                      'SELECT period_id FROM public.exam_periods WHERE period_id = $1',
                      [periodParam]
                    );
                    if (period.rows.length === 0) return null;
                    return { authorized: true, scope_key: `ADMIN:SELECTED:${periodParam}` };
                  }
                  const res = await tx.query<{ result: unknown }>(
                    `SELECT public.rpc_verify_monitoring_scope($1::text, $2::text) AS result;`,
                    [
                      sesiParam === 'ALL' ? null : sesiParam,
                      spec.rpcName === 'rpc_get_proctor_room_snapshot' ? ruangParam : null,
                    ]
                  );
                  return res.rows[0]?.result ?? null;
                },
                {
                  requiredRoles: spec.allowedRoles,
                  allowMustChangePassword: spec.allowMustChangePassword,
                  statementTimeoutMs: 4_000,
                  batchSetup: true,
                }
              );
              if (isPlainObject(scopeRes) && scopeRes.authorized === true) {
                scopeVerified = true;
                if (typeof scopeRes.scope_key === 'string' && scopeRes.scope_key.trim()) {
                  canonicalScopeKey = scopeRes.scope_key.trim();
                }
              }
            } catch (scopeErr) {
              const pgCode =
                scopeErr && typeof scopeErr === 'object'
                  ? String((scopeErr as { code?: unknown }).code ?? '')
                  : '';
              // 42883 = undefined_function (pre-0029 schema or minimal unit-test mock): fall back to direct uncached RPC
              if (pgCode !== '42883') {
                throw scopeErr;
              }
            }

            const scopedCacheKey = `${claimOnly.claims.env}:${canonicalScopeKey}:${spec.rpcName}:${paramsHash}`;
            if (scopeVerified) {
              const cachedRes = await monitoringCache.getOrCompute<unknown>({
                key: scopedCacheKey,
                tags: cacheTags,
                signal: abortCtrl.signal,
                compute: async () =>
                  withVerifiedSessionDbContext<unknown>(
                    pool,
                    claimCtx,
                    async (tx) => {
                      const res = await tx.query<Record<string, unknown>>(sql, values);
                      return spec.returnMode === 'rows'
                        ? res.rows
                        : (res.rows[0]?.result ?? null);
                    },
                    {
                      requiredRoles: spec.allowedRoles,
                      allowMustChangePassword: spec.allowMustChangePassword,
                      statementTimeoutMs: spec.statementTimeoutMs,
                      batchSetup: true,
                    }
                  ),
              });
              reply.header('X-Mas-Monitoring-Cache', cachedRes.outcome);
              payload = cachedRes.value;
            } else {
              reply.header('X-Mas-Monitoring-Cache', 'BYPASS');
              payload = await withVerifiedSessionDbContext<unknown>(
                pool,
                claimCtx,
                async (tx) => {
                  const res = await tx.query<Record<string, unknown>>(sql, values);
                  return spec.returnMode === 'rows'
                    ? res.rows
                    : (res.rows[0]?.result ?? null);
                },
                {
                  requiredRoles: spec.allowedRoles,
                  allowMustChangePassword: spec.allowMustChangePassword,
                  statementTimeoutMs: spec.statementTimeoutMs,
                  batchSetup: true,
                }
              );
            }
          } catch (err) {
            if (abortCtrl.signal.aborted && err instanceof Error && err.name === 'AbortError') {
              return reply.hijack();
            }
            throw err;
          } finally {
            reply.raw.off('close', onClose);
          }
        } else {
          payload = await withVerifiedSessionDbContext<unknown>(
            pool,
            claimCtx,
            async (tx) => {
              const res = await tx.query<Record<string, unknown>>(sql, values);
              const out =
                spec.returnMode === 'rows'
                  ? res.rows
                  : (res.rows[0]?.result ?? null);
              if (
                spec.rpcName === 'rpc_record_exam_integrity_event' ||
                spec.rpcName === 'rpc_reconcile_supervised_answers' ||
                spec.rpcName === 'rpc_authorize_exam_recovery_grant'
              ) {
                throwIfExamPayloadRejected(out, 'Permintaan integritas/rekonsiliasi ujian ditolak oleh server.');
              }
              return out;
            },
            {
              requiredRoles: spec.allowedRoles,
              allowMustChangePassword: spec.allowMustChangePassword,
              statementTimeoutMs: spec.statementTimeoutMs,
            }
          );
        }
      } else {
        const authCtx = await authenticateOfficialGateway(request, authService, config);

        if (!spec) {
          const deniedEntry = Object.prototype.hasOwnProperty.call(DENIED_RPCS, rawFnName)
            ? DENIED_RPCS[rawFnName]
            : undefined;
          throw new GatewayError(
            'FORBIDDEN_RPC',
            403,
            deniedEntry
              ? `RPC "${rawFnName}" ditolak pada gateway (${deniedEntry.category}): ${deniedEntry.reason}`
              : `RPC "${rawFnName}" tidak terdaftar pada daftar izin eksplisit SL4 (fail-closed).`
          );
        }

        if (isEntryTokenRpc) {
          entryTokenRateUserId = authCtx.session.userId;
          entryTokenRateScope = {
            ipAddress: trustedClientIp,
            sessionScope: authCtx.session.sessionId,
          };
          const fallbackRateStatus = sharedEntryTokenRateLimiter.check(entryTokenRateUserId, entryTokenRateScope);
          if (!fallbackRateStatus.allowed) {
            throw new GatewayError(
              'ENTRY_TOKEN_RATE_LIMITED',
              429,
              `Terlalu banyak percobaan token sesi ujian. Tunggu ${fallbackRateStatus.retryAfterSeconds} detik sebelum mencoba kembali.`
            );
          }
        }

        if (authCtx.session.mustChangePassword && !spec.allowMustChangePassword) {
          throw new AuthServiceError(
            'PASSWORD_CHANGE_REQUIRED',
            403,
            'Anda wajib mengganti kata sandi awal sebelum memanggil operasi ini.'
          );
        }

        if (!spec.allowedRoles.includes(authCtx.session.role)) {
          throw new GatewayError(
            'FORBIDDEN_ROLE',
            403,
            `Peran ${authCtx.session.role} tidak diizinkan memanggil RPC ${spec.rpcName}.`
          );
        }

        if (!isPlainObject(rawBody)) {
          throw new GatewayError('INPUT_INVALID', 400, 'Body permintaan RPC wajib berupa objek JSON.');
        }

        const bodyCopy: Record<string, unknown> = { ...rawBody };
        const bodyConfirmFlag = bodyCopy._confirm;
        const bodyReauthPassword = bodyCopy._reauth_password;
        const bodyIdempotencyKey = bodyCopy._idempotency_key;
        delete bodyCopy._confirm;
        delete bodyCopy._reauth_password;
        delete bodyCopy._idempotency_key;

        const parsed = spec.paramsSchema.safeParse(bodyCopy);
        if (!parsed.success) {
          const firstIssue = parsed.error.issues[0];
          throw new GatewayError(
            'INPUT_INVALID',
            400,
            firstIssue
              ? `Parameter RPC ${spec.rpcName} tidak valid (${firstIssue.path.join('.') || 'body'}): ${firstIssue.message}`
              : `Parameter RPC ${spec.rpcName} tidak valid.`,
            { details: { issues: parsed.error.issues.slice(0, 5) } }
          );
        }

        const parsedParams = parsed.data;
        if (spec.rpcName === 'rpc_record_exam_integrity_event') {
          assertNoInvasiveSurveillancePayload(parsedParams.p_signals ?? {});
        }
        const acxPolicy = spec.resolveAcxPolicy(parsedParams);
        const isStaff = STAFF_ROLE_SET.has(authCtx.session.role);
        const sql = buildRpcSql(spec, parsedParams);
        const values = buildRpcParamValues(spec, parsedParams);

        if (spec.isMutation && isStaff) {
          const targetId = spec.extractTargetId ? spec.extractTargetId(parsedParams) : undefined;
          const affectedCount = spec.extractAffectedCount ? spec.extractAffectedCount(parsedParams) : 1;
          const guard = await prepareStaffAcxMutation({
            request,
            authCtx,
            authService,
            policy: acxPolicy,
            canonicalPayload: { rpc: spec.rpcName, params: parsedParams },
            ...(targetId !== undefined ? { targetId } : {}),
            affectedCount,
            bodyConfirmFlag,
            bodyReauthPassword,
            bodyIdempotencyKey,
          });

          const txExec = await executeStaffAcxInTransaction<unknown>({
            pool,
            authCtx,
            guard,
            targetResource: `/api/database/rpc/${spec.rpcName}`,
            requiredRoles: spec.allowedRoles,
            allowMustChangePassword: spec.allowMustChangePassword,
            statementTimeoutMs: spec.statementTimeoutMs,
            executeMutation: async (tx) => {
              const res = await tx.query<Record<string, unknown>>(sql, values);
              const out =
                spec.returnMode === 'rows'
                  ? res.rows
                  : (res.rows[0]?.result ?? null);

              if (
                spec.rpcName === 'rpc_record_exam_integrity_event' ||
                spec.rpcName === 'rpc_reconcile_supervised_answers' ||
                spec.rpcName === 'rpc_authorize_exam_recovery_grant'
              ) {
                throwIfExamPayloadRejected(out, 'Operasi mesin ujian ditolak oleh aturan integritas server.');
              }

              return {
                result: out,
                auditSummary: sanitizeRpcAuditSummary(spec, parsedParams, out),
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
          payload = txExec.result;
        } else {
          const claimCtx = spec.isMutation
            ? { ...authCtx.claimContext, lockForMutation: true }
            : authCtx.claimContext;

          payload = await withVerifiedSessionDbContext<unknown>(
            pool,
            claimCtx,
            async (tx) => {
              const res = await tx.query<Record<string, unknown>>(sql, values);
              const out =
                spec.returnMode === 'rows'
                  ? res.rows
                  : (res.rows[0]?.result ?? null);
              if (
                spec.rpcName === 'rpc_record_exam_integrity_event' ||
                spec.rpcName === 'rpc_reconcile_supervised_answers' ||
                spec.rpcName === 'rpc_authorize_exam_recovery_grant'
              ) {
                throwIfExamPayloadRejected(out, 'Permintaan integritas/rekonsiliasi ujian ditolak oleh server.');
              }
              return out;
            },
            {
              requiredRoles: spec.allowedRoles,
              allowMustChangePassword: spec.allowMustChangePassword,
              statementTimeoutMs: spec.statementTimeoutMs,
            }
          );
        }
      }

      // SL4-AC: Commit-before-HTTP-error for failed proctor token redemption attempts
      if (
        (spec.rpcName === 'rpc_redeem_proctor_token' || spec.rpcName === 'rpc_sl6_redeem_exam_unlock_qr') &&
        isPlainObject(payload) &&
        payload.redeemed === false
      ) {
        const errorCode = String(payload.error_code ?? 'TOKEN_INVALID');
        const statusCode = errorCode === 'TOKEN_ATTEMPTS_EXHAUSTED' ? 429 : 403;
        return reply.code(statusCode).send({
          error: errorCode,
          code: errorCode,
          message: String(payload.message ?? 'Kode pembuka kunci tidak valid.'),
          ...payload,
          requestId: request.id,
        });
      }

      if (
        spec.rpcName === 'rpc_reconcile_supervised_answers' ||
        spec.rpcName === 'rpc_record_exam_integrity_event' ||
        spec.rpcName === 'rpc_authorize_exam_recovery_grant'
      ) {
        throwIfExamPayloadRejected(payload, 'Permintaan integritas/rekonsiliasi ujian ditolak oleh server.');
      }

      if (
        rawFnNameForRate === 'rpc_resolve_student_session_token' &&
        entryTokenRateUserId &&
        entryTokenRateScope &&
        isPlainObject(payload)
      ) {
        if (payload.authorized === true) {
          sharedEntryTokenRateLimiter.clear(entryTokenRateUserId, entryTokenRateScope);
        } else {
          const nextRate = sharedEntryTokenRateLimiter.recordFailure(entryTokenRateUserId, entryTokenRateScope);
          if (!nextRate.allowed) {
            throw new GatewayError(
              'ENTRY_TOKEN_RATE_LIMITED',
              429,
              `Terlalu banyak percobaan token sesi ujian. Tunggu ${nextRate.retryAfterSeconds} detik sebelum mencoba kembali.`
            );
          }
        }
      } else if (
        rawFnNameForRate === 'rpc_start_official_exam' &&
        entryTokenRateUserId &&
        entryTokenRateScope &&
        entryTokenInputText.length > 0 &&
        isPlainObject(payload) &&
        (payload.allowed === true || payload.reentry_required === true)
      ) {
        sharedEntryTokenRateLimiter.clear(entryTokenRateUserId, entryTokenRateScope);
      }

      if (spec.rpcName === 'rpc_admin_upsert_announcement' || spec.rpcName === 'rpc_admin_set_announcement_status') {
        invalidateAnnouncementsCache();
      }
      if (monitoringCache && MONITORING_INVALIDATING_RPCS.has(spec.rpcName)) {
        monitoringCache.invalidateAll();
      }

      return reply.code(200).send(payload);
    } catch (err) {
      if (
        isEntryTokenRpc &&
        entryTokenRateUserId &&
        entryTokenRateScope &&
        entryTokenInputText.length > 0 &&
        !(err instanceof GatewayError && err.code === 'ENTRY_TOKEN_RATE_LIMITED')
      ) {
        const pgCode = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
        const errMsg = err instanceof Error ? err.message : '';
        if ((pgCode === '42501' || pgCode === '22023') && /token/i.test(errMsg)) {
          const nextRate = sharedEntryTokenRateLimiter.recordFailure(entryTokenRateUserId, entryTokenRateScope);
          if (!nextRate.allowed) {
            return mapPgErrorToGatewayReply(
              new GatewayError(
                'ENTRY_TOKEN_RATE_LIMITED',
                429,
                `Terlalu banyak percobaan token sesi ujian. Tunggu ${nextRate.retryAfterSeconds} detik sebelum mencoba kembali.`
              ),
              reply,
              request.id
            );
          }
        }
      }
      return mapPgErrorToGatewayReply(err, reply, request.id);
    }
  });

  // ==========================================================================
  // 2. Parameterized REST Records Gateway (`/api/database/records/:table`)
  // ==========================================================================
  const handleRecordsRequest = async (
    request: FastifyRequest,
    reply: FastifyReply,
    method: RestHttpMethod
  ): Promise<FastifyReply> => {
    try {
      const rawTable = String((request.params as { table?: unknown }).table ?? '').trim().toLowerCase();
      if (method === 'GET') {
        const claimOnly = authenticateOfficialGatewayClaimsOnly(request, authService, config);
        if (claimOnly) {
          const role = claimOnly.claims.app_role;
          const specFast = Object.prototype.hasOwnProperty.call(REST_TABLE_REGISTRY, rawTable)
            ? REST_TABLE_REGISTRY[rawTable]!
            : undefined;
          if (
            specFast &&
            specFast.disposition !== 'DENIED_INTERNAL_ONLY' &&
            (specFast.allowedMethodsByRole[role] ?? []).includes('GET')
          ) {
            let parsedFast: ReturnType<typeof parseRestQueryParams> | undefined;
            try {
              parsedFast = parseRestQueryParams(
                specFast,
                role,
                (request.query as Record<string, unknown> | undefined) ?? {},
                request.headers.prefer
              );
            } catch {
              parsedFast = undefined;
            }

            if (parsedFast) {
              const effectiveWhereSql = appendSchoolSettingsPredicate(parsedFast.whereSql, specFast.tableName);
              const tblIdent = quoteIdent(specFast.tableName);
              const selectSql = recordsSelectSql(specFast.tableName, parsedFast.selectColumns);
              const limitParamIdx = parsedFast.whereParams.length + 1;
              const offsetParamIdx = parsedFast.whereParams.length + 2;

              const { rows, totalCount } = await withVerifiedSessionDbContext<{
                rows: Array<Record<string, unknown>>;
                totalCount: number | null;
              }>(
                pool,
                claimOnly.claimContext,
                async (tx) => {
                  let total: number | null = null;
                  if (parsedFast!.prefer.countExact) {
                    const cntRes = await tx.query<{ total: number }>(
                      `SELECT count(*)::int AS total FROM public.${tblIdent} ${effectiveWhereSql};`,
                      parsedFast!.whereParams
                    );
                    total = cntRes.rows[0]?.total ?? 0;
                  }
                  const dataRes = await tx.query<Record<string, unknown>>(
                    `SELECT ${selectSql} FROM public.${tblIdent} ${effectiveWhereSql} ${parsedFast!.orderBySql} LIMIT $${limitParamIdx}::int OFFSET $${offsetParamIdx}::int;`,
                    [...parsedFast!.whereParams, parsedFast!.limit, parsedFast!.offset]
                  );
                  return { rows: dataRes.rows, totalCount: total };
                },
                {
                  requiredRoles: [role],
                  allowMustChangePassword: false,
                  statementTimeoutMs: 10_000,
                }
              );

              if (parsedFast.prefer.countExact && totalCount !== null) {
                const rangeHeader =
                  rows.length === 0
                    ? `*/${totalCount}`
                    : `${parsedFast.offset}-${parsedFast.offset + rows.length - 1}/${totalCount}`;
                reply.header('Content-Range', rangeHeader);
                reply.header('Access-Control-Expose-Headers', 'Content-Range');
              }

              return reply.code(200).send(rows);
            }
          }
        }
      }

      const authCtx = await authenticateOfficialGateway(request, authService, config);

      if (authCtx.session.mustChangePassword) {
        throw new AuthServiceError(
          'PASSWORD_CHANGE_REQUIRED',
          403,
          'Anda wajib mengganti kata sandi awal sebelum mengakses tabel data.'
        );
      }

      if (!Object.prototype.hasOwnProperty.call(REST_TABLE_REGISTRY, rawTable)) {
        throw new GatewayError(
          'FORBIDDEN_TABLE',
          403,
          `Tabel "${rawTable}" tidak terdaftar dalam gateway statis SL4.`
        );
      }

      const spec = REST_TABLE_REGISTRY[rawTable]!;
      if (spec.disposition === 'DENIED_INTERNAL_ONLY') {
        throw new GatewayError(
          'FORBIDDEN_TABLE',
          403,
          spec.denyReason ?? `Akses langsung ke tabel ${spec.tableName} ditolak.`
        );
      }

      const role = authCtx.session.role;
      const allowedMethods = spec.allowedMethodsByRole[role] ?? [];
      if (allowedMethods.length === 0) {
        throw new GatewayError(
          'FORBIDDEN_TABLE',
          403,
          `Peran ${role} tidak memiliki izin akses pada tabel ${spec.tableName}.`
        );
      }
      if (!allowedMethods.includes(method)) {
        throw new GatewayError(
          'FORBIDDEN_METHOD',
          403,
          `Metode ${method} pada tabel ${spec.tableName} ditolak untuk peran ${role}.`
        );
      }

      const parsed = parseRestQueryParams(
        spec,
        role,
        (request.query as Record<string, unknown> | undefined) ?? {},
        request.headers.prefer
      );
      const effectiveWhereSql = appendSchoolSettingsPredicate(parsed.whereSql, spec.tableName);
      const tblIdent = quoteIdent(spec.tableName);

      // ---------- GET ----------
      if (method === 'GET') {
        const selectSql = recordsSelectSql(spec.tableName, parsed.selectColumns);
        const limitParamIdx = parsed.whereParams.length + 1;
        const offsetParamIdx = parsed.whereParams.length + 2;

        const { rows, totalCount } = await withVerifiedSessionDbContext<{
          rows: Array<Record<string, unknown>>;
          totalCount: number | null;
        }>(
          pool,
          authCtx.claimContext,
          async (tx) => {
            let total: number | null = null;
            if (parsed.prefer.countExact) {
              const cntRes = await tx.query<{ total: number }>(
                `SELECT count(*)::int AS total FROM public.${tblIdent} ${effectiveWhereSql};`,
                parsed.whereParams
              );
              total = cntRes.rows[0]?.total ?? 0;
            }
            const dataRes = await tx.query<Record<string, unknown>>(
              `SELECT ${selectSql} FROM public.${tblIdent} ${effectiveWhereSql} ${parsed.orderBySql} LIMIT $${limitParamIdx}::int OFFSET $${offsetParamIdx}::int;`,
              [...parsed.whereParams, parsed.limit, parsed.offset]
            );
            return { rows: dataRes.rows, totalCount: total };
          },
          {
            requiredRoles: [role],
            statementTimeoutMs: 10_000,
          }
        );

        if (parsed.prefer.countExact && totalCount !== null) {
          const rangeHeader =
            rows.length === 0
              ? `*/${totalCount}`
              : `${parsed.offset}-${parsed.offset + rows.length - 1}/${totalCount}`;
          reply.header('Content-Range', rangeHeader);
          reply.header('Access-Control-Expose-Headers', 'Content-Range');
        }

        return reply.code(200).send(rows);
      }

      const isStaff = STAFF_ROLE_SET.has(role);

      // ---------- POST (INSERT / UPSERT) ----------
      if (method === 'POST') {
        const body = request.body;
        const rawRows = Array.isArray(body) ? body : isPlainObject(body) ? [body] : null;
        if (!rawRows || rawRows.length === 0) {
          throw new GatewayError('EMPTY_PAYLOAD', 400, 'Payload INSERT harus berupa objek JSON atau array non-kosong.');
        }
        if (rawRows.length > spec.maxBatchInsertRows) {
          throw new GatewayError(
            'BATCH_LIMIT_EXCEEDED',
            400,
            `Jumlah baris INSERT (${rawRows.length}) melebihi batas maksimal ${spec.maxBatchInsertRows}.`
          );
        }

        const rowObjects: Array<Record<string, unknown>> = rawRows.map((item) => {
          if (!isPlainObject(item)) {
            throw new GatewayError('INPUT_INVALID', 400, 'Setiap item INSERT wajib berupa objek JSON.');
          }
          const copy: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(item)) {
            copy[k.toLowerCase()] = v;
          }
          return copy;
        });

        const orderedCols = assertWriteRowsValid(spec, role, rowObjects);

        const isUpsert = parsed.onConflictColumns.length > 0 || parsed.prefer.resolutionMergeDuplicates;
        if (isUpsert && parsed.onConflictColumns.length === 0) {
          throw new GatewayError(
            'UNSUPPORTED_UPSERT',
            400,
            'Prefer resolution=merge-duplicates wajib disertai parameter on_conflict terizin.'
          );
        }
        for (const conflictCol of parsed.onConflictColumns) {
          if (!orderedCols.includes(conflictCol)) {
            throw new GatewayError(
              'INVALID_UPSERT_PAYLOAD',
              400,
              `Kolom on_conflict "${conflictCol}" wajib ada dalam payload UPSERT.`
            );
          }
        }

        const insertParams: unknown[] = [];
        const valueTuples: string[] = [];

        for (const row of rowObjects) {
          const tupleCells: string[] = [];
          for (const col of orderedCols) {
            if (!Object.prototype.hasOwnProperty.call(row, col) || row[col] === undefined) {
              tupleCells.push('DEFAULT');
            } else {
              const coerced = coerceWriteValue(spec, col, row[col]);
              insertParams.push(coerced.paramValue);
              tupleCells.push(`$${insertParams.length}${coerced.sqlCast}`);
            }
          }
          valueTuples.push(`(${tupleCells.join(', ')})`);
        }

        const colsSql = orderedCols.map(quoteIdent).join(', ');
        let conflictClause = '';
        if (isUpsert) {
          const conflictSet = new Set(parsed.onConflictColumns);
          const conflictSql = parsed.onConflictColumns.map(quoteIdent).join(', ');
          const updateCols = orderedCols.filter((c) => !conflictSet.has(c));
          conflictClause =
            updateCols.length > 0
              ? ` ON CONFLICT (${conflictSql}) DO UPDATE SET ${updateCols
                  .map((c) => `${quoteIdent(c)} = EXCLUDED.${quoteIdent(c)}`)
                  .join(', ')}`
              : ` ON CONFLICT (${conflictSql}) DO NOTHING`;
        }

        const returningSql = buildRestReturningClause(spec, role, parsed.prefer.returnMinimal);
        const sql = `INSERT INTO public.${tblIdent} (${colsSql}) VALUES ${valueTuples.join(', ')}${conflictClause}${returningSql};`;

        const policy = resolveRestMutationAcxPolicy(spec.tableName, 'POST');
        let insertedRows: Array<Record<string, unknown>>;

        if (isStaff) {
          const guard = await prepareStaffAcxMutation({
            request,
            authCtx,
            authService,
            policy,
            canonicalPayload: { table: spec.tableName, method: 'POST', onConflict: parsed.onConflictColumns, rows: rowObjects },
            affectedCount: rowObjects.length,
          });
          const txExec = await executeStaffAcxInTransaction<Array<Record<string, unknown>>>({
            pool,
            authCtx,
            guard,
            targetResource: `/api/database/records/${spec.tableName}`,
            requiredRoles: [role],
            statementTimeoutMs: 12_000,
            executeMutation: async (tx) => {
              if (spec.tableName === 'questions' && role === 'GURU') {
                await assertTeacherBankSoalSubjectScope(tx, rowObjects.map(toBankSoalTarget));
              }
              const res = await tx.query<Record<string, unknown>>(sql, insertParams);
              return {
                result: res.rows,
                auditSummary: extractRestAuditSummary(spec.tableName, 'POST', res.rows.length || rowObjects.length, res.rows),
                responseStatusForIdem: 201,
              };
            },
          });
          if (txExec.idempotentReplay) {
            return reply.code(200).send({
              ...txExec.cachedResponseSummary,
              idempotentReplay: true,
            });
          }
          insertedRows = txExec.result;
        } else {
          insertedRows = await withVerifiedSessionDbContext<Array<Record<string, unknown>>>(
            pool,
            { ...authCtx.claimContext, lockForMutation: true },
            async (tx) => {
              const res = await tx.query<Record<string, unknown>>(sql, insertParams);
              return res.rows;
            },
            {
              requiredRoles: [role],
              statementTimeoutMs: 12_000,
            }
          );
        }

        if (monitoringCache && MONITORING_INVALIDATING_TABLES.has(spec.tableName)) {
          monitoringCache.invalidateAll();
        }
        if (parsed.prefer.returnMinimal) {
          return reply.code(201).send([]);
        }
        return reply.code(201).send(insertedRows);
      }

      // ---------- PATCH (FILTERED UPDATE ONLY) ----------
      if (method === 'PATCH') {
        if (!parsed.hasExplicitFilter) {
          throw new GatewayError(
            'UNFILTERED_MUTATION_FORBIDDEN',
            400,
            `Mutasi PATCH pada tabel ${spec.tableName} wajib menyertakan filter baris eksplisit.`
          );
        }
        if (!isPlainObject(request.body)) {
          throw new GatewayError('INPUT_INVALID', 400, 'Body mutasi PATCH wajib berupa objek JSON.');
        }

        const headerExpectedUpdatedAt =
          typeof request.headers['x-expected-updated-at'] === 'string'
            ? request.headers['x-expected-updated-at'].trim()
            : '';
        let expectedUpdatedAt: string | null = headerExpectedUpdatedAt || null;

        const normalizedPatch: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(request.body)) {
          const lowerKey = k.toLowerCase();
          if (lowerKey === '_expected_updated_at') {
            if (typeof v === 'string' && v.trim().length > 0) {
              expectedUpdatedAt = v.trim();
            }
            continue;
          }
          normalizedPatch[lowerKey] = v;
        }
        if (expectedUpdatedAt !== null) {
          if (!Object.prototype.hasOwnProperty.call(spec.columnTypes, 'updated_at')) {
            throw new GatewayError(
              'INPUT_INVALID',
              400,
              `Tabel ${spec.tableName} tidak mendukung pengecekan optimistik updated_at.`
            );
          }
          if (!Number.isFinite(Date.parse(expectedUpdatedAt))) {
            throw new GatewayError('INPUT_INVALID', 400, 'Format x-expected-updated-at tidak valid.');
          }
        }

        const orderedCols = assertWriteRowsValid(spec, role, [normalizedPatch]);

        // Bind whereParams FIRST ($1..$K), optional OCC updated_at check ($K+1), then SET params
        const allParams: unknown[] = [...parsed.whereParams];
        let patchWhereSql = effectiveWhereSql;
        if (expectedUpdatedAt !== null) {
          allParams.push(expectedUpdatedAt);
          const occCond = `"updated_at" = $${allParams.length}::timestamptz`;
          patchWhereSql = effectiveWhereSql.trim()
            ? `${effectiveWhereSql} AND ${occCond}`
            : `WHERE ${occCond}`;
        }

        const setParts: string[] = [];
        for (const col of orderedCols) {
          const coerced = coerceWriteValue(spec, col, normalizedPatch[col]);
          allParams.push(coerced.paramValue);
          setParts.push(`${quoteIdent(col)} = $${allParams.length}${coerced.sqlCast}`);
        }

        const returningSql = buildRestReturningClause(spec, role, parsed.prefer.returnMinimal);
        const sql = `UPDATE public.${tblIdent} SET ${setParts.join(', ')} ${patchWhereSql}${returningSql};`;

        const policy = resolveRestMutationAcxPolicy(spec.tableName, 'PATCH');
        let updatedRows: Array<Record<string, unknown>>;

        if (isStaff) {
          const guard = await prepareStaffAcxMutation({
            request,
            authCtx,
            authService,
            policy,
            canonicalPayload: {
              table: spec.tableName,
              method: 'PATCH',
              where: parsed.whereParams,
              ...(expectedUpdatedAt !== null ? { expected_updated_at: expectedUpdatedAt } : {}),
              set: normalizedPatch,
            },
            affectedCount: 1,
          });
          const txExec = await executeStaffAcxInTransaction<Array<Record<string, unknown>>>({
            pool,
            authCtx,
            guard,
            targetResource: `/api/database/records/${spec.tableName}`,
            requiredRoles: [role],
            statementTimeoutMs: 12_000,
            executeMutation: async (tx) => {
              if (
                spec.tableName === 'questions' &&
                role === 'GURU' &&
                (Object.prototype.hasOwnProperty.call(normalizedPatch, 'paket_id') ||
                  Object.prototype.hasOwnProperty.call(normalizedPatch, 'package_id'))
              ) {
                await assertTeacherBankSoalSubjectScope(tx, [toBankSoalTarget(normalizedPatch)]);
              }
              const res = await tx.query<Record<string, unknown>>(sql, allParams);
              if (expectedUpdatedAt !== null && (res.rowCount ?? res.rows.length) === 0) {
                const existsRes = await tx.query<{ hit: number }>(
                  `SELECT 1 AS hit FROM public.${tblIdent} ${effectiveWhereSql} LIMIT 1;`,
                  parsed.whereParams
                );
                if (existsRes.rows.length > 0) {
                  throw new GatewayError(
                    'CONCURRENCY_CONFLICT',
                    409,
                    'Data telah diubah oleh pengguna atau sesi lain. Muat ulang data lalu coba kembali.'
                  );
                }
              }
              return {
                result: res.rows,
                auditSummary: extractRestAuditSummary(spec.tableName, 'PATCH', res.rowCount ?? res.rows.length, res.rows),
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
          updatedRows = txExec.result;
        } else {
          updatedRows = await withVerifiedSessionDbContext<Array<Record<string, unknown>>>(
            pool,
            { ...authCtx.claimContext, lockForMutation: true },
            async (tx) => {
              const res = await tx.query<Record<string, unknown>>(sql, allParams);
              if (expectedUpdatedAt !== null && (res.rowCount ?? res.rows.length) === 0) {
                const existsRes = await tx.query<{ hit: number }>(
                  `SELECT 1 AS hit FROM public.${tblIdent} ${effectiveWhereSql} LIMIT 1;`,
                  parsed.whereParams
                );
                if (existsRes.rows.length > 0) {
                  throw new GatewayError(
                    'CONCURRENCY_CONFLICT',
                    409,
                    'Data telah diubah oleh pengguna atau sesi lain. Muat ulang data lalu coba kembali.'
                  );
                }
              }
              return res.rows;
            },
            {
              requiredRoles: [role],
              statementTimeoutMs: 12_000,
            }
          );
        }

        if (spec.tableName === 'school_settings') {
          invalidateAnnouncementsCache();
        }
        if (monitoringCache && MONITORING_INVALIDATING_TABLES.has(spec.tableName)) {
          monitoringCache.invalidateAll();
        }
        if (parsed.prefer.returnMinimal) {
          return reply.code(200).send([]);
        }
        return reply.code(200).send(updatedRows);
      }

      // ---------- DELETE (FILTERED DELETE + ACX/EC GUARD) ----------
      if (!parsed.hasExplicitFilter) {
        throw new GatewayError(
          'UNFILTERED_MUTATION_FORBIDDEN',
          400,
          `Mutasi DELETE pada tabel ${spec.tableName} wajib menyertakan filter baris eksplisit.`
        );
      }

      const policy = resolveRestMutationAcxPolicy(spec.tableName, 'DELETE');
      const returningSql = buildRestReturningClause(spec, role, parsed.prefer.returnMinimal);
      const sql = `DELETE FROM public.${tblIdent} ${effectiveWhereSql}${returningSql};`;

      let deletedRows: Array<Record<string, unknown>>;

      if (isStaff) {
        const guard = await prepareStaffAcxMutation({
          request,
          authCtx,
          authService,
          policy,
          canonicalPayload: { table: spec.tableName, method: 'DELETE', where: parsed.whereParams },
          affectedCount: 1,
        });
        const txExec = await executeStaffAcxInTransaction<Array<Record<string, unknown>>>({
          pool,
          authCtx,
          guard,
          targetResource: `/api/database/records/${spec.tableName}`,
          requiredRoles: [role],
          statementTimeoutMs: 12_000,
          executeMutation: async (tx) => {
            const res = await tx.query<Record<string, unknown>>(sql, parsed.whereParams);
            return {
              result: res.rows,
              auditSummary: extractRestAuditSummary(spec.tableName, 'DELETE', res.rowCount ?? res.rows.length, res.rows),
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
        deletedRows = txExec.result;
      } else {
        deletedRows = await withVerifiedSessionDbContext<Array<Record<string, unknown>>>(
          pool,
          { ...authCtx.claimContext, lockForMutation: true },
          async (tx) => {
            const res = await tx.query<Record<string, unknown>>(sql, parsed.whereParams);
            return res.rows;
          },
          {
            requiredRoles: [role],
            statementTimeoutMs: 12_000,
          }
        );
      }

      if (monitoringCache && MONITORING_INVALIDATING_TABLES.has(spec.tableName)) {
        monitoringCache.invalidateAll();
      }
      if (parsed.prefer.returnMinimal) {
        return reply.code(200).send([]);
      }
      return reply.code(200).send(deletedRows);
    } catch (err) {
      return mapPgErrorToGatewayReply(err, reply, request.id);
    }
  };

  app.get('/api/database/records/:table', (req, rep) => handleRecordsRequest(req, rep, 'GET'));
  app.post('/api/database/records/:table', (req, rep) => handleRecordsRequest(req, rep, 'POST'));
  app.patch('/api/database/records/:table', (req, rep) => handleRecordsRequest(req, rep, 'PATCH'));
  app.delete('/api/database/records/:table', (req, rep) => handleRecordsRequest(req, rep, 'DELETE'));
}

