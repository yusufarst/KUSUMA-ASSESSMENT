// Strict authoritative save_answer_batch acknowledgement validator for SL10-RC11-R1.
// Mirrors `apps/web/src/lib/answerAckContract.ts` and the effective PostgreSQL `0025` SQL envelope.
// Zero external dependencies; runnable both as ESM import and standalone `--self-test`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_ANSWER_BATCH_SIZE = 250;
export const RECOGNIZED_ITEM_ACK_STATUSES = Object.freeze(['ACCEPTED', 'REPLAYED', 'STALE']);

const ISO_TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;

export function parseStrictIsoTimestamp(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const m = trimmed.match(ISO_TS_RE);
  if (!m) return null;
  const yr = Number(m[1]);
  const mo = Number(m[2]);
  const da = Number(m[3]);
  const hh = Number(m[4]);
  const mm = Number(m[5]);
  const ss = Number(m[6]);
  if (mo < 1 || mo > 12 || da < 1 || da > 31 || hh > 23 || mm > 59 || ss > 59) return null;
  const utcCheck = new Date(Date.UTC(yr, mo - 1, da, hh, mm, ss));
  if (
    utcCheck.getUTCFullYear() !== yr ||
    utcCheck.getUTCMonth() + 1 !== mo ||
    utcCheck.getUTCDate() !== da
  ) {
    return null;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

export function sameOptionalIsoInstant(a, b) {
  if (a === undefined || b === undefined) return false;
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  const pa = parseStrictIsoTimestamp(a);
  const pb = parseStrictIsoTimestamp(b);
  if (pa === null || pb === null) return false;
  return pa === pb;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isNonNegInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

export function normalizeLegacyAnswerString(legacyAnswer, answerJson) {
  if (typeof legacyAnswer === 'string') {
    const trimmed = legacyAnswer.trim().toUpperCase();
    if (trimmed.includes(',')) {
      const parts = trimmed.split(',').map((x) => x.trim().toUpperCase());
      if (parts.every((x) => x === 'B' || x === 'S' || x === '-')) {
        return parts.join(',');
      }
      return Array.from(new Set(parts.filter((x) => x !== '' && x !== '-')))
        .sort()
        .join(',');
    }
    return trimmed === '-' ? '' : trimmed;
  }
  if (isPlainObject(answerJson)) {
    if (typeof answerJson.value === 'string') {
      const val = answerJson.value.trim().toUpperCase();
      return val === '-' ? '' : val;
    }
    if (Array.isArray(answerJson.values)) {
      const vals = answerJson.values.map((v) => String(v ?? '').trim().toUpperCase());
      if (answerJson.type === 'BS' || vals.some((v) => v === 'B' || v === 'S' || v === '-')) {
        return vals.map((v) => (v === 'B' || v === 'S' ? v : '-')).join(',');
      }
      return Array.from(new Set(vals.filter((v) => v !== '' && v !== '-')))
        .sort()
        .join(',');
    }
  }
  return null;
}

function extractQuestionIdSet(arr, label) {
  if (arr === undefined) return { ok: true, ids: new Set() };
  if (!Array.isArray(arr)) return { ok: false, reason: `MALFORMED_${label.toUpperCase()}_NOT_ARRAY` };
  if (arr.length > MAX_ANSWER_BATCH_SIZE) return { ok: false, reason: `OVER_MAX_BATCH_${label.toUpperCase()}` };
  const ids = new Set();
  for (const item of arr) {
    if (!isPlainObject(item) || typeof item.id_soal !== 'string' || !item.id_soal.trim()) {
      return { ok: false, reason: `MALFORMED_ENTRY_IN_${label.toUpperCase()}` };
    }
    ids.add(item.id_soal.trim());
  }
  return { ok: true, ids };
}

function makeFailureOutcome(kind, reason, reqCtx, extra = {}) {
  const sentList = Array.isArray(reqCtx?.sentItems) ? reqCtx.sentItems : [];
  return {
    kind,
    validEnvelope: kind !== 'MALFORMED',
    allItemsConfirmed: false,
    isHeartbeatOnly: sentList.length === 0,
    reason,
    errorCode: extra.errorCode,
    attemptId: reqCtx?.attemptId ?? null,
    operationId: extra.operationId ?? null,
    replayedOp: Boolean(extra.replayedOp),
    serverNow: extra.serverNow ?? null,
    resetCount: extra.resetCount ?? null,
    answerResetAt: extra.answerResetAt,
    writerLeaseEpoch: extra.writerLeaseEpoch ?? null,
    confirmedCount: 0,
    staleCount: 0,
    missingIds: extra.missingIds ?? sentList.map((s) => s.id_soal),
    confirmedBySoal: {},
    staleBySoal: {},
  };
}

export function validateSaveAnswerBatchEnvelope(raw, reqCtx) {
  if (!reqCtx || !reqCtx.attemptId || typeof reqCtx.expectedOperationId !== 'string' || !reqCtx.expectedOperationId.trim()) {
    return makeFailureOutcome('MALFORMED', 'INVALID_REQUEST_CONTEXT', reqCtx);
  }
  if (!isNonNegInt(reqCtx.expectedResetCount) || !isNonNegInt(reqCtx.expectedWriterLeaseEpoch)) {
    return makeFailureOutcome('MALFORMED', 'INVALID_REQUEST_GENERATION_CONTEXT', reqCtx);
  }
  const sentItems = Array.isArray(reqCtx.sentItems) ? reqCtx.sentItems : null;
  if (!sentItems || sentItems.length > MAX_ANSWER_BATCH_SIZE) {
    return makeFailureOutcome('MALFORMED', 'REQUEST_EXCEEDS_MAX_BATCH_SIZE', reqCtx);
  }

  const sentById = new Map();
  for (const item of sentItems) {
    const id = typeof item?.id_soal === 'string' ? item.id_soal.trim() : '';
    if (!id || sentById.has(id) || !Number.isInteger(item.revision) || item.revision < 1) {
      return makeFailureOutcome('MALFORMED', 'INVALID_OR_DUPLICATE_SENT_ITEMS', reqCtx);
    }
    sentById.set(id, { ...item, id_soal: id });
  }

  if (!isPlainObject(raw)) {
    return makeFailureOutcome('MALFORMED', 'ENVELOPE_NOT_OBJECT', reqCtx);
  }
  if (typeof raw.saved !== 'boolean') {
    return makeFailureOutcome('MALFORMED', 'MISSING_OR_INVALID_SAVED_FLAG', reqCtx);
  }

  const serverNow = parseStrictIsoTimestamp(raw.server_now) !== null ? String(raw.server_now) : null;
  if (!serverNow) {
    return makeFailureOutcome('MALFORMED', 'MISSING_OR_INVALID_SERVER_NOW', reqCtx);
  }

  const srvResetCount = Object.hasOwn(raw, 'reset_count') && isNonNegInt(raw.reset_count) ? raw.reset_count : null;
  const srvHasResetAt = Object.hasOwn(raw, 'answer_reset_at');
  const srvResetAtValid =
    srvHasResetAt && (raw.answer_reset_at === null || parseStrictIsoTimestamp(raw.answer_reset_at) !== null);
  const srvResetAt = srvResetAtValid ? raw.answer_reset_at : undefined;
  const srvLeaseEpoch =
    Object.hasOwn(raw, 'writer_lease_epoch') && isNonNegInt(raw.writer_lease_epoch)
      ? raw.writer_lease_epoch
      : Object.hasOwn(raw, 'active_writer_lease_epoch') && isNonNegInt(raw.active_writer_lease_epoch)
        ? raw.active_writer_lease_epoch
        : null;

  if (raw.saved === false) {
    const reason =
      typeof raw.reason === 'string' && raw.reason.trim()
        ? raw.reason.trim()
        : typeof raw.error_code === 'string' && raw.error_code.trim()
          ? raw.error_code.trim()
          : 'DOMAIN_REJECTED';
    const errorCode =
      typeof raw.error_code === 'string' && raw.error_code.trim() ? raw.error_code.trim() : reason;
    return makeFailureOutcome('DOMAIN_REJECTED', reason, reqCtx, {
      errorCode,
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
      writerLeaseEpoch: srvLeaseEpoch,
    });
  }

  if (srvResetCount === null) {
    return makeFailureOutcome('MALFORMED', 'MISSING_OR_INVALID_RESET_COUNT', reqCtx, { serverNow });
  }
  if (!srvResetAtValid) {
    return makeFailureOutcome('MALFORMED', 'MISSING_OR_INVALID_ANSWER_RESET_AT', reqCtx, {
      serverNow,
      resetCount: srvResetCount,
    });
  }
  if (!Object.hasOwn(raw, 'writer_lease_epoch') || !isNonNegInt(raw.writer_lease_epoch)) {
    return makeFailureOutcome('MALFORMED', 'MISSING_OR_INVALID_WRITER_LEASE_EPOCH', reqCtx, {
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
    });
  }
  const returnedOpId = typeof raw.op_id === 'string' && raw.op_id.trim() ? raw.op_id.trim() : null;
  if (!returnedOpId) {
    return makeFailureOutcome('MALFORMED', 'MISSING_OPERATION_ID', reqCtx, {
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
      writerLeaseEpoch: raw.writer_lease_epoch,
    });
  }
  if (returnedOpId !== reqCtx.expectedOperationId.trim()) {
    return makeFailureOutcome('MALFORMED', 'OPERATION_ID_MISMATCH', reqCtx, {
      operationId: returnedOpId,
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
      writerLeaseEpoch: raw.writer_lease_epoch,
    });
  }
  if (typeof raw.replayed_op !== 'boolean') {
    return makeFailureOutcome('MALFORMED', 'MISSING_OR_INVALID_REPLAYED_OP', reqCtx, {
      operationId: returnedOpId,
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
      writerLeaseEpoch: raw.writer_lease_epoch,
    });
  }
  if (!Array.isArray(raw.item_acks)) {
    return makeFailureOutcome('MALFORMED', 'MISSING_ITEM_ACKS_ARRAY', reqCtx, {
      operationId: returnedOpId,
      replayedOp: raw.replayed_op,
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
      writerLeaseEpoch: raw.writer_lease_epoch,
    });
  }
  if (raw.item_acks.length > MAX_ANSWER_BATCH_SIZE) {
    return makeFailureOutcome('MALFORMED', 'ITEM_ACKS_EXCEEDS_MAX_BATCH', reqCtx, {
      operationId: returnedOpId,
      replayedOp: raw.replayed_op,
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
      writerLeaseEpoch: raw.writer_lease_epoch,
    });
  }

  if (srvResetCount !== reqCtx.expectedResetCount) {
    return makeFailureOutcome('CONTEXT_MISMATCH', 'RESET_COUNT_MISMATCH', reqCtx, {
      operationId: returnedOpId,
      replayedOp: raw.replayed_op,
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
      writerLeaseEpoch: raw.writer_lease_epoch,
    });
  }
  if (!sameOptionalIsoInstant(srvResetAt, reqCtx.expectedAnswerResetAt)) {
    return makeFailureOutcome('CONTEXT_MISMATCH', 'ANSWER_RESET_AT_MISMATCH', reqCtx, {
      operationId: returnedOpId,
      replayedOp: raw.replayed_op,
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
      writerLeaseEpoch: raw.writer_lease_epoch,
    });
  }
  if (raw.writer_lease_epoch !== reqCtx.expectedWriterLeaseEpoch) {
    return makeFailureOutcome('CONTEXT_MISMATCH', 'WRITER_LEASE_EPOCH_MISMATCH', reqCtx, {
      operationId: returnedOpId,
      replayedOp: raw.replayed_op,
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
      writerLeaseEpoch: raw.writer_lease_epoch,
    });
  }
  if (Object.hasOwn(raw, 'attempt_id') && raw.attempt_id !== reqCtx.attemptId) {
    return makeFailureOutcome('CONTEXT_MISMATCH', 'ATTEMPT_ID_MISMATCH', reqCtx, {
      operationId: returnedOpId,
      replayedOp: raw.replayed_op,
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
      writerLeaseEpoch: raw.writer_lease_epoch,
    });
  }

  const accCheck = extractQuestionIdSet(raw.accepted_items, 'accepted_items');
  if (!accCheck.ok) {
    return makeFailureOutcome('MALFORMED', accCheck.reason, reqCtx, {
      operationId: returnedOpId,
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
      writerLeaseEpoch: raw.writer_lease_epoch,
    });
  }
  const repCheck = extractQuestionIdSet(raw.replayed_items, 'replayed_items');
  if (!repCheck.ok) {
    return makeFailureOutcome('MALFORMED', repCheck.reason, reqCtx, {
      operationId: returnedOpId,
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
      writerLeaseEpoch: raw.writer_lease_epoch,
    });
  }
  const stlCheck = extractQuestionIdSet(raw.stale_items, 'stale_items');
  if (!stlCheck.ok) {
    return makeFailureOutcome('MALFORMED', stlCheck.reason, reqCtx, {
      operationId: returnedOpId,
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
      writerLeaseEpoch: raw.writer_lease_epoch,
    });
  }

  if (sentById.size === 0) {
    if (raw.item_acks.length > 0) {
      return makeFailureOutcome('MALFORMED', 'UNEXPECTED_ITEM_ACKS_FOR_EMPTY_BATCH', reqCtx, {
        operationId: returnedOpId,
        replayedOp: raw.replayed_op,
        serverNow,
        resetCount: srvResetCount,
        answerResetAt: srvResetAt,
        writerLeaseEpoch: raw.writer_lease_epoch,
      });
    }
    return {
      kind: 'HEARTBEAT_ACCEPTED',
      validEnvelope: true,
      allItemsConfirmed: false,
      isHeartbeatOnly: true,
      reason: 'HEARTBEAT_ACCEPTED',
      attemptId: reqCtx.attemptId,
      operationId: returnedOpId,
      replayedOp: raw.replayed_op,
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
      writerLeaseEpoch: raw.writer_lease_epoch,
      confirmedCount: 0,
      staleCount: 0,
      missingIds: [],
      confirmedBySoal: {},
      staleBySoal: {},
    };
  }

  if (raw.item_acks.length === 0) {
    return makeFailureOutcome('MALFORMED', 'EMPTY_ITEM_ACKS_FOR_NONEMPTY_BATCH', reqCtx, {
      operationId: returnedOpId,
      replayedOp: raw.replayed_op,
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
      writerLeaseEpoch: raw.writer_lease_epoch,
    });
  }

  const seenIds = new Set();
  const confirmedBySoal = {};
  const staleBySoal = {};
  let acceptedCount = 0;
  let replayedCount = 0;
  let staleCount = 0;

  for (const rawAck of raw.item_acks) {
    if (!isPlainObject(rawAck)) {
      return makeFailureOutcome('MALFORMED', 'ITEM_ACK_NOT_OBJECT', reqCtx, {
        operationId: returnedOpId,
        serverNow,
        resetCount: srvResetCount,
        answerResetAt: srvResetAt,
        writerLeaseEpoch: raw.writer_lease_epoch,
      });
    }
    const idSoal = typeof rawAck.id_soal === 'string' ? rawAck.id_soal.trim() : '';
    if (!idSoal) {
      return makeFailureOutcome('MALFORMED', 'ITEM_ACK_MISSING_QUESTION_ID', reqCtx, {
        operationId: returnedOpId,
        serverNow,
        resetCount: srvResetCount,
        answerResetAt: srvResetAt,
        writerLeaseEpoch: raw.writer_lease_epoch,
      });
    }
    if (seenIds.has(idSoal)) {
      return makeFailureOutcome('MALFORMED', `DUPLICATE_ITEM_ACK:${idSoal}`, reqCtx, {
        operationId: returnedOpId,
        serverNow,
        resetCount: srvResetCount,
        answerResetAt: srvResetAt,
        writerLeaseEpoch: raw.writer_lease_epoch,
      });
    }
    seenIds.add(idSoal);

    const sent = sentById.get(idSoal);
    if (!sent) {
      return makeFailureOutcome('MALFORMED', `UNEXPECTED_QUESTION_ID:${idSoal}`, reqCtx, {
        operationId: returnedOpId,
        serverNow,
        resetCount: srvResetCount,
        answerResetAt: srvResetAt,
        writerLeaseEpoch: raw.writer_lease_epoch,
      });
    }
    if (typeof rawAck.status !== 'string' || !RECOGNIZED_ITEM_ACK_STATUSES.includes(rawAck.status)) {
      return makeFailureOutcome('MALFORMED', `UNKNOWN_ACK_STATUS:${String(rawAck.status ?? '')}`, reqCtx, {
        operationId: returnedOpId,
        serverNow,
        resetCount: srvResetCount,
        answerResetAt: srvResetAt,
        writerLeaseEpoch: raw.writer_lease_epoch,
      });
    }
    const status = rawAck.status;
    if (!Number.isInteger(rawAck.revision) || rawAck.revision < 1) {
      return makeFailureOutcome('MALFORMED', `INVALID_SUBMITTED_REVISION:${idSoal}`, reqCtx, {
        operationId: returnedOpId,
        serverNow,
        resetCount: srvResetCount,
        answerResetAt: srvResetAt,
        writerLeaseEpoch: raw.writer_lease_epoch,
      });
    }
    if (rawAck.revision !== sent.revision) {
      return makeFailureOutcome('MALFORMED', `SUBMITTED_REVISION_MISMATCH:${idSoal}`, reqCtx, {
        operationId: returnedOpId,
        serverNow,
        resetCount: srvResetCount,
        answerResetAt: srvResetAt,
        writerLeaseEpoch: raw.writer_lease_epoch,
      });
    }
    if (!Number.isInteger(rawAck.server_revision) || rawAck.server_revision < 1) {
      return makeFailureOutcome('MALFORMED', `INVALID_SERVER_REVISION:${idSoal}`, reqCtx, {
        operationId: returnedOpId,
        serverNow,
        resetCount: srvResetCount,
        answerResetAt: srvResetAt,
        writerLeaseEpoch: raw.writer_lease_epoch,
      });
    }

    const ackNorm = normalizeLegacyAnswerString(rawAck.legacy_answer, rawAck.answer_json);
    const sentNorm = normalizeLegacyAnswerString(sent.legacy_answer, sent.answer_json);
    if (ackNorm !== null && sentNorm !== null && (status === 'ACCEPTED' || status === 'REPLAYED') && ackNorm !== sentNorm) {
      return makeFailureOutcome('MALFORMED', `CANONICAL_ANSWER_MISMATCH:${idSoal}`, reqCtx, {
        operationId: returnedOpId,
        serverNow,
        resetCount: srvResetCount,
        answerResetAt: srvResetAt,
        writerLeaseEpoch: raw.writer_lease_epoch,
      });
    }
    if (
      typeof rawAck.is_doubt === 'boolean' &&
      typeof sent.is_doubt === 'boolean' &&
      (status === 'ACCEPTED' || status === 'REPLAYED') &&
      rawAck.is_doubt !== sent.is_doubt
    ) {
      return makeFailureOutcome('MALFORMED', `DOUBT_FLAG_MISMATCH:${idSoal}`, reqCtx, {
        operationId: returnedOpId,
        serverNow,
        resetCount: srvResetCount,
        answerResetAt: srvResetAt,
        writerLeaseEpoch: raw.writer_lease_epoch,
      });
    }

    if (status === 'ACCEPTED' || status === 'REPLAYED') {
      if (rawAck.server_revision !== sent.revision) {
        return makeFailureOutcome('MALFORMED', `COMMITTED_SERVER_REVISION_MISMATCH:${idSoal}`, reqCtx, {
          operationId: returnedOpId,
          serverNow,
          resetCount: srvResetCount,
          answerResetAt: srvResetAt,
          writerLeaseEpoch: raw.writer_lease_epoch,
        });
      }
      if (stlCheck.ids.has(idSoal)) {
        return makeFailureOutcome('MALFORMED', `CONTRADICTORY_ACK_IN_STALE_ITEMS:${idSoal}`, reqCtx, {
          operationId: returnedOpId,
          serverNow,
          resetCount: srvResetCount,
          answerResetAt: srvResetAt,
          writerLeaseEpoch: raw.writer_lease_epoch,
        });
      }
      if (status === 'ACCEPTED') {
        if (raw.accepted_items !== undefined && !accCheck.ids.has(idSoal)) {
          return makeFailureOutcome('MALFORMED', `MISSING_FROM_ACCEPTED_ITEMS:${idSoal}`, reqCtx, {
            operationId: returnedOpId,
            serverNow,
            resetCount: srvResetCount,
            answerResetAt: srvResetAt,
            writerLeaseEpoch: raw.writer_lease_epoch,
          });
        }
        if (repCheck.ids.has(idSoal)) {
          return makeFailureOutcome('MALFORMED', `CONTRADICTORY_ACK_IN_REPLAYED_ITEMS:${idSoal}`, reqCtx, {
            operationId: returnedOpId,
            serverNow,
            resetCount: srvResetCount,
            answerResetAt: srvResetAt,
            writerLeaseEpoch: raw.writer_lease_epoch,
          });
        }
        acceptedCount += 1;
      } else {
        if (raw.replayed_items !== undefined && !repCheck.ids.has(idSoal)) {
          return makeFailureOutcome('MALFORMED', `MISSING_FROM_REPLAYED_ITEMS:${idSoal}`, reqCtx, {
            operationId: returnedOpId,
            serverNow,
            resetCount: srvResetCount,
            answerResetAt: srvResetAt,
            writerLeaseEpoch: raw.writer_lease_epoch,
          });
        }
        if (accCheck.ids.has(idSoal)) {
          return makeFailureOutcome('MALFORMED', `CONTRADICTORY_ACK_IN_ACCEPTED_ITEMS:${idSoal}`, reqCtx, {
            operationId: returnedOpId,
            serverNow,
            resetCount: srvResetCount,
            answerResetAt: srvResetAt,
            writerLeaseEpoch: raw.writer_lease_epoch,
          });
        }
        replayedCount += 1;
      }
      confirmedBySoal[idSoal] = {
        id_soal: idSoal,
        revision: sent.revision,
        status,
        server_revision: rawAck.server_revision,
        ...(ackNorm !== null ? { legacy_answer: ackNorm } : {}),
        ...(typeof rawAck.is_doubt === 'boolean' ? { is_doubt: rawAck.is_doubt } : {}),
      };
    } else {
      if (rawAck.server_revision <= sent.revision) {
        return makeFailureOutcome('MALFORMED', `STALE_SERVER_REVISION_NOT_GREATER:${idSoal}`, reqCtx, {
          operationId: returnedOpId,
          serverNow,
          resetCount: srvResetCount,
          answerResetAt: srvResetAt,
          writerLeaseEpoch: raw.writer_lease_epoch,
        });
      }
      if (accCheck.ids.has(idSoal) || repCheck.ids.has(idSoal)) {
        return makeFailureOutcome('MALFORMED', `CONTRADICTORY_STALE_IN_CONFIRMED_ITEMS:${idSoal}`, reqCtx, {
          operationId: returnedOpId,
          serverNow,
          resetCount: srvResetCount,
          answerResetAt: srvResetAt,
          writerLeaseEpoch: raw.writer_lease_epoch,
        });
      }
      if (raw.stale_items !== undefined && !stlCheck.ids.has(idSoal)) {
        return makeFailureOutcome('MALFORMED', `MISSING_FROM_STALE_ITEMS:${idSoal}`, reqCtx, {
          operationId: returnedOpId,
          serverNow,
          resetCount: srvResetCount,
          answerResetAt: srvResetAt,
          writerLeaseEpoch: raw.writer_lease_epoch,
        });
      }
      staleCount += 1;
      staleBySoal[idSoal] = {
        id_soal: idSoal,
        revision: sent.revision,
        status: 'STALE',
        server_revision: rawAck.server_revision,
        ...(ackNorm !== null ? { legacy_answer: ackNorm } : {}),
        ...(typeof rawAck.is_doubt === 'boolean' ? { is_doubt: rawAck.is_doubt } : {}),
      };
    }
  }

  const missingIds = [];
  for (const idSoal of sentById.keys()) {
    if (!seenIds.has(idSoal)) missingIds.push(idSoal);
  }
  if (missingIds.length > 0) {
    return makeFailureOutcome('MALFORMED', `INCOMPLETE_ITEM_ACK_COVERAGE:${missingIds.join(',')}`, reqCtx, {
      operationId: returnedOpId,
      replayedOp: raw.replayed_op,
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
      writerLeaseEpoch: raw.writer_lease_epoch,
      missingIds,
    });
  }

  if (raw.upserted_count !== undefined && raw.upserted_count !== acceptedCount) {
    return makeFailureOutcome('MALFORMED', 'CONTRADICTORY_UPSERTED_COUNT', reqCtx, {
      operationId: returnedOpId,
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
      writerLeaseEpoch: raw.writer_lease_epoch,
    });
  }
  if (raw.idempotent_replays !== undefined && raw.idempotent_replays !== replayedCount) {
    return makeFailureOutcome('MALFORMED', 'CONTRADICTORY_IDEMPOTENT_REPLAYS', reqCtx, {
      operationId: returnedOpId,
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
      writerLeaseEpoch: raw.writer_lease_epoch,
    });
  }
  if (raw.stale_rejected !== undefined && raw.stale_rejected !== staleCount) {
    return makeFailureOutcome('MALFORMED', 'CONTRADICTORY_STALE_REJECTED', reqCtx, {
      operationId: returnedOpId,
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
      writerLeaseEpoch: raw.writer_lease_epoch,
    });
  }

  const confirmedCount = acceptedCount + replayedCount;
  if (staleCount > 0) {
    return {
      kind: 'PARTIAL_CONFLICT',
      validEnvelope: true,
      allItemsConfirmed: false,
      isHeartbeatOnly: false,
      reason: `STALE_ITEMS_REQUIRE_RECONCILIATION:${Object.keys(staleBySoal).join(',')}`,
      attemptId: reqCtx.attemptId,
      operationId: returnedOpId,
      replayedOp: raw.replayed_op,
      serverNow,
      resetCount: srvResetCount,
      answerResetAt: srvResetAt,
      writerLeaseEpoch: raw.writer_lease_epoch,
      confirmedCount,
      staleCount,
      missingIds: [],
      confirmedBySoal,
      staleBySoal,
    };
  }

  return {
    kind: 'ALL_CONFIRMED',
    validEnvelope: true,
    allItemsConfirmed: true,
    isHeartbeatOnly: false,
    reason: 'CONFIRMED',
    attemptId: reqCtx.attemptId,
    operationId: returnedOpId,
    replayedOp: raw.replayed_op,
    serverNow,
    resetCount: srvResetCount,
    answerResetAt: srvResetAt,
    writerLeaseEpoch: raw.writer_lease_epoch,
    confirmedCount,
    staleCount: 0,
    missingIds: [],
    confirmedBySoal,
    staleBySoal: {},
  };
}

export function runAckContractSelfTest() {
  const baseCtx = {
    attemptId: '11111111-1111-4111-8111-111111111111',
    mode: 'OFFICIAL',
    sentItems: [{ id_soal: 'Q1', revision: 2, legacy_answer: 'B', is_doubt: false }],
    expectedOperationId: 'op-1',
    expectedResetCount: 0,
    expectedAnswerResetAt: null,
    expectedWriterLeaseEpoch: 1,
  };

  const valid = validateSaveAnswerBatchEnvelope(
    {
      saved: true,
      upserted_count: 1,
      idempotent_replays: 0,
      stale_rejected: 0,
      item_acks: [{ id_soal: 'Q1', revision: 2, status: 'ACCEPTED', server_revision: 2 }],
      accepted_items: [{ id_soal: 'Q1', revision: 2 }],
      replayed_items: [],
      stale_items: [],
      op_id: 'op-1',
      replayed_op: false,
      writer_lease_epoch: 1,
      reset_count: 0,
      answer_reset_at: null,
      server_now: '2026-12-07T11:00:00.000Z',
    },
    baseCtx
  );
  assert.equal(valid.kind, 'ALL_CONFIRMED');
  assert.equal(valid.allItemsConfirmed, true);

  const missingAcks = validateSaveAnswerBatchEnvelope(
    { saved: true, accepted_items: [{ id_soal: 'Q1', revision: 2 }], server_now: '2026-12-07T11:00:00Z' },
    baseCtx
  );
  assert.equal(missingAcks.kind, 'MALFORMED');
  assert.equal(missingAcks.confirmedCount, 0);

  const hb = validateSaveAnswerBatchEnvelope(
    {
      saved: true,
      item_acks: [],
      op_id: 'op-hb',
      replayed_op: false,
      writer_lease_epoch: 1,
      reset_count: 0,
      answer_reset_at: null,
      server_now: '2026-12-07T11:00:00Z',
    },
    { ...baseCtx, sentItems: [], expectedOperationId: 'op-hb' }
  );
  assert.equal(hb.kind, 'HEARTBEAT_ACCEPTED');
  assert.equal(hb.allItemsConfirmed, false);

  return { selfTest: 'PASS', recognizedStatuses: RECOGNIZED_ITEM_ACK_STATUSES };
}

const _isDirectCli = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
})();

if (_isDirectCli && process.argv.includes('--self-test')) {
  console.log(JSON.stringify(runAckContractSelfTest(), null, 2));
}
