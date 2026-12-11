import type { FastifyReply } from 'fastify';
import { AuthServiceError } from '../auth/types.js';
import {
  DbCommitAmbiguousError,
  DbContextValidationError,
  DbTransactionRolledBackError,
} from '../db/context.js';

export interface GatewayErrorDetails {
  [key: string]: unknown;
}

export class GatewayError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: GatewayErrorDetails;
  readonly extraHeaders?: Record<string, string>;

  constructor(
    code: string,
    statusCode: number,
    message: string,
    options?: {
      details?: GatewayErrorDetails;
      extraHeaders?: Record<string, string>;
    }
  ) {
    super(message);
    this.name = 'GatewayError';
    this.code = code;
    this.statusCode = statusCode;
    if (options?.details !== undefined) {
      this.details = options.details;
    }
    if (options?.extraHeaders !== undefined) {
      this.extraHeaders = options.extraHeaders;
    }
  }
}

function getPgStringField(err: unknown, key: 'code' | 'message' | 'constraint'): string {
  if (!err || typeof err !== 'object') return '';
  const val = (err as Record<string, unknown>)[key];
  return typeof val === 'string' ? val : '';
}

function sanitizeSafePgMessage(pgMessage: string, fallbackMessage: string): string {
  const clean = pgMessage.trim();
  if (!clean) return fallbackMessage;
  if (
    /permission denied for (table|schema|column|function|sequence|relation)/i.test(clean) ||
    /violates row-level security policy/i.test(clean)
  ) {
    return fallbackMessage;
  }
  if (/\b(SELECT|INSERT|UPDATE|DELETE|FROM|JOIN|pg_catalog|pg_)\b/.test(clean)) {
    return fallbackMessage;
  }
  return clean.slice(0, 400);
}

