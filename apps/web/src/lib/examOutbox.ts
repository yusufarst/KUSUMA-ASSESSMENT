import type { OutboxDeltaEvent } from '@/lib/examApi';

export interface AuthoritativeAttemptSnapshot {
  attemptId: string;
  status: 'NOT_STARTED' | 'IN_PROGRESS' | 'SUBMITTED' | 'STOPPED' | 'TIMED_OUT';
  resetCount: number;
  answerResetAt: string | null;
  deadlineAt: string | null;
  isBlocked: boolean;
  isStopped: boolean;
}

export interface OutboxEvaluationResult {
  nextCursorId: number;
  acceptedEventIds: number[];
  rejectedCount: number;
  needsAuthoritativeRefresh: boolean;
  detectedReasons: Array<'CLEAN_RESET' | 'FINALIZED' | 'BLOCK_STATE' | 'DEADLINE_CHANGED'>;
}

export interface OutboxPollingConfig {
  baseIntervalMs?: number;
  hiddenIntervalMs?: number;
  maxBackoffMs?: number;
  jitterRatio?: number;
  fallbackReconcileMs?: number;
}

export interface OutboxTelemetry {
  lastCursorId: number;
  lastMeasuredRttMs: number | null;
  avgMeasuredRttMs: number | null;
  sampleCount: number;
  consecutiveFailures: number;
  totalAcceptedEvents: number;
  totalRejectedEvents: number;
}

const DEFAULT_BASE_INTERVAL_MS = 3_500;

/**
 * SL6: informational events delivered on an AUTHORIZED channel that carry no control payload. Their content is
 * fetched separately from the authoritative notice endpoints, so they only advance the cursor (never trigger a
 * refresh and never change attempt state). Without this, a batch made only of these events would stall the cursor
 * and could starve later control events.
 */
export const INFORMATIONAL_OUTBOX_EVENT_NAMES: ReadonlySet<string> = new Set(['question_revised', 'question_revised_staff']);

function rememberEventId(seen: Set<number>, idNum: number): void {
  seen.add(idNum);
  if (seen.size > 250) {
    const oldest = seen.values().next().value;
    if (typeof oldest === 'number') seen.delete(oldest);
  }
}
const DEFAULT_HIDDEN_INTERVAL_MS = 12_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_JITTER_RATIO = 0.15;

export function makeAttemptControlChannelName(attemptId: string): string {
  return `attempt_control:${attemptId}`;
}

export function makeExamSessionChannelName(sesiId: string, ruangId: string): string {
  return `exam_session:${sesiId}:${ruangId}`;
}

export interface ProctorOutboxEvaluationResult {
  nextCursorId: number;
  acceptedEventIds: number[];
  rejectedCount: number;
  needsAuthoritativeRefresh: boolean;
}

/**
 * Validates cursor monotonicity, bounded deduplication, and room-session scope for Proctor outbox deltas.
 */
export function evaluateProctorOutboxBatch(args: {
  events: OutboxDeltaEvent[];
  expectedChannel: string;
  expectedSesiId: string;
  expectedRuangId: string;
  currentCursorId: number;
  seenEventIds: Set<number>;
}): ProctorOutboxEvaluationResult {
  let nextCursorId = Math.max(0, args.currentCursorId);
  const acceptedEventIds: number[] = [];
  let rejectedCount = 0;

  const sorted = [...args.events].sort((a, b) => Number(a.id) - Number(b.id));
  for (const ev of sorted) {
    const idNum = Number(ev.id);
    if (!Number.isFinite(idNum) || idNum <= nextCursorId || args.seenEventIds.has(idNum)) {
      rejectedCount += 1;
      continue;
    }

    if (ev.channel_name !== args.expectedChannel) {
      rejectedCount += 1;
      continue;
    }

    if (INFORMATIONAL_OUTBOX_EVENT_NAMES.has(ev.event_name)) {
      rememberEventId(args.seenEventIds, idNum);
      nextCursorId = idNum;
      continue;
    }

    const payload = ev.payload ?? {};
    const evSesi = typeof payload.sesi_id === 'string' ? payload.sesi_id : '';
    const evRuang = typeof payload.ruang_id === 'string' ? payload.ruang_id : '';
    if (evSesi !== args.expectedSesiId || evRuang !== args.expectedRuangId) {
      rejectedCount += 1;
      continue;
    }

    args.seenEventIds.add(idNum);
    if (args.seenEventIds.size > 250) {
      const oldest = args.seenEventIds.values().next().value;
      if (typeof oldest === 'number') args.seenEventIds.delete(oldest);
    }
    nextCursorId = idNum;
    acceptedEventIds.push(idNum);
  }

  return {
    nextCursorId,
    acceptedEventIds,
    rejectedCount,
    needsAuthoritativeRefresh: acceptedEventIds.length > 0,
  };
}

