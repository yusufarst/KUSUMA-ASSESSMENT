import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withVerifiedSessionDbContext } from '../auth/internalAuthDb.js';
import type { AuthService, AuthenticatedContext } from '../auth/service.js';
import type { ApprovedAppRole, AuthDbPool } from '../auth/types.js';
import type { ServerConfig } from '../config/env.js';
import { GatewayError, mapPgErrorToGatewayReply } from '../gateway/errors.js';
import {
  assertOfficialEnvironmentRequest,
  authenticateGatewayCaller,
  authenticateOfficialGatewayClaimsOnly,
} from '../simulation/routes.js';
import { SL5_JSON_SECURITY_HEADERS } from '../sl5/http.js';

export const ADMIN_CATALOG_PACKAGES_PATH = '/api/admin/catalog/packages';
export const ADMIN_CATALOG_QUESTIONS_PATH = '/api/admin/catalog/questions';
export const ADMIN_CATALOG_EXPORT_INTENT_PATH = '/api/admin/catalog/packages/:paketId/export-intent';

const EXPORT_QUOTA_LIMIT = 20;
const EXPORT_QUOTA_WINDOW_MS = 15 * 60 * 1000;
const EXPORT_QUOTA_MAX_ENTRIES = 1000;

const ExportIntentBodySchema = z
  .object({
    format: z.enum(['CSV', 'JSON', 'XLSX', 'PRINT', 'PDF']).optional().default('CSV'),
    itemCount: z.coerce.number().int().min(0).max(50_000).optional().default(0),
    reason: z.string().trim().max(300).optional().default(''),
  })
  .strict();

export interface AdminCatalogRoutesDeps {
  readonly config: ServerConfig;
  readonly pool: AuthDbPool;
  readonly authService: AuthService;
}

const CATALOG_ALLOWED_ROLES: readonly ApprovedAppRole[] = ['ADMIN', 'GURU'];

const PACKAGE_SORT_SQL: Readonly<Record<string, string>> = Object.freeze({
  paket_id: 'qp.paket_id',
  nama_paket: 'qp.nama_paket',
  mapel: 'qp.mapel',
  grade: 'qp.grade',
  status: 'qp.status',
  durasi_menit: 'qp.durasi_menit',
  updated_at: 'qp.updated_at',
});

const QUESTION_SORT_SQL: Readonly<Record<string, string>> = Object.freeze({
  urutan: 'q.urutan',
  id_soal: 'q.id_soal',
  jenis_soal: 'q.jenis_soal',
  status: 'q.status',
  poin: 'q.poin',
});

const PackagesQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).max(10_000).optional().default(1),
    pageSize: z.coerce.number().int().min(1).max(200).optional().default(25),
    search: z.string().max(128).optional().default(''),
    mapel: z.string().max(128).optional().default('ALL'),
    grade: z.enum(['ALL', 'X', 'XI', 'XII', 'UMUM']).optional().default('ALL'),
    status: z.enum(['ALL', 'AKTIF', 'DRAFT', 'NONAKTIF']).optional().default('ALL'),
    periodScope: z.enum(['ACTIVE_ONLY', 'ALL']).optional().default('ACTIVE_ONLY'),
    sortBy: z
      .enum(['paket_id', 'nama_paket', 'mapel', 'grade', 'status', 'durasi_menit', 'updated_at'])
      .optional()
      .default('paket_id'),
    sortDir: z.enum(['asc', 'desc']).optional().default('asc'),
  })
  .strict();

const QuestionsQuerySchema = z
  .object({
    paketId: z.string().trim().min(1, 'Kode paket soal wajib diisi.').max(128),
    page: z.coerce.number().int().min(1).max(10_000).optional().default(1),
    pageSize: z.coerce.number().int().min(1).max(200).optional().default(25),
    search: z.string().max(128).optional().default(''),
    jenisSoal: z.enum(['ALL', 'PG', 'PGK', 'BS']).optional().default('ALL'),
    status: z.enum(['ALL', 'AKTIF', 'NONAKTIF']).optional().default('ALL'),
    sortBy: z.enum(['urutan', 'id_soal', 'jenis_soal', 'status', 'poin']).optional().default('urutan'),
    sortDir: z.enum(['asc', 'desc']).optional().default('asc'),
  })
  .strict();