export function mapPgErrorToGatewayReply(
  err: unknown,
  reply: FastifyReply,
  requestId: string
): FastifyReply {
  if (err instanceof GatewayError) {
    if (err.extraHeaders) {
      for (const [k, v] of Object.entries(err.extraHeaders)) {
        reply.header(k, v);
      }
    }
    return reply.code(err.statusCode).send({
      error: err.code,
      code: err.code,
      message: err.message,
      ...(err.details ?? {}),
      requestId,
    });
  }

  if (err instanceof AuthServiceError) {
    if (err.extraHeaders) {
      for (const [k, v] of Object.entries(err.extraHeaders)) {
        reply.header(k, v);
      }
    }
    return reply.code(err.statusCode).send({
      error: err.code,
      code: err.code,
      message: err.message,
      ...(err.details ?? {}),
      requestId,
    });
  }

  if (err instanceof DbContextValidationError) {
    return reply.code(400).send({
      error: err.code,
      code: err.code,
      message: err.message,
      requestId,
    });
  }

  if (err instanceof DbTransactionRolledBackError) {
    return reply.code(409).send({
      error: err.code,
      code: err.code,
      confirmedRollback: true,
      commitOutcomeAmbiguous: false,
      message: err.message,
      requestId,
    });
  }

  if (err instanceof DbCommitAmbiguousError) {
    return reply.code(503).send({
      error: err.code,
      code: err.code,
      confirmedRollback: false,
      commitOutcomeAmbiguous: true,
      message: err.message,
      requestId,
    });
  }

  const pgCode = getPgStringField(err, 'code');
  const pgMsg = getPgStringField(err, 'message');
  const prefixMatch = pgMsg.trim().match(/^([A-Z][A-Z0-9_]{2,60})\s*:/);
  const pgPrefixCode = prefixMatch ? prefixMatch[1] : undefined;

  if (pgCode === '55000') {
    const state = pgPrefixCode ?? pgMsg;
    const messages = new Map([
      ['EXAM_PERIOD_NOT_READY', 'Lengkapi persiapan dan periksa kembali kesiapan ujian sebelum menerbitkan.'],
      ['EXAM_PERIOD_SESSIONS_UNFINISHED', 'Selesaikan atau nonaktifkan sesi yang tersisa sebelum mengarsipkan ujian.'],
      ['EXAM_REQUIREMENT_SESSION_CLOSED', 'Pilih sesi yang masih dapat disiapkan dan belum sedang dikerjakan.'],
      ['EXAM_SESSION_STILL_IN_PROGRESS', 'Tunggu peserta selesai mengerjakan sebelum menutup sesi atau mengubah jam selesai.'],
    ]);
    const message = messages.get(state);
    if (message) return reply.code(409).send({ error: state, code: state, message, requestId });
  }

  if (pgMsg === 'EXAM_EXECUTION_OWNED_ELSEWHERE' || pgMsg === 'EXAM_EXECUTION_ALREADY_ACTIVE') {
    return reply.code(409).send({
      error: pgMsg,
      code: pgMsg,
      message: 'Ujian sedang aktif. Jika berpindah perangkat, hubungi Admin Sekolah untuk memindahkan hak pelaksanaan.',
      requestId,
    });
  }

  if (pgPrefixCode === 'MINUTES_FINALIZED_LOCKED') {
    return reply.code(409).send({
      error: 'MINUTES_FINALIZED_LOCKED',
      code: pgCode || '42501',
      message: sanitizeSafePgMessage(
        pgMsg,
        'Berita acara ruang sudah difinalisasi dan terkunci. Tambahkan catatan adendum bila diperlukan.'
      ),
      requestId,
    });
  }

  if (pgCode === '42501') {
    const mapped42501Error =
      pgPrefixCode === 'ATTENDANCE_REQUIRED_FOR_ADMISSION' ||
      pgPrefixCode === 'SESSION_TOKEN_EXPIRED' ||
      pgPrefixCode === 'APPEND_ONLY_EVIDENCE_PROTECTED' ||
      pgPrefixCode === 'PRACTICE_REVIEW_OFFICIAL_FORBIDDEN' ||
      pgPrefixCode === 'PRACTICE_REVIEW_DISABLED' ||
      pgPrefixCode === 'OFFICIAL_EXAM_REUSE_BLOCKED'
        ? pgPrefixCode
        : 'FORBIDDEN';
    return reply.code(403).send({
      error: mapped42501Error,
      code: '42501',
      message: sanitizeSafePgMessage(
        pgMsg,
        'Akses ditolak oleh kebijakan keamanan atau di luar kewenangan akun Anda.'
      ),
      requestId,
    });
  }

  if (pgCode === 'P0002') {
    return reply.code(404).send({
      error: 'NOT_FOUND',
      code: 'P0002',
      message: sanitizeSafePgMessage(pgMsg, 'Data atau sasaran yang diminta tidak ditemukan.'),
      requestId,
    });
  }

  if (pgCode === '23505') {
    return reply.code(409).send({
      error: 'DUPLICATE_CONFLICT',
      code: '23505',
      message: sanitizeSafePgMessage(
        pgMsg,
        'Data konflik atau duplikat sudah terdaftar.'
      ),
      requestId,
    });
  }

  if (pgCode === '23503') {
    return reply.code(409).send({
      error: 'FOREIGN_KEY_CONFLICT',
      code: '23503',
      message: sanitizeSafePgMessage(
        pgMsg,
        'Data masih terkait dengan entitas induk atau riwayat ujian yang lain.'
      ),
      requestId,
    });
  }

  if (pgCode === '23514' || pgCode === '23502') {
    return reply.code(400).send({
      error: 'CHECK_CONSTRAINT_VIOLATION',
      code: pgCode,
      message: sanitizeSafePgMessage(
        pgMsg,
        'Isian data tidak memenuhi aturan validasi atau kolom wajib server.'
      ),
      requestId,
    });
  }

  if (pgCode === '22023' || pgCode === '22P02' || pgCode === '22001' || pgCode === '22007') {
    const mapped22023Error =
      pgPrefixCode === 'UNLOCK_REASON_REQUIRED'
        ? pgPrefixCode
        : 'INPUT_INVALID';
    return reply.code(400).send({
      error: mapped22023Error,
      code: pgCode,
      message: sanitizeSafePgMessage(pgMsg, 'Format parameter masukan tidak valid.'),
      requestId,
    });
  }

  if (pgCode === '57014') {
    return reply.code(504).send({
      error: 'QUERY_TIMEOUT',
      code: '57014',
      message: 'Permintaan database melebihi batas waktu eksekusi aman. Silakan ulangi dengan filter yang lebih spesifik.',
      requestId,
    });
  }

  if (pgCode === '55P03' || pgCode === '40P01' || pgCode === '40001') {
    return reply.code(409).send({
      error: 'CONCURRENCY_CONFLICT',
      code: pgCode,
      message: 'Data sedang diperbarui oleh proses lain secara bersamaan. Silakan muat ulang dan coba lagi.',
      requestId,
    });
  }

  throw err;
}