export function computeNextPollDelayMs(args: {
  consecutiveFailures: number;
  isHidden: boolean;
  lastMeasuredRttMs?: number | null;
  config?: OutboxPollingConfig;
  randomValue?: number;
}): number {
  const baseMs = args.config?.baseIntervalMs ?? DEFAULT_BASE_INTERVAL_MS;
  const hiddenMs = args.config?.hiddenIntervalMs ?? DEFAULT_HIDDEN_INTERVAL_MS;
  const maxBackoffMs = args.config?.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const jitterRatio = args.config?.jitterRatio ?? DEFAULT_JITTER_RATIO;

  const adaptiveVisibleMs =
    typeof args.lastMeasuredRttMs === 'number' && args.lastMeasuredRttMs > 1200
      ? Math.min(maxBackoffMs, Math.max(baseMs, Math.round(args.lastMeasuredRttMs * 2.2)))
      : baseMs;

  const nominal =
    args.consecutiveFailures > 0
      ? Math.min(maxBackoffMs, baseMs * 2 ** Math.min(6, args.consecutiveFailures - 1))
      : args.isHidden
        ? hiddenMs
        : adaptiveVisibleMs;

  const rand = args.randomValue ?? Math.random();
  const jitterOffset = (rand * 2 - 1) * jitterRatio * nominal;
  return Math.max(500, Math.round(nominal + jitterOffset));
}

function isFinalStatus(status: unknown): boolean {
  return status === 'SUBMITTED' || status === 'STOPPED' || status === 'TIMED_OUT';
}

/**
 * Validates cursor monotonicity, event deduplication, channel/attempt authorization,
 * and rejects stale transitions without trusting client-side event payloads over PostgreSQL state.
 */
export function evaluateOutboxBatch(args: {
  events: OutboxDeltaEvent[];
  expectedChannel: string;
  currentCursorId: number;
  seenEventIds: Set<number>;
  currentSnapshot: AuthoritativeAttemptSnapshot;
}): OutboxEvaluationResult {
  let nextCursorId = Math.max(0, args.currentCursorId);
  const acceptedEventIds: number[] = [];
  let rejectedCount = 0;
  const reasonSet = new Set<'CLEAN_RESET' | 'FINALIZED' | 'BLOCK_STATE' | 'DEADLINE_CHANGED'>();

  const sorted = [...args.events].sort((a, b) => Number(a.id) - Number(b.id));

  for (const ev of sorted) {
    const idNum = Number(ev.id);
    if (!Number.isFinite(idNum) || idNum <= nextCursorId || args.seenEventIds.has(idNum)) {
      rejectedCount += 1;
      continue;
    }

    if (ev.channel_name !== args.expectedChannel) {
      rejectedCount += 1;
      continue;
    }

    if (INFORMATIONAL_OUTBOX_EVENT_NAMES.has(ev.event_name)) {
      rememberEventId(args.seenEventIds, idNum);
      nextCursorId = idNum;
      continue;
    }

    const payload = ev.payload ?? {};
    const payloadAttemptId = typeof payload.attempt_id === 'string' ? payload.attempt_id : '';
    if (payloadAttemptId !== args.currentSnapshot.attemptId) {
      rejectedCount += 1;
      continue;
    }

    // Advance cursor & dedup tracking for every syntactically valid channel event
    args.seenEventIds.add(idNum);
    if (args.seenEventIds.size > 250) {
      const oldest = args.seenEventIds.values().next().value;
      if (typeof oldest === 'number') args.seenEventIds.delete(oldest);
    }
    nextCursorId = idNum;

    const evResetCount =
      typeof payload.reset_count === 'number' ? payload.reset_count : undefined;
    const evAnswerResetAt =
      typeof payload.answer_reset_at === 'string' ? payload.answer_reset_at : null;
    const evStatus = typeof payload.status === 'string' ? payload.status : undefined;

    // Reject stale transition if reset_count moved backward
    if (
      typeof evResetCount === 'number' &&
      evResetCount < args.currentSnapshot.resetCount
    ) {
      rejectedCount += 1;
      continue;
    }

    // Reject stale pre-reset non-reset updates once attempt is already finalized
    const isCleanReset =
      (typeof evResetCount === 'number' && evResetCount > args.currentSnapshot.resetCount) ||
      (evAnswerResetAt !== null && evAnswerResetAt !== args.currentSnapshot.answerResetAt);

    if (
      (isFinalStatus(args.currentSnapshot.status) || args.currentSnapshot.isStopped) &&
      !isCleanReset
    ) {
      rejectedCount += 1;
      continue;
    }

    acceptedEventIds.push(idNum);

    if (isCleanReset) {
      reasonSet.add('CLEAN_RESET');
      continue;
    }

    const evIsStopped = Boolean(payload.is_stopped);
    if (evIsStopped || isFinalStatus(evStatus)) {
      if (!args.currentSnapshot.isStopped && !isFinalStatus(args.currentSnapshot.status)) {
        reasonSet.add('FINALIZED');
      }
      continue;
    }

    if (typeof payload.is_blocked === 'boolean') {
      if (payload.is_blocked !== args.currentSnapshot.isBlocked) {
        reasonSet.add('BLOCK_STATE');
      }
    }

    const evDeadlineAt = typeof payload.deadline_at === 'string' ? payload.deadline_at : null;
    if (evDeadlineAt && evDeadlineAt !== args.currentSnapshot.deadlineAt) {
      reasonSet.add('DEADLINE_CHANGED');
    }
  }

  const detectedReasons = Array.from(reasonSet);
  return {
    nextCursorId,
    acceptedEventIds,
    rejectedCount,
    needsAuthoritativeRefresh: detectedReasons.length > 0,
    detectedReasons,
  };
}
