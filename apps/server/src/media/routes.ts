import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { withVerifiedSessionDbContext } from '../auth/internalAuthDb.js';
import type { AuthService } from '../auth/service.js';
import type { AuthDbPool } from '../auth/types.js';
import type { ServerConfig } from '../config/env.js';
import { DbTransactionRolledBackError } from '../db/context.js';
import {
  executeStaffAcxInTransaction,
  prepareStaffAcxMutation,
  withDurableMediaMaintenanceFence,
  withRecoveredMediaMaintenanceFence,
} from '../gateway/acxGuard.js';
import { GatewayError } from '../gateway/errors.js';
import { assertOfficialEnvironmentRequest, authenticateGatewayCaller, authenticateOfficialGatewayClaimsOnly } from '../simulation/routes.js';
import {
  callVerifiedJsonRpc,
  mapSl5Error,
  sendSl5Error,
  sendSl5Json,
  throwIfRpcRejected,
} from '../sl5/http.js';
import { MediaStoreError, safeErrorCode, type LocalMediaStore, type MediaJournalEntry, type StagedUpload } from './localStore.js';
import {
  EXAM_MEDIA_BUCKET,
  EXAM_MEDIA_EXCEPTIONAL_MAX_BYTES,
  EXAM_MEDIA_EXCEPTIONAL_ROLES,
  EXAM_MEDIA_STANDARD_MAX_BYTES,
  MAX_EXAM_MEDIA_BYTES,
  MEDIA_ID_SEGMENT_REGEX,
  buildExamMediaKey,
  decodeStrictBase64,
  isAllowedMediaMime,
  parseExamMediaKey,
  resolveExamMediaBudget,
  validateExamMediaContent,
} from './objectKey.js';
import { reconcileMediaJournal, summarizeMediaJournal, type MediaRegistryFact } from './reconcile.js';

export const MEDIA_GUARD_PATH = '/functions/exam-media-guard';
/**
 * SL6: JSON base64 upload of the 500 KiB absolute budget (512,000 bytes -> 682,668 base64 chars) plus a bounded
 * envelope (ids, file name, budget, justification, ACX fields). Larger bodies are refused by Fastify (413) before
 * any decoding, so memory per upload stays bounded.
 */
export const MEDIA_UPLOAD_BODY_LIMIT_BYTES = 700_000;

/**
 * SL5 client contract for media management (consumed by the SL6 adaptor; documented for SL6/SL11):
 *   - Same endpoint and response fields as the historical edge function (`key`, `url`, `mime_type`, `size_bytes`,
 *     `sha256_hex`, `deduplicated`).
 *   - Media mutations are MANUAL_STAFF_OPERATIONs: `X-Action-Confirmed: true` + `Idempotency-Key` are mandatory;
 *     retirement additionally requires reauthentication (`X-Reauth-Password`) and is blocked while exams are ACTIVE.
 *   - Authorization is server-side and subject-scoped (ADMIN: all subjects; GURU: officially assigned subjects).
 */
export const SL5_MEDIA_CLIENT_CONTRACT = Object.freeze({
  endpoint: MEDIA_GUARD_PATH,
  uploadEncoding: 'application/json (base64)',
  /** SL6 absolute maximum for a new object (500 KiB). Historical objects up to 2 MiB stay deliverable unchanged. */
  maxImageBytes: EXAM_MEDIA_EXCEPTIONAL_MAX_BYTES,
  standardImageBytes: EXAM_MEDIA_STANDARD_MAX_BYTES,
  budgetField: 'media_budget',
  budgets: ['STANDARD', 'EXCEPTIONAL'] as const,
  exceptionalReasonField: 'exceptional_reason',
  exceptionalRoles: EXAM_MEDIA_EXCEPTIONAL_ROLES,
  uploadRequires: ['X-Action-Confirmed: true', 'Idempotency-Key'],
  retireRequires: ['X-Action-Confirmed: true', 'Idempotency-Key', 'X-Reauth-Password'],
  ambiguousCommitErrorCode: 'MEDIA_COMMIT_OUTCOME_UNKNOWN',
  retryGuidance: 'Retry an ambiguous upload/retirement with the SAME Idempotency-Key.',
});

export interface MediaRoutesDeps {
  readonly config: ServerConfig;
  readonly pool: AuthDbPool;
  readonly authService: AuthService;
  readonly store: LocalMediaStore | null;
}

function mediaHeaders(contentType: string, delivery: 'X-ACCEL' | 'NODE-STREAM'): Record<string, string> {
  return {
    'Content-Type': contentType,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, no-store, no-cache, must-revalidate',
    Pragma: 'no-cache',
    Vary: 'Authorization',
    'X-MAS-Media-Auth': 'PER-REQUEST',
    'X-MAS-Media-Delivery': delivery,
  };
}