const EXAM_ENGINE_FORBIDDEN_CODES = new Set([
  'ATTEMPT_BLOCKED',
  'FORBIDDEN_STAFF_ANSWER_MUTATION',
  'CROSS_ATTEMPT_GRANT_FORBIDDEN',
  'GENERIC_TRANSFER_FORBIDDEN',
  'TRANSFER_TARGET_MISMATCH',
  'NETWORK_NOT_ALLOWED',
  'ATTENDANCE_REQUIRED_FOR_ADMISSION',
  'SESSION_TOKEN_EXPIRED',
  'APPEND_ONLY_EVIDENCE_PROTECTED',
  'PRACTICE_REVIEW_OFFICIAL_FORBIDDEN',
  'PRACTICE_REVIEW_DISABLED',
  'OFFICIAL_EXAM_REUSE_BLOCKED',
]);

const EXAM_ENGINE_NOT_FOUND_CODES = new Set([
  'RECOVERY_TRANSFER_NOT_FOUND',
]);

const EXAM_ENGINE_BAD_REQUEST_CODES = new Set([
  'INVALID_CONTINUITY_NONCE',
  'INPUT_INVALID',
  'INVALID_QUESTION_IN_BATCH',
  'REVISION_LEAP_REJECTED',
  'UNLOCK_REASON_REQUIRED',
]);

export function resolveExamRejectionHttpStatus(errorCode: string): number {
  const norm = errorCode.trim().toUpperCase();
  if (norm === 'TOKEN_ATTEMPTS_EXHAUSTED' || norm === 'HELP_REQUEST_COOLDOWN' || norm === 'EXPORT_QUOTA_EXCEEDED') return 429;
  if (norm === 'CLIENT_BUILD_OUTDATED') return 426;
  if (norm === 'MINUTES_FINALIZED_LOCKED' || norm === 'INSPECTION_HOLD_ACTIVE') return 409;
  if (norm === 'TOKEN_INVALID' || norm === 'TOKEN_EXPIRED' || norm === 'NO_ACTIVE_TOKEN') return 403;
  if (EXAM_ENGINE_FORBIDDEN_CODES.has(norm)) return 403;
  if (EXAM_ENGINE_NOT_FOUND_CODES.has(norm)) return 404;
  if (EXAM_ENGINE_BAD_REQUEST_CODES.has(norm)) return 400;
  return 409;
}

export function throwIfExamPayloadRejected(payload: unknown, fallbackMessage: string): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return;
  }
  const obj = payload as Record<string, unknown>;
  const rejected = obj.reconciled === false || obj.recorded === false || obj.granted === false;
  const rawCode = typeof obj.error_code === 'string' && obj.error_code.trim().length > 0
    ? obj.error_code.trim()
    : undefined;
  if (!rejected || !rawCode) {
    return;
  }
  const statusCode = resolveExamRejectionHttpStatus(rawCode);
  const message =
    typeof obj.message === 'string' && obj.message.trim().length > 0
      ? obj.message.trim()
      : fallbackMessage;
  throw new GatewayError(rawCode, statusCode, message, { details: obj });
}