export function escapeIlikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

async function authenticateCatalogCaller(
  request: FastifyRequest,
  authService: AuthService,
  config: ServerConfig
): Promise<{ claimContext: AuthenticatedContext['claimContext']; role: 'ADMIN' | 'GURU'; userId: string }> {
  const claimOnly = authenticateOfficialGatewayClaimsOnly(request, authService, config);
  if (claimOnly) {
    const role = claimOnly.claims.app_role;
    if (role !== 'ADMIN' && role !== 'GURU') {
      throw new GatewayError(
        'FORBIDDEN_ROLE',
        403,
        `Peran ${role} tidak memiliki akses ke katalog paket dan bank soal.`
      );
    }
    return { claimContext: claimOnly.claimContext, role, userId: claimOnly.claims.sub };
  }

  const callerCtx = await authenticateGatewayCaller(request, authService, config, {
    allowMustChangePassword: false,
    requiredRoles: CATALOG_ALLOWED_ROLES,
  });
  assertOfficialEnvironmentRequest(request, callerCtx);
  const role = callerCtx.session.role;
  if (role !== 'ADMIN' && role !== 'GURU') {
    throw new GatewayError(
      'FORBIDDEN_ROLE',
      403,
      `Peran ${role} tidak memiliki akses ke katalog paket dan bank soal.`
    );
  }
  return { claimContext: callerCtx.claimContext, role, userId: callerCtx.session.userId };
}

async function recordBestEffortQbankAudit(
  tx: { query: (sql: string, values?: unknown[]) => Promise<unknown> },
  args: {
    paketId: string;
    mapel: string | null;
    actionType: 'SENSITIVE_READ' | 'BULK_EXPORT';
    itemCount: number;
    summary: string;
  }
): Promise<void> {
  try {
    await tx.query('SAVEPOINT sl10_qbank_audit');
    await tx.query(
      `SELECT public._sl10_record_qbank_access_audit($1::text, $2::text, $3::text, $4::int, $5::text);`,
      [args.paketId, args.mapel, args.actionType, args.itemCount, args.summary]
    );
    await tx.query('RELEASE SAVEPOINT sl10_qbank_audit');
  } catch {
    try {
      await tx.query('ROLLBACK TO SAVEPOINT sl10_qbank_audit');
      await tx.query('RELEASE SAVEPOINT sl10_qbank_audit');
    } catch {
      // Ignore best-effort rollback failure on minimal unit-test mock pools
    }
  }
}

function sendSecureCatalogJson(
  reply: FastifyReply,
  status: number,
  body: Record<string, unknown>
): FastifyReply {
  for (const [k, v] of Object.entries(SL5_JSON_SECURITY_HEADERS)) {
    reply.header(k, v);
  }
  return reply.code(status).type('application/json; charset=utf-8').send(body);
}