function storageDisabled(reply: FastifyReply, request: FastifyRequest): FastifyReply {
  return sendSl5Error(
    reply,
    request,
    503,
    'MEDIA_STORAGE_DISABLED_FAIL_CLOSED',
    'Fitur penyimpanan media soal masih dinonaktifkan secara aman (503 fail-closed).'
  );
}

function publicMediaUrl(config: ServerConfig, key: string): string {
  return `${config.server.publicOrigin}${MEDIA_GUARD_PATH}?key=${encodeURIComponent(key)}`;
}

export function registerMediaRoutes(app: FastifyInstance, deps: MediaRoutesDeps): void {
  const { config, pool, authService, store } = deps;
  const media = config.media;
  let inflightReads = 0;
  let reconcileRunning = false;

  // ------------------------------------------------------------------ GET (authorized delivery)
  app.get(MEDIA_GUARD_PATH, async (request, reply) => {
    const q = (request.query ?? {}) as { key?: unknown };
    const parsed = parseExamMediaKey(typeof q.key === 'string' ? q.key : '');
    if (!parsed) {
      return sendSl5Error(reply, request, 403, 'FORBIDDEN', 'Akses berkas ujian ditolak.');
    }
    if (!store || !media) {
      return storageDisabled(reply, request);
    }
    if (inflightReads >= media.maxInflightReads) {
      return sendSl5Error(reply, request, 503, 'MEDIA_UPSTREAM_BUSY', 'Server media sedang melayani banyak peserta. Gambar akan dimuat ulang otomatis.');
    }
    inflightReads += 1;
    let released = false;
    const releaseRead = () => {
      if (!released) {
        released = true;
        inflightReads = Math.max(0, inflightReads - 1);
      }
    };
    let streamOwnsSlot = false;
    try {
      const claimOnly = authenticateOfficialGatewayClaimsOnly(request, authService, config);
      const callerCtx = claimOnly
        ? { claimContext: claimOnly.claimContext }
        : await (async () => {
            const ctx = await authenticateGatewayCaller(request, authService, config, { allowMustChangePassword: false });
            assertOfficialEnvironmentRequest(request, ctx);
            return ctx;
          })();
      await store.init();

      // Zero-second positive cache: authorization (role/account/SAS/attempt/assignment/package/env) is evaluated
      // for EVERY request inside a single verified-session transaction (FD-PERF-01).
      const decision = await callVerifiedJsonRpc<Record<string, unknown>>(
        pool,
        callerCtx,
        `SELECT public.rpc_sl5_authorize_exam_media_object($1) AS result;`,
        [parsed.key],
        { requiredRoles: ['ADMIN', 'GURU', 'PENGAWAS', 'SISWA'], statementTimeoutMs: 5_000 }
      );
      if (!decision || decision.allowed !== true) {
        if (decision && decision.reason === 'STORAGE_DISABLED') {
          return storageDisabled(reply, request);
        }
        return sendSl5Error(reply, request, 403, 'FORBIDDEN', 'Anda tidak berhak mengakses media soal ini.');
      }
      const mime = decision.mime_type;
      const size = Number(decision.size_bytes);
      if (decision.object_key !== parsed.key || !isAllowedMediaMime(mime) || !Number.isSafeInteger(size) || size <= 0) {
        return sendSl5Error(reply, request, 503, 'MEDIA_UPSTREAM_BUSY', 'Metadata media tidak lengkap; coba lagi.');
      }

      if (media.delivery === 'x-accel-redirect') {
        await store.verifyLiveObject(parsed.key, size);
        for (const [k, v] of Object.entries(mediaHeaders(mime, 'X-ACCEL'))) reply.header(k, v);
        reply.header('X-Accel-Redirect', store.xAccelUri(parsed.key, media.xAccelPrefix));
        return reply.code(200).send('');
      }

      const { stream, size: verifiedSize } = await store.openLiveObjectStream(parsed.key, size);
      // The bounded read slot covers the whole body transfer (released on stream close/error), not only authorization.
      streamOwnsSlot = true;
      stream.once('close', releaseRead);
      stream.once('error', releaseRead);
      for (const [k, v] of Object.entries(mediaHeaders(mime, 'NODE-STREAM'))) reply.header(k, v);
      reply.header('Content-Length', String(verifiedSize));
      return reply.code(200).send(stream);
    } catch (err) {
      return mapSl5Error(err, reply, request, { unknownAs503: true, busyCode: 'MEDIA_UPSTREAM_BUSY' });
    } finally {
      if (!streamOwnsSlot) releaseRead();
    }
  });

  // ------------------------------------------------------------------ POST (subject-scoped upload, CF-05)
  app.post(MEDIA_GUARD_PATH, { bodyLimit: MEDIA_UPLOAD_BODY_LIMIT_BYTES }, async (request, reply) => {
    let releaseSlot: (() => void) | null = null;
    let intentId: string | null = null;
    let staged: StagedUpload | null = null;
    let journal: MediaJournalEntry | null = null;
    let published = false;
    let mutationCompleted = false;
    let objectKey: string | null = null;
    try {
      const authCtx = await authenticateGatewayCaller(request, authService, config, { allowMustChangePassword: false });
      assertOfficialEnvironmentRequest(request, authCtx);
      if (!['ADMIN', 'GURU', 'PENGAWAS'].includes(authCtx.session.role)) {
        throw new GatewayError('FORBIDDEN_ROLE', 403, 'Peran ini tidak berhak mengelola media soal.');
      }
      if (!store || !media) {
        return storageDisabled(reply, request);
      }
      const body = request.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new GatewayError('INVALID_BODY', 400, 'Payload JSON tidak valid.');
      }
      const b = body as Record<string, unknown>;
      const paketId = typeof b.paket_id === 'string' ? b.paket_id.trim() : '';
      const idSoal = typeof b.id_soal === 'string' ? b.id_soal.trim() : '';
      if (!MEDIA_ID_SEGMENT_REGEX.test(paketId) || !MEDIA_ID_SEGMENT_REGEX.test(idSoal)) {
        throw new GatewayError('INVALID_IDS', 400, 'paket_id dan id_soal wajib diisi valid.');
      }
      const fileName = typeof b.file_name === 'string' ? b.file_name.slice(0, 200) : 'gambar-soal.png';
      // The body limit already bounds the payload; the decode ceiling is a second, independent memory bound.
      const bytes = decodeStrictBase64(b.base64, MAX_EXAM_MEDIA_BYTES);
      if (!bytes) {
        throw new GatewayError(b.base64 ? 'INVALID_BASE64' : 'MISSING_DATA', 400, 'Data gambar kosong atau encoding base64 tidak valid.');
      }
      // SL6 owner-approved budget, decided on the decoded byte length BEFORE any header inspection or storage.
      const budgetDecision = resolveExamMediaBudget({
        requestedBudget: b.media_budget,
        exceptionalReason: b.exceptional_reason,
        sizeBytes: bytes.length,
        role: authCtx.session.role,
      });
      if (!budgetDecision.ok) {
        throw new GatewayError(budgetDecision.code, budgetDecision.status, budgetDecision.message, { details: budgetDecision.details });
      }
      const v = validateExamMediaContent({
        bytes,
        declaredMime: typeof b.mime_type === 'string' ? b.mime_type : null,
        fileName,
        maxBytes: budgetDecision.limitBytes,
      });
      if (!v.ok) {
        throw new GatewayError(v.code, 400, v.message);
      }

      const guard = await prepareStaffAcxMutation({
        request,
        authCtx,
        authService,
        policy: {
          actionName: 'MEDIA_UPLOAD',
          requiresConfirmationForStaff: true,
          requiresReauth: false,
          blockedDuringActiveExam: false,
          recordContinuityState: true,
        },
        canonicalPayload: {
          paket_id: paketId,
          id_soal: idSoal,
          mime_type: v.mimeType,
          sha256_hex: v.sha256Hex,
          size_bytes: v.sizeBytes,
          media_budget: budgetDecision.budget,
          exceptional_reason: budgetDecision.exceptionalReason,
        },
        targetId: `${paketId}/${idSoal}`,
        affectedCount: 1,
        bodyConfirmFlag: b._confirm,
        bodyIdempotencyKey: b._idempotency_key,
      });

      await store.init();
      releaseSlot = store.acquireUploadSlot();
      intentId = store.newIntentId();
      store.markIntentActive(intentId);
      staged = await store.stageBytes(intentId, bytes, v.sha256Hex);
      const stagedUpload = staged;
      const currentIntent = intentId;
      let dedupe: Record<string, unknown> | null = null;

      const txExec = await executeStaffAcxInTransaction<Record<string, unknown>>({
        pool,
        authCtx,
        guard,
        targetResource: MEDIA_GUARD_PATH,
        requiredRoles: ['ADMIN', 'GURU', 'PENGAWAS'],
        statementTimeoutMs: 15_000,
        executeMutation: async (tx) => {
          const pre = throwIfRpcRejected(
            (
              await tx.query<{ result: Record<string, unknown> }>(
                `SELECT public.rpc_sl5_media_upload_preflight($1, $2, $3, $4, $5::int) AS result;`,
                [paketId, idSoal, v.sha256Hex, v.mimeType, v.sizeBytes]
              )
            ).rows[0]?.result,
            'Unggahan media ditolak oleh otorisasi mata pelajaran server.'
          );
          if (pre.deduplicated === true) {
            dedupe = pre;
            return {
              result: pre,
              auditSummary: {
                paket_id: paketId,
                id_soal: idSoal,
                subject_mapel: pre.subject_mapel ?? null,
                object_key: pre.object_key ?? null,
                mime_type: pre.mime_type ?? null,
                size_bytes: pre.size_bytes ?? null,
                sha256_hex: pre.sha256_hex ?? null,
                deduplicated: true,
                actor_role: pre.actor_role ?? null,
              },
              responseStatusForIdem: 200,
            };
          }
          objectKey = buildExamMediaKey({ paketId, idSoal, fileName, mimeType: v.mimeType });
          journal = store.newJournalEntry({
            intentId: currentIntent,
            kind: 'UPLOAD',
            state: 'UPLOAD_PUBLISH_PENDING_COMMIT',
            objectKey,
            sha256Hex: v.sha256Hex,
            sizeBytes: v.sizeBytes,
            mimeType: v.mimeType,
            actorUserId: authCtx.session.userId,
          });
          await store.writeJournal(journal);
          await store.publishStaged(stagedUpload, objectKey);
          published = true;
          const reg = throwIfRpcRejected(
            (
              await tx.query<{ result: Record<string, unknown> }>(
                `SELECT public.rpc_sl5_register_exam_media_asset($1, $2, $3, $4, $5::int, $6) AS result;`,
                [objectKey, paketId, idSoal, v.mimeType, v.sizeBytes, v.sha256Hex]
              )
            ).rows[0]?.result,
            'Registrasi media ditolak server.'
          );
          if (reg.inserted !== true) {
            // Defensive: the advisory lock makes this unreachable; our object stays unreferenced => definitive path.
            throw new GatewayError('MEDIA_DEDUPE_RACE', 409, 'Media identik baru saja terdaftar; ulangi permintaan.');
          }
          mutationCompleted = true;
          return {
            result: reg,
            auditSummary: {
              paket_id: paketId,
              id_soal: idSoal,
              subject_mapel: reg.subject_mapel ?? null,
              object_key: objectKey,
              mime_type: v.mimeType,
              size_bytes: v.sizeBytes,
              sha256_hex: v.sha256Hex,
              deduplicated: false,
              actor_role: authCtx.session.role,
              media_budget: budgetDecision.budget,
              exceptional_reason: budgetDecision.exceptionalReason,
            },
            responseStatusForIdem: 201,
          };
        },
      });

      if (txExec.idempotentReplay) {
        await store.discardStaged(stagedUpload);
        const s = txExec.cachedResponseSummary;
        const key = typeof s.object_key === 'string' ? s.object_key : '';
        return sendSl5Json(reply, 200, {
          ok: true,
          idempotentReplay: true,
          deduplicated: s.deduplicated === true,
          bucket: EXAM_MEDIA_BUCKET,
          key,
          url: key ? publicMediaUrl(config, key) : null,
          mime_type: s.mime_type ?? null,
          size_bytes: s.size_bytes ?? null,
          sha256_hex: s.sha256_hex ?? null,
        });
      }

      const dedupeHit = dedupe as Record<string, unknown> | null;
      if (dedupeHit) {
        await store.discardStaged(stagedUpload);
        const key = String(dedupeHit.object_key ?? '');
        return sendSl5Json(reply, 200, {
          ok: true,
          deduplicated: true,
          bucket: EXAM_MEDIA_BUCKET,
          key,
          url: publicMediaUrl(config, key),
          mime_type: dedupeHit.mime_type,
          size_bytes: dedupeHit.size_bytes,
          sha256_hex: dedupeHit.sha256_hex,
        });
      }

      // Committed: the journal entry is closed; a failure to remove it is harmless (reconcile resolves "committed").
      try {
        await store.removeJournal(currentIntent);
      } catch (cleanupErr) {
        request.log.warn({ reqId: request.id, code: safeErrorCode(cleanupErr) }, 'SL5 media journal close deferred to reconcile');
      }
      const key = objectKey as string | null;
      return sendSl5Json(reply, 201, {
        ok: true,
        bucket: EXAM_MEDIA_BUCKET,
        key,
        url: key ? publicMediaUrl(config, key) : null,
        mime_type: v.mimeType,
        size_bytes: v.sizeBytes,
        sha256_hex: v.sha256Hex,
        image_width: v.width,
        image_height: v.height,
        media_budget: budgetDecision.budget,
        budget_limit_bytes: budgetDecision.limitBytes,
        // Reported, never rewritten server-side (EXIF orientation safety); SL6 client re-encoding strips metadata.
        metadata_detected: v.metadataDetected,
      });
    } catch (err) {
      if (store && intentId) {
        const outcome = await resolveFailedUpload({
          store,
          err,
          intentId,
          staged,
          journal,
          published,
          mutationCompleted,
          objectKey,
        });
        if (outcome.cleanupErrorCode) {
          request.log.error({ reqId: request.id, cleanup: outcome.cleanupErrorCode }, 'SL5 media cleanup/reconcile marker failure');
        }
        if (outcome.ambiguous) {
          return sendSl5Error(
            reply,
            request,
            503,
            'MEDIA_COMMIT_OUTCOME_UNKNOWN',
            'Status penyimpanan media tidak dapat dipastikan. Berkas tidak dihapus; ulangi dengan Idempotency-Key yang sama.',
            outcome.cleanupErrorCode ? { cleanupStatus: 'FAILED_SURFACED' } : {}
          );
        }
      }
      return mapSl5Error(err, reply, request);
    } finally {
      if (releaseSlot) releaseSlot();
      if (store && intentId) store.markIntentInactive(intentId);
    }
  });

  // ------------------------------------------------------------------ DELETE (non-destructive retirement)
  app.delete(MEDIA_GUARD_PATH, async (request, reply) => {
    let intentId: string | null = null;
    let journal: MediaJournalEntry | null = null;
    let mutationCompleted = false;
    try {
      const authCtx = await authenticateGatewayCaller(request, authService, config, { allowMustChangePassword: false });
      assertOfficialEnvironmentRequest(request, authCtx);
      if (!['ADMIN', 'GURU', 'PENGAWAS'].includes(authCtx.session.role)) {
        throw new GatewayError('FORBIDDEN_ROLE', 403, 'Peran ini tidak berhak mengelola media soal.');
      }
      const q = (request.query ?? {}) as { key?: unknown };
      const parsed = parseExamMediaKey(typeof q.key === 'string' ? q.key : '');
      if (!parsed) {
        throw new GatewayError('INVALID_KEY', 400, 'Key objek tidak valid.');
      }
      if (!store || !media) {
        return storageDisabled(reply, request);
      }
      const guard = await prepareStaffAcxMutation({
        request,
        authCtx,
        authService,
        policy: {
          actionName: 'MEDIA_RETIRE',
          requiresConfirmationForStaff: true,
          requiresReauth: true,
          blockedDuringActiveExam: true,
        },
        canonicalPayload: { object_key: parsed.key },
        targetId: parsed.key,
        affectedCount: 1,
      });
      await store.init();
      intentId = store.newIntentId();
      store.markIntentActive(intentId);
      journal = store.newJournalEntry({
        intentId,
        kind: 'RETIRE',
        state: 'RETIRE_PENDING_COMMIT',
        objectKey: parsed.key,
        actorUserId: authCtx.session.userId,
      });
      await store.writeJournal(journal);

      const txExec = await executeStaffAcxInTransaction<Record<string, unknown>>({
        pool,
        authCtx,
        guard,
        targetResource: MEDIA_GUARD_PATH,
        requiredRoles: ['ADMIN', 'GURU', 'PENGAWAS'],
        statementTimeoutMs: 15_000,
        executeMutation: async (tx) => {
          const r = throwIfRpcRejected(
            (
              await tx.query<{ result: Record<string, unknown> }>(
                `SELECT public.rpc_sl5_retire_exam_media_asset($1, $2) AS result;`,
                [parsed.key, 'MEDIA_DELETE_REQUEST']
              )
            ).rows[0]?.result,
            'Penghapusan media ditolak oleh aturan referensi/otorisasi server.'
          );
          mutationCompleted = true;
          return {
            result: r,
            auditSummary: {
              object_key: parsed.key,
              paket_id: r.paket_id ?? null,
              subject_mapel: r.subject_mapel ?? null,
              sha256_hex: r.sha256_hex ?? null,
              size_bytes: r.size_bytes ?? null,
              retirement_id: r.retirement_id ?? null,
              bytes_disposition: 'RETAINED_ON_DISK',
              actor_role: authCtx.session.role,
            },
            responseStatusForIdem: 200,
          };
        },
      });

      if (txExec.idempotentReplay) {
        await store.removeJournal(intentId);
        return sendSl5Json(reply, 200, { ok: true, deleted_key: parsed.key, idempotentReplay: true, bytes_disposition: 'RETAINED_ON_DISK' });
      }

      // The retirement is committed in PostgreSQL. Move retained bytes later under the durable reconciliation fence.
      return sendSl5Json(reply, 200, {
        ok: true,
        deleted_key: parsed.key,
        retired: true,
        bytes_disposition: 'RETAINED_ON_DISK',
        bytes_relocation: 'PENDING_RECONCILE',
      });
    } catch (err) {
      if (store && intentId && journal) {
        const ambiguous = mutationCompleted && !(err instanceof DbTransactionRolledBackError);
        try {
          if (ambiguous) {
            await store.updateJournalState(journal, 'RETIRE_COMMIT_AMBIGUOUS', safeErrorCode(err));
          } else {
            await store.removeJournal(intentId);
          }
        } catch (markErr) {
          request.log.error({ reqId: request.id, code: safeErrorCode(markErr) }, 'SL5 retire journal marker failure');
        }
        if (ambiguous) {
          return sendSl5Error(
            reply,
            request,
            503,
            'MEDIA_COMMIT_OUTCOME_UNKNOWN',
            'Status penghapusan media tidak dapat dipastikan; berkas tetap disimpan. Ulangi dengan Idempotency-Key yang sama.'
          );
        }
      }
      return mapSl5Error(err, reply, request);
    } finally {
      if (store && intentId) store.markIntentInactive(intentId);
    }
  });

  // ------------------------------------------------------------------ Admin reconciliation (CF-05)
  app.post('/api/media/reconcile', async (request, reply) => {
    try {
      const authCtx = await authenticateGatewayCaller(request, authService, config, { allowMustChangePassword: false });
      assertOfficialEnvironmentRequest(request, authCtx);
      if (authCtx.session.role !== 'ADMIN') {
        throw new GatewayError('FORBIDDEN_ROLE', 403, 'Rekonsiliasi media hanya untuk Admin.');
      }
      if (!store || !media) {
        return storageDisabled(reply, request);
      }
      if (reconcileRunning) {
        throw new GatewayError('MEDIA_RECONCILE_IN_PROGRESS', 409, 'Rekonsiliasi media sedang berjalan.');
      }
      reconcileRunning = true;
      try {
        const b = (request.body && typeof request.body === 'object' ? request.body : {}) as Record<string, unknown>;
        const guard = await prepareStaffAcxMutation({
          request,
          authCtx,
          authService,
          policy: {
            actionName: 'MEDIA_RECONCILE',
            requiresConfirmationForStaff: true,
            requiresReauth: true,
            blockedDuringActiveExam: true,
            recordContinuityState: true,
          },
          canonicalPayload: { scope: 'MEDIA_JOURNAL' },
          targetId: 'MEDIA_JOURNAL',
          affectedCount: 1,
          bodyConfirmFlag: b._confirm,
          bodyIdempotencyKey: b._idempotency_key,
        });
        await store.init();
        const txExec = await withDurableMediaMaintenanceFence(pool, authCtx, (maintenanceFenceId, verifyBudget) =>
          executeStaffAcxInTransaction<Record<string, unknown>>({
            pool,
            authCtx,
            guard,
            targetResource: '/api/media/reconcile',
            requiredRoles: ['ADMIN'],
            statementTimeoutMs: 30_000,
            maintenanceFenceId,
            executeMutation: async (tx) => {
              const report = await reconcileMediaJournal(store, async (keys) => {
                const res = await tx.query<{ result: { items?: MediaRegistryFact[] } }>(
                  `SELECT public.rpc_sl5_media_reconcile_lookup($1::text[]) AS result;`,
                  [keys]
                );
                return res.rows[0]?.result?.items ?? [];
              }, { sweepStaging: false, maxEntries: 25, beforeIntentMutation: verifyBudget });
              const summary = { ...report, failures: report.failures.slice(0, 50) } as unknown as Record<string, unknown>;
              return { result: summary, auditSummary: { ...summary, failures: report.failures.length }, responseStatusForIdem: 200 };
            },
          })
        );
        if (txExec.idempotentReplay) {
          return sendSl5Json(reply, 200, { ...txExec.cachedResponseSummary, idempotentReplay: true });
        }
        return sendSl5Json(reply, 200, { ok: true, ...txExec.result });
      } finally {
        reconcileRunning = false;
      }
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  // ------------------------------------------------------------------ Admin fence inspection & recovery (A01/A09)
  app.get('/api/media/reconcile/fence', async (request, reply) => {
    try {
      const authCtx = await authenticateGatewayCaller(request, authService, config, { allowMustChangePassword: false });
      assertOfficialEnvironmentRequest(request, authCtx);
      if (authCtx.session.role !== 'ADMIN') {
        throw new GatewayError('FORBIDDEN_ROLE', 403, 'Status penanda pemeliharaan media hanya untuk Admin.');
      }
      const status = await withVerifiedSessionDbContext(
        pool,
        authCtx.claimContext,
        async (tx) => {
          const res = await tx.query<{ status: Record<string, unknown> }>(
            `SELECT public.rpc_get_media_maintenance_fence_status() AS status;`
          );
          return res.rows[0]?.status ?? { active: false, fence_id: null };
        },
        { requiredRoles: ['ADMIN'], statementTimeoutMs: 5_000 }
      );
      return sendSl5Json(reply, 200, { ok: true, ...status });
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  app.post('/api/media/reconcile/recover', async (request, reply) => {
    try {
      const authCtx = await authenticateGatewayCaller(request, authService, config, { allowMustChangePassword: false });
      assertOfficialEnvironmentRequest(request, authCtx);
      if (authCtx.session.role !== 'ADMIN') {
        throw new GatewayError('FORBIDDEN_ROLE', 403, 'Pemulihan penanda pemeliharaan media hanya untuk Admin.');
      }
      if (!store || !media) {
        return storageDisabled(reply, request);
      }
      const b = (request.body && typeof request.body === 'object' && !Array.isArray(request.body)
        ? request.body
        : {}) as Record<string, unknown>;
      const expectedFenceId = typeof b.expected_fence_id === 'string' ? b.expected_fence_id.trim() : '';
      const reason = typeof b.reason === 'string' ? b.reason.trim() : '';
      const allowTakeover = b.takeover_revoked_session === true;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(expectedFenceId)) {
        throw new GatewayError('INPUT_INVALID', 400, 'ID penanda pemeliharaan (expected_fence_id) harus berupa UUID yang valid.');
      }
      if (reason.length < 10 || reason.length > 300) {
        throw new GatewayError('INPUT_INVALID', 400, 'Alasan pemulihan penanda wajib diisi (10-300 karakter).');
      }
      if (reconcileRunning) {
        throw new GatewayError('MEDIA_RECONCILE_IN_PROGRESS', 409, 'Rekonsiliasi media sedang berjalan.');
      }
      reconcileRunning = true;
      try {
        const guard = await prepareStaffAcxMutation({
          request,
          authCtx,
          authService,
          policy: {
            actionName: 'MEDIA_RECONCILE_RECOVER',
            requiresConfirmationForStaff: true,
            requiresReauth: true,
            blockedDuringActiveExam: true,
            recordContinuityState: true,
          },
          canonicalPayload: {
            scope: 'MEDIA_JOURNAL_RECOVER',
            expected_fence_id: expectedFenceId.toLowerCase(),
            takeover_revoked_session: allowTakeover,
            reason,
          },
          targetId: expectedFenceId.toLowerCase(),
          affectedCount: 1,
          bodyConfirmFlag: b._confirm,
          bodyReauthPassword: b._reauth_password,
          bodyIdempotencyKey: b._idempotency_key,
        });
        await store.init();
        const txExec = await withRecoveredMediaMaintenanceFence(
          pool,
          authCtx,
          { expectedFenceId: expectedFenceId.toLowerCase(), reason, allowTakeover },
          (recovery, verifyBudget) =>
            executeStaffAcxInTransaction<Record<string, unknown>>({
              pool,
              authCtx,
              guard,
              targetResource: '/api/media/reconcile/recover',
              requiredRoles: ['ADMIN'],
              statementTimeoutMs: 30_000,
              ...(recovery.activeFenceId ? { maintenanceFenceId: recovery.activeFenceId } : {}),
              executeMutation: async (tx) => {
                if (recovery.alreadyClear) {
                  const summary: Record<string, unknown> = {
                    recovered: false,
                    alreadyClear: true,
                    expectedFenceId: expectedFenceId.toLowerCase(),
                    reasonLength: reason.length,
                  };
                  return { result: summary, auditSummary: summary, responseStatusForIdem: 200 };
                }
                const report = await reconcileMediaJournal(
                  store,
                  async (keys) => {
                    const res = await tx.query<{ result: { items?: MediaRegistryFact[] } }>(
                      `SELECT public.rpc_sl5_media_reconcile_lookup($1::text[]) AS result;`,
                      [keys]
                    );
                    return res.rows[0]?.result?.items ?? [];
                  },
                  { sweepStaging: false, maxEntries: 25, beforeIntentMutation: verifyBudget }
                );
                const summary: Record<string, unknown> = {
                  recovered: true,
                  alreadyClear: false,
                  mode: recovery.mode ?? null,
                  previousFenceId: recovery.previousFenceId ?? expectedFenceId.toLowerCase(),
                  activeFenceId: recovery.activeFenceId ?? null,
                  previousActorUserId: recovery.previousActorUserId ?? null,
                  previousActorSessionId: recovery.previousActorSessionId ?? null,
                  ...report,
                  failures: report.failures.slice(0, 50),
                };
                return {
                  result: summary,
                  auditSummary: { ...summary, reason, failures: report.failures.length },
                  responseStatusForIdem: 200,
                };
              },
            })
        );
        if (txExec.idempotentReplay) {
          return sendSl5Json(reply, 200, { ...txExec.cachedResponseSummary, idempotentReplay: true });
        }
        return sendSl5Json(reply, 200, { ok: true, ...txExec.result });
      } finally {
        reconcileRunning = false;
      }
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });

  // ------------------------------------------------------------------ Read-only status (MO telemetry, Admin)
  app.get('/api/media/status', async (request, reply) => {
    try {
      const authCtx = await authenticateGatewayCaller(request, authService, config, { allowMustChangePassword: false });
      assertOfficialEnvironmentRequest(request, authCtx);
      if (authCtx.session.role !== 'ADMIN') {
        throw new GatewayError('FORBIDDEN_ROLE', 403, 'Status media hanya untuk Admin.');
      }
      if (!store || !media) {
        return sendSl5Json(reply, 200, { configured: false, delivery: null, serverNow: new Date().toISOString() });
      }
      await store.init();
      const journalSummary = await summarizeMediaJournal(store);
      return sendSl5Json(reply, 200, {
        configured: true,
        delivery: media.delivery,
        store: store.stats(),
        freeBytes: await store.freeBytes(),
        minFreeBytes: store.minFreeBytes,
        journalPending: journalSummary.pending,
        journalCorrupt: journalSummary.corrupt,
        inflightReads,
        serverNow: new Date().toISOString(),
      });
    } catch (err) {
      return mapSl5Error(err, reply, request);
    }
  });
}

/**
 * CF-05 failure classification for uploads:
 *   - nothing published   => discard the owned staging file; close the journal (nothing to reconcile).
 *   - published, DEFINITIVELY not committed (error raised before COMMIT was attempted, or COMMIT returned ROLLBACK)
 *                         => quarantine the unreferenced object (moved aside, never deleted).
 *   - published, outcome UNKNOWN (failure after the mutation completed: audit/idempotency finalization/COMMIT)
 *                         => keep the object in place, mark the journal AMBIGUOUS for conservative reconciliation.
 * The original error is always preserved by the caller; cleanup failures are returned (never swallowed).
 */
export async function resolveFailedUpload(args: {
  store: LocalMediaStore;
  err: unknown;
  intentId: string;
  staged: StagedUpload | null;
  journal: MediaJournalEntry | null;
  published: boolean;
  mutationCompleted: boolean;
  objectKey: string | null;
}): Promise<{ ambiguous: boolean; cleanupErrorCode: string | null }> {
  const { store, err, intentId, staged, journal, published, mutationCompleted, objectKey } = args;
  if (!published) {
    let cleanup: string | null = null;
    if (staged) cleanup = await store.discardStaged(staged);
    if (journal) {
      try {
        await store.removeJournal(intentId);
      } catch (jErr) {
        cleanup = cleanup ?? `JOURNAL_${safeErrorCode(jErr)}`;
      }
    }
    return { ambiguous: false, cleanupErrorCode: cleanup };
  }
  const definitive = err instanceof DbTransactionRolledBackError || !mutationCompleted;
  if (definitive && objectKey && journal) {
    try {
      await store.quarantineLiveObject(objectKey, intentId, 'DEFINITIVE_ROLLBACK');
      await store.removeJournal(intentId);
      return { ambiguous: false, cleanupErrorCode: null };
    } catch (qErr) {
      try {
        await store.updateJournalState(journal, 'UPLOAD_ROLLBACK_QUARANTINE_FAILED', safeErrorCode(qErr));
      } catch (markErr) {
        return { ambiguous: false, cleanupErrorCode: `QUARANTINE_${safeErrorCode(qErr)}+JOURNAL_${safeErrorCode(markErr)}` };
      }
      return { ambiguous: false, cleanupErrorCode: `QUARANTINE_${safeErrorCode(qErr)}` };
    }
  }
  if (journal) {
    try {
      await store.updateJournalState(journal, 'UPLOAD_COMMIT_AMBIGUOUS', err instanceof MediaStoreError ? err.code : safeErrorCode(err));
    } catch (markErr) {
      return { ambiguous: true, cleanupErrorCode: `JOURNAL_${safeErrorCode(markErr)}` };
    }
  }
  return { ambiguous: true, cleanupErrorCode: null };
}
