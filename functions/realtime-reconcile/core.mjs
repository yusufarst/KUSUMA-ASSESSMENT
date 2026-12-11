// MAS V4 — Fail-Closed Realtime Authorization, Payload Guard & State Reconciliation Helper
// Never relies on local channel checks alone: requires server `rpc_verify_realtime_rls_status()`
// to prove active PostgreSQL RLS on `realtime.channels` and `realtime.messages` before allowing
// native WebSocket subscriptions; otherwise fails closed to RLS-protected `rpc_fetch_realtime_events`.

const UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const REALTIME_DELIVERY_CLASSIFICATION = 'CURSOR_OUTBOX_POLLING_WITH_CONDITIONAL_WS_UPGRADE';
export const MAX_REALTIME_PAYLOAD_BYTES = 512;

export function computeOutboxPollSchedule({
  role,
  isBlocked = false,
  consecutiveErrors = 0,
  recentAutosaveWithinMs = null,
  jitterSeed = 0.5,
}) {
  const normalizedRole = String(role ?? '').toUpperCase();
  const baseIntervalMs =
    normalizedRole === 'PENGAWAS' || normalizedRole === 'ADMIN' || isBlocked === true ? 5000 : 30000;

  if (
    normalizedRole === 'SISWA' &&
    !isBlocked &&
    consecutiveErrors === 0 &&
    recentAutosaveWithinMs !== null &&
    Number(recentAutosaveWithinMs) < 15000
  ) {
    return {
      skipImmediatePoll: true,
      nextDelayMs: baseIntervalMs,
      baseIntervalMs,
      backedOff: false,
    };
  }

  const boundedErr = Math.max(0, Math.min(4, Number(consecutiveErrors) || 0));
  const backoffMs = boundedErr > 0 ? Math.min(60000, baseIntervalMs * Math.pow(2, boundedErr)) : baseIntervalMs;
  const clampedSeed = Math.max(0, Math.min(1, Number(jitterSeed ?? 0.5)));
  const jitterFactor = 0.85 + clampedSeed * 0.3; // +/- 15% bounded jitter against thundering herd
  const nextDelayMs = Math.round(backoffMs * jitterFactor);

  return {
    skipImmediatePoll: false,
    nextDelayMs,
    baseIntervalMs,
    backedOff: boundedErr > 0,
  };
}
export const FORBIDDEN_REALTIME_KEYS = Object.freeze([
  'kunci_jawaban',
  'active_token_hash',
  'nilai',
  'nilai_akhir',
  'detail_skor',
  'password',
  'token',
  'token_code',
]);

export function verifyRealtimeBackendSecurity(status) {
  const safe = Boolean(
    status &&
      status.native_channels_rls === true &&
      status.native_messages_rls === true &&
      Number(status.native_subscribe_policies ?? 0) > 0 &&
      Number(status.native_publish_policies ?? 0) > 0 &&
      Number(status.native_channels_enabled ?? 0) > 0 &&
      status.native_realtime_safe === true
  );

  return {
    safeForNativeWebSocket: safe,
    mode: safe ? 'NATIVE_REALTIME_RLS' : 'FAIL_CLOSED_OUTBOX_RLS',
  };
}

export function authorizeRealtimeChannel({
  channelName,
  actor,
  assignedRooms = [],
  ownedAttemptIds = [],
  proctorAttemptIds = [],
}) {
  if (!actor || !actor.role || typeof channelName !== 'string' || channelName.trim() === '') {
    return { allowed: false, reason: 'UNAUTHENTICATED_OR_EMPTY_CHANNEL' };
  }

  const parts = channelName.split(':');
  const prefix = parts[0];

  if (prefix === 'exam_session') {
    if (parts.length !== 3 || !parts[1] || !parts[2]) {
      return { allowed: false, reason: 'INVALID_SESSION_CHANNEL_FORMAT' };
    }
    const sesiId = parts[1];
    const ruangId = parts[2];
    if (actor.role === 'ADMIN') return { allowed: true, reason: 'ADMIN_AUTHORIZED' };
    if (actor.role === 'PENGAWAS') {
      const assigned = assignedRooms.some((r) => r.sesi_id === sesiId && r.ruang_id === ruangId);
      return assigned
        ? { allowed: true, reason: 'PROCTOR_ROOM_ASSIGNED' }
        : { allowed: false, reason: 'PROCTOR_ROOM_FORBIDDEN' };
    }
    return { allowed: false, reason: 'STUDENT_FORBIDDEN_ON_SESSION_CHANNEL' };
  }

  if (prefix === 'attempt_control') {
    if (parts.length !== 2 || !UUID_REGEX.test(parts[1])) {
      return { allowed: false, reason: 'INVALID_ATTEMPT_CHANNEL_FORMAT' };
    }
    const attemptId = parts[1];
    if (actor.role === 'ADMIN') return { allowed: true, reason: 'ADMIN_AUTHORIZED' };
    if (actor.role === 'PENGAWAS') {
      return proctorAttemptIds.includes(attemptId)
        ? { allowed: true, reason: 'PROCTOR_ATTEMPT_ASSIGNED' }
        : { allowed: false, reason: 'PROCTOR_ATTEMPT_FORBIDDEN' };
    }
    if (actor.role === 'SISWA') {
      return ownedAttemptIds.includes(attemptId)
        ? { allowed: true, reason: 'STUDENT_ATTEMPT_OWNER' }
        : { allowed: false, reason: 'STUDENT_ATTEMPT_FORBIDDEN' };
    }
  }

  return { allowed: false, reason: 'UNKNOWN_CHANNEL_PATTERN' };
}