export function registerAdminCatalogRoutes(app: FastifyInstance, deps: AdminCatalogRoutesDeps): void {
  const { config, pool, authService } = deps;
  const exportQuotaByActor = new Map<string, number[]>();

  function consumeExportQuota(
    actorKey: string,
    nowMs: number
  ): { allowed: true; remainingQuota: number } | { allowed: false; remainingQuota: 0; retryAfterSec: number } {
    const cutoff = nowMs - EXPORT_QUOTA_WINDOW_MS;
    const prev = exportQuotaByActor.get(actorKey) ?? [];
    const active = prev.filter((ts) => ts > cutoff);
    if (active.length === 0) {
      exportQuotaByActor.delete(actorKey);
    }
    if (active.length >= EXPORT_QUOTA_LIMIT) {
      exportQuotaByActor.set(actorKey, active);
      const oldest = active[0] ?? nowMs;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + EXPORT_QUOTA_WINDOW_MS - nowMs) / 1000));
      return { allowed: false, remainingQuota: 0, retryAfterSec };
    }
    if (!exportQuotaByActor.has(actorKey) && exportQuotaByActor.size >= EXPORT_QUOTA_MAX_ENTRIES) {
      for (const [k, stamps] of exportQuotaByActor) {
        if (!stamps.some((ts) => ts > cutoff)) {
          exportQuotaByActor.delete(k);
        }
      }
      if (exportQuotaByActor.size >= EXPORT_QUOTA_MAX_ENTRIES) {
        const oldestKey = exportQuotaByActor.keys().next().value;
        if (oldestKey !== undefined) {
          exportQuotaByActor.delete(oldestKey);
        }
      }
    }
    const next = [...active, nowMs];
    exportQuotaByActor.delete(actorKey);
    exportQuotaByActor.set(actorKey, next);
    return { allowed: true, remainingQuota: EXPORT_QUOTA_LIMIT - next.length };
  }

  app.get(ADMIN_CATALOG_PACKAGES_PATH, async (request, reply) => {
    try {
      const caller = await authenticateCatalogCaller(request, authService, config);
      const parsed = PackagesQuerySchema.safeParse((request.query as Record<string, unknown> | undefined) ?? {});
      if (!parsed.success) {
        throw new GatewayError(
          'INVALID_CATALOG_QUERY',
          400,
          parsed.error.issues[0]?.message ?? 'Parameter paginasi katalog paket tidak valid.'
        );
      }
      const query = parsed.data;
      const cleanSearch = query.search.trim();
      const cleanMapel = query.mapel.trim();
      const offset = (query.page - 1) * query.pageSize;

      const sortColumnSql = PACKAGE_SORT_SQL[query.sortBy] ?? 'qp.paket_id';
      const sortDirSql = query.sortDir === 'desc' ? 'DESC' : 'ASC';
      const orderBySql =
        sortColumnSql === 'qp.paket_id'
          ? `ORDER BY qp.paket_id ${sortDirSql}, qp.id ASC`
          : `ORDER BY ${sortColumnSql} ${sortDirSql} NULLS LAST, qp.paket_id ASC, qp.id ASC`;

      const result = await withVerifiedSessionDbContext(
        pool,
        caller.claimContext,
        async (tx) => {
          const periodRes = await tx.query<{ period_id: string }>(
            `SELECT period_id FROM public.exam_periods WHERE is_current = TRUE LIMIT 1;`
          );
          const activePeriodId = periodRes.rows[0]?.period_id ?? null;

          const baseConds: string[] = [];
          const baseParams: unknown[] = [];
          if (caller.role === 'ADMIN') {
            baseConds.push('qp.archived_at IS NULL');
          }
          if (query.periodScope === 'ACTIVE_ONLY' && activePeriodId) {
            baseParams.push(activePeriodId);
            baseConds.push(`(qp.period_id IS NULL OR btrim(qp.period_id) = '' OR qp.period_id = $${baseParams.length})`);
          }
          const baseWhere = baseConds.length > 0 ? `WHERE ${baseConds.join(' AND ')}` : '';

          const mapelRes = await tx.query<{ mapel: string }>(
            `SELECT DISTINCT qp.mapel FROM public.question_packages qp ${baseWhere} ORDER BY qp.mapel ASC;`,
            baseParams
          );
          const distinctMapel = mapelRes.rows
            .map((r) => String(r.mapel ?? '').trim())
            .filter(Boolean);

          const afterSearchConds = [...baseConds];
          const afterSearchParams = [...baseParams];
          if (cleanSearch) {
            afterSearchParams.push(`%${escapeIlikePattern(cleanSearch)}%`);
            const pIdx = afterSearchParams.length;
            afterSearchConds.push(
              `(qp.paket_id ILIKE $${pIdx} ESCAPE '\\' OR qp.nama_paket ILIKE $${pIdx} ESCAPE '\\' OR qp.mapel ILIKE $${pIdx} ESCAPE '\\')`
            );
          }
          if (cleanMapel && cleanMapel !== 'ALL') {
            afterSearchParams.push(cleanMapel);
            afterSearchConds.push(`qp.mapel = $${afterSearchParams.length}`);
          }
          const afterSearchWhere = afterSearchConds.length > 0 ? `WHERE ${afterSearchConds.join(' AND ')}` : '';

          const gradeFacetRes = await tx.query<{ grade_bucket: string; cnt: number }>(
            `SELECT COALESCE(NULLIF(btrim(qp.grade), ''), 'UMUM') AS grade_bucket, count(*)::int AS cnt FROM public.question_packages qp ${afterSearchWhere} GROUP BY 1;`,
            afterSearchParams
          );
          const gradeCounts = { X: 0, XI: 0, XII: 0, UMUM: 0 };
          let totalForGradeTabs = 0;
          for (const row of gradeFacetRes.rows) {
            const cnt = Number(row.cnt) || 0;
            totalForGradeTabs += cnt;
            if (row.grade_bucket === 'X' || row.grade_bucket === 'XI' || row.grade_bucket === 'XII' || row.grade_bucket === 'UMUM') {
              gradeCounts[row.grade_bucket] += cnt;
            }
          }

          const afterGradeConds = [...afterSearchConds];
          const afterGradeParams = [...afterSearchParams];
          if (query.grade !== 'ALL') {
            if (query.grade === 'UMUM') {
              afterGradeConds.push(`(qp.grade IS NULL OR btrim(qp.grade) = '' OR qp.grade = 'UMUM')`);
            } else {
              afterGradeParams.push(query.grade);
              afterGradeConds.push(`qp.grade = $${afterGradeParams.length}`);
            }
          }
          const afterGradeWhere = afterGradeConds.length > 0 ? `WHERE ${afterGradeConds.join(' AND ')}` : '';

          const statusFacetRes = await tx.query<{ status: string; cnt: number }>(
            `SELECT qp.status, count(*)::int AS cnt FROM public.question_packages qp ${afterGradeWhere} GROUP BY qp.status;`,
            afterGradeParams
          );
          const statusCounts = { ALL: 0, AKTIF: 0, DRAFT: 0, NONAKTIF: 0 };
          for (const row of statusFacetRes.rows) {
            const cnt = Number(row.cnt) || 0;
            statusCounts.ALL += cnt;
            if (row.status === 'AKTIF' || row.status === 'DRAFT' || row.status === 'NONAKTIF') {
              statusCounts[row.status] += cnt;
            }
          }

          const finalConds = [...afterGradeConds];
          const finalParams = [...afterGradeParams];
          if (query.status !== 'ALL') {
            finalParams.push(query.status);
            finalConds.push(`qp.status = $${finalParams.length}`);
          }
          const finalWhere = finalConds.length > 0 ? `WHERE ${finalConds.join(' AND ')}` : '';
          const totalCount = query.status === 'ALL' ? statusCounts.ALL : statusCounts[query.status];
          const totalPages = Math.max(1, Math.ceil(totalCount / query.pageSize));

          const limitIdx = finalParams.length + 1;
          const offsetIdx = finalParams.length + 2;
          const pageRes = await tx.query<{
            id: string;
            paket_id: string;
            nama_paket: string;
            mapel: string;
            deskripsi: string;
            durasi_menit: number;
            mode_default: 'OFFICIAL' | 'PRACTICE' | 'BOTH';
            show_score_after_submit: boolean;
            allow_practice_review?: boolean;
            status: 'AKTIF' | 'NONAKTIF' | 'DRAFT';
            period_id?: string | null;
            grade?: string | null;
            academic_year?: string | null;
            semester?: 'GANJIL' | 'GENAP' | 'LAINNYA' | null;
            exam_type?: string | null;
            package_variant?: string | null;
          }>(
            `SELECT qp.id, qp.paket_id, qp.nama_paket, qp.mapel, qp.deskripsi, qp.durasi_menit, qp.mode_default, qp.show_score_after_submit, qp.allow_practice_review, qp.status, qp.period_id, qp.grade, qp.academic_year, qp.semester, qp.exam_type, qp.package_variant FROM public.question_packages qp ${finalWhere} ${orderBySql} LIMIT $${limitIdx}::int OFFSET $${offsetIdx}::int;`,
            [...finalParams, query.pageSize, offset]
          );

          const paketIds = pageRes.rows.map((r) => r.paket_id);
          const activeQ = new Map<string, number>();
          const totalQ = new Map<string, number>();
          const activeAtt = new Map<string, number>();
          const totalAtt = new Map<string, number>();

          if (paketIds.length > 0) {
            const qCountsRes = await tx.query<{
              paket_id: string;
              active_question_count: number;
              total_question_count: number;
            }>(
              `SELECT paket_id, active_question_count, total_question_count FROM public.rpc_list_package_question_counts($1::text[]);`,
              [paketIds]
            );
            const attSumRes = await tx.query<{
              paket_id: string;
              active_attempt_count: number;
              total_attempt_count: number;
            }>(
              `SELECT paket_id, active_attempt_count, total_attempt_count FROM public.rpc_package_attempt_summary($1::text[]);`,
              [paketIds]
            );
            for (const c of qCountsRes.rows) {
              activeQ.set(c.paket_id, Number(c.active_question_count) || 0);
              totalQ.set(c.paket_id, Number(c.total_question_count) || 0);
            }
            for (const s of attSumRes.rows) {
              activeAtt.set(s.paket_id, Number(s.active_attempt_count) || 0);
              totalAtt.set(s.paket_id, Number(s.total_attempt_count) || 0);
            }
          }

          const rows = pageRes.rows.map((pkg) => ({
            ...pkg,
            active_question_count: activeQ.get(pkg.paket_id) ?? 0,
            total_question_count: totalQ.get(pkg.paket_id) ?? 0,
            active_attempt_count: activeAtt.get(pkg.paket_id) ?? 0,
            total_attempt_count: totalAtt.get(pkg.paket_id) ?? 0,
          }));

          return {
            rows,
            totalCount,
            page: query.page,
            pageSize: query.pageSize,
            totalPages,
            activePeriodId,
            facets: {
              totalForGradeTabs,
              gradeCounts,
              statusCounts,
              distinctMapel,
            },
          };
        },
        {
          requiredRoles: CATALOG_ALLOWED_ROLES,
          allowMustChangePassword: false,
          statementTimeoutMs: 10_000,
        }
      );

      return sendSecureCatalogJson(reply, 200, result);
    } catch (err) {
      return mapPgErrorToGatewayReply(err, reply, request.id);
    }
  });

  app.get(ADMIN_CATALOG_QUESTIONS_PATH, async (request, reply) => {
    try {
      const caller = await authenticateCatalogCaller(request, authService, config);
      const parsed = QuestionsQuerySchema.safeParse((request.query as Record<string, unknown> | undefined) ?? {});
      if (!parsed.success) {
        throw new GatewayError(
          'INVALID_CATALOG_QUERY',
          400,
          parsed.error.issues[0]?.message ?? 'Parameter paginasi bank soal tidak valid.'
        );
      }
      const query = parsed.data;
      const cleanPaket = query.paketId.trim();
      const cleanSearch = query.search.trim();
      const offset = (query.page - 1) * query.pageSize;

      const sortColumnSql = QUESTION_SORT_SQL[query.sortBy] ?? 'q.urutan';
      const sortDirSql = query.sortDir === 'desc' ? 'DESC' : 'ASC';
      const orderBySql =
        sortColumnSql === 'q.urutan'
          ? `ORDER BY q.urutan ${sortDirSql}, q.id_soal ASC, q.id ASC`
          : `ORDER BY ${sortColumnSql} ${sortDirSql} NULLS LAST, q.urutan ASC, q.id_soal ASC, q.id ASC`;

      const filterConds: string[] = [];
      const filterParams: unknown[] = [cleanPaket];
      if (query.jenisSoal !== 'ALL') {
        filterParams.push(query.jenisSoal);
        filterConds.push(`q.jenis_soal = $${filterParams.length}`);
      }
      if (query.status !== 'ALL') {
        filterParams.push(query.status);
        filterConds.push(`q.status = $${filterParams.length}`);
      }
      if (cleanSearch) {
        filterParams.push(`%${escapeIlikePattern(cleanSearch)}%`);
        const pIdx = filterParams.length;
        filterConds.push(
          `(q.id_soal ILIKE $${pIdx} ESCAPE '\\' OR q.kunci_jawaban ILIKE $${pIdx} ESCAPE '\\' OR regexp_replace(COALESCE(q.pertanyaan_html, ''), '<[^>]+>', ' ', 'g') ILIKE $${pIdx} ESCAPE '\\')`
        );
      }
      const filteredPred = filterConds.length > 0 ? filterConds.join(' AND ') : 'TRUE';
      const filteredWhere = filterConds.length > 0 ? `WHERE ${filteredPred}` : '';

      const result = await withVerifiedSessionDbContext(
        pool,
        caller.claimContext,
        async (tx) => {
          const limitIdx = filterParams.length + 1;
          const offsetIdx = filterParams.length + 2;
          const combinedRes = await tx.query<{
            total_in_package: number;
            active_question_count: number;
            inactive_question_count: number;
            max_urutan: number;
            filtered_total: number;
            rows_json: Record<string, unknown>[];
          }>(
            `WITH base AS MATERIALIZED (
              SELECT q.id, q.package_id, q.paket_id, q.id_soal, q.urutan, q.jenis_soal, q.pertanyaan_html, q.opsi_a, q.opsi_b, q.opsi_c, q.opsi_d, q.opsi_e, q.kunci_jawaban, q.media_keys, q.poin, q.status, q.pembahasan, q.created_at, q.updated_at
              FROM public.rpc_admin_list_questions($1::text) q
            ),
            summary AS (
              SELECT
                count(*)::int AS total_in_package,
                count(*) FILTER (WHERE q.status = 'AKTIF')::int AS active_question_count,
                count(*) FILTER (WHERE q.status <> 'AKTIF')::int AS inactive_question_count,
                COALESCE(max(q.urutan), 0)::int AS max_urutan,
                count(*) FILTER (WHERE ${filteredPred})::int AS filtered_total
              FROM base q
            ),
            paged AS (
              SELECT q.id, q.package_id, q.paket_id, q.id_soal, q.urutan, q.jenis_soal, q.pertanyaan_html, q.opsi_a, q.opsi_b, q.opsi_c, q.opsi_d, q.opsi_e, q.kunci_jawaban, q.media_keys, q.poin, q.status, q.pembahasan, q.created_at, q.updated_at
              FROM base q
              ${filteredWhere}
              ${orderBySql}
              LIMIT $${limitIdx}::int OFFSET $${offsetIdx}::int
            )
            SELECT
              summary.total_in_package,
              summary.active_question_count,
              summary.inactive_question_count,
              summary.max_urutan,
              summary.filtered_total,
              COALESCE((SELECT jsonb_agg(row_to_json(q) ${orderBySql}) FROM paged q), '[]'::jsonb) AS rows_json
            FROM summary;`,
            [...filterParams, query.pageSize, offset]
          );
          const sRow = combinedRes.rows[0];
          const totalInPackage = Number(sRow?.total_in_package) || 0;
          const activeQuestionCount = Number(sRow?.active_question_count) || 0;
          const inactiveQuestionCount = Number(sRow?.inactive_question_count) || 0;
          const maxUrutan = Number(sRow?.max_urutan) || 0;
          const totalCount = Number(sRow?.filtered_total) || 0;
          const totalPages = Math.max(1, Math.ceil(totalCount / query.pageSize));
          const rawRows = Array.isArray(sRow?.rows_json) ? sRow.rows_json : [];
          const periodArchivedClause = caller.role === 'ADMIN' ? ' AND qp.archived_at IS NULL' : '';
          const pkgRes = await tx.query<{
            id: string;
            paket_id: string;
            nama_paket: string;
            mapel: string;
            deskripsi: string;
            durasi_menit: number;
            mode_default: 'OFFICIAL' | 'PRACTICE' | 'BOTH';
            show_score_after_submit: boolean;
            allow_practice_review?: boolean;
            status: 'AKTIF' | 'NONAKTIF' | 'DRAFT';
            period_id?: string | null;
            grade?: string | null;
            academic_year?: string | null;
            semester?: 'GANJIL' | 'GENAP' | 'LAINNYA' | null;
            exam_type?: string | null;
            package_variant?: string | null;
          }>(
            `SELECT qp.id, qp.paket_id, qp.nama_paket, qp.mapel, qp.deskripsi, qp.durasi_menit, qp.mode_default, qp.show_score_after_submit, qp.allow_practice_review, qp.status, qp.period_id, qp.grade, qp.academic_year, qp.semester, qp.exam_type, qp.package_variant FROM public.question_packages qp WHERE qp.paket_id = $1::text${periodArchivedClause} LIMIT 1;`,
            [cleanPaket]
          );
          const attRes = await tx.query<{
            paket_id: string;
            active_attempt_count: number;
            total_attempt_count: number;
          }>(
            `SELECT paket_id, active_attempt_count, total_attempt_count FROM public.rpc_package_attempt_summary($1::text[]);`,
            [[cleanPaket]]
          );

          const rows = rawRows.map((q) => ({
            ...q,
            poin: Number(q.poin) || 1,
            media_keys: Array.isArray(q.media_keys) ? q.media_keys : [],
          }));
          const attRow = attRes.rows.find((a) => a.paket_id === cleanPaket) ?? attRes.rows[0];
          const activeAttemptCount = Number(attRow?.active_attempt_count) || 0;
          const totalAttemptCount = Number(attRow?.total_attempt_count) || 0;
          const rawMeta = pkgRes.rows[0];
          await recordBestEffortQbankAudit(tx, {
            paketId: cleanPaket,
            mapel: rawMeta?.mapel ?? null,
            actionType: 'SENSITIVE_READ',
            itemCount: rows.length,
            summary: `GET catalog questions page=${query.page} size=${query.pageSize}`,
          });
          const packageMeta = rawMeta
            ? {
                ...rawMeta,
                active_question_count: activeQuestionCount,
                total_question_count: totalInPackage,
                active_attempt_count: activeAttemptCount,
                total_attempt_count: totalAttemptCount,
              }
            : null;

          return {
            packageMeta,
            rows,
            totalCount,
            page: query.page,
            pageSize: query.pageSize,
            totalPages,
            activeAttemptCount,
            summary: {
              totalInPackage,
              activeQuestionCount,
              inactiveQuestionCount,
              maxUrutan,
            },
          };
        },
        {
          requiredRoles: CATALOG_ALLOWED_ROLES,
          allowMustChangePassword: false,
          statementTimeoutMs: 10_000,
        }
      );

      return sendSecureCatalogJson(reply, 200, result);
    } catch (err) {
      return mapPgErrorToGatewayReply(err, reply, request.id);
    }
  });

  app.post(ADMIN_CATALOG_EXPORT_INTENT_PATH, async (request, reply) => {
    try {
      const caller = await authenticateCatalogCaller(request, authService, config);
      const rawParams = (request.params as { paketId?: unknown } | undefined) ?? {};
      const cleanPaket = typeof rawParams.paketId === 'string' ? rawParams.paketId.trim() : '';
      if (!cleanPaket || cleanPaket.length > 128) {
        throw new GatewayError('INVALID_CATALOG_QUERY', 400, 'Kode paket soal tidak valid.');
      }

      const parsedBody = ExportIntentBodySchema.safeParse(request.body ?? {});
      if (!parsedBody.success) {
        throw new GatewayError(
          'INVALID_CATALOG_QUERY',
          400,
          parsedBody.error.issues[0]?.message ?? 'Parameter niat ekspor bank soal tidak valid.'
        );
      }
      const body = parsedBody.data;

      const result = await withVerifiedSessionDbContext(
        pool,
        caller.claimContext,
        async (tx) => {
          const pkgRes = await tx.query<{
            paket_id: string;
            mapel: string;
            authorized: boolean;
            server_now?: string;
          }>(
            `SELECT qp.paket_id, qp.mapel,
              CASE WHEN $2::text = 'ADMIN' THEN TRUE ELSE public.sl5_is_assigned_teacher_subject(qp.mapel) END AS authorized,
              clock_timestamp() AS server_now
             FROM public.question_packages qp
             WHERE qp.paket_id = $1::text
               AND ($2::text <> 'ADMIN' OR qp.archived_at IS NULL)
             LIMIT 1;`,
            [cleanPaket, caller.role]
          );
          const pkg = pkgRes.rows[0];
          if (!pkg) {
            if (caller.role === 'GURU') {
              throw new GatewayError(
                'FORBIDDEN',
                403,
                'Akses ekspor ditolak: paket soal tidak tersedia atau di luar cakupan mapel Anda.'
              );
            }
            throw new GatewayError('NOT_FOUND', 404, 'Paket soal tidak ditemukan.');
          }
          if (!pkg.authorized) {
            throw new GatewayError(
              'FORBIDDEN',
              403,
              'Akses ekspor ditolak: paket soal berada di luar mata pelajaran penugasan Anda.'
            );
          }

          const quota = consumeExportQuota(caller.userId, Date.now());
          if (!quota.allowed) {
            throw new GatewayError(
              'EXPORT_QUOTA_EXCEEDED',
              429,
              'Batas kuota ekspor bank soal sementara terlampaui. Tunggu beberapa menit sebelum mencoba lagi.',
              {
                extraHeaders: {
                  'Retry-After': String(quota.retryAfterSec),
                },
                details: {
                  retryAfterSeconds: quota.retryAfterSec,
                  windowSeconds: Math.floor(EXPORT_QUOTA_WINDOW_MS / 1000),
                },
              }
            );
          }

          await tx.query(
            `SELECT public._sl10_record_qbank_access_audit($1::text, $2::text, 'BULK_EXPORT', $3::int, $4::text);`,
            [
              cleanPaket,
              pkg.mapel,
              body.itemCount,
              `POST export-intent format=${body.format}${body.reason ? ` reason=${body.reason}` : ''}`,
            ]
          );

          return {
            ok: true,
            paketId: cleanPaket,
            mapel: pkg.mapel,
            format: body.format,
            itemCount: body.itemCount,
            remainingQuota: quota.remainingQuota,
            windowSeconds: Math.floor(EXPORT_QUOTA_WINDOW_MS / 1000),
            recordedAt: pkg.server_now ?? new Date().toISOString(),
          };
        },
        {
          requiredRoles: CATALOG_ALLOWED_ROLES,
          allowMustChangePassword: false,
          statementTimeoutMs: 8_000,
        }
      );

      return sendSecureCatalogJson(reply, 200, result);
    } catch (err) {
      return mapPgErrorToGatewayReply(err, reply, request.id);
    }
  });
}