export async function subscribeWithFailClosedFallback({
  channelName,
  backendRlsStatus,
  wsSubscribeFn,
  fetchOutboxFn,
  afterId = 0,
}) {
  const sec = verifyRealtimeBackendSecurity(backendRlsStatus);
  if (sec.safeForNativeWebSocket && typeof wsSubscribeFn === 'function') {
    const wsRes = await wsSubscribeFn(channelName);
    return { transport: 'NATIVE_WEBSOCKET', mode: sec.mode, result: wsRes };
  }

  // Server-enforced fail-closed path: RLS-protected `rpc_fetch_realtime_events` in PostgreSQL
  const outboxRes = await fetchOutboxFn(channelName, afterId);
  return { transport: 'POSTGRES_OUTBOX_RPC', mode: sec.mode, result: outboxRes };
}

export function validateRealtimePublish({ senderType, payload }) {
  if (senderType !== 'system') {
    return {
      allowed: false,
      reason: 'CLIENT_PUBLISH_BLOCKED',
      message: 'Klien tidak diizinkan mempublikasikan pesan Realtime langsung.',
    };
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { allowed: false, reason: 'INVALID_PAYLOAD' };
  }

  for (const key of FORBIDDEN_REALTIME_KEYS) {
    if (key in payload) {
      return {
        allowed: false,
        reason: 'SENSITIVE_FIELD_FORBIDDEN',
        message: `Payload Realtime dilarang memuat kolom sensitif: ${key}`,
      };
    }
  }

  const serializedBytes = new TextEncoder().encode(JSON.stringify(payload)).length;
  if (serializedBytes > MAX_REALTIME_PAYLOAD_BYTES) {
    return {
      allowed: false,
      reason: 'PAYLOAD_EXCEEDS_BANDWIDTH_BUDGET',
      bytes: serializedBytes,
    };
  }

  return { allowed: true, bytes: serializedBytes };
}

export function reconcileAttemptStateOnReconnect({
  dbSnapshot,
  bufferedEvents = [],
  presenceMembers = [],
}) {
  const reconciled = {
    attempt_id: dbSnapshot.attempt_id,
    status: dbSnapshot.status,
    deadline_at: dbSnapshot.deadline_at ?? null,
    reset_count: Number(dbSnapshot.reset_count ?? 0),
    answer_reset_at: dbSnapshot.answer_reset_at ?? null,
    violation_count: Number(dbSnapshot.violation_state?.violation_count ?? 0),
    is_blocked: Boolean(dbSnapshot.violation_state?.is_blocked),
    is_stopped: Boolean(dbSnapshot.violation_state?.is_stopped),
    pending_grace_until: dbSnapshot.violation_state?.pending_grace_until ?? null,
    pending_reason: dbSnapshot.violation_state?.pending_reason ?? null,
    updated_at: dbSnapshot.server_now ?? dbSnapshot.updated_at ?? new Date(0).toISOString(),
  };

  const baseUpdatedMs = Date.parse(reconciled.updated_at) || 0;

  for (const evt of bufferedEvents) {
    if (!evt || evt.attempt_id !== reconciled.attempt_id) continue;
    const evtUpdatedMs = Date.parse(evt.updated_at ?? '') || 0;
    const evtResetCount = evt.reset_count !== undefined ? Number(evt.reset_count) : reconciled.reset_count;

    if (evtResetCount < reconciled.reset_count) continue;
    if (evtUpdatedMs <= baseUpdatedMs && evtResetCount === reconciled.reset_count) continue;

    if (evt.status !== undefined) reconciled.status = evt.status;
    if (evt.deadline_at !== undefined) reconciled.deadline_at = evt.deadline_at;
    if (evt.reset_count !== undefined) reconciled.reset_count = evtResetCount;
    if (evt.answer_reset_at !== undefined) reconciled.answer_reset_at = evt.answer_reset_at;
    if (evt.violation_count !== undefined) reconciled.violation_count = Number(evt.violation_count);
    if (evt.is_blocked !== undefined) reconciled.is_blocked = Boolean(evt.is_blocked);
    if (evt.is_stopped !== undefined) reconciled.is_stopped = Boolean(evt.is_stopped);
    if (evt.pending_grace_until !== undefined) reconciled.pending_grace_until = evt.pending_grace_until;
    if (evt.pending_reason !== undefined) reconciled.pending_reason = evt.pending_reason;
    if (evt.updated_at) reconciled.updated_at = evt.updated_at;
  }

  const presenceMap = new Map();
  for (const m of presenceMembers) {
    if (!m || !m.presenceId) continue;
    if (!presenceMap.has(m.presenceId)) {
      presenceMap.set(m.presenceId, m);
    }
  }

  return {
    state: reconciled,
    presence: Array.from(presenceMap.values()),
    onlineCount: presenceMap.size,
  };
}
